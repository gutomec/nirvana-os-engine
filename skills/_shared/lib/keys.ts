/**
 * keys.ts — the keys of the services a person's squads use (`nrv keys`).
 *
 * They live in ~/.nirvana/keys.json, readable by the person alone: one set for
 * every project and, for a project with its own (a client's token), one under
 * that project's folder. The project never holds them, so a key does not travel
 * with a repository, and a project somebody else made brings none.
 *
 * own-settings.js puts the ones in force in the environment of every engine
 * program. A third set, `decisions`, is for the engine's own calls to the
 * decision models and reaches no program. Names are listed; a value is never
 * printed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { keyNameError, keysFile, projectKey, readJson } from "./own-settings.js";

type Entries = Record<string, string>;
interface KeysFile { global?: Entries; projects?: Record<string, Entries>; decisions?: Entries }

/** Whose the key is: every project's, one project's (its folder), or the decision models'. */
export type KeyPlace = "global" | "decisions" | { project: string };

export class KeysError extends Error {}

const read = (env: NodeJS.ProcessEnv): KeysFile => readJson(keysFile(env)) as KeysFile;

function write(data: KeysFile, env: NodeJS.ProcessEnv): void {
  const file = keysFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, file);
}

function entriesOf(data: KeysFile, place: KeyPlace): Entries {
  if (typeof place === "string") return (data[place] ??= {});
  return ((data.projects ??= {})[projectKey(place.project)] ??= {});
}

export interface KeyName { name: string; scope: "project" | "global" | "decisions" }

/** The names kept: a project's own first when `projectRoot` is given, then the others, each sorted. */
export function listKeys(projectRoot: string | null, env: NodeJS.ProcessEnv = process.env): KeyName[] {
  const data = read(env);
  const names = (scope: KeyName["scope"], place: KeyPlace) => Object.keys(entriesOf(data, place)).sort().map((name) => ({ name, scope }));
  return [...(projectRoot ? names("project", { project: projectRoot }) : []), ...names("global", "global"), ...names("decisions", "decisions")];
}

export function setKey(name: string, value: string, place: KeyPlace, env: NodeJS.ProcessEnv = process.env): void {
  const why = keyNameError(name);
  if (why) throw new KeysError(`${name}: ${why}`);
  const text = value.trim();
  if (!text) throw new KeysError(`${name}: the value is empty`);
  if (/[\r\n\0]/.test(text)) throw new KeysError(`${name}: the value takes one line`);
  const data = read(env);
  entriesOf(data, place)[name] = text;
  write(data, env);
}

/** False when it was not there. */
export function removeKey(name: string, place: KeyPlace, env: NodeJS.ProcessEnv = process.env): boolean {
  const data = read(env);
  const entries = entriesOf(data, place);
  if (!Object.hasOwn(entries, name)) return false;
  delete entries[name];
  if (typeof place === "object" && !Object.keys(entries).length) delete data.projects![projectKey(place.project)];
  write(data, env);
  return true;
}
