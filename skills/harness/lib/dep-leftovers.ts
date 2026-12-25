// dep-leftovers.ts — the dependency folders a run made, removed when it ends.
//
// A run that builds a site, a PDF tool or a script installs what it needs
// where it works: `node_modules`, `.venv`, `venv`. Hundreds of megabytes a run,
// left in the person's project long after the delivery was read. So a run looks
// at which such folders its project has when it starts, and when it ends it
// removes the ones it made, and says what it removed and how to get each back.
//
// What it never removes: a folder that was there when the run started; one
// reached through a link (links are never followed, in the look or in the
// removal); anything outside the project, or under the squads' own
// environments (~/.nirvana/envs). Outside the run's own folder it is stricter
// still, since the person and their conversations work in the project too: the
// folder must be born after the run started, in a folder itself born after the
// run started (a project the run made, never the person's own app), with the
// look complete at both ends and no other job of the project at work. `NIRVANA_KEEP_RUN_DEPS=1` keeps everything.
//
// A dispatch is ended by `nrv job cancel` without its own exit, so the look at
// the start is kept in a file beside the job store, for the cancel to finish
// the work (job-launch.ts endJob).
import * as fs from "node:fs";
import * as path from "node:path";
import { jobStoreFile, listJobs, refreshJob } from "../../_shared/lib/job-store.ts";
import type { Database } from "bun:sqlite";
import { envsRoot } from "../../_shared/lib/squad-env.ts";

/** The folders of installed dependencies. */
export const DEP_NAMES: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv"]);
/** Never looked into: a repository's own store and the project's Nirvana folder. */
const SKIPPED: ReadonlySet<string> = new Set([".git", ".hg", ".svn", ".nirvana"]);
const MAX_DEPTH = 8;
const MAX_FOLDERS = 20_000;
/** The size of what is removed is counted up to this many entries; past it the count is a floor. */
const MAX_COUNTED = 200_000;
/** Clocks of file systems and processes disagree a little. */
const SLACK_MS = 2_000;

export interface DepScan {
  root: string;
  /** When the run started, on this computer's clock. */
  at: number;
  /** The dependency folders found, as absolute paths. */
  folders: string[];
  /** False when the look stopped at its limit: then only the run's own folder is cleaned. */
  complete: boolean;
}

export interface RemovedDeps {
  path: string;
  bytes: number;
  /** The command that installs it again, run where it was. */
  restore: string;
}

/** The dependency folders under `root`, without entering them, links or a repository's store. */
export function scanDepFolders(root: string, now: number = Date.now()): DepScan {
  const folders: string[] = [];
  let seen = 0;
  let complete = true;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      // A link reads as a link, not as the folder it points to: never followed.
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (DEP_NAMES.has(entry.name)) { folders.push(full); continue; }
      if (SKIPPED.has(entry.name) || depth + 1 > MAX_DEPTH) continue;
      if (++seen > MAX_FOLDERS) { complete = false; queue.length = 0; break; }
      queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return { root, at: now, folders: folders.sort(), complete };
}

/** When a file system object was made; null where the system does not keep it. */
function bornAt(stat: fs.Stats): number | null {
  return stat.birthtimeMs > 0 ? stat.birthtimeMs : null;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function sizeOf(dir: string): number {
  let bytes = 0;
  let counted = 0;
  const stack = [dir];
  while (stack.length && counted < MAX_COUNTED) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      counted++;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) { try { bytes += fs.lstatSync(full).size; } catch { /* gone */ } }
    }
  }
  return bytes;
}

/** How to install a removed folder again, from what sits beside it. */
export function restoreCommand(folder: string): string {
  const where = path.dirname(folder);
  const has = (name: string) => fs.existsSync(path.join(where, name));
  const name = path.basename(folder);
  if (name === "node_modules") {
    const tool = has("bun.lock") || has("bun.lockb") ? "bun install" : has("pnpm-lock.yaml") ? "pnpm install" : has("yarn.lock") ? "yarn install" : has("package-lock.json") ? "npm ci" : "npm install";
    return `cd ${JSON.stringify(where)} && ${tool}`;
  }
  const pip = process.platform === "win32" ? `${name}\\Scripts\\pip` : `${name}/bin/pip`;
  if (has("uv.lock")) return `cd ${JSON.stringify(where)} && uv sync`;
  if (has("requirements.txt")) return `cd ${JSON.stringify(where)} && python3 -m venv ${name} && ${pip} install -r requirements.txt`;
  if (has("pyproject.toml")) return `cd ${JSON.stringify(where)} && python3 -m venv ${name} && ${pip} install -e .`;
  return `cd ${JSON.stringify(where)} && python3 -m venv ${name}, then install what the run used`;
}

export interface CleanOptions {
  /** The run's own folder: what is new there is the run's. */
  own: string | null;
  /** Another job of the same project is at work: only the run's own folder is cleaned. */
  othersAtWork: boolean;
  /** How far apart clocks may be; tests set 0. */
  slackMs?: number;
}

/** Removes the dependency folders made since `before`, under the rules at the top of this file. */
export function removeNewDepFolders(before: DepScan, opts: CleanOptions): RemovedDeps[] {
  if (process.env.NIRVANA_KEEP_RUN_DEPS === "1") return [];
  const after = scanDepFolders(before.root);
  const known = new Set(before.folders);
  const own = opts.own ? path.resolve(opts.own) : null;
  const protectedRoots = [envsRoot()];
  const wide = before.complete && after.complete && !opts.othersAtWork;
  const slack = opts.slackMs ?? SLACK_MS;
  const removed: RemovedDeps[] = [];
  for (const folder of after.folders) {
    if (known.has(folder)) continue;
    if (!inside(before.root, folder) || protectedRoots.some((root) => folder === root || inside(root, folder))) continue;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(folder); } catch { continue; }
    if (!stat.isDirectory()) continue;
    const born = bornAt(stat);
    // Born before the run started: not the run's, whatever the look at the start missed.
    if (born !== null && born < before.at - slack) continue;
    const mine = own !== null && inside(own, folder);
    if (!mine) {
      if (!wide || born === null) continue;
      let parentBorn: number | null = null;
      try { parentBorn = bornAt(fs.lstatSync(path.dirname(folder))); } catch { continue; }
      // In a folder that was there before the run (the person's own app, say): kept.
      if (parentBorn === null || parentBorn < before.at - slack) continue;
    }
    const bytes = sizeOf(folder);
    const restore = restoreCommand(folder);
    try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { continue; }
    if (!fs.existsSync(folder)) removed.push({ path: folder, bytes, restore });
  }
  return removed;
}

/** Another job at work in the same project (by its id, or by working under the same folder). */
export function othersAtWork(db: Database | null, own: string | null, project: string | null, root: string): boolean {
  if (!db) return true;
  try {
    return listJobs(db, { status: "running", limit: 200 }).map((job) => refreshJob(db, job)).some((job) =>
      job.id !== own && job.status === "running" && ((project !== null && job.project === project) || job.cwd === root || inside(root, job.cwd)));
  } catch { return true; }
}

/** Where a job's look at the start is kept until its run ends. */
export function scanFile(jobId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(jobStoreFile(env)), "dep-scans", `${jobId.replace(/[^\w.-]/g, "_")}.json`);
}

/** A look no run came back for in this long (its process was ended some other way) is removed. */
const SCAN_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

export function keepScan(jobId: string, scan: DepScan): void {
  try {
    const file = scanFile(jobId);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir)) {
      const old = path.join(dir, name);
      try { if (Date.now() - fs.statSync(old).mtimeMs > SCAN_KEPT_MS) fs.rmSync(old, { force: true }); } catch { /* gone */ }
    }
    fs.writeFileSync(file, JSON.stringify(scan), "utf8");
  } catch { /* the run's own exit still cleans */ }
}

/** The look a job kept, removed from its file: a cancel and an exit never both clean. */
export function takeScan(jobId: string): DepScan | null {
  const file = scanFile(jobId);
  try {
    const scan = JSON.parse(fs.readFileSync(file, "utf8")) as DepScan;
    fs.rmSync(file, { force: true });
    return typeof scan?.root === "string" && Array.isArray(scan.folders) && typeof scan.at === "number" ? scan : null;
  } catch { return null; }
}

/** One line for the run's output: what was removed, with its size. */
export function removedLine(removed: RemovedDeps[]): string | null {
  if (!removed.length) return null;
  const mb = removed.reduce((sum, item) => sum + item.bytes, 0) / 1e6;
  return `  removed ${removed.length === 1 ? "the dependency folder" : `${removed.length} dependency folders`} the run installed (${mb.toFixed(1)} MB): ${removed.map((item) => item.path).join(", ")}`;
}

/** The run's account says what was removed and how to get it back: `_STATUS.json` and `_SUMMARY.md`, where they are. */
export function recordRemoved(outputs: string | null, removed: RemovedDeps[]): void {
  if (!outputs || !removed.length) return;
  const status = path.join(outputs, "_STATUS.json");
  try {
    const current = JSON.parse(fs.readFileSync(status, "utf8"));
    if (current && typeof current === "object") {
      fs.writeFileSync(status, JSON.stringify({ ...current, removed_dependency_folders: removed }, null, 2) + "\n", "utf8");
    }
  } catch { /* no account to add to */ }
  const summary = path.join(outputs, "_SUMMARY.md");
  if (fs.existsSync(summary)) {
    try {
      fs.appendFileSync(summary, ["", "## Removed when the run ended", "", "What the run installed to do its work, removed to free the disk. To get it back:", "",
        ...removed.map((item) => `- \`${item.path}\` (${(item.bytes / 1e6).toFixed(1)} MB): \`${item.restore}\``), ""].join("\n"), "utf8");
    } catch { /* the line in the output still says it */ }
  }
}
