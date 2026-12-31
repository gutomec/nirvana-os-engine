// blueprint.ts — blueprints, the fourth kind in the library (0.19.30).
//
// A blueprint is the plant of one kind of work: the rules for agents, the
// method, the scripts, the file templates and the folders a project of that
// kind starts with. Businesses, squads and mind-clones say who does the work;
// a blueprint says where and how. Each new project is born from a copy of it
// (`nrv init <dir> --blueprint <slug>`), the person's data stays in the
// project, and the blueprint keeps its own versions, to make other projects
// and to bring improvements to those already born (`nrv blueprint update`).
//
// Library layout, beside squads/ and businesses/ under NIRVANA_HOME:
//
//   <home>/blueprints/<slug>/
//     blueprint.yaml          the manifest (schema nirvana.blueprint/v1)
//     AGENTS.blueprint.md     rules for any agent in a project made from it
//     CHANGELOG.md            what changed in each version
//     README.md, ...          the files a project receives (files.owned, files.seed)
//     versions.json           per released version: notes and the hash of each owned file
//     releases/<x.y.z>.zip    an immutable copy of each release
//     projects.json           the projects born from it on this computer (never exported)
//
// Security: a blueprint brings code that runs on the computer of whoever
// installs it. Installing it and creating a project from it only copy files;
// nothing of it runs on its own. Its `check` runs only when asked
// (`nrv blueprint validate --run`, `nrv blueprint check`), as one program and
// its arguments, never through a shell.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { defaultDotenvFiles, knownSecrets, scanText } from "./secret-scan.ts";
import { readZip, writeZip, type ZipEntry } from "./zip.ts";
import { contractFilesIn } from "./runtime-dirs.ts";
import { ensureClaudeDenyRules } from "./claude-deny-rules.ts";
import { blockEnd } from "./project-contract.ts";
import { resolveShimTarget } from "./host-agent-driver.ts";
import { ProjectService, type ProjectBlueprint } from "../../harness/lib/control-plane/project-service.ts";
import { ENGINE_BUN_ARGS } from "./engine-bun.js";

export const BLUEPRINT_SCHEMA = "nirvana.blueprint/v1";
export const MANIFEST_FILE = "blueprint.yaml";
export const DEFAULT_AGENTS_FILE = "AGENTS.blueprint.md";
/** The agents' rules go into AGENTS.md of every project born from the blueprint
 *  (and its CLAUDE.md or GEMINI.md, when it keeps one), so every runtime reads
 *  them on every turn: they are kept short. 32 KiB is far more than rules need and far less than a context. */
export const AGENTS_MAX_BYTES = 32 * 1024;
export const BLOCK_BEGIN = "<!-- nirvana-os:blueprint:v1 -->";
export const BLOCK_END = "<!-- /nirvana-os:blueprint -->";
const BLOCK_RE = /<!-- nirvana-os:blueprint:v\d+ -->[\s\S]*?<!-- \/nirvana-os:blueprint -->[ \t]*\r?\n?/g;
/** The instruction files a project may have; the engine writes the rules block in
 *  those contractFilesIn names. */
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];
/** Files and folders a runtime reads when it opens a project and that can make
 *  it run code on its own (hooks, MCP servers, tasks). Never refused: listed by
 *  `validate` and shown first by `show`, so a host can ask the person before
 *  trusting a project born from the blueprint. */
export const RUNTIME_CONFIG = [".claude/settings.json", ".claude/settings.local.json", ".mcp.json", ".codex/", ".gemini/", ".vscode/tasks.json"];

/** The library's own bookkeeping inside a blueprint folder: never content. */
const LIBRARY_FILES = new Set(["versions.json", "releases", "projects.json"]);
/** Never entered and never reported, at any depth: version control, installed
 *  packages and the litter of file managers. */
const ALWAYS_SKIPPED = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db", "desktop.ini"]);
/** Files the engine makes in every project: a blueprint never brings them. */
const ENGINE_FILES = new Set([...INSTRUCTION_FILES, ".nirvana"]);
/** What `update` leaves beside an owned file the person changed: the new
 *  version, for them to merge. It belongs to that project, never to a blueprint. */
const UPDATE_LEFTOVER = ".blueprint-new";
const isUpdateLeftover = (f: string) => f.endsWith(UPDATE_LEFTOVER);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const COMPARATOR = String.raw`(?:[<>]=?|=|\^|~)?\s*v?(?:\d+|x|\*)(?:\.(?:\d+|x|\*)){0,2}`;
const RANGE_RE = new RegExp(String.raw`^\s*(?:\*|${COMPARATOR}(?:\s+${COMPARATOR})*)(?:\s*\|\|\s*(?:\*|${COMPARATOR}(?:\s+${COMPARATOR})*))*\s*$`);
/** One mtime for every zip entry: the same files make the same release. */
const ZIP_MTIME = new Date(2020, 0, 1);

// ─── paths ─────────────────────────────────────────────────────────────────

/** NIRVANA_HOME, else the person's home: the root squads/ and businesses/ live
 *  under (the same one install-content.ts and paths.js resolve). */
function libraryHome(): string { return process.env.NIRVANA_HOME || os.homedir(); }
export function blueprintsDir(): string { return path.join(libraryHome(), "blueprints"); }
export function blueprintDir(slug: string): string { return path.join(blueprintsDir(), slug); }
function squadsDir(): string { return process.env.SQUADS_DIR || path.join(libraryHome(), "squads"); }
function businessesDir(): string { return process.env.BUSINESSES_DIR || path.join(libraryHome(), "businesses"); }
function dnaDir(): string { return process.env.DNA_LIBRARY || path.join(businessesDir(), "_library", "dna"); }
const SKILLS_ROOT = path.resolve(import.meta.dir, "..", "..");

/** The engine's version, from skills/VERSION beside this file. */
export function engineVersion(): string {
  try { return fs.readFileSync(path.join(SKILLS_ROOT, "VERSION"), "utf8").trim(); } catch { return "0.0.0"; }
}

const abs = (root: string, rel: string) => path.join(root, ...rel.split("/"));
export const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const isInside = (child: string, parent: string) => { const r = path.relative(parent, child); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };

// ─── the manifest ──────────────────────────────────────────────────────────

export interface BlueprintManifest {
  schema_version: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  requires: {
    nirvana_os: string;
    programs: string[];
    runtimes: "any" | string[];
    library: { businesses: string[]; squads: string[]; "mind-clones": string[] };
  };
  files: { owned: string[]; seed: string[]; data: string[]; exclude: string[] };
  agents: string;
  check: string | null;
}

/** Why a path of the manifest may not be used, or null when it may. */
function unsafePath(p: string): string | null {
  if (!p) return "is empty";
  if (p.includes("\\")) return "uses a backslash (write paths with /)";
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.startsWith("~")) return "is absolute";
  if (p.split("/").some((s) => s === "..")) return "leaves the folder ('..')";
  if (p.includes("\0")) return "has a NUL byte";
  return null;
}

/** `./a/b/` → `a/b`. */
const normEntry = (p: string) => p.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "");

const strList = (v: unknown): string[] | null => (v === undefined || v === null ? [] : Array.isArray(v) && v.every((x) => typeof x === "string") ? v as string[] : null);

/** The manifest in `text`, with every problem found; the manifest is returned
 *  only when there are none. Lists absent from the file default to empty. */
export function parseManifest(text: string): { manifest?: BlueprintManifest; errors: string[] } {
  const errors: string[] = [];
  let raw: any;
  try { raw = parseYaml(text); } catch (e) { return { errors: [`blueprint.yaml is not valid YAML: ${(e as Error).message.split("\n")[0]}`] }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["blueprint.yaml must be a mapping"] };
  if (raw.schema_version !== BLUEPRINT_SCHEMA) errors.push(`schema_version must be ${BLUEPRINT_SCHEMA}`);
  if (typeof raw.slug !== "string" || !SLUG_RE.test(raw.slug)) errors.push("slug must be lowercase letters, digits and '-', starting with a letter or digit, at most 64");
  for (const k of ["name", "description"]) if (typeof raw[k] !== "string" || !raw[k].trim()) errors.push(`${k} is required`);
  const version = raw.version === undefined ? "" : String(raw.version);
  if (!VERSION_RE.test(version)) errors.push("version must be x.y.z (semver)");

  const req = raw.requires ?? {};
  if (typeof req !== "object" || Array.isArray(req)) errors.push("requires must be a mapping");
  const nirvanaOs = req.nirvana_os === undefined ? ">=0.0.0" : String(req.nirvana_os);
  if (!RANGE_RE.test(nirvanaOs)) errors.push(`requires.nirvana_os is not a version range: ${nirvanaOs}`);
  const programs = strList(req.programs);
  if (!programs) errors.push("requires.programs must be a list of program names");
  else for (const p of programs) if (!PROGRAM_RE.test(p)) errors.push(`requires.programs: "${p}" is not a program name`);
  const runtimes = req.runtimes === undefined || req.runtimes === "any" ? "any" : strList(req.runtimes);
  if (!runtimes) errors.push('requires.runtimes must be "any" or a list');
  const lib = req.library ?? {};
  const library = { businesses: strList(lib.businesses), squads: strList(lib.squads), "mind-clones": strList(lib["mind-clones"]) };
  for (const [k, v] of Object.entries(library)) {
    if (!v) errors.push(`requires.library.${k} must be a list of slugs`);
    else for (const s of v) if (!SLUG_RE.test(s)) errors.push(`requires.library.${k}: "${s}" is not a slug`);
  }

  const f = raw.files ?? {};
  const files: Record<string, string[]> = {};
  for (const k of ["owned", "seed", "data", "exclude"]) {
    const list = strList(f[k]);
    if (!list) { errors.push(`files.${k} must be a list of paths`); files[k] = []; continue; }
    files[k] = [];
    for (const item of list) {
      const n = normEntry(item);
      const bad = unsafePath(n) ?? (n === "." ? "is the whole folder" : null);
      if (bad) errors.push(`files.${k}: "${item}" ${bad}`);
      else files[k].push(n);
    }
  }
  const agents = raw.agents === undefined ? DEFAULT_AGENTS_FILE : String(raw.agents);
  const agentsBad = unsafePath(normEntry(agents));
  if (agentsBad) errors.push(`agents: "${agents}" ${agentsBad}`);
  const check = raw.check === undefined || raw.check === null ? null : String(raw.check).trim() || null;
  if (check && !splitCommand(check).length) errors.push("check is not a command");

  if (errors.length) return { errors };
  return {
    errors,
    manifest: {
      schema_version: raw.schema_version, slug: raw.slug, name: raw.name.trim(), description: raw.description.trim(), version,
      requires: { nirvana_os: nirvanaOs, programs: programs!, runtimes: runtimes as "any" | string[], library: library as BlueprintManifest["requires"]["library"] },
      files: files as BlueprintManifest["files"], agents: normEntry(agents), check,
    },
  };
}

export function readManifest(dir: string): { manifest?: BlueprintManifest; errors: string[] } {
  const file = path.join(dir, MANIFEST_FILE);
  if (!fs.existsSync(file)) return { errors: [`${MANIFEST_FILE} not found in ${dir}`] };
  return parseManifest(fs.readFileSync(file, "utf8"));
}

// ─── walking a folder ──────────────────────────────────────────────────────

interface Walk {
  files: string[];
  /** Links found; `outside` when the link leaves the root or points nowhere. */
  links: Array<{ path: string; outside: boolean; dir: boolean }>;
}

/** Every file under `root` (relative, `/`), never entering `.git` or
 *  `node_modules`, nor the root names in `skipRoot`. A link to a file inside
 *  the root counts as that file; a link to a folder is reported, not followed. */
function walk(root: string, skipRoot: Set<string> = new Set()): Walk {
  const out: Walk = { files: [], links: [] };
  const realRoot = fs.realpathSync(root);
  const visit = (dir: string, base: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (ALWAYS_SKIPPED.has(name) || (!base && skipRoot.has(name))) continue;
      const full = path.join(dir, name);
      const rel = base ? `${base}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        let real: string | null = null;
        try { real = fs.realpathSync(full); } catch { /* points nowhere */ }
        const isDir = !!real && fs.statSync(real).isDirectory();
        const outside = !real || !isInside(real, realRoot);
        out.links.push({ path: rel, outside, dir: isDir });
        if (!outside && !isDir) out.files.push(rel);
      } else if (st.isDirectory()) visit(full, rel);
      else if (st.isFile()) out.files.push(rel);
    }
  };
  visit(root, "");
  return out;
}

const under = (file: string, entry: string) => file === entry || file.startsWith(`${entry}/`);

/** Does `file` (or a folder above it) match one of the exclude patterns? A
 *  pattern is a glob over the path from the blueprint's root (`outputs/`,
 *  `**\/.render/`, `**\/*.log`); a pattern without `**` matches from the root. */
export function excluded(file: string, patterns: string[]): boolean {
  if (!patterns.length) return false;
  const parts = file.split("/");
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  return patterns.some((p) => { const g = new Bun.Glob(normEntry(p)); return candidates.some((c) => g.match(c)); });
}

/** The class a file belongs to, by the manifest's lists. */
function classesOf(file: string, m: BlueprintManifest): Array<"owned" | "seed" | "data"> {
  const out: Array<"owned" | "seed" | "data"> = [];
  if (m.files.owned.some((e) => under(file, e))) out.push("owned");
  if (m.files.seed.some((e) => under(file, e))) out.push("seed");
  if (m.files.data.some((e) => under(file, e))) out.push("data");
  return out;
}

/** The files a project receives, by class, read from the blueprint folder. */
export function contentFiles(dir: string, m: BlueprintManifest): { owned: string[]; seed: string[] } {
  const files = walk(dir, LIBRARY_FILES).files.filter((f) => !excluded(f, m.files.exclude) && !f.startsWith(".nirvana/"));
  return {
    owned: files.filter((f) => m.files.owned.some((e) => under(f, e))),
    seed: files.filter((f) => m.files.seed.some((e) => under(f, e)) && !m.files.owned.some((e) => under(f, e))),
  };
}

/** Every file a release carries: the manifest, the rules, the changelog and the
 *  readme, then the files a project receives. */
function releaseFiles(dir: string, m: BlueprintManifest): string[] {
  const { owned, seed } = contentFiles(dir, m);
  const meta = [MANIFEST_FILE, m.agents, "CHANGELOG.md", "README.md"].filter((f) => fs.existsSync(abs(dir, f)));
  return [...new Set([...meta, ...owned, ...seed])];
}

const SCRIPT_EXT = /\.(sh|bash|zsh|fish|command|ps1|psm1|bat|cmd|py|rb|pl|php|js|mjs|cjs|ts|mts|cts|jsx|tsx|exe|dll|so|dylib|jar|bin)$/i;

/** The files of a project's share that are code: executables, scripts by
 *  extension or shebang, and a package.json that declares scripts. */
function scriptsIn(dir: string, files: string[]): string[] {
  return files.filter((f) => {
    const p = abs(dir, f);
    if (path.basename(f) === "package.json") {
      try { const s = JSON.parse(fs.readFileSync(p, "utf8")).scripts; return !!s && typeof s === "object" && Object.keys(s).length > 0; } catch { return false; }
    }
    if (SCRIPT_EXT.test(f)) return true;
    try {
      if (process.platform !== "win32" && (fs.statSync(p).mode & 0o111)) return true;
      const fd = fs.openSync(p, "r");
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      fs.closeSync(fd);
      return head.toString() === "#!";
    } catch { return false; }
  });
}

/** The runtime configuration files among `files`. */
export function runtimeConfigIn(files: string[]): string[] {
  return files.filter((f) => RUNTIME_CONFIG.some((r) => r.endsWith("/") ? f.startsWith(r) : f === r));
}

// ─── the admission gate ────────────────────────────────────────────────────

export interface Finding { rule: string; message: string; file?: string }
export interface GateReport {
  ok: boolean;
  slug: string | null;
  folder: string;
  manifest?: BlueprintManifest;
  errors: Finding[];
  warnings: Finding[];
  /** Runtime configuration files a project would receive. */
  runtime_config: string[];
  /** Scripts and executables a project would receive. */
  scripts: string[];
}

/** Files that are secrets by their name alone. Others are judged by content. */
const SECRET_FILE = /^(\.env(\..+)?|.*\.(p12|pfx|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.pgpass|credentials\.json)$/i;
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const PLACEHOLDER_MAIL = /^(?:.*\.)?(example\.(?:com|org|net)|example|test|invalid|localhost|local)$/i;
/** `logo@2x.png` is a file, not an address. */
const FILE_TLD = /\.(png|jpe?g|gif|svg|webp|avif|ico|css|scss|js|mjs|cjs|ts|tsx|jsx|json|md|html?|pdf|txt|ya?ml|toml|lock|zip|mp[34]|wav|webm|mov)$/i;
const SERVICE_LOCAL = /^(git|no-?reply|donotreply|user|name|you|your\.name|someone|email|mail)$/i;
const CPF_RE = /\b(\d{3})\.(\d{3})\.(\d{3})-(\d{2})\b/g;

function validCpf(digits: string): boolean {
  if (/^(\d)\1{10}$/.test(digits)) return false;
  const d = digits.split("").map(Number);
  const dv = (n: number) => { let s = 0; for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return dv(9) === d[9] && dv(10) === d[10];
}

/** Personal data in `text`, by kind, never the value. The engine had no
 *  detector of its own; this one looks for what is unambiguous: an e-mail
 *  address outside the reserved example domains, and a CPF with valid check
 *  digits. */
export function personalData(text: string): string[] {
  const kinds = new Set<string>();
  for (const m of text.matchAll(EMAIL_RE)) {
    const local = m[0].split("@")[0];
    if (!PLACEHOLDER_MAIL.test(m[1]) && !FILE_TLD.test(m[0]) && !SERVICE_LOCAL.test(local) && !/noreply/i.test(m[1])) { kinds.add("an e-mail address"); break; }
  }
  for (const m of text.matchAll(CPF_RE)) if (validCpf(m.slice(1, 5).join(""))) { kinds.add("a CPF"); break; }
  return [...kinds];
}

/** Text worth scanning: not binary (no NUL in the first 8 KiB), at most 5 MiB. */
function textOf(file: string): string | null {
  try {
    if (fs.statSync(file).size > 5 * 1024 * 1024) return null;
    const buf = fs.readFileSync(file);
    if (buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString("utf8");
  } catch { return null; }
}

/** Secret and personal-data findings for one file of a blueprint. */
function contentFindings(dir: string, file: string, known: Array<[string, string]>): Finding[] {
  const out: Finding[] = [];
  const base = path.basename(file);
  if (SECRET_FILE.test(base) && !ENV_TEMPLATE.test(base)) {
    out.push({ rule: "secret-file", file, message: `${file} is a secrets file (.env, a key or credentials): it never enters a blueprint` });
    return out;
  }
  const text = textOf(abs(dir, file));
  if (text === null) return out;
  for (const f of scanText(text, known)) {
    out.push({ rule: "secret", file, message: f.kind === "known" ? `${file} carries the value of ${f.name}, a secret of this computer` : `${file} carries a ${f.label}` });
  }
  for (const kind of personalData(text)) out.push({ rule: "personal-data", file, message: `${file} carries ${kind}: personal data never enters a blueprint` });
  return out;
}

/** The agents' rules text, or the reason it cannot be used. */
function agentsText(dir: string, m: BlueprintManifest): { text?: string; error?: string } {
  const file = abs(dir, m.agents);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { error: `the agents' rules file ${m.agents} is missing` };
  const buf = fs.readFileSync(file);
  if (buf.length > AGENTS_MAX_BYTES) return { error: `${m.agents} is ${buf.length} bytes; the limit is ${AGENTS_MAX_BYTES} (32 KiB), because every runtime reads it on every turn` };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return { error: `${m.agents} is not UTF-8 text` }; }
  if (/<!-- \/?nirvana-os:/.test(text)) return { error: `${m.agents} carries a <!-- nirvana-os: … --> marker; those belong to the engine's blocks and would be confused with them` };
  return { text };
}

export interface VersionsFile {
  schema_version: "nirvana.blueprint-versions/v1";
  slug: string;
  versions: Array<{ version: string; released_at: string; notes: string; owned: Record<string, string>; zip_sha256: string }>;
}

export function readVersions(dir: string): VersionsFile | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, "versions.json"), "utf8"));
    return v && Array.isArray(v.versions) ? v : null;
  } catch { return null; }
}

/** The newest release of a library folder, or null when none was made. */
export function latestVersion(dir: string): string | null {
  const v = readVersions(dir)?.versions ?? [];
  return v.length ? v.map((x) => x.version).sort((a, b) => Bun.semver.order(b, a))[0] : null;
}

/** Releases that do not match versions.json (a zip missing, altered, or whose
 *  owned files hash differently), and what the gate refuses inside each one:
 *  `init --blueprint <slug>@<version>` copies an old release too. */
function releaseFindings(dir: string): Finding[] {
  if (!fs.existsSync(path.join(dir, "versions.json"))) return [];
  const versions = readVersions(dir);
  if (!versions) return [{ rule: "versions", file: "versions.json", message: "versions.json is not readable" }];
  const out: Finding[] = [];
  for (const v of versions.versions) {
    const zip = path.join(dir, "releases", `${v.version}.zip`);
    if (!VERSION_RE.test(v.version) || !fs.existsSync(zip)) { out.push({ rule: "versions", file: `releases/${v.version}.zip`, message: `release ${v.version} is in versions.json but its zip is missing` }); continue; }
    const bytes = fs.readFileSync(zip);
    if (sha256(bytes) !== v.zip_sha256) { out.push({ rule: "versions", file: `releases/${v.version}.zip`, message: `release ${v.version} does not match versions.json` }); continue; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-blueprint-gate-"));
    try {
      const read = readZip(bytes);
      const entries = new Map(read.map((e) => [e.name, e.data]));
      const changed = Object.entries(v.owned).find(([f, h]) => { const data = entries.get(f); return !data || sha256(data) !== h; });
      if (changed) { out.push({ rule: "versions", file: `releases/${v.version}.zip`, message: `release ${v.version}: ${changed[0]} does not match versions.json` }); continue; }
      unpack(read, tmp);
      for (const e of validateFolder(tmp).errors) out.push({ ...e, file: `releases/${v.version}.zip${e.file ? `:${e.file}` : ""}`, message: `release ${v.version}: ${e.message}` });
    } catch (e) { out.push({ rule: "versions", file: `releases/${v.version}.zip`, message: `release ${v.version}: ${(e as Error).message}` }); }
    finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  return out;
}

/**
 * The admission gate, static: nothing of the blueprint runs. The manifest is
 * valid and no path leaves the folder; no secret, key, `.env` or personal
 * data; nothing from `data`, `exclude` or `.nirvana/`; the agents' rules exist
 * within their limit. Runtime configuration files are a warning, listed.
 */
export function validateFolder(dir: string, opts: { library?: boolean } = {}): GateReport {
  const folder = path.resolve(dir);
  const report: GateReport = { ok: false, slug: null, folder, errors: [], warnings: [], runtime_config: [], scripts: [] };
  const err = (rule: string, message: string, file?: string) => report.errors.push({ rule, message, ...(file ? { file } : {}) });
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) { err("folder", `${folder} is not a folder`); return report; }
  const parsed = readManifest(folder);
  for (const e of parsed.errors) err("manifest", e, MANIFEST_FILE);
  const m = parsed.manifest;
  if (!m) return report;
  report.slug = m.slug;
  report.manifest = m;
  if (opts.library && path.basename(folder) !== m.slug) err("manifest", `the folder is ${path.basename(folder)} but the slug is ${m.slug}`, MANIFEST_FILE);

  // What each class names.
  const reserved = new Set([MANIFEST_FILE, m.agents, "CHANGELOG.md", ...LIBRARY_FILES, ...ENGINE_FILES]);
  const classes = { owned: m.files.owned, seed: m.files.seed, data: m.files.data } as const;
  for (const [cls, entries] of Object.entries(classes)) {
    for (const e of entries) {
      const hit = [...reserved].find((r) => under(e, r) || under(r, e));
      if (hit) err("reserved", `files.${cls} names ${e}, which ${INSTRUCTION_FILES.includes(hit) ? `nrv init makes in every project (the rules go in ${m.agents})` : hit === ".nirvana" ? "is the engine's state" : "belongs to the blueprint itself"}`, MANIFEST_FILE);
      if (cls !== "data" && !fs.existsSync(abs(folder, e))) err("missing-file", `files.${cls} names ${e}, which is not in the folder`, MANIFEST_FILE);
    }
  }
  const all = Object.entries(classes).flatMap(([cls, es]) => es.map((e) => ({ cls, e })));
  for (const a of all) for (const b of all) {
    if (a !== b && a.cls < b.cls && (under(a.e, b.e) || under(b.e, a.e))) err("overlap", `${a.e} (${a.cls}) and ${b.e} (${b.cls}) overlap: a path has one class`, MANIFEST_FILE);
  }

  // What the folder holds.
  const found = walk(folder, LIBRARY_FILES);
  for (const l of found.links) {
    if (l.outside) err("symlink", `${l.path} is a link that points outside the blueprint (or nowhere)`, l.path);
    else if (l.dir) report.warnings.push({ rule: "symlink", file: l.path, message: `${l.path} is a link to a folder: it is not followed, so a project does not receive what is behind it` });
  }
  const known = knownSecrets({ env: process.env, dotenvFiles: defaultDotenvFiles({ cwd: process.cwd() }) });
  const meta = new Set([MANIFEST_FILE, m.agents, "CHANGELOG.md", "README.md"]);
  for (const f of found.files) {
    if (f.startsWith(".nirvana/")) { err("state", `${f} is the engine's state (.nirvana/): it never enters a blueprint`, f); continue; }
    if (excluded(f, m.files.exclude)) { err("excluded", `${f} matches files.exclude: excluded files never enter a blueprint`, f); continue; }
    const cls = classesOf(f, m);
    if (cls.includes("data")) { err("data", `${f} is inside a data folder: data folders are created empty in a project, so a blueprint carries nothing in them`, f); continue; }
    report.errors.push(...contentFindings(folder, f, known));
    if (isUpdateLeftover(f)) report.warnings.push({ rule: "update-leftover", file: f, message: `${f} is a new version an update left beside a changed file: it belongs to the project it was left in, not to a blueprint. Merge what you want into ${f.slice(0, -UPDATE_LEFTOVER.length)} and remove it` });
    if (!cls.length && !meta.has(f)) report.warnings.push({ rule: "unlisted", file: f, message: `${f} is in no class (owned, seed, data): a project will not receive it` });
  }

  const agents = agentsText(folder, m);
  if (agents.error) err("agents", agents.error, m.agents);

  const { owned, seed } = contentFiles(folder, m);
  report.runtime_config = runtimeConfigIn([...owned, ...seed]);
  for (const f of report.runtime_config) report.warnings.push({ rule: "runtime-config", file: f, message: `${f} is runtime configuration: a runtime that opens a project born from this blueprint may run code from it on its own` });
  report.scripts = scriptsIn(folder, [...owned, ...seed]);
  report.errors.push(...releaseFindings(folder));
  report.ok = report.errors.length === 0;
  return report;
}

// ─── requires ──────────────────────────────────────────────────────────────

/** What the manifest requires and this computer lacks, one line each. */
export function missingRequirements(m: BlueprintManifest): string[] {
  const out: string[] = [];
  for (const p of m.requires.programs) if (!Bun.which(p)) out.push(`the program "${p}" is not on PATH`);
  const v = engineVersion();
  if (!Bun.semver.satisfies(v, m.requires.nirvana_os)) out.push(`it needs Nirvana-OS ${m.requires.nirvana_os}; this is ${v}`);
  const where = { businesses: businessesDir(), squads: squadsDir(), "mind-clones": dnaDir() } as const;
  for (const kind of ["businesses", "squads", "mind-clones"] as const) {
    for (const s of m.requires.library[kind]) if (!fs.existsSync(path.join(where[kind], s))) out.push(`the ${kind === "businesses" ? "business" : kind === "squads" ? "squad" : "mind-clone"} "${s}" is not in the library`);
  }
  return out;
}

// ─── releases ──────────────────────────────────────────────────────────────

/** A release unpacked in a temporary folder, ready to copy from. */
export interface BlueprintSource { dir: string; manifest: BlueprintManifest; version: string; cleanup(): void }

function unpack(entries: Array<{ name: string; data: Uint8Array; mode?: number }>, dest: string): void {
  for (const e of entries) {
    const target = abs(dest, e.name);
    if (!isInside(target, dest)) throw new Error(`refused: ${e.name} leaves the folder`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data);
    if (e.mode && (e.mode & 0o111) && process.platform !== "win32") fs.chmodSync(target, 0o755);
  }
}

/** The files of release `version` of library blueprint `slug`, unpacked.
 *  Projects are made and updated from here, never from the working copy in
 *  the library: that copy may differ from every release (edits not released
 *  yet, or what an installed pack changed in its own copy), and none of that
 *  reaches a project. The hashes a project records are those of the files as
 *  they landed in it. */
export function openRelease(slug: string, version?: string): BlueprintSource {
  const dir = blueprintDir(slug);
  if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) throw new Error(`there is no blueprint "${slug}" in the library (nrv blueprint list shows them)`);
  const v = version ?? latestVersion(dir);
  if (!v) throw new Error(`the blueprint "${slug}" has no release yet: nrv blueprint release ${slug} --version 1.0.0 --notes "<what it is>"`);
  const entry = readVersions(dir)?.versions.find((x) => x.version === v);
  const zip = path.join(dir, "releases", `${v}.zip`);
  if (!entry || !fs.existsSync(zip)) throw new Error(`the blueprint "${slug}" has no release ${v} (released: ${(readVersions(dir)?.versions ?? []).map((x) => x.version).join(", ") || "none"})`);
  const bytes = fs.readFileSync(zip);
  if (sha256(bytes) !== entry.zip_sha256) throw new Error(`releases/${v}.zip of "${slug}" does not match versions.json`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-blueprint-"));
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  try {
    unpack(readZip(bytes), tmp);
    const parsed = readManifest(tmp);
    if (!parsed.manifest) throw new Error(`release ${v} of "${slug}": ${parsed.errors.join("; ")}`);
    return { dir: tmp, manifest: parsed.manifest, version: v, cleanup };
  } catch (e) { cleanup(); throw e; }
}

/** Write `version` into blueprint.yaml, on its own line: every other line,
 *  comments included, stays as the person wrote it. */
function setManifestVersion(dir: string, version: string): void {
  const file = path.join(dir, MANIFEST_FILE);
  const text = fs.readFileSync(file, "utf8");
  const line = /^version:[ \t]*(["']?)[^\s#"']*\1/m;
  fs.writeFileSync(file, line.test(text) ? text.replace(line, `version: ${version}`) : `${text.replace(/\s*$/, "\n")}version: ${version}\n`, "utf8");
}

const today = () => new Date().toISOString().slice(0, 10);

function prependChangelog(dir: string, version: string, notes: string): void {
  const file = path.join(dir, "CHANGELOG.md");
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "# Changelog\n";
  const entry = `## ${version} — ${today()}\n\n${notes.trim()}\n`;
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^## /.test(l));
  const next = at < 0 ? `${text.replace(/\s*$/, "")}\n\n${entry}` : [...lines.slice(0, at), ...entry.split("\n"), ...lines.slice(at)].join("\n");
  fs.writeFileSync(file, next, "utf8");
}

function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
}

function zipEntriesOf(dir: string, files: string[], prefix = ""): ZipEntry[] {
  return files.map((f) => {
    const p = abs(dir, f);
    const exec = process.platform !== "win32" && (fs.statSync(p).mode & 0o111) !== 0;
    return { name: `${prefix}${f}`, data: fs.readFileSync(p), mtime: ZIP_MTIME, mode: exec ? 0o755 : 0o644 };
  });
}

/** Close a version: the gate must pass; the version goes into blueprint.yaml,
 *  the notes into CHANGELOG.md, the files into releases/<version>.zip and the
 *  hash of each owned file into versions.json. */
export function releaseBlueprint(slug: string, version: string, notes: string): { version: string; previous: string | null; owned: number; files: number; zip: string } {
  const dir = blueprintDir(slug);
  if (!fs.existsSync(path.join(dir, MANIFEST_FILE))) throw new Error(`there is no blueprint "${slug}" in the library`);
  if (!VERSION_RE.test(version)) throw new Error(`"${version}" is not a version: use x.y.z (semver)`);
  if (!notes.trim()) throw new Error(`a release needs --notes "<what changed>"`);
  const previous = latestVersion(dir);
  if (previous && Bun.semver.order(version, previous) <= 0) throw new Error(`${version} is not greater than ${previous}, the last release`);
  const report = validateFolder(dir, { library: true });
  if (!report.ok) throw new GateError(`the blueprint does not pass the gate, so it was not released`, report);
  setManifestVersion(dir, version);
  prependChangelog(dir, version, notes);
  const m = readManifest(dir).manifest!;
  const files = releaseFiles(dir, m);
  const bytes = Buffer.from(writeZip(zipEntriesOf(dir, files)));
  fs.mkdirSync(path.join(dir, "releases"), { recursive: true });
  const zip = path.join(dir, "releases", `${version}.zip`);
  fs.writeFileSync(zip, bytes);
  const owned = Object.fromEntries(contentFiles(dir, m).owned.map((f) => [f, sha256(fs.readFileSync(abs(dir, f)))]));
  const versions: VersionsFile = readVersions(dir) ?? { schema_version: "nirvana.blueprint-versions/v1", slug, versions: [] };
  versions.versions.push({ version, released_at: new Date().toISOString(), notes: notes.trim(), owned, zip_sha256: sha256(bytes) });
  versions.versions.sort((a, b) => Bun.semver.order(a.version, b.version));
  writeJsonAtomic(path.join(dir, "versions.json"), versions);
  return { version, previous, owned: Object.keys(owned).length, files: files.length, zip };
}

/** A refusal that carries the gate's report. */
export class GateError extends Error {
  constructor(message: string, public report: GateReport) { super(message); }
}

// ─── the registry of projects ──────────────────────────────────────────────

interface RegisteredProject { path: string; version: string; created_at: string; updated_at?: string }

function readRegistry(slug: string): RegisteredProject[] {
  try { return JSON.parse(fs.readFileSync(path.join(blueprintDir(slug), "projects.json"), "utf8")).projects ?? []; } catch { return []; }
}

function writeRegistry(slug: string, projects: RegisteredProject[]): void {
  writeJsonAtomic(path.join(blueprintDir(slug), "projects.json"), { projects });
}

function register(slug: string, project: string, version: string): void {
  if (!fs.existsSync(blueprintDir(slug))) return;
  const list = readRegistry(slug);
  const now = new Date().toISOString();
  const hit = list.find((p) => p.path === project);
  if (hit) { hit.version = version; hit.updated_at = now; } else list.push({ path: project, version, created_at: now });
  writeRegistry(slug, list);
}

/** The projects born from `slug` whose folder is still there and still says
 *  so; the others leave the registry. */
export function liveProjects(slug: string): RegisteredProject[] {
  const list = readRegistry(slug);
  const live = list.filter((p) => readOrigin(p.path)?.slug === slug);
  if (live.length !== list.length) writeRegistry(slug, live);
  return live;
}

// ─── projects ──────────────────────────────────────────────────────────────

/** The blueprint a project was born from, as its .nirvana/project.yaml records it. */
export function readOrigin(project: string): ProjectBlueprint | null {
  try { return JSON.parse(fs.readFileSync(path.join(project, ".nirvana", "project.yaml"), "utf8")).blueprint ?? null; } catch { return null; }
}

function rulesBlock(slug: string, version: string, rules: string): string {
  return [BLOCK_BEGIN, `<!-- blueprint ${slug} ${version}: the rules of the blueprint this project was born from; nrv blueprint update replaces this block -->`, rules.trim(), BLOCK_END, ""].join("\n");
}

/** `text` with the rules block in place: the first one replaced, any other
 *  removed, or appended at the end (after the engine's block) when absent.
 *  Everything outside the block stays as it is. */
export function withRulesBlock(text: string, block: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const wanted = block.split("\n").join(eol);
  let seen = false;
  const replaced = text.replace(BLOCK_RE, () => { if (seen) return ""; seen = true; return wanted; });
  if (seen) return replaced;
  const body = text.replace(/\s+$/, "");
  return body ? `${body}${eol}${eol}${wanted}` : wanted;
}

function writeRules(project: string, slug: string, version: string, rules: string): void {
  const block = rulesBlock(slug, version, rules);
  for (const name of contractFilesIn(project)) {
    const file = path.join(project, name);
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const next = withRulesBlock(text, block);
    if (next !== text) fs.writeFileSync(file, next, "utf8");
  }
}

/** Copy one file, keeping its executable bit. Whatever is at the destination
 *  goes first, so a link there is replaced, never written through. */
function copyFileSafe(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.rmSync(to, { force: true });
  fs.copyFileSync(from, to);
  if (process.platform !== "win32" && (fs.statSync(from).mode & 0o111)) fs.chmodSync(to, 0o755);
}

const copyInto = (src: string, dst: string, rel: string) => copyFileSafe(abs(src, rel), abs(dst, rel));

/** A file's hash, or null when it is not there. */
function hashOf(file: string): string | null {
  try { return sha256(fs.readFileSync(file)); } catch { return null; }
}

/** Is `dir` a place a new project can be made: absent, or empty but for git's
 *  folder and the system's litter? */
function isFreshFolder(dir: string): boolean {
  if (!fs.existsSync(dir)) return true;
  if (!fs.statSync(dir).isDirectory()) return false;
  return fs.readdirSync(dir).every((n) => [".git", ".DS_Store", "Thumbs.db"].includes(n));
}

/** `nrv init --blueprint`, before anything is created: the release opened, its
 *  requirements met and the folder fresh. Problems come back as lines. */
export function prepareBlueprintInit(spec: string, target: string): { ok: true; source: BlueprintSource } | { ok: false; problems: string[] } {
  const at = spec.lastIndexOf("@");
  const slug = at > 0 ? spec.slice(0, at) : spec;
  const version = at > 0 ? spec.slice(at + 1) : undefined;
  if (!SLUG_RE.test(slug) || (version !== undefined && !VERSION_RE.test(version))) return { ok: false, problems: [`"${spec}" is not <slug> or <slug>@<x.y.z>`] };
  let source: BlueprintSource;
  try { source = openRelease(slug, version); } catch (e) { return { ok: false, problems: [(e as Error).message] }; }
  const problems = missingRequirements(source.manifest).map((p) => `${slug} ${source.version} requires it: ${p}`);
  if (!isFreshFolder(target)) problems.push(`${target} already has files: a project is born from a blueprint in a new or empty folder`);
  if (problems.length) { source.cleanup(); return { ok: false, problems }; }
  return { ok: true, source };
}

/** Steps 3 to 6 of a project's birth, after the usual init: the owned and seed
 *  files copied, the data folders made empty, the origin recorded in
 *  project.yaml with the hash of each owned file as it landed, the rules block
 *  in AGENTS.md, CLAUDE.md and GEMINI.md, and the project registered. */
export function applyBlueprint(project: string, source: BlueprintSource, opts: { register: boolean }): { owned: number; seed: number; data: number } {
  const m = source.manifest;
  const { owned, seed } = contentFiles(source.dir, m);
  for (const f of [...owned, ...seed]) copyInto(source.dir, project, f);
  for (const d of m.files.data) fs.mkdirSync(abs(project, d), { recursive: true });
  // A blueprint that brings .claude/settings.json gets the dotenv rules back.
  if ([...owned, ...seed].includes(".claude/settings.json")) ensureClaudeDenyRules(project);
  const rules = agentsText(source.dir, m);
  if (rules.error) throw new Error(rules.error);
  writeRules(project, m.slug, source.version, rules.text!);
  const now = new Date().toISOString();
  new ProjectService().setBlueprint(project, {
    slug: m.slug, name: m.name, version: source.version, check: m.check,
    owned: Object.fromEntries(owned.map((f) => [f, hashOf(abs(project, f))!])), created_at: now,
  });
  if (opts.register) register(m.slug, fs.realpathSync(project), source.version);
  return { owned: owned.length, seed: seed.length, data: m.files.data.length };
}

export interface ProjectStatus {
  project: string;
  blueprint: string;
  name: string;
  version: string;
  in_library: boolean;
  latest: string | null;
  newer: boolean;
  /** Owned files the person changed since they were copied. */
  changed: string[];
  /** Owned files the person removed. */
  missing: string[];
  /** New versions an update left beside a changed file. */
  blueprint_new: string[];
}

export function projectStatus(project: string): ProjectStatus {
  const root = path.resolve(project);
  const origin = readOrigin(root);
  if (!origin) throw new Error(`${root} was not born from a blueprint (its .nirvana/project.yaml names none)`);
  const changed: string[] = [];
  const missing: string[] = [];
  for (const [f, h] of Object.entries(origin.owned)) {
    const now = hashOf(abs(root, f));
    if (now === null) missing.push(f); else if (now !== h) changed.push(f);
  }
  const dir = blueprintDir(origin.slug);
  const inLibrary = fs.existsSync(path.join(dir, MANIFEST_FILE));
  const latest = inLibrary ? latestVersion(dir) : null;
  const blueprintNew = Object.keys(origin.owned).map((f) => `${f}${UPDATE_LEFTOVER}`).filter((f) => fs.existsSync(abs(root, f)));
  return {
    project: root, blueprint: origin.slug, name: origin.name, version: origin.version, in_library: inLibrary, latest,
    newer: !!latest && Bun.semver.order(latest, origin.version) > 0, changed, missing, blueprint_new: blueprintNew,
  };
}

export type UpdateAction =
  | { action: "replace"; path: string }
  | { action: "add"; path: string }
  | { action: "beside"; path: string; beside: string }
  | { action: "remove"; path: string }
  | { action: "keep"; path: string }
  | { action: "data"; path: string }
  | { action: "rules"; path: string };

export interface UpdateResult { project: string; blueprint: string; from: string; to: string; dry_run: boolean; actions: UpdateAction[]; backup: string | null; up_to_date: boolean }

/** The manifest of release `version` of library blueprint `slug`, read from
 *  its zip, or null when that release is not there. */
function releaseManifest(slug: string, version: string): BlueprintManifest | null {
  try {
    const entry = readZip(fs.readFileSync(path.join(blueprintDir(slug), "releases", `${version}.zip`))).find((e) => e.name === MANIFEST_FILE);
    return entry ? parseManifest(Buffer.from(entry.data).toString("utf8")).manifest ?? null : null;
  } catch { return null; }
}

/** Is anything at `p`, a link pointing nowhere included? */
function present(p: string): boolean {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

/**
 * Bring a project to another release of its blueprint. An owned file the
 * person did not change is replaced; one they changed stays, with the new
 * version beside it as `<file>.blueprint-new`; one the new version drops is
 * removed only when unchanged. A data folder the new version brings is made
 * empty; seed files and existing data are never touched. Before any change,
 * what will change is copied to `.nirvana/blueprint-backups/<date>/`.
 */
export function updateProject(project: string, opts: { to?: string; dryRun?: boolean } = {}): UpdateResult {
  const root = path.resolve(project);
  const origin = readOrigin(root);
  if (!origin) throw new Error(`${root} was not born from a blueprint (its .nirvana/project.yaml names none)`);
  const source = openRelease(origin.slug, opts.to);
  try {
    const m = source.manifest;
    const base: UpdateResult = { project: root, blueprint: origin.slug, from: origin.version, to: source.version, dry_run: !!opts.dryRun, actions: [], backup: null, up_to_date: false };
    if (source.version === origin.version) return { ...base, up_to_date: true };
    const lacking = missingRequirements(m);
    if (lacking.length) throw new Error(`${origin.slug} ${source.version} requires what this computer lacks: ${lacking.join("; ")}`);

    const { owned: newOwned } = contentFiles(source.dir, m);
    const newSet = new Set(newOwned);
    const kept = new Set([...m.files.seed, ...m.files.data]);
    const actions: UpdateAction[] = [];
    const hashes: Record<string, string> = {};
    // Each owned file as the project's version released it, by versions.json.
    const released = readVersions(blueprintDir(origin.slug))?.versions.find((v) => v.version === origin.version)?.owned ?? {};
    for (const f of newOwned) {
      const incoming = sha256(fs.readFileSync(abs(source.dir, f)));
      hashes[f] = incoming;
      const current = hashOf(abs(root, f));
      const recorded = origin.owned[f];
      if (current === incoming) continue;
      // The blueprint did not change it between the two versions: nothing to
      // do, whatever the project holds now. The recorded hash stays, since it
      // is the file as it landed (a .claude/settings.json lands with the
      // dotenv rules merged, so it never equals the release's own copy).
      if (recorded !== undefined && (incoming === recorded || incoming === released[f])) { hashes[f] = recorded; continue; }
      if (recorded === undefined) actions.push(current === null ? { action: "add", path: f } : { action: "beside", path: f, beside: `${f}${UPDATE_LEFTOVER}` });
      else if (current === recorded) actions.push({ action: "replace", path: f });
      else actions.push({ action: "beside", path: f, beside: `${f}${UPDATE_LEFTOVER}` });
    }
    for (const [f, recorded] of Object.entries(origin.owned)) {
      if (newSet.has(f)) continue;
      const current = hashOf(abs(root, f));
      if (current === null) continue;
      // A file the new version moves to seed or data is the project's from now on.
      if (current === recorded && ![...kept].some((e) => under(f, e))) actions.push({ action: "remove", path: f });
      else actions.push({ action: "keep", path: f });
    }
    // Data folders new in this version are made empty. One the project's
    // version already had stays as the person left it, removed or not; seed
    // files are never added, for the same reason.
    const before = releaseManifest(origin.slug, origin.version);
    for (const d of m.files.data) {
      if (before?.files.data.some((e) => under(d, e))) continue;
      if (!present(abs(root, d))) actions.push({ action: "data", path: d });
    }
    for (const name of contractFilesIn(root)) actions.push({ action: "rules", path: name });
    const result: UpdateResult = { ...base, actions };
    if (opts.dryRun) return result;

    // The backup: every file this update changes or removes, as it is now.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = path.join(root, ".nirvana", "blueprint-backups", stamp);
    const toBackUp = new Set<string>([".nirvana/project.yaml"]);
    for (const a of actions) {
      if (a.action === "replace" || a.action === "remove" || a.action === "rules") toBackUp.add(a.path);
      if (a.action === "beside") toBackUp.add(a.beside);
    }
    for (const f of toBackUp) if (fs.existsSync(abs(root, f))) copyInto(root, backup, f);
    result.backup = backup;

    let settingsWritten = false;
    for (const a of actions) {
      if (a.action === "replace" || a.action === "add") { copyInto(source.dir, root, a.path); settingsWritten ||= a.path === ".claude/settings.json"; }
      else if (a.action === "beside") copyFileSafe(abs(source.dir, a.path), abs(root, a.beside));
      else if (a.action === "data") fs.mkdirSync(abs(root, a.path), { recursive: true });
      else if (a.action === "remove") {
        fs.rmSync(abs(root, a.path), { force: true });
        // Folders the removal left empty go too, up to the project.
        for (let d = path.dirname(abs(root, a.path)); d !== root && isInside(d, root); d = path.dirname(d)) {
          try { fs.rmdirSync(d); } catch { break; }
        }
      }
    }
    if (settingsWritten) ensureClaudeDenyRules(root);
    for (const a of actions) if (a.action === "replace" || a.action === "add") hashes[a.path] = hashOf(abs(root, a.path))!;
    const rules = agentsText(source.dir, m);
    if (rules.error) throw new Error(rules.error);
    writeRules(root, m.slug, source.version, rules.text!);
    new ProjectService().setBlueprint(root, { ...origin, name: m.name, version: source.version, check: m.check, owned: hashes, updated_at: new Date().toISOString() });
    register(m.slug, fs.realpathSync(root), source.version);
    return result;
  } finally { source.cleanup(); }
}

/** Split a command line into a program and its arguments: whitespace
 *  separates, single and double quotes group. No shell, so no expansion. */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (const ch of cmd) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; has = true; }
    else if (/\s/.test(ch)) { if (has || cur) out.push(cur); cur = ""; has = false; }
    else cur += ch;
  }
  if (has || cur) out.push(cur);
  return out;
}

export interface CheckRun { command: string; exit_code: number | null; output: string }

/** How a check starts: a program and its arguments, or why it cannot start. */
export type CheckLaunch = { program: string; args: string[] } | { refused: string };

/** What planCheck asks of the computer, so the Windows decision is testable anywhere. */
export interface CheckHost {
  platform: NodeJS.Platform;
  pathValue: string;
  isFile(p: string): boolean;
  /** The program and leading arguments a Windows launcher (.cmd/.bat) names,
   *  when its shape can be read with certainty; null otherwise. */
  readLauncher(file: string): { program: string; args: string[] } | null;
}

const thisHost = (): CheckHost => ({
  platform: process.platform,
  pathValue: process.env.PATH ?? "",
  isFile: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  readLauncher: resolveShimTarget,
});

/**
 * The program a check starts and its arguments. On Windows a batch file
 * (`.cmd`, `.bat`) starts only through cmd.exe, which re-reads every argument,
 * and a check never runs through a shell. A launcher whose program can be read
 * (the npm, pnpm and yarn shims: `npm test` is `node npm-cli.js test`) starts
 * that program directly, as nrv starts the runtimes' CLIs; any other batch
 * file is refused with the reason. Elsewhere the command is used as split.
 */
export function planCheck(command: string, cwd: string, host: CheckHost = thisHost()): CheckLaunch {
  const [program, ...args] = splitCommand(command);
  if (host.platform !== "win32") return { program, args };
  const w = path.win32;
  const bases = /[\\/]/.test(program) || /^[A-Za-z]:/.test(program)
    ? [w.resolve(cwd, program)]
    : host.pathValue.split(";").filter(Boolean).map((d) => w.join(d, program));
  for (const base of bases) {
    const candidates = [...(w.extname(base) ? [base] : []), ...[".com", ".exe", ".bat", ".cmd"].map((e) => base + e)];
    const file = candidates.find((c) => host.isFile(c));
    if (!file) continue;
    if (!/\.(bat|cmd)$/i.test(file)) return { program: file, args };
    const target = host.readLauncher(file);
    if (target) return { program: target.program, args: [...target.args, ...args] };
    return { refused: `the check's program "${program}" is ${w.basename(file)}, a Windows batch file: it starts only through cmd.exe, and a blueprint's check never runs through a shell. Make the check call the program the batch file runs (node, bun or python with its script, for example).` };
  }
  // Not found: the spawn reports it.
  return { program, args };
}

/** Run a blueprint's `check` in `dir`: one program and its arguments, no shell. */
export function runCheck(dir: string, command: string, timeoutMs = 10 * 60_000): CheckRun {
  const plan = planCheck(command, dir);
  if ("refused" in plan) return { command, exit_code: null, output: `${plan.refused}\n` };
  const r = spawnSync(plan.program, plan.args, { cwd: dir, encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `${r.error.message}\n` : ""}`;
  return { command, exit_code: r.error ? null : r.status, output };
}

/** `validate --run`: a project created in a temporary folder by the usual init
 *  and the blueprint's copy, then its `check`. Nothing is registered. */
export function trialRun(dir: string, m: BlueprintManifest): { check: CheckRun | null; problems: string[] } {
  const problems = missingRequirements(m);
  if (problems.length) return { check: null, problems };
  if (!m.check) return { check: null, problems: ["the manifest declares no check"] };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-blueprint-run-"));
  try {
    const project = path.join(tmp, m.slug);
    const init = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, path.join(SKILLS_ROOT, "_shared", "scripts", "init-project.ts"), project], {
      encoding: "utf8", windowsHide: true, timeout: 120_000,
      // The trial project is thrown away: Orca must not register it as a workspace.
      env: { ...process.env, NIRVANA_SKILLS_DIR: SKILLS_ROOT, NIRVANA_ORCA_HOST: "off" },
    });
    if (init.status !== 0) return { check: null, problems: [`the usual init failed: ${(init.stderr || init.stdout || "").trim().split("\n").pop()}`] };
    applyBlueprint(project, { dir, manifest: m, version: m.version, cleanup: () => {} }, { register: false });
    return { check: runCheck(project, m.check), problems: [] };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ─── the library ───────────────────────────────────────────────────────────

/** A slug of the library, else a folder (write `./<name>` for a folder whose
 *  name is also a slug of the library). */
export function resolveBlueprintArg(arg: string): { folder: string; library: boolean } {
  if (SLUG_RE.test(arg) && fs.existsSync(blueprintDir(arg))) return { folder: blueprintDir(arg), library: true };
  const folder = path.resolve(arg);
  return { folder, library: path.dirname(folder) === path.resolve(blueprintsDir()) };
}

export interface BlueprintSummary {
  slug: string;
  name: string;
  description: string;
  version: string | null;
  projects: number;
}

export function listBlueprints(): BlueprintSummary[] {
  const root = blueprintsDir();
  if (!fs.existsSync(root)) return [];
  const out: BlueprintSummary[] = [];
  for (const slug of fs.readdirSync(root).sort()) {
    const dir = path.join(root, slug);
    if (!SLUG_RE.test(slug) || !fs.existsSync(path.join(dir, MANIFEST_FILE))) continue;
    let name = slug;
    let description = "";
    try { const raw = parseYaml(fs.readFileSync(path.join(dir, MANIFEST_FILE), "utf8")); name = String(raw?.name ?? slug); description = String(raw?.description ?? ""); } catch { /* listed by slug */ }
    out.push({ slug, name, description, version: latestVersion(dir), projects: liveProjects(slug).length });
  }
  return out;
}

export interface BlueprintDetail {
  slug: string;
  /** The working copy in the library: edited there, then released. */
  folder: string;
  name: string;
  description: string;
  version: string | null;
  requires: BlueprintManifest["requires"];
  files: BlueprintManifest["files"] & { owned_files: string[]; seed_files: string[] };
  agents: string;
  check: string | null;
  scripts: string[];
  runtime_config: string[];
  versions: Array<{ version: string; released_at: string; notes: string }>;
  projects: Array<{ path: string; version: string }>;
}

export function showBlueprint(slug: string): BlueprintDetail {
  const dir = blueprintDir(slug);
  const parsed = readManifest(dir);
  if (!parsed.manifest) throw new Error(fs.existsSync(dir) ? `the blueprint "${slug}" has an invalid manifest: ${parsed.errors.join("; ")}` : `there is no blueprint "${slug}" in the library (nrv blueprint list shows them)`);
  const m = parsed.manifest;
  const { owned, seed } = contentFiles(dir, m);
  return {
    slug, folder: path.resolve(dir), name: m.name, description: m.description, version: latestVersion(dir), requires: m.requires,
    files: { ...m.files, owned_files: owned, seed_files: seed }, agents: m.agents, check: m.check,
    scripts: scriptsIn(dir, [...owned, ...seed]), runtime_config: runtimeConfigIn([...owned, ...seed]),
    versions: (readVersions(dir)?.versions ?? []).map((v) => ({ version: v.version, released_at: v.released_at, notes: v.notes })).reverse(),
    projects: liveProjects(slug).map((p) => ({ path: p.path, version: p.version })),
  };
}

export function removeBlueprint(slug: string): { slug: string; projects: number } {
  const dir = blueprintDir(slug);
  if (!SLUG_RE.test(slug) || !fs.existsSync(path.join(dir, MANIFEST_FILE))) throw new Error(`there is no blueprint "${slug}" in the library`);
  const projects = liveProjects(slug).length;
  fs.rmSync(dir, { recursive: true, force: true });
  return { slug, projects };
}

/** A zip `install` accepts: the newest release's files at the top, with
 *  versions.json and every release, under one folder named for the slug. */
export function exportBlueprint(slug: string, out?: string): { file: string; version: string } {
  const dir = blueprintDir(slug);
  const version = latestVersion(dir);
  if (!version) throw new Error(fs.existsSync(dir) ? `the blueprint "${slug}" has no release to export: nrv blueprint release ${slug} --version 1.0.0 --notes "<what it is>"` : `there is no blueprint "${slug}" in the library`);
  const versions = readVersions(dir)!;
  const entries: ZipEntry[] = [];
  for (const e of readZip(fs.readFileSync(path.join(dir, "releases", `${version}.zip`)))) entries.push({ name: `${slug}/${e.name}`, data: e.data, mtime: ZIP_MTIME, mode: e.mode ?? 0o644 });
  entries.push({ name: `${slug}/versions.json`, data: Buffer.from(`${JSON.stringify(versions, null, 2)}\n`), mtime: ZIP_MTIME, mode: 0o644 });
  for (const v of versions.versions) entries.push({ name: `${slug}/releases/${v.version}.zip`, data: fs.readFileSync(path.join(dir, "releases", `${v.version}.zip`)), mtime: ZIP_MTIME, mode: 0o644 });
  const file = path.resolve(out ?? `${slug}-${version}.blueprint.zip`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, writeZip(entries));
  return { file, version };
}

/** Install a blueprint folder or zip into the library after the static gate.
 *  Only files are copied; nothing of the blueprint runs, its check included. */
export function installBlueprint(src: string, opts: { force?: boolean } = {}): { slug: string; version: string | null; folder: string; report: GateReport } {
  const input = path.resolve(src);
  if (!fs.existsSync(input)) throw new Error(`${input} does not exist`);
  let tmp: string | null = null;
  try {
    let root = input;
    if (fs.statSync(input).isFile()) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-blueprint-install-"));
      unpack(readZip(fs.readFileSync(input)), tmp);
      const top = fs.readdirSync(tmp);
      root = fs.existsSync(path.join(tmp, MANIFEST_FILE)) ? tmp : top.length === 1 && fs.existsSync(path.join(tmp, top[0], MANIFEST_FILE)) ? path.join(tmp, top[0]) : "";
      if (!root) throw new Error(`${input} holds no ${MANIFEST_FILE} at its top or in its one folder`);
    }
    const report = validateFolder(root);
    if (!report.ok) throw new GateError(`the blueprint does not pass the gate, so it was not installed`, report);
    const m = report.manifest!;
    const dest = blueprintDir(m.slug);
    if (path.resolve(root) === path.resolve(dest)) throw new Error(`${root} is already the library's copy of "${m.slug}"`);
    if (fs.existsSync(dest) && !opts.force) throw new Error(`the library already has "${m.slug}" (${latestVersion(dest) ?? "unreleased"}): --force replaces it, keeping the list of its projects`);
    const projects = fs.existsSync(path.join(dest, "projects.json")) ? fs.readFileSync(path.join(dest, "projects.json")) : null;
    const stage = path.join(path.dirname(dest), `.${m.slug}.installing-${process.pid}`);
    fs.rmSync(stage, { recursive: true, force: true });
    const files = releaseFiles(root, m);
    const versions = readVersions(root);
    if (versions) files.push("versions.json", ...versions.versions.map((v) => `releases/${v.version}.zip`));
    for (const f of files) copyInto(root, stage, f);
    if (projects) fs.writeFileSync(path.join(stage, "projects.json"), projects);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(stage, dest);
    return { slug: m.slug, version: latestVersion(dest), folder: dest, report };
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ─── a new blueprint ───────────────────────────────────────────────────────

/** Top-level folders `new --from` proposes as the blueprint's own (owned) and
 *  as the person's data (data); everything else is proposed as seed. */
const OWNED_NAMES = new Set(["method", "methods", "scripts", "bin", "tools", "templates", "prompts", "playbooks", "checklists", "tests", "test"]);
const DATA_NAMES = new Set(["data", "clients", "customers", "inputs", "input", "uploads", "private", "personal", "leads", "contacts", "cases", "records", "raw"]);
/** What `new --from` proposes to exclude, besides `.git` and `node_modules`, which never enter. */
const DEFAULT_EXCLUDE = ["outputs/", ".harness-logs/", ".maestro-logs/", "**/__pycache__/", "**/.venv/"];

/** A project's own lines of an instruction file: the engine's blocks removed
 *  (each with the end project-contract.ts gives it), a blueprint block reduced to
 *  its rules. */
export function ownLines(text: string): string {
  let out = text;
  for (let guard = 0; guard < 32; guard++) {
    const m = /<!-- nirvana-os:([a-z-]+):v(\d+)[^>]*-->/.exec(out);
    if (!m) break;
    const start = m.index;
    const bodyStart = start + m[0].length;
    const after = out.slice(bodyStart);
    const nextOpen = after.search(/<!-- nirvana-os:[a-z-]+:v\d+/);
    const close = `<!-- /nirvana-os:${m[1]} -->`;
    const closeAt = after.indexOf(close);
    let end: number;
    let keep = "";
    if (closeAt >= 0 && (nextOpen < 0 || closeAt < nextOpen)) {
      end = bodyStart + closeAt + close.length;
      if (m[1] === "blueprint") keep = after.slice(0, closeAt).replace(/^\s*<!-- blueprint [^>]*-->\s*/, "").trim();
    } else {
      const sentinel = blockEnd(m[0]);
      const s = sentinel ? after.indexOf(sentinel) : -1;
      const cut = Math.min(s >= 0 && (nextOpen < 0 || s < nextOpen) ? s + sentinel!.length : Infinity, nextOpen >= 0 ? nextOpen : Infinity);
      end = Number.isFinite(cut) ? bodyStart + cut : out.length;
    }
    const head = out.slice(0, start).replace(/(?:\n\s*---\s*)?\s*$/, "");
    out = [head, keep, out.slice(end).replace(/^\s*/, "")].filter(Boolean).join("\n\n");
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

const nameFromSlug = (slug: string) => slug.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
const flow = (items: string[]) => `[${items.map((i) => JSON.stringify(i)).join(", ")}]`;

function manifestText(p: { slug: string; name: string; description: string; owned: string[]; seed: string[]; data: string[]; exclude: string[] }): string {
  const [maj, min] = engineVersion().split(".");
  return [
    "# The blueprint's manifest. Check every line before the first release:",
    `#   nrv blueprint validate ${p.slug}`,
    `#   nrv blueprint release ${p.slug} --version 1.0.0 --notes "<what it is>"`,
    `schema_version: ${BLUEPRINT_SCHEMA}`,
    `slug: ${p.slug}`,
    `name: ${JSON.stringify(p.name)}`,
    `description: ${JSON.stringify(p.description)}`,
    "version: 0.0.0                   # written by nrv blueprint release",
    "requires:",
    `  nirvana_os: ">=${maj}.${min}.0"`,
    "  programs: []                   # checked on PATH before a project is created",
    "  runtimes: any                  # or the list of runtimes the method uses",
    "  library:                       # businesses, squads and mind-clones it depends on",
    "    businesses: []",
    "    squads: []",
    "    mind-clones: []",
    "files:",
    `  owned: ${flow(p.owned)}        # the blueprint's: an update replaces them where the person did not change them`,
    `  seed: ${flow(p.seed)}          # copied once; then the project's own`,
    `  data: ${flow(p.data)}          # created empty; never touched`,
    `  exclude: ${flow(p.exclude)}    # never enter the blueprint (.git, node_modules and .nirvana/ never do)`,
    `agents: ${DEFAULT_AGENTS_FILE}`,
    "# check: bun test               # one program and its arguments, no shell: proves a fresh project works",
    "",
  ].join("\n");
}

export interface NewResult {
  slug: string;
  folder: string;
  from: string | null;
  owned: string[];
  seed: string[];
  data: string[];
  exclude: string[];
  left_out: Array<{ path: string; reason: string }>;
}

/** A blueprint in the library: a skeleton, or, with `from`, the four classes
 *  proposed from a project. Never copies exclude, data or `.nirvana/`; files
 *  with a secret or personal data are left out and named. The manifest is for
 *  the person to check before the first release. */
export function newBlueprint(slug: string, opts: { from?: string } = {}): NewResult {
  if (!SLUG_RE.test(slug)) throw new Error(`"${slug}" is not a slug: lowercase letters, digits and '-', starting with a letter or digit`);
  const dest = blueprintDir(slug);
  if (fs.existsSync(dest)) throw new Error(`the library already has "${slug}"`);
  const name = nameFromSlug(slug);
  const result: NewResult = { slug, folder: dest, from: null, owned: [], seed: [], data: [], exclude: [], left_out: [] };
  const stage = path.join(path.dirname(dest), `.${slug}.new-${process.pid}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  try {
    let rules = `# How to work in a project made from ${name}\n\n- Write here the rules every agent follows in such a project.\n`;
    let description = `What a project made from ${name} does, in one or two sentences.`;
    if (!opts.from) {
      result.seed = ["README.md"];
      fs.writeFileSync(path.join(stage, "README.md"), `# ${name}\n\n${description}\n`, "utf8");
    } else {
      const from = path.resolve(opts.from);
      if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) throw new Error(`${from} is not a folder`);
      result.from = from;
      description = `Projects like ${path.basename(from)}.`;
      const known = knownSecrets({ env: process.env, dotenvFiles: defaultDotenvFiles({ cwd: process.cwd(), projectRoot: from }) });
      // The project's own lines of its instruction file become the rules,
      // unless they carry a secret or personal data.
      for (const f of ["AGENTS.md", "CLAUDE.md"]) {
        const file = path.join(from, f);
        if (!fs.existsSync(file)) continue;
        const own = ownLines(fs.readFileSync(file, "utf8"));
        if (!own) continue;
        const problems = [...scanText(own, known).map((x) => x.kind === "known" ? "secret" : x.kind), ...personalData(own)];
        if (problems.length) result.left_out.push({ path: `${f} (its own lines, for ${DEFAULT_AGENTS_FILE})`, reason: problems.join(", ") });
        else rules = `${own}\n`;
        break;
      }
      result.exclude = [...DEFAULT_EXCLUDE];
      const walked = walk(from, new Set([".nirvana"]));
      for (const l of walked.links) if (l.outside || l.dir) result.left_out.push({ path: l.path, reason: "a link" });
      const files = walked.files.filter((f) => !walked.links.some((l) => l.path === f));
      const tops = new Set<string>();
      // A data folder is proposed by its name, even empty.
      for (const name of fs.readdirSync(from)) {
        if (DATA_NAMES.has(name) && fs.lstatSync(path.join(from, name)).isDirectory()) tops.add(`data:${name}`);
      }
      for (const f of files) {
        const top = f.split("/")[0];
        const isDir = f.includes("/");
        if (excluded(f, result.exclude)) continue;
        if (isUpdateLeftover(f)) { result.left_out.push({ path: f, reason: "a new version an update left beside a changed file" }); continue; }
        if (isDir && DATA_NAMES.has(top)) continue;
        if (ENGINE_FILES.has(top) || f === ".env.example") { result.left_out.push({ path: f, reason: "nrv init makes it in every project" }); continue; }
        if (f === ".claude/settings.local.json") { result.left_out.push({ path: f, reason: "personal runtime settings" }); continue; }
        if ([MANIFEST_FILE, DEFAULT_AGENTS_FILE, "CHANGELOG.md", ...LIBRARY_FILES].includes(top)) { result.left_out.push({ path: f, reason: "the name belongs to the blueprint itself" }); continue; }
        const problems = contentFindings(from, f, known);
        if (problems.length) { result.left_out.push({ path: f, reason: problems.map((p) => p.rule).join(", ") }); continue; }
        if (f === ".claude/settings.json" && isDenyOnly(path.join(from, f))) { result.left_out.push({ path: f, reason: "nrv init makes it in every project" }); continue; }
        copyInto(from, stage, f);
        tops.add(isDir ? `${OWNED_NAMES.has(top) ? "owned" : "seed"}:${top}/` : `seed:${f}`);
      }
      for (const t of [...tops].sort()) {
        const [cls, entry] = [t.slice(0, t.indexOf(":")), t.slice(t.indexOf(":") + 1)];
        if (cls === "data") result.data.push(`${entry}/`);
        else (cls === "owned" ? result.owned : result.seed).push(entry);
      }
    }
    fs.writeFileSync(path.join(stage, MANIFEST_FILE), manifestText({ slug, name, description, owned: result.owned, seed: result.seed, data: result.data, exclude: result.exclude }), "utf8");
    fs.writeFileSync(path.join(stage, DEFAULT_AGENTS_FILE), rules, "utf8");
    fs.writeFileSync(path.join(stage, "CHANGELOG.md"), "# Changelog\n", "utf8");
    if (!fs.existsSync(path.join(stage, "README.md"))) fs.writeFileSync(path.join(stage, "README.md"), `# ${name}\n\n${description}\n`, "utf8");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(stage, dest);
    return result;
  } catch (e) { fs.rmSync(stage, { recursive: true, force: true }); throw e; }
}

/** A `.claude/settings.json` that holds nothing but what `nrv init` writes. */
function isDenyOnly(file: string): boolean {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return Object.keys(s).length === 1 && Object.keys(s.permissions ?? {}).length === 1 && Array.isArray(s.permissions.deny)
      && s.permissions.deny.every((r: string) => r.startsWith("Read(./") && r.includes(".env"));
  } catch { return false; }
}
