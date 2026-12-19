#!/usr/bin/env bun
/**
 * uninstall-pack.ts — removes an installed paid pack, 100% LOCAL (no server),
 * based on the ~/.nirvana/packs/<slug>.json manifest. It is what
 * `nrv uninstall <slug> --kind=pack` calls.
 *
 * Preserves the user's WORK: run-state dirs (projects/, outputs/,
 * memory/, .squad-state, …) inside each component stay; only the pack's
 * content (squad/business/mind-clone/blueprint/chief of staff definitions) is removed. Use --dry to preview.
 *
 *   nrv uninstall <slug> --kind=pack [--dry]
 */
import { existsSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { chiefsDir } from "../lib/chief.ts";
import { claimKey, PACK_KINDS, readPackClaims } from "../lib/pack-claims.ts";
import { RUN_STATE_EXCLUDES } from "../lib/run-state.ts";

// Where install-content put them: the same roots, read the same way.
const HOME = process.env.NIRVANA_HOME ?? homedir();
const SQUADS_DIR = process.env.SQUADS_DIR ?? join(HOME, "squads");
const BUSINESSES_DIR = process.env.BUSINESSES_DIR ?? join(HOME, "businesses");
const DNA_DIR = process.env.DNA_LIBRARY ?? join(BUSINESSES_DIR, "_library/dna");
const PACKS_DIR = join(HOME, ".nirvana", "packs");

const args = process.argv.slice(2);
const DRY = args.includes("--dry");
const slug = args.find((a) => !a.startsWith("-")) || null;

if (!slug) { console.error("usage: nrv uninstall <slug> --kind=pack [--dry]"); process.exit(2); }

const manifestPath = join(PACKS_DIR, `${slug}.json`);
if (!existsSync(manifestPath)) {
  console.error(`uninstall-pack: pack '${slug}' is not installed (no ${manifestPath}).`);
  process.exit(1);
}

interface Manifest { squads?: Record<string, string>; businesses?: Record<string, string>; "mind-clones"?: Record<string, string>; blueprints?: Record<string, string>; "chiefs-of-staff"?: Record<string, string>; }
const man: Manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

// Preserved run-state dirs (1st segment of install-content's RUNSTATE_EXCLUDES).
const KEEP: Record<string, Set<string>> = {
  squads: new Set(RUN_STATE_EXCLUDES.squads),
  businesses: new Set(["memory", ".squad-state", ".squads-outputs", ".vercel"]),
  "mind-clones": new Set(),
  // The list of the projects born from it, on this computer.
  blueprints: new Set(["projects.json"]),
  "chiefs-of-staff": new Set(),
};
const ROOT: Record<string, string> = { squads: SQUADS_DIR, businesses: BUSINESSES_DIR, "mind-clones": DNA_DIR, blueprints: join(HOME, "blueprints"), "chiefs-of-staff": chiefsDir() };

const tag = DRY ? "[dry] would remove" : "removed";
let removed = 0, kept = 0, shared = 0;

// A component another installed pack also delivers stays: removing this pack
// must not take the other pack's content with it.
const otherClaims = readPackClaims(PACKS_DIR, slug);
const restoreFrom = new Set<string>();

for (const kind of PACK_KINDS) {
  const comps = man[kind] ?? {};
  const keep = KEEP[kind];
  for (const comp of Object.keys(comps)) {
    const dir = join(ROOT[kind], comp);
    if (!existsSync(dir)) continue;
    const claim = otherClaims.get(claimKey(kind, comp));
    if (claim) {
      shared++;
      console.log(`  stays ${kind}/${comp}  \x1b[2m(also in ${claim.packs.join(", ")})\x1b[0m`);
      // A business is the one component packs ship in variants: each binds its
      // seats to the clones its own pack carries. If this pack installed last,
      // the copy on disk may point at clones leaving with it, until the other
      // pack's update puts its own variant back.
      if (kind === "businesses" && !claim.hashes.has(comps[comp])) restoreFrom.add(claim.packs[0]);
      continue;
    }
    // Deletes everything except the top-level run-state dirs.
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { continue; }
    if (!DRY) {
      for (const e of entries) { if (!keep.has(e)) { try { rmSync(join(dir, e), { recursive: true, force: true }); } catch { /* ignore */ } } }
    }
    // businesses/memory/ holds the pack baseline + the user's projects/. Preserves
    // ONLY projects/ (= install-content's runstate); the pack baseline goes.
    const memDir = join(dir, "memory");
    if (kind === "businesses" && existsSync(memDir)) {
      for (const e of readdirSync(memDir)) {
        if (e === "projects") continue;
        if (!DRY) { try { rmSync(join(memDir, e), { recursive: true, force: true }); } catch { /* ignore */ } }
      }
      if (!DRY) { try { if (readdirSync(memDir).length === 0) rmSync(memDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
    // Run-state actually preserved (read from disk after the prune; predicted on --dry).
    const survivors = DRY
      ? entries.filter((e) => keep.has(e) && !(kind === "businesses" && e === "memory" && !existsSync(join(memDir, "projects"))))
      : (() => { try { return readdirSync(dir); } catch { return []; } })();
    if (survivors.length === 0) {
      if (!DRY) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
      console.log(`  ${tag} ${kind}/${comp}`);
    } else {
      kept++;
      console.log(`  ${tag} ${kind}/${comp}  ${"\x1b[2m"}(run-state kept: ${survivors.join(", ")})\x1b[0m`);
    }
    removed++;
  }
}

if (!DRY) {
  try { unlinkSync(manifestPath); } catch { /* ignore */ }
  const nrv = join(homedir(), ".local", "bin", "nrv");
  if (existsSync(nrv)) { console.log("  re-indexing registries..."); spawnSync(nrv, ["index"], { windowsHide: true, stdio: "inherit" }); }
}

console.log(`\n${DRY ? "Dry run — nothing changed." : `Pack '${slug}' removed`} (${removed} component(s)${kept ? `, ${kept} with run-state preserved` : ""}${shared ? `; ${shared} shared with other packs stay installed` : ""}).`);
for (const other of restoreFrom) {
  console.log(`  A business shared with '${other}' may still carry this pack's variant. To reinstall the '${other}' variant: nrv update ${other}`);
}
