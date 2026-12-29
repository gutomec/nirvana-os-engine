// revise-delivery.test.ts — `nrv revise` delivers through the delivery
// pipeline, fail-closed.
//
// The defect this pins: revise.ts used to hand-roll its own verify (a private
// 200-byte rule) and its own gate over .md/.txt/.json ONLY, with
// `let allPass = true` before a loop that could run zero times. A revision
// producing an .html, a PDF or an image was therefore judged by NOTHING and
// still emitted `delivered` with gate:"pass" and exit 0 — and a genuine gate
// FAIL emitted `delivered` with gate:"fail" too, before exiting 1. That is the
// `gate_failed` + `delivered` fail-open Phase 4 closed at dispatch time, alive
// in the exact route the WITHHELD message tells users to take.
//
// End-to-end by construction: revise.ts is a CLI, so these cases spawn it with
// a FAKE `claude` on PATH (exits 0, prints the runtime's JSON envelope, writes
// the seeded files again with the same bytes, as a worker that applied the
// change does) over a pre-seeded outputs dir. What the artifacts are decides
// the outcome — nothing is stubbed inside the pipeline.
import { parseAuditLine } from "../../_shared/lib/cloudevents.js";
import { describe, expect, test, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { AGY_FAKE_PRELUDE, writeFakeCli } from "./helpers/fake-cli.ts";
import { SCOPE_GUARD_EN } from "../../_shared/lib/scope-guard.ts";
import { spawnBudgetMs, TEARDOWN_BUDGET_MS } from "./helpers/test-budgets.ts";
import * as runLedger from "../lib/run-ledger.ts";

/** Codex's usage-limit message as the 2026-10-14 incident logs carry it. */
const QUOTA_MESSAGE = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 1:21 AM.";
import { SOLO_ROLE_LINE } from "../lib/business-solo.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const REVISE = path.join(SKILLS, "harness", "scripts", "revise.ts");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-revise-test-"));

afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ } }, TEARDOWN_BUDGET_MS);

const PASSING_MD = [
  "# Revised report",
  "",
  "The requested revision was applied to the three blocks the client marked, and the text got shorter.",
  "",
  "The number that matters: the conversion measured in July, 4.1%, came from a base of 12 thousand sessions.",
  "",
  "## What changes from here",
  "",
  "1. Publish the new version of the dashboard.",
  "2. Tell the sales team.",
  "3. Take the reading again in thirty days.",
  "",
  "An honest caveat: the July base is smaller than the June one, so treat the comparison with care.",
].join("\n");

const FAILING_MD = "# Note\n\n" + "word - another ".repeat(30) +
  "\n\nA plain closing paragraph to give the document body and clear two hundred bytes with room to spare.\n";

const PASSING_HTML = [
  "<!doctype html>", "<html>", "<head><title>Delivery</title></head>", "<body>", "<main>",
  "<h1>Revised delivery</h1>",
  "<p>Page content with a balanced structure and enough size for the gate to judge.</p>",
  "<p>A second paragraph to give the test HTML document some body.</p>",
  "</main>", "</body>", "</html>",
].join("\n");

/** Valid PNG signature, under 1KB — brief-fidelity rejects it as a placeholder. */
const STUB_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(300, 7),
]);

// .pdf became gateable in the pdf-valid change (2026-08-22) — the
// nothing-to-judge fixture must be an extension the gate really cannot
// read, or this test would silently exercise the wrong path.
const NON_GATEABLE_BLOB = "PK\u0003\u0004" + "simulated binary content ".repeat(20);

let caseSeq = 0;

interface ReviseCase {
  status: number | null;
  stdout: string;
  audit: any[];
  runtimeCalls: number;
  /** Everything the fake runtime received: its argv and its stdin. */
  prompt: string;
  /** The dispatch role each runtime call carried (NIRVANA_DISPATCH_ROLE). */
  roles: string[];
  oroot: string;
}

/** A project laid out the way dispatch.ts leaves one (outputs/<pid>/businesses/
 *  <slug>/session.json; squads/<slug>/ or agent-x/ for those kinds), with
 *  `files` already in the outputs root, plus a fake runtime that succeeds
 *  without touching disk. Then: `nrv revise`. */
function runRevise(files: Record<string, string | Buffer>, opts: {
  env?: Record<string, string>; runtimeFails?: boolean | "quota"; brief?: string; setup?: (pid: string, home: string) => void;
  kind?: "business" | "squad" | "agent-x"; sessionId?: string | null;
  /** The CLI arguments after the script; `{pid}` is replaced by the case's project id. */
  args?: string[];
  /** The fake claude answers a `--resume` like a pruned session: "No conversation found". */
  missingSession?: boolean;
  /** Write no session.json at all (a run from before runs recorded one). */
  noSessionFile?: boolean;
  /** Gate findings already on disk from the run's last gate. */
  findings?: string;
  /** What each runtime call writes under the outputs root: by default every
   *  seeded file outside run state again, with the same bytes (a revision that
   *  applied its change, without changing what the gate reads); false writes
   *  nothing (a revision that changed no file). */
  writes?: false | Record<string, string | Buffer>;
} = {}): ReviseCase {
  const n = caseSeq++;
  const home = path.join(TMP, `case-${n}`);
  const pid = `proj-revise-${n}`;
  const kind = opts.kind ?? "business";
  const slug = kind === "business" ? "biz" : kind === "squad" ? "copy" : "agent-x";
  const projectRoot = path.join(home, "outputs", pid);
  const projDir = kind === "business" ? path.join(projectRoot, "businesses", slug)
    : kind === "squad" ? path.join(projectRoot, "squads", slug) : path.join(projectRoot, "agent-x");
  // A business writes under its own scaffold; a squad and agent-x under the run's deliverables/.
  const oroot = kind === "business" ? path.join(projDir, "deliverables") : path.join(projectRoot, "deliverables");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(oroot, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(oroot, name)), { recursive: true });
    fs.writeFileSync(path.join(oroot, name), body as any);
  }
  // null = the seeded file, written again as it is.
  const writes = opts.writes === false ? [] : Object.entries(opts.writes ?? Object.fromEntries(Object.keys(files).filter(n => !n.startsWith("_")).map(n => [n, null])))
    .map(([name, body]) => ({ file: path.join(oroot, name), body: body === null ? null : Buffer.from(body as any).toString("base64") }));
  // The run's brief lives at its scaffold root, two levels above businesses/<slug>
  // or squads/<slug>; agent-x's is brief-enriched.md, one level above agent-x/.
  if (opts.brief) fs.writeFileSync(path.join(projectRoot, kind === "agent-x" ? "brief-enriched.md" : "brief.md"), opts.brief);
  if (opts.findings) fs.writeFileSync(path.join(oroot, "_GATE-FINDINGS.md"), opts.findings);
  const sessionId = opts.sessionId === undefined ? "sess-original" : opts.sessionId;
  if (!opts.noSessionFile) fs.writeFileSync(path.join(projDir, "session.json"), JSON.stringify(kind === "business" ? {
    project_id: pid, business_slug: slug, employee: "ceo", runtime: "claude-code",
    session_id: sessionId, project_dir: projDir, project_root: projectRoot,
    outputs_root: oroot, zip_path: null,
  } : {
    project_id: pid, target_kind: kind, target_slug: slug, runtime: "claude-code",
    session_id: sessionId, project_dir: projDir, project_root: projectRoot,
    outputs_root: oroot, workspace: null, manifest: null,
  }, null, 2));

  // Fake `claude`: swallows the prompt, prints the runtime's JSON envelope,
  // records the call. It writes the seeded files again with the same bytes, so
  // a revision run can never turn a failing gate green — the budget just gets
  // spent, exactly as in production.
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const callsFile = path.join(home, "runtime-calls.log");
  const promptFile = path.join(home, "runtime-prompt.log");
  const rolesFile = path.join(home, "runtime-roles.log");
  // Bun/TS body with a per-OS launcher: a `#!/bin/sh` fake is invisible to
  // Windows, which is why this whole file used to fail there.
  const envelope = opts.runtimeFails === "quota"
    // The real Codex message of the 2026-10-14 incident, curly apostrophe included.
    ? { type: "result", is_error: true, result: QUOTA_MESSAGE, session_id: "sess-fake", total_cost_usd: 0 }
    : opts.runtimeFails
    // A runtime that errors AFTER the edits are on disk — the usual shape of a
    // turn limit at the end of a long revision. (A usage limit is a quota: it
    // waits for the reset instead, see the quota test below.)
    ? { type: "result", is_error: true, result: "Reached max turns (40)", session_id: "sess-fake", total_cost_usd: 0 }
    : { type: "result", is_error: false, result: "ok", session_id: "sess-fake", total_cost_usd: 0 };
  writeFakeCli(binDir, "claude", `
    import * as fs from "node:fs";
    import * as path from "node:path";
    let stdin = "";
    try { stdin = await Bun.stdin.text(); } catch {}
    try { fs.appendFileSync(${JSON.stringify(callsFile)}, "call\\n"); } catch {}
    try { fs.appendFileSync(${JSON.stringify(rolesFile)}, (process.env.NIRVANA_DISPATCH_ROLE ?? "") + "\\n"); } catch {}
    try { fs.appendFileSync(${JSON.stringify(promptFile)}, process.argv.slice(2).join("\\n") + "\\n" + stdin + "\\n=== end of call ===\\n"); } catch {}
    const argv = process.argv.slice(2);
    if (${JSON.stringify(!!opts.missingSession)} && argv.includes("--resume")) {
      process.stderr.write("No conversation found with session ID: " + argv[argv.indexOf("--resume") + 1] + "\\n");
      process.exit(1);
    }
    for (const w of ${JSON.stringify(writes)}) {
      try {
        fs.mkdirSync(path.dirname(w.file), { recursive: true });
        fs.writeFileSync(w.file, w.body === null ? fs.readFileSync(w.file) : Buffer.from(w.body, "base64"));
      } catch {}
    }
    const env = ${JSON.stringify(envelope)};
    const assigned = argv.includes("--session-id") ? argv[argv.indexOf("--session-id") + 1] : null;
    console.log(JSON.stringify(assigned ? { ...env, session_id: assigned } : env));
    process.exit(0);
  `);

  const logs = path.join(home, "harness-logs");
  opts.setup?.(pid, home);
  const cli = opts.args ? opts.args.map(a => a.replace("{pid}", pid)) : [pid, "shorten the text"];
  const r = spawnSync(process.execPath, [REVISE, ...cli, "--no-color"], {
    cwd: home,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      HOME: home,
      USERPROFILE: home,   // os.homedir() follows USERPROFILE on Windows
      NIRVANA_SKILLS_DIR: SKILLS,
      HARNESS_LOGS_DIR: logs,
      NRV_IN_SWEEP: "",
      NIRVANA_RUN_LEDGER_DB: path.join(home, "ledger.sqlite"),
      ...(opts.env ?? {}),
    },
  });

  const day = new Date().toISOString().slice(0, 10);
  const auditFile = path.join(logs, day, "audit.jsonl");
  const audit = fs.existsSync(auditFile)
    ? fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean).map(l => { try { return parseAuditLine(l); } catch { return {}; } })
    : [];
  const runtimeCalls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").split("\n").filter(Boolean).length : 0;
  const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "";
  const roles = fs.existsSync(rolesFile) ? fs.readFileSync(rolesFile, "utf8").split("\n").slice(0, -1) : [];
  return { status: r.status, stdout: (r.stdout || "") + (r.stderr || ""), audit, runtimeCalls, prompt, roles, oroot };
}

/** DELIVERY-level events only. quality-gate.ts appends its own per-file
 *  gate_passed/gate_failed (those carry `artifact`) — one rubric's verdict on
 *  one file, never the delivery decision. */
const events = (c: ReviseCase) => c.audit.filter(l => !l.artifact).map(l => l.event);

describe("nrv revise — the outcome goes through the delivery pipeline", () => {
  test("the revision prompt the runtime receives carries the scope guard", () => {
    const c = runRevise({ "note.md": PASSING_MD });
    expect(c.runtimeCalls).toBeGreaterThanOrEqual(1);
    expect(c.prompt).toContain(SCOPE_GUARD_EN);
  }, 30_000);

  test("a change asked on another model runs on it, and without one on the model the work was made with", () => {
    const made = (pid: string, home: string) => {
      const file = path.join(home, "outputs", pid, "businesses", "biz", "session.json");
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), run_models: { "claude-code": "claude-haiku-5-5" } }));
    };
    const model = (c: ReviseCase) => /--model\n(\S+)/.exec(c.prompt)?.[1];
    expect(model(runRevise({ "note.md": PASSING_MD }, { setup: made }))).toContain("haiku");
    const c = runRevise({ "note.md": PASSING_MD }, { setup: made, args: ["{pid}", "shorten the text", "--model=claude-opus-5-6"] });
    expect(model(c)).toContain("opus");
    expect(c.prompt).toContain("sess-original");
    expect(runRevise({ "note.md": PASSING_MD }, { args: ["{pid}", "shorten the text", "--model=not a model"] }).status).toBe(4);
  }, 60_000);

  test("THE FAIL-OPEN, CLOSED: zero text files never claims a gate pass", () => {
    // Not one .md/.txt/.json. The old gate looped zero times, kept allPass=true
    // and emitted gate_passed + delivered (gate "pass") with exit 0.
    const c = runRevise({ "page.html": PASSING_HTML, "hero.png": STUB_PNG });
    expect(c.status).toBe(2);                       // WITHHELD
    expect(events(c)).not.toContain("gate_passed");
    expect(events(c)).not.toContain("delivered");
    expect(events(c)).toContain("gate_failed");     // the .png WAS judged
    expect(events(c)).toContain("x_delivery_withheld");
    expect(c.stdout).toContain("WITHHELD");
  }, 30_000);

  test("nothing the gate can judge → exit 3, INDETERMINATE, no delivered", () => {
    const c = runRevise({ "report.zip": NON_GATEABLE_BLOB });
    expect(c.status).toBe(3);
    expect(events(c)).toContain("x_gate_skipped_no_files");
    expect(events(c)).not.toContain("gate_passed");
    expect(events(c)).not.toContain("delivered");
    expect(c.stdout).toContain("INDETERMINATE");
  }, 30_000);

  test("a style failure the corrections did not clear ships WITH RESERVATIONS (rule A), after the corrections ran", () => {
    const c = runRevise({ "note.md": FAILING_MD });
    expect(c.status).toBe(0);
    expect(events(c)).toContain("gate_failed");
    expect(events(c)).toContain("x_delivered_with_reservations");
    expect(c.audit.find(l => l.event === "delivered" && !l.artifact)?.gate).toBe("fail-accepted");
    // Interactive budget: the config's max_revisions (2) revision runs on top
    // of the revision itself. The human asked for this loop.
    expect(c.runtimeCalls).toBe(3);
    expect(fs.existsSync(path.join(c.oroot, "_QA-RESERVATIONS.md"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(c.oroot, "_STATUS.json"), "utf8")).state).toBe("delivered_with_reservations");
  }, 60_000);

  test("what the check before the revision left open leaves _QA-RESERVATIONS.md once the gate judged the revision", () => {
    const old = { "_QA-RESERVATIONS.md": "# QA reservations — the check before\n\n- `note.md`: An old point.\n" };
    const passed = runRevise({ "note.md": PASSING_MD, ...old });
    expect(events(passed)).toContain("gate_passed");
    expect(fs.existsSync(path.join(passed.oroot, "_QA-RESERVATIONS.md"))).toBe(false);
    const failed = runRevise({ "note.md": FAILING_MD, ...old });
    const left = fs.readFileSync(path.join(failed.oroot, "_QA-RESERVATIONS.md"), "utf8");
    expect(left).not.toContain("An old point.");
    expect(left).toStartWith("# QA reservations — delivered after the gate retry ceiling");
  }, 90_000);

  test("a SERIOUS failure no correction improves is WITHHELD after the normal rounds — it never emits delivered", () => {
    // The fake runtime changes nothing, so the extra rounds a serious finding
    // may get never start: they are granted for progress (delivery-pipeline.ts).
    const c = runRevise({ "dados.json": '{"itens": [' + '"valor", '.repeat(40) });
    expect(c.status).toBe(2);
    expect(events(c)).toContain("x_delivery_withheld");
    expect(events(c)).not.toContain("delivered");
    expect(c.audit.find(l => l.event === "x_delivery_withheld")?.no_progress).toBe(true);
    expect(c.runtimeCalls).toBe(1 + 2);
  }, 90_000);

  test("passing artifacts → exit 0, delivered, marked as a revision", () => {
    const c = runRevise({ "note.md": PASSING_MD });
    expect(c.status).toBe(0);
    expect(events(c)).toContain("gate_passed");
    const delivered = c.audit.filter(l => l.event === "delivered");
    expect(delivered.length).toBe(1);
    expect(delivered[0].gate).toBe("pass");
    expect(delivered[0].revision).toBe(true);
    expect(c.runtimeCalls).toBe(1);                 // no revision needed
  }, 30_000);

  test("a revision agy ran in a NEW conversation says so, is audited, and the new id is kept for the next one", () => {
    // agy 1.3.3 on an unknown --conversation id: exit 0, a stderr warning, a new conversation.
    const c = runRevise({ "note.md": PASSING_MD }, {
      setup: (pid, home) => {
        const sessionFile = path.join(home, "outputs", pid, "businesses", "biz", "session.json");
        const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
        fs.writeFileSync(sessionFile, JSON.stringify({ ...session, runtime: "antigravity-cli", session_id: "conv-gone" }, null, 2));
        const note = path.join(home, "outputs", pid, "businesses", "biz", "deliverables", "note.md");
        writeFakeCli(path.join(home, "bin"), "agy", AGY_FAKE_PRELUDE + `
          await agyPrompt();
          require("node:fs").writeFileSync(${JSON.stringify(note)}, require("node:fs").readFileSync(${JSON.stringify(note)}));
          console.error('warning: conversation "conv-gone" not found');
          agyReply({ conversation_id: "conv-new", status: "SUCCESS", response: "OK" });
        `);
      },
    });
    expect(c.status).toBe(0);
    expect(c.stdout).toContain("did NOT resume the run's conversation");
    expect(c.stdout).toContain("agy: resume failed");
    const lost = c.audit.find(l => l.event === "x_resume_lost");
    expect(lost?.requested_session_id).toBe("conv-gone");
    expect(lost?.session_id).toBe("conv-new");
    const session = JSON.parse(fs.readFileSync(path.join(c.oroot, "..", "session.json"), "utf8"));
    expect(session.session_id).toBe("conv-new");
  }, 30_000);

  test("spawned BY THE SUPERVISOR (NRV_IN_SWEEP=1): zero revision runs, verdict handed back", () => {
    // Budget rule: an unattended sweep must not spend LLM money in a
    // revision loop nobody is watching. Same artifacts as the case above.
    const c = runRevise({ "note.md": FAILING_MD }, { env: { NRV_IN_SWEEP: "1" } });
    expect(c.status).toBe(2);
    expect(c.runtimeCalls).toBe(1);                 // the revision itself, and nothing more
    expect(events(c)).not.toContain("delivered");
  }, 30_000);

  test("no verifiable deliverable → exit 1", () => {
    // The revision wrote only a stub, under the floor a deliverable must clear.
    const c = runRevise({}, { writes: { "draft.md": "tiny" } });
    expect(c.status).toBe(1);
    expect(events(c)).toContain("verify_failed");
    expect(events(c)).not.toContain("delivered");
  }, 30_000);

  test("bad args → 4 (EXIT.INVALID_ARGS), so 2 can mean WITHHELD", () => {
    const r = spawnSync(process.execPath, [REVISE], { encoding: "utf8" });
    expect(r.status).toBe(4);
    expect(r.stderr).toContain("Usage: nrv revise");
  }, spawnBudgetMs(1));

  test("a FAILED revision still judges what is on disk, and ships it WITH RESERVATIONS, never as a full pass", () => {
    // The runtime errors, but the artifacts exist. Old behavior: exit 1, nothing
    // verified, nothing gated — the unjudged-artifact defect, in the revise door.
    const c = runRevise({ "guia.md": PASSING_MD }, { runtimeFails: true });
    expect(c.status).toBe(0);
    expect(events(c)).toContain("revision_failed");  // the error is never swallowed
    expect(events(c)).toContain("x_runtime_errored_with_artifacts");
    expect(events(c)).toContain("x_delivered_with_reservations");
    expect(events(c)).toContain("delivered");
  }, spawnBudgetMs(2));

  test("a FAILED revision whose artifacts carry a serious finding is WITHHELD, never delivered", () => {
    const c = runRevise({ "guia.json": '{"itens": [' + '"valor", '.repeat(40) }, { runtimeFails: true, env: { NRV_IN_SWEEP: "1" } });
    expect(c.status).toBe(2);
    expect(events(c)).toContain("x_runtime_errored_with_artifacts");
    expect(events(c)).toContain("x_delivery_withheld");
    expect(events(c)).not.toContain("delivered");
  }, spawnBudgetMs(2));

  test("a revision stopped on a spent quota waits for the reset: no gate, no judge, exit 75", () => {
    const c = runRevise({ "guia.md": PASSING_MD }, { runtimeFails: "quota" });
    expect(c.status).toBe(75);
    expect(events(c)).toContain("revision_failed");
    expect(events(c)).toContain("x_delivery_quota_wait");
    for (const e of ["judge_invoked", "gate_passed", "gate_failed", "revision_auto", "x_runtime_errored_with_artifacts", "delivered"]) expect(events(c)).not.toContain(e);
    const status = JSON.parse(fs.readFileSync(path.join(c.oroot, "_STATUS.json"), "utf8"));
    expect(status.state).toBe("quota_wait");
    expect(status.exit_code).toBe(75);
    expect(Date.parse(status.quota_reset_at)).toBeGreaterThan(Date.now());
    expect(c.stdout).toContain("Waiting on quota");
  }, spawnBudgetMs(2));

  test("a FAILED revision with nothing on disk keeps the historical exit 1", () => {
    const c = runRevise({}, { runtimeFails: true });
    expect(c.status).toBe(1);
    expect(events(c)).toContain("revision_failed");
    expect(events(c)).not.toContain("delivered");
  }, spawnBudgetMs(2));
});

describe("nrv revise continues the ORIGINAL worker", () => {
  const BRIEF = [
    "## Request (verbatim)", "Shorten the report.", "",
    "## Decisions", "None.", "",
    "## Your part", "The report.", "",
    "## Inputs", "None.", "",
    "## Done when", "- The report is at most one page long (blocking)", "",
    "## Output", "note.md", "",
  ].join("\n");

  test("a business revision runs as the solo worker, told to update its summary and claims", () => {
    const c = runRevise({ "note.md": PASSING_MD, "_CLAIMS.json": JSON.stringify([{ id: "d1", evidence: "note.md:1-14, the whole report" }]) }, { brief: BRIEF });
    expect(c.status).toBe(0);
    expect(c.roles[0]).toBe("solo");
    expect(c.prompt).toContain("End your turn with your summary of the work as your final answer");
    expect(c.prompt).not.toContain("_SUMMARY.md");
    expect(c.prompt).toContain("_CLAIMS.json");
    // The brief has a "Done when": the exact shape of a claim comes with it.
    expect(c.prompt).toContain('in order (d1; blocking: d1): `[{"id": "d1", "files": ["<path>"]');
  }, 30_000);

  test("--seat: the same session starts as the member the change is about, and its turn is signed and measured", () => {
    const run = (seat: string) => {
      let folder = "";
      const c = runRevise({ "note.md": PASSING_MD }, {
        args: ["{pid}", "Shorten the report\n\nIt is too long for the board.", `--seat=${seat}`],
        writes: { "note.md": `${PASSING_MD}\n\nShorter now.` },
        setup: (pid, home) => {
          folder = path.join(home, "outputs", pid);
          const file = path.join(folder, "businesses", "biz", "session.json");
          fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), workspace: folder }));
          fs.writeFileSync(path.join(folder, "_TEAM.json"), JSON.stringify({ members: [{ id: "writer", name: "Writer" }, { id: "editor", name: "Editor" }] }));
        },
      });
      const lines = (name: string) => (fs.existsSync(path.join(folder, name)) ? fs.readFileSync(path.join(folder, name), "utf8").trim().split("\n").map(l => JSON.parse(l)) : []);
      return { c, events: lines("_EVENTS.jsonl"), steps: lines("_STEPS.jsonl") };
    };
    const ok = run("writer");
    expect(ok.c.status, ok.c.stdout).toBe(0);
    expect(ok.c.prompt).toContain("--resume");
    expect(ok.c.prompt).toContain("The change is about what Writer (writer) did: work as that seat again");
    expect(ok.events.find(e => e.type === "agent.started")).toMatchObject({ actor: { kind: "employee", id: "writer", name: "Writer" }, data: { seat: true, now: "Shorten the report" } });
    expect(ok.steps[0]).toMatchObject({ seat: "writer" });
    expect(ok.steps[0].files.map((f: any) => f.path)).toContain("businesses/biz/deliverables/note.md");
    // A member the run does not have is refused before anything runs.
    const bad = run("nobody");
    expect(bad.c.status).toBe(4);
    expect(bad.c.stdout).toContain("its members: writer, editor");
    expect(bad.c.runtimeCalls).toBe(0);
  }, 60_000);

  test("a closed revision proposes one lesson per seat that worked, pending until accepted", () => {
    const lessonsDir = path.join(TMP, `lessons-${caseSeq}`);
    const c = runRevise({ "note.md": PASSING_MD }, {
      args: ["{pid}", "Please keep every report to one page"],
      setup: (pid, home) => {
        fs.writeFileSync(path.join(home, "outputs", pid, "businesses", "biz", "participation.json"), JSON.stringify({ seats: [{ seat: "writer", files: [] }, { seat: "editor", files: [] }] }));
      },
      env: { NIRVANA_SEAT_LESSONS_DIR: lessonsDir },
    });
    const proposed = c.audit.find(l => l.event === "x_seat_lessons_proposed");
    expect(proposed).toMatchObject({ target_kind: "business", target_slug: "biz" });
    expect(proposed.lessons.map((l: any) => l.seat).sort()).toEqual(["editor", "writer"]);
    expect(c.stdout).toContain("nrv lessons digest");
    const files = fs.readdirSync(path.join(lessonsDir, "_proposals"));
    expect(files.length).toBe(2);
    const lesson = JSON.parse(fs.readFileSync(path.join(lessonsDir, "_proposals", files[0]), "utf8"));
    expect(lesson).toMatchObject({ status: "pending", entity: "biz", rule: "Keep every report to one page", level: "all", why: "inferred" });
    // Pending: no seat file yet.
    expect(fs.existsSync(path.join(lessonsDir, "biz"))).toBe(false);
  }, 30_000);

  test("the brief is read from the run's scaffold root: its blocking criterion is held to the claims", () => {
    // No _CLAIMS.json and a runtime that writes nothing: the blocking criterion
    // never gets its proof, which is serious, so the delivery is withheld.
    const c = runRevise({ "note.md": PASSING_MD }, { brief: BRIEF });
    expect(c.status).toBe(2);
    expect(events(c)).toContain("x_delivery_withheld");
    const status = JSON.parse(fs.readFileSync(path.join(c.oroot, "_STATUS.json"), "utf8"));
    expect(status.serious[0]).toContain("blocking criterion d1");
    // Every correction ran as the solo worker too.
    expect(c.roles.every(r => r === "solo")).toBe(true);
  }, 90_000);

  test("the ledger row of the run is carried to its terminal state", () => {
    let db = "";
    let runId = "";
    const c = runRevise({ "note.md": PASSING_MD }, {
      setup: (pid, home) => {
        db = path.join(home, "ledger.sqlite");
        const h = runLedger.openLedger(db);
        const row = runLedger.openRun(h, { traceId: pid, projectId: pid, projectRoot: null, targetSlug: "biz", targetKind: "business", runtime: "claude-code",
          meta: { mode: "solo", dispatch_role: "solo", runtime_source: "flag" } });
        runLedger.markState(h, row.run_id, "running");
        runId = row.run_id;
      },
    });
    expect(c.status).toBe(0);
    const h = runLedger.openLedger(db);
    const row = runLedger.getRun(h, runId)!;
    expect(row.state).toBe("delivered");
    expect(row.child_pid).toBeNull();
  }, 30_000);

  test("a revision keeps the folder the brief places the work in, and never asks to move it under the outputs root", () => {
    const site = path.join(TMP, `site-${Date.now()}`);
    fs.mkdirSync(site, { recursive: true });
    const c = runRevise({ "note.md": PASSING_MD, "_CLAIMS.json": JSON.stringify([{ id: "d1", evidence: "note.md:1-14, the whole report" }]) },
      { brief: BRIEF.replace("## Output\nnote.md", `## Output\nnote.md; the site in ${site}, fixed in place`) });
    expect(c.status).toBe(0);
    expect(c.prompt).toContain(`The brief places work in: ${site}.`);
    expect(c.prompt).toContain("never copy it under");
    expect(c.prompt).not.toContain("Rewrite or update the deliverables as files under");
  }, 30_000);

  test("a revision that takes over a live row records itself as its dispatcher, so stop reaches it", () => {
    // 2026-10-14: the supervisor's resume continued a `verifying` row whose
    // dispatcher had died hours before; the row kept that pid, and
    // `nrv run-track stop` found "no live process" while the revision judged.
    let db = "";
    let runId = "";
    const c = runRevise({ "note.md": PASSING_MD }, {
      setup: (pid, home) => {
        db = path.join(home, "ledger.sqlite");
        const h = runLedger.openLedger(db);
        const row = runLedger.openRun(h, { traceId: pid, projectId: pid, projectRoot: null, targetSlug: "biz", targetKind: "business", runtime: "claude-code",
          meta: { mode: "solo", dispatch_role: "solo", runtime_source: "flag", dispatcher_pid: 4242424, dispatcher_started_at: "long ago" } });
        runLedger.markState(h, row.run_id, "running");
        runLedger.markState(h, row.run_id, "verifying", { error: "the dispatcher died" });
        runId = row.run_id;
      },
    });
    expect(c.status).toBe(0);
    const row = runLedger.getRun(runLedger.openLedger(db), runId)!;
    expect(row.state).toBe("delivered");                     // the same row, carried on to its end
    expect(typeof row.meta.dispatcher_pid).toBe("number");
    expect(row.meta.dispatcher_pid).not.toBe(4242424);
    expect(c.audit.some(l => l.event === "x_ledger_meta_patched" && l.run_id === runId && (l.keys ?? []).includes("dispatcher_pid"))).toBe(true);
  }, 30_000);

  test("a squad run from before squad runs recorded their session runs a FRESH seeded session, never a refusal", () => {
    const c = runRevise({ "note.md": PASSING_MD }, { kind: "squad", noSessionFile: true, brief: "# Brief\n\nA short note for the client." });
    expect(c.status, c.stdout).toBe(0);
    expect(c.stdout).toContain("FRESH session");
    expect(c.prompt).not.toContain("--resume");
    expect(c.prompt).toContain("NEW session");
    expect(c.prompt).toContain("A short note for the client.");
    expect(c.audit.find(l => l.event === "x_revise_fresh_session")).toMatchObject({ reason: "legacy_run", target_kind: "squad", target_slug: "copy" });
    // The new session is recorded where the next revision reads it.
    const written = JSON.parse(fs.readFileSync(path.join(path.dirname(c.oroot), "squads", "copy", "session.json"), "utf8"));
    expect(written.session_id).toMatch(/^[0-9a-f-]{36}$/);
  }, 30_000);
});

describe("nrv revise continues a squad or agent-x worker like a business one", () => {
  test("a squad revision resumes the squad's session as `squad`, told to update its summary (no claims), and judges the result", () => {
    let db = "";
    let runId = "";
    const c = runRevise({ "note.md": PASSING_MD }, {
      kind: "squad",
      setup: (pid, home) => {
        // The squad run finished (delivered): the revision opens a new attempt of the trace.
        db = path.join(home, "ledger.sqlite");
        const h = runLedger.openLedger(db);
        const row = runLedger.openRun(h, { traceId: pid, projectId: pid, projectRoot: null, targetSlug: "copy", targetKind: "squad", runtime: "claude-code",
          meta: { mode: "squad-only", dispatch_role: "squad", runtime_source: "default" } });
        runLedger.markState(h, row.run_id, "running");
        runLedger.markState(h, row.run_id, "delivered");
        runId = row.run_id;
      },
    });
    expect(c.status, c.stdout).toBe(0);
    expect(c.runtimeCalls).toBe(1);
    expect(c.roles[0]).toBe("squad");
    expect(c.prompt).toContain("--resume");
    expect(c.prompt).toContain("sess-original");
    expect(c.prompt).toContain("End your turn with your summary of the work as your final answer");
    expect(c.prompt).not.toContain("_CLAIMS.json");
    expect(c.prompt).not.toContain(SOLO_ROLE_LINE);
    expect(c.audit.find(l => l.event === "revision_requested")).toMatchObject({ target_kind: "squad", target_slug: "copy", dispatch_role: "squad", business_slug: null });
    expect(events(c)).toContain("delivered");
    const h = runLedger.openLedger(db);
    const fresh = runLedger.findByTraceId(h, path.basename(path.dirname(c.oroot)))!;
    expect(fresh.run_id).not.toBe(runId);
    expect(fresh).toMatchObject({ target_kind: "squad", target_slug: "copy", state: "delivered" });
    expect(fresh.meta).toMatchObject({ revision_of: runId, dispatch_role: "squad" });
    // The revision's own dispatcher, not the earlier run's: `stop` ends this one.
    expect(typeof fresh.meta?.dispatcher_pid).toBe("number");
    expect(fresh.meta?.dispatcher_pid).not.toBe(runLedger.getRun(h, runId)!.meta?.dispatcher_pid);
  }, 30_000);

  test("an agent-x revision resumes the generalist's session as `agent-x`", () => {
    const c = runRevise({ "note.md": PASSING_MD }, { kind: "agent-x" });
    expect(c.status, c.stdout).toBe(0);
    expect(c.roles[0]).toBe("agent-x");
    expect(c.prompt).toContain("sess-original");
    expect(c.prompt).toContain("End your turn with your summary of the work as your final answer");
    expect(c.prompt).not.toContain("_CLAIMS.json");
    expect(c.audit.find(l => l.event === "revision_requested")).toMatchObject({ target_kind: "agent-x", dispatch_role: "agent-x" });
  }, 30_000);

  test("the corrections after a failed gate run as the same worker", () => {
    const c = runRevise({ "note.md": FAILING_MD }, { kind: "squad" });
    expect(c.status).toBe(0);
    expect(c.runtimeCalls).toBe(3);
    expect(c.roles.every(r => r === "squad")).toBe(true);
  }, 60_000);

  test("a run whose runtime returned no session id runs a FRESH session seeded with the brief, the deliverables, the findings and the change", () => {
    const c = runRevise({ "note.md": PASSING_MD }, {
      kind: "squad", sessionId: null, brief: "# Brief\n\nA letter for Eduarda, centred.",
      findings: "# Gate findings\n\n- html-layout: the title is not centred.",
    });
    expect(c.status, c.stdout).toBe(0);
    expect(c.runtimeCalls).toBe(1);
    expect(c.stdout).toContain("FRESH session");
    expect(c.stdout).toContain("returned no session id");
    expect(c.prompt).not.toContain("--resume");
    expect(c.prompt).toContain("--session-id");
    expect(c.prompt).toContain("A letter for Eduarda, centred.");
    expect(c.prompt).toContain(`The delivered work is in ${c.oroot}`);
    expect(c.prompt).toContain("the title is not centred");
    expect(c.prompt).toContain("shorten the text");
    expect(c.audit.find(l => l.event === "x_revise_fresh_session")).toMatchObject({ reason: "no_session_id", target_kind: "squad", previous_session_id: null });
    expect(c.audit.find(l => l.event === "revision_requested")).toMatchObject({ fresh_session: "no_session_id", session_id: null });
    // The fresh session is the one the next revision continues.
    const file = path.join(path.dirname(c.oroot), "squads", "copy", "session.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).session_id).toMatch(/^[0-9a-f-]{36}$/);
  }, 30_000);

  test("a session the runtime no longer knows: the resume is tried, then a FRESH seeded session runs, audited as resume_failed", () => {
    const c = runRevise({ "note.md": PASSING_MD }, { kind: "squad", missingSession: true, brief: "# Brief\n\nA short note." });
    expect(c.status, c.stdout).toBe(0);
    expect(c.runtimeCalls).toBe(2);
    const [first, second] = c.prompt.split("=== end of call ===");
    expect(first).toContain("--resume\nsess-original");
    expect(second).not.toContain("--resume");
    expect(second).toContain("NEW session");
    expect(second).toContain("A short note.");
    expect(c.audit.find(l => l.event === "x_revise_fresh_session")).toMatchObject({ reason: "resume_failed", previous_session_id: "sess-original" });
  }, 30_000);

  test("--runtime naming another runtime runs fresh there, never resumes a foreign id", () => {
    const c = runRevise({ "note.md": PASSING_MD }, {
      kind: "agent-x", args: ["{pid}", "shorten the text", "--runtime", "claude-code"],
      setup: (_pid, home) => {
        // The session belongs to codex; the owner asks for claude-code.
        const file = path.join(home, "outputs", `proj-revise-${caseSeq - 1}`, "agent-x", "session.json");
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.writeFileSync(file, JSON.stringify({ ...data, runtime: "codex", session_id: "codex-thread-1" }));
      },
    });
    expect(c.status, c.stdout).toBe(0);
    expect(c.prompt).not.toContain("codex-thread-1");
    expect(c.audit.find(l => l.event === "x_revise_fresh_session")).toMatchObject({ reason: "runtime_changed", previous_runtime: "codex", runtime: "claude-code" });
  }, 30_000);

  test("--last picks the newest run of the named worker, and resumes it", () => {
    const c = runRevise({ "note.md": PASSING_MD }, {
      kind: "squad", args: ["--last", "copy", "shorten the text"],
      setup: (_pid, home) => {
        // An older run of the same squad, and a newer one of another squad.
        for (const [run, squad, sid, age] of [["old-run", "copy", "sess-old", 3600], ["other-run", "design", "sess-other", -3600]] as const) {
          const dir = path.join(home, "outputs", run, "squads", squad);
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, "session.json");
          fs.writeFileSync(file, JSON.stringify({ project_id: run, target_kind: "squad", target_slug: squad, runtime: "claude-code", session_id: sid }));
          const t = new Date(Date.now() - age * 1000);
          fs.utimesSync(file, t, t);
        }
        const mine = path.join(home, "outputs", `proj-revise-${caseSeq - 1}`, "squads", "copy", "session.json");
        const t = new Date(Date.now() - 60_000);
        fs.utimesSync(mine, t, t);
      },
    });
    expect(c.status, c.stdout).toBe(0);
    expect(c.stdout).toContain("--last → proj-revise-");
    expect(c.prompt).toContain("--resume\nsess-original");
  }, 30_000);

  test("--last with nothing to continue is a clear refusal (exit 4)", () => {
    const c = runRevise({ "note.md": PASSING_MD }, { kind: "squad", args: ["--last", "nobody", "shorten"] });
    expect(c.status).toBe(4);
    expect(c.stdout).toContain("nrv run-track list");
    expect(c.runtimeCalls).toBe(0);
  }, 30_000);

  test("a route of several squads has no single session to continue: refused (exit 4)", () => {
    const c = runRevise({ "note.md": PASSING_MD }, {
      kind: "squad",
      setup: (pid, home) => {
        const other = path.join(home, "outputs", pid, "squads", "design");
        fs.mkdirSync(other, { recursive: true });
        fs.writeFileSync(path.join(other, "session.json"), JSON.stringify({ project_id: pid, target_kind: "squad", target_slug: "design", runtime: "claude-code", session_id: "sess-2" }));
      },
    });
    expect(c.status).toBe(4);
    expect(c.stdout).toContain("ran 2 workers (squad copy, squad design)");
    expect(c.runtimeCalls).toBe(0);
  }, 30_000);
});

describe("nrv revise — a conversation that cannot go on, and a revision that changed nothing", () => {
  /** agy's error on a conversation that had read dozens of images (2026-12-15). */
  const MEDIA_BUDGET = "agent executor error: generating and executing: resolving message[127] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824";

  /** The run's session on agy (conversation `conv-full`), and a fake `agy` that
   *  records each call as the fake claude does, then runs `body`. In it,
   *  `resumed` says whether the call continues a conversation and
   *  `applyChange()` writes note.md again, as a worker that did the work. */
  const onAgy = (body: string, extra?: (pid: string, home: string) => void) => (pid: string, home: string) => {
    const scaffold = path.join(home, "outputs", pid, "businesses", "biz");
    const sessionFile = path.join(scaffold, "session.json");
    const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    fs.writeFileSync(sessionFile, JSON.stringify({ ...session, runtime: "antigravity-cli", session_id: "conv-full" }, null, 2));
    writeFakeCli(path.join(home, "bin"), "agy", AGY_FAKE_PRELUDE + `
      import * as fs from "node:fs";
      const prompt = await agyPrompt();
      fs.appendFileSync(${JSON.stringify(path.join(home, "runtime-calls.log"))}, "call\\n");
      fs.appendFileSync(${JSON.stringify(path.join(home, "runtime-prompt.log"))}, agyArgv.join("\\n") + "\\n" + prompt + "\\n=== end of call ===\\n");
      const resumed = agyArgv.includes("--conversation");
      const note = ${JSON.stringify(path.join(scaffold, "deliverables", "note.md"))};
      const applyChange = () => fs.writeFileSync(note, fs.readFileSync(note));
      ${body}
    `);
    extra?.(pid, home);
  };
  const statusOf = (c: ReviseCase) => JSON.parse(fs.readFileSync(path.join(c.oroot, "_STATUS.json"), "utf8"));
  const ONE_RED_FRAME = "AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhmcmVlAAAAHG1kYXQAAAGzABAHAAABthYFGFBtgsgeDwAAA0Btb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAD6AABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACa3RyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAD6AAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAA+gAAAAAAAEAAAAAAeNtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAABAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAGObWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABTnN0YmwAAADqc3RzZAAAAAAAAAABAAAA2m1wNHYAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAETTGF2YzYyLjExLjEwMCBtcGVnNAAAAAAAAAAAAAAAAAAY//8AAABgZXNkcwAAAAADgICATwABAASAgIBBIBEAAAAAAw1AAAAAoAWAgIAvAAABsAEAAAG1iRMAAAEAAAABIADEjYgADQCEAhRjAAABskxhdmM2Mi4xMS4xMDAGgICAAQIAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAMNQAAAAKAAAAAYc3R0cwAAAAAAAAABAAAAAQAAQAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAAAFAAAAAEAAAAUc3RjbwAAAAAAAAABAAAALAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjIuMy4xMDA=";
  /** A file the fresh session must know by path only: the marker is in its bytes, never in a prompt. */
  const binary = (head: number[], marker: string) => Buffer.concat([Buffer.from(head), Buffer.from(`${marker} `.repeat(60))]);

  test("a resume that fails on agy's inline media budget runs once more in a FRESH session, told the files by path and never their content", () => {
    // A clip that plays, the marker in a box players skip: one that does not open is a serious finding of the gate.
    const clip = Buffer.concat([Buffer.from(ONE_RED_FRAME, "base64"), Buffer.from([0, 0, 0x20, 0]), Buffer.from("free"), Buffer.alloc(0x2000 - 8, "FRAME-BYTES-7f3a ")]);
    const plate = binary([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PIXEL-BYTES-9c1e");
    const c = runRevise({ "note.md": PASSING_MD, "clip.mp4": clip, "_work/plate-01.png": plate }, { setup: onAgy(`
      if (resumed) {
        console.error("AGY_ERROR: " + ${JSON.stringify(MEDIA_BUDGET)});
        agyReply({ conversation_id: "conv-full", is_error: true, error: ${JSON.stringify(MEDIA_BUDGET)} }, 3);
      }
      applyChange();
      agyReply({ conversation_id: "conv-fresh", status: "SUCCESS", response: "done" });
    `) });
    expect(c.status, c.stdout).toBe(0);
    expect(c.runtimeCalls).toBe(2);
    const [resume, fresh] = c.prompt.split("=== end of call ===");
    expect(resume).toContain("--conversation\nconv-full");
    expect(fresh).not.toContain("--conversation");
    expect(fresh).toContain("NEW session");
    expect(fresh).toContain(`${path.join(c.oroot, "clip.mp4")} (video/mp4, ${clip.length} bytes)`);
    expect(fresh).toContain(`${path.join(c.oroot, "_work", "plate-01.png")} (image/png, ${plate.length} bytes)`);
    expect(fresh).toContain(`${path.join(c.oroot, "note.md")} (text/markdown, `);
    for (const content of ["FRAME-BYTES-7f3a", "PIXEL-BYTES-9c1e", clip.toString("base64").slice(0, 40), plate.toString("base64").slice(0, 40), "The number that matters"]) {
      expect(fresh).not.toContain(content);
    }
    expect(c.audit.find(l => l.event === "x_revise_fresh_session")).toMatchObject({ reason: "session_saturated", previous_session_id: "conv-full" });
    expect(statusOf(c).changed_files).toEqual(["note.md"]);
    // The next revision continues the fresh conversation, not the saturated one.
    expect(JSON.parse(fs.readFileSync(path.join(c.oroot, "..", "session.json"), "utf8")).session_id).toBe("conv-fresh");
  }, spawnBudgetMs(3));

  test("a resume that ends at once without writing a file runs once more in a FRESH session, told the files by path", () => {
    const c = runRevise({ "note.md": PASSING_MD }, { setup: onAgy(`
      if (resumed) agyReply({ conversation_id: "conv-full", status: "SUCCESS", response: "" });
      applyChange();
      agyReply({ conversation_id: "conv-fresh", status: "SUCCESS", response: "done" });
    `) });
    expect(c.status, c.stdout).toBe(0);
    expect(c.runtimeCalls).toBe(2);
    const [resume, fresh] = c.prompt.split("=== end of call ===");
    expect(resume).toContain("--conversation\nconv-full");
    expect(fresh).not.toContain("--conversation");
    expect(fresh).toContain(`${path.join(c.oroot, "note.md")} (text/markdown, `);
    expect(fresh).not.toContain("The number that matters");
    expect(c.audit.find(l => l.event === "x_revise_fresh_session")).toMatchObject({ reason: "resume_no_work", previous_session_id: "conv-full" });
    expect(statusOf(c).changed_files).toEqual(["note.md"]);
  }, spawnBudgetMs(3));

  test("a session the run's last attempt left past agy's media budget is not resumed at all: the revision starts FRESH", () => {
    const c = runRevise({ "note.md": PASSING_MD }, { setup: onAgy(`
      if (resumed) { console.error("resumed a saturated conversation"); process.exit(9); }
      applyChange();
      agyReply({ conversation_id: "conv-fresh", status: "SUCCESS", response: "done" });
    `, (pid, home) => {
      const h = runLedger.openLedger(path.join(home, "ledger.sqlite"));
      const row = runLedger.openRun(h, { traceId: pid, projectId: pid, projectRoot: null, targetSlug: "biz", targetKind: "business", runtime: "antigravity-cli",
        sessionId: "conv-full", meta: { mode: "solo", dispatch_role: "solo", runtime_source: "flag" } });
      runLedger.markState(h, row.run_id, "running");
      runLedger.markState(h, row.run_id, "verifying", { error: `worker: ${MEDIA_BUDGET}` });
      runLedger.markState(h, row.run_id, "delivered");
    }) });
    expect(c.status, c.stdout).toBe(0);
    expect(c.runtimeCalls).toBe(1);
    expect(c.prompt).not.toContain("--conversation");
    expect(c.prompt).toContain("NEW session");
    expect(c.audit.find(l => l.event === "revision_requested")).toMatchObject({ fresh_session: "session_saturated", session_id: null });
  }, spawnBudgetMs(2));

  test("an ordinary failure of the resume is not run again: one call, the error reported, no change applied", () => {
    const ERROR = "agent executor error: tool call failed: invalid argument for write_file";
    const c = runRevise({ "note.md": PASSING_MD }, { setup: onAgy(`
      console.error("AGY_ERROR: " + ${JSON.stringify(ERROR)});
      agyReply({ conversation_id: "conv-full", is_error: true, error: ${JSON.stringify(ERROR)} }, 3);
    `) });
    expect(c.status).toBe(1);
    expect(c.runtimeCalls).toBe(1);
    expect(c.prompt).toContain("--conversation\nconv-full");
    expect(events(c)).toContain("revision_failed");
    expect(events(c)).not.toContain("x_revise_fresh_session");
    expect(c.audit.find(l => l.event === "x_revise_no_changes")?.error).toContain("invalid argument for write_file");
    expect(statusOf(c)).toMatchObject({ state: "no_changes_applied", changed_files: [] });
  }, spawnBudgetMs(2));

  test("a revision that changed no deliverable is NOT delivered: no_changes_applied, changed_files empty, the summary says so, exit 1", () => {
    let db = "";
    let runId = "";
    const c = runRevise({ "note.md": PASSING_MD, "_SUMMARY.md": "# Summary\n\nThe earlier delivery: the report." }, {
      // A fresh session from the start (no id to resume): one run, nothing to retry.
      sessionId: null, writes: false,
      setup: (pid, home) => {
        db = path.join(home, "ledger.sqlite");
        const h = runLedger.openLedger(db);
        const row = runLedger.openRun(h, { traceId: pid, projectId: pid, projectRoot: null, targetSlug: "biz", targetKind: "business", runtime: "claude-code",
          meta: { mode: "solo", dispatch_role: "solo", runtime_source: "flag" } });
        runLedger.markState(h, row.run_id, "running");
        runId = row.run_id;
      },
    });
    expect(c.status, c.stdout).toBe(1);
    expect(c.runtimeCalls).toBe(1);
    expect(c.stdout).toContain("No change applied");
    expect(statusOf(c)).toMatchObject({ state: "no_changes_applied", gate: "skipped", exit_code: 1, changed_files: [] });
    for (const e of ["verify_passed", "gate_passed", "gate_failed", "judge_invoked", "delivered"]) expect(events(c)).not.toContain(e);
    expect(c.audit.find(l => l.event === "x_revise_no_changes")).toMatchObject({ target_kind: "business", target_slug: "biz", error: null });
    // The account says it first, above the earlier delivery's own words (a run from before the account
    // moved into _STATUS.json: its _SUMMARY.md is read once and left as it was).
    const summary: string = statusOf(c).summary;
    expect(summary.startsWith("<!-- nrv:revision-note -->")).toBe(true);
    expect(summary).toContain("No change applied");
    expect(summary).toContain('asked: "shorten the text"');
    expect(summary).toContain("The earlier delivery: the report.");
    const row = runLedger.getRun(runLedger.openLedger(db), runId)!;
    expect(row.state).toBe("failed");
    expect(row.meta.no_changes_applied).toBe(true);
    expect(row.last_error).toContain("changed no deliverable");
  }, spawnBudgetMs(2));

  test("a revision that changed files lists the deliverables it changed in changed_files, and nothing of its run state", () => {
    const c = runRevise({ "note.md": PASSING_MD, "other.md": PASSING_MD, "_SUMMARY.md": "# Summary\n\nThe report." }, {
      writes: { "note.md": `${PASSING_MD}\n\nThe revision added this closing line.\n`, "_work/scratch.txt": "notes", "_SUMMARY.md": "# Summary\n\nThe revised report." },
    });
    expect(c.status, c.stdout).toBe(0);
    expect(statusOf(c)).toMatchObject({ state: "delivered", changed_files: ["note.md"] });
    expect(c.stdout).toContain("Changed:      note.md (changed_files in _STATUS.json)");
    expect(events(c)).not.toContain("x_revise_no_changes");
  }, spawnBudgetMs(2));
});
