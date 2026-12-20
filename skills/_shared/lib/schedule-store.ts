// schedule-store.ts — work the person wants done later, or again and again.
//
// A schedule is a dispatch (a business, a squad, Nirvana's choice or the
// generalist, with its brief) or a call to a bot (with its task), started in a
// project folder when its time comes. Each time it comes due, `nrv schedule
// tick` starts it the way a person would, `nrv dispatch … --detach` or `nrv bot
// ask … --detach`, so what runs is an ordinary job: `nrv job` follows it, the
// apps list it, and its row names the schedule that started it.
//
// One that watches a folder has no next moment: each tick looks at the folder
// (schedule-arrivals.ts), and its work starts when files arrive there.
//
// The schedules live in the job store's SQLite file (job-store.ts), next to the
// jobs they start. Every function takes the open database and returns plain
// values: no argv, no printing, no exit, no process started.
//
// Two ticks may run at once (the computer's timer and an open app): a schedule
// is claimed by moving its next moment forward in one statement that only
// succeeds for the tick that read it first, so an occurrence starts once.
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getJob, refreshJob } from "./job-store.ts";
import { ARRIVALS_SCHEMA, beginArrivals, checkFolder, checkFolderFor, forgetArrivals } from "./schedule-arrivals.ts";
import { checkWhen, nextOccurrence, type When } from "./schedule-time.ts";
import { cleanModelId } from "./system-model.ts";

export type ScheduleTarget = { kind: "auto" } | { kind: "agent-x" } | { kind: "business"; slug: string } | { kind: "squad"; slug: string };

export type ScheduleAction =
  | {
      kind: "dispatch";
      target: ScheduleTarget;
      brief: string;
      /** The runtime that runs it; none: the one `nrv dispatch` would choose then. */
      runtime?: string | null;
      /** The model its runtime uses (`nrv dispatch --model`); none: the runtime's own when it runs. */
      model?: string | null;
      max_budget_usd?: number | null;
      safe?: boolean;
      /** Answers to the target's intake questions, by name. */
      intake?: Record<string, string>;
    }
  | {
      kind: "bot";
      /** The bot as `nrv bot ask` takes it: one of the person's own, an OpenBot agent or a Hermes Bot. */
      bot: string;
      task: string;
      host?: "nirvana" | "openbot" | "hermes" | null;
    };

/** active: it will come due, or it watches its folder. paused: the person stopped it. done: a one-time schedule that ran. */
export type ScheduleStatus = "active" | "paused" | "done";

export interface Schedule {
  id: string;
  name: string;
  when: When;
  action: ScheduleAction;
  /** The project folder the work starts in. */
  cwd: string;
  enabled: boolean;
  /** The next moment it comes due (ISO), or null when it never will again. */
  next_at: string | null;
  created_at: string;
  updated_at: string;
  status: ScheduleStatus;
}

/** started: a job began. skipped: the last one was still running. failed: nothing could start, and why. */
export type FireOutcome = "started" | "skipped" | "failed";

export interface ScheduleFire {
  schedule_id: string;
  /** The moment it came due; null when the person started it out of turn. */
  due_at: string | null;
  fired_at: string;
  outcome: FireOutcome;
  job_id: string | null;
  detail: string | null;
  /** The files that started it, for a schedule that watches a folder: how many, and the first names. */
  files?: { count: number; names: string[] } | null;
}

/** How many past fires each schedule keeps. */
export const FIRES_KEPT = 100;

const SCHEMA = `CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  when_json TEXT NOT NULL,
  action_json TEXT NOT NULL,
  cwd TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules (enabled, next_at);
CREATE TABLE IF NOT EXISTS schedule_fires (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id TEXT NOT NULL,
  due_at TEXT,
  fired_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  job_id TEXT,
  detail TEXT,
  files_json TEXT
);
CREATE INDEX IF NOT EXISTS schedule_fires_of ON schedule_fires (schedule_id, seq);`;

/** Add the schedule tables to an open job store. */
export function prepareSchedules(db: Database): Database {
  db.exec(SCHEMA);
  db.exec(ARRIVALS_SCHEMA);
  // A store made before a schedule could watch a folder.
  const columns = db.query("PRAGMA table_info(schedule_fires)").all() as Array<{ name: string }>;
  if (!columns.some(c => c.name === "files_json")) {
    try { db.exec("ALTER TABLE schedule_fires ADD COLUMN files_json TEXT"); } catch (e) { if (!/duplicate column/i.test((e as Error).message)) throw e; }
  }
  return db;
}

export const SCHEDULE_ID_RE = /^sch-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

export function newScheduleId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
  return `sch-${stamp}-${randomBytes(3).toString("hex")}`;
}

const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const INTAKE_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;

/** Check an action before it is kept; throws with what is wrong. Whether the target exists is the caller's check. */
export function checkAction(action: ScheduleAction): ScheduleAction {
  if (action?.kind === "dispatch") {
    const target = action.target;
    if (!target || !["auto", "agent-x", "business", "squad"].includes(target.kind)) throw new Error("the work goes to a business, a squad, auto or agent-x");
    if ((target.kind === "business" || target.kind === "squad") && !SLUG.test(target.slug ?? "")) throw new Error(`"${(target as { slug?: string }).slug ?? ""}" is not a ${target.kind} slug`);
    const brief = String(action.brief ?? "").trim();
    if (brief.length < 10) throw new Error("the brief says what to do: write at least a sentence");
    if (action.max_budget_usd != null && !(Number.isFinite(action.max_budget_usd) && action.max_budget_usd > 0)) throw new Error("the spending limit is a number of dollars above 0");
    for (const name of Object.keys(action.intake ?? {})) if (!INTAKE_NAME.test(name)) throw new Error(`"${name}" is not an intake question's name`);
    const kept: ScheduleAction = { kind: "dispatch", target: target.kind === "business" || target.kind === "squad" ? { kind: target.kind, slug: target.slug } : { kind: target.kind }, brief };
    if (action.runtime) kept.runtime = String(action.runtime).trim();
    if (action.model) {
      const model = cleanModelId(action.model);
      if (!model) throw new Error(`"${action.model}" is not a model id`);
      if (!kept.runtime) throw new Error("a model belongs to one runtime: say which runtime runs it");
      kept.model = model;
    }
    if (action.max_budget_usd != null) kept.max_budget_usd = action.max_budget_usd;
    if (action.safe) kept.safe = true;
    const intake = Object.fromEntries(Object.entries(action.intake ?? {}).map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v));
    if (Object.keys(intake).length) kept.intake = intake;
    return kept;
  }
  if (action?.kind === "bot") {
    const bot = String(action.bot ?? "").trim();
    const task = String(action.task ?? "").trim();
    if (!bot) throw new Error("say which bot");
    if (task.length < 3) throw new Error("say what the bot should do");
    const kept: ScheduleAction = { kind: "bot", bot, task };
    if (action.host) {
      if (!["nirvana", "openbot", "hermes"].includes(action.host)) throw new Error("a bot's host is nirvana, openbot or hermes");
      kept.host = action.host;
    }
    return kept;
  }
  throw new Error("a schedule starts a dispatch or a bot's call");
}

/** A name from the brief's or the task's first line. */
export function nameOf(action: ScheduleAction): string {
  const text = action.kind === "dispatch" ? action.brief : action.task;
  const line = text.split("\n").map(l => l.trim()).find(Boolean) ?? "";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

function rowToSchedule(r: any): Schedule {
  const when = JSON.parse(r.when_json) as When;
  const action = JSON.parse(r.action_json) as ScheduleAction;
  const enabled = Boolean(r.enabled);
  return {
    id: r.id, name: r.name, when, action, cwd: r.cwd, enabled, next_at: r.next_at ?? null,
    created_at: r.created_at, updated_at: r.updated_at,
    status: !enabled ? "paused" : r.next_at || when.kind === "folder" ? "active" : "done",
  };
}

export interface NewSchedule {
  name?: string;
  when: When;
  action: ScheduleAction;
  cwd: string;
  now?: Date;
  id?: string;
}

/** Check when a schedule starts, by the clock or by a folder, for work in `cwd`. Throws with what is wrong. */
export function checkStart(when: When, cwd: string, now: Date): When {
  if (when?.kind !== "folder") return checkWhen(when, now);
  const checked = checkFolder(when);
  checkFolderFor(checked, cwd);
  return checked;
}

/** Check a schedule and keep it; returns it with its first moment. Throws with what is wrong. */
export function createSchedule(db: Database, init: NewSchedule): Schedule {
  const now = init.now ?? new Date();
  const when = checkStart(init.when, init.cwd, now);
  const action = checkAction(init.action);
  const id = init.id ?? newScheduleId(now);
  const name = (init.name ?? "").trim().slice(0, 120) || nameOf(action);
  const next = nextOccurrence(when, new Date(now.getTime() - 1));
  db.query(`INSERT INTO schedules (id, name, when_json, action_json, cwd, enabled, next_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(id, name, JSON.stringify(when), JSON.stringify(action), init.cwd, next?.toISOString() ?? null, now.toISOString(), now.toISOString());
  if (when.kind === "folder") beginArrivals(db, id, when, now);
  return getSchedule(db, id)!;
}

export function getSchedule(db: Database, id: string): Schedule | null {
  const r = db.query("SELECT * FROM schedules WHERE id = ?").get(id);
  return r ? rowToSchedule(r) : null;
}

/** Active ones first, the soonest first; then paused ones; then those that are done. */
export function listSchedules(db: Database): Schedule[] {
  const order: Record<ScheduleStatus, number> = { active: 0, paused: 1, done: 2 };
  return db.query("SELECT * FROM schedules ORDER BY created_at DESC").all().map(rowToSchedule)
    .sort((a, b) => order[a.status] - order[b.status] || (a.next_at ?? "~").localeCompare(b.next_at ?? "~"));
}

export interface ScheduleChanges {
  name?: string;
  when?: When;
  action?: ScheduleAction;
  cwd?: string;
  now?: Date;
}

/** Change a schedule. A new `when` counts again from now; the same folder goes on from what it already saw. Throws with what is wrong. */
export function updateSchedule(db: Database, id: string, changes: ScheduleChanges): Schedule {
  const current = getSchedule(db, id);
  if (!current) throw new Error(`there is no schedule "${id}"`);
  const now = changes.now ?? new Date();
  const cwd = changes.cwd ?? current.cwd;
  const when = changes.when ? checkStart(changes.when, cwd, now) : current.when;
  if (!changes.when && when.kind === "folder") checkFolderFor(when, cwd);
  const action = changes.action ? checkAction(changes.action) : current.action;
  const name = changes.name !== undefined ? changes.name.trim().slice(0, 120) || nameOf(action) : current.name;
  const next = changes.when ? nextOccurrence(when, new Date(now.getTime() - 1)) : current.next_at ? new Date(current.next_at) : null;
  db.query("UPDATE schedules SET name = ?, when_json = ?, action_json = ?, cwd = ?, next_at = ?, updated_at = ? WHERE id = ?")
    .run(name, JSON.stringify(when), JSON.stringify(action), cwd, next?.toISOString() ?? null, now.toISOString(), id);
  if (when.kind !== "folder") forgetArrivals(db, id);
  else if (current.when.kind !== "folder" || current.when.folder !== when.folder) beginArrivals(db, id, when, now);
  return getSchedule(db, id)!;
}

/** Pause or resume. Resuming counts from now: what came due, or arrived, while it was paused does not run. */
export function setEnabled(db: Database, id: string, enabled: boolean, now: Date = new Date()): Schedule {
  const current = getSchedule(db, id);
  if (!current) throw new Error(`there is no schedule "${id}"`);
  const next = enabled ? nextOccurrence(current.when, new Date(now.getTime() - 1)) : current.next_at ? new Date(current.next_at) : null;
  db.query("UPDATE schedules SET enabled = ?, next_at = ?, updated_at = ? WHERE id = ?").run(enabled ? 1 : 0, next?.toISOString() ?? null, now.toISOString(), id);
  if (enabled && !current.enabled && current.when.kind === "folder") beginArrivals(db, id, current.when, now);
  return getSchedule(db, id)!;
}

export function removeSchedule(db: Database, id: string): boolean {
  const removed = db.query("DELETE FROM schedules WHERE id = ?").run(id).changes > 0;
  db.query("DELETE FROM schedule_fires WHERE schedule_id = ?").run(id);
  forgetArrivals(db, id);
  return removed;
}

const WATCHES = "enabled = 1 AND json_extract(when_json, '$.kind') = 'folder'";

/** The schedules that watch a folder now. */
export function watchingSchedules(db: Database): Schedule[] {
  return db.query(`SELECT * FROM schedules WHERE ${WATCHES} ORDER BY created_at`).all().map(rowToSchedule);
}

/** The schedules that came due by `now`. */
export function dueSchedules(db: Database, now: Date): Schedule[] {
  return db.query("SELECT * FROM schedules WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at").all(now.toISOString()).map(rowToSchedule);
}

/**
 * Take a due schedule for this tick: its next moment moves past `now` (once, however many were missed while the
 * computer was off), and only the tick that read it first gets true.
 */
export function claimSchedule(db: Database, schedule: Schedule, now: Date): boolean {
  if (!schedule.next_at) return false;
  const next = nextOccurrence(schedule.when, now);
  return db.query("UPDATE schedules SET next_at = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_at = ?")
    .run(next?.toISOString() ?? null, now.toISOString(), schedule.id, schedule.next_at).changes === 1;
}

export function recordFire(db: Database, fire: ScheduleFire): ScheduleFire {
  db.query("INSERT INTO schedule_fires (schedule_id, due_at, fired_at, outcome, job_id, detail, files_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(fire.schedule_id, fire.due_at, fire.fired_at, fire.outcome, fire.job_id, fire.detail, fire.files ? JSON.stringify(fire.files) : null);
  db.query(`DELETE FROM schedule_fires WHERE schedule_id = ? AND seq NOT IN
    (SELECT seq FROM schedule_fires WHERE schedule_id = ? ORDER BY seq DESC LIMIT ?)`).run(fire.schedule_id, fire.schedule_id, FIRES_KEPT);
  return fire;
}

/** The newest fires first. */
export function listFires(db: Database, scheduleId: string, limit = 20): ScheduleFire[] {
  const rows = db.query("SELECT schedule_id, due_at, fired_at, outcome, job_id, detail, files_json FROM schedule_fires WHERE schedule_id = ? ORDER BY seq DESC LIMIT ?")
    .all(scheduleId, Math.max(1, Math.min(FIRES_KEPT, limit))) as Array<ScheduleFire & { files_json: string | null }>;
  return rows.map(({ files_json, ...fire }) => (files_json ? { ...fire, files: JSON.parse(files_json) } : fire));
}

/** The job this schedule started last that is still running, if any: the next occurrence waits for it. */
export function runningJobOf(db: Database, scheduleId: string): string | null {
  const last = db.query("SELECT job_id FROM schedule_fires WHERE schedule_id = ? AND job_id IS NOT NULL ORDER BY seq DESC LIMIT 1").get(scheduleId) as { job_id: string } | null;
  if (!last) return null;
  const job = getJob(db, last.job_id);
  return job && refreshJob(db, job).status === "running" ? job.id : null;
}

/** Are there schedules still to come, or a folder to watch? The computer's timer is needed only then. */
export function anyActive(db: Database): boolean {
  return Boolean(db.query(`SELECT 1 FROM schedules WHERE (enabled = 1 AND next_at IS NOT NULL) OR (${WATCHES}) LIMIT 1`).get());
}
