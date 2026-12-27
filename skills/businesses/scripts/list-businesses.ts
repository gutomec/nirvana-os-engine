#!/usr/bin/env bun
/**
 * list-businesses.ts — list businesses, scope-aware (project / global / merge).
 */

import * as path from "node:path";
import * as fs from "node:fs";
import { paths, parseArgs, EXIT } from "../../_shared/lib/bun-helpers.ts";
import { resolveScope, enumerate, describeScope } from "../../_shared/lib/scope.ts";
import { emptyLibraryHint, filterNote, filterWords, matchesWords } from "../../_shared/lib/list-filter.ts";

const { flags, positional } = parseArgs();
// `nrv list-businesses video`: only the businesses whose name or description has every word.
const words = filterWords(positional);
const fmt = (flags.format as string) || "compact";
const showScope = !!flags["show-scope"];
// Full descriptions by default; --short is for a human scrolling a terminal.
const short = !!flags.short;

const scope = resolveScope();
const entries = enumerate(scope, "businesses").filter(e => !e.overridden);

if (showScope) {
  console.error(describeScope(scope));
  console.error("---");
}

// One line of what the business is, beside its slug: a runtime asked "which
// businesses do I have" used to go digging in the registry and the manifests
// for it (measured on Antigravity, 2026-09-16: a private lister, five registry
// reads). The first sentence of `description`, capped, from the manifest.
/**
 * What a business says it does. Never cut.
 *
 * This kept the FIRST SENTENCE capped at 96 characters, and 288 of the
 * library's 292 entities were cut by it — routinely right where the prose stops
 * naming the domain and starts naming the work. A caller deciding who can do
 * something was reading the half of each entity that discriminates least.
 *
 * `--short` OMITS the description rather than cutting it: half a sentence
 * ending in an ellipsis is the worst of both, expensive enough to read and too
 * partial to decide on. A terminal listing that just wants the slugs should say
 * so; anything that wants to know what the business does gets all of it.
 */
function blurb(text: string | undefined): string {
  return text ? text.replace(/\s+/g, " ").trim() : "";
}
function blurbOf(dir: string | undefined): string {
  if (!dir) return "";
  try {
    // Parsed, not grepped: a folded scalar (`description: >-`) is common here.
    const doc = Bun.YAML.parse(fs.readFileSync(path.join(dir, "business.yaml"), "utf8")) as { description?: unknown } | null;
    return blurb(typeof doc?.description === "string" ? doc.description : "");
  } catch { return ""; }
}

// Global scope with no project root: read the registry JSON directly (no Python).
if (scope.mode === "global" && !scope.projectRoot) {
  const regPath = paths.BUSINESSES_REGISTRY_PATH;
  const reg = fs.existsSync(regPath) ? JSON.parse(fs.readFileSync(regPath, "utf8")) : { businesses: {} };
  const described = (s: string) => blurb(reg.businesses[s]?.description) || blurbOf(reg.businesses[s]?.manifest_path ? path.dirname(reg.businesses[s].manifest_path) : undefined);
  const slugs = Object.keys(reg.businesses ?? {}).sort().filter(s => !words.length || matchesWords(words, s, described(s)));
  if (fmt === "json") {
    console.log(JSON.stringify(slugs.map(s => ({ slug: s, ...reg.businesses[s] })), null, 2));
  } else {
    for (const s of slugs) {
      const e = reg.businesses[s];
      const what = short ? "" : described(s);
      console.log(`  [global] ${s}${what ? ` — ${what}` : ""} (v${e.version}, protocol ${e.protocol}, employees ${e.employee_count ?? "?"})`);
    }
    console.log(`\n  total: ${slugs.length} businesses (scope=global)`);
    if (words.length) console.log(filterNote(words, "businesses", slugs.length));
    else if (!slugs.length) console.error(emptyLibraryHint("businesses"));
  }
  process.exit(EXIT.OK);
}

const shown = entries.filter(e => !words.length || matchesWords(words, e.slug, blurbOf(e.dir)));
if (fmt === "json") {
  console.log(JSON.stringify(shown.map(e => ({ slug: e.slug, description: blurbOf(e.dir) || undefined, source: e.source, path: e.dir })), null, 2));
} else {
  for (const e of shown) {
    const what = short ? "" : blurbOf(e.dir);
    console.log(`  [${e.source}] ${e.slug}${what ? ` — ${what}` : ""}  (${e.dir})`);
  }
  console.log(`\n  total: ${shown.length} businesses (scope=${scope.mode})`);
  if (words.length) console.log(filterNote(words, "businesses", shown.length));
  else if (!shown.length) console.error(emptyLibraryHint("businesses"));
}
process.exit(EXIT.OK);
