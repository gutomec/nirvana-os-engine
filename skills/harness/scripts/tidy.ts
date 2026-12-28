#!/usr/bin/env bun
// tidy.ts — `nrv tidy`: removes what the engine keeps for itself and no longer needs.
//
// Only the engine's own copies and caches, older than an age (30 days unless --days says otherwise), and
// the newest copy of each thing always stays:
//   backups         ~/.nirvana/backups: copies made before an update, a pack install or a bot's memory change
//   verify-backups  ~/.nirvana/verify-backups: copies made before `nrv verify --fix`
//   trash           ~/.nirvana/trash: what `nrv clean` moved there
//   skills-copies   ~/.nirvana/skills.bak-* and skills-backup-*: the engine's skills before an update
//   search-cache    ~/.nirvana/cache/dense-*.json: search vectors, made again when a search needs them
//   browser-files   ~/.nirvana/cache/agent-browser: page outlines, pictures and PDFs `nrv browser` left for a run
//   run-budgets     ~/.nirvana/state/run-budget-*.json: what a finished run had spent of its limit
// It also closes, in the run ledger, the open runs nothing has touched for a week and nobody works on
// (run-ledger's closeForgotten): they stood in every list as if under way. Their files stay.
// Never the deliverables (outputs), the downloaded models and browsers, the logs and the audit, the library
// or the databases. Every path removed sits inside ~/.nirvana, and a link is removed as a link, never followed.
//
//   nrv tidy [--dry-run] [--days <n>] [--format=json]
//   tidy.ts --after-update   what `nrv update` runs once the engine is in place: nothing when updates.tidy
//                            is false, otherwise the 30-day tidy with one line when something went
import * as fs from "node:fs";
import * as path from "node:path";
import { nirvanaHome } from "../../_shared/lib/deps-home.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { closeForgotten, forgottenRuns, openLedger } from "../lib/run-ledger.ts";

export type TidyKind = "backups" | "verify-backups" | "trash" | "skills-copies" | "search-cache" | "browser-files" | "run-budgets";
export interface TidyItem { kind: TidyKind; path: string; bytes: number; modified: string }
export interface TidyReport { days: number; dryRun: boolean; items: TidyItem[]; bytes: number; failed: string[] }

/** Siblings of one kind, oldest first; `keepNewest`: the newest of them stays whatever its age. */
interface Group { kind: TidyKind; paths: string[]; keepNewest: boolean }

const DAY_MS = 24 * 60 * 60 * 1000;

function entries(dir: string, match: (name: string) => boolean = () => true): string[] {
  try {
    return fs.readdirSync(dir).filter(name => name !== ".DS_Store" && match(name)).map(name => path.join(dir, name));
  } catch {
    return [];
  }
}

function isDir(file: string): boolean {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Splits a folder's entries by what they are copies of: the name before its stamp. */
function byName(paths: string[], name: (base: string) => string): string[][] {
  const kept = new Map<string, string[]>();
  for (const file of paths) {
    const key = name(path.basename(file));
    kept.set(key, [...(kept.get(key) ?? []), file]);
  }
  return [...kept.values()];
}

/** What tidy may remove, by kind: nothing else of the engine's home is ever listed. */
function groups(home: string): Group[] {
  const backups = path.join(home, "backups");
  const nested = new Set(["packs", "hermes"]);
  const found: Group[] = [{ kind: "backups", paths: entries(backups, name => !nested.has(name)), keepNewest: false }];
  // A pack's copies, one folder of stamps per pack; a bot's, one file or folder per thing it changed.
  for (const pack of entries(path.join(backups, "packs")).filter(isDir)) found.push({ kind: "backups", paths: entries(pack), keepNewest: true });
  for (const bot of entries(path.join(backups, "hermes")).filter(isDir)) {
    for (const copies of byName(entries(bot), base => base.split(".")[0]!)) found.push({ kind: "backups", paths: copies, keepNewest: true });
  }
  for (const kind of entries(path.join(home, "verify-backups")).filter(isDir)) {
    for (const copies of byName(entries(kind), base => base.replace(/\.[^.]+$/, ""))) found.push({ kind: "verify-backups", paths: copies, keepNewest: true });
  }
  found.push({ kind: "trash", paths: entries(path.join(home, "trash")), keepNewest: false });
  found.push({ kind: "skills-copies", paths: entries(home, name => name.startsWith("skills.bak")), keepNewest: false });
  found.push({ kind: "skills-copies", paths: entries(home, name => name.startsWith("skills-backup-")), keepNewest: true });
  found.push({ kind: "search-cache", paths: entries(path.join(home, "cache"), name => /^dense-.*\.json$/.test(name)), keepNewest: true });
  found.push({ kind: "browser-files", paths: entries(path.join(home, "cache", "agent-browser")), keepNewest: false });
  found.push({ kind: "run-budgets", paths: entries(path.join(home, "state"), name => /^run-budget-.*\.json$/.test(name)), keepNewest: false });
  return found;
}

/** Bytes under a path, links counted as links. */
function sizeOf(file: string): number {
  let info: fs.Stats;
  try {
    info = fs.lstatSync(file);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.size;
  let bytes = 0;
  for (const child of entries(file)) bytes += sizeOf(child);
  return bytes;
}

/** A path tidy may touch: inside the engine's home, below it, never the home itself. */
export function insideHome(home: string, file: string): boolean {
  const relative = path.relative(path.resolve(home), path.resolve(file));
  return !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** What is past its age, in each kind, with the newest of a kind kept where that kind keeps one. */
export function tidyPlan(home: string, days: number, now = Date.now()): TidyItem[] {
  const items: TidyItem[] = [];
  for (const group of groups(home)) {
    const dated = group.paths
      .map(file => ({ file, modified: (() => { try { return fs.lstatSync(file).mtimeMs; } catch { return NaN; } })() }))
      .filter(entry => Number.isFinite(entry.modified))
      .sort((a, b) => a.modified - b.modified);
    if (group.keepNewest) dated.pop();
    for (const entry of dated) {
      if (now - entry.modified < days * DAY_MS || !insideHome(home, entry.file)) continue;
      items.push({ kind: group.kind, path: entry.file, bytes: sizeOf(entry.file), modified: new Date(entry.modified).toISOString() });
    }
  }
  return items;
}

export function tidy(home: string, days: number, dryRun: boolean, now = Date.now()): TidyReport {
  const items = tidyPlan(home, days, now);
  const failed: string[] = [];
  const removed: TidyItem[] = [];
  for (const item of items) {
    if (dryRun) {
      removed.push(item);
      continue;
    }
    // Checked again at the moment of removal: a path outside the home is refused, whatever listed it.
    if (!insideHome(home, item.path)) {
      failed.push(item.path);
      continue;
    }
    try {
      fs.rmSync(item.path, { recursive: true, force: true });
      removed.push(item);
    } catch {
      failed.push(item.path);
    }
  }
  return { days, dryRun, items: removed, bytes: removed.reduce((sum, item) => sum + item.bytes, 0), failed };
}

/** The runs of this computer nobody came back to in a week, closed or only counted. A ledger that cannot be read is left alone. */
function forgotten(dryRun: boolean): number {
  try {
    return (dryRun ? forgottenRuns : closeForgotten)(openLedger(), { allProjects: true }).length;
  } catch {
    return 0;
  }
}

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: nrv tidy [--dry-run] [--days <n>] [--format=json]\n\nRemoves the engine's own backups, trash, old copies of its skills, its search cache and what its browser left older than <n> days (30), keeping the newest copy of each, and closes the open runs nothing has touched for a week. Never the deliverables, the models, the logs or the library.");
    process.exit(0);
  }
  if (args.includes("--after-update")) {
    if (!resolveSetting("updates.tidy").value) process.exit(0);
    const report = tidy(nirvanaHome(), 30, false);
    if (report.items.length) console.log(`  freed ${human(report.bytes)} the engine no longer needed (older than 30 days; updates.tidy: false keeps them)`);
    for (const file of report.failed) console.log(`  could not remove ${file}`);
    const closed = forgotten(false);
    if (closed) console.log(`  closed ${closed} run(s) nothing had touched for a week; their files stay`);
    process.exit(0);
  }
  const at = args.findIndex(arg => arg === "--days" || arg.startsWith("--days="));
  const given = at < 0 ? "30" : args[at]!.includes("=") ? args[at]!.split("=")[1]! : (args[at + 1] ?? "");
  const days = Number(given);
  if (!/^\d+$/.test(given) || !Number.isSafeInteger(days)) {
    console.error(`nrv tidy: --days takes a whole number of days, not "${given}"`);
    process.exit(2);
  }
  const json = args.includes("--format=json") || args.includes("--json");
  const report = tidy(nirvanaHome(), days, args.includes("--dry-run"));
  const closed = forgotten(report.dryRun);
  if (json) console.log(JSON.stringify({ ...report, runs: closed }));
  else {
    const kinds = new Map<TidyKind, { count: number; bytes: number }>();
    for (const item of report.items) {
      const kind = kinds.get(item.kind) ?? { count: 0, bytes: 0 };
      kinds.set(item.kind, { count: kind.count + 1, bytes: kind.bytes + item.bytes });
    }
    for (const [kind, sum] of kinds) console.log(`  ${kind}: ${sum.count} · ${human(sum.bytes)}`);
    console.log(report.items.length ? `${report.dryRun ? "would free" : "freed"} ${human(report.bytes)} (older than ${days} days)` : `nothing older than ${days} days to remove`);
    if (closed) console.log(`${report.dryRun ? "would close" : "closed"} ${closed} run(s) nothing has touched for a week; their files stay`);
    for (const file of report.failed) console.log(`  could not remove ${file}`);
  }
  process.exit(report.failed.length ? 1 : 0);
}
