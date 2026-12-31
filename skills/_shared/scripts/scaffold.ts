#!/usr/bin/env bun
// scaffold.ts — `nrv scaffold`: a new squad or business the admission gate accepts, to fill in.
//
//   nrv scaffold squad <slug> --description "<what it delivers>" [--project | --global] [--force] [--json]
//   nrv scaffold business <slug> --description "<what it does>" [--template solo|agency|council|conglomerate] [--project | --global] [--force] [--json]
//
// The squad comes from squads/scripts/init-squad.ts and the business from
// businesses/scripts/init-business.ts, the scaffolders the creation guides
// already use; this command only decides where it goes (the scope's library:
// the project's `.nirvana/` with --project, the computer's with --global) and
// says what it wrote. The description may come in NIRVANA_SCAFFOLD_DESCRIPTION
// instead of --description, for a caller (an app) that must not put free text
// on a command line a shell reads. A mind-clone has no blank skeleton the gate admits: it
// is made from source material by its creation pipeline, so it is refused
// here with the way to make one.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { EXIT, parseArgs } from "../lib/bun-helpers.ts";
import { creationRefusal } from "../lib/dispatch-depth.ts";
import { resolveScope, writeDir, type ScopeMode } from "../lib/scope.ts";
import { ENGINE_BUN_ARGS } from "../lib/engine-bun.js";

const USAGE = [
  'usage: nrv scaffold squad <slug> --description "<what it delivers>" [--project | --global] [--force] [--json]',
  '       nrv scaffold business <slug> --description "<what it does>" [--template solo|agency|council|conglomerate] [--project | --global] [--force] [--json]',
  "",
  "Writes a skeleton the admission gate accepts, in this project's library with --project, in the computer's with --global,",
  "else where the scope says. Then fill it in and run `nrv validate <kind> <path>`.",
].join("\n");
const SLUG_RE = /^[a-z][a-z0-9-]{1,60}[a-z0-9]$/;
const TEMPLATES = ["solo", "agency", "council", "conglomerate"];

const { positional, flags } = parseArgs();
const [kind, slug] = positional;
const json = Boolean(flags.json);
const fail = (line: string, code: number = EXIT.INVALID_ARGS): never => {
  if (json) console.log(JSON.stringify({ ok: false, error: line }));
  else console.error(line);
  process.exit(code);
};

if (flags.help || flags.h || !kind) { console.log(USAGE); process.exit(kind ? EXIT.OK : EXIT.INVALID_ARGS); }
if (kind === "mind-clone" || kind === "clone") {
  fail("scaffold: a mind-clone is made from source material (books, talks, interviews) by its creation pipeline; a blank one would not pass the gate, which never invents a source. Ask your agent: \"use Nirvana to create a mind-clone of <person> from <sources>\".");
}
if (kind !== "squad" && kind !== "business") fail(USAGE);
if (!slug || !SLUG_RE.test(slug)) fail("scaffold: the slug is kebab-case: lowercase letters, digits and dashes, 3 to 62 characters, starting with a letter");
const refused = creationRefusal(kind);
if (refused) fail(refused, EXIT.FAILURES);
const description = (typeof flags.description === "string" ? flags.description : process.env.NIRVANA_SCAFFOLD_DESCRIPTION ?? "").trim();
if (description.length < 20) fail("scaffold: --description says what it delivers, in at least 20 characters");
if (flags.project && flags.global) fail("scaffold: --project or --global, not both");
const template = typeof flags.template === "string" ? flags.template : "solo";
if (kind === "business" && !TEMPLATES.includes(template)) fail(`scaffold: --template is one of ${TEMPLATES.join(", ")}`);

const mode: ScopeMode | undefined = flags.project ? "project" : flags.global ? "global" : undefined;
let scope;
try { scope = resolveScope(mode ? { explicitMode: mode } : {}); } catch (e) { fail(`scaffold: ${(e as Error).message}`); }
const root = writeDir(scope!, kind === "squad" ? "squads" : "businesses");
const target = path.join(root, slug);
if (fs.existsSync(target) && !flags.force) fail(`scaffold: ${target} already exists; --force writes over its manifest`);

// The scaffolders of this engine, beside this script.
const SKILLS = path.resolve(import.meta.dir, "..", "..");
const scopeArgs = ["--scope", scope!.mode === "merge" ? "project" : scope!.mode];
const script = kind === "squad"
  ? [path.join(SKILLS, "squads", "scripts", "init-squad.ts"), target, "--name", slug, "--description", description, ...(flags.force ? ["--force"] : [])]
  : [path.join(SKILLS, "businesses", "scripts", "init-business.ts"), slug, "--non-interactive", "--template", template, "--description", description, ...(flags.force ? ["--force"] : []), ...scopeArgs];
fs.mkdirSync(root, { recursive: true });
const childEnv: NodeJS.ProcessEnv = { ...process.env, NIRVANA_SCOPE_QUIET: "1" };
delete childEnv.NIRVANA_SCAFFOLD_DESCRIPTION;
const r = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, ...script], { encoding: "utf8", windowsHide: true, env: childEnv });
const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
if (r.status !== 0 || !fs.existsSync(target)) fail(`scaffold: the ${kind} could not be written:\n${output.trim()}`, EXIT.FAILURES);

const files: string[] = [];
const walk = (dir: string) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else files.push(path.relative(target, full).split(path.sep).join("/"));
  }
};
walk(target);
files.sort();
const gate = /verify: \S+ \S+ — (\d+) error\(s\), (\d+) warning\(s\)/.exec(output);
const result = {
  ok: true, kind, slug, path: target, scope: scope!.mode, files,
  ...(gate ? { gate: { errors: Number(gate[1]), warnings: Number(gate[2]) } } : {}),
  next: `nrv validate ${kind} ${target}`,
};
if (json) console.log(JSON.stringify(result));
else {
  console.log(`Wrote the ${kind} ${slug} in ${target}:`);
  for (const file of files) console.log(`  ${file}`);
  if (gate) console.log(`Admission gate: ${gate[1]} error(s), ${gate[2]} warning(s).`);
  console.log(`Fill it in, then: ${result.next}`);
}
process.exit(EXIT.OK);
