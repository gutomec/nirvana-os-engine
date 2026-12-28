#!/usr/bin/env bun
// status.ts — `nrv status`: what this computer's Nirvana is doing, in one look.
//
//   nrv status [--json]
//
// What waits for the person comes first, then what is working, what was stopped and can go on, and what ended lately, each with the
// command that goes on with it; then the work that is scheduled. It reads the job store and the
// schedules and starts nothing. The ledger's own view, for a run nobody drives, is `nrv supervisor status`.
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { pendingQuestions } from "../../_shared/lib/run-questions.ts";
import { jobOutcome, listJobs, openJobStore, refreshJob, type Job } from "../../_shared/lib/job-store.ts";
import { listSchedules, prepareSchedules } from "../../_shared/lib/schedule-store.ts";
import { stoppedToGoOn } from "../lib/job-launch.ts";
import { pidAlive } from "../lib/run-ledger.ts";
import { ago, columns, homeShort, lasted, onlyPrepared, standing, whereOf, whoOf } from "../lib/job-words.ts";

const USAGE = "usage: nrv status [--json]\n\nWhat waits for you, what is working, what was stopped and can go on, what ended lately and what is scheduled, each with the command that goes on with it. Starts nothing.";
/** What ended lately: the newest of the last days, and no more than fit a look. */
const LATELY_DAYS = 7;
const LATELY_SHOWN = 5;

const { flags } = parseArgs();
if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }

const db = openJobStore();
const now = Date.now();
const open = listJobs(db, { limit: 1000, status: "running" }).map((job) => refreshJob(db, job, pidAlive)).filter((job) => job.status === "running");
const asks = (job: Job) => (job.run_dir ? pendingQuestions(job.run_dir) : []);
const waiting = open.flatMap((job) => { const questions = asks(job); return questions.length ? [{ job: { ...job, state: "waiting_on_person" }, questions }] : []; });
const working = open.filter((job) => !waiting.some((item) => item.job.id === job.id));
// A folder prepared and never run is not work that ended.
const ended = listJobs(db, { limit: 200 })
  .filter((job) => !onlyPrepared(job) && (job.status === "running" || now - Date.parse(job.ended_at ?? job.started_at) < LATELY_DAYS * 86_400_000));
// Stopped midway, it goes on from where it was: said apart, with the command that does it.
const stopped = stoppedToGoOn(ended).slice(0, LATELY_SHOWN);
const lately = ended
  .filter((job) => job.status !== "running" && !stopped.includes(job))
  .slice(0, LATELY_SHOWN);
const scheduled = listSchedules(prepareSchedules(db)).filter((item) => item.status === "active");

if (flags.json) {
  console.log(JSON.stringify({ ok: true, waiting, working, stopped, lately, scheduled: scheduled.map(({ id, name, next_at, cwd }) => ({ id, name, next_at, cwd })) }));
  process.exit(EXIT.OK);
}

const say = (line = "") => console.log(line);

if (waiting.length) {
  say(`WAITING FOR YOU (${waiting.length})`);
  for (const { job, questions } of waiting) {
    say(`  ${whoOf(job)} · ${whereOf(job)} · started ${ago(job.started_at, now)}`);
    for (const question of questions) {
      say(`    ${question.question}`);
      say(`    nrv job answer ${job.id} ${question.id} "<answer>"`);
    }
  }
  say();
}
if (working.length) {
  say(`WORKING (${working.length})`);
  for (const line of columns(working.map((job) => [whoOf(job), whereOf(job), `for ${lasted(job, now)}`, `nrv job status ${job.id}`]))) say(`  ${line}`);
  say();
}
if (!open.length) { say("Nothing is running."); say(); }
if (stopped.length) {
  say(`STOPPED, CAN GO ON (${stopped.length})`);
  for (const line of columns(stopped.map((job) => [whoOf(job), whereOf(job), ago(job.ended_at ?? job.started_at, now), `nrv job resume ${job.id}`]))) say(`  ${line}`);
  say();
}
if (lately.length) {
  say("ENDED LATELY");
  for (const line of columns(lately.map((job) => [standing(job), whoOf(job), whereOf(job), ago(job.ended_at ?? job.started_at, now), `nrv job status ${job.id}`]))) say(`  ${line}`);
  // Where the newest one's files are: what a person most often looks for.
  const newest = lately.find((job) => job.outputs_dir && jobOutcome(job).code === 0);
  if (newest) say(`  The newest files: ${homeShort(newest.outputs_dir!)}`);
  say();
}
if (scheduled.length) {
  const next = scheduled.find((item) => item.next_at);
  say(`SCHEDULED (${scheduled.length})`);
  say(`  ${next ? `next: ${next.name}, ${new Date(next.next_at!).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : "each watches its folder"}  ·  nrv schedule list`);
  say();
}
say(lately.length || stopped.length || open.length ? "All of them: nrv job list" : 'Start something: nrv dispatch --auto "<request>" --exec');
process.exit(EXIT.OK);
