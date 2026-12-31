#!/usr/bin/env bun
/**
 * check-engine-bun.ts — every start of an engine program carries ENGINE_BUN_ARGS.
 *
 * An engine program runs in the person's folder, where Bun on its own would
 * take settings from files the engine did not write (skills/_shared/lib/engine-bun.js).
 * One start without the arguments is enough to lose that, and nothing would show
 * it, so each place that names Bun is read here.
 *
 *   bun scripts/check-engine-bun.ts      exit 0: all of them · 1: lists the others
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

/** Bun started for something other than an engine program, and why. */
const NOT_THE_ENGINE: Record<string, string> = {
  "skills/_shared/lib/npx-shim.ts": "the npx of a squad's program",
  "skills/_shared/lib/squad-env.ts": "installs a squad's packages, and names Bun to its npx",
  "skills/harness/lib/program-checks.ts": "runs the program the person asked for, as they will",
};

/** Bun as a command: its path here, its name, or the variables that hold either. */
const BUN = /process\.execPath|\bBUN_BIN\b|\bNIRVANA_(?:SERVE_)?BUN\b|(?:spawn|spawnSync|runCmd|run)\(\s*["']bun["']|\[\s*["']bun["']|(?<!\.)\bexec\(`(?:bun\b|\$\{)|command: `(?:"?\$\{|bun )/;
const GUARDED = /ENGINE_BUN_ARGS|engineBunCommand|\$\{BUN\}/;
/** Lines that name Bun without starting a program with it. */
const HARMLESS = /^\s*(?:\/\/|\*|\/\*)|^\s*import |^export const BUN_BIN|"(?:add|install|test)"|\bexistsSync\(|\bfor \(const p of|\bcommand: path\.resolve|const (?:BUN|bun|runner|scripts?) = |^\s*(?:console|log|say)\b|\bbun: process\.execPath,?$|\(bun: string = process\.execPath\)|bin: process\.env\.NIRVANA_SERVE_BUN/;

const problems: string[] = [];
const seen: string[] = [];

function read(file: string): void {
  const name = path.relative(ROOT, file).split(path.sep).join("/");
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (!BUN.test(line) || HARMLESS.test(line)) return;
    seen.push(name);
    // The arguments may be on a line near, where the call is written over several.
    if (GUARDED.test(lines.slice(Math.max(0, index - 3), index + 2).join("\n"))) return;
    if (NOT_THE_ENGINE[name]) return;
    problems.push(`${name}:${index + 1}: ${line.trim().slice(0, 140)}`);
  });
}

function walk(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "tests" || entry.name === "evals") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(?:ts|js|mjs)$/.test(entry.name)) read(full);
    else if (entry.name.endsWith(".cmd") && /^\s*bun "%~dp0/m.test(fs.readFileSync(full, "utf8"))) problems.push(`${path.relative(ROOT, full)}: bun without the engine's arguments`);
  }
}

walk(path.join(ROOT, "skills"));
read(path.join(ROOT, "scripts", "install.ts"));
for (const launcher of ["bin/nrv", "bin/nrv-hermes"]) {
  for (const [index, line] of fs.readFileSync(path.join(ROOT, launcher), "utf8").split("\n").entries()) {
    if (/^\s*#/.test(line) || !/(?:"\$BUN_BIN"|\bbun) "\$/.test(line)) continue;
    problems.push(`${launcher}:${index + 1}: ${line.trim().slice(0, 140)}`);
  }
}
for (const name of Object.keys(NOT_THE_ENGINE)) {
  if (!seen.includes(name)) problems.push(`${name}: no longer starts Bun; take it out of NOT_THE_ENGINE`);
}

if (problems.length) {
  console.error(`An engine program starts without ENGINE_BUN_ARGS (skills/_shared/lib/engine-bun.js):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Engine starts OK — ${seen.length} places start Bun, each as engine-bun.js says.`);
