// runtime-calls.ts — a business, or a squad dispatched on its own, asks another
// runtime for a piece of its work, within a quota.
//
// A business on Claude Code that was asked for images Codex makes could not
// reach Codex: every call to another runtime was refused as if it opened a
// team. A call and a team are not the same thing. What multiplies agents is a
// called agent that calls too: five calls by one worker are five agents, five
// calls at each of three levels are a hundred and fifty-five. So the worker may
// call, what it calls opens nothing (the `exec` role, dispatch-depth.ts), and
// the number of calls is a quota of the whole work.
//
//   the work     one dispatched brief, known by its run folder. Its corrections
//                and revisions run in that same folder, so they use the same
//                balance: a quota per correction would multiply the limit.
//   the terms    written when the engine starts the worker (openWork): the
//                brief's `Runtime calls` line, else the default of the settings.
//                They stay as they were opened; a setting changed while the work
//                runs changes nothing for it. A later request that declares more
//                raises the total and forgives nothing already used.
//   the count    taken BEFORE an agent opens (reserveCall), in one immediate
//                transaction, so two requests with one call left open one agent.
//
// The store is one SQLite file under ~/.nirvana/state, outside every run
// folder. It keeps no request, only its size and its sha256.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { nirvanaHome } from "../../_shared/lib/deps-home.ts";
import { canonical } from "../../_shared/lib/project-root.js";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { runtimeAvailable, type Runtime } from "../../_shared/lib/host-agent-driver.ts";
import { getJob, openJobStore } from "../../_shared/lib/job-store.ts";
import { endJob } from "./job-launch.ts";
import { killProcessTree, pidAlive } from "./run-ledger.ts";
import { canonicalRuntimeName, runtimesNamedIn } from "./runtime-rules.ts";
import { parseWorkBrief } from "./work-brief.ts";

/**
 * The runtimes a worker may call. Only those whose own subagents the engine
 * can switch off (host-agent-driver.ts), so a call stays one agent. Antigravity
 * takes no such switch and Muse Code has none: each enters after a real run
 * shows what it opens while it makes a piece.
 */
export const CALLABLE_RUNTIMES: readonly Runtime[] = ["codex", "claude-code"];

/** Requests for one piece, at most: the first and two more tries. */
export const MAX_ATTEMPTS_PER_PIECE = 3;

/** Set by the driver on the worker it starts: which worker a call belongs to,
 *  so the calls still running when that worker ends are ended with it. */
export const WORKER_ENV = "NIRVANA_WORKER_ID";

/** The run folder whose quota a worker uses, set as the engine opens it. It is
 *  not always the folder the worker runs in: one that continues an earlier
 *  project's session works in that project's folder, for a brief of its own. */
export const WORK_ENV = "NIRVANA_WORK_FOLDER";

/** The call a detached `nrv exec` was started for: its parent took it from the
 *  quota before the job existed. */
export const CALL_ENV = "NIRVANA_RUNTIME_CALL";

/** Exit codes of a call from inside a work, the ones `nrv service` uses. */
export const CALL_REFUSED_EXIT = 3;
export const CALL_BUSY_EXIT = 75;

// ── the terms ───────────────────────────────────────────────────────────────

export interface CallTerms {
  /** Calls the whole work may make; 0 = none. */
  calls: number;
  /** The runtimes it may call, of CALLABLE_RUNTIMES. */
  runtimes: Runtime[];
  parallel: number;
  minutes: number;
  /** The brief has a `Runtime calls` line. */
  declared: boolean;
}

export interface CallDeclaration {
  /** `Runtime calls: none`. */
  none: boolean;
  runtimes: Runtime[];
  /** The number the line states (the sum, with several lines); null when it states none. */
  calls: number | null;
}

const setting = (key: "execution.runtime_calls" | "execution.runtime_calls_max" | "execution.runtime_calls_parallel" | "execution.runtime_call_timeout_min", fallback: number): number => {
  try { const v = Number(resolveSetting(key).value); return Number.isFinite(v) && v >= 0 ? v : fallback; } catch { return fallback; }
};

// i18n-user-facing: how many calls the brief asks for, in the languages briefs are written in
const UP_TO = /(?:up to|at most|max(?:imum)?|até|ate|no máximo|hasta|como máximo)\s*:?\s*(\d{1,4})/i;
// i18n-user-facing: a brief that says it needs none
const NONE = /^\s*-?\s*(?:none|nenhuma?|ninguna?)\.?\s*$/i;

/** The brief's `Runtime calls`: `codex, images, up to 25`, or one bullet per runtime. Null when it has none. */
export function declaredCalls(brief: string): CallDeclaration | null {
  const body = parseWorkBrief(brief).sections["Runtime calls"];
  if (body === undefined || !body.trim()) return null;
  if (NONE.test(body)) return { none: true, runtimes: [], calls: 0 };
  let calls: number | null = null;
  for (const line of body.split("\n")) {
    const n = UP_TO.exec(line)?.[1] ?? /(?:^|[^\w.-])(\d{1,4})(?![\w.-])/.exec(line)?.[1];
    if (n !== undefined) calls = (calls ?? 0) + Number(n);
  }
  return { none: false, runtimes: runtimesNamedIn(body), calls };
}

/**
 * What this brief gives its work: the declared line, else the default. `own` is
 * the runtime the worker runs on: it is called only when the brief names it,
 * since a worker that calls its own runtime is opening a copy of itself.
 */
export function callTerms(brief: string, own: string | null = null, available: (rt: Runtime) => boolean = runtimeAvailable): CallTerms {
  const declared = declaredCalls(brief);
  const max = setting("execution.runtime_calls_max", 40);
  const byDefault = Math.min(setting("execution.runtime_calls", 10), max);
  const reachable = CALLABLE_RUNTIMES.filter((rt) => available(rt));
  const named = declared?.runtimes.length ? reachable.filter((rt) => declared.runtimes.includes(rt)) : reachable.filter((rt) => rt !== own);
  return {
    calls: declared ? (declared.none ? 0 : Math.min(declared.calls ?? byDefault, max)) : byDefault,
    runtimes: named,
    parallel: Math.max(1, setting("execution.runtime_calls_parallel", 3)),
    minutes: setting("execution.runtime_call_timeout_min", 10) || 10,
    declared: !!declared,
  };
}

/** The sections where a brief tells its worker what to do. What the person said
 *  (Request) and what the work is about are not orders to call anything. */
const ORDERS = ["Goal", "Decisions", "Method", "Deliver", "Done when"] as const;

/** `nrv exec --runtime=<name>` written as an order in a brief: the runtimes it tells the worker to call. */
function commandsIn(brief: string): Runtime[] {
  const { sections } = parseWorkBrief(brief);
  const text = ORDERS.map((label) => sections[label] ?? "").join("\n");
  return [...text.matchAll(/nrv\s+exec\b[^\n`]*?--runtime[=\s]+["']?([A-Za-z0-9_-]+)/g)].map((m) => canonicalRuntimeName(m[1]));
}

/**
 * What the brief demands that its worker cannot do: a call to a runtime it may
 * not call or that this machine does not have, or more calls than a work may
 * make. A dispatch stops on these before anything starts.
 */
export function callProblems(brief: string, available: (rt: Runtime) => boolean = runtimeAvailable): string[] {
  const declared = declaredCalls(brief);
  // `Runtime calls: none` settles it: a brief about that command is not a call.
  if (declared?.none) return [];
  const out: string[] = [];
  const asked = [...new Set([...(declared?.runtimes ?? []), ...commandsIn(brief)])];
  for (const rt of asked) {
    if (!CALLABLE_RUNTIMES.includes(rt)) {
      out.push(`the brief asks its worker to call ${rt}, which a running work may not call: only ${CALLABLE_RUNTIMES.join(" and ")}. Make that part outside first (nrv exec --runtime=${rt} --work "<the part>") and pass its files under Inputs, or run the whole part there with --runtime=${rt}. A brief that only speaks of that command says \`Runtime calls: none\``);
    } else if (!available(rt)) {
      out.push(`the brief asks its worker to call ${rt}, which is not installed on this machine`);
    }
  }
  if (declared && !declared.runtimes.length) {
    out.push(`"Runtime calls" names no runtime: write it as \`Runtime calls: codex, images, up to 25\` (${CALLABLE_RUNTIMES.join(" or ")})`);
  }
  const max = setting("execution.runtime_calls_max", 40);
  if (declared?.calls != null && declared.calls > max) {
    out.push(`"Runtime calls" asks for ${declared.calls} calls and a work may make ${max} at most (execution.runtime_calls_max). Split the work, or make part of the pieces outside and pass their files under Inputs`);
  }
  if (asked.length && !declared && callTerms(brief, null, available).calls === 0) {
    out.push("the brief tells its worker to call another runtime and gives it no calls: add a `Runtime calls` line with the runtime and how many");
  }
  return out;
}

/** What the orchestrator should settle before the dispatch, and the dispatch does not stop for. */
export function callAdvice(brief: string): string[] {
  if (declaredCalls(brief)) return [];
  const asked = [...new Set(commandsIn(brief))].filter((rt) => CALLABLE_RUNTIMES.includes(rt));
  if (!asked.length) return [];
  return [`the brief tells its worker to call ${asked.join(" and ")} and does not say how many times: the work gets ${callTerms(brief).calls}, corrections included. Count the pieces, leave room for second tries, and add a line such as \`Runtime calls: ${asked[0]}, images, up to 25\` (${setting("execution.runtime_calls_max", 40)} at most)`];
}

// ── the store ───────────────────────────────────────────────────────────────

/** running: the agent is at work. answered: it came back. failed, timeout: it
 *  came back with an error, or not in time. out_of_usage: the runtime has no
 *  usage left, or is signed out. ended: the work ended first. lost: its process
 *  is gone and recorded no end. */
export type CallState = "running" | "answered" | "failed" | "timeout" | "out_of_usage" | "ended" | "lost";

export interface CallFile { path: string; bytes: number; sha256: string }

export interface RuntimeCall {
  id: string;
  folder: string;
  runtime: Runtime;
  piece: string;
  /** Where the called runtime works and leaves its files. */
  dir: string;
  state: CallState;
  session_id: string | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  files: CallFile[];
  error: string | null;
  request_chars: number;
  request_sha256: string;
  worker: string | null;
  pid: number | null;
  job: string | null;
}

export interface Work {
  folder: string;
  project: string | null;
  role: string;
  target: string;
  runtime: string;
  terms: CallTerms;
  /** Runtimes this work stopped calling, and why: out of usage, signed out. */
  closed: Partial<Record<Runtime, string>>;
  opened_at: string;
}

export function runtimeCallsFile(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NIRVANA_RUNTIME_CALLS_DB) return env.NIRVANA_RUNTIME_CALLS_DB;
  // As job-store.ts: a test never writes the owner's store.
  if (env.NODE_ENV === "test") return path.join(os.tmpdir(), "nrv-test-runtime-calls.sqlite");
  return path.join(nirvanaHome(), "state", "runtime-calls.sqlite");
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS works (
  folder TEXT PRIMARY KEY,
  project TEXT,
  role TEXT NOT NULL,
  target TEXT NOT NULL,
  runtime TEXT NOT NULL,
  terms TEXT NOT NULL,
  closed TEXT NOT NULL DEFAULT '{}',
  opened_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS works_project ON works (project);
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  folder TEXT NOT NULL,
  runtime TEXT NOT NULL,
  piece TEXT NOT NULL,
  dir TEXT NOT NULL,
  state TEXT NOT NULL,
  session_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  files TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  request_chars INTEGER NOT NULL,
  request_sha256 TEXT NOT NULL,
  worker TEXT,
  pid INTEGER,
  job TEXT
);
CREATE INDEX IF NOT EXISTS calls_folder ON calls (folder);`;

export function openRuntimeCalls(file: string = runtimeCallsFile()): Database {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.exec("PRAGMA busy_timeout = 5000");
  try { db.exec("PRAGMA journal_mode = WAL"); } catch { /* a filesystem without WAL keeps the default */ }
  db.exec(SCHEMA);
  return db;
}

const parse = <T>(text: unknown, fallback: T): T => { try { return JSON.parse(String(text)) as T; } catch { return fallback; } };

const toWork = (r: any): Work => ({
  folder: r.folder, project: r.project ?? null, role: r.role, target: r.target, runtime: r.runtime,
  terms: parse<CallTerms>(r.terms, { calls: 0, runtimes: [], parallel: 1, minutes: 1, declared: false }),
  closed: parse(r.closed, {}), opened_at: r.opened_at,
});

const toCall = (r: any): RuntimeCall => ({
  id: r.id, folder: r.folder, runtime: r.runtime, piece: r.piece, dir: r.dir, state: r.state, session_id: r.session_id ?? null,
  started_at: r.started_at, ended_at: r.ended_at ?? null, duration_ms: r.duration_ms ?? null, files: parse<CallFile[]>(r.files, []),
  error: r.error ?? null, request_chars: r.request_chars, request_sha256: r.request_sha256, worker: r.worker ?? null, pid: r.pid ?? null, job: r.job ?? null,
});

export function workOf(db: Database, folder: string): Work | null {
  const r = db.query("SELECT * FROM works WHERE folder = ?").get(canonical(folder));
  return r ? toWork(r) : null;
}

/** The work a person names: its run folder, or its project id (the newest with it). */
export function findWork(db: Database, named: string): Work | null {
  const byFolder = workOf(db, named);
  if (byFolder) return byFolder;
  const r = db.query("SELECT * FROM works WHERE project = ? ORDER BY opened_at DESC LIMIT 1").get(named);
  return r ? toWork(r) : null;
}

export function callsOf(db: Database, folder: string): RuntimeCall[] {
  return (db.query("SELECT * FROM calls WHERE folder = ? ORDER BY started_at, rowid").all(canonical(folder)) as any[]).map(toCall);
}

export function callsLeft(db: Database, work: Work): number {
  const { n } = db.query("SELECT COUNT(*) AS n FROM calls WHERE folder = ?").get(work.folder) as { n: number };
  return Math.max(0, work.terms.calls - n);
}

/**
 * The work's quota, opened by the engine as it starts the worker. A work that
 * is already open keeps its balance: a second worker of it, a correction or a
 * revision goes on with what is left. One that now declares more calls raises
 * the total, and may add a runtime; nothing lowers it and nothing used comes back.
 */
export function openWork(db: Database, w: { folder: string; project: string | null; role: string; target: string; runtime: string; terms: CallTerms; now?: Date }): Work {
  const folder = canonical(w.folder);
  db.transaction(() => {
    const open = workOf(db, folder);
    if (!open) {
      db.query("INSERT INTO works (folder, project, role, target, runtime, terms, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(folder, w.project, w.role, w.target, w.runtime, JSON.stringify(w.terms), (w.now ?? new Date()).toISOString());
    } else if (w.terms.declared && (w.terms.calls > open.terms.calls || w.terms.runtimes.some((rt) => !open.terms.runtimes.includes(rt)))) {
      const terms: CallTerms = { ...open.terms, declared: true, calls: Math.max(open.terms.calls, w.terms.calls), runtimes: [...new Set([...open.terms.runtimes, ...w.terms.runtimes])] };
      db.query("UPDATE works SET terms = ? WHERE folder = ?").run(JSON.stringify(terms), folder);
    }
  }).immediate();
  return workOf(db, folder)!;
}

/** Stop calling a runtime for the rest of this work. */
export function closeRuntime(db: Database, folder: string, runtime: Runtime, why: string): void {
  db.transaction(() => {
    const work = workOf(db, folder);
    if (work && !work.closed[runtime]) db.query("UPDATE works SET closed = ? WHERE folder = ?").run(JSON.stringify({ ...work.closed, [runtime]: why }), work.folder);
  }).immediate();
}

// ── one call ────────────────────────────────────────────────────────────────

export const requestSha = (runtime: string, session: string | null, request: string): string =>
  createHash("sha256").update(`${runtime}\n${session ?? ""}\n${request.replace(/\s+/g, " ").trim()}`).digest("hex");

/** A piece as a folder name; two spellings of one piece are one piece. */
export const pieceSlug = (piece: string): string =>
  piece.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "piece";

export interface CallAsk {
  folder: string;
  runtime: Runtime;
  piece: string;
  request: string;
  session: string | null;
  worker: string | null;
  pid: number;
  now?: Date;
}

export type Reservation =
  | { ok: true; call: RuntimeCall; left: number; minutes: number }
  /** `busy`: try again when one ends. `no`: do not insist. `args`: the command is wrong. */
  | { ok: false; kind: "no" | "busy" | "args"; message: string; left: number | null };

const DELIVER_THE_REST = "Deliver the rest and list in your account of the work which pieces are missing and why.";

/** Rows that still say `running` with nobody behind them: the process died, or is long past its time. */
function refresh(db: Database, work: Work, now: Date): void {
  for (const call of callsOf(db, work.folder)) {
    if (call.state !== "running") continue;
    const late = now.getTime() - Date.parse(call.started_at) > (work.terms.minutes + 5) * 60_000;
    if (late || !call.pid || !pidAlive(call.pid)) {
      db.query("UPDATE calls SET state = 'lost', ended_at = ?, error = ? WHERE id = ? AND state = 'running'")
        .run(now.toISOString(), "its process ended without an answer", call.id);
    }
  }
}

/**
 * Take one call from the work's quota, before anything opens. Everything is
 * read and written in one immediate transaction: of two requests that arrive
 * together with one call left, the second finds none.
 */
export function reserveCall(db: Database, ask: CallAsk): Reservation {
  const now = ask.now ?? new Date();
  return db.transaction((): Reservation => {
    const work = workOf(db, ask.folder);
    if (!work) return { ok: false, kind: "no", left: null, message: "this run has no quota of calls to other runtimes: only a business or a squad the engine started has one. Make the piece with the tools you have." };
    refresh(db, work, now);
    const calls = callsOf(db, work.folder);
    const left = Math.max(0, work.terms.calls - calls.length);
    const no = (message: string, kind: "no" | "busy" | "args" = "no"): Reservation => ({ ok: false, kind, message, left });
    if (!work.terms.runtimes.includes(ask.runtime)) {
      const may = work.terms.runtimes;
      return no(!CALLABLE_RUNTIMES.includes(ask.runtime)
        ? `a running work may not call ${ask.runtime}: only ${CALLABLE_RUNTIMES.join(" and ")}. ${DELIVER_THE_REST}`
        : `this work may call ${may.length ? may.join(" and ") : "no runtime"}, not ${ask.runtime}${work.terms.declared ? ": it is what its brief declares" : ""}. ${DELIVER_THE_REST}`);
    }
    const closed = work.closed[ask.runtime];
    if (closed) return no(`${ask.runtime} is not answering this work any more (${closed}). Do not call it again. ${DELIVER_THE_REST}`);
    if (!left) return no(`the ${work.terms.calls} calls of this work are used, corrections included. ${DELIVER_THE_REST}`);
    const same = calls.filter((c) => pieceSlug(c.piece) === pieceSlug(ask.piece));
    if (same.length >= MAX_ATTEMPTS_PER_PIECE) return no(`"${ask.piece}" was already asked ${same.length} times, the most for one piece. Use the best of what came back, or list it as missing in your account of the work. A new name for the same piece is the same piece.`);
    let dir = "";
    if (ask.session) {
      // Only a conversation this work opened: any other is the person's own.
      const opened = calls.find((c) => c.session_id === ask.session && c.runtime === ask.runtime);
      if (!opened) return no(`--session=${ask.session} is not a session this work opened with ${ask.runtime}`, "args");
      dir = opened.dir;
    }
    const sha = requestSha(ask.runtime, ask.session, ask.request);
    // One that was cut short gave no answer, so asking it again is not insisting.
    const before = calls.find((c) => c.request_sha256 === sha && c.state !== "lost" && c.state !== "ended");
    if (before) return no(`this exact request was already made (${before.piece}: ${before.state}${before.files.length ? `, its files are in ${before.dir}` : ""}). Say what has to change, or continue its session.`);
    const running = calls.filter((c) => c.state === "running").length;
    if (running >= work.terms.parallel) return no(`${running} calls of this work are running, the most at the same time. Wait for one (nrv job wait <id>) and ask again; this one was not counted.`, "busy");
    const id = `call-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-")}-${randomBytes(3).toString("hex")}`;
    dir ||= path.join(work.folder, "calls", `${String(calls.length + 1).padStart(2, "0")}-${pieceSlug(ask.piece)}`);
    db.query(`INSERT INTO calls (id, folder, runtime, piece, dir, state, session_id, started_at, request_chars, request_sha256, worker, pid)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)`)
      .run(id, work.folder, ask.runtime, ask.piece.trim().slice(0, 120), dir, ask.session, now.toISOString(), ask.request.length, sha, ask.worker, ask.pid);
    return { ok: true, call: getCall(db, id)!, left: left - 1, minutes: work.terms.minutes };
  }).immediate();
}

export function getCall(db: Database, id: string): RuntimeCall | null {
  const r = db.query("SELECT * FROM calls WHERE id = ?").get(id);
  return r ? toCall(r) : null;
}

/** The process that runs the call now, and the job it is, when it is one. */
export function noteCall(db: Database, id: string, note: { pid: number; job?: string | null }): void {
  db.query("UPDATE calls SET pid = ?, job = COALESCE(?, job) WHERE id = ? AND state = 'running'").run(note.pid, note.job ?? null, id);
}

/** How the call ended. A call the work ended first keeps that state. */
export function finishCall(db: Database, id: string, end: { state: Exclude<CallState, "running">; session_id?: string | null; duration_ms?: number | null; files?: CallFile[]; error?: string | null; now?: Date }): RuntimeCall | null {
  db.query(`UPDATE calls SET state = ?, session_id = COALESCE(?, session_id), ended_at = ?, duration_ms = ?, files = ?, error = ? WHERE id = ? AND state = 'running'`)
    .run(end.state, end.session_id ?? null, (end.now ?? new Date()).toISOString(), end.duration_ms ?? null, JSON.stringify(end.files ?? []), end.error ?? null, id);
  return getCall(db, id);
}

/** The files of a call as the record keeps them, so a program can tell which file of a delivery came from which runtime. */
export function recordedFiles(files: readonly string[], max = 200): CallFile[] {
  const out: CallFile[] = [];
  for (const file of files.slice(0, max)) {
    try {
      const data = fs.readFileSync(file);
      out.push({ path: file, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
    } catch { /* gone since it was listed */ }
  }
  return out;
}

/**
 * End the calls still running for a worker that ended, or for every worker of a
 * run that was stopped: nobody is left to take what they would bring, and an
 * agent must not write beside a delivery that is being judged.
 */
export function endRunningCalls(which: { worker: string } | { project: string } | { folder: string }, why: string, file: string = runtimeCallsFile()): number {
  if (!fs.existsSync(file)) return 0;
  const db = openRuntimeCalls(file);
  try {
    const rows = ("worker" in which ? db.query("SELECT * FROM calls WHERE state = 'running' AND worker = ?").all(which.worker)
      : "folder" in which ? db.query("SELECT * FROM calls WHERE state = 'running' AND folder = ?").all(canonical(which.folder))
      : db.query("SELECT calls.* FROM calls JOIN works USING (folder) WHERE calls.state = 'running' AND works.project = ?").all(which.project)) as any[];
    for (const call of rows.map(toCall)) {
      finishCall(db, call.id, { state: "ended", error: why });
      try {
        const jobs = call.job ? openJobStore() : null;
        const job = jobs ? getJob(jobs, call.job!) : null;
        if (job) endJob(jobs!, job);
        else if (call.pid && pidAlive(call.pid)) killProcessTree(call.pid);
      } catch { if (call.pid && pidAlive(call.pid)) killProcessTree(call.pid); }
    }
    return rows.length;
  } finally { db.close(); }
}

// ── what the worker is told ─────────────────────────────────────────────────

const calls = (n: number) => `${n} call${n === 1 ? "" : "s"}`;

/**
 * Open the work's quota and tell its worker about it. "" when the work may call
 * nothing, so a worker with no calls is not told of a door that is shut.
 * A store that cannot be opened is the same: no quota, no calls.
 */
export function runtimeCallsDirective(w: { folder: string | null | undefined; project: string | null; role: "solo" | "squad"; target: string; runtime: string; terms: CallTerms }): string {
  if (!w.folder) return "";
  let left: number;
  let work: Work;
  try {
    const db = openRuntimeCalls();
    try {
      work = openWork(db, { folder: w.folder, project: w.project, role: w.role, target: w.target, runtime: w.runtime, terms: w.terms });
      left = callsLeft(db, work);
      process.env[WORK_ENV] = work.folder;
    } finally { db.close(); }
  } catch (e) {
    console.error(`[runtime-calls] ${(e as Error)?.message ?? e}; this work calls no other runtime`);
    return "";
  }
  const open = work.terms.runtimes.filter((rt) => !work.closed[rt]);
  if (!work.terms.calls || !work.terms.runtimes.length) return "";
  if (!left || !open.length) {
    return `\n\nCALLING ANOTHER RUNTIME: ${!left ? `the ${calls(work.terms.calls)} of this work are used` : Object.entries(work.closed).map(([rt, why]) => `${rt} is closed for this work (${why})`).join("; ")}. Work with what came back (nrv exec --calls lists it) and the tools you have.`;
  }
  return [
    "",
    "",
    "CALLING ANOTHER RUNTIME (this run only)",
    `- ${open.join(" and ")} can make a piece of this work as itself: an image its own tools make, a text, a review. The whole work has ${calls(work.terms.calls)}, corrections included${left < work.terms.calls ? `; ${left} left` : ""}. The engine counts each one before it starts.`,
    "- Call when the brief asks for it, or for a piece you cannot make with your own tools. Everything else is yours.",
    `- Start one: nrv exec --runtime=${open[0]} --work --piece "<name of the piece>" --detach "<the request>". The called agent knows nothing of this work: say what to make, size, style, file name and format, and give the paths it must look at. It prints a job id; nrv job wait <id> gives the answer (exit 124: still running, run it again). ${work.terms.parallel} at the same time at most, ${work.terms.minutes} minutes each.`,
    "- Each call works in a folder of its own, and the answer lists its files. Open each one, check it, and copy what you use into your deliverables.",
    `- ${MAX_ATTEMPTS_PER_PIECE} tries per piece at most, and the same request is not made twice: say what was wrong, with --session=<id> to go on from what it made.`,
    "- Exit 3 is a refusal: read why, and do not insist or look for a way around it. When a runtime has no usage left, stop calling it, deliver the rest and list in your account of the work each missing piece and why. Never present a stand-in as the real thing.",
    "- nrv exec --calls lists every call of this work: who made it, how it ended, its files and how many are left.",
    "- What you call opens nothing: no other runtime, squad, business or schedule. Never start a runtime's own program (codex, claude) from the shell: only a call through nrv is counted and recorded.",
  ].join("\n");
}

/** What the called runtime is told, beside the request. */
export function calledRuntimeDirective(dir: string, work: boolean): string {
  return [
    work ? `Write every file you make in ${dir}, and nowhere else. Read any file the request names.` : "Answer in text. Write no file.",
    "Do this one piece yourself, now, with your own tools. Open no other agent: no subagent, no other runtime, no nrv dispatch, nrv exec or nrv schedule. The engine refuses them.",
    "Nobody can answer a question: decide what is open, and say at the end what you made, file by file, and what you could not do.",
  ].join("\n");
}
