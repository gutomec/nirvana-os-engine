// delivery-versions.ts — the delivery as it was before each correction, kept so the person can compare and go back.
//
// A correction writes over the files it changes. Before the worker starts, the
// delivery's files are kept in the run's own folder:
//
//   <run>/<kind>/<slug>/_versions/versions.json     each version: when, before what, and its files
//   <run>/<kind>/<slug>/_versions/files/<hash>.<ext> one copy of each content, whatever version it is in
//
// A content is kept once, so a version costs only what changed since the last
// one; where the disk can clone (APFS, ReFS, Btrfs) it costs nothing until a
// file changes. A kept file has its extension, so anything can open it by path.
//
// Going back first keeps the files there are now, as a version like any other,
// so it can be undone too. Nothing is removed that was not kept first, and
// nothing is written outside the folders the run works in.

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { snapshotFiles, type FileSnapshot } from "./revision-files.ts";

export const VERSIONS_DIR = "_versions";
/** Versions kept per run; the oldest goes first. */
export const MAX_VERSIONS = 30;
/** Free space a copy never eats into, where the disk cannot clone. */
const SPACE_LEFT = 1024 ** 3;
const CHANGE_MAX = 2_000;

/** What came right after the version: the person's change, a correction of the check on the whole work, or going back to another version. */
export type VersionBefore = "revision" | "correction" | "restore";

export interface KeptFile {
  /** Relative to the outputs root with "/", or absolute for a folder the brief names. */
  path: string;
  size: number;
  mtimeMs: number;
  /** The file's name in `_versions/files`. */
  kept: string;
}

export interface DeliveryVersion {
  n: number;
  at: string;
  before: VersionBefore;
  /** The change asked for, in the words it was asked with (cut). */
  change: string;
  outputs_root: string;
  files: KeptFile[];
  /** Files that could not be kept, and why. */
  left_out: Array<{ path: string; size: number; why: string }>;
  /** before "restore": the version the files went back to. */
  restored?: number;
}

export interface VersionChange { path: string; what: "changed" | "added" | "removed" }

interface Index { schema: 1; versions: DeliveryVersion[] }

const indexFile = (runDir: string) => path.join(runDir, VERSIONS_DIR, "versions.json");
const filesDir = (runDir: string) => path.join(runDir, VERSIONS_DIR, "files");
const KEPT_RE = /^[0-9a-f]{32}(?:\.[A-Za-z0-9]{1,12})?$/;

function readIndex(runDir: string): Index {
  try {
    const read = JSON.parse(fs.readFileSync(indexFile(runDir), "utf8")) as Index;
    if (read?.schema === 1 && Array.isArray(read.versions)) return read;
  } catch { /* none kept yet */ }
  return { schema: 1, versions: [] };
}

function writeIndex(runDir: string, index: Index): void {
  const file = indexFile(runDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

/** True for a path strictly under `root`. */
function under(file: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** A file as a version names it. */
const nameOf = (file: string, outputsRoot: string) => (under(file, outputsRoot) ? path.relative(path.resolve(outputsRoot), file).split(path.sep).join("/") : file);

/** Where a named file of a version is, or null when it would be outside the folders the run works in. */
export function placeOf(name: string, outputsRoot: string, workDirs: readonly string[]): string | null {
  if (path.isAbsolute(name)) return workDirs.some((dir) => under(name, dir)) ? path.resolve(name) : null;
  const at = path.resolve(outputsRoot, ...name.split("/"));
  return under(at, outputsRoot) ? at : null;
}

function hashFile(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let read = fs.readSync(fd, chunk); read > 0; read = fs.readSync(fd, chunk)) hash.update(chunk.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest("hex").slice(0, 32);
}

/** Copies a file, as a clone where the disk can; a real copy only with room to spare. Null when done, else why not. */
function copy(from: string, to: string, size: number): string | null {
  const tmp = `${to}.${process.pid}.tmp`;
  try {
    try { fs.copyFileSync(from, tmp, fs.constants.COPYFILE_FICLONE_FORCE); } catch {
      const disk = fs.statfsSync(path.dirname(to));
      if (disk.bavail * disk.bsize - size < SPACE_LEFT) return "there is not enough free space on the disk";
      fs.copyFileSync(from, tmp);
    }
    fs.renameSync(tmp, to);
    return null;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing was written */ }
    return (e as Error)?.message ?? String(e);
  }
}

/** The delivery's own files in a snapshot: what the run writes about itself is left out, its folder (`runDir`) included when an old run delivered around it. */
function deliveryFiles(snapshot: FileSnapshot, outputsRoot: string, runDir: string): Map<string, { file: string; size: number; mtimeMs: number }> {
  const found = new Map<string, { file: string; size: number; mtimeMs: number }>();
  for (const [file, { size, mtimeMs }] of snapshot.files) {
    const name = nameOf(file, outputsRoot);
    if (under(runDir, outputsRoot) && under(file, runDir)) continue;
    if (path.isAbsolute(name) ? isRunStateFile(path.basename(name)) : isRunStateFile(name)) continue;
    found.set(name, { file, size, mtimeMs });
  }
  return found;
}

/** Takes out of `files/` what no version names any more. */
function sweep(runDir: string, index: Index): void {
  const used = new Set(index.versions.flatMap((v) => v.files.map((f) => f.kept)));
  let names: string[] = [];
  try { names = fs.readdirSync(filesDir(runDir)); } catch { return; }
  for (const name of names) if (KEPT_RE.test(name) && !used.has(name)) fs.rmSync(path.join(filesDir(runDir), name), { force: true });
}

/** The versions kept of one delivery, the oldest first. */
export function listVersions(runDir: string, outputsRoot: string): DeliveryVersion[] {
  const root = path.resolve(outputsRoot);
  return readIndex(runDir).versions.filter((v) => path.resolve(v.outputs_root) === root);
}

/** Where a version keeps one of its files. */
export function keptPath(runDir: string, file: Pick<KeptFile, "kept">): string {
  return path.join(filesDir(runDir), file.kept);
}

/**
 * Keeps the delivery as it is now. Null when there is nothing to keep, or when
 * the folders hold more files than a snapshot reads: a version with part of
 * the files would take the rest away when gone back to.
 * A version equal to the newest one (the last correction changed nothing) takes its place.
 */
export function keepVersion(o: {
  runDir: string; outputsRoot: string; snapshot: FileSnapshot; before: VersionBefore; change: string; restored?: number; now?: Date;
}): DeliveryVersion | null {
  if (!o.snapshot.complete) return null;
  const present = deliveryFiles(o.snapshot, o.outputsRoot, o.runDir);
  if (!present.size) return null;
  const index = readIndex(o.runDir);
  const ofDelivery = (v: DeliveryVersion) => path.resolve(v.outputs_root) === path.resolve(o.outputsRoot);
  const last = index.versions.filter(ofDelivery).at(-1) ?? null;
  const known = new Map((last?.files ?? []).map((f) => [f.path, f]));
  const store = filesDir(o.runDir);
  fs.mkdirSync(store, { recursive: true });

  const files: KeptFile[] = [];
  const leftOut: DeliveryVersion["left_out"] = [];
  for (const [name, { file, size, mtimeMs }] of [...present].sort(([a], [b]) => a.localeCompare(b))) {
    const was = known.get(name);
    let kept = was && was.size === size && was.mtimeMs === mtimeMs ? was.kept : null;
    if (!kept) {
      const ext = /\.[A-Za-z0-9]{1,12}$/.exec(name)?.[0].toLowerCase() ?? "";
      try { kept = `${hashFile(file)}${ext}`; } catch (e) { leftOut.push({ path: name, size, why: (e as Error).message }); continue; }
    }
    const to = path.join(store, kept);
    if (!fs.existsSync(to)) {
      const why = copy(file, to, size);
      if (why) { leftOut.push({ path: name, size, why }); continue; }
    }
    files.push({ path: name, size, mtimeMs, kept });
  }

  const change = o.change.replace(/\s+/g, " ").trim();
  const version: DeliveryVersion = {
    n: (last?.n ?? 0) + 1, at: (o.now ?? new Date()).toISOString(), before: o.before,
    change: change.length > CHANGE_MAX ? `${change.slice(0, CHANGE_MAX - 1).trimEnd()}…` : change,
    outputs_root: path.resolve(o.outputsRoot), files, left_out: leftOut,
    ...(o.restored !== undefined ? { restored: o.restored } : {}),
  };
  if (last && !leftOut.length && !last.left_out.length && !differences(last.files, files).length) {
    version.n = last.n;
    index.versions.splice(index.versions.indexOf(last), 1);
  }
  index.versions.push(version);
  const over = index.versions.filter(ofDelivery).slice(0, -MAX_VERSIONS);
  if (over.length) index.versions = index.versions.filter((v) => !over.includes(v));
  writeIndex(o.runDir, index);
  if (over.length) sweep(o.runDir, index);
  return version;
}

/** What changed from one set of files to the next. */
function differences(from: readonly KeptFile[], to: readonly KeptFile[]): VersionChange[] {
  const before = new Map(from.map((f) => [f.path, f.kept]));
  const after = new Map(to.map((f) => [f.path, f.kept]));
  const out: VersionChange[] = [];
  for (const [name, kept] of after) {
    const was = before.get(name);
    if (was === undefined) out.push({ path: name, what: "added" });
    else if (was !== kept) out.push({ path: name, what: "changed" });
  }
  for (const name of before.keys()) if (!after.has(name)) out.push({ path: name, what: "removed" });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** The files on disk now, named as a version names them; a content the newest version has is not read again. */
function filesNow(snapshot: FileSnapshot, outputsRoot: string, runDir: string, newest: DeliveryVersion | null): KeptFile[] {
  const known = new Map((newest?.files ?? []).map((f) => [f.path, f]));
  return [...deliveryFiles(snapshot, outputsRoot, runDir)].flatMap(([name, { file, size, mtimeMs }]) => {
    const was = known.get(name);
    if (was && was.size === size && was.mtimeMs === mtimeMs) return [{ path: name, size, mtimeMs, kept: was.kept }];
    const ext = /\.[A-Za-z0-9]{1,12}$/.exec(name)?.[0].toLowerCase() ?? "";
    try { return [{ path: name, size, mtimeMs, kept: `${hashFile(file)}${ext}` }]; } catch { return []; }
  });
}

/** Each version with what was done right after it: the change it was kept before. */
export function versionHistory(runDir: string, outputsRoot: string, workDirs: readonly string[] = [], skip: readonly string[] = []): Array<DeliveryVersion & { changes: VersionChange[] }> {
  const versions = listVersions(runDir, outputsRoot);
  if (!versions.length) return [];
  const now = filesNow(snapshotFiles([outputsRoot, ...workDirs], { skip }), outputsRoot, runDir, versions.at(-1)!);
  return versions.map((version, i) => ({ ...version, changes: differences(version.files, versions[i + 1]?.files ?? now) }));
}

/**
 * Puts the delivery back as it was in version `n`. The files there are now are
 * kept first; when one of them cannot be, nothing is touched. Throws with what
 * is wrong. Returns the version that holds what was there (null when the
 * delivery is already as it was then), and what changed.
 */
export function restoreVersion(o: {
  runDir: string; outputsRoot: string; workDirs?: readonly string[]; skip?: readonly string[]; n: number; now?: Date;
}): { version: DeliveryVersion; kept: DeliveryVersion | null; changes: VersionChange[] } {
  const workDirs = o.workDirs ?? [];
  const versions = listVersions(o.runDir, o.outputsRoot);
  const version = versions.find((v) => v.n === o.n);
  if (!version) throw new Error(`there is no version ${o.n} of this delivery`);
  const writes = version.files.map((file) => {
    const to = placeOf(file.path, o.outputsRoot, workDirs);
    if (!to) throw new Error(`${file.path} is outside the folders this delivery is in`);
    if (!KEPT_RE.test(file.kept) || !fs.existsSync(keptPath(o.runDir, file))) throw new Error(`the kept copy of ${file.path} is gone, so this version cannot come back whole`);
    return { file, to };
  });
  const snapshot = snapshotFiles([o.outputsRoot, ...workDirs], { skip: o.skip });
  if (!snapshot.complete) throw new Error("the folders of this delivery hold too many files to be kept first");
  if (!differences(filesNow(snapshot, o.outputsRoot, o.runDir, versions.at(-1)!), version.files).length) return { version, kept: null, changes: [] };
  const kept = keepVersion({ runDir: o.runDir, outputsRoot: o.outputsRoot, snapshot, before: "restore", change: version.change, restored: version.n, now: o.now });
  if (kept?.left_out.length) throw new Error(`what is there now could not be kept first (${kept.left_out[0]!.path}: ${kept.left_out[0]!.why}), so nothing was changed`);
  const changes = differences(kept?.files ?? [], version.files);
  const touched = new Set(changes.map((c) => c.path));
  for (const { file, to } of writes) {
    if (!touched.has(file.path)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const why = copy(keptPath(o.runDir, file), to, file.size);
    if (why) throw new Error(`${file.path} could not be put back: ${why}`);
    fs.utimesSync(to, new Date(), new Date(file.mtimeMs));
  }
  for (const change of changes) {
    if (change.what !== "removed") continue;
    const at = placeOf(change.path, o.outputsRoot, workDirs);
    if (at) fs.rmSync(at, { force: true });
  }
  return { version, kept, changes };
}
