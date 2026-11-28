#!/usr/bin/env bun
// job.ts — `nrv job`: the dispatches of this computer, by job id.
//
//   nrv job status <id> [--json]                      where the job is, its project and outputs
//   nrv job wait <id> [--timeout <s>] [--json]        block until it ends, or the timeout passes
//   nrv job cancel <id>                               end it and everything it started
//   nrv job list [--limit <n>] [--status <s>] [--json] the newest jobs first
//
// `nrv dispatch … --exec --detach` starts a job and prints its id. `wait` is
// bounded (default 540 s, at most 570 s) so it fits a host's command limit,
// and says how it ended with its exit code: the dispatch's own (0 delivered,
// 2 withheld, ...), 124 while it still runs, 130 when cancelled. The store and
// every rule about it are in _shared/lib/job-store.ts; this file only reads
// argv and prints.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import {
  cancelJob, getJob, JOB_WAIT_DEFAULT_S, JOB_WAIT_MAX_S, jobOutcome, listJobs, openJobStore, refreshJob, waitJob, type Job, type JobStatus,
} from "../../_shared/lib/job-store.ts";
import { killProcessTree, pidAlive } from "../lib/run-ledger.ts";

const USAGE = [
  "usage: nrv job <command>",
  "  status <id> [--json]                         where the job is: state, project id, outputs folder, cost",
  `  wait <id> [--timeout <s>] [--json]           block until it ends, at most --timeout seconds (default ${JOB_WAIT_DEFAULT_S}, max ${JOB_WAIT_MAX_S})`,
  "  cancel <id>                                  end the job and the processes it started",
  "  list [--limit <n>] [--status <s>] [--json]   the newest jobs first",
  "",
  "Exit codes of wait: the dispatch's own when it ended (0 delivered, 1 failed, 2 withheld, 3 indeterminate,",
  "75 waiting on quota, 76 stalled), 124 still running (call wait again), 130 cancelled, 4 unknown job.",
].join("\n");

const { positional, flags } = parseArgs();
const [cmd, id] = positional;
const json = Boolean(flags.json);
const say = (line = "") => console.log(line);
const fail = (line: string, code: number = EXIT.FAILURES): never => { console.error(line); process.exit(code); };

function store() {
  try { return openJobStore(); } catch (e) { return fail(`job: the job store cannot be opened: ${(e as Error).message}`); }
}

function needJob(db: ReturnType<typeof openJobStore>): Job {
  if (!id) fail(USAGE, EXIT.INVALID_ARGS);
  const job = getJob(db, id!);
  if (!job) fail(`job: no job "${id}" on this computer. See them: nrv job list`, EXIT.INVALID_ARGS);
  return refreshJob(db, job!, pidAlive);
}

const usd = (n: number | null) => (typeof n === "number" ? `US$ ${n.toFixed(4)}` : "not known yet");
const elapsed = (job: Job) => {
  const s = Math.round(((job.ended_at ? Date.parse(job.ended_at) : Date.now()) - Date.parse(job.started_at)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};

function describe(job: Job): void {
  const { line } = jobOutcome(job);
  say(`Job ${job.id}: ${line}`);
  say(`  command: nrv ${job.command.join(" ")}`);
  say(`  started: ${job.started_at} (${elapsed(job)}${job.ended_at ? "" : " so far"})${job.pid ? ` · pid ${job.pid}` : ""}`);
  say(`  project id: ${job.project ?? "not assigned yet"}`);
  say(`  outputs: ${job.outputs_dir ?? "not known yet"}`);
  if (job.outputs_dir) say(`  status file: ${path.join(job.outputs_dir, "_STATUS.json")}`);
  if (job.status !== "running") say(`  cost: ${usd(job.cost_usd)}`);
  if (job.log_file) say(`  output: ${job.log_file}`);
  if (job.status === "finished" && job.project) say(`  ask for changes: nrv revise ${job.project} "<change>"`);
}

function emit(job: Job, extra: Record<string, unknown> = {}): void {
  const { code, line } = jobOutcome(job);
  console.log(JSON.stringify({ ok: true, job, exit_code: code, outcome: line, ...extra }));
}

if (cmd === "status") {
  const db = store();
  const job = needJob(db);
  if (json) emit(job); else describe(job);
  process.exit(EXIT.OK);
}

if (cmd === "wait") {
  const db = store();
  const job0 = needJob(db);
  let timeout = JOB_WAIT_DEFAULT_S;
  if (flags.timeout !== undefined) {
    const t = Number(flags.timeout);
    if (!Number.isFinite(t) || t < 0) fail(`job wait: --timeout is seconds, 0 to ${JOB_WAIT_MAX_S}`, EXIT.INVALID_ARGS);
    timeout = Math.min(JOB_WAIT_MAX_S, t);
  }
  const { job, timedOut } = job0.status === "running" ? await waitJob(db, job0.id, timeout * 1000, { alive: pidAlive }) : { job: job0, timedOut: false };
  const final = job ?? job0;
  const { code } = jobOutcome(final);
  if (json) emit(final, { timed_out: timedOut });
  else {
    describe(final);
    if (final.status === "running") say(`Still running after ${timeout} s of waiting. Run \`nrv job wait ${final.id}\` again.`);
  }
  process.exit(code);
}

if (cmd === "cancel") {
  const db = store();
  const job = needJob(db);
  if (job.status !== "running") {
    if (json) emit(job); else say(`Job ${job.id} is not running (${jobOutcome(job).line}). Nothing to cancel.`);
    process.exit(EXIT.OK);
  }
  const r = cancelJob(db, job.id, (pid) => {
    const ended = killProcessTree(pid);
    let deadline = Date.now() + 5_000;
    while (ended.some(pidAlive) && Date.now() < deadline) Bun.sleepSync(100);
    for (const p of ended.filter(pidAlive)) killProcessTree(p, "SIGKILL");
    deadline = Date.now() + 2_000;
    while (ended.some(pidAlive) && Date.now() < deadline) Bun.sleepSync(100);
  });
  // The dispatch's run in the ledger is closed the way `nrv run-track stop` closes one,
  // so the supervisor does not take the stopped run for a crash and resume it.
  if (job.project) {
    spawnSync(process.execPath, [path.join(import.meta.dir, "run-track.ts"), "stop", job.project], {
      cwd: fs.existsSync(job.cwd) ? job.cwd : process.cwd(), stdio: "ignore", windowsHide: true, timeout: 30_000,
    });
  }
  if (json) emit(r.job ?? job); else say(`Job ${job.id} cancelled: its processes were ended${job.project ? ` and its run ${job.project} closed` : ""}. Files it already wrote stay where they are.`);
  process.exit(EXIT.OK);
}

if (cmd === "list") {
  const db = store();
  const status = typeof flags.status === "string" ? flags.status as JobStatus : undefined;
  if (status && !["running", "finished", "cancelled", "lost"].includes(status)) fail("job list: --status is running, finished, cancelled or lost", EXIT.INVALID_ARGS);
  const jobs = listJobs(db, { limit: Number(flags.limit) || 20, status }).map((j) => refreshJob(db, j, pidAlive));
  if (json) { console.log(JSON.stringify({ ok: true, jobs })); process.exit(EXIT.OK); }
  if (!jobs.length) { say(status ? `No ${status} job.` : "No job on this computer yet. `nrv dispatch … --exec --detach` starts one."); process.exit(EXIT.OK); }
  for (const j of jobs) {
    say(`${j.id}  ${j.status === "finished" ? (j.state ?? "finished") : j.status}  ${j.project ?? "-"}  ${j.started_at}${j.detached ? "  detached" : ""}`);
  }
  process.exit(EXIT.OK);
}

console.error(USAGE);
process.exit(cmd && cmd !== "help" ? EXIT.INVALID_ARGS : EXIT.OK);
