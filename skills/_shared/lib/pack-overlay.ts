/**
 * pack-overlay.ts — where a pack's components live on this computer, and how one
 * of them is compared and copied. Shared by the overlay (install-content.ts)
 * and by what goes back from it (pack-changes.ts), so a copy the user restores
 * leaves the same run state alone that the update left alone.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { chiefsDir } from "./chief.ts";
import type { PackKind } from "./pack-claims.ts";
import { RUN_STATE_EXCLUDES } from "./run-state.ts";
import { listFilesRel } from "./walk-files.ts";

// Lazy, env-aware roots — the same resolution `installer.ts` and `paths.js` use.
// These used to be `homedir()` joins fixed at module scope, so a machine with
// NIRVANA_HOME or SQUADS_DIR set got the engine in one place and the paid
// content in another. It also made the overlay untestable by environment:
// `os.homedir()` follows `$HOME` on macOS and Linux but `%USERPROFILE%` on
// Windows, which is why a test that redirected only `HOME` passed on two
// platforms and wrote into the real profile on the third (PR #133).
export function nirvanaHome(): string { return process.env.NIRVANA_HOME ?? homedir(); }
export function squadsDir(): string { return process.env.SQUADS_DIR ?? join(nirvanaHome(), "squads"); }
export function businessesDir(): string { return process.env.BUSINESSES_DIR ?? join(nirvanaHome(), "businesses"); }
export function dnaDir(): string { return process.env.DNA_LIBRARY ?? join(businessesDir(), "_library", "dna"); }
export function packsDir(): string { return join(nirvanaHome(), ".nirvana", "packs"); }
// The blueprint library, where _shared/lib/blueprint.ts keeps it.
export function blueprintsDir(): string { return join(nirvanaHome(), "blueprints"); }
export function packBackups(pack: string): string { return join(nirvanaHome(), ".nirvana", "backups", "packs", pack); }

const DIRS: Record<PackKind, () => string> = { squads: squadsDir, businesses: businessesDir, "mind-clones": dnaDir, blueprints: blueprintsDir, "chiefs-of-staff": chiefsDir };
export const kindDir = (kind: PackKind): string => DIRS[kind]();

const RSYNC = spawnSync("rsync", ["--version"], { windowsHide: true, stdio: "ignore" }).status === 0;
// A blueprint's projects.json is this computer's list of the projects born from
// it: the pack never brings one and an update keeps it. It stays out of the
// shared run-state list, whose bare names other consumers match at any depth.
export const RUNSTATE_EXCLUDES: Record<string, string[]> = { ...RUN_STATE_EXCLUDES, blueprints: ["projects.json"] };
// Excludes that match only at the component's root (rsync's leading "/"): an
// owned file named projects.json deeper in a blueprint is content.
export const ROOT_ONLY_EXCLUDES = new Set(["blueprints"]);

// Content discovery lives in walk-files.ts so the no-follow rule has a
// test: a link is a pointer at the shared store, never content this pack owns.
export const isExcluded = (rel: string, ex: string[]): boolean => ex.some((e) => rel === e || rel.startsWith(e + "/"));
export function hashDir(dir: string, ex: string[]): string {
  const h = createHash("sha256");
  for (const rel of listFilesRel(dir).filter((r) => !isExcluded(r, ex)).sort()) {
    h.update(rel); h.update("\0");
    try { h.update(readFileSync(join(dir, rel))); } catch { /* ignore */ }
  }
  return h.digest("hex");
}
export function mirror(src: string, dst: string, ex: string[], rootOnly = false): void {
  mkdirSync(dst, { recursive: true });
  if (RSYNC) {
    const a = ["-a", "--checksum", "--delete"]; for (const e of ex) a.push(`--exclude=${rootOnly ? "/" : ""}${e}`); a.push(`${src}/`, `${dst}/`);
    if (spawnSync("rsync", a, { windowsHide: true, stdio: ["ignore", "ignore", "inherit"] }).status === 0) return;
  }
  const srcFiles = new Set(listFilesRel(src));
  for (const rel of listFilesRel(dst)) { if (srcFiles.has(rel) || isExcluded(rel, ex)) continue; try { rmSync(join(dst, rel), { force: true }); } catch { /* ignore */ } }
  cpSync(src, dst, { recursive: true, force: true, filter: (s) => { const rel = relative(src, s).split(sep).join("/"); return rel === "" || !isExcluded(rel, ex); } });
}
