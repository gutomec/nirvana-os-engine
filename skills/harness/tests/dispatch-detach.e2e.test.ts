// dispatch-detach.e2e.test.ts — 0.18.10: a dispatch as a job.
//
// A host stops a command long before a squad finishes (Hermes at 600 s, Codex
// at 60 s). `nrv dispatch … --exec --detach` prints a job id at once and the
// run goes on in the background; `nrv job wait <id> --timeout <s>` returns when
// it ends or when the timeout passes, with exit 124 while it still runs. A
// dispatch without the flag records itself in the same store.
//
// The squad's worker is a fake `claude` on PATH that sleeps, then writes a
// passing page. The job store, the ledger and the audit are in a temp folder.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { getJob, listJobs, openJobStore } from "../../_shared/lib/job-store.ts";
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

const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
await Bun.stdin.text();
const ms = Number(process.env.FAKE_SLEEP_MS || "0");
if (ms) await new Promise((r) => setTimeout(r, ms));
const out = process.env.FAKE_CLAUDE_OUTPUTS_ROOT;
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "close.html"), ${JSON.stringify(PASSING_HTML)}, "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: "sess-fake", total_cost_usd: 0.02 }));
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

describe("nrv dispatch --detach and nrv job", () => {
  test("detach prints a job id at once; wait times out with 124, then returns the dispatch's own exit and project", () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "finance");
    const started = Date.now();
    const d = run(fx, DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month.", "--exec", "--detach", "--outputs-root", outputs],
      { FAKE_SLEEP_MS: "4000", FAKE_CLAUDE_OUTPUTS_ROOT: outputs });
    expect(d.status, d.stdout + d.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    const id = d.stdout.trim().split("\n")[0];
    expect(id).toMatch(/^job-\d{8}-\d{6}-[0-9a-f]{6}$/);
    expect(d.stderr).toContain(`nrv job wait ${id}`);

    const early = run(fx, JOB, ["wait", id, "--timeout", "1"]);
    expect(early.status, early.stdout + early.stderr).toBe(124);
    expect(early.stdout).toContain("still running");

    const done = run(fx, JOB, ["wait", id, "--timeout", "150", "--json"]);
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const doc = JSON.parse(done.stdout);
    expect(doc.job.status).toBe("finished");
    expect(doc.job.state).toBe("delivered");
    expect(doc.job.detached).toBe(true);
    expect(doc.job.outputs_dir).toBe(outputs);
    expect(doc.job.project).toBeTruthy();
    expect(doc.job.cost_usd).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(path.join(outputs, "_STATUS.json"), "utf8")).state).toBe("delivered");
    expect(fs.readFileSync(doc.job.log_file, "utf8")).toContain(doc.job.project);

    // `--detach` is not passed on: the background run is the plain command.
    expect(doc.job.command).not.toContain("--detach");
    const status = run(fx, JOB, ["status", id]);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(`project id: ${doc.job.project}`);
  }, 180_000);

  test("a dispatch without --detach records itself, and cancel ends a running job", () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "plain");
    const plain = run(fx, DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month.", "--exec", "--outputs-root", outputs], { FAKE_CLAUDE_OUTPUTS_ROOT: outputs });
    expect(plain.status, plain.stdout + plain.stderr).toBe(0);
    const db = openJobStore(fx.jobs);
    const [rec] = listJobs(db);
    expect(rec.detached).toBe(false);
    expect(rec.status).toBe("finished");
    expect(rec.exit_code).toBe(0);
    expect(rec.outputs_dir).toBe(outputs);

    const slow = path.join(fx.project, "slow");
    const d = run(fx, DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month.", "--exec", "--detach", "--outputs-root", slow],
      { FAKE_SLEEP_MS: "120000", FAKE_CLAUDE_OUTPUTS_ROOT: slow });
    expect(d.status, d.stderr).toBe(0);
    const id = d.stdout.trim().split("\n")[0];
    const pid = getJob(db, id)!.pid!;
    expect(pid).toBeGreaterThan(0);
    const c = run(fx, JOB, ["cancel", id]);
    expect(c.status, c.stdout + c.stderr).toBe(0);
    expect(getJob(db, id)!.status).toBe("cancelled");
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
    const w = run(fx, JOB, ["wait", id]);
    expect(w.status).toBe(130);
    db.close();
  }, 180_000);

  test("--detach without --exec is refused before anything is created", () => {
    const fx = fixture();
    const r = run(fx, DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month.", "--detach"]);
    expect(r.status).toBe(4);
    expect(fs.existsSync(fx.jobs)).toBe(false);
  });
});
