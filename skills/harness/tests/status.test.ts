// status.test.ts — `nrv status`, the list of jobs in words, the works offered where a command was given none,
// and the runs nobody came back to, closed. Every process here has a job store, a ledger and a home of its own.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { cancelJob, createJob, finishJob, noteJob, openJobStore } from "../../_shared/lib/job-store.ts";
import { askQuestion } from "../../_shared/lib/run-questions.ts";
import { ago, columns, onlyPrepared, standing, whereOf, whoOf } from "../lib/job-words.ts";
import { closeForgotten, forgottenRuns, getRun, openLedger, openRun, patchMeta, type LedgerHandle } from "../lib/run-ledger.ts";
import { tidyPlan } from "../scripts/tidy.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const script = (name: string) => path.join(SKILLS, ...name.split("/"));
const DAY = 86_400_000;

const roots: string[] = [];
const open: Array<{ close(): void }> = [];
afterEach(() => {
  while (open.length) open.pop()!.close();
  while (roots.length) removeDir(roots.pop()!);
});

/** A computer of its own: a home, a job store and a ledger, and a project folder in it. */
function computer() {
  const root = fs.realpathSync(makeTempRoot("nrv-status-"));
  roots.push(root);
  const project = path.join(root, "studio");
  fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
  fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "name: studio\n");
  const jobs = path.join(root, "jobs.sqlite"), ledger = path.join(root, "ledger.sqlite");
  const db = openJobStore(jobs);
  const runs = openLedger(ledger);
  open.push(db, runs.db);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(NIRVANA_|HARNESS_|NRV_|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) env[key] = value;
  }
  Object.assign(env, { NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_HOME: root, HOME: root, USERPROFILE: root, NIRVANA_JOB_DB: jobs, NIRVANA_RUN_LEDGER_DB: ledger, HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1" });
  const run = (name: string, args: string[] = [], cwd = project) => {
    const r = spawnSync(process.execPath, [script(name), ...args], { cwd, env, encoding: "utf8", timeout: spawnBudgetMs(20_000) });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  /** A job that ended, `hours` ago. */
  const ended = (command: string[], code: number, hours: number, more: { project?: string; cwd?: string; state?: string } = {}) => {
    const now = new Date(Date.now() - hours * 3_600_000);
    const job = createJob(db, { command, cwd: more.cwd ?? project, project: more.project ?? null, now });
    return finishJob(db, job.id, { exit_code: code, state: more.state, outputs_dir: path.join(project, "outputs", more.project ?? "x"), now })!;
  };
  return { root, project, db, runs, run, ended };
}

describe("a job in words", () => {
  test("who has it, however the flags were written", () => {
    const who = (...command: string[]) => whoOf({ command, project: "month-close" });
    expect(who("dispatch", "--squad=ledger", "--exec")).toBe("squad ledger");
    expect(who("dispatch", "--business", "acme", "--exec")).toBe("business acme");
    expect(who("dispatch", "--agent-x", "write it")).toBe("agent-x");
    expect(who("dispatch", "--auto", "write it")).toBe("chosen by Nirvana");
    expect(who("exec", "--runtime=codex", "--work")).toBe("codex, as itself");
    expect(who("bot", "ask", "painter", "a cover")).toBe("bot painter");
    expect(who("revise", "month-close", "shorter")).toBe("a change to month-close");
    expect(who()).toBe("a work");
  });

  test("how it stands: a folder only prepared is not a run nobody judged", () => {
    const ended = (command: string[], state: string) => standing({ command, status: "finished", state });
    expect(ended(["dispatch", "--squad=ledger", "--scaffold-only"], "indeterminate")).toBe("prepared, not run");
    expect(ended(["dispatch", "--squad=ledger"], "indeterminate")).toBe("prepared, not run");
    expect(ended(["dispatch", "--squad=ledger", "--exec"], "indeterminate")).toBe("not judged");
    expect(ended(["dispatch", "--exec=codex"], "delivered_with_reservations")).toBe("delivered, with notes");
    expect(onlyPrepared({ command: ["dispatch", "--exec"], state: "delivered" })).toBe(false);
    expect(standing({ command: ["dispatch"], status: "running", state: "waiting_on_person" })).toBe("waiting for you");
    expect(standing({ command: ["dispatch"], status: "lost", state: null })).toBe("stopped, no word why");
  });

  test("when, where and columns", () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    expect([20_000, 5 * 60_000, 3 * 3_600_000, 3 * DAY, 40 * DAY].map((ms) => ago(new Date(now - ms).toISOString(), now))).toEqual(["just now", "5 min ago", "3 h ago", "3 days ago", "2026-11-17"]);
    // A call made inside a run stands in the run's folder: the project is the one around it.
    expect(whereOf({ cwd: "/w/studio/outputs/20261226-ledger/work" })).toBe("studio");
    expect(whereOf({ cwd: "/w/studio" })).toBe("studio");
    expect(columns([["a", "long", "end"], ["bbb", "c", "a very long last cell stays whole"]], 4)).toEqual(["a    long  end", "bbb  c     a very long last cell stays whole"]);
  });
});

describe("nrv status", () => {
  test("a computer with nothing says so, and how to begin", () => {
    const { run } = computer();
    const r = run("harness/scripts/status.ts");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Nothing is running.");
    expect(r.out).toContain("nrv dispatch --auto");
  });

  test("what waits for the person first, with the command that answers; then what works, then what ended", () => {
    const { db, root, project, run, ended } = computer();
    // Both are this very process, which is alive.
    const asking = createJob(db, { command: ["dispatch", "--squad=ledger", "--exec"], cwd: project, pid: process.pid, project: "month-close" });
    const runDir = path.join(root, "run");
    fs.mkdirSync(runDir);
    noteJob(db, asking.id, { run_dir: runDir });
    const question = askQuestion(runDir, { question: "Which month is it?", default: "November", timeoutMin: 60 })!;
    const working = createJob(db, { command: ["dispatch", "--business=acme", "--exec"], cwd: project, pid: process.pid });
    const done = ended(["dispatch", "--agent-x", "write", "--exec"], 0, 2, { project: "poem" });
    ended(["dispatch", "--auto", "x", "--scaffold-only"], 3, 1);
    ended(["dispatch", "--squad=ancient", "--exec"], 0, 24 * 30, { project: "old" });

    const { out, code, err } = run("harness/scripts/status.ts");
    expect(code, err).toBe(0);
    expect(out.indexOf("WAITING FOR YOU (1)")).toBeLessThan(out.indexOf("WORKING (1)"));
    expect(out.indexOf("WORKING (1)")).toBeLessThan(out.indexOf("ENDED LATELY"));
    expect(out).toContain("Which month is it?");
    expect(out).toContain(`nrv job answer ${asking.id} ${question.id} "<answer>"`);
    expect(out).toContain(`nrv job status ${working.id}`);
    expect(out).toMatch(new RegExp(`delivered +agent-x +studio +2 h ago +nrv job status ${done.id}`));
    // What was only prepared did not end, and what ended a month ago is not lately.
    expect(out).not.toContain("prepared");
    expect(out).not.toContain("ancient");

    const json = JSON.parse(run("harness/scripts/status.ts", ["--json"]).out);
    expect(json.waiting.map((item: { job: { id: string } }) => item.job.id)).toEqual([asking.id]);
    expect(json.working.map((job: { id: string }) => job.id)).toEqual([working.id]);
    expect(json.lately.map((job: { id: string }) => job.id)).toEqual([done.id]);
  });

  test("what was stopped midway is said apart, with the command that goes on with it, until it is taken up", () => {
    const { db, project, run } = computer();
    const started = (command: string[], name: string | null, minutes: number) => createJob(db, { command, cwd: project, project: name, now: new Date(Date.now() - minutes * 60_000) });
    const stop = (job: { id: string }) => cancelJob(db, job.id, () => {});
    const close = started(["dispatch", "--squad=ledger", "--exec"], "month-close", 30);
    stop(close);
    // A part of a plan goes on with the plan, and what has no folder has nothing to go on from.
    const part = started(["dispatch", "--squad=ledger", "--exec", "--run-id=r1"], "plan-a", 20);
    stop(part);
    stop(started(["dispatch", "--auto", "x", "--exec"], null, 10));

    const { out, code, err } = run("harness/scripts/status.ts");
    expect(code, err).toBe(0);
    expect(out).toContain("STOPPED, CAN GO ON (1)");
    expect(out).toMatch(new RegExp(`squad ledger +studio +\\S.* +nrv job resume ${close.id}`));
    expect(out).toContain(`nrv job status ${part.id}`);
    expect(out).not.toContain(`nrv job status ${close.id}`);
    expect(JSON.parse(run("harness/scripts/status.ts", ["--json"]).out).stopped.map((job: { id: string }) => job.id)).toEqual([close.id]);

    // Taken up again, the same run is not offered a second time.
    const again = started(["dispatch", "--squad=ledger", "--exec", "--project", "month-close"], "month-close", 1);
    finishJob(db, again.id, { exit_code: 0, state: "delivered" });
    const after = run("harness/scripts/status.ts").out;
    expect(after).not.toContain("STOPPED, CAN GO ON");
    expect(after).toContain(`nrv job status ${close.id}`);
  });

  test("several runs are stopped in one call, and one that is not open is no error", () => {
    const { runs, project, run } = computer();
    const ids = ["alpha", "beta"].map((name) => openRun(runs, { traceId: `t-${name}`, projectId: name, projectRoot: project, targetKind: "squad", targetSlug: "ledger" }).run_id);
    const r = run("harness/scripts/run-track.ts", ["stop", "alpha", "beta", "gone"]);
    expect(r.code, r.err).toBe(0);
    for (const runId of ids) {
      expect(r.out).toContain(`${runId} stopped`);
      expect(getRun(runs, runId)!.state).toBe("abandoned");
    }
    expect(run("harness/scripts/run-track.ts", ["stop", "alpha", "beta"]).out).toContain("no open run for 'alpha, beta'");
  });

  test("the list of jobs is in words, with the id last; --json keeps the store's own", () => {
    const { run, ended } = computer();
    const job = ended(["dispatch", "--squad=ledger", "--exec"], 2, 3, { project: "month-close" });
    const { out } = run("harness/scripts/job.ts", ["list"]);
    expect(out).toMatch(new RegExp(`^held back +squad ledger +studio +3 h ago +${job.id}$`, "m"));
    expect(JSON.parse(run("harness/scripts/job.ts", ["list", "--json"]).out).jobs[0]).toMatchObject({ id: job.id, state: "withheld" });
  });
});

describe("a command that needs a work and was given none", () => {
  test("offers the newest of this folder, each once, and says who made it", () => {
    const { run, ended, root } = computer();
    ended(["dispatch", "--squad=ledger", "--exec"], 0, 5, { project: "month-close" });
    ended(["revise", "month-close", "shorter"], 0, 1, { project: "month-close" });
    ended(["dispatch", "--business=acme", "--exec"], 0, 9, { project: "elsewhere", cwd: path.join(root, "other") });
    for (const [name, code] of [["harness/scripts/versions.ts", 4], ["harness/scripts/revise.ts", 4], ["harness/scripts/audit-view.ts", 2], ["_shared/scripts/resume-project.ts", 4]] as const) {
      const r = run(name);
      expect(r.code, name).toBe(code);
      expect(r.err, name).toMatch(/The newest here:\n +month-close +squad ledger +1 h ago/);
      expect(r.err, name).not.toContain("elsewhere");
    }
    // From a folder with none, the computer's newest and the folder of each.
    const away = path.join(root, "empty");
    fs.mkdirSync(away);
    const r = run("harness/scripts/versions.ts", [], away);
    expect(r.err).toContain("None in this folder.");
    expect(r.err).toMatch(/elsewhere +9 h ago +~[\\/]other/);
    // A program reads the refusal alone.
    expect(JSON.parse(run("harness/scripts/versions.ts", ["--json"]).out).error).not.toContain("month-close");
  }, spawnBudgetMs(60_000));
});

describe("runs nobody came back to", () => {
  const old = (h: LedgerHandle, runId: string, days: number) => h.db.run("UPDATE runs SET updated_at = ?, lease_expires_at = ? WHERE run_id = ?", [new Date(Date.now() - days * DAY).toISOString(), new Date(Date.now() - days * DAY).toISOString(), runId]);
  const row = (h: LedgerHandle, slug: string, more: { projectRoot?: string; childPid?: number; meta?: Record<string, unknown> } = {}) =>
    openRun(h, { targetSlug: slug, targetKind: "squad", projectRoot: more.projectRoot ?? null, childPid: more.childPid, meta: more.meta });

  test("a week with nothing new and nobody on it closes one; what still works or waits on a quota stays", () => {
    const { runs: h, project } = computer();
    const forgotten = row(h, "forgotten"), recent = row(h, "recent"), alive = row(h, "alive", { childPid: process.pid });
    const quota = row(h, "quota"), part = row(h, "part", { meta: { plan_node: "a", stop_reason: "quota" } }), theirs = row(h, "theirs", { projectRoot: project });
    patchMeta(h, quota.run_id, { stop_reason: "quota", quota_reset_at: new Date(Date.now() + DAY).toISOString() });
    for (const item of [forgotten, alive, quota, part, theirs]) old(h, item.run_id, 8);
    old(h, recent.run_id, 6);

    // One project's sweep closes its own only.
    expect(forgottenRuns(h, { projectRoot: null }).map((r) => r.target_slug)).toEqual(["forgotten"]);
    const closed = closeForgotten(h, { allProjects: true });
    expect(closed.map((r) => r.target_slug).sort()).toEqual(["forgotten", "theirs"]);
    expect(getRun(h, forgotten.run_id)).toMatchObject({ state: "abandoned" });
    expect(getRun(h, forgotten.run_id)!.last_error).toMatch(/^forgotten: dispatched, with nothing new since \d{4}-\d\d-\d\d/);
    for (const item of [recent, alive, quota, part]) expect(getRun(h, item.run_id)!.state).toBe("dispatched");
    expect(closeForgotten(h, { allProjects: true })).toEqual([]);
  });

  test("nrv tidy closes them on the whole computer, and only counts them on a dry run", () => {
    const { runs: h, run, project } = computer();
    const item = row(h, "theirs", { projectRoot: project });
    old(h, item.run_id, 8);
    expect(JSON.parse(run("harness/scripts/tidy.ts", ["--dry-run", "--format=json"]).out).runs).toBe(1);
    expect(getRun(h, item.run_id)!.state).toBe("dispatched");
    expect(run("harness/scripts/tidy.ts").out).toContain("closed 1 run(s)");
    expect(getRun(h, item.run_id)!.state).toBe("abandoned");
    expect(run("harness/scripts/tidy.ts", ["--after-update"]).out).toBe("");
  });

  test("what a finished run had spent of its limit goes with its age", () => {
    const { root } = computer();
    const home = path.join(root, ".nirvana"), state = path.join(home, "state");
    fs.mkdirSync(state, { recursive: true });
    const when = new Date(Date.now() - 40 * DAY);
    for (const name of ["run-budget-out-1.json", "schedules.json", "run-budget-new-2.json"]) fs.writeFileSync(path.join(state, name), "{}");
    for (const name of ["run-budget-out-1.json", "schedules.json"]) fs.utimesSync(path.join(state, name), when, when);
    expect(tidyPlan(home, 30).map((item) => path.basename(item.path))).toEqual(["run-budget-out-1.json"]);
  });
});
