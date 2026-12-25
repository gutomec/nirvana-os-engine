// playwright-builds.ts — the browser builds no program needs any more leave the engine's cache.
//
// Every squad that installs Playwright puts its browsers in ~/.nirvana/cache/playwright
// (deps-home.ts), and a newer Playwright brings newer builds beside the old ones:
// on 2026-12-08 and again on 2026-12-23 the old builds took more than a gigabyte
// and were removed by hand. Playwright itself removes a build only when it
// installs, and only when no installation it knows of still names it: each
// one it knows of is a line in `.links`, the path of a package whose
// browsers.json says which builds it uses. The same rule holds here, with one
// more: the newest build of each kind always stays.
import * as fs from "node:fs";
import * as path from "node:path";

/** A build's folder: its kind (chromium, chromium_headless_shell, firefox, webkit, ffmpeg…) and its revision. */
const BUILD = /^([a-z][a-z0-9_]*)-(\d+)$/;

interface BrowsersFile {
  browsers?: { name?: unknown; revision?: unknown; revisionOverrides?: Record<string, unknown> }[];
}

/** The builds the installations named in `.links` use, by folder name; null when one cannot be read, so nothing goes. */
export function neededBuilds(cache: string): Set<string> | null {
  const needed = new Set<string>();
  const links = path.join(cache, ".links");
  let entries: string[];
  try { entries = fs.readdirSync(links); } catch { return needed; }
  for (const entry of entries) {
    let target: string;
    try { target = fs.readFileSync(path.join(links, entry), "utf8").trim(); } catch { return null; }
    // An installation that is gone needs nothing, as Playwright reads it.
    const file = path.join(target, "browsers.json");
    if (!fs.existsSync(file)) continue;
    let browsers: BrowsersFile;
    try { browsers = JSON.parse(fs.readFileSync(file, "utf8")) as BrowsersFile; } catch { return null; }
    for (const browser of browsers.browsers ?? []) {
      if (typeof browser.name !== "string") continue;
      const kind = browser.name.replace(/-/g, "_");
      for (const revision of [browser.revision, ...Object.values(browser.revisionOverrides ?? {})]) {
        if (typeof revision === "string" || typeof revision === "number") needed.add(`${kind}-${revision}`);
      }
    }
  }
  return needed;
}

function bytesOf(dir: string): number {
  let bytes = 0;
  try {
    for (const item of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (item.isFile()) bytes += fs.lstatSync(path.join(item.parentPath, item.name)).size;
    }
  } catch { /* what cannot be read is not counted */ }
  return bytes;
}

/**
 * Removes the builds that have a newer one of their kind and that no installation in `.links` uses.
 * Never throws: a cache that cannot be read, or one link that cannot, removes nothing.
 */
export function pruneBrowserBuilds(cache: string): { removed: string[]; bytes: number } {
  const out = { removed: [] as string[], bytes: 0 };
  const needed = neededBuilds(cache);
  if (!needed) return out;
  let names: string[];
  try { names = fs.readdirSync(cache); } catch { return out; }
  const newest = new Map<string, number>();
  for (const name of names) {
    const m = BUILD.exec(name);
    if (m) newest.set(m[1]!, Math.max(newest.get(m[1]!) ?? 0, Number(m[2])));
  }
  for (const name of names) {
    const m = BUILD.exec(name);
    if (!m || Number(m[2]) === newest.get(m[1]!) || needed.has(name)) continue;
    const dir = path.join(cache, name);
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      const bytes = bytesOf(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      out.removed.push(name);
      out.bytes += bytes;
    } catch { /* tried again the next time */ }
  }
  return out;
}
