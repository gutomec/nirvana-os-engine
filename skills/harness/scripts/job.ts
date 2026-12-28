#!/usr/bin/env bun
// job.ts — `nrv job`: the dispatches of this computer, by job id.
//
//   nrv job status <id> [--json]                      where the job is, its project and outputs
//   nrv job wait <id> [--timeout <s>] [--json]        block until it ends, or the timeout passes
//   nrv job cancel <id>                               stop it and everything it started
//   nrv job resume <id> [--json]                      go on with a stopped one from where it was, as a new job
//   nrv job list [--limit <n>] [--status <s>] [--project <dir>] [--json] the newest jobs first
//   nrv job events <id> [--follow] [--timeout <s>] [--json]   what the run did, in order (its _EVENTS.jsonl)
//   nrv job questions <id> [--json]                   what the run asks the person, answered or not
//   nrv job answer <id> <question-id> <answer...>     answer one; the worker goes on with it (or the answer in NIRVANA_ANSWER)
//   nrv job tell <id> <message...> [--brief-file <f>] tell the work under way something; it reads it at its next step
//                                                     (or the message in NIRVANA_MESSAGE); --brief-file: the brief rewritten
//
// `nrv dispatch … --exec --detach` starts a job and prints its id, and so does
// `nrv exec --detach` (its answer) and `nrv muse-app --detach` (the files that
// arrived), whose report `wait` and `status` print once it ends. `wait` is
// bounded (default 540 s, at most 570 s) so it fits a host's command limit,
// and says how it ended with its exit code: the dispatch's own (0 delivered,
// 2 withheld, ...), 124 while it still runs, 130 when cancelled. The store and
// every rule about it are in _shared/lib/job-store.ts; this file only reads
// argv and prints.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { readRunEvents, type RunEvent } from "../../_shared/lib/run-events.ts";
import { answerQuestion, listQuestions, pendingQuestions } from "../../_shared/lib/run-questions.ts";
import { RunMessageRefusal, sendRunMessage } from "../../_shared/lib/run-messages.ts";
import { messageDelivery, runtimeOfJob } from "../../_shared/lib/run-message-delivery.ts";
import { briefProblems, parseWorkBrief } from "../lib/work-brief.ts";
import {
  getJob, JOB_STILL_RUNNING_EXIT, JOB_WAIT_DEFAULT_S, JOB_WAIT_MAX_S, jobOutcome, listJobs, openJobStore, refreshJob, waitJob, type Job, type JobStatus,
} from "../../_shared/lib/job-store.ts";
import { pidAlive } from "../lib/run-ledger.ts";
import { endJob, jobResultFile, resumeArgs, startDetachedJob } from "../lib/job-launch.ts";
import { messageFolderOfJob } from "../lib/run-session.ts";
import { ago, columns, standing, whereOf, whoOf } from "../lib/job-words.ts";

const USAGE = [
  "usage: nrv job <command>",
  "  status <id> [--json]                         where the job is: state, project id, outputs folder, cost",
  `  wait <id> [--timeout <s>] [--json]           block until it ends, at most --timeout seconds (default ${JOB_WAIT_DEFAULT_S}, max ${JOB_WAIT_MAX_S})`,
  "  stop <id>                                    stop the job and the processes it started; what it wrote stays (cancel is the same)",
  "  resume <id> [--json]                         go on with a stopped job from where it was, in its worker's own session",
  "  list [--limit <n>] [--status <s>] [--project <dir>] [--json]   the newest jobs first; --project: only jobs started in that folder",
  "  events <id> [--follow] [--timeout <s>] [--json]   what the run did, in order; --follow waits for more until it ends",
  "  questions <id> [--json]                      what the run asks the person, answered or not",
  "  answer <id> <question-id> <answer...>        answer one of them; the worker goes on with it",
  "  tell <id> <message...> [--brief-file <f>] [--json]   tell the work under way something it reads at its next step;",
  "                                               --brief-file: the brief rewritten, which the delivery is then judged by",
  "",
  "A running job with a question nobody answered yet is in state waiting_on_person.",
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
  return withLiveState(refreshJob(db, job!, pidAlive));
}

const usd = (n: number | null) => (typeof n === "number" ? `US$ ${n.toFixed(4)}` : "not known yet");
const elapsed = (job: Job) => {
  const s = Math.round(((job.ended_at ? Date.parse(job.ended_at) : Date.now()) - Date.parse(job.started_at)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
};

/** A running job that asked the person something is waiting on them. */
function withLiveState(job: Job): Job {
  if (job.status !== "running" || !job.run_dir) return job;
  return pendingQuestions(job.run_dir).length ? { ...job, state: "waiting_on_person" } : job;
}

/** The commands whose detached job leaves a report (`nrv exec`, `nrv muse-app`) instead of a project. */
const REPORTING = new Set(["exec", "muse-app"]);

/** The report a detached `nrv exec` or `nrv muse-app` left, once it ended; null for a dispatch or a run still going. */
function execReport(job: Job): Record<string, unknown> | null {
  if (!REPORTING.has(job.command[0] ?? "") || job.status === "running") return null;
  try { return JSON.parse(fs.readFileSync(jobResultFile(job.id), "utf8")); } catch { return null; }
}

function describe(job: Job): void {
  const { line } = jobOutcome(job);
  if (REPORTING.has(job.command[0] ?? "")) {
    // A runtime asked as itself, or a request waiting for the Muse app's file: no project, no outputs folder, no gate.
    say(`Job ${job.id}: ${line}`);
    say(`  command: nrv ${job.command.join(" ")}`);
    say(`  started: ${job.started_at} (${elapsed(job)}${job.ended_at ? "" : " so far"})${job.pid ? ` · pid ${job.pid}` : ""}`);
    if (job.log_file) say(`  output: ${job.log_file}`);
    const report = execReport(job);
    if (report) {
      if (report.session_id) say(`  session: ${report.session_id}`);
      if (report.error) say(`  error: ${report.error}`);
      say("");
      say(String(report.result ?? "").replace(/\s+$/, ""));
    }
    return;
  }
  say(`Job ${job.id}: ${job.state === "waiting_on_person" ? "waiting on you: a question is open (nrv job questions " + job.id + ")" : line}`);
  say(`  command: nrv ${job.command.join(" ")}`);
  say(`  started: ${job.started_at} (${elapsed(job)}${job.ended_at ? "" : " so far"})${job.pid ? ` · pid ${job.pid}` : ""}`);
  say(`  project id: ${job.project ?? "not assigned yet"}`);
  say(`  outputs: ${job.outputs_dir ?? "not known yet"}`);
  if (job.outputs_dir) say(`  status file: ${path.join(job.outputs_dir, "_STATUS.json")}`);
  if (job.status !== "running") say(`  cost: ${usd(job.cost_usd)}`);
  if (job.log_file) say(`  output: ${job.log_file}`);
  if (job.run_dir) say(`  run folder: ${job.run_dir} (events: nrv job events ${job.id})`);
  if (job.schedule_id) say(`  started by schedule: ${job.schedule_id} (nrv schedule show ${job.schedule_id})`);
  // A plan is not revised: a change goes to the part it is about, a job of its own named after the plan and the part.
  if (job.status === "finished" && job.project && job.command[0] === "multi-target") {
    say(`  ask for changes: nrv revise ${job.project}-<part> "<change>" (the parts: nrv multi-target status ${job.command[2] ?? "<plan file>"})`);
  } else if (job.status === "finished" && job.project) say(`  ask for changes: nrv revise ${job.project} "<change>"`);
}

function emit(job: Job, extra: Record<string, unknown> = {}): void {
  const { code, line } = jobOutcome(job);
  const report = execReport(job);
  console.log(JSON.stringify({ ok: true, job, exit_code: code, outcome: line, ...(report ? { result: report } : {}), ...extra }));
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
  const final = withLiveState(job ?? job0);
  const { code } = jobOutcome(final);
  if (json) emit(final, { timed_out: timedOut });
  else {
    describe(final);
    if (final.status === "running") say(`Still running after ${timeout} s of waiting. Run \`nrv job wait ${final.id}\` again.`);
  }
  process.exit(code);
}

if (cmd === "stop" || cmd === "cancel") {
  const db = store();
  const job = needJob(db);
  if (job.status !== "running") {
    if (json) emit(job); else say(`Job ${job.id} is not running (${jobOutcome(job).line}). Nothing to stop.`);
    process.exit(EXIT.OK);
  }
  // Its processes, then its run in the ledger, closed the way `nrv run-track stop` closes one.
  const r = endJob(db, job);
  const inside = r.inside.map((part) => part.project ?? part.id);
  if (json) emit(r.job ?? job, { inside: r.inside.map((part) => part.id) });
  else say(`Job ${job.id} stopped: its processes were ended${job.project ? ` and its run ${job.project} closed` : ""}${inside.length ? `; stopped with it: ${inside.join(", ")}` : ""}. Files it already wrote stay where they are.${resumeArgs(r.job ?? job).ok ? ` To go on from where it was: nrv job resume ${job.id}` : ""}`);
  process.exit(EXIT.OK);
}

if (cmd === "resume") {
  const db = store();
  const job = needJob(db);
  const again = resumeArgs(job);
  if (!again.ok) fail(`job resume: ${job.id} cannot go on: ${again.reason}.`, EXIT.INVALID_ARGS);
  else {
    const started = startDetachedJob(db, { script: again.script, args: again.args, command: again.command, cwd: job.cwd, project: job.project });
    if (!started.ok) fail(`job resume: it could not be started again: ${started.error}`);
    if (json) console.log(JSON.stringify({ ok: true, job_id: started.job.id, resumes: job.id, project: job.project }));
    else say(`Job ${job.id} goes on as ${started.job.id}, from where it was stopped. Wait for it: nrv job wait ${started.job.id}`);
    process.exit(EXIT.OK);
  }
}

if (cmd === "list") {
  const db = store();
  const status = typeof flags.status === "string" ? flags.status as JobStatus : undefined;
  if (status && !["running", "finished", "cancelled", "lost"].includes(status)) fail("job list: --status is running, finished, cancelled or lost", EXIT.INVALID_ARGS);
  const inside = typeof flags.project === "string" ? realpath(path.resolve(flags.project)) : null;
  const jobs = listJobs(db, { limit: inside ? 1000 : Number(flags.limit) || 20, status })
    .filter((j) => !inside || isWithin(realpath(j.cwd), inside))
    .slice(0, Number(flags.limit) || 20)
    .map((j) => withLiveState(refreshJob(db, j, pidAlive)));
  if (json) { console.log(JSON.stringify({ ok: true, jobs })); process.exit(EXIT.OK); }
  if (!jobs.length) { say(inside ? `No job started in ${inside}.` : status ? `No ${status} job.` : "No job on this computer yet. `nrv dispatch … --exec --detach` starts one."); process.exit(EXIT.OK); }
  for (const line of columns(jobs.map((j) => [standing(j), whoOf(j), whereOf(j), ago(j.started_at), j.id]))) say(line);
  say(`\nOne of them: nrv job status ${jobs[0]!.id}`);
  process.exit(EXIT.OK);
}

if (cmd === "events") {
  const db = store();
  let job = needJob(db);
  if (!job.run_dir) {
    if (json) console.log(JSON.stringify({ ok: true, job_id: job.id, events: [], note: "the run has no folder yet" }));
    else say(`Job ${job.id} has no run folder yet${job.status === "running" ? "; try again in a moment" : ""}.`);
    process.exit(EXIT.OK);
  }
  const print = (events: RunEvent[]) => {
    for (const event of events) {
      if (json) console.log(JSON.stringify(event));
      else say(`${event.ts}  ${event.type}${event.actor ? `  ${event.actor.kind}:${event.actor.id}` : ""}${event.data ? `  ${JSON.stringify(event.data)}` : ""}`);
    }
  };
  let { events, offset } = readRunEvents(job.run_dir);
  print(events);
  if (!flags.follow) process.exit(EXIT.OK);
  // Followed in steps that fit any command limit, like `wait`: exit 124 while it still runs.
  let timeout = JOB_WAIT_DEFAULT_S;
  if (flags.timeout !== undefined) {
    const t = Number(flags.timeout);
    if (!Number.isFinite(t) || t < 0) fail(`job events: --timeout is seconds, 0 to ${JOB_WAIT_MAX_S}`, EXIT.INVALID_ARGS);
    timeout = Math.min(JOB_WAIT_MAX_S, t);
  }
  const until = Date.now() + timeout * 1000;
  while (job.status === "running" && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    ({ events, offset } = readRunEvents(job.run_dir, offset));
    print(events);
    job = refreshJob(db, getJob(db, job.id) ?? job, pidAlive);
  }
  ({ events } = readRunEvents(job.run_dir, offset));
  print(events);
  process.exit(job.status === "running" ? JOB_STILL_RUNNING_EXIT : EXIT.OK);
}

if (cmd === "questions") {
  const db = store();
  const job = needJob(db);
  const questions = job.run_dir ? listQuestions(job.run_dir) : [];
  if (json) { console.log(JSON.stringify({ ok: true, job_id: job.id, state: job.state, questions })); process.exit(EXIT.OK); }
  if (!questions.length) { say(`Job ${job.id} has asked nothing.`); process.exit(EXIT.OK); }
  for (const q of questions) {
    say(`${q.id}  ${q.status === "pending" ? `waiting until ${q.deadline}` : `answered by ${q.answer!.by === "person" ? "the person" : "its default"}: ${q.answer!.answer}`}`);
    say(`  ${q.question}`);
    if (q.options.length) say(`  options: ${q.options.join(" | ")}`);
    say(`  default: ${q.default}${q.kind === "approval" ? " (an approval: unanswered, it is refused)" : ""}${q.why ? ` · why it matters: ${q.why}` : ""}`);
    if (q.status === "pending") say(`  answer: nrv job answer ${job.id} ${q.id} "<answer>"`);
  }
  process.exit(EXIT.OK);
}

if (cmd === "answer") {
  const db = store();
  const job = needJob(db);
  const questionId = positional[2];
  // NIRVANA_ANSWER: for an app that must not put the person's free text on a
  // command line a shell reads (a .cmd shim on Windows).
  const answer = (positional.length > 3 ? positional.slice(3).join(" ") : process.env.NIRVANA_ANSWER ?? "").trim();
  if (!questionId || !answer) fail(`usage: nrv job answer <id> <question-id> <answer...>  (or the answer in NIRVANA_ANSWER)`, EXIT.INVALID_ARGS);
  if (job.status !== "running" || !job.run_dir) fail(`job answer: job ${job.id} is not running; its questions took their defaults`, EXIT.INVALID_ARGS);
  const asked = listQuestions(job.run_dir!).find((q) => q.id === questionId);
  if (!asked) fail(`job answer: job ${job.id} has no question "${questionId}". See them: nrv job questions ${job.id}`, EXIT.INVALID_ARGS);
  const via = typeof flags.via === "string" && /^[a-z][a-z0-9-]{0,30}$/.test(flags.via) ? flags.via : "cli";
  const { answer: standing, won } = answerQuestion(job.run_dir!, questionId!, { answer, by: "person", via, job: job.id });
  if (json) console.log(JSON.stringify({ ok: won, job_id: job.id, answer: standing }));
  else say(won ? `Answered. The run goes on with: ${standing.answer}` : `Already answered (${standing.by === "person" ? "by the person" : "by its default"}): ${standing.answer}`);
  process.exit(won ? EXIT.OK : EXIT.CONFIRMATION_REQUIRED);
}

if (cmd === "tell") {
  const db = store();
  const job = needJob(db);
  // NIRVANA_MESSAGE: for an app that must not put the person's free text on a
  // command line a shell reads (a .cmd shim on Windows).
  const text = (positional.length > 2 ? positional.slice(2).join(" ") : process.env.NIRVANA_MESSAGE ?? "").trim();
  if (!text) fail(`usage: nrv job tell <id> <message...> [--brief-file <file>]  (or the message in NIRVANA_MESSAGE)`, EXIT.INVALID_ARGS);
  if (job.status !== "running") fail(`job tell: job ${job.id} is not running; a change to what it delivered is a revision: nrv revise ${job.project ?? "<project>"} "<change>"`, EXIT.INVALID_ARGS);
  const folder = messageFolderOfJob(job);
  if (!folder) fail(`job tell: job ${job.id} is running and has not opened its folder yet, so there is nowhere to leave the message: send it again in a few seconds`, EXIT.INVALID_ARGS);
  let brief: string | null = null;
  if (flags["brief-file"] !== undefined) {
    if (typeof flags["brief-file"] !== "string") fail("job tell: --brief-file takes the file of the rewritten brief", EXIT.INVALID_ARGS);
    try { brief = fs.readFileSync(flags["brief-file"] as string, "utf8"); } catch (e) { fail(`job tell: cannot read ${flags["brief-file"]}: ${(e as Error).message}`, EXIT.INVALID_ARGS); }
    if (!brief!.trim()) fail(`job tell: ${flags["brief-file"]} is empty`, EXIT.INVALID_ARGS);
    const problems = briefProblems(parseWorkBrief(brief!));
    if (problems.length) console.error(`⚠ ${flags["brief-file"]}: ${problems.join("; ")} (\`nrv brief check\` says what the template needs)`);
  }
  const via = typeof flags.via === "string" && /^[a-z][a-z0-9-]{0,30}$/.test(flags.via) ? flags.via : "cli";
  let sent;
  try {
    sent = sendRunMessage(folder!, { text, via, brief, job: job.id });
  } catch (e) {
    fail(`job tell: ${e instanceof RunMessageRefusal ? e.message : (e as Error).message}`, EXIT.INVALID_ARGS);
  }
  const delivery = messageDelivery(runtimeOfJob({ ...job, run_dir: folder }));
  if (json) console.log(JSON.stringify({ ok: true, job_id: job.id, message: sent, delivery }));
  else {
    say(`Sent to job ${job.id}${sent!.brief ? ", with its brief rewritten: the delivery is judged by it now" : ""}.`);
    say(delivery.how);
  }
  process.exit(EXIT.OK);
}

console.error(USAGE);
process.exit(cmd && cmd !== "help" ? EXIT.INVALID_ARGS : EXIT.OK);

function realpath(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return dir; }
}
function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
