// schedule-fire.ts — start a schedule's work when it comes due.
//
// `nrv schedule tick` (the computer's timer calls it once a minute) takes each
// schedule that came due, moves it to its next moment, and starts its work the
// way a person starts it: `nrv dispatch … --exec --detach` or `nrv bot ask …
// --detach`, in the schedule's project folder. What starts is an ordinary job;
// its row names the schedule. Every check those commands make happens there,
// once, the same for a schedule as for a person.
//
// When the last job a schedule started is still running, the occurrence is
// skipped and recorded as such: work never piles up behind itself.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import { JOB_ID_RE, jobStoreFile, noteJob } from "../../_shared/lib/job-store.ts";
import {
  claimSchedule, dueSchedules, recordFire, runningJobOf, type Schedule, type ScheduleAction, type ScheduleFire,
} from "../../_shared/lib/schedule-store.ts";

/** Set for the command a schedule starts: the job's own process knows which schedule it is. */
export const SCHEDULE_ID_ENV = "NIRVANA_SCHEDULE_ID";

const SCRIPTS = path.join(import.meta.dir, "..", "scripts");

/** Where a schedule keeps what it hands to the work it starts (the brief). */
export function scheduleFolder(id: string): string {
  return path.join(path.dirname(jobStoreFile()), "schedules", id);
}

/** The `nrv dispatch` arguments for a schedule's dispatch, as an app or a person would type them. */
export function dispatchArgs(action: Extract<ScheduleAction, { kind: "dispatch" }>, briefFile: string): string[] {
  const target = action.target;
  const args = [target.kind === "auto" ? "--auto" : target.kind === "agent-x" ? "--agent-x" : `--${target.kind}=${target.slug}`];
  args.push(`--brief-file=${briefFile}`, "--exec", "--detach");
  if (action.runtime) args.push(`--runtime=${action.runtime}`);
  if (action.runtime && action.model) args.push(`--model=${action.model}`);
  if (action.max_budget_usd != null) args.push(`--max-budget=${action.max_budget_usd}`);
  if (action.safe) args.push("--safe");
  for (const [name, value] of Object.entries(action.intake ?? {})) args.push("--intake", `${name}=${value}`);
  return args;
}

export type Launch = (schedule: Schedule) => { ok: true; job: string } | { ok: false; error: string };

const ANSI = /\x1b\[[0-9;]*m/g;

/** The last lines a refused command wrote, without colour: what the history shows as the reason. */
function reason(text: string, status: number | null): string {
  const lines = text.replace(ANSI, "").split("\n").map(line => line.trim()).filter(Boolean);
  return lines.slice(-3).join(" ").slice(0, 600) || `it ended with exit ${status ?? "unknown"}`;
}

/** Start a schedule's work in the background and return its job id. */
export const launch: Launch = (schedule) => {
  if (!fs.existsSync(schedule.cwd)) return { ok: false, error: `its project folder ${schedule.cwd} is no longer there` };
  const env: NodeJS.ProcessEnv = { ...process.env, [SCHEDULE_ID_ENV]: schedule.id };
  // The tick is no job of its own: what it starts records a job of its own.
  delete env.NIRVANA_JOB_ID;
  const action = schedule.action;
  if (action.kind === "dispatch") {
    const folder = scheduleFolder(schedule.id);
    fs.mkdirSync(folder, { recursive: true });
    const brief = path.join(folder, "brief.md");
    fs.writeFileSync(brief, `${action.brief.trim()}\n`, "utf8");
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, "dispatch.ts"), ...dispatchArgs(action, brief)], {
      cwd: schedule.cwd, env, encoding: "utf8", timeout: 180_000, windowsHide: true,
    });
    const job = (r.stdout ?? "").split("\n").map(line => line.replace(ANSI, "").trim()).reverse().find(line => JOB_ID_RE.test(line));
    return job && r.status === 0 ? { ok: true, job } : { ok: false, error: reason(`${r.stderr ?? ""}\n${r.error?.message ?? ""}`, r.status) };
  }
  // The task goes in the environment, as an app passes free text, never on a command line.
  env.NIRVANA_BOT_TASK = action.task;
  const args = [path.join(SCRIPTS, "bot.ts"), "ask", action.bot, "--detach", "--json", ...(action.host ? ["--host", action.host] : [])];
  const r = spawnSync(process.execPath, args, { cwd: schedule.cwd, env, encoding: "utf8", timeout: 180_000, windowsHide: true });
  try {
    const answer = JSON.parse((r.stdout ?? "").trim().split("\n").at(-1) ?? "") as { ok?: boolean; job?: string };
    if (answer.ok && answer.job && JOB_ID_RE.test(answer.job)) return { ok: true, job: answer.job };
  } catch { /* the reason is on stderr */ }
  return { ok: false, error: reason(`${r.stderr ?? ""}\n${r.error?.message ?? ""}`, r.status) };
};

/** Start a schedule's work now and record how that went. `due` is the moment it came due; null when started out of turn. */
export function fireSchedule(db: Database, schedule: Schedule, opts: { due: string | null; now?: Date; launch?: Launch }): ScheduleFire {
  const now = opts.now ?? new Date();
  const base = { schedule_id: schedule.id, due_at: opts.due, fired_at: now.toISOString() };
  const running = runningJobOf(db, schedule.id);
  if (running) return recordFire(db, { ...base, outcome: "skipped", job_id: null, detail: `the last one, job ${running}, was still running` });
  const started = (opts.launch ?? launch)(schedule);
  if (!started.ok) return recordFire(db, { ...base, outcome: "failed", job_id: null, detail: started.error });
  try { noteJob(db, started.job, { schedule_id: schedule.id }); } catch { /* the fire still names the job */ }
  return recordFire(db, { ...base, outcome: "started", job_id: started.job, detail: null });
}

/** Start everything that came due by `now`; an occurrence missed while the computer was off runs once, late. */
export function tick(db: Database, opts: { now?: Date; launch?: Launch } = {}): Array<{ schedule: Schedule; fire: ScheduleFire }> {
  const now = opts.now ?? new Date();
  const fired: Array<{ schedule: Schedule; fire: ScheduleFire }> = [];
  for (const schedule of dueSchedules(db, now)) {
    if (!claimSchedule(db, schedule, now)) continue;
    fired.push({ schedule, fire: fireSchedule(db, schedule, { due: schedule.next_at, now, launch: opts.launch }) });
  }
  return fired;
}
