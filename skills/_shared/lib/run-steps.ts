// run-steps.ts — what each turn of a member changed on disk, measured, not declared.
//
// A worker works as one member at a time (run-seat.ts). Until now the files of a
// member came from what the worker declared at the end (participation.json), and
// a file could be credited to a member who was not the one at work when it was
// written. Here the run folder is listed when a turn starts and again when it
// ends: what is new or different in between is what that turn did.
//
//   _STEP-FILES.json   the listing at the start of the turn: {"<path>":"<size>-<mtime>"}
//   _STEPS.jsonl       one line per finished turn, with every file it changed
//
// Like the events, nothing here ever fails a run.
import * as fs from "node:fs";
import * as path from "node:path";
import { readRunEvents } from "./run-events.ts";
import { isRunPlumbingDir, isRunStateFile } from "./run-plumbing.ts";

export const STEPS_FILE = "_STEPS.jsonl";
export const STEP_FILES_FILE = "_STEP-FILES.json";
/** Past this many files the listing stops and the turn says it is partial. */
export const STEP_WALK_CAP = 20_000;
/** The files one line carries; `total` keeps the real count. */
export const STEP_FILES_CAP = 1_000;

/** Tools that write the file they name, as the hook reports them (audit-emit-from-hook.ts). */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Folders a program fills on its own: their files are nobody's work. */
const NOISE_DIRS = new Set([".venv", "venv", "__pycache__", ".cache", ".next", ".turbo", ".pytest_cache"]);

export interface StepFile {
  /** From the run folder, with "/"; absolute for a file written outside it. */
  path: string;
  size: number;
  change: "new" | "changed";
  /** In the worker's scratch folder (`_work`): made along the way, not delivered. */
  draft?: true;
}

export interface StepRecord {
  seat: string;
  name: string;
  from: string;
  to: string;
  /** What the member did, in the worker's words. */
  did?: string;
  files: StepFile[];
  total: number;
  /** The run folder has more files than a turn lists. */
  partial?: true;
}

type Listing = Record<string, string>;

const isDraft = (rel: string) => rel.split("/").slice(0, -1).includes("_work");

/** Every file of the work under the run folder, and how it stands. */
function listRun(runFolder: string): { files: Listing; partial: boolean } {
  const files: Listing = {};
  let count = 0;
  const walk = (dir: string, rel: string): boolean => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
    for (const entry of entries) {
      const below = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (NOISE_DIRS.has(entry.name) || isRunPlumbingDir(entry.name)) continue;
        if (entry.name !== "_work" && !isDraft(`${below}/x`) && isRunStateFile(`${below}/`)) continue;
        if (!walk(path.join(dir, entry.name), below)) return false;
      } else if (entry.isFile()) {
        if (isDraft(below) ? isRunStateFile(entry.name) : isRunStateFile(below)) continue;
        if (entry.name.endsWith(".tmp") || entry.name === ".DS_Store") continue;
        if (count >= STEP_WALK_CAP) return false;
        try {
          const stat = fs.statSync(path.join(dir, entry.name));
          files[below] = `${stat.size}-${Math.round(stat.mtimeMs)}`;
          count++;
        } catch { /* gone between the two */ }
      }
    }
    return true;
  };
  return { partial: !walk(runFolder, ""), files };
}

/** The listing the next turn is compared with. */
export function markStepStart(runFolder: string, listed: Listing = listRun(runFolder).files): void {
  const file = path.join(runFolder, STEP_FILES_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(listed), "utf8"); fs.renameSync(tmp, file); }
  catch { try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } }
}

/** Files outside the run folder that this member's own write calls named: a worker at home in a project writes there. */
function writtenOutside(runFolder: string, seat: string, from: string): StepFile[] {
  const seen = new Map<string, StepFile>();
  for (const event of readRunEvents(runFolder).events) {
    const data = event.data;
    if (event.type !== "activity" || event.ts < from || data?.seat !== seat) continue;
    if (!WRITE_TOOLS.has(String(data.tool)) || typeof data.detail !== "string" || data.detail.length >= 200) continue;
    const file = path.resolve(runFolder, data.detail);
    const rel = path.relative(runFolder, file);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) continue;
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) seen.set(file, { path: file.split(path.sep).join("/"), size: stat.size, change: stat.birthtimeMs >= Date.parse(from) ? "new" : "changed" });
    } catch { /* written and taken away */ }
  }
  return [...seen.values()];
}

/** The turn that ends now: its line is written, and the listing becomes the start of the next. */
export function finishStep(runFolder: string, member: { id: string; name: string; since: string }, did: string | undefined, now: Date = new Date()): StepRecord {
  let before: Listing | null = null;
  try { before = JSON.parse(fs.readFileSync(path.join(runFolder, STEP_FILES_FILE), "utf8")); } catch { /* no listing: the turn's files are not known */ }
  const { files: after, partial } = listRun(runFolder);
  const changed: StepFile[] = before === null ? [] : Object.entries(after)
    .filter(([file, mark]) => before![file] !== mark)
    .map(([file, mark]) => ({ path: file, size: Number(mark.split("-")[0]), change: before![file] === undefined ? "new" as const : "changed" as const, ...(isDraft(file) ? { draft: true as const } : {}) }));
  if (member.since) changed.push(...writtenOutside(runFolder, member.id, member.since));
  // What is delivered before what was made along the way.
  changed.sort((a, b) => Number(a.draft ?? false) - Number(b.draft ?? false) || a.path.localeCompare(b.path));
  const record: StepRecord = {
    seat: member.id, name: member.name, from: member.since || now.toISOString(), to: now.toISOString(),
    ...(did ? { did } : {}), files: changed.slice(0, STEP_FILES_CAP), total: changed.length, ...(partial ? { partial: true as const } : {}),
  };
  try { fs.appendFileSync(path.join(runFolder, STEPS_FILE), `${JSON.stringify(record)}\n`, "utf8"); } catch { /* the events still say who worked */ }
  markStepStart(runFolder, after);
  return record;
}

/** The finished turns of a run, in order; [] when it has none (or was made by an older engine). */
export function readSteps(runFolder: string): StepRecord[] {
  try {
    return fs.readFileSync(path.join(runFolder, STEPS_FILE), "utf8").split("\n").flatMap((line) => {
      try { const step = JSON.parse(line); return typeof step?.seat === "string" && Array.isArray(step.files) ? [step as StepRecord] : []; } catch { return []; }
    });
  } catch { return []; }
}
