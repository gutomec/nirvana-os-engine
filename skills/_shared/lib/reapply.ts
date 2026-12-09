/**
 * Carrying the buyer's edits across a pack update.
 *
 * The overlay already knows when a component changed on disk since the pack
 * installed it: the manifest records the hash it installed. What it could not
 * do was keep the change. It backed the edited copy up and wrote the pack's new
 * version over it, so an update was a choice between the new pack and the
 * buyer's work (`--keep-<kind>` keeps every component of a kind, not one).
 *
 * Reapplying needs the version the pack installed last time, the base. With
 * base, the copy on disk and the incoming version, each file falls in one case:
 *
 *   - unchanged on disk         → the incoming file (not listed)
 *   - changed on disk only      → the buyer's file ("kept")
 *   - same change on both sides → the incoming file ("covered": the new
 *                                 version already carries the edit)
 *   - different changes         → a line merge; a clean one is "merged", any
 *                                 overlap is a "conflict"
 *
 * Files the surface generator writes (`nirvana-changes gen`) are derived from
 * the rest, never merged: the incoming copy wins ("derived").
 *
 * A component is reapplied whole or not at all. One conflict, and the pack's
 * version goes in as before, with the three versions of each conflicting file
 * kept for whoever resolves it. A squad half adapted is worse than either side.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFilesRel } from "./walk-files.ts";

export type FileOutcome = "kept" | "covered" | "merged" | "conflict" | "derived";
export type ComponentStatus = "reapplied" | "covered" | "conflict" | "no_adaptation";

export interface FilePlan {
  rel: string;
  outcome: FileOutcome;
  /** What goes on disk; null removes the file. Absent for "conflict". */
  result?: Buffer | null;
  /** The three sides of a conflict, kept for whoever resolves it. */
  sides?: { base?: Buffer; local?: Buffer; incoming?: Buffer };
}

export interface ComponentPlan {
  status: ComponentStatus;
  /** Only the files where the buyer's copy differs from base. */
  files: FilePlan[];
}

/** Written by `nirvana-changes gen` from the rest of the component. */
export const DERIVED_FILES = new Set([".nirvana-surface.json", "CHANGES.json", "CHANGELOG.md"]);

export type Tree = Map<string, Buffer>;
export type Merge3 = (base: Buffer, local: Buffer, incoming: Buffer) => Buffer | null;

/** Every file under `dir` except the excluded ones; links are not followed. */
export function readTree(dir: string, isExcluded: (rel: string) => boolean): Tree {
  const t: Tree = new Map();
  for (const rel of listFilesRel(dir)) {
    if (isExcluded(rel)) continue;
    try { t.set(rel, readFileSync(join(dir, rel))); } catch { /* unreadable: not content */ }
  }
  return t;
}

const same = (a: Buffer | undefined, b: Buffer | undefined): boolean =>
  a === undefined ? b === undefined : b !== undefined && a.equals(b);

const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0);

/**
 * Line merge through `git merge-file`, the one three-way merge most machines
 * already have. No git, a binary file or any overlap: null, and the caller
 * treats the file as a conflict.
 */
export const gitMerge3: Merge3 = (base, local, incoming) => {
  if (isBinary(base) || isBinary(local) || isBinary(incoming)) return null;
  const dir = mkdtempSync(join(tmpdir(), "nrv-reapply-"));
  try {
    const [b, l, n] = ["base", "local", "incoming"].map((f) => join(dir, f));
    writeFileSync(b, base); writeFileSync(l, local); writeFileSync(n, incoming);
    const r = spawnSync("git", ["merge-file", "-p", l, b, n], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 && r.stdout ? Buffer.from(r.stdout) : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export function planReapply(base: Tree, local: Tree, incoming: Tree, merge3: Merge3 = gitMerge3): ComponentPlan {
  const files: FilePlan[] = [];
  const rels = [...new Set([...base.keys(), ...local.keys(), ...incoming.keys()])].sort();
  for (const rel of rels) {
    const b = base.get(rel), l = local.get(rel), n = incoming.get(rel);
    if (same(l, b)) continue;                                   // not edited here
    const name = rel.split("/").pop() ?? rel;
    if (DERIVED_FILES.has(name)) { files.push({ rel, outcome: "derived", result: n ?? null }); continue; }
    if (same(n, b)) { files.push({ rel, outcome: "kept", result: l ?? null }); continue; }
    if (same(n, l)) { files.push({ rel, outcome: "covered", result: n ?? null }); continue; }
    const merged = b && l && n ? merge3(b, l, n) : null;
    files.push(merged ? { rel, outcome: "merged", result: merged } : { rel, outcome: "conflict", sides: { base: b, local: l, incoming: n } });
  }
  const outcomes = new Set(files.map((f) => f.outcome));
  const status: ComponentStatus =
    outcomes.has("conflict") ? "conflict"
    : outcomes.has("kept") || outcomes.has("merged") ? "reapplied"
    : outcomes.has("covered") ? "covered"
    : "no_adaptation";
  return { status, files };
}
