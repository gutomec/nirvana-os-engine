// work-record.ts — a larger work done in several dispatches, and its parts.
//
// A request often takes more than one worker: a company draws the identity of a
// brand, another builds its page. Each is a dispatch with `--part-of <work>`,
// and none of them is judged alone: what the person asked for exists only when
// every part is ready. `nrv work judge <work>` then judges the whole once and
// sends each problem to the session that made it (work-judge.ts).
//
// Kept beside the runs, in `<outputs>/<work>/judgment/`:
//   parts/<id>.json          one file per part, so parts that run at the same
//                            time never write over each other
//   parts/<id>/<n>.session.json  the session of each worker of the part. A copy:
//                            several parts of one plan share a run folder, and
//                            with it the session.json the last one wrote
//   parts/<id>/brief.md      what that part was asked
//   work.json                what was judged already, and what is still open
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as runLedger from "./run-ledger.ts";
import { outputsBaseDir } from "../../_shared/lib/project-root.js";
import type { RunSessionKind } from "./run-session.ts";

export const WORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export interface PartWorker {
  kind: RunSessionKind;
  slug: string;
  /** The folder this worker writes in: how a file finds who made it. */
  dir: string;
  /** Its session, once it ran (`sessionCopy`). */
  session_file: string | null;
}

export interface WorkPart {
  id: string;
  /** Who does it, as a person reads it: "business acme", "agent-x". */
  label: string;
  project: string;
  run_id: string | null;
  /** The dispatch that does it: alive, the part is being worked on. */
  pid: number;
  outputs_root: string;
  project_root: string;
  brief_file: string;
  workers: PartWorker[];
  opened_at: string;
  /** Left out of the work (`nrv work judge --drop <part>`). */
  dropped?: boolean;
}

const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "part";

export const workFolder = (work: string, projectRoot: string | null): string => path.join(outputsBaseDir(projectRoot), work, "judgment");
const partsDir = (folder: string) => path.join(folder, "parts");
const partFile = (folder: string, id: string) => path.join(partsDir(folder), `${id}.json`);

/** The folder of a work, looked for where runs live: this project's outputs, then the store. */
export function findWork(work: string, projectRoot: string | null, home: string = os.homedir()): string | null {
  const bases = [...(projectRoot ? [outputsBaseDir(projectRoot), path.join(projectRoot, ".nirvana", "outputs")] : []), outputsBaseDir(null), path.join(home, ".nirvana", "outputs")];
  return bases.map((base) => path.join(base, work, "judgment")).find((folder) => fs.existsSync(partsDir(folder))) ?? null;
}

export function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Whole or not at all: another process may be reading it.
  const draft = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(draft, file);
}

/** Records that a part is being worked on. A part dispatched again under the
 *  same project and worker takes its earlier place. */
export function openPart(folder: string, part: Omit<WorkPart, "id" | "label" | "brief_file" | "opened_at" | "pid"> & { brief: string; node?: string | null }): WorkPart {
  const { brief, node, ...rest } = part;
  const who = part.workers.map((w) => (w.kind === "agent-x" ? "agent-x" : w.slug)).join("+");
  const id = safe([part.project, who, node].filter(Boolean).join("--"));
  const record: WorkPart = {
    id,
    label: [part.workers.map((w) => (w.kind === "agent-x" ? "agent-x" : `${w.kind} ${w.slug}`)).join(" + "), node].filter(Boolean).join(" · "),
    ...rest,
    pid: process.pid,
    brief_file: path.join(partsDir(folder), id, "brief.md"),
    opened_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(record.brief_file), { recursive: true });
  fs.writeFileSync(record.brief_file, brief, "utf8");
  writeJson(partFile(folder, id), record);
  return record;
}

export function readPart(folder: string, id: string): WorkPart | null {
  try { return JSON.parse(fs.readFileSync(partFile(folder, id), "utf8")) as WorkPart; } catch { return null; }
}

/** The parts of a work, in the order they were dispatched. */
export function readParts(folder: string): WorkPart[] {
  let names: string[];
  try { names = fs.readdirSync(partsDir(folder)).filter((n) => n.endsWith(".json")); } catch { return []; }
  return names.flatMap((n) => readPart(folder, n.slice(0, -5)) ?? []).sort((a, b) => a.opened_at.localeCompare(b.opened_at) || a.id.localeCompare(b.id));
}

/** Whether the work was judged after its last part was dispatched. */
export function judgedSince(folder: string): boolean {
  const parts = readParts(folder).filter((p) => !p.dropped);
  let at = "";
  try { at = JSON.parse(fs.readFileSync(path.join(folder, "work.json"), "utf8")).last?.at ?? ""; } catch { /* never judged */ }
  return parts.every((p) => p.opened_at <= at);
}

export function patchPart(folder: string, id: string, patch: Partial<WorkPart>): void {
  const part = readPart(folder, id);
  if (part) writeJson(partFile(folder, id), { ...part, ...patch });
}

// ── the sessions of a part ──────────────────────────────────────────────────

/** What a session file says of the work its run is a part of. */
export interface SessionPart {
  work: string;
  /** The work's folder. */
  folder: string;
  id: string;
  worker: number;
  run_id: string | null;
  brief_file: string;
  /** Every file that holds this session: the run's own and the part's copy. */
  files: string[];
}

/** Notes the session of one worker of a part: its run's file then says which
 *  part it is, and the part keeps a copy of its own. */
export function recordPartSession(work: string, folder: string, id: string, worker: number, session: { file: string; data: Record<string, unknown> }): void {
  const part = readPart(folder, id);
  if (!part?.workers[worker]) return;
  const copy = path.join(partsDir(folder), id, `${worker + 1}.session.json`);
  session.data.part = { work, folder, id, worker, run_id: part.run_id, brief_file: part.brief_file, files: [session.file, copy] } satisfies SessionPart;
  part.workers[worker].session_file = copy;
  writeJson(partFile(folder, id), part);
  saveSession(session.file, session.data);
}

/** Writes a session wherever it is kept. The run's own file is left alone once
 *  it holds another part's session (parts of one plan share it). */
export function saveSession(file: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  const mine = data.part as SessionPart | undefined;
  for (const other of mine?.files ?? []) {
    if (other === file) continue;
    let held: { part?: SessionPart } | null = null;
    try { held = JSON.parse(fs.readFileSync(other, "utf8")); } catch { held = null; }
    if (held?.part && (held.part.id !== mine!.id || held.part.worker !== mine!.worker)) continue;
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, JSON.stringify(data, null, 2));
  }
}

// ── is it ready? ────────────────────────────────────────────────────────────

export type PartReadiness = { state: "ready" } | { state: "running" | "failed"; why: string };

/** Whether a part can be judged. Asked of the ledger first, which knows a run
 *  that is being worked on or ended badly; then of what its delivery wrote. */
export function partReadiness(part: WorkPart, alive: (pid: number) => boolean = runLedger.pidAlive): PartReadiness {
  let row: runLedger.RunRow | null = null;
  try {
    const ledger = runLedger.openLedger();
    try { row = part.run_id ? runLedger.getRun(ledger, part.run_id) : null; } finally { ledger.close(); }
  } catch { /* no ledger: the status file below decides */ }
  if (row && !runLedger.isTerminal(row.state)) {
    if (runLedger.dispatcherAlive(row)) return { state: "running", why: "still being worked on" };
    return { state: "failed", why: `its run stopped halfway (${row.state})` };
  }
  let status: { state?: string; serious?: unknown } | null = null;
  const statusFile = path.join(part.outputs_root, "_STATUS.json");
  try {
    // Without a ledger row, a status from before this attempt says nothing of it.
    if (row || fs.statSync(statusFile).mtimeMs >= Date.parse(part.opened_at) - 2_000) status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
  } catch { status = null; }
  if (!status?.state) return alive(part.pid) ? { state: "running", why: "still being worked on" } : { state: "failed", why: "it ended without delivering" };
  const serious = Array.isArray(status.serious) && status.serious.length ? `: ${status.serious.map(String).join("; ").slice(0, 300)}` : "";
  // `withheld` by the judgment of the whole is what a further judgment is for.
  const judged = (status as { judged_with?: string }).judged_with;
  if (status.state === "withheld" && !judged) return { state: "failed", why: `the automatic checks hold it back${serious}` };
  if (status.state === "failed" || status.state === "quota_wait" || status.state === "stopped") return { state: "failed", why: status.state === "quota_wait" ? "it waits for its runtime's quota" : `it ${status.state === "stopped" ? "was stopped" : "failed"}${serious}` };
  return { state: "ready" };
}
