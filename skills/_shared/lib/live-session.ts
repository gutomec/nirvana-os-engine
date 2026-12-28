// live-session.ts — who works in a run right now, and in which session of
// which AI program, written as the worker starts and gone once the dispatch
// ends by itself. Left behind, it says the run was stopped midway (`nrv job
// cancel`, a computer that went off): the next dispatch of the same work in
// the same folder continues that worker's own session from where it stopped,
// instead of doing again what was done.
//
// session.json is written when the worker ends, so work stopped before that
// had no session to go back to: a plan stopped at 20 minutes and taken up
// again did those 20 minutes twice.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

/** Hidden, so it never reads as something the run delivered. */
export const LIVE_SESSION_FILE = ".live-session.json";

export interface LiveSession {
  /** The dispatch the worker belongs to, and when that process started: a pid is used again. */
  pid: number;
  pid_started_at: string | null;
  runtime: string;
  /** Null while the AI program names its session only at the end (Codex): it is then found by folder and time. */
  session_id: string | null;
  /** The folder the session was started in. */
  cwd: string;
  /** Which worker of the dispatch it is, the first being 1. */
  worker: number;
  started_at: string;
  /** Who does the work and the brief they had, so another work in the same folder never takes this session. */
  work: string;
}

/** The same target with the same brief is the same work. */
export const workKey = (target: string, brief: string): string => createHash("sha256").update(`${target}\n${brief.trim()}`).digest("hex").slice(0, 24);

const fileOf = (folder: string) => path.join(folder, LIVE_SESSION_FILE);

export function keepLiveSession(folder: string, session: LiveSession): void {
  try {
    const tmp = `${fileOf(folder)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), "utf8");
    fs.renameSync(tmp, fileOf(folder));
  } catch { /* without it, work stopped midway starts its part again */ }
}

export function clearLiveSession(folder: string): void {
  try { fs.rmSync(fileOf(folder), { force: true }); } catch { /* the next run overwrites it */ }
}

/** The session a stopped run of this same work left in its folder, or null when there is none or it still works. */
export function stoppedSession(folder: string, work: string, alive: (pid: number, startedAt: string | null) => boolean): LiveSession | null {
  let found: LiveSession;
  try { found = JSON.parse(fs.readFileSync(fileOf(folder), "utf8")) as LiveSession; } catch { return null; }
  if (typeof found?.runtime !== "string" || typeof found.cwd !== "string" || found.work !== work) return null;
  if (typeof found.pid === "number" && found.pid !== process.pid && alive(found.pid, found.pid_started_at ?? null)) return null;
  return found;
}

/** What the worker reads when it goes on in its own session: the brief and all it did are there already. */
export const GO_ON_PROMPT = [
  "This work was paused while you were in the middle of it, and the person now wants it to go on.",
  "Continue from exactly where you stopped, in this same session: your brief, your plan and everything you did still hold. Look at the files as they are now before you write (a file you were writing may be incomplete, and a command you were running was ended), finish the step you were on, and go on to the end.",
  "Do not start over, and do not do again what is already done. Anything said earlier about stopping or pausing no longer holds.",
  "End your turn as your instructions asked, with your account of the whole work.",
].join("\n\n");

/** What goes before the brief when the session cannot be continued: another AI program, or one that keeps none. */
export const goOnFresh = (folder: string): string => [
  "This work was started before and paused in the middle, and the person now wants it to go on. The session that did it cannot be continued here, so you take it up from its files.",
  `Before anything else, look at what it already wrote, in ${folder} and in the output folder your instructions name. Keep what is good, finish what is incomplete, and do only what is missing. Do not start over.`,
  "Anything said earlier about stopping or pausing no longer holds. The brief follows.",
].join("\n\n");
