// job-store.ts — every `nrv dispatch` as a job a caller can look up by id.
//
// A host stops a command long before a squad finishes: Hermes refuses a
// foreground command over 600 s (180 s by default) and Codex stops a tool call
// at 60 s. `nrv dispatch --detach` starts the run in the background and prints
// a job id; `nrv job wait <id>` returns when the run ends or its timeout
// passes, so a caller works in steps that fit any host. A dispatch without
// --detach records itself too, so every run of this computer is in one place.
//
// The store is one SQLite file under ~/.nirvana/state (NIRVANA_JOB_DB moves
// it). Every function takes the open database and returns plain values: no
// argv, no printing, no exit. `nrv job` (harness/scripts/job.ts) is one reader;
// a later MCP server reads and writes the same rows the same way.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { nirvanaHome } from "./deps-home.ts";

/** running: the process is working. finished: it ended and recorded how.
 *  cancelled: `cancelJob` ended it. lost: its process is gone and recorded no end. */
export type JobStatus = "running" | "finished" | "cancelled" | "lost";

export interface Job {
  id: string;
  /** The project id (the run's audit trace), once the dispatch has one. */
  project: string | null;
  /** The command as it was typed, without `nrv`: `["dispatch", "--squad=…", …]`. */
  command: string[];
  cwd: string;
  pid: number | null;
  status: JobStatus;
  /** The delivery state when it ended: `_STATUS.json`'s state, else one read from the exit code. */
  state: string | null;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  outputs_dir: string | null;
  cost_usd: number | null;
  detached: boolean;
  /** Where a detached run's output goes. */
  log_file: string | null;
  /** The run's own folder (its `_EVENTS.jsonl`, its `_QUESTIONS/`), once the dispatch has one. */
  run_dir: string | null;
  /** The schedule that started it (`nrv schedule`), when one did. */
  schedule_id: string | null;
  /** The most it may cost (USD), when it has a limit: a plan of several parts records its own. */
  cost_limit_usd: number | null;
}

/** The exit code of `nrv job wait` while the run goes on: the one `timeout(1)` uses. */
export const JOB_STILL_RUNNING_EXIT = 124;
/** The exit code of a cancelled job, as a shell reports a run stopped by Ctrl+C. */
export const JOB_CANCELLED_EXIT = 130;
/** How long `wait` blocks by default, and at most: under Hermes's 600 s foreground ceiling. */
export const JOB_WAIT_DEFAULT_S = 540;
export const JOB_WAIT_MAX_S = 570;

export function jobStoreFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NIRVANA_JOB_DB) return env.NIRVANA_JOB_DB;
  // A test that spawns a dispatch with the NIRVANA_ variables stripped still
  // never writes the owner's store: `bun test` sets NODE_ENV=test.
  if (env.NODE_ENV === "test") return path.join(os.tmpdir(), "nrv-test-jobs.sqlite");
  return path.join(nirvanaHome(), "state", "jobs.sqlite");
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project TEXT,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  pid INTEGER,
  status TEXT NOT NULL,
  state TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  outputs_dir TEXT,
  cost_usd REAL,
  detached INTEGER NOT NULL DEFAULT 0,
  log_file TEXT
);
CREATE INDEX IF NOT EXISTS jobs_started ON jobs (started_at);
CREATE INDEX IF NOT EXISTS jobs_project ON jobs (project);`;

export function openJobStore(file: string = jobStoreFile()): Database {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  // Several dispatches write at once; WAL lets a reader wait on none of them.
  db.exec("PRAGMA busy_timeout = 5000");
  try { db.exec("PRAGMA journal_mode = WAL"); } catch { /* a filesystem without WAL keeps the default */ }
  db.exec(SCHEMA);
  // Columns added after the first release: a store from before gets them here.
  for (const column of ["run_dir TEXT", "schedule_id TEXT", "cost_limit_usd REAL"]) {
    try { db.exec(`ALTER TABLE jobs ADD COLUMN ${column}`); } catch { /* already there */ }
  }
  return db;
}

/** A job id: plain, sortable by start, safe in a path and a command line. */
export function newJobId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  return `job-${stamp}-${randomBytes(3).toString("hex")}`;
}

export const JOB_ID_RE = /^job-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

function rowToJob(r: any): Job {
  let command: string[] = [];
  try { command = JSON.parse(r.command); } catch { /* an unreadable row keeps an empty command */ }
  return {
    id: r.id, project: r.project ?? null, command, cwd: r.cwd, pid: r.pid ?? null, status: r.status as JobStatus,
    state: r.state ?? null, started_at: r.started_at, ended_at: r.ended_at ?? null, exit_code: r.exit_code ?? null,
    outputs_dir: r.outputs_dir ?? null, cost_usd: typeof r.cost_usd === "number" ? r.cost_usd : null,
    detached: Boolean(r.detached), log_file: r.log_file ?? null, run_dir: r.run_dir ?? null, schedule_id: r.schedule_id ?? null,
    cost_limit_usd: typeof r.cost_limit_usd === "number" ? r.cost_limit_usd : null,
  };
}

export interface NewJob {
  id?: string;
  command: string[];
  cwd: string;
  pid?: number | null;
  project?: string | null;
  detached?: boolean;
  log_file?: string | null;
  now?: Date;
}

/** Record a job as running. With an `id` that exists, the row is kept and only
 *  its pid is set: a detached child adopts the row its parent created. */
export function createJob(db: Database, init: NewJob): Job {
  const id = init.id ?? newJobId(init.now);
  const existing = getJob(db, id);
  if (existing) {
    if (init.pid != null) db.query("UPDATE jobs SET pid = ? WHERE id = ?").run(init.pid, id);
    return getJob(db, id)!;
  }
  db.query(`INSERT INTO jobs (id, project, command, cwd, pid, status, started_at, detached, log_file)
    VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`).run(
    id, init.project ?? null, JSON.stringify(init.command), init.cwd, init.pid ?? null,
    (init.now ?? new Date()).toISOString(), init.detached ? 1 : 0, init.log_file ?? null,
  );
  return getJob(db, id)!;
}

export function getJob(db: Database, id: string): Job | null {
  const r = db.query("SELECT * FROM jobs WHERE id = ?").get(id);
  return r ? rowToJob(r) : null;
}

/** The newest jobs first. */
export function listJobs(db: Database, opts: { limit?: number; status?: JobStatus } = {}): Job[] {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 50));
  const rows = opts.status
    ? db.query("SELECT * FROM jobs WHERE status = ? ORDER BY started_at DESC, id DESC LIMIT ?").all(opts.status, limit)
    : db.query("SELECT * FROM jobs ORDER BY started_at DESC, id DESC LIMIT ?").all(limit);
  return rows.map(rowToJob);
}

/** What a running job learned about itself: its project id, its outputs folder and its run folder; or the schedule that started it. */
export function noteJob(db: Database, id: string, info: { project?: string | null; outputs_dir?: string | null; pid?: number | null; run_dir?: string | null; schedule_id?: string | null; cost_limit_usd?: number | null }): void {
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  for (const k of ["project", "outputs_dir", "pid", "run_dir", "schedule_id", "cost_limit_usd"] as const) {
    const v = info[k];
    if (v === undefined || v === null || v === "") continue;
    sets.push(`${k} = ?`);
    vals.push(v);
  }
  if (sets.length) db.query(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
}

/** The delivery state a dispatch's exit code stands for (dispatch.ts, "Exit codes"). */
export function stateFromExit(code: number): string {
  switch (code) {
    case 0: return "delivered";
    case 2: return "withheld";
    case 3: return "indeterminate";
    case 4: return "refused";
    case 75: return "quota_wait";
    case 76: return "stalled";
    default: return "failed";
  }
}

/** Record how a running job ended. A job already cancelled or finished stays as it is. */
export function finishJob(db: Database, id: string, end: {
  exit_code: number; state?: string | null; project?: string | null; outputs_dir?: string | null; cost_usd?: number | null; now?: Date;
}): Job | null {
  db.query(`UPDATE jobs SET status = 'finished', exit_code = ?, state = ?, ended_at = ?,
      project = COALESCE(?, project), outputs_dir = COALESCE(?, outputs_dir), cost_usd = COALESCE(?, cost_usd)
    WHERE id = ? AND status = 'running'`).run(
    end.exit_code, end.state ?? stateFromExit(end.exit_code), (end.now ?? new Date()).toISOString(),
    end.project ?? null, end.outputs_dir ?? null, typeof end.cost_usd === "number" ? end.cost_usd : null, id,
  );
  return getJob(db, id);
}

/** Is a process alive? `process.kill(pid, 0)` asks without signalling, on every system. */
export function processAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException)?.code === "EPERM"; }
}

/** A running job whose process is gone without recording an end is lost. */
export function refreshJob(db: Database, job: Job, alive: (pid: number) => boolean = processAlive, now: Date = new Date()): Job {
  if (job.status !== "running" || job.pid == null || alive(job.pid)) return job;
  // The process may have recorded its end between the read and the check.
  const fresh = getJob(db, job.id);
  if (!fresh || fresh.status !== "running") return fresh ?? job;
  db.query("UPDATE jobs SET status = 'lost', ended_at = ? WHERE id = ? AND status = 'running'").run(now.toISOString(), job.id);
  return getJob(db, job.id) ?? job;
}

/** Wait until the job is no longer running, or `timeoutMs` passes. */
export async function waitJob(db: Database, id: string, timeoutMs: number, opts: { pollMs?: number; alive?: (pid: number) => boolean } = {}): Promise<{ job: Job | null; timedOut: boolean }> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const poll = Math.max(50, opts.pollMs ?? 1000);
  for (;;) {
    const raw = getJob(db, id);
    if (!raw) return { job: null, timedOut: false };
    const job = refreshJob(db, raw, opts.alive);
    if (job.status !== "running") return { job, timedOut: false };
    const left = deadline - Date.now();
    if (left <= 0) return { job, timedOut: true };
    await new Promise((r) => setTimeout(r, Math.min(poll, left)));
  }
}

/** End a running job's process and record it as cancelled. `kill` ends the
 *  process and its children and returns once they are gone (the caller's way:
 *  a process tree on POSIX, `taskkill /T` on Windows). */
export function cancelJob(db: Database, id: string, kill: (pid: number) => void, now: Date = new Date()): { job: Job | null; cancelled: boolean } {
  const job = getJob(db, id);
  if (!job || job.status !== "running") return { job, cancelled: false };
  // Marked first: the process's own exit handler then leaves the row alone.
  db.query("UPDATE jobs SET status = 'cancelled', ended_at = ?, exit_code = ?, state = 'cancelled' WHERE id = ? AND status = 'running'")
    .run(now.toISOString(), JOB_CANCELLED_EXIT, id);
  if (job.pid != null) { try { kill(job.pid); } catch { /* already gone */ } }
  return { job: getJob(db, id), cancelled: true };
}

/** The jobs that ran inside a stopped job's processes (a plan's parts, stopped with the plan): cancelled with it,
 *  not lost. Only rows still running whose pid was among the processes ended. */
export function cancelJobsOfPids(db: Database, pids: number[], now: Date = new Date()): Job[] {
  const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 1))];
  if (!wanted.length) return [];
  const rows = db.query(`SELECT id FROM jobs WHERE status = 'running' AND pid IN (${wanted.map(() => "?").join(", ")})`).all(...wanted) as Array<{ id: string }>;
  const update = db.query("UPDATE jobs SET status = 'cancelled', ended_at = ?, exit_code = ?, state = 'cancelled' WHERE id = ? AND status = 'running'");
  for (const row of rows) update.run(now.toISOString(), JOB_CANCELLED_EXIT, row.id);
  return rows.map((row) => getJob(db, row.id)).filter((job): job is Job => job != null);
}

/** The exit code a caller gets for a job, and one line saying what it means. */
export function jobOutcome(job: Job): { code: number; line: string } {
  if (job.status === "running") {
    return { code: JOB_STILL_RUNNING_EXIT, line: `still running (exit ${JOB_STILL_RUNNING_EXIT}): call \`nrv job wait ${job.id}\` again` };
  }
  if (job.status === "cancelled") return { code: JOB_CANCELLED_EXIT, line: `cancelled (exit ${JOB_CANCELLED_EXIT}); nothing more runs` };
  if (job.status === "lost") return { code: 1, line: "lost (exit 1): its process ended without recording how; read the project's _STATUS.json" };
  const code = job.exit_code ?? 1;
  return { code, line: `ended: ${job.state ?? stateFromExit(code)} (exit ${code})` };
}
