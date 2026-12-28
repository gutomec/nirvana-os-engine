#!/usr/bin/env bun
// help.ts — print the nrv help, generated from the single command table.
// Used by both bin/nrv (bash) and nrv.ts (Windows) so help can never drift.
//   help.ts              the full help (nrv help)
//   help.ts --start      the short start for a person who typed `nrv` alone
//   help.ts --suggest X  the commands a mistyped X most likely meant, one line, nothing when none
import { renderHelp, renderStart, suggestCommands, type LibraryCounts } from "../lib/commands.ts";
const [flag, typed] = process.argv.slice(2);
if (flag === "--suggest") {
  const meant = suggestCommands(typed ?? "");
  if (meant.length) console.log(meant.map((name) => `nrv ${name}`).join(", "));
} else if (flag === "--start") {
  console.log(renderStart(await libraryCounts()));
} else console.log(renderHelp());

/** The library's size from its three registries, or null when one cannot be read: the start then says nothing of it. */
async function libraryCounts(): Promise<LibraryCounts | null> {
  try {
    const fs = await import("node:fs");
    const { resolveRoutingArtifactPaths } = await import("./build-routing-digest.ts");
    const p = resolveRoutingArtifactPaths();
    const count = (file: string, key: string) => Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))?.[key] ?? {}).length;
    return { businesses: count(p.businessesRegistry, "businesses"), squads: count(p.squadsRegistry, "squads"), mindClones: count(p.mindClonesRegistry, "mind_clones") };
  } catch {
    return null;
  }
}
