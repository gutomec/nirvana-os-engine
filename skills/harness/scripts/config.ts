#!/usr/bin/env bun
// config.ts — `nrv config list|get|set|unset|explain`: the operational
// settings of the engine (_shared/lib/settings-schema.ts), resolved by
// _shared/lib/settings.ts with one precedence: environment variable >
// <project>/.nirvana/config.yaml > ~/.nirvana/config.yaml > the engine's
// skills/harness/config.yaml > the schema default.
//
//   nrv config list [<words>] [--changed] [--json]     every key, or those with the words: effective value, origin, default
//   nrv config get <key> [--json]                     the effective value (the whole resolution with --json)
//   nrv config set <key> <value> [--global|--project]
//   nrv config unset <key> [--global|--project]
//   nrv config explain <key> [--json]                 description, default, scopes, variable, effective value
//
// `set` and `unset` default to --project inside a Nirvana project (a `.nirvana/`
// directory in the cwd or an ancestor, or NIRVANA_PROJECT_ROOT), else --global.
// A value the schema refuses, a scope the key does not accept, and a key pinned
// by a variable in this shell are refusals with the reason. Every write audits
// `x_settings_changed { key, scope, path, from, to }`.
//
// Exit: 0 ok · 1 a config file could not be read · 4 invalid arguments, key,
// value or scope, or the key is pinned by the environment.

import { createRequire } from "node:module";
import * as os from "node:os";
import {
  defaultWriteScope, requireSpec, resolveAllSettings, RUNTIME_RULES, resolveSetting, setSetting, settingInfo, SettingsError, unsetSetting,
  type ResolvedSetting, type SettingScope, type SettingValue,
} from "../../_shared/lib/settings.ts";
import { followSettingChange } from "../../_shared/lib/project-contract.ts";
import { isRuntimeSuffix, runtimeSuffixes } from "../lib/runtime-rules.ts";
import { filterWords, matchesWords } from "../../_shared/lib/list-filter.ts";

const EXIT = { ok: 0, failure: 1, invalid: 4 } as const;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((argument) => argument.startsWith("--")));
const positional = argv.filter((argument) => !argument.startsWith("--"));
// `--help` is a flag, so it was stripped out of `positional` and the command
// fell through to "list": asking for help printed the whole settings table and
// never the usage. Recognised here rather than in the switch, because by the
// time the switch runs the flag is gone.
const command = flags.has("--help") ? "help" : (positional[0] ?? "list");
const json = flags.has("--json");

function usage(code: number): never {
  console.error([
    "usage:",
    "  nrv config list [<words>] [--changed] [--json]   every key: effective value, source, default",
    "                                                  words: only the ones about them, with what each does",
    "                                                  --changed: only the ones that differ from the default",
    "  nrv config get <key> [--json]                   the effective value",
    "  nrv config set <key> <value> [--global|--project]",
    "  nrv config unset <key> [--global|--project]",
    "  nrv config explain <key> [--json]               description, default, scopes, variable, effective value",
    "",
    "  precedence: environment variable > <project>/.nirvana/config.yaml > ~/.nirvana/config.yaml > engine > default",
    "  set/unset write to the project when run inside one (.nirvana/ directory), otherwise to the global file.",
    "  exit: 0 ok · 1 unreadable config file · 4 invalid argument, key, value or scope, or key pinned by a variable",
  ].join("\n"));
  process.exit(code);
}

function tilde(file: string): string {
  const home = os.homedir();
  return file.startsWith(home) ? `~${file.slice(home.length)}` : file;
}

function sourceLabel(resolved: ResolvedSetting): string {
  switch (resolved.source) {
    case "env": return `env ${resolved.variable}=${resolved.raw}`;
    case "project": return `project ${tilde(resolved.path!)}`;
    case "global": return `global ${tilde(resolved.path!)}`;
    case "profile": return `profile ${resolved.profile}`;
    case "engine-default": return `engine ${tilde(resolved.path!)}`;
    default: return "default";
  }
}

const scopeWord = (scope: SettingScope): string => (scope === "project" ? "project" : "global");

function show(value: SettingValue | null): string {
  if (value === null) return "(absent)";
  return typeof value === "string" ? (value === "" ? '""' : value) : String(value);
}

/** The resolution plus the schema, for --json consumers (the Glance panel reads the same shape). */
function report(resolved: ResolvedSetting): Record<string, unknown> {
  return { ...settingInfo(requireSpec(resolved.key)), ...resolved };
}

function scopeFlag(): SettingScope | null {
  const global = flags.has("--global");
  const project = flags.has("--project");
  if (global && project) usage(EXIT.invalid);
  return global ? "global" : project ? "project" : null;
}

const audit = (event: string, payload: Record<string, unknown>): void => {
  try { createRequire(import.meta.url)("../lib/audit.js").emit(event, payload); }
  catch (error) { console.error(`warning: the audit event was not written (${(error as Error).message})`); }
};

function list(): number {
  const every = resolveAllSettings();
  const words = filterWords(positional.slice(1));
  const all = every.filter((resolved) => {
    const spec = requireSpec(resolved.key);
    return matchesWords(words, resolved.key, settingInfo(spec).description) && (!flags.has("--changed") || resolved.value !== spec.default);
  });
  if (json) { console.log(JSON.stringify(all.map(report), null, 2)); return EXIT.ok; }
  if (!all.length) {
    console.log(`no setting${words.length ? ` about: ${words.join(" ")}` : ""}${flags.has("--changed") ? " differs from its default" : ""} · nrv config list shows all ${every.length}`);
    return EXIT.ok;
  }
  const rows = all.map((resolved) => [resolved.key, show(resolved.value), sourceLabel(resolved), show(requireSpec(resolved.key).default)]);
  const header = ["key", "value", "source", "default"];
  const widths = header.slice(0, 3).map((title, index) => Math.max(title.length, ...rows.map((row) => row[index].length)));
  const line = (row: string[]) => `${row[0].padEnd(widths[0])}  ${row[1].padEnd(widths[1])}  ${row[2].padEnd(widths[2])}  ${row[3]}`;
  console.log(line(header));
  for (const row of rows) {
    console.log(line(row));
    if (words.length) console.log(`    ${settingInfo(requireSpec(row[0])).description}`);
  }
  // For the person, not for a script reading the table.
  if (!words.length) console.error(`\n${all.length} of ${every.length} settings · nrv config list <words>: the ones about them · --changed: what differs from the default · nrv config explain <key>`);
  return EXIT.ok;
}

function get(key: string): number {
  const resolved = resolveSetting(key);
  if (json) console.log(JSON.stringify(report(resolved), null, 2));
  else console.log(String(resolved.value));
  return EXIT.ok;
}

function explain(key: string): number {
  const spec = requireSpec(key);
  const resolved = resolveSetting(key);
  if (json) { console.log(JSON.stringify(report(resolved), null, 2)); return EXIT.ok; }
  const info = settingInfo(spec);
  const variable = info.env ? `${info.env}${info.envAliases.length ? ` (also ${info.envAliases.join(", ")})` : ""}` : "(none)";
  console.log([
    `${key} — ${info.description}`,
    `  type:      ${info.expects}`,
    `  default:   ${show(info.default)}`,
    `  scopes:    ${info.scopes.map(scopeWord).join(", ")}`,
    `  variable:  ${variable}`,
    `  effective: ${show(resolved.value)} (${sourceLabel(resolved)})`,
  ].join("\n"));
  return EXIT.ok;
}

/** After a write, the value in force may still come from a higher layer; say so. */
function reportEffective(key: string, scope: SettingScope): void {
  const effective = resolveSetting(key);
  if (effective.source !== scope) console.log(`effective value now: ${show(effective.value)} (${sourceLabel(effective)})`);
  if (key === "orchestrator.mode" && scope === "global") console.log("Claude Code, Codex and Antigravity follow it from their next session, in every project with no choice of its own. Any other runtime reads the project's AGENTS.md: run `nrv init .` there to bring it to this mode");
}

/** A rule for a program that does not exist would be kept and never followed. */
function checkProgram(key: string): void {
  const suffix = key.startsWith(`${RUNTIME_RULES}.`) ? key.slice(RUNTIME_RULES.length + 1).replace(/^(?:not_)?use_/, "") : "";
  if (suffix && !isRuntimeSuffix(suffix)) throw new SettingsError("unknown_key", `${key} names no AI program. The ones there are: ${runtimeSuffixes().join(", ")}`);
}

function set(key: string, value: string): number {
  checkProgram(key);
  const scope = scopeFlag() ?? defaultWriteScope().scope;
  const change = setSetting(key, value, { scope, audit });
  followSettingChange(change);
  if (change.changed) {
    const was = change.from === null ? "" : ` (was ${show(change.from)})`;
    console.log(`${key} = ${show(change.to)} written to ${tilde(change.path)} (${scopeWord(scope)})${was}`);
  } else {
    console.log(`${key} was already ${show(change.to)} in ${tilde(change.path)} (${scopeWord(scope)}); nothing changed`);
  }
  reportEffective(key, scope);
  return EXIT.ok;
}

function unset(key: string): number {
  const scope = scopeFlag() ?? defaultWriteScope().scope;
  const change = unsetSetting(key, { scope, audit });
  followSettingChange(change);
  if (change.changed) console.log(`${key} removed from ${tilde(change.path)} (${scopeWord(scope)}); was ${show(change.from)}`);
  else console.log(`${key} was not set in ${tilde(change.path)} (${scopeWord(scope)}); nothing changed`);
  reportEffective(key, scope);
  return EXIT.ok;
}

function main(): number {
  const key = positional[1];
  switch (command) {
    case "list": return list();
    case "get": if (!key) usage(EXIT.invalid); return get(key);
    case "explain": if (!key) usage(EXIT.invalid); return explain(key);
    case "set": if (!key || positional.length < 3) usage(EXIT.invalid); return set(key, positional[2]);
    case "unset": if (!key) usage(EXIT.invalid); return unset(key);
    case "help": case "-h": usage(EXIT.ok);
    default: usage(EXIT.invalid);
  }
}

try {
  process.exit(main());
} catch (error) {
  if (error instanceof SettingsError) {
    console.error(`nrv config: ${error.message}`);
    process.exit(error.code === "invalid_file" ? EXIT.failure : EXIT.invalid);
  }
  throw error;
}
