#!/usr/bin/env bun
// models.ts — `nrv models`: the models of the runtimes here, best placed first,
// with what each reads and its place in the public rankings
// (lib/model-catalog.ts). It answers at once: one file is read, the one Nirvana
// Desktop keeps ready; no program is asked and nothing is fetched.
//
//   nrv models [<runtime>] [--all] [--format=json]
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { modelCatalogPath, OWN_LISTS, readModelCatalog, renderBestModels, renderRuntimeModels } from "../../_shared/lib/model-catalog.ts";

const USAGE = [
  "usage: nrv models [<runtime>] [--all] [--format=json]",
  "",
  "Which models each runtime here offers, the best placed first: what each reads",
  "and writes, how much it holds and its place in LMArena's public rankings for",
  "agent work, text, web development, image understanding and image making. With",
  "no runtime, the best of each. Offline: Nirvana Desktop keeps the catalog",
  "(Settings, Models); without the app, the runtime's own list is named.",
].join("\n");

const { flags, positional } = parseArgs();
if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }
const catalog = readModelCatalog();
const asked = positional[0]?.trim() ?? null;
// The roster of names ("claude", "agy") is loaded only for one the catalog does not have as written.
const known = !asked || catalog?.models.some((m) => m.runtime === asked) || asked in OWN_LISTS;
const runtime: string | null = known ? asked : (await import("../lib/runtime-rules.ts")).canonicalRuntimeName(asked);
const json = flags.format === "json" || flags.json;

if (!catalog) {
  const own = Object.entries(OWN_LISTS).filter(([id]) => !runtime || id === runtime);
  if (json) console.log(JSON.stringify({ catalog: null, own_lists: Object.fromEntries(own) }, null, 2));
  else console.log([`No model catalog here (${modelCatalogPath()}): Nirvana Desktop keeps it once it has read the rankings (Settings, Models, Update).`, "Each runtime lists its own models, with no ranking:", ...own.map(([id, how]) => `- ${id}: ${how}`)].join("\n"));
  process.exit(EXIT.OK);
}
if (runtime && !catalog.models.some((m) => m.runtime === runtime)) {
  console.error(`nrv models: no models kept for '${asked}'. These have some: ${[...new Set(catalog.models.map((m) => m.runtime))].join(", ")}`);
  process.exit(EXIT.INVALID_ARGS);
}
if (json) console.log(JSON.stringify(runtime ? { ...catalog, models: catalog.models.filter((m) => m.runtime === runtime) } : catalog, null, 2));
else console.log(runtime ? renderRuntimeModels(catalog, runtime, !!flags.all) : renderBestModels(catalog));
process.exit(EXIT.OK);
