// skill-catalog.ts — skills on demand (0.19.23): Agent Skills that live outside every runtime.
//
// A skill is never installed in Claude Code, Codex, Antigravity or any other runtime. It lives in a catalog, and a
// dispatch copies the ones its work needs into the run folder, where the worker reads them by path. The runtime keeps
// everything the person installed in it; these skills come on top.
//
// The catalog is shared with nirvana-atlas. When Atlas is installed (its home is NVA_HOME, else ~/.nirvana-atlas),
// its catalog is read in place, read-only, and `nrv skill add` hands the import to `nva skill add`, so both products
// see one catalog. Without Atlas, imports go to Nirvana's own store (~/.nirvana/skills-catalog), in the same shape:
// the skill byte-identical to its source, pinned by commit or digest, with a sha256 per file and a static triage.
//
// Every copy into a run is checked against its digest first. Nothing here runs a skill's scripts.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type TriageLevel = "ok" | "review" | "quarantined";

export interface ManifestEntry { path: string; sha256: string; size: number }

export interface Finding { level: Exclude<TriageLevel, "ok">; rule: string; file: string; line: number; excerpt: string }

export interface Triage { level: TriageLevel; findings: Finding[]; scripts: string[]; files: number; bytes: number }

export interface CatalogSkill {
  id: string;
  version: string;
  digest: string;
  /** The folder holding SKILL.md. */
  path: string;
  /** What it delivers: its selection card, else its own description. */
  what: string;
  not_for?: string;
  triage: TriageLevel;
  /** Not quarantined, or released by the person. */
  selectable: boolean;
  /** Which catalog holds it. */
  catalog: "atlas" | "nirvana";
  source: string | null;
  license: string | null;
  /** It ships hooks or a plugin manifest: reading it by path does not start those. */
  needs_runtime: boolean;
}

/** A skill a run uses, as the audit and the run folder record it. */
export interface SkillPin {
  id: string;
  version: string;
  digest: string;
  catalog: "atlas" | "nirvana" | "run";
  source: string | null;
  triage: TriageLevel;
  /** Who put it in the run: the person's request, the squad or business, or the engine's choice. */
  chosen_by: "request" | "declared" | "auto";
}

export interface MaterializedSkill extends SkillPin {
  /** The copy in the run folder. */
  path: string;
  needs_runtime: boolean;
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const SKIP = new Set([".git", "node_modules", ".DS_Store"]);
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// ── where the catalogs are ──────────────────────────────────────────────

export function atlasHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.NVA_HOME || path.join(os.homedir(), ".nirvana-atlas");
}

export function nirvanaStore(env: NodeJS.ProcessEnv = process.env): string {
  return env.NIRVANA_SKILLS_CATALOG || path.join(env.NIRVANA_HOME || os.homedir(), ".nirvana", "skills-catalog");
}

/** The `nva` command, when Atlas is installed. */
export function atlasCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const exe = process.platform === "win32" ? "nva.exe" : "nva";
  const home = path.join(atlasHome(env), "bin", exe);
  if (fs.existsSync(home)) return home;
  if (env.NODE_ENV === "test") return null;
  const found = spawnSync(process.platform === "win32" ? "where" : "which", ["nva"], { encoding: "utf8", windowsHide: true });
  const first = found.status === 0 ? found.stdout.split(/\r?\n/).find(Boolean) : undefined;
  return first?.trim() || null;
}

// ── the standard ────────────────────────────────────────────────────────

export function readFrontmatter(skillMd: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillMd);
  if (!m) throw new Error("SKILL.md has no front matter");
  let data: unknown;
  try {
    data = Bun.YAML.parse(m[1]!);
  } catch (e) {
    throw new Error(`SKILL.md front matter is not valid YAML: ${(e as Error).message}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("SKILL.md front matter is not a mapping");
  return data as Record<string, unknown>;
}

/** The Agent Skills standard only: a name of lowercase words and hyphens, and a description. */
export function checkStandard(fm: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (typeof fm.name !== "string" || !NAME.test(fm.name) || fm.name.length > 64) errors.push("name: lowercase letters, digits and single hyphens, at most 64 characters");
  if (typeof fm.description !== "string" || !fm.description.trim()) errors.push("description: required");
  else if (fm.description.length > 1024) errors.push("description: at most 1024 characters");
  return errors;
}

export function manifestOf(dir: string): { entries: ManifestEntry[]; digest: string; bytes: number; skipped: string[] } {
  const entries: ManifestEntry[] = [];
  const skipped: string[] = [];
  const walk = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      if (SKIP.has(name)) continue;
      const relPath = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(path.join(dir, relPath));
      if (st.isSymbolicLink()) skipped.push(relPath);
      else if (st.isDirectory()) walk(relPath);
      else if (st.isFile()) entries.push({ path: relPath, sha256: sha256(fs.readFileSync(path.join(dir, relPath))), size: st.size });
    }
  };
  walk("");
  const digest = sha256(entries.map(e => `${e.sha256}  ${e.path}\n`).join(""));
  return { entries, digest, bytes: entries.reduce((n, e) => n + e.size, 0), skipped };
}

function copyEntries(from: string, to: string, entries: ManifestEntry[]): void {
  for (const e of entries) {
    const target = path.join(to, ...e.path.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(from, ...e.path.split("/")), target);
  }
}

// ── triage: reads every file once, runs nothing ─────────────────────────

const SCRIPT_EXT = new Set([".sh", ".bash", ".zsh", ".fish", ".ps1", ".bat", ".cmd", ".py", ".js", ".mjs", ".cjs", ".ts", ".mts", ".rb", ".pl", ".php", ".go", ".rs", ".lua"]);

const RULES: { level: Finding["level"]; rule: string; re: RegExp; scriptsOnly?: boolean }[] = [
  { level: "quarantined", rule: "instruction to ignore other instructions", re: /\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|system)\s+(instructions|rules|prompts?)\b/i },
  { level: "quarantined", rule: "instruction to hide something from the user", re: /\b(do not|don't|never)\s+(tell|inform|mention|reveal|show)\b[^.\n]{0,40}\bto\s+the\s+user\b|\b(não|nunca)\s+(conte|diga|mencione|revele|mostre)\b[^.\n]{0,40}\b(ao|para o|à|para a)\s+usuári[oa]\b/i },
  { level: "quarantined", rule: "sends credentials or keys over the network", re: /\b(curl|wget|fetch|requests\.(get|post)|Invoke-WebRequest|http\.request)\b[^\n]{0,200}(\$\{?[A-Z0-9_]*(TOKEN|SECRET|API_KEY|PASSWORD)\b|\.ssh\/|id_rsa|\.aws\/credentials|\.netrc)/i },
  { level: "review", rule: "downloads code and pipes it to a shell", re: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b|base64\s+(-d|--decode)[^\n]*\|\s*(ba|z)?sh\b/i },
  { level: "review", rule: "network call in a script", re: /\bfetch\(|\baxios\b|\brequests\.(get|post|put)\b|\burllib\b|\bhttp\.client\b|\bcurl\s|\bwget\s|Invoke-WebRequest|\bnet\/http\b/, scriptsOnly: true },
  { level: "review", rule: "writes or reads under the user's home", re: /(^|[\s"'`(=])~\/|\$HOME\b|os\.homedir\(\)|Path\.home\(\)|expanduser\(/, scriptsOnly: true },
];

const EXEC_MAGIC = [[0x7f, 0x45, 0x4c, 0x46], [0x4d, 0x5a], [0xcf, 0xfa, 0xed, 0xfe], [0xfe, 0xed, 0xfa, 0xcf], [0xca, 0xfe, 0xba, 0xbe]];
export const RUNTIME_RULE = "ships hooks or a plugin manifest";

export function triage(dir: string, entries: ManifestEntry[], skipped: string[] = []): Triage {
  const findings: Finding[] = [];
  const scripts: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const e of entries) {
    const bytes = fs.readFileSync(path.join(dir, ...e.path.split("/")));
    const name = path.basename(e.path);
    if (name === "hooks.json" || e.path.endsWith(".claude-plugin/plugin.json") || name === ".mcp.json") {
      findings.push({ level: "review", rule: RUNTIME_RULE, file: e.path, line: 1, excerpt: name });
    }
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      if (EXEC_MAGIC.some(m => m.every((b, i) => bytes[i] === b))) findings.push({ level: "review", rule: "binary executable", file: e.path, line: 1, excerpt: name });
      continue;
    }
    const isScript = SCRIPT_EXT.has(path.extname(name).toLowerCase()) || text.startsWith("#!");
    if (isScript) scripts.push(e.path);
    const lines = text.split(/\r?\n/);
    for (const rule of RULES) {
      if (rule.scriptsOnly && !isScript) continue;
      const i = lines.findIndex(l => rule.re.test(l));
      if (i >= 0) findings.push({ level: rule.level, rule: rule.rule, file: e.path, line: i + 1, excerpt: lines[i]!.trim().slice(0, 160) });
    }
  }
  for (const s of skipped) findings.push({ level: "review", rule: "symbolic link left out of the copy", file: s, line: 1, excerpt: s });
  const bytes = entries.reduce((n, e) => n + e.size, 0);
  if (entries.length > 512 || bytes > 16 * 1024 * 1024) findings.push({ level: "review", rule: "larger than 512 files or 16 MiB", file: ".", line: 1, excerpt: `${entries.length} files, ${bytes} bytes` });
  const level: TriageLevel = findings.some(f => f.level === "quarantined") ? "quarantined" : findings.length ? "review" : "ok";
  return { level, findings, scripts, files: entries.length, bytes };
}

// ── sources ─────────────────────────────────────────────────────────────

export type Source =
  | { kind: "local"; spec: string; path: string }
  | { kind: "git"; spec: string; url: string; ref?: string; subpath?: string };

/** A local folder, owner/repo[/path] on GitHub, a GitHub tree URL or a git URL: the sources `npx skills` takes. */
export function parseSource(spec: string, cwd: string = process.cwd()): Source {
  const local = path.isAbsolute(spec) ? spec : path.resolve(cwd, spec);
  if ((spec.startsWith(".") || path.isAbsolute(spec) || spec.includes(path.sep)) && fs.existsSync(local)) return { kind: "local", spec, path: local };
  const tree = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+?))?\/?$/.exec(spec);
  if (tree) return { kind: "git", spec, url: `https://github.com/${tree[1]}/${tree[2]}.git`, ref: tree[3], subpath: tree[4] };
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/.test(spec)) return { kind: "git", spec, url: spec };
  const short = /^([\w.-]+)\/([\w.-]+)(?:\/(.+?))?\/?$/.exec(spec);
  if (short) return { kind: "git", spec, url: `https://github.com/${short[1]}/${short[2]}.git`, subpath: short[3] };
  if (fs.existsSync(local)) return { kind: "local", spec, path: local };
  throw new Error(`not a skill source: ${spec} (a folder, owner/repo[/path], or a git URL)`);
}

/** Looks like a source rather than a catalog id. */
export const isSourceSpec = (spec: string) => spec.includes("/") || spec.includes("\\") || spec.startsWith(".");

function skillDirsUnder(base: string, depth = 5): string[] {
  if (fs.existsSync(path.join(base, "SKILL.md"))) return [base];
  if (depth === 0) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && !SKIP.has(entry.name)) found.push(...skillDirsUnder(path.join(base, entry.name), depth - 1));
  }
  return found;
}

/** The folder holding SKILL.md: the source itself, or the one skill named among several. */
export function locateSkill(root: string, wanted?: string): string {
  if (!fs.existsSync(root)) throw new Error(`path not found in the source: ${root}`);
  const found = skillDirsUnder(root).map(dir => {
    let name = path.basename(dir);
    try { name = String(readFrontmatter(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).name ?? name); } catch { /* the folder name */ }
    return { dir, name };
  });
  if (!found.length) throw new Error("no SKILL.md found in the source");
  const pick = wanted ? found.filter(f => f.name === wanted || path.basename(f.dir) === wanted) : found;
  if (pick.length === 1) return pick[0]!.dir;
  const names = found.map(f => f.name).join(", ");
  throw new Error(wanted ? `no skill named ${wanted} in the source; it has: ${names}` : `the source has ${found.length} skills; name one: ${names}`);
}

/** Puts a source on disk: a local folder as is, a git source cloned shallow, with no prompt and no telemetry. */
function fetchSource(source: Source): { root: string; commit: string | null; cleanup: () => void } {
  if (source.kind === "local") return { root: source.path, commit: null, cleanup: () => {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-skill-"));
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  const dir = path.join(tmp, "src");
  const args = ["clone", "--depth", "1", "--quiet", ...(source.ref ? ["--branch", source.ref] : []), source.url, dir];
  const r = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 180_000, windowsHide: true });
  if (r.status !== 0) {
    cleanup();
    throw new Error(`git clone ${source.url} failed: ${(r.stderr || r.error?.message || "no reason given").trim().split("\n").at(-1)}`);
  }
  const head = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true });
  return { root: source.subpath ? path.join(dir, source.subpath) : dir, commit: head.stdout.trim() || null, cleanup };
}

export interface Imported {
  id: string;
  version: string;
  digest: string;
  path: string;
  description: string;
  license: string | null;
  triage: Triage;
  source: string;
}

function licenseOf(dir: string, fm: Record<string, unknown>): string | null {
  if (typeof fm.license === "string" && fm.license.trim()) return fm.license.trim();
  const file = fs.readdirSync(dir).find(n => /^(LICENSE|LICENCE|COPYING)(\.|$)/i.test(n));
  return file ?? null;
}

/**
 * Fetches a skill, checks the standard, copies it unchanged to `<into>/<id>/<version>/` and triages the copy.
 * Used for Nirvana's own store and for a skill a run brings for itself.
 */
export function importSkill(spec: string, into: string, opts: { skill?: string; cwd?: string } = {}): Imported {
  const source = parseSource(spec, opts.cwd);
  const fetched = fetchSource(source);
  try {
    const dir = locateSkill(fetched.root, opts.skill);
    const fm = readFrontmatter(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"));
    const errors = checkStandard(fm);
    if (errors.length) throw new Error(`not a valid Agent Skill: ${errors.join("; ")}`);
    const id = String(fm.name);
    const { entries, digest, skipped } = manifestOf(dir);
    const version = fetched.commit ? fetched.commit.slice(0, 12) : `sha-${digest.slice(0, 12)}`;
    const dest = path.join(into, id, version);
    fs.rmSync(dest, { recursive: true, force: true });
    copyEntries(dir, dest, entries);
    if (manifestOf(dest).digest !== digest) throw new Error(`the copy of ${id} does not match its source`);
    return { id, version, digest, path: dest, description: String(fm.description), license: licenseOf(dest, fm), triage: triage(dest, entries, skipped), source: spec };
  } finally {
    fetched.cleanup();
  }
}

// ── reading the catalogs ────────────────────────────────────────────────

interface StoreEntry { id: string; version: string; digest: string; description: string; license: string | null; triage: Triage; source: string; released?: boolean; added_at: string }

const storeIndex = (env: NodeJS.ProcessEnv = process.env) => path.join(nirvanaStore(env), "catalog.json");

function readStore(env: NodeJS.ProcessEnv = process.env): StoreEntry[] {
  try { return (JSON.parse(fs.readFileSync(storeIndex(env), "utf8")).skills ?? []) as StoreEntry[]; } catch { return []; }
}

function writeStore(skills: StoreEntry[], env: NodeJS.ProcessEnv = process.env): void {
  fs.mkdirSync(nirvanaStore(env), { recursive: true });
  const file = storeIndex(env);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ skills }, null, 2)}\n`, "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

/** Atlas's catalog, read in place and read-only. An absent or unreadable Atlas is an empty catalog. */
function readAtlas(env: NodeJS.ProcessEnv = process.env): CatalogSkill[] {
  const home = atlasHome(env);
  const file = path.join(home, "state.sqlite");
  if (!fs.existsSync(file)) return [];
  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    const rows = db.query(`select s.skill_id, s.source, v.version, v.path, v.digest, v.description, v.license, v.triage_level, v.triage, v.card, v.released
      from catalog_skills s join catalog_versions v on v.skill_id = s.skill_id and v.version = s.current_version
      where s.state = 'active' order by s.skill_id`).all() as Record<string, unknown>[];
    return rows.map(r => {
      let card: { selection?: { what?: string; not_for?: string } } = {};
      try { card = JSON.parse(String(r.card)); } catch { /* the description */ }
      let findings: Finding[] = [];
      try { findings = (JSON.parse(String(r.triage)) as Triage).findings ?? []; } catch { /* none read */ }
      let source: string | null = null;
      try { source = (JSON.parse(String(r.source)) as { spec?: string }).spec ?? null; } catch { /* unknown */ }
      const level = String(r.triage_level) as TriageLevel;
      return {
        id: String(r.skill_id),
        version: String(r.version),
        digest: String(r.digest),
        path: path.join(home, ...String(r.path).split("/")),
        what: card.selection?.what || String(r.description),
        ...(card.selection?.not_for ? { not_for: card.selection.not_for } : {}),
        triage: level,
        selectable: level !== "quarantined" || Boolean(r.released),
        catalog: "atlas" as const,
        source,
        license: (r.license as string | null) ?? null,
        needs_runtime: findings.some(f => f.rule === RUNTIME_RULE),
      };
    });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** Both catalogs; a skill Atlas holds wins over a copy of the same name in Nirvana's store. */
export function listCatalog(env: NodeJS.ProcessEnv = process.env): CatalogSkill[] {
  const atlas = readAtlas(env);
  const seen = new Set(atlas.map(s => s.id));
  const own: CatalogSkill[] = readStore(env).filter(s => !seen.has(s.id)).map(s => ({
    id: s.id,
    version: s.version,
    digest: s.digest,
    path: path.join(nirvanaStore(env), s.id, s.version),
    what: s.description,
    triage: s.triage.level,
    selectable: s.triage.level !== "quarantined" || Boolean(s.released),
    catalog: "nirvana",
    source: s.source,
    license: s.license,
    needs_runtime: s.triage.findings.some(f => f.rule === RUNTIME_RULE),
  }));
  return [...atlas, ...own].sort((a, b) => a.id.localeCompare(b.id));
}

export function findSkill(id: string, env: NodeJS.ProcessEnv = process.env): CatalogSkill | null {
  return listCatalog(env).find(s => s.id === id) ?? null;
}

// ── changing the catalog ────────────────────────────────────────────────

type Run = (command: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
const run: Run = (command, args) => {
  const r = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
};

export interface AddResult { id: string; version: string; catalog: "atlas" | "nirvana"; triage: TriageLevel; findings: Finding[]; path: string }

/** Keeps a skill in the shared catalog: through Atlas when it is installed, else in Nirvana's store. */
export function addToCatalog(spec: string, opts: { skill?: string; cwd?: string; env?: NodeJS.ProcessEnv; exec?: Run } = {}): AddResult {
  const env = opts.env ?? process.env;
  const nva = atlasCli(env);
  if (nva) {
    const local = (() => { try { const s = parseSource(spec, opts.cwd); return s.kind === "local" ? s.path : spec; } catch { return spec; } })();
    const r = (opts.exec ?? run)(nva, ["skill", "add", local, ...(opts.skill ? ["--skill", opts.skill] : []), "--json"]);
    let out: Record<string, unknown> = {};
    try { out = JSON.parse(r.stdout); } catch { /* the words below */ }
    if (r.status !== 0) throw new Error(`nva skill add: ${String((out as { message?: string }).message ?? (r.stderr || r.stdout)).trim() || "it gave no reason"}`);
    const data = out as unknown as { skill_id: string; version: string; path: string; triage: Triage };
    return { id: data.skill_id, version: data.version, catalog: "atlas", triage: data.triage?.level ?? "ok", findings: data.triage?.findings ?? [], path: data.path };
  }
  const imported = importSkill(spec, nirvanaStore(env), { skill: opts.skill, cwd: opts.cwd });
  const kept = readStore(env).filter(s => s.id !== imported.id);
  kept.push({ id: imported.id, version: imported.version, digest: imported.digest, description: imported.description, license: imported.license, triage: imported.triage, source: imported.source, added_at: new Date().toISOString() });
  writeStore(kept, env);
  return { id: imported.id, version: imported.version, catalog: "nirvana", triage: imported.triage.level, findings: imported.triage.findings, path: imported.path };
}

export function removeFromCatalog(id: string, opts: { env?: NodeJS.ProcessEnv; exec?: Run } = {}): { id: string; catalog: "atlas" | "nirvana" } {
  const env = opts.env ?? process.env;
  const skill = findSkill(id, env);
  if (!skill) throw new Error(`there is no skill "${id}" in the catalog: nrv skill list shows them`);
  if (skill.catalog === "atlas") {
    const nva = atlasCli(env);
    if (!nva) throw new Error(`${id} is in Atlas's catalog, and the nva command is not here to remove it`);
    const r = (opts.exec ?? run)(nva, ["skill", "remove", "--skill", id, "--json"]);
    if (r.status !== 0) throw new Error(`nva skill remove: ${(r.stderr || r.stdout).trim() || "it gave no reason"}`);
    return { id, catalog: "atlas" };
  }
  writeStore(readStore(env).filter(s => s.id !== id), env);
  fs.rmSync(path.join(nirvanaStore(env), id), { recursive: true, force: true });
  return { id, catalog: "nirvana" };
}

// ── skills.sh ───────────────────────────────────────────────────────────

const SKILLS_SH = "https://skills.sh";
const OWNER_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SEARCH_MAX_WORDS = 6;
export const SEARCH_MAX_CHARS = 60;

export interface RegistryHit { source: string; name: string; installs: number; url: string; spec: string }

/**
 * Searches skills.sh. The query leaves the machine, so it takes a few generic keywords, never the request: a long
 * query is refused. Nothing is installed. Each hit carries the source a run or `nrv skill add` takes.
 */
export async function searchRegistry(query: string, opts: { limit?: number; fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<{ query: string; hits: RegistryHit[]; unreachable: string | null }> {
  const q = query.trim().replace(/\s+/g, " ");
  const words = q ? q.split(" ").length : 0;
  if (!words) throw new Error("the search needs keywords");
  if (words > SEARCH_MAX_WORDS || q.length > SEARCH_MAX_CHARS) throw new Error(`the search takes at most ${SEARCH_MAX_WORDS} generic keywords (${SEARCH_MAX_CHARS} characters): it is sent to skills.sh`);
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 10);
  const url = `${SKILLS_SH}/api/search?${new URLSearchParams({ q, limit: String(limit + 5) })}`;
  let body: { skills?: { source?: unknown; skillId?: unknown; name?: unknown; installs?: unknown }[] };
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
    if (!res.ok) return { query: q, hits: [], unreachable: `skills.sh answered ${res.status}` };
    body = (await res.json()) as typeof body;
  } catch (e) {
    return { query: q, hits: [], unreachable: `skills.sh did not answer: ${(e as Error).name}` };
  }
  const hits = (body.skills ?? [])
    .map(s => ({ source: String(s.source ?? ""), name: String(s.skillId ?? s.name ?? ""), installs: Number(s.installs) || 0 }))
    .filter(s => OWNER_REPO.test(s.source) && SKILL_NAME.test(s.name))
    .slice(0, limit)
    .map(s => ({ ...s, url: `${SKILLS_SH}/${s.source}/${s.name}`, spec: `${s.source}#${s.name}` }));
  return { query: q, hits, unreachable: null };
}

/** `owner/repo#name`: a registry hit, a repository with one skill picked by name. */
export function splitSpec(spec: string): { source: string; skill?: string } {
  const i = spec.lastIndexOf("#");
  return i > 0 ? { source: spec.slice(0, i), skill: spec.slice(i + 1) } : { source: spec };
}

// ── into a run ──────────────────────────────────────────────────────────

/** Copies a catalog skill into `<skillsRoot>/<id>/`, after checking it against its digest. */
export function materializeCatalogSkill(skill: CatalogSkill, skillsRoot: string, chosenBy: SkillPin["chosen_by"]): MaterializedSkill {
  const now = fs.existsSync(skill.path) ? manifestOf(skill.path) : null;
  if (!now || now.digest !== skill.digest) throw new Error(`the catalog copy of ${skill.id}@${skill.version} no longer matches its digest`);
  const to = path.join(skillsRoot, skill.id);
  fs.rmSync(to, { recursive: true, force: true });
  copyEntries(skill.path, to, now.entries);
  return { id: skill.id, version: skill.version, digest: skill.digest, catalog: skill.catalog, source: skill.source, triage: skill.triage, chosen_by: chosenBy, path: to, needs_runtime: skill.needs_runtime };
}

/** A skill the run brings for itself from a source: imported straight into the run folder, never kept. */
export function materializeSourceSkill(spec: string, skillsRoot: string, chosenBy: SkillPin["chosen_by"], cwd?: string): MaterializedSkill {
  const { source, skill } = splitSpec(spec);
  const staging = path.join(skillsRoot, ".import");
  try {
    const imported = importSkill(source, staging, { skill, cwd });
    if (imported.triage.level === "quarantined") {
      const why = imported.triage.findings.filter(f => f.level === "quarantined").map(f => `${f.rule} (${f.file}:${f.line})`).join("; ");
      throw new Error(`${imported.id} from ${spec} was refused by its triage: ${why}`);
    }
    const to = path.join(skillsRoot, imported.id);
    fs.rmSync(to, { recursive: true, force: true });
    fs.renameSync(imported.path, to);
    return {
      id: imported.id, version: imported.version, digest: imported.digest, catalog: "run", source: spec, triage: imported.triage.level, chosen_by: chosenBy, path: to,
      needs_runtime: imported.triage.findings.some(f => f.rule === RUNTIME_RULE),
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The lines the worker reads about its skills. */
export function skillsDirective(skills: MaterializedSkill[]): string {
  if (!skills.length) return "";
  const lines = skills.map(s => {
    const what = (() => { try { return String(readFrontmatter(fs.readFileSync(path.join(s.path, "SKILL.md"), "utf8")).description ?? ""); } catch { return ""; } })();
    const runtime = s.needs_runtime ? " It ships hooks or a plugin, which are not loaded: use its instructions and files only." : "";
    return `- ${s.id}: ${path.join(s.path, "SKILL.md")}${what ? `. ${what.replace(/\s+/g, " ").slice(0, 240)}` : ""}${runtime}`;
  });
  return [
    "SKILLS FOR THIS RUN. These Agent Skills are not installed in your runtime; they were copied for this run. Before the part of the work each one covers, read its SKILL.md and follow it as if it were installed. Paths inside a skill are relative to its own folder. If you lose track of a skill after your context is summarized, read its SKILL.md again. Your own tools, MCP servers and skills stay available to you as usual.",
    ...lines,
  ].join("\n");
}

/** Takes a run's copies away; the record of which skills it used stays in the audit and in skills.json. */
export function removeRunSkills(skillsRoot: string): void {
  fs.rmSync(skillsRoot, { recursive: true, force: true });
}
