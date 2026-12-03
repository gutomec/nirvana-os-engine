#!/usr/bin/env bun
// schema.ts — `nrv schema`: the JSON Schema of a manifest, for an editor or an app to check against.
//
//   nrv schema <squad|business|mind-clone|capability|workflow|dna|pack> [--path]
//
// Prints the schema the engine ships in _shared/schemas/ (generated from the
// validators that run, by scripts/gen-json-schemas.ts, where one is generated);
// --path prints where the file is instead. The admission gate (`nrv validate`)
// checks more than any schema says: these are for writing, the gate decides.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, parseArgs } from "../lib/bun-helpers.ts";

const FILES: Record<string, string> = {
  squad: "squad.schema.json",
  business: "business.schema.json",
  "mind-clone": "mind-clone.schema.json",
  capability: "capability.schema.json",
  workflow: "workflow.schema.json",
  dna: "dna.schema.json",
  pack: "pack.schema.json",
};

const { positional, flags } = parseArgs();
const kind = positional[0] === "clone" ? "mind-clone" : positional[0];
if (!kind || !(kind in FILES)) {
  console.error(`usage: nrv schema <${Object.keys(FILES).join("|")}> [--path]`);
  process.exit(kind ? EXIT.INVALID_ARGS : EXIT.OK);
}
const file = path.join(import.meta.dir, "..", "schemas", FILES[kind]!);
if (flags.path) {
  console.log(file);
  process.exit(EXIT.OK);
}
try {
  const text = fs.readFileSync(file, "utf8");
  JSON.parse(text);
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
} catch (e) {
  console.error(`schema: ${file} cannot be read: ${(e as Error).message}`);
  process.exit(EXIT.FAILURES);
}
