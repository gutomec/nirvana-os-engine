// work-judge.e2e.test.ts — a work done in two dispatches is judged once, whole.
//
//   - a part (`--part-of`) is never judged, and says so in its _STATUS.json;
//   - `nrv work judge` refuses while a part is missing its delivery, then reads
//     every part in ONE call, with what each was asked and the whole request;
//   - a problem goes to the session that made the file, and to no other;
//   - only what changed is judged again, and asked later nothing is paid twice.
//
// Hermetic: a fake `claude` CLI that is worker and judge, a temporary HOME and
// ledger, the repository skills, no LLM and no network.
import { listJobs, openJobStore } from "../../_shared/lib/job-store.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readRunEvents } from "../../_shared/lib/run-events.ts";
import { findChrome } from "../../_shared/lib/find-chrome.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const script = (name: string) => path.join(SKILLS, "harness", "scripts", `${name}.ts`);
const filler = "This sentence only gives the file enough body to count as a deliverable of the run. ".repeat(5);

// The worker writes what FAKE_FILE/FAKE_TEXT say and answers with a session named
// after the file. Resumed, it writes the corrected text. The judge answers from a
// queue of files in FAKE_CAPTURE_DIR/answers, one per call.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const capture = process.env.FAKE_CAPTURE_DIR;
const argv = process.argv.slice(2);
const said = fs.readFileSync(0, "utf8") + "\n" + argv.join("\n");
const judging = said.includes("You judge ONE finished work");
const resumed = argv.includes("--resume") ? argv[argv.indexOf("--resume") + 1] : null;
const n = fs.readdirSync(capture).filter((f) => f.startsWith("call-")).length + 1;
fs.writeFileSync(path.join(capture, "call-" + String(n).padStart(2, "0") + ".json"), JSON.stringify({ judging, resumed, said }));
let result = "done", session = resumed ?? "sess-" + process.env.FAKE_FILE;
if (judging) {
  const queue = path.join(capture, "answers");
  const next = fs.readdirSync(queue).sort()[0];
  result = fs.readFileSync(path.join(queue, next), "utf8");
  fs.rmSync(path.join(queue, next));
  session = "sess-judge";
} else if (said.includes("You are the quality judge")) {
  result = fs.readFileSync(path.join(capture, "verdict.json"), "utf8");
} else if (resumed) {
  const file = fs.readFileSync(path.join(capture, resumed), "utf8");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("Acmee", "Acme"));
} else {
  // A node of a plan: its folder is in its prompt, and it writes one file named after it.
  const node = process.env.FAKE_OUT ? null : /([^\s"'${"`"}]+[\\/](?:agents|deliverables)[\\/]([a-z-]+)[\\/]outputs)/.exec(said);
  const out = process.env.FAKE_OUT ?? node[1], name = process.env.FAKE_FILE ?? node[2] + ".md";
  if (node) session = "sess-" + node[2];
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, name);
  fs.writeFileSync(file, process.env.FAKE_TEXT);
  fs.writeFileSync(path.join(capture, session), file);
}
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: session, total_cost_usd: 0.01 }));
`;

let root = "", projectRoot = "", capture = "";
const env: Record<string, string> = {};
beforeAll(() => {
  root = makeTempRoot("nrv-work-judge-");
  const home = path.join(root, "home");
  projectRoot = path.join(root, "project");
  capture = path.join(root, "capture");
  fs.mkdirSync(path.join(projectRoot, ".nirvana"), { recursive: true });
  fs.mkdirSync(path.join(capture, "answers"), { recursive: true });
  // On Windows a Chrome whose person has no AppData folder never starts.
  fs.mkdirSync(path.join(home, "AppData", "Local"), { recursive: true });
  const bin = path.join(root, "bin");
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_PROJECT_ROOT: projectRoot,
    NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_AGENT_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"),
    HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0",
    NIRVANA_JUDGE_ENABLED: "reports", NIRVANA_HTML_LAYOUT: "0", NRV_HOST_ANCESTRY: "0", FAKE_CAPTURE_DIR: capture,
    PATH: [bin, env.PATH ?? ""].join(path.delimiter),
  });
});
afterAll(() => removeDir(root));

const run = (name: string, args: string[], extra: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [script(name), ...args], { cwd: projectRoot, env: { ...env, ...extra }, encoding: "utf8", windowsHide: true });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
};
const calls = () => fs.readdirSync(capture).filter((f) => f.startsWith("call-")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(capture, f), "utf8")) as { judging: boolean; resumed: string | null; said: string });
const outDir = (project: string) => path.join(root, "out", project);
const status = (project: string) => JSON.parse(fs.readFileSync(path.join(outDir(project), "_STATUS.json"), "utf8"));
const answer = (n: number, value: unknown) => fs.writeFileSync(path.join(capture, "answers", `${n}.json`), JSON.stringify(value));
const part = (project: string, file: string, text: string, brief: string, extra: string[] = []) => run("dispatch", ["--agent-x", brief, ...extra, "--exec", "--project", project, "--part-of", "brand", "--outputs-root", outDir(project), "--no-auto-skills"],
  { FAKE_OUT: outDir(project), FAKE_FILE: file, FAKE_TEXT: text });

describe("a work of two parts", () => {
  test("a part is delivered without a judge and says whose part it is", () => {
    const a = part("identity", "identity.md", `# Identity\n\nThe brand is called Acme. ${filler}`, "Define the identity of the brand in identity.md");
    expect(a.out).toContain("Part ready");
    expect(a.code).toBe(0);
    expect(status("identity")).toMatchObject({ state: "delivered", gate: "skipped", part_of: "brand" });
    expect(a.out).toContain("nrv work judge brand");
    expect(calls().some((c) => c.judging)).toBe(false);
    // The sheet the parts share is made with the first of them, which is told of it.
    const facts = path.join(projectRoot, "outputs", "brand", "judgment", "FACTS.md");
    expect(calls().at(-1)!.said).toContain(facts);
    fs.appendFileSync(facts, "- name of the brand: Acme (identity)\n");
  }, spawnBudgetMs(2));

  test("a part that ended without a delivery is named, and the work is not judged", () => {
    const b = part("page", "page.md", "", "Write the front page of the brand in page.md");
    expect(b.code).not.toBe(0);
    const r = run("work", ["judge", "brand"]);
    expect(r.code).toBe(4);
    expect(r.out).toContain("page--agent-x");
    expect(calls().some((c) => c.judging)).toBe(false);
  }, spawnBudgetMs(3));

  test("ready, it is judged once with every part, and the problem goes to the session that made it", () => {
    const page = part("page", "page.md", `# Acmee\n\nWelcome to Acmee. ${filler}`, "Write the front page of the brand in page.md", ["--run-id", "run_page-2"]);
    expect(page.code, page.out).toBe(0);
    const before = calls().length;
    answer(1, { problems: [{ part: "B", file: "F2", severity: "high", issue: "The page calls the brand Acmee; the identity says Acme.", suggested_fix: "Write Acme." }], fixed: [] });
    answer(2, { problems: [], fixed: ["P1"] });
    const request = path.join(root, "request.md");
    fs.writeFileSync(request, "Create the identity of my brand and then its front page.");
    const r = run("work", ["judge", "brand", `--request-file=${request}`]);
    expect(r.out).toContain("✓ Delivered: brand, 2 part(s) judged together after 1 correction round(s)");
    expect(r.code).toBe(0);

    const made = calls().slice(before);
    expect(made.map((c) => (c.judging ? "judge" : c.resumed))).toEqual(["judge", "sess-page.md", "judge"]);
    // The part that came later read the first one's facts, and so did the judge.
    expect(calls()[before - 1].said).toContain("- name of the brand: Acme (identity)");
    expect(made[0].said).toContain("## Numbers and facts the parts share\n\n- name of the brand: Acme (identity)");
    expect(made[1].said).toContain("FACTS.md");
    // One reading of the whole: the request, what each part was asked, both files.
    for (const text of ["Create the identity of my brand", "Define the identity of the brand", "Write the front page of the brand", "The brand is called Acme.", "Welcome to Acmee."]) expect(made[0].said).toContain(text);
    expect(made[1].said).toContain("The page calls the brand Acmee");
    expect(made[1].said).toContain(outDir("identity"));
    // The second reading has the file that changed, the open problem, and not the other file's text.
    expect(made[2].said).toContain("Welcome to Acme.");
    expect(made[2].said).toContain("P1");
    expect(made[2].said).not.toContain("The brand is called Acme.");

    expect(status("identity")).toMatchObject({ state: "delivered", gate: "pass", judged_with: "brand" });
    expect(status("page")).toMatchObject({ state: "delivered", gate: "pass", judged_with: "brand", serious: [] });
    // The judgment says where each part's files are, for whoever shows the whole work.
    const whole = JSON.parse(fs.readFileSync(path.join(projectRoot, "outputs", "brand", "judgment", "_STATUS.json"), "utf8"));
    expect(whole).toMatchObject({ state: "delivered", gate: "pass" });
    expect(whole.parts.map((p: { outputs_root: string }) => fs.existsSync(path.join(p.outputs_root, "_STATUS.json")))).toEqual([true, true]);
    // Whoever follows it reads each phase.
    const told = readRunEvents(path.join(projectRoot, "outputs", "brand", "judgment")).events;
    expect(told.map((e) => e.type === "phase.started" ? e.data!.phase : e.type)).toEqual(["run.started", "gate", "note", "revision", "phase.finished", "gate", "note", "gate.verdict", "phase.finished", "run.finished"]);
    // What was found, who corrects it and what changed.
    const [found, corrected] = told.filter((e) => e.type === "note").map((e) => e.data!);
    const issue = { id: "P1", part: "page--agent-x", file: "page.md", severity: "high", issue: "The page calls the brand Acmee; the identity says Acme." };
    expect(found).toMatchObject({ kind: "judged", round: 0, fixed: [], problems: [issue] });
    expect(corrected).toMatchObject({ kind: "judged", round: 1, fixed: ["P1"], problems: [] });
    expect(told.find((e) => e.data?.phase === "revision" && e.type === "phase.started")!.data).toMatchObject({ round: 1, serious: 1, corrections: [{ part: "page--agent-x", problems: ["P1"] }] });
    expect(told.find((e) => e.data?.phase === "revision" && e.type === "phase.finished")!.data).toMatchObject({ round: 1, ok: true, changed: [{ part: "page--agent-x", file: "page.md" }] });
    expect(told.find((e) => e.type === "gate.verdict")!.data).toMatchObject({ passed: true, revisions: 1 });
  }, spawnBudgetMs(5));

  test("asked again with nothing changed, no judge is called", () => {
    const before = calls().length;
    const r = run("work", ["judge", "brand"]);
    expect(r.code).toBe(0);
    expect(calls().length).toBe(before);
  }, spawnBudgetMs(1));

  test("a serious problem nobody fixed withholds the work, and says where", () => {
    fs.appendFileSync(path.join(outDir("identity"), "identity.md"), "\nThe price is 10 and the price is 12.\n");
    answer(1, { problems: [{ part: "A", file: "F1", severity: "high", issue: "Two prices.", suggested_fix: "Keep one." }], fixed: [] });
    const r = run("work", ["judge", "brand"]);
    // The worker changed nothing, so nothing is judged again.
    expect(r.out).toContain("no file changed");
    expect(r.code).toBe(2);
    expect(status("identity")).toMatchObject({ state: "withheld", gate: "fail", judged_with: "brand" });
    expect(status("identity").serious[0]).toContain("Two prices.");
    expect(status("page")).toMatchObject({ state: "delivered", gate: "pass" });
    expect(fs.readFileSync(path.join(outDir("identity"), "_QA-RESERVATIONS.md"), "utf8")).toContain("Two prices.");
    expect(JSON.parse(run("work", ["status", "brand", "--json"]).out.split("\n").slice(0, -1).join("\n")).open).toHaveLength(1);
  }, spawnBudgetMs(4));

  test("a look belongs to the judgment of the work, not to a part", () => {
    const r = run("dispatch", ["--agent-x", "Write x.md", "--exec", "--part-of", "brand", "--look", "visual"]);
    expect(r.code).toBe(4);
    expect(r.out).toContain("nrv work judge brand --look visual");
  }, spawnBudgetMs(1));
});

describe("a plan of several targets", () => {
  test("no node is judged; after the last one the whole is, once, and a problem goes back to its node", () => {
    const planFile = path.join(projectRoot, ".nirvana", "plans", "launch.json");
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.writeFileSync(planFile, JSON.stringify({
      schemaVersion: "nirvana.multi-target-plan/v1alpha1", brief: "Launch the brand Acme: the copy, then the kit.",
      briefs: { "role-copy": "Write the launch copy.", "final-kit": "Assemble the launch kit from the copy." },
      graph: {
        nodes: [{ id: "brief-main", type: "brief" }, { id: "role-copy", type: "agent" }, { id: "final-kit", type: "deliverable" }],
        edges: [{ id: "a", source: "brief-main", target: "role-copy", type: "briefs" }, { id: "b", source: "role-copy", target: "final-kit", type: "yields" }],
      },
      policy: { scope: "critical-targets", intensity: "light", synthesisNodeId: "final-kit", limits: { maxCostUsd: 10 }, targets: { "role-copy": { mode: "standard" } } },
    }));
    const before = calls().length;
    answer(1, { problems: [{ part: "A", file: "F1", severity: "high", issue: "The copy says Acmee.", suggested_fix: "Write Acme." }], fixed: [] });
    answer(2, { problems: [], fixed: ["P1"] });
    const r = run("multi-target", ["run", planFile], { FAKE_TEXT: `# Launch\n\nAcmee is here. ${filler}` });
    expect(r.code, r.out).toBe(0);
    expect(calls().slice(before).map((c) => (c.judging ? "judge" : c.resumed ?? "new"))).toEqual(["new", "new", "judge", "sess-role-copy", "judge"]);
    expect(calls()[before + 2].said).toContain("Launch the brand Acme: the copy, then the kit.");
    expect(r.out).toContain("Multi-target plan delivered");
    // The judgment is a job of its own beside the parts, as `nrv work judge` is, so whoever lists jobs sees it.
    const db = openJobStore(env.NIRVANA_JOB_DB);
    try {
      const judged = listJobs(db, { limit: 500 }).filter((job) => job.command[0] === "work" && job.command[1] === "judge" && job.command[2] === "launch");
      expect(judged.map((job) => [job.status, job.exit_code, job.project])).toEqual([["finished", 0, "launch"]]);
    } finally { db.close(); }
    // Run again, the plan is already delivered: nothing runs and nothing is paid twice.
    const after = calls().length;
    expect(run("multi-target", ["run", planFile]).code).toBe(0);
    expect(calls().length).toBe(after);
  }, spawnBudgetMs(8));
});

// A page whose paragraph a script hides: only who looks sees it.
const PAGE = `<!doctype html><html><head><title>Acme</title></head><body><main><h1>Acme</h1><p>${filler}</p></main></body></html>`;

describe.skipIf(!findChrome())("a work of one dispatch, looked at", () => {
  test("--look visual pictures the page, hands the pictures by path, and leaves none among the deliverables", () => {
    const before = calls().length;
    // The judge of one dispatch answers by the rubric of the file, not in the words of a whole work.
    fs.writeFileSync(path.join(capture, "verdict.json"), JSON.stringify({ verdict: "pass", total_score: 96, criteria_scores: [], critique: [], confidence: 0.9 }));
    const out = outDir("landing");
    const r = run("dispatch", ["--agent-x", "Write the landing page in index.html", "--exec", "--project", "landing", "--outputs-root", out, "--no-auto-skills", "--look", "visual"],
      { FAKE_OUT: out, FAKE_FILE: "index.html", FAKE_TEXT: PAGE, NIRVANA_JUDGE_ENABLED: "false" });
    expect(r.code, r.out).toBe(0);
    const judging = calls().slice(before).filter((c) => /\.png/.test(c.said));
    expect(judging).toHaveLength(1);
    expect(status("landing")).toMatchObject({ state: "delivered", gate: "pass" });
    const pictures = [...judging[0].said.matchAll(/(\/|[A-Z]:\\)\S+-(desktop|phone)-1\.png/g)].map((m) => m[2]);
    expect(new Set(pictures)).toEqual(new Set(["desktop", "phone"]));
    expect(judging[0].said).not.toContain("data:image");
    expect(judging[0].said).not.toContain("<main>");
    expect(fs.readdirSync(out, { recursive: true }).filter((f) => String(f).endsWith(".png"))).toEqual([]);
  }, spawnBudgetMs(4));
});
