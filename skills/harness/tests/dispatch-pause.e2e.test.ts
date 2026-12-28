// dispatch-pause.e2e.test.ts — work that is stopped goes on from exactly where it was.
//
// The defect: a worker's session was recorded only when it ended, so work
// stopped midway had none to go back to. `nrv job resume` starts the same work
// again as a new job, and its worker continues its own session, told only that
// it was paused. A message that asked it to stop is not read as a new one.
//
// The worker is a fake `claude`; the job store, the ledger and the audit are in a temp folder.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const DISPATCH = path.join(SKILLS, "harness", "scripts", "dispatch.ts");
const JOB = path.join(SKILLS, "harness", "scripts", "job.ts");

const PASSING_HTML = [
  "<!doctype html><html><head><title>Month close</title></head><body><main>",
  "<h1>Month close</h1><p>This local fixture contains enough structured content for deterministic validation.</p>",
  "<p>The manifest, quality gate and publication stages all run without network access or an external runtime.</p>",
  "</main></body></html>",
].join("");

// A new session writes half of the work and stays at it; a resumed one finishes it. Each call is kept: its arguments, folder and prompt.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const prompt = await Bun.stdin.text();
const argv = process.argv.slice(2);
const at = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const out = process.env.FAKE_CLAUDE_OUTPUTS_ROOT;
const calls = process.env.FAKE_CALLS;
const session = at("--resume") ?? at("--session-id");
fs.appendFileSync(calls, JSON.stringify({ resume: at("--resume"), session, cwd: process.cwd(), prompt: prompt || at("-p") || argv.join(" ") }) + "\n");
fs.mkdirSync(out, { recursive: true });
if (at("--resume") && process.env.FAKE_LOST) { process.stderr.write("No conversation found with session ID: " + session + "\n"); process.exit(1); }
if (!at("--resume") && !fs.existsSync(path.join(out, "half.md"))) {
  fs.writeFileSync(path.join(out, "half.md"), "half of the close", "utf8");
  await new Promise((r) => setTimeout(r, 120_000));
}
fs.writeFileSync(path.join(out, "close.html"), ${JSON.stringify(PASSING_HTML)}, "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: session, total_cost_usd: 0.02 }));
`;

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

function fixture() {
  const root = makeTempRoot("nrv-detach-"); roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const project = path.join(root, "project");
  for (const d of [home, project]) fs.mkdirSync(d, { recursive: true });
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  const squadDir = path.join(home, "squads", "ledger");
  fs.mkdirSync(path.join(squadDir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(squadDir, "agents", "closer.md"), "# closer\n", "utf8");
  fs.writeFileSync(path.join(squadDir, "squad.yaml"), [
    "name: ledger", "version: 1.0.0", 'protocol: "5.0"', "description: Closes the month and states its total.",
    "experimental_domains: true", "components:", "  agents: [closer.md]", "  tasks: []", "  workflows: []", "capabilities:",
    "  - id: finance.close.execute", "    description: Close the month and state the total.", "    domains: [finance]", "    produces: [report]",
    '    examples: ["close the month"]', "    invoke:", "      type: agent", "      ref: closer", "",
  ].join("\n"), "utf8");
  const jobs = path.join(root, "jobs.sqlite");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), NIRVANA_SKILLS_DIR: SKILLS,
    NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
    HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_JOB_DB: jobs,
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false", NIRVANA_NOTIFY_ON_FINISH: "off",
    NIRVANA_ORCA_BOTS_DIR: path.join(root, "orca-bots"),
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  return { root, project, env, jobs };
}

const run = (fx: ReturnType<typeof fixture>, script: string, args: string[], extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [script, ...args], { cwd: fx.project, encoding: "utf8", env: { ...fx.env, ...extra }, timeout: 170_000 });


const until = async (ready: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!ready()) { if (Date.now() > end) throw new Error("it did not happen in time"); await Bun.sleep(100); }
};
const callsIn = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { resume: string | null; session: string; cwd: string; prompt: string }) : []);

async function stoppedMidway(fx: ReturnType<typeof fixture>, extra: Record<string, string> = {}) {
  const outputs = path.join(fx.project, "close");
  const calls = path.join(fx.root, "calls.jsonl");
  const env = { FAKE_CLAUDE_OUTPUTS_ROOT: outputs, FAKE_CALLS: calls, ...extra };
  const d = run(fx, DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month of December.", "--exec", "--detach", "--outputs-root", outputs], env);
  expect(d.status, d.stdout + d.stderr).toBe(0);
  const id = d.stdout.trim().split("\n")[0]!;
  await until(() => fs.existsSync(path.join(outputs, "half.md")));
  const told = run(fx, JOB, ["tell", id, "Stop everything, we go on later."]);
  expect(told.status, told.stdout + told.stderr).toBe(0);
  const c = run(fx, JOB, ["cancel", id]);
  expect(c.status, c.stdout + c.stderr).toBe(0);
  expect(c.stdout).toContain(`nrv job resume ${id}`);
  return { id, outputs, calls, env };
}

describe("nrv job resume", () => {
  test("a dispatch stopped midway goes on in its worker's own session, told only that it was paused", async () => {
    const fx = fixture();
    const { id, outputs, calls, env } = await stoppedMidway(fx);
    const [first] = callsIn(calls);
    expect(first!.resume).toBeNull();

    const r = run(fx, JOB, ["resume", id, "--json"], env);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const next = JSON.parse(r.stdout) as { job_id: string; resumes: string; project: string };
    expect(next.resumes).toBe(id);
    const done = run(fx, JOB, ["wait", next.job_id, "--timeout", "120", "--json"]);
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const doc = JSON.parse(done.stdout);
    expect(doc.job.state).toBe("delivered");
    expect(doc.job.project).toBe(next.project);
    expect(doc.job.outputs_dir).toBe(outputs);

    const second = callsIn(calls)[1]!;
    expect(second.resume).toBe(first!.session);
    expect(second.cwd).toBe(first!.cwd);
    expect(second.prompt).toContain("Continue from exactly where you stopped");
    expect(second.prompt).not.toContain("Close the month of December.");
    expect(fs.readFileSync(path.join(outputs, "half.md"), "utf8")).toBe("half of the close");

    // It ended by itself: nothing is left to take up, and it is not resumed again.
    expect(fs.existsSync(path.join(doc.job.run_dir, ".live-session.json"))).toBe(false);
    const again = run(fx, JOB, ["resume", next.job_id]);
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("it ended by itself (delivered)");
  }, 240_000);

  test("a session that is gone is not the end of it: a new one starts from the files, with the brief", async () => {
    const fx = fixture();
    const { id, calls, env } = await stoppedMidway(fx, { FAKE_LOST: "1" });
    const next = JSON.parse(run(fx, JOB, ["resume", id, "--json"], env).stdout) as { job_id: string };
    const done = run(fx, JOB, ["wait", next.job_id, "--timeout", "120", "--json"]);
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const [first, tried, fresh] = callsIn(calls);
    expect(tried!.resume).toBe(first!.session);
    expect(fresh!.resume).toBeNull();
    expect(fresh!.prompt).toContain("Before anything else, look at what it already wrote");
    expect(fresh!.prompt).toContain("Close the month of December.");
  }, 240_000);

  test("a running job is not resumed", async () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "close");
    const env = { FAKE_CLAUDE_OUTPUTS_ROOT: outputs, FAKE_CALLS: path.join(fx.root, "calls.jsonl") };
    const id = run(fx, DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month.", "--exec", "--detach", "--outputs-root", outputs], env).stdout.trim().split("\n")[0]!;
    await until(() => fs.existsSync(path.join(outputs, "half.md")));
    const r = run(fx, JOB, ["resume", id]);
    expect(r.stderr).toContain("it is still running");
    run(fx, JOB, ["cancel", id]);
  }, 180_000);
});
