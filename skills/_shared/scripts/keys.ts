#!/usr/bin/env bun
// keys.ts — `nrv keys list|set|unset`: the keys of the services the person's
// squads use (_shared/lib/keys.ts). They live in ~/.nirvana/keys.json, readable
// by the person alone, and reach every run; a project may have its own value.
//
//   nrv keys list [--json]                          the names, and where each applies
//   nrv keys set <NAME> [--project | --decisions]   the value is typed (not shown) or comes from stdin
//   nrv keys unset <NAME> [--project | --decisions]
//
// Without a flag a key is for every project. --decisions keeps it for the
// decision models alone, and no AI program or squad receives it; that is where
// TYPESAFE_API_KEY always goes. A value is never an argument (the
// shell's history and the process list keep those) and is never printed.
//
// Exit: 0 ok · 1 the key was not there · 4 invalid arguments, name or value.

import { readFileSync } from "node:fs";
import { KeysError, listKeys, removeKey, setKey, type KeyPlace } from "../lib/keys.ts";
import { resolveProjectRoot } from "../lib/project-root.js";

const USAGE = [
  "usage:",
  "  nrv keys list [--json]                          the names of the keys kept, never the values",
  "  nrv keys set <NAME> [--project | --decisions]   type the value, or send it: some-command | nrv keys set <NAME>",
  "  nrv keys unset <NAME> [--project | --decisions]",
  "",
  "  Without a flag the key is for every project. With --project it is for the project of this folder.",
  "  With --decisions only the decision models use it (nrv decide status): no AI program or squad receives it.",
].join("\n");

function fail(message: string): never { console.error(`nrv keys: ${message}`); process.exit(4); }

/** One line from the keyboard, with nothing shown. */
async function typed(name: string): Promise<string> {
  process.stderr.write(`Value of ${name} (it is not shown): `);
  process.stdin.setRawMode(true);
  let text = "";
  try {
    for await (const chunk of process.stdin) {
      for (const char of String(chunk)) {
        if (char === "\r" || char === "\n") return text;
        if (char === "\u0003") { process.stderr.write("\n"); process.exit(130); }
        text = char === "\u007f" || char === "\b" ? text.slice(0, -1) : text + char;
      }
    }
    return text;
  } finally {
    process.stdin.setRawMode(false);
    process.stderr.write("\n");
  }
}

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((word) => word.startsWith("--")));
const [verb = "list", name, extra] = argv.filter((word) => !word.startsWith("--"));
const unknown = [...flags].find((flag) => !["--json", "--project", "--global", "--decisions", "--help"].includes(flag));
if (unknown) fail(`unknown option ${unknown}\n${USAGE}`);
if (["--project", "--global", "--decisions"].filter((flag) => flags.has(flag)).length > 1) fail("choose one of --project, --global and --decisions");
if (flags.has("--help") || verb === "help") { console.log(USAGE); process.exit(0); }

const here = resolveProjectRoot({ cwd: process.cwd() });
if (flags.has("--project") && !here) fail("this folder is not in a Nirvana project (nrv init makes it one)");
const place: KeyPlace = flags.has("--project") ? { project: here! }
  : flags.has("--decisions") || (name === "TYPESAFE_API_KEY" && !flags.has("--global")) ? "decisions" : "global";
const WORDS = { project: "this project", global: "every project", decisions: "the decision models alone" };
const scope = typeof place === "object" ? "project" : place;
const where = WORDS[scope];

if (verb === "list") {
  const chosen = ["--project", "--global", "--decisions"].some((flag) => flags.has(flag));
  const keys = listKeys(here).filter((key) => !chosen || key.scope === scope);
  if (flags.has("--json")) console.log(JSON.stringify(keys, null, 2));
  else if (!keys.length) console.log("no key kept here · nrv keys set <NAME>");
  else for (const key of keys) console.log(`${key.name}  (${WORDS[key.scope]})`);
} else if (verb === "set" || verb === "unset") {
  if (!name) fail(`which key?\n${USAGE}`);
  if (extra || name.includes("=")) fail("the value is not written in the command: type it when asked, or send it through stdin");
  try {
    if (verb === "set") {
      setKey(name, process.stdin.isTTY ? await typed(name) : readFileSync(0, "utf8"), place);
      console.log(`${name} kept for ${where}`);
    } else if (removeKey(name, place)) console.log(`${name} removed from ${where}`);
    else { console.error(`nrv keys: ${name} is not kept for ${where}`); process.exit(1); }
  } catch (error) {
    if (error instanceof KeysError) fail(error.message);
    throw error;
  }
} else fail(`unknown command: ${verb}\n${USAGE}`);
process.exit(0);
