// attempts.test.ts — `nrv dispatch --attempts <N>`: the same brief N times side
// by side, each on another runtime, as one multi-target plan; `_ATTEMPTS.json`
// names the best by what each attempt measured.
//
// The pure parts (runtime order, the plan, the best) first; then the REAL
// dispatch.ts and multi-target.ts end to end, with fake `claude` and `codex` on
// PATH (installed, never called) and a fake dispatch for each attempt through
// NIRVANA_DISPATCH_SCRIPT: no LLM, no network.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { attemptRuntimes, attemptsAccount, attemptsPlan, isAttemptsPlan, NO_MEASURES_REASON, writeAttemptsAccount } from "../lib/attempts.ts";
import { validatePlanFile } from "../scripts/multi-target.ts";
import { IS_WINDOWS, writeFakeCli } from "./helpers/fake-cli.ts";
import { openJobStore, waitJob } from "../../_shared/lib/job-store.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
function tempDir(prefix: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(d);
  return d;
}

describe("the runtimes of the attempts", () => {
  test("by default: the one the dispatch would pick first, then the other usable ones, each once", () => {
    expect(attemptRuntimes({ n: 3, given: null, first: "codex", usable: ["claude-code", "codex", "agy", "opencode"] }))
      .toEqual({ runtimes: ["codex", "claude-code", "agy"], note: null });
  });

  test("fewer usable than asked: as many as there are, and it is said", () => {
    const r = attemptRuntimes({ n: 4, given: null, first: "claude-code", usable: ["claude-code", "codex"] });
    expect(r.runtimes).toEqual(["claude-code", "codex"]);
    expect(r.note).toContain("4 attempts asked, 2 runtimes usable here");
  });

  test("a list is followed in order, a runtime listed twice runs twice, and extra names are left out", () => {
    expect(attemptRuntimes({ n: 2, given: ["codex", "codex"], first: "claude-code", usable: [] }).runtimes).toEqual(["codex", "codex"]);
    const longer = attemptRuntimes({ n: 2, given: ["agy", "codex", "claude-code"], first: "claude-code", usable: [] });
    expect(longer.runtimes).toEqual(["agy", "codex"]);
    expect(longer.note).toContain("claude-code left out");
    expect(attemptRuntimes({ n: 3, given: ["agy"], first: "claude-code", usable: [] }).note).toContain("running 1");
  });
});

describe("the plan", () => {
  test("one node per attempt, each with its runtime and marked as an attempt, none waiting for another; a valid plan", () => {
    const plan = attemptsPlan({ request: "Make the export faster", projectId: "p", target: { kind: "squad", slug: "perf" }, runtimes: ["claude-code", "codex"], budgetUsd: 2 });
    expect(validatePlanFile(plan).issues).toEqual([]);
    expect(plan.graph.nodes.map((n) => n.id)).toEqual(["brief-main", "attempt-1-claude-code", "attempt-2-codex"]);
    expect(plan.graph.nodes[2].payload).toEqual({ attempt: true, runtime: "codex", slug: "perf" });
    expect(plan.graph.edges.every((e) => e.source === "brief-main")).toBe(true);
    expect(plan.briefs["attempt-2-codex"]).toBe("Make the export faster");
    expect(plan.budgetUsd).toEqual({ "attempt-1-claude-code": 2, "attempt-2-codex": 2 });
    expect(isAttemptsPlan(plan)).toBe(true);
    expect(isAttemptsPlan({ ...plan, graph: { ...plan.graph, nodes: [...plan.graph.nodes, { id: "x", type: "squad" }] } })).toBe(false);
  });

  test("a model for an attempt goes in its node; an empty place keeps its runtime's own", () => {
    const plan = attemptsPlan({ request: "Make it", projectId: "p", target: { kind: "agent-x", slug: null }, runtimes: ["claude-code", "codex", "codex"], models: ["claude-haiku-5-5", null] });
    expect(validatePlanFile(plan).issues).toEqual([]);
    expect(plan.graph.nodes.slice(1).map((n) => (n.payload as { model?: string }).model ?? null)).toEqual(["claude-haiku-5-5", null, null]);
    expect(attemptsAccount([{ id: "attempt-1-claude-code", runtime: "claude-code", model: "claude-haiku-5-5", state: "delivered", outputs: "/nowhere", costUsd: null }]).attempts[0])
      .toMatchObject({ runtime: "claude-code", model: "claude-haiku-5-5" });
  });
});

describe("the best attempt", () => {
  const measure = (after: number) => ({ name: "export", unit: "s", better: "lower", method: "same rows, median of 3", before: 100, after, gain_from: "work" });
  function attempt(dir: string, id: string, status: Record<string, unknown> | null) {
    const outputs = path.join(dir, id);
    fs.mkdirSync(outputs, { recursive: true });
    if (status) fs.writeFileSync(path.join(outputs, "_STATUS.json"), JSON.stringify(status));
    return outputs;
  }

  test("the delivered attempt with the highest factor on its first measure; a withheld one does not count", () => {
    const dir = tempDir("nrv-attempts-best-");
    const a = attempt(dir, "a1", { state: "delivered", measures: [{ ...measure(20), factor: 5 }] });
    const b = attempt(dir, "a2", { state: "delivered", measures: [{ ...measure(8), factor: 12.5 }] });
    const c = attempt(dir, "a3", { state: "withheld", measures: [{ ...measure(1), factor: 100 }] });
    const account = attemptsAccount([
      { id: "a1", runtime: "claude-code", state: "delivered", outputs: a, costUsd: 1 },
      { id: "a2", runtime: "codex", state: "delivered", outputs: b, costUsd: 3 },
      { id: "a3", runtime: "agy", state: "withheld", outputs: c, costUsd: 0.5 },
    ]);
    expect(account.best).toBe("a2");
    expect(account.best_reason).toContain("12.5x");
    expect(account.attempts.map((x) => [x.part, x.runtime, x.status])).toEqual([["a1", "claude-code", "delivered"], ["a2", "codex", "delivered"], ["a3", "agy", "withheld"]]);
  });

  test("a tie goes to the cheaper", () => {
    const dir = tempDir("nrv-attempts-tie-");
    const a = attempt(dir, "a1", { measures: [{ ...measure(10), factor: 10 }] });
    const b = attempt(dir, "a2", { measures: [{ ...measure(10), factor: 10 }] });
    const account = attemptsAccount([
      { id: "a1", runtime: "claude-code", state: "delivered", outputs: a, costUsd: 2 },
      { id: "a2", runtime: "codex", state: "delivered", outputs: b, costUsd: 0.7 },
    ]);
    expect(account.best).toBe("a2");
    expect(account.best_reason).toContain("tied with a1, and the cheaper");
  });

  test("none measured: best is null and says to compare them by hand", () => {
    const dir = tempDir("nrv-attempts-none-");
    const a = attempt(dir, "a1", { state: "delivered" });
    expect(attemptsAccount([{ id: "a1", runtime: "codex", state: "delivered", outputs: a, costUsd: null }]))
      .toMatchObject({ best: null, best_reason: NO_MEASURES_REASON, attempts: [{ part: "a1", measures: null }] });
  });

  test("the plan's account keeps its own lines and holds one Attempts section, however many times the plan ends", () => {
    const dir = tempDir("nrv-attempts-account-");
    const a = attempt(dir, "a1", { state: "delivered" });
    const ws = path.join(dir, "plan");
    fs.mkdirSync(ws);
    fs.writeFileSync(path.join(ws, "_STATUS.json"), JSON.stringify({ state: "delivered", summary: "# plan\n\nDelivered: 1 of 1 parts delivered." }));
    const account = attemptsAccount([{ id: "a1", runtime: "codex", state: "delivered", outputs: a, costUsd: null }]);
    writeAttemptsAccount(ws, account);
    writeAttemptsAccount(ws, account);
    const status = JSON.parse(fs.readFileSync(path.join(ws, "_STATUS.json"), "utf8"));
    expect(status.state).toBe("delivered");
    expect(status.summary.startsWith("# plan\n\nDelivered: 1 of 1 parts delivered.\n\n## Attempts")).toBe(true);
    expect(status.summary.split("## Attempts")).toHaveLength(2);
    expect(status.summary).toContain(`No best: ${NO_MEASURES_REASON}.`);
    expect(fs.existsSync(path.join(ws, "_SUMMARY.md"))).toBe(false);
    expect(fs.existsSync(path.join(ws, "_ATTEMPTS.json"))).toBe(true);
  });
});

// ── end to end ───────────────────────────────────────────────────────────────

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const REPO = path.dirname(SKILLS);
const DISPATCH = path.join(SKILLS, "harness", "scripts", "dispatch.ts");
const JOB_LAUNCH = path.join(SKILLS, "harness", "lib", "job-launch.ts");

// One attempt's dispatch: records its argv, writes a delivery and, when FAKE_ATTEMPT_AFTER names its runtime, a
// checked measure in _STATUS.json the way the delivery pipeline leaves it.
const FAKE_ATTEMPT = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
import { adoptJob } from ${JSON.stringify(JOB_LAUNCH)};
const argv = Bun.argv.slice(2);
const value = (name) => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const outputs = value("--outputs-root");
adoptJob(["dispatch", ...argv], () => outputs);
fs.mkdirSync(outputs, { recursive: true });
fs.writeFileSync(path.join(outputs, "argv.json"), JSON.stringify(argv));
fs.writeFileSync(path.join(outputs, "export.ts"), "export {};\n");
const after = JSON.parse(process.env.FAKE_ATTEMPT_AFTER || "{}")[value("--runtime")];
const status = { state: "delivered", gate: "pass", exit_code: 0, summary: "# Summary\n\nThe export." };
if (after) status.measures = [{ name: "export", unit: "s", better: "lower", method: "same rows, median of 3", before: 100, after, gain_from: "work", factor: Math.floor((100 / after) * 10) / 10 }];
fs.writeFileSync(path.join(outputs, "_STATUS.json"), JSON.stringify(status));
process.exit(0);
`;

function setup() {
  const root = tempDir("nrv-attempts-e2e-");
  const home = path.join(root, "home");
  const projectRoot = path.join(root, "project");
  const bin = path.join(root, "bin");
  fs.mkdirSync(path.join(projectRoot, ".nirvana"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(projectRoot, ".nirvana", "project.yaml"), "{}\n");
  for (const cli of ["claude", "codex"]) writeFakeCli(bin, cli, "process.exit(0);\n");
  // bun alone: the folder bun lives in may hold other runtimes' commands (pi installs beside it).
  const bunBin = path.join(root, "bun-bin");
  fs.mkdirSync(bunBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bunBin, "bun"));
  const fake = path.join(root, "fake-attempt.ts");
  fs.writeFileSync(fake, FAKE_ATTEMPT, "utf8");
  const env: Record<string, string> = {
    HOME: home, NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_PROJECT_ROOT: projectRoot,
    NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"),
    NIRVANA_STATE_DB: path.join(root, "state.db"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"), HARNESS_LOGS_DIR: path.join(root, "logs"),
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_NO_DESKTOP_NOTIFY: "1", NO_COLOR: "1",
    NIRVANA_MULTI_TARGET_MACHINE_CHECK: "0", NIRVANA_DISPATCH_SCRIPT: fake,
    // Only the fakes and bun: the runtimes installed on the computer running the tests are not the attempts'.
    PATH: [bin, bunBin, "/usr/bin", "/bin"].join(path.delimiter),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  };
  const ws = (project: string) => path.join(projectRoot, "outputs", project);
  return { root, projectRoot, env, ws };
}

function run(s: ReturnType<typeof setup>, way: "bash" | "nrv.ts" | "script", args: string[], extra: Record<string, string> = {}) {
  const cmd = way === "bash" ? ["bash", path.join(REPO, "bin", "nrv"), "dispatch"]
    : way === "nrv.ts" ? [process.execPath, path.join(SKILLS, "harness", "scripts", "nrv.ts"), "dispatch"] : [process.execPath, DISPATCH];
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], { cwd: s.projectRoot, env: { ...s.env, ...extra }, encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", log: `${r.stdout}\n${r.stderr}` };
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

describe.skipIf(IS_WINDOWS)("nrv dispatch --attempts, end to end", () => {
  test("3 asked with 2 runtimes usable: 2 run side by side, each a work of its own, and the best is named", () => {
    const s = setup();
    const r = run(s, "bash", ["--agent-x", "Make the export faster", "--exec", "--project", "att", "--attempts", "3"],
      { FAKE_ATTEMPT_AFTER: JSON.stringify({ "claude-code": 20, codex: 8 }) });
    expect(r.status, r.log).toBe(0);
    expect(r.stderr).toContain("3 attempts asked, 2 runtimes usable here (claude-code, codex): running 2");
    const plan = readJson(path.join(s.projectRoot, ".nirvana", "plans", "att.json"));
    expect(plan.graph.nodes.filter((n: any) => n.type === "agent").map((n: any) => n.id)).toEqual(["attempt-1-claude-code", "attempt-2-codex"]);
    const account = readJson(path.join(s.ws("att"), "_ATTEMPTS.json"));
    expect(account.best).toBe("attempt-2-codex");
    expect(account.best_reason).toContain("12.5x");
    expect(account.attempts.map((a: any) => [a.part, a.runtime, a.status])).toEqual([["attempt-1-claude-code", "claude-code", "delivered"], ["attempt-2-codex", "codex", "delivered"]]);
    for (const a of account.attempts) {
      const argv: string[] = readJson(path.join(a.delivery, "argv.json"));
      expect(argv[argv.indexOf("--runtime") + 1]).toBe(a.runtime);
      expect(argv).not.toContain("--part-of");
      expect(path.basename(a.delivery)).toBe("outputs");
    }
    expect(JSON.parse(fs.readFileSync(path.join(s.ws("att"), "_STATUS.json"), "utf8")).summary).toContain("Best: **attempt-2-codex**");
  }, 120_000);

  test("a runtime listed twice runs twice; with no measures, best is null and says why", () => {
    const s = setup();
    const r = run(s, "nrv.ts", ["--agent-x", "Write the export", "--exec", "--project", "twice", "--attempts=2", "--attempt-runtimes=codex,codex"]);
    expect(r.status, r.log).toBe(0);
    const account = readJson(path.join(s.ws("twice"), "_ATTEMPTS.json"));
    expect(account.attempts.map((a: any) => a.part)).toEqual(["attempt-1-codex", "attempt-2-codex"]);
    expect(account).toMatchObject({ best: null, best_reason: NO_MEASURES_REASON });
    expect(JSON.parse(fs.readFileSync(path.join(s.ws("twice"), "_STATUS.json"), "utf8")).summary).toContain(`No best: ${NO_MEASURES_REASON}`);
  }, 120_000);

  test("--detach prints only the plan's job id, and the job ends with the account written", async () => {
    const s = setup();
    const r = run(s, "script", ["--agent-x", "Make the export faster", "--exec", "--detach", "--project", "bg", "--attempts", "2"],
      { FAKE_ATTEMPT_AFTER: JSON.stringify({ codex: 5 }) });
    expect(r.status, r.log).toBe(0);
    const id = r.stdout.trim();
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    const prev = process.env.NIRVANA_JOB_DB;
    process.env.NIRVANA_JOB_DB = s.env.NIRVANA_JOB_DB;
    try {
      const db = openJobStore();
      try {
        const { job } = await waitJob(db, id, 90_000, { pollMs: 200 });
        expect(job?.status, JSON.stringify(job)).toBe("finished");
        expect(job?.command[0]).toBe("multi-target");
      } finally { db.close(); }
    } finally {
      if (prev === undefined) delete process.env.NIRVANA_JOB_DB; else process.env.NIRVANA_JOB_DB = prev;
    }
    expect(readJson(path.join(s.ws("bg"), "_ATTEMPTS.json")).best).toBe("attempt-2-codex");
  }, 120_000);

  test.each([
    [["--attempts", "1"], "a whole number from 2 to 5"],
    [["--attempts", "6"], "a whole number from 2 to 5"],
    [["--attempts", "2", "--attempt-runtimes", "codex,nosuch-rt"], "not installed here"],
  ])("%p is refused before anything runs, exit 4", (extra, message) => {
    const s = setup();
    const r = run(s, "script", ["--agent-x", "Make it", "--exec", "--project", "no", ...extra]);
    expect(r.status, r.log).toBe(4);
    expect(r.stderr).toContain(message);
    expect(fs.existsSync(path.join(s.projectRoot, ".nirvana", "plans", "no.json"))).toBe(false);
  }, 60_000);

  test("each attempt runs on the model named in the place of its runtime, and a model with no runtime listed is refused", () => {
    const s = setup();
    const r = run(s, "nrv.ts", ["--agent-x", "Write the export", "--exec", "--project", "models", "--attempts=2", "--attempt-runtimes=claude-code,codex", "--attempt-models=claude-haiku-5-5,"]);
    expect(r.status, r.log).toBe(0);
    const account = readJson(path.join(s.ws("models"), "_ATTEMPTS.json"));
    const argvs: string[][] = account.attempts.map((a: any) => readJson(path.join(a.delivery, "argv.json")));
    expect(argvs[0][argvs[0].indexOf("--model") + 1]).toBe("claude-haiku-5-5");
    expect(argvs[1]).not.toContain("--model");
    expect(account.attempts.map((a: any) => a.model ?? null)).toEqual(["claude-haiku-5-5", null]);
    const refused = run(s, "script", ["--agent-x", "Make it", "--exec", "--attempts", "2", "--attempt-models=claude-haiku-5-5"]);
    expect(refused.status, refused.log).toBe(4);
    expect(refused.stderr).toContain("list the runtimes too");
  }, 60_000);

  test("--auto is refused: the attempts need the target named", () => {
    const s = setup();
    const r = run(s, "script", ["--auto", "Make it", "--exec", "--attempts", "2"]);
    expect(r.status, r.log).toBe(4);
    expect(r.stderr).toContain("name it (--business, --squad or --agent-x)");
  }, 60_000);
});
