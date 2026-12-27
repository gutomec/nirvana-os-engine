// runtime-calls.e2e.test.ts — a business, or a squad dispatched on its own, asks
// another runtime for a piece of its work, end to end and within its quota.
//
// What runs is real up to the two programs: `nrv dispatch` and `nrv revise`
// start a fake `claude` as the worker, the worker runs `nrv exec` itself, and
// that starts a fake `codex` in the folder of the call. Each test gives the
// worker a plan (the commands it runs) and reads what it got back.
//
// Hermetic: temporary home, stores and project; no LLM and no network.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseAuditLine } from "../../_shared/lib/cloudevents.js";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const script = (name: string) => path.join(SKILLS, "harness", "scripts", `${name}.ts`);

// The worker: runs its plan (a list of steps; a step with several commands runs
// them together), copies every file the calls brought into its delivery, and
// delivers a page. `log` is what each command returned.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const prompt = await Bun.stdin.text();
const cap = process.env.FAKE_CAPTURE_DIR;
const at = (flag) => process.argv[process.argv.indexOf(flag) + 1] ?? "";
fs.appendFileSync(path.join(cap, "claude.jsonl"), JSON.stringify({
  role: process.env.NIRVANA_DISPATCH_ROLE ?? null, resume: process.argv.includes("--resume"),
  told: prompt + "\n" + process.argv.join("\n"),
}) + "\n");
const out = process.env.FAKE_OUTPUTS_ROOT;
fs.mkdirSync(out, { recursive: true });
const plan = JSON.parse(process.env.FAKE_PLAN || "[]");
for (const step of plan) {
  await Promise.all(step.map(async ([name, ...args]) => {
    const p = Bun.spawn([process.execPath, path.join(process.env.FAKE_SCRIPTS, (name === "scaffold" ? "../../_shared/scripts/" : "") + name + ".ts"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
    fs.appendFileSync(path.join(cap, "worker.jsonl"), JSON.stringify({ command: [name, ...args].join(" "), code, stdout, stderr }) + "\n");
    if (name === "exec" && code === 0 && args.includes("--json")) {
      for (const f of JSON.parse(stdout).files ?? []) fs.copyFileSync(f.path, path.join(out, path.basename(f.path)));
    }
  }));
}
fs.writeFileSync(path.join(out, "report.html"), "<!doctype html><html><head><title>Delivery</title></head><body><main><h1>Final delivery</h1><p>This local fixture contains enough structured content for deterministic validation of the gate.</p><p>The manifest, quality gate and publication stages all run without network access or an external runtime. " + Date.now() + "</p></main></body></html>", "utf8");
fs.writeFileSync(path.join(out, "_SUMMARY.md"), "Delivered report.html.", "utf8");
fs.writeFileSync(path.join(out, "_CLAIMS.json"), JSON.stringify([{ id: "d1", evidence: "report.html:1, the final delivery heading" }]), "utf8");
const session = process.argv.includes("--resume") ? at("--resume") : process.argv.includes("--session-id") ? at("--session-id") : "sess-worker";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: session, total_cost_usd: 0.01 }));
`;

// The called runtime: makes one image in the folder it was started in. Words of
// the request change that: NO-USAGE, SLOW, OPEN-OTHERS.
const FAKE_CODEX = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const argv = Bun.argv.slice(2);
const request = await Bun.stdin.text();
const cap = process.env.FAKE_CAPTURE_DIR;
const line = (o) => console.log(JSON.stringify(o));
fs.appendFileSync(path.join(cap, "codex.jsonl"), JSON.stringify({
  role: process.env.NIRVANA_DISPATCH_ROLE ?? null, cwd: process.cwd(), subagents: !argv.includes("agents.enabled=false"), pid: process.pid, told: request,
}) + "\n");
if (request.includes("NO-USAGE")) {
  line({ type: "thread.started", thread_id: "thread-none" });
  line({ type: "error", message: "You've hit your usage limit. Upgrade to Pro or try again in 3 hours." });
  process.exit(1);
}
if (request.includes("OPEN-OTHERS")) {
  for (const [name, ...args] of [
    ["exec", "--runtime=claude-code", "--piece=x", "answer this"],
    ["dispatch", "--squad", "ledger", "--brief-file", process.env.FAKE_BRIEF, "--exec"],
    ["schedule", "add", "--in", "1h", "--squad", "ledger", "--brief", "close the month"],
  ]) {
    const p = Bun.spawnSync([process.execPath, path.join(process.env.FAKE_SCRIPTS, name + ".ts"), ...args], { stdin: "ignore" });
    fs.appendFileSync(path.join(cap, "inside.jsonl"), JSON.stringify({ name, code: p.exitCode, stderr: p.stderr.toString() }) + "\n");
  }
}
if (request.includes("SLOW")) await new Promise((r) => setTimeout(r, 1500));
if (request.includes("VERY-SLOW")) await new Promise((r) => setTimeout(r, 60000));
const name = /file ([\w-]+\.png)/.exec(request)?.[1] ?? "image.png";
fs.writeFileSync(path.join(process.cwd(), name), "PNG made by codex " + name);
fs.writeFileSync(argv[argv.indexOf("-o") + 1], "Made " + name);
line({ type: "thread.started", thread_id: "thread-" + path.basename(process.cwd()) });
line({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
`;

const briefWith = (calls: string | null) => [
  "Goal: Produce the final report in report.html, with its images", "",
  "Request: Produce the final report in report.html", "",
  "Deliver: report.html", "",
  ...(calls === null ? [] : [`Runtime calls: ${calls}`, ""]),
  "Done when:", "- report.html exists with a heading (blocking)", "",
].join("\n");

type Step = string[][];
const call = (piece: string, request: string, ...flags: string[]) => ["exec", "--runtime=codex", "--work", "--json", `--piece=${piece}`, ...flags, request];

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

function fixture() {
  const root = makeTempRoot("nrv-runtime-calls-"); roots.push(root);
  const home = path.join(root, "home");
  const projectRoot = path.join(root, "project");
  const bin = path.join(root, "bin");
  const capture = path.join(root, "capture");
  const out = path.join(root, "deliverables");
  for (const d of [path.join(projectRoot, ".nirvana"), capture, home]) fs.mkdirSync(d, { recursive: true });

  const biz = path.join(home, "businesses", "fixture-biz");
  fs.mkdirSync(path.join(biz, "employees"), { recursive: true });
  fs.writeFileSync(path.join(biz, "business.yaml"), ["name: fixture-biz", "author: nirvana-os", "version: 1.0.0", "protocol: '2.0'",
    "description: A fixture business used by the runtime calls test.", "domains:", "  - testing",
    "runtime_requirements:", "  minimum:", "    - runtime: claude-code", ""].join("\n"), "utf8");
  fs.writeFileSync(path.join(biz, "org-chart.yaml"), ["chart:", "- employee: synth", "  reports: []", "  direct_reports: []", ""].join("\n"), "utf8");
  fs.writeFileSync(path.join(biz, "employees", "synth.md"), "---\nname: synth\nrole: synthesizer\ndescription: Writes the final deliverable.\nis_brief_intake: true\n---\n\n# synth\n", "utf8");

  const squad = path.join(home, "squads", "ledger");
  fs.mkdirSync(path.join(squad, "agents"), { recursive: true });
  fs.writeFileSync(path.join(squad, "agents", "closer.md"), "# closer\n", "utf8");
  fs.writeFileSync(path.join(squad, "squad.yaml"), [
    "name: ledger", "version: 1.0.0", 'protocol: "5.0"', "description: Closes the month and states its total.",
    "experimental_domains: true", "components:", "  agents: [closer.md]", "  tasks: []", "  workflows: []", "capabilities:",
    "  - id: finance.close.execute", "    description: Close the month and state the total.", "    domains: [finance]", "    produces: [report]",
    '    examples: ["close the month"]', "    invoke:", "      type: agent", "      ref: closer", "",
  ].join("\n"), "utf8");

  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  writeFakeCli(bin, "codex", FAKE_CODEX);
  // Another runtime this machine has and a work may not call.
  writeFakeCli(bin, "agy", "process.exit(1);\n");
  const briefFile = path.join(root, "brief.md");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR|CLAUDE_CODE_AUTO_COMPACT_WINDOW)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), BUSINESSES_DIR: path.join(home, "businesses"),
    NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_PROJECT_ROOT: projectRoot, NIRVANA_HOST_RUNTIME: "claude-code", NRV_HOST_ANCESTRY: "0",
    NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"),
    NIRVANA_RUNTIME_CALLS_DB: path.join(root, "calls.sqlite"), NIRVANA_SCHEDULE_SYSTEM: "off",
    HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0",
    NIRVANA_PROFILE: "economy", NIRVANA_JUDGE_ENABLED: "false", NIRVANA_HTML_LAYOUT: "0", NIRVANA_NOTIFY_ON_FINISH: "off",
    FAKE_OUTPUTS_ROOT: out, FAKE_CAPTURE_DIR: capture, FAKE_SCRIPTS: path.join(SKILLS, "harness", "scripts"), FAKE_BRIEF: briefFile,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  const lines = (file: string) => {
    const f = path.join(capture, file);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>) : [];
  };
  const run = (name: string, args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [script(name), ...args], { cwd: projectRoot, encoding: "utf8", env: { ...env, ...extra } });
  return {
    root, out, projectRoot, capture, run,
    dispatch(target: string[], brief: string, plan: Step[], extra: Record<string, string> = {}) {
      fs.writeFileSync(briefFile, brief, "utf8");
      return run("dispatch", [...target, "--brief-file", briefFile, "--exec", "--project", "proj", "--outputs-root", out, "--max-revisions", "0", "--no-judge"],
        { FAKE_PLAN: JSON.stringify(plan), ...extra });
    },
    revise: (change: string, plan: Step[]) => run("revise", ["proj", change, "--no-color"], { FAKE_PLAN: JSON.stringify(plan) }),
    /** What each command of the worker returned, in the order it ended. */
    worker: () => lines("worker.jsonl"),
    claude: () => lines("claude.jsonl"),
    codex: () => lines("codex.jsonl"),
    inside: () => lines("inside.jsonl"),
    record: () => JSON.parse(run("exec", ["--calls", "proj", "--json"]).stdout),
    audit: () => {
      const dir = path.join(root, "logs");
      return (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []).flatMap((day) => {
        const file = path.join(dir, day, "audit.jsonl");
        return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => parseAuditLine(l) as Record<string, any>) : [];
      });
    },
  };
}
const BIZ = ["fixture-biz"];
const SQUAD = ["--squad", "ledger"];
const said = (r: { stdout: string | null; stderr: string | null }) => `${r.stdout}\n${r.stderr}`;

describe("a business at work", () => {
  test("creates no team: the request is refused, nothing is written, and the work goes on to its delivery", () => {
    const fx = fixture();
    const about = "Writes the month's report from its ledger, one page.";
    const r = fx.dispatch(BIZ, briefWith(null), [[["scaffold", "squad", "made-inside", "--description", about, "--global"]], [["scaffold", "business", "made-inside", "--description", about, "--project"]]]);
    expect(r.status, said(r)).toBe(0);
    const tries = fx.worker();
    expect(tries.map((t) => t.code !== 0 && t.stderr.includes("work in progress makes no"))).toEqual([true, true]);
    expect(fs.existsSync(path.join(fx.root, "home", "squads", "made-inside"))).toBe(false);
    expect(fs.existsSync(path.join(fx.projectRoot, ".nirvana", "businesses", "made-inside"))).toBe(false);
    expect(fs.existsSync(path.join(fx.out, "report.html"))).toBe(true);
  }, 60_000);
});

describe("a piece made by another runtime", () => {
  test("a business on claude-code asks codex for an image: the file reaches the delivery, and the record says who made it", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, images, up to 5"), [[call("cover", "make the cover, file cover.png")]]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.worker()[0].code, fx.worker()[0].stderr).toBe(0);
    expect(fs.readFileSync(path.join(fx.out, "cover.png"), "utf8")).toBe("PNG made by codex cover.png");

    // The called runtime worked in a folder of its own, as the role that opens nothing, with its subagents off.
    const [codex] = fx.codex();
    expect(codex.role).toBe("exec");
    expect(codex.subagents).toBe(false);
    expect(codex.cwd).toContain(path.join("calls", "01-cover"));
    expect(codex.told).toContain("Do this one piece yourself");

    // The record: a program can tell that this file of the delivery came from codex.
    const record = fx.record();
    expect(record).toMatchObject({ project: "proj", target: "business fixture-biz", calls: 5, used: 1, left: 4, runtimes: ["codex"] });
    expect(record.made[0]).toMatchObject({ piece: "cover", runtime: "codex", state: "answered" });
    expect(record.made[0].duration_ms).toBeGreaterThan(0);
    const delivered = new Bun.CryptoHasher("sha256").update(fs.readFileSync(path.join(fx.out, "cover.png"))).digest("hex");
    expect(record.made[0].files.map((f: any) => [path.basename(f.path), f.sha256])).toEqual([["cover.png", delivered]]);
    expect(fx.audit().find((e) => e.event === "x_exec_passthrough")).toMatchObject({ project_id: "proj", piece: "cover", state: "answered", files: 1, calls_left: 4 });
    // The worker was told of it: the quota, and how a call is made.
    expect(fx.claude()[0].told).toContain("CALLING ANOTHER RUNTIME");
    expect(fx.claude()[0].told).toContain("The whole work has 5 calls, corrections included");
    // Never the request itself: an image description may carry anything.
    expect(fs.readFileSync(path.join(fx.root, "calls.sqlite")).toString("latin1")).not.toContain("make the cover");
  }, 60_000);

  test("in the background: the call is taken before the job exists, and the answer comes by nrv job wait", () => {
    const fx = fixture();
    // The plan cannot read the job id, so the worker waits on the newest job through `job list`.
    const r = fx.dispatch(BIZ, briefWith("codex, up to 1"), [
      [["exec", "--runtime=codex", "--work", "--detach", "--piece=cover", "make SLOW the cover, file cover.png"]],
      [["exec", "--calls", "--json"], call("back", "make the back, file back.png")],
    ]);
    expect(r.status, said(r)).toBe(0);
    const [started, ...then] = fx.worker();
    expect(started.code, started.stderr).toBe(0);
    expect(started.stdout.trim()).toMatch(/^job-/);
    expect(started.stderr).toContain("0 calls left for this work");
    // Taken as the job started: with a quota of one there is nothing for a second.
    const listed = then.find((s) => s.command.includes("--calls"))!;
    expect(JSON.parse(listed.stdout)).toMatchObject({ used: 1, left: 0, made: [{ piece: "cover", state: "running" }] });
    expect(then.find((s) => s.command.includes("back"))!.code).toBe(3);
  }, 60_000);

  test("a worker that ends takes its running calls with it", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, up to 2"), [[["exec", "--runtime=codex", "--work", "--detach", "--piece=cover", "make VERY-SLOW the cover"]], [["job", "list"]]]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.record().made[0]).toMatchObject({ state: "ended", error: "the worker that asked for it ended first" });
    for (const { pid } of fx.codex()) expect(() => process.kill(pid, 0)).toThrow();
  }, 60_000);

  test("what it called opens no runtime, no squad and no schedule", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, up to 5"), [[call("cover", "OPEN-OTHERS, file cover.png")]]);
    expect(r.status, said(r)).toBe(0);
    const inside = fx.inside();
    expect(inside.map((i) => i.name)).toEqual(["exec", "dispatch", "schedule"]);
    for (const i of inside) {
      expect(i.code, i.stderr).not.toBe(0);
      expect(i.stderr).toContain("refused");
    }
    // Three refusals and nothing else: one worker, one called runtime.
    expect([fx.claude().length, fx.codex().length]).toEqual([1, 1]);
    expect(fx.record().used).toBe(1);
    expect(JSON.parse(fx.run("schedule", ["list", "--json"]).stdout).schedules ?? []).toEqual([]);
  }, 60_000);

  test("a squad dispatched on its own does the same, and still opens no squad, no business and no schedule", () => {
    const fx = fixture();
    const brief = path.join(fx.root, "brief.md");
    const r = fx.dispatch(SQUAD, briefWith("codex, up to 2"), [
      [call("cover", "make the cover, file cover.png")],
      [["dispatch", "--squad", "ledger", "--brief-file", brief, "--exec"]],
      [["dispatch", "fixture-biz", "--brief-file", brief, "--exec"]],
      [["schedule", "add", "--in", "1h", "--squad", "ledger", "--brief", "close the month"]],
    ]);
    expect(r.status, said(r)).toBe(0);
    const [image, squad, business, schedule] = fx.worker();
    expect(image.code, image.stderr).toBe(0);
    expect(fs.existsSync(path.join(fx.out, "cover.png"))).toBe(true);
    for (const refused of [squad, business, schedule]) {
      expect(refused.code, refused.stderr).not.toBe(0);
      expect(refused.stderr).toContain("refused");
    }
    expect(fx.claude().map((c) => c.role)).toEqual(["squad"]);
    expect(fx.record()).toMatchObject({ target: "squad ledger", used: 1, left: 1 });
  }, 60_000);
});

describe("the quota", () => {
  test("three calls: the fourth is refused, and a revision goes on with the same balance", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, images, up to 3"), [[call("one", "first, file one.png")], [call("two", "second, file two.png")]]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.record()).toMatchObject({ used: 2, left: 1 });

    const revision = fx.revise("use a blue cover", [[call("three", "third, file three.png")], [call("four", "fourth, file four.png")]]);
    expect(revision.status, said(revision)).toBe(0);
    const [, , third, fourth] = fx.worker();
    expect(third.code, third.stderr).toBe(0);
    expect(fourth.code).toBe(3);
    expect(fourth.stderr).toContain("the 3 calls of this work are used, corrections included");
    expect(JSON.parse(fourth.stdout)).toMatchObject({ ok: false, refused: true, calls_left: 0 });
    expect(fx.codex()).toHaveLength(3);
    expect(fx.record()).toMatchObject({ calls: 3, used: 3, left: 0 });
    expect(fx.claude()[1].told).toContain("1 left");
  }, 90_000);

  test("a revision in which the person declares more raises the total, and nothing used comes back", () => {
    const fx = fixture();
    expect(fx.dispatch(BIZ, briefWith("codex, up to 1"), [[call("one", "first, file one.png")]]).status).toBe(0);
    const r = fx.revise("Goal: two more images\n\nRuntime calls: codex, up to 3\n", [[call("two", "second, file two.png")], [call("three", "third, file three.png")], [call("four", "fourth")]]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.worker().map((w) => w.code)).toEqual([0, 0, 0, 3]);
    expect(fx.record()).toMatchObject({ calls: 3, used: 3, left: 0 });
  }, 90_000);

  test("one call left and two requests at the same time: one agent opens", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, up to 1"), [[call("left", "SLOW, file left.png"), call("right", "SLOW, file right.png")]]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.worker().map((w) => w.code).sort()).toEqual([0, 3]);
    expect(fx.codex()).toHaveLength(1);
  }, 60_000);

  test("three run at the same time; a fourth waits, and is not counted", () => {
    const fx = fixture();
    const four = ["a", "b", "c", "d"].map((p) => call(p, `SLOW ${p}, file ${p}.png`));
    const r = fx.dispatch(BIZ, briefWith("codex, up to 10"), [four]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.worker().map((w) => w.code).sort((a, b) => a - b)).toEqual([0, 0, 0, 75]);
    expect(fx.record()).toMatchObject({ used: 3, left: 7 });
  }, 60_000);

  test("three tries for one piece, under any spelling, and never the same request twice", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, up to 10"), [
      [call("Cover", "try 1, file c.png")], [call("cover", "try 1, file c.png")],
      [call("cover", "try 2, file c.png")], [call("COVER ", "try 3, file c.png")], [call("cover", "try 4, file c.png")],
    ]);
    expect(r.status, said(r)).toBe(0);
    const w = fx.worker();
    expect(w.map((s) => s.code)).toEqual([0, 3, 0, 0, 3]);
    expect(w[1].stderr).toContain("this exact request was already made");
    expect(w[4].stderr).toContain("already asked 3 times");
    expect(fx.codex()).toHaveLength(3);
  }, 60_000);

  test("without a line in the brief: ten calls, to the other runtimes installed here; the person's own calls are not counted", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith(null), [[call("one", "first, file one.png")], [["exec", "--runtime=claude-code", "--piece=x", "hello"]], [["exec", "--runtime=antigravity-cli", "--piece=x", "hello"]], [["exec", "--runtime=codex", "no piece named"]]]);
    expect(r.status, said(r)).toBe(0);
    const [ok, own, other, noPiece] = fx.worker();
    expect(ok.code, ok.stderr).toBe(0);
    expect([own.code, other.code, noPiece.code]).toEqual([3, 3, 4]);
    expect(own.stderr).toContain("this work may call codex, not claude-code");
    expect(other.stderr).toContain("may not call antigravity-cli");
    expect(fx.record()).toMatchObject({ calls: 10, used: 1, left: 9 });
    const mine = fx.run("exec", ["--runtime=codex", "--json", "a question of mine"]);
    expect(mine.status, said(mine)).toBe(0);
    expect(fx.record().used).toBe(1);
  }, 60_000);

  test("none: the worker is told of no door, and has none", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("none"), [[call("one", "first")]]);
    expect(r.status, said(r)).toBe(0);
    expect(fx.worker()[0].code).toBe(3);
    expect(fx.claude()[0].told).not.toContain("CALLING ANOTHER RUNTIME (this run only)");
    expect(fx.codex()).toHaveLength(0);
  }, 60_000);
});

describe("when the other runtime cannot answer", () => {
  test("out of usage: the next call is refused before anything opens, and the worker is told to deliver the rest and list what is missing", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, images, up to 10"), [[call("one", "NO-USAGE, file one.png")], [call("two", "second, file two.png")], [call("three", "third, file three.png")]]);
    expect(r.status, said(r)).toBe(0);
    const [first, second, third] = fx.worker();
    expect(first.code).toBe(1);
    expect([second.code, third.code]).toEqual([3, 3]);
    expect(second.stderr).toContain("Do not call it");
    expect(second.stderr).toContain("list in your account of the work which pieces are missing and why");
    expect(fx.codex()).toHaveLength(1);
    const record = fx.record();
    expect(record.made.map((m: any) => m.state)).toEqual(["out_of_usage"]);
    expect(record.closed.codex).toContain("usage limit");
    expect(fx.audit().filter((e) => e.event === "x_runtime_call_refused")).toHaveLength(2);
  }, 60_000);

  test("a call past its time ends, counts and says so", () => {
    const fx = fixture();
    const r = fx.dispatch(BIZ, briefWith("codex, up to 2"), [[call("one", "VERY-SLOW, file one.png")]], { NIRVANA_RUNTIME_CALL_TIMEOUT_MIN: "0.02" });
    expect(r.status, said(r)).toBe(0);
    expect(fx.worker()[0].code).toBe(1);
    expect(fx.record()).toMatchObject({ used: 1, left: 1, made: [{ state: "timeout" }] });
  }, 60_000);
});

describe("a request the work cannot do stops before it starts", () => {
  test.each([
    ["a runtime a work may not call", "antigravity, images, up to 5", "may not call: only codex and claude-code"],
    ["more calls than a work may make", "codex, up to 60", "asks for 60 calls and a work may make 40 at most"],
    ["no runtime named", "images, up to 5", "names no runtime"],
  ])("%s", (_what, line, expected) => {
    const fx = fixture();
    for (const target of [BIZ, SQUAD]) {
      const r = fx.dispatch(target, briefWith(line), []);
      expect(r.status).toBe(4);
      expect(r.stderr).toContain(expected);
    }
    expect([fx.claude().length, fx.codex().length]).toEqual([0, 0]);
    expect(fs.existsSync(fx.out)).toBe(false);
    expect(fs.existsSync(path.join(fx.projectRoot, "outputs"))).toBe(false);
  }, 60_000);

  test("nrv brief check says it first, and asks for the count when the brief only orders the calls", () => {
    const fx = fixture();
    const file = path.join(fx.root, "b.md");
    fs.writeFileSync(file, briefWith("antigravity, up to 5"), "utf8");
    const bad = fx.run("brief", ["check", file]);
    expect(bad.status).toBe(1);
    expect(said(bad)).toContain("may not call");
    fs.writeFileSync(file, briefWith(null).replace("Deliver: report.html", 'Deliver: report.html, its images made with `nrv exec --runtime=codex --work "<request>"`'), "utf8");
    const uncounted = fx.run("brief", ["check", file]);
    expect(said(uncounted)).toContain("does not say how many times");
    fs.writeFileSync(file, briefWith("codex, images, up to 25"), "utf8");
    expect(said(fx.run("brief", ["check", file]))).not.toContain("Runtime calls");
  }, 60_000);
});
