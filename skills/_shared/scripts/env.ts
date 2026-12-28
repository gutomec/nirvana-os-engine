#!/usr/bin/env bun
/**
 * env.ts — `nrv env`: a project's environment files (`.env`, `.env.local`…),
 * for an agent that may write them and never sees what they hold.
 *
 * A project's Claude Code settings refuse reading `.env*` (claude-deny-rules.ts),
 * and Claude Code applies a Read refusal to its Write and Edit tools too, so an
 * agent asked for a `.env.local` could not even create one. This command creates
 * the file, adds names and says which are filled, and prints no value, whatever
 * it finds.
 *
 * Usage:
 *   nrv env names [<file>]                      # the names, and which are empty (default: .env.local, else .env)
 *   nrv env set <file> <NAME[=value]>… [--replace]
 *       NAME        added empty; one that is there already stays as it is
 *       NAME=value  written; a value already there is changed only with --replace
 *
 * Exit codes: 0 ok · 1 something was refused or not found · 4 invalid arguments
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface EnvName {
  name: string;
  filled: boolean;
  /** Its lines in the file: a value in quotes may take several. */
  from: number;
  to: number;
}

const VAR = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/** The variables of a dotenv text. A line inside a quoted value is part of the value, even one that looks like `NAME=`. */
export function envNames(text: string): EnvName[] {
  const lines = text.split(/\r?\n/);
  const found: EnvName[] = [];
  for (let at = 0; at < lines.length; at++) {
    const match = VAR.exec(lines[at]!);
    if (!match) continue;
    const from = at;
    const value = match[2]!.trim();
    const quote = /^["'`]/.exec(value)?.[0];
    if (quote && !value.slice(1).includes(quote)) {
      const end = lines.findIndex((line, index) => index > at && line.includes(quote));
      if (end > 0) at = end;
    }
    found.push({ name: match[1]!, filled: at > from || !/^(?:|""|''|``|#.*)$/.test(value.replace(/\s+#.*$/, "")), from, to: at });
  }
  return found;
}

/** A value as both a shell and a dotenv reader take it, or null when no quoting serves both. */
export function envValue(value: string): string | null {
  if (/[\r\n]/.test(value)) return null;
  if (/^[A-Za-z0-9_./:@%+,=-]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return /["$`\\]/.test(value) ? null : `"${value}"`;
}

const isEnvFile = (file: string) => /^\.env(?:\.[A-Za-z0-9_.-]+)?$/.test(path.basename(file));
const state = (item: EnvName) => `${item.name}: ${item.filled ? "has a value" : "empty"}`;

function fail(message: string, code: number): never {
  console.error(message);
  process.exit(code);
}

function names(file: string | undefined): void {
  const chosen = file ?? [".env.local", ".env"].find((name) => fs.existsSync(name));
  if (!chosen) fail("no .env.local or .env in this folder", 1);
  if (!isEnvFile(chosen)) fail(`not an environment file: ${chosen}`, 4);
  if (!fs.existsSync(chosen)) fail(`not found: ${chosen}`, 1);
  const found = envNames(fs.readFileSync(chosen, "utf8"));
  console.log(`${chosen}: ${found.length} variable(s)`);
  for (const item of found) console.log(`  ${state(item)}`);
  console.log(`A command uses the values without showing them: set -a; . ${JSON.stringify(chosen.includes("/") ? chosen : `./${chosen}`)}; set +a; <command>`);
}

function set(file: string | undefined, asked: string[], replace: boolean): void {
  if (!file || !asked.length) fail("usage: nrv env set <file> <NAME[=value]>… [--replace]", 4);
  if (!isEnvFile(file)) fail(`not an environment file: ${file}`, 4);
  const wanted = asked.map((word) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:=([\s\S]*))?$/.exec(word);
    // The word may be a value given by mistake: it is not repeated.
    if (!match) fail("each variable is NAME or NAME=value, with letters, digits and _ in the name", 4);
    const value = match[2] === undefined ? undefined : envValue(match[2]);
    if (value === null) fail(`the value of ${match[1]} has quotes or line breaks no form of the file takes: leave it empty for the person to fill`, 4);
    return { name: match[1]!, value };
  });
  const made = !fs.existsSync(file);
  let text = made ? "" : fs.readFileSync(file, "utf8");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const kept: string[] = [];
  for (const { name, value } of wanted) {
    const there = envNames(text).find((item) => item.name === name);
    if (there && (value === undefined || (there.filled && !replace))) {
      if (value !== undefined) kept.push(name);
      continue;
    }
    const line = `${name}=${value ?? ""}`;
    if (there) {
      const lines = text.split(/\r?\n/);
      const exported = /^\s*export\s/.test(lines[there.from]!) ? "export " : "";
      lines.splice(there.from, there.to - there.from + 1, exported + line);
      text = lines.join(eol);
    } else {
      text += `${text && !text.endsWith("\n") ? eol : ""}${line}${eol}`;
    }
  }
  if (made) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  } else {
    // In place: its permissions and a link to it stay.
    fs.writeFileSync(file, text);
  }
  const after = envNames(text);
  console.log(`${made ? "created" : "updated"} ${path.resolve(file)}`);
  for (const { name } of wanted) console.log(`  ${state(after.find((item) => item.name === name)!)}`);
  if (kept.length) fail(`${kept.join(", ")} already had a value, which stays: change it only when the person asked, with --replace`, 1);
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  const words = rest.filter((word) => word !== "--replace");
  if (verb === "names") names(words[0]);
  else if (verb === "set") set(words[0], words.slice(1), rest.includes("--replace"));
  else {
    console.log("nrv env names [<file>]                          the names in an environment file, and which are empty\nnrv env set <file> <NAME[=value]>… [--replace]   create the file or add names; no value is ever printed");
    process.exit(verb && !["help", "--help", "-h"].includes(verb) ? 4 : 0);
  }
}
