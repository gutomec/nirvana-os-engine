// revision-files.ts — the files a revision works on, named by path, and what it changed.
//
// A revision takes two things from disk, and both go by path, never by content:
//
//   - A fresh session (one that cannot continue the run's conversation) is told
//     what the work is: the files of the run's deliverables and work folders,
//     each by absolute path with its type and size, and it opens what it needs
//     itself. An image, a video, a PDF or any other file travels in a prompt as
//     a path, never as its bytes or base64. On 2026-12-15 a resumed agy
//     conversation that had read dozens of generated images hit agy's own limit
//     on inline media (`request inline media budget exceeded`), and every resume
//     of it failed the same way.
//   - The revision is held to what it changed. The same folders are read before
//     the worker starts and after it ends; a file added, removed or written
//     since (its size or its modification time differs) is a change. On the
//     same day a resume ended in under a minute without a tool call, the old
//     files were gated and the revision was reported as done.
//
// Run state under the outputs root (the summary, the claims, `_work/`: see
// run-plumbing.ts) is listed for a fresh session, which may need it, but is
// never a changed deliverable.

import * as fs from "node:fs";
import * as path from "node:path";
import { isDependencyDirName } from "../../_shared/lib/deliverable-noise.ts";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { contentTypeOf } from "./serve/artifacts.ts";
import { accountIn, setAccount } from "./worker-account.ts";

export interface FileSnapshot {
  /** Every file read, by absolute path. */
  files: Map<string, { size: number; mtimeMs: number }>;
  /** False when the walk stopped at its cap: a change past it is not seen. */
  complete: boolean;
}

/** Files one snapshot reads at most. A brief's work folder can be a whole project. */
export const SNAPSHOT_MAX_FILES = 20_000;

/** Files a fresh session is told about by name; the rest is counted. */
export const LISTING_MAX_FILES = 200;

/** What the operating system leaves in a folder someone opened. */
const OS_FILES: ReadonlySet<string> = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

/**
 * The files under `roots`, with their size and modification time. Never enters
 * installed dependencies and caches (deliverable-noise.ts), the engine's own
 * `.nirvana/` in a project, or a folder in `skip` (the run's own folder, where
 * the engine records the session and the revisions). A root inside another is
 * read once.
 */
export function snapshotFiles(roots: readonly string[], opts: { skip?: readonly string[]; max?: number } = {}): FileSnapshot {
  const files: FileSnapshot["files"] = new Map();
  const skip = new Set((opts.skip ?? []).map((p) => path.resolve(p)));
  const max = opts.max ?? SNAPSHOT_MAX_FILES;
  let complete = true;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!complete) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!isDependencyDirName(e.name) && e.name !== ".nirvana" && !skip.has(full)) walk(full);
        continue;
      }
      if (!e.isFile() || OS_FILES.has(e.name) || files.has(full)) continue;
      if (files.size >= max) { complete = false; return; }
      try {
        const st = fs.statSync(full);
        files.set(full, { size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* gone between the listing and the stat */ }
    }
  };
  for (const root of roots) if (complete) walk(path.resolve(root));
  return { files, complete };
}

/** The files added, removed or written between two snapshots, by absolute path, sorted. */
export function changedFiles(before: FileSnapshot, after: FileSnapshot): string[] {
  const out: string[] = [];
  for (const [file, now] of after.files) {
    const was = before.files.get(file);
    if (!was || was.size !== now.size || was.mtimeMs !== now.mtimeMs) out.push(file);
  }
  for (const file of before.files.keys()) if (!after.files.has(file)) out.push(file);
  return out.sort();
}

/** True for a path under `root` (the root itself excluded). */
function under(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * The deliverables among `files`, as `_STATUS.json` names them: relative to the
 * outputs root with `/` separators when under it (run state left out), else
 * by absolute path (a file in a work folder the brief names).
 */
export function deliverablePaths(files: readonly string[], outputsRoot: string): string[] {
  const root = path.resolve(outputsRoot);
  return files.flatMap((file) => {
    if (!under(file, root)) return [file];
    const rel = path.relative(root, file).split(path.sep).join("/");
    return isRunStateFile(rel) ? [] : [rel];
  });
}

/**
 * Lines naming the files of a snapshot by absolute path, with type and size:
 * what a fresh session is told the work is. The deliverables come first, then
 * the run state under the outputs root (its scratch work included). At most
 * `max` lines of files; the rest is counted.
 */
export function fileLines(snapshot: FileSnapshot, outputsRoot: string, max = LISTING_MAX_FILES): string[] {
  const root = path.resolve(outputsRoot);
  const all = [...snapshot.files.keys()].sort();
  const runState = new Set(all.filter((f) => under(f, root) && isRunStateFile(path.relative(root, f).split(path.sep).join("/"))));
  const ordered = [...all.filter((f) => !runState.has(f)), ...all.filter((f) => runState.has(f))];
  const lines = ordered.slice(0, max).map((f) => `- ${f} (${contentTypeOf(f)}, ${snapshot.files.get(f)!.size} bytes)`);
  if (ordered.length > max) lines.push(`- and ${ordered.length - max} more file(s) in the same folders, not listed`);
  if (!snapshot.complete) lines.push(`- (the folders hold more than ${SNAPSHOT_MAX_FILES} files; only those were read)`);
  return lines;
}

// ── the note a revision that changed nothing leaves in the account ──────────

const NOTE_OPEN = "<!-- nrv:revision-note -->";
const NOTE_CLOSE = "<!-- /nrv:revision-note -->";
const NOTE_RE = /<!-- nrv:revision-note -->[\s\S]*?<!-- \/nrv:revision-note -->\n*/g;

/** Takes the engine's revision note out of the run's account (`summary` in
 *  `_STATUS.json`): it spoke of the revision before this one. */
export function clearRevisionNote(outputsRoot: string): void {
  const text = accountIn(outputsRoot);
  if (!text) return;
  const cleared = text.replace(NOTE_RE, "");
  if (cleared !== text) setAccount(outputsRoot, cleared.trim());
}

/** The account with `lines` at its top, inside the engine's markers, above what
 *  it already said: for `writeDeliveryStatus`'s `summary`. */
export function accountWithRevisionNote(outputsRoot: string, lines: readonly string[]): string {
  const existing = (accountIn(outputsRoot) ?? "").replace(NOTE_RE, "");
  return [NOTE_OPEN, ...lines, NOTE_CLOSE, "", existing].join("\n").trimEnd();
}

const RESERVATIONS_FILE = "_QA-RESERVATIONS.md";

/** What the checks before this revision left in `_QA-RESERVATIONS.md`; null when nothing. */
export function reservationsNow(outputsRoot: string): string | null {
  try { return fs.readFileSync(path.join(outputsRoot, RESERVATIONS_FILE), "utf8").trim() || null; } catch { return null; }
}

/**
 * The gate looked at the revised delivery and said what it still finds: what it
 * had said of the delivery as it was no longer holds, and leaves the file. A
 * revision nobody judged (the check off, a judge with no verdict, a part that
 * waits for the whole work) keeps it, for nothing says it was put right.
 */
export function dropAnsweredReservations(outputsRoot: string, before: string | null, gate: string): void {
  if (!before || (gate !== "pass" && !gate.startsWith("fail"))) return;
  const file = path.join(outputsRoot, RESERVATIONS_FILE);
  const now = reservationsNow(outputsRoot);
  if (!now?.startsWith(before)) return;
  const left = now.slice(before.length).replace(/^\s*---\s*/, "").trim();
  if (left) fs.writeFileSync(file, `${left}\n`, "utf8");
  else fs.rmSync(file, { force: true });
}
