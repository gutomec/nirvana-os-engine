/**
 * move-env.ts — what older versions read from a `.env`, taken to its place once.
 *
 * Until 0.19.78 the engine read settings and keys from the project's
 * `.env.local` and `.env` and from three files of the person's. It reads none
 * of them now (own-settings.js says where each thing lives), and boot.ts calls
 * this when one of those files has a value nobody looked at yet:
 *
 *   - a setting goes to config.yaml, of the project or of the person;
 *   - a key a squad here declares goes to keys.json (keys.ts), under the
 *     project, and the ones the decision models use to a set of their own;
 *   - the rest stays where it is: a project's own programs read it there.
 *
 * What the destination already holds wins. The `.env` is never changed, and the
 * names looked at, never the values, are kept in ~/.nirvana/env-moved.json.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { declaredEnvNames, RUNTIME_AUTH_ENV } from "./child-env.ts";
import { KEY_ENV } from "./decision-model.ts";
import { expandPath } from "./env-path.js";
import { withLock } from "./file-lock.ts";
import { listKeys, setKey } from "./keys.ts";
import { envNamesIn, hasOldEnv, keyNameError, LIBRARY, movedFile, oldEnvFiles, readJson } from "./own-settings.js";
import { manifestChoice } from "./project-root.js";
import {
  editSettingInFile, globalConfigPath, projectConfigPath, projectManifestPath, readSettingEnv, resolveSetting, setSetting, SETTINGS_SCHEMA,
  type SettingValue,
} from "./settings.ts";

const DECISION = new Set(Object.values(KEY_ENV).flat());
const TYPESAFE = "TYPESAFE_API_KEY";
const RULE = /^(?:NOT_)?USE_[A-Z0-9_]+$/;
const SIGN_IN = new Set(Object.values(RUNTIME_AUTH_ENV).flat());

/** `NAME=value`, `export NAME="value"`: a comment after an unquoted value is not part of it. */
function valuesOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const raw = match[2]!;
    const quoted = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(raw);
    out[match[1]!] = quoted ? quoted[2]! : raw.replace(/\s+#.*$/, "");
  }
  return out;
}

interface Place { projectRoot: string | null; config: string }
interface Moved { settings: string[]; manifest: string[]; keys: string[]; left: string[] }

/** Stores a setting unless the file already has the key. */
function store(key: string, value: SettingValue, place: Place): boolean {
  const scope = place.projectRoot ? "project" : "global";
  const there = resolveSetting(key, { env: {}, enginePath: null, projectRoot: null, globalPath: place.config });
  if (there.source === "global") return false;
  return editSettingInFile(place.config, key, value, scope).changed;
}

function folder(raw: string, values: Record<string, string>, base: string): string | null {
  const full = expandPath(raw, { ...values, ...process.env });
  if (full) return full;
  return raw.includes("$") ? null : path.resolve(base, raw);
}

function moveFile(file: string, names: string[], place: Place, isRuntime: (name: string) => boolean): Moved {
  const values = valuesOf(fs.readFileSync(file, "utf8"));
  const moved: Moved = { settings: [], manifest: [], keys: [], left: [] };
  const base = path.dirname(file);
  let declared: Set<string> | null = null;
  for (const name of names) {
    const raw = values[name];
    if (!raw) continue;
    try {
      // The person's three files were read for these alone; the rest of ~/.env is theirs.
      if (!place.projectRoot && name !== "LLM_CASCADE" && !DECISION.has(name) && !RULE.test(name)) continue;
      if (RULE.test(name)) {
        if (isRuntime(name.replace(/^(?:NOT_)?USE_/, "")) && store(`runtime_rules.${name.toLowerCase()}`, raw, place)) moved.settings.push(name);
        continue;
      }
      if (name === "NIRVANA_SCOPE") {
        // The scope in force from the project's folder, unless the manifest holds a choice. "global" is
        // no choice, there or here: older versions of `nrv init` wrote it in both files unasked.
        const mode = raw.toLowerCase();
        if (!place.projectRoot || (mode !== "project" && mode !== "merge")) continue;
        const own = manifestChoice(place.projectRoot, "scope");
        if (own) { if (own !== mode) moved.left.push(name); continue; }
        setSetting("library.scope", mode, { scope: "project", projectRoot: place.projectRoot, ignoreEnv: true });
        moved.manifest.push(name);
        continue;
      }
      if (name === "NIRVANA_HOME") {
        const home = folder(raw, values, base);
        if (!home) { moved.left.push(name); continue; }
        const inside = { squads_dir: ["squads"], businesses_dir: ["businesses"], mind_clones_dir: ["businesses", "_library", "dna"] };
        const stored = Object.entries(inside).filter(([key, parts]) => !values[LIBRARY[key as keyof typeof inside].variable] && store(`library.${key}`, path.join(home, ...parts), place));
        if (stored.length) moved.settings.push(name);
        continue;
      }
      const spec = SETTINGS_SCHEMA.find((item) => item.env === name || item.envAliases?.includes(name));
      if (spec) {
        const isFolder = Object.entries(LIBRARY).some(([key, item]) => "folder" in item && spec.key === `library.${key}`);
        const read = isFolder ? folder(raw, values, base) : readSettingEnv(spec, { [name]: raw })?.value ?? null;
        if (read === null) moved.left.push(name);
        else if (store(spec.key, read, place)) moved.settings.push(name);
        continue;
      }
      const forDecisions = name === TYPESAFE || !place.projectRoot;
      if (!forDecisions) {
        declared ??= new Set(declaredEnvNames({ env: { ...process.env, HOME: os.homedir(), NIRVANA_PROJECT_ROOT: place.projectRoot! } }));
        if (!declared.has(name) || (SIGN_IN.has(name) && !/(?:KEY|TOKEN)$/.test(name))) {
          // A program's own sign-in changes the account it runs on: with no squad that asks for it, the person says so.
          if (SIGN_IN.has(name) || /^NIRVANA_/.test(name)) moved.left.push(name);
          continue;
        }
        if (keyNameError(name)) { moved.left.push(name); continue; }
      }
      const scope = forDecisions ? "decisions" : "project";
      if (listKeys(place.projectRoot).some((key) => key.name === name && key.scope === scope)) continue;
      setKey(name, raw, forDecisions ? "decisions" : { project: place.projectRoot! });
      moved.keys.push(name);
    } catch { moved.left.push(name); }
  }
  return moved;
}

const tilde = (file: string): string => (file.startsWith(os.homedir() + path.sep) ? `~${file.slice(os.homedir().length)}` : file);

/** Looks once at each value the old files hold (`only`: those of one project); one line on stderr per file that had something of ours. */
export async function moveOldEnv(only?: string): Promise<void> {
  if (!hasOldEnv({ only })) return;
  const { isRuntimeSuffix } = await import("../../harness/lib/runtime-rules.ts");
  const record = movedFile();
  fs.mkdirSync(path.dirname(record), { recursive: true });
  const lines: string[] = [];
  withLock(record, () => {
    const seen = readJson(record) as Record<string, string[]>;
    const { projectRoot, project, everywhere } = oldEnvFiles({ only });
    for (const file of [...project, ...everywhere]) {
      let names: string[];
      try { names = envNamesIn(fs.readFileSync(file, "utf8")); } catch { continue; }
      const known = new Set(Array.isArray(seen[file]) ? seen[file] : []);
      const unseen = [...new Set(names)].filter((name) => !known.has(name));
      if (!unseen.length) continue;
      const root = project.includes(file) ? projectRoot : null;
      const place: Place = { projectRoot: root, config: root ? projectConfigPath(root) : globalConfigPath() };
      const moved = moveFile(file, unseen, place, isRuntimeSuffix);
      seen[file] = [...known, ...unseen];
      const parts = [
        moved.settings.length ? `${moved.settings.join(", ")} now in ${tilde(place.config)}` : "",
        moved.manifest.length ? `${moved.manifest.join(", ")} now in ${tilde(projectManifestPath(root!))}` : "",
        moved.keys.length ? `${moved.keys.join(", ")} now with nrv keys` : "",
        moved.left.length ? `not moved: ${moved.left.join(", ")}` : "",
      ].filter(Boolean);
      if (parts.length) lines.push(`nirvana: ${tilde(file)} is not read any more and was not changed: ${parts.join("; ")}`);
    }
    // Written last: a move that stopped halfway is done again, and what it stored already wins.
    const temporary = `${record}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(seen, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, record);
  });
  for (const line of lines) console.error(line);
}
