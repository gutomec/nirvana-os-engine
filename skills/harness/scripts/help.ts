#!/usr/bin/env bun
// help.ts — print the nrv help, generated from the single command table.
// Used by both bin/nrv (bash) and nrv.ts (Windows) so help can never drift.
//   help.ts              the full help (nrv help)
//   help.ts --start      the short start for a person who typed `nrv` alone
//   help.ts --suggest X  the commands a mistyped X most likely meant, one line, nothing when none
import { renderHelp, renderStart, suggestCommands } from "../lib/commands.ts";
const [flag, typed] = process.argv.slice(2);
if (flag === "--suggest") {
  const meant = suggestCommands(typed ?? "");
  if (meant.length) console.log(meant.map((name) => `nrv ${name}`).join(", "));
} else console.log(flag === "--start" ? renderStart() : renderHelp());
