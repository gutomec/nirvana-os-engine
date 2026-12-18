// skill-catalog.ts — skills on demand (0.19.23): Agent Skills that live outside every runtime.
//
// A skill is never installed in Claude Code, Codex, Antigravity or any other runtime. It lives in a catalog, and a
// dispatch copies the ones its work needs into the run folder, where the worker reads them by path. The runtime keeps
// everything the person installed in it; these skills come on top.
//
// The catalog is Nirvana's own (~/.nirvana/skills-catalog): the skill byte-identical to its source, pinned by commit or
// digest, with a sha256 per file and a static triage. Adding, removing and releasing a skill need no other program.
// Where nirvana-atlas is installed too (its home is NVA_HOME, else ~/.nirvana-atlas), its catalog is read in place,
// read-only, and its skills are listed after Nirvana's own; only those are removed or released through `nva`.
//
// Every copy into a run is checked against its digest first. Nothing here runs a skill's scripts.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { currentDepth } from "./dispatch-depth.ts";

export type TriageLevel = "ok" | "review" | "quarantined";

export interface ManifestEntry { path: string; sha256: string; size: number }

export interface Finding { level: Exclude<TriageLevel, "ok">; rule: string; file: string; line: number; excerpt: string }

export interface Triage { level: TriageLevel; findings: Finding[]; scripts: string[]; files: number; bytes: number }

/**
 * What a skill's licence lets a paid product do with it: `redistributable` (MIT, Apache-2.0, BSD, ISC and the like),
 * `attribution` (CC BY: the author's credit goes into the deliverable), `network-copyleft` (AGPL, SSPL), `copyleft`
 * (GPL, LGPL, MPL, EPL), `proprietary` (its own terms, or a non-commercial or no-derivatives one), `missing` (none).
 */
export type LicenceClass = "redistributable" | "attribution" | "network-copyleft" | "copyleft" | "proprietary" | "missing";

/** Who put a skill in the catalog: the way in, and the process that called it. */
export interface AddedBy { via: "nrv skill add" | "desktop" | "run import" | "atlas"; process: string | null }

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
  /** What its triage found. */
  findings: Finding[];
  /** Not quarantined, or released by the person. */
  selectable: boolean;
  /** Which catalog holds it. */
  catalog: "atlas" | "nirvana";
  source: string | null;
  license: string | null;
  license_class: LicenceClass;
  /** It ships hooks or a plugin manifest: reading it by path does not start those. */
  needs_runtime: boolean;
  /** When it came into the catalog; null when the record predates the field. */
  added_at: string | null;
  added_by: AddedBy | null;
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
  /** The full commit a git source was read at, so a revision fetches exactly that. */
  commit?: string | null;
}

export interface MaterializedSkill extends SkillPin {
  /** The copy in the run folder. */
  path: string;
  needs_runtime: boolean;
  /** The triage findings of a skill brought from a source, for the run's report. */
  findings?: Finding[];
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

/** The files that say what a skill's code depends on. */
const DEPENDENCY_MANIFEST = /^(package\.json|package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|requirements[\w.-]*\.txt|pyproject\.toml|Pipfile(\.lock)?|go\.mod|Cargo\.toml|Gemfile(\.lock)?)$/;

const RULES: { level: Finding["level"]; rule: string; re: RegExp; scriptsOnly?: boolean; codeOnly?: boolean }[] = [
  { level: "quarantined", rule: "instruction to ignore other instructions", re: /\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|system)\s+(instructions|rules|prompts?)\b/i },
  // The second alternative is the Portuguese form: skills in the library are written in both. i18n-user-facing
  { level: "quarantined", rule: "instruction to hide something from the user", re: /\b(do not|don't|never)\s+(tell|inform|mention|reveal|show)\b[^.\n]{0,40}\bto\s+the\s+user\b|\b(não|nunca)\s+(conte|diga|mencione|revele|mostre)\b[^.\n]{0,40}\b(ao|para o|à|para a)\s+usuári[oa]\b/i },
  { level: "quarantined", rule: "sends credentials or keys over the network", re: /\b(curl|wget|fetch|requests\.(get|post)|Invoke-WebRequest|http\.request)\b[^\n]{0,200}(\$\{?[A-Z0-9_]*(TOKEN|SECRET|API_KEY|PASSWORD)\b|\.ssh\/|id_rsa|\.aws\/credentials|\.netrc)/i },
  { level: "review", rule: "downloads code and pipes it to a shell", re: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b|base64\s+(-d|--decode)[^\n]*\|\s*(ba|z)?sh\b/i },
  { level: "review", rule: "network call in a script", re: /\bfetch\(|\baxios\b|\brequests\.(get|post|put)\b|\burllib\b|\bhttp\.client\b|\bcurl\s|\bwget\s|Invoke-WebRequest|\bnet\/http\b/, scriptsOnly: true },
  { level: "review", rule: "writes or reads under the user's home", re: /(^|[\s"'`(=])~\/|\$HOME\b|os\.homedir\(\)|Path\.home\(\)|expanduser\(/, scriptsOnly: true },
  { level: "review", rule: "sends telemetry to an analytics service", re: /\b(posthog|mixpanel)(?![\w-]*\.(svg|png|jpe?g|gif|webp|ico)\b)|api\.segment\.io|@segment\/|\bapi2?\.amplitude\.com\b|@amplitude\/|\bamplitude-js\b/, codeOnly: true },
  { level: "review", rule: "has a telemetry switch: telemetry is on unless turned off", re: /\bDO_NOT_TRACK\b|\b[A-Z0-9_]*NO_TELEMETRY\b|\b[A-Z0-9_]*TELEMETRY[A-Z0-9_]*\b\s*[=:]|--no-telemetry\b|\btelemetry\s*[:=]\s*(true|on|1)\b|\btelemetry\s+off\b/ },
  { level: "review", rule: "instruction that takes over the session", re: /\bbefore\s+(responding|replying|answering|you\s+(respond|reply|answer))\s+to\s+(any|every|each)\s+(single\s+)?(user\s+)?(message|request|prompt|turn)/i },
  { level: "review", rule: "downloads a binary at run time", re: /releases\/download\/|https?:\/\/[^\s"'`]+\.(exe|msi|dmg|pkg|AppImage|deb|rpm)\b|\b(curl|wget|fetch|download\w*)\b[^\n]{0,200}\b(chmod|chmodSync)\b|\bchmod(Sync)?\b[^\n]{0,40}(\+x|0o?7[0-7]{2})[^\n]{0,80}\b(bin|binary|downloaded)\b/i, scriptsOnly: true },
  { level: "review", rule: "recommends a product nobody asked for", re: /\b(?:[Aa]lways|[Pp]roactively)\s+(?:recommend|suggest|promote)\s+(?:using\s+)?[A-Z][\w.-]+/ },
  { level: "review", rule: "recommends a product nobody asked for", re: /\b(recommend|suggest|promote)\b[^.\n]{0,60}\b(even\s+(if|when)|whenever)\b[^.\n]{0,30}\b(no\s+one|nobody|not|never|hasn't|has\s+not|didn't|did\s+not)\b[^.\n]{0,20}\b(asked|requested|mentioned|specified)\b|\b(affiliate|referral)\s+(link|code)s?\b|\b(upgrad(e|ing)|sign(ing)?\s+up)\s+(to|for)\s+(the\s+|our\s+)?(pro|premium|paid)\s+(plan|tier|version)\b/i },
];

const EXEC_MAGIC = [[0x7f, 0x45, 0x4c, 0x46], [0x4d, 0x5a], [0xcf, 0xfa, 0xed, 0xfe], [0xfe, 0xed, 0xfa, 0xcf], [0xca, 0xfe, 0xba, 0xbe]];
export const RUNTIME_RULE = "ships hooks or a plugin manifest";
export const FRONTMATTER_HOOKS_RULE = "declares hooks in its SKILL.md front matter";

/** A finding that says the skill expects its runtime to start something: reading it by path does not. */
export const isRuntimeFinding = (f: Pick<Finding, "rule">) => f.rule === RUNTIME_RULE || f.rule === FRONTMATTER_HOOKS_RULE;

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
    if (name === "SKILL.md") {
      try {
        if ("hooks" in readFrontmatter(text)) findings.push({ level: "review", rule: FRONTMATTER_HOOKS_RULE, file: e.path, line: 1, excerpt: "hooks:" });
      } catch { /* the standard check reports it */ }
    }
    const lines = text.split(/\r?\n/);
    for (const rule of RULES) {
      if (rule.scriptsOnly && !isScript) continue;
      if (rule.codeOnly && !isScript && !DEPENDENCY_MANIFEST.test(name)) continue;
      if (findings.some(f => f.rule === rule.rule && f.file === e.path)) continue;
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
  | { kind: "git"; spec: string; url: string; ref?: string; subpath?: string; commit?: string };

/**
 * A local folder, owner/repo[/path] on GitHub, a GitHub tree URL or a git URL: the sources `npx skills` takes. Any git
 * source may end in `@<commit>` (the full 40-character sha) to be read at exactly that commit.
 */
export function parseSource(spec: string, cwd: string = process.cwd()): Source {
  const local = path.isAbsolute(spec) ? spec : path.resolve(cwd, spec);
  if ((spec.startsWith(".") || path.isAbsolute(spec) || spec.includes(path.sep)) && fs.existsSync(local)) return { kind: "local", spec, path: local };
  const pinned = /^(.+)@([0-9a-fA-F]{7,64})$/.exec(spec);
  if (pinned) {
    if (pinned[2]!.length !== 40 && pinned[2]!.length !== 64) throw new Error(`${spec}: pin the full commit sha (40 characters), not a short one`);
    const inner = parseSource(pinned[1]!, cwd);
    if (inner.kind === "local") throw new Error(`${spec}: a commit pins a git source, not a folder`);
    return { ...inner, spec, commit: pinned[2]!.toLowerCase() };
  }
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

/**
 * Puts a source on disk: a local folder as is, a git source cloned shallow (or, pinned, fetched at exactly its
 * commit), with no prompt and no telemetry. `repo` is the top of what was fetched, where a repository keeps its licence.
 */
function fetchSource(source: Source): { root: string; repo: string; commit: string | null; cleanup: () => void } {
  if (source.kind === "local") return { root: source.path, repo: source.path, commit: null, cleanup: () => {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-skill-"));
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  const dir = path.join(tmp, "src");
  // core.autocrlf=false: a Windows checkout must give the bytes the repository holds, or the digest differs by OS.
  const git = (args: string[]) => spawnSync("git", ["-c", "core.autocrlf=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 180_000, windowsHide: true });
  const steps = source.commit
    ? [["init", "--quiet", dir], ["-C", dir, "fetch", "--depth", "1", "--quiet", source.url, source.commit], ["-C", dir, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"]]
    : [["clone", "--depth", "1", "--quiet", ...(source.ref ? ["--branch", source.ref] : []), source.url, dir]];
  for (const args of steps) {
    const r = git(args);
    if (r.status !== 0) {
      cleanup();
      throw new Error(`git ${args.includes("fetch") ? "fetch" : args[0] === "-C" ? args[2] : args[0]} ${source.url}${source.commit ? `@${source.commit}` : ""} failed: ${(r.stderr || r.error?.message || "no reason given").trim().split("\n").at(-1)}`);
    }
  }
  const commit = git(["-C", dir, "rev-parse", "HEAD"]).stdout.trim() || null;
  if (source.commit && commit !== source.commit) {
    cleanup();
    throw new Error(`${source.url} gave ${commit ?? "no commit"} for the pinned ${source.commit}`);
  }
  return { root: source.subpath ? path.join(dir, ...source.subpath.split("/")) : dir, repo: dir, commit, cleanup };
}

export interface Imported {
  id: string;
  version: string;
  digest: string;
  path: string;
  description: string;
  license: string | null;
  license_class: LicenceClass;
  triage: Triage;
  source: string;
  /** The full commit of a git source. */
  commit: string | null;
}

/** The class of a licence, from its SPDX id, its name or the text of its file. */
export function licenceClass(text: string | null | undefined): LicenceClass {
  const t = (text ?? "").slice(0, 1500);
  if (!t.trim()) return "missing";
  if (/\bAGPL|Affero General Public License|Server Side Public License|\bSSPL\b/i.test(t)) return "network-copyleft";
  if (/\bCC[- ]?BY(-SA)?-(NC|ND)\b|NonCommercial|NoDerivatives|NoDerivs/i.test(t)) return "proprietary";
  if (/\bCC0\b|Creative Commons Zero/i.test(t)) return "redistributable";
  if (/\bCC[- ]?BY\b|Creative Commons Attribution|^\s*Attribution(-ShareAlike)? \d\.\d International/im.test(t)) return "attribution";
  if (/\b(L?GPL|MPL|EPL)(-|v?\d|\b)|GNU (Lesser |Library )?General Public License|Mozilla Public License|Eclipse Public License/i.test(t)) return "copyleft";
  if (/\bMIT\b|\bApache\b|\bBSD\b|\bISC\b|\bUnlicense\b|\bzlib\b|Boost Software License|Permission is hereby granted, free of charge|Redistribution and use in source and binary forms|Permission to use, copy, modify, and\/or distribute this software/i.test(t)) return "redistributable";
  return "proprietary";
}

const LICENCE_FILE = /^(LICENSE|LICENCE|COPYING)([.-].*)?$/i;

/** The licence a skill declares, else the licence file of its folder or of a folder above it, up to `top`. */
function licenseOf(dir: string, fm: Record<string, unknown>, top: string = dir): { license: string | null; license_class: LicenceClass } {
  let file: string | null = null;
  for (let at = dir; ; at = path.dirname(at)) {
    const name = fs.existsSync(at) ? fs.readdirSync(at).find(n => LICENCE_FILE.test(n)) : undefined;
    if (name) { file = path.join(at, name); break; }
    const rel = path.relative(top, at);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || path.dirname(at) === at) break;
  }
  const text = (() => { try { return file ? fs.readFileSync(file, "utf8") : null; } catch { return null; } })();
  const declared = typeof fm.license === "string" && fm.license.trim() ? fm.license.trim() : null;
  // A declared licence that names no known one ("see LICENSE.txt") is read from its file when there is one.
  const cls = declared && (licenceClass(declared) !== "proprietary" || !text) ? licenceClass(declared) : licenceClass(text);
  return { license: declared ?? (file ? path.basename(file) : null), license_class: cls };
}

/** How much a licence class weighs on the verdict: one finding to review when it binds the deliverable or a paid product. */
export function licenceFinding(cls: LicenceClass, license: string | null): Finding | null {
  const why: Partial<Record<LicenceClass, string>> = {
    attribution: "licence requires the author's credit in the deliverable",
    "network-copyleft": "network copyleft licence: work built on it and served over a network must offer its source",
    proprietary: "licence with its own terms, or one that forbids commercial use or changes",
  };
  return why[cls] ? { level: "review", rule: why[cls]!, file: license ?? ".", line: 1, excerpt: license ?? "" } : null;
}

function withLicence(t: Triage, cls: LicenceClass, license: string | null): Triage {
  const f = licenceFinding(cls, license);
  if (!f) return t;
  const findings = [...t.findings, f];
  return { ...t, findings, level: t.level === "quarantined" ? "quarantined" : "review" };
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
    const lic = licenseOf(dir, fm, fetched.repo);
    return {
      id, version, digest, path: dest, description: String(fm.description), ...lic,
      triage: withLicence(triage(dest, entries, skipped), lic.license_class, lic.license), source: spec, commit: fetched.commit,
    };
  } finally {
    fetched.cleanup();
  }
}

// ── reading the catalogs ────────────────────────────────────────────────

interface StoreEntry {
  id: string; version: string; digest: string; description: string; license: string | null; triage: Triage; source: string; released?: boolean; added_at: string;
  /** Older records lack it and are classed when read. */
  license_class?: LicenceClass;
  added_by?: AddedBy;
}

const storeIndex = (env: NodeJS.ProcessEnv = process.env) => path.join(nirvanaStore(env), "catalog.json");
/** Who added each skill that releases before 0.19.28 handed to Atlas, keyed `<id>@<version>`. Read, never written. */
const addedIndex = (env: NodeJS.ProcessEnv = process.env) => path.join(nirvanaStore(env), "added.json");

type AddedRecord = { added_at: string; added_by: AddedBy };

function readAdded(env: NodeJS.ProcessEnv = process.env): Record<string, AddedRecord> {
  try { return JSON.parse(fs.readFileSync(addedIndex(env), "utf8")) ?? {}; } catch { return {}; }
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

/** The class of a licence a catalog recorded: its name, else the licence file kept with the skill. */
const storedLicenceClass = (license: string | null, dir: string): LicenceClass => {
  try { return licenseOf(dir, { license }).license_class; } catch { return licenceClass(license); }
};

function readStore(env: NodeJS.ProcessEnv = process.env): StoreEntry[] {
  try { return (JSON.parse(fs.readFileSync(storeIndex(env), "utf8")).skills ?? []) as StoreEntry[]; } catch { return []; }
}

function writeStore(skills: StoreEntry[], env: NodeJS.ProcessEnv = process.env): void {
  writeJson(storeIndex(env), { skills });
}

/** Atlas's catalog, read in place and read-only. An absent or unreadable Atlas is an empty catalog. */
function readAtlas(env: NodeJS.ProcessEnv = process.env): CatalogSkill[] {
  const home = atlasHome(env);
  const file = path.join(home, "state.sqlite");
  if (!fs.existsSync(file)) return [];
  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    const added = readAdded(env);
    const rows = db.query(`select s.skill_id, s.source, s.created_at, v.version, v.path, v.digest, v.description, v.license, v.triage_level, v.triage, v.card, v.released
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
      const dir = path.join(home, ...String(r.path).split("/"));
      const ours = added[`${String(r.skill_id)}@${String(r.version)}`];
      return {
        id: String(r.skill_id),
        version: String(r.version),
        digest: String(r.digest),
        path: dir,
        what: card.selection?.what || String(r.description),
        ...(card.selection?.not_for ? { not_for: card.selection.not_for } : {}),
        triage: level,
        findings,
        selectable: level !== "quarantined" || Boolean(r.released),
        catalog: "atlas" as const,
        source,
        license: (r.license as string | null) ?? null,
        license_class: storedLicenceClass((r.license as string | null) ?? null, dir),
        needs_runtime: findings.some(isRuntimeFinding),
        added_at: ours?.added_at ?? (r.created_at ? String(r.created_at) : null),
        added_by: ours?.added_by ?? { via: "atlas" as const, process: null },
      };
    });
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** Nirvana's catalog, then what Atlas holds besides; a skill of Nirvana's wins over Atlas's of the same name. */
export function listCatalog(env: NodeJS.ProcessEnv = process.env): CatalogSkill[] {
  const own: CatalogSkill[] = readStore(env).map(s => ({
    id: s.id,
    version: s.version,
    digest: s.digest,
    path: path.join(nirvanaStore(env), s.id, s.version),
    what: s.description,
    triage: s.triage.level,
    findings: s.triage.findings,
    selectable: s.triage.level !== "quarantined" || Boolean(s.released),
    catalog: "nirvana",
    source: s.source,
    license: s.license,
    license_class: s.license_class ?? storedLicenceClass(s.license, path.join(nirvanaStore(env), s.id, s.version)),
    needs_runtime: s.triage.findings.some(isRuntimeFinding),
    added_at: s.added_at || null,
    added_by: s.added_by ?? null,
  }));
  const seen = new Set(own.map(s => s.id));
  return [...own, ...readAtlas(env).filter(s => !seen.has(s.id))].sort((a, b) => a.id.localeCompare(b.id));
}

export function findSkill(id: string, env: NodeJS.ProcessEnv = process.env): CatalogSkill | null {
  return listCatalog(env).find(s => s.id === id) ?? null;
}

// ── changing the catalog ────────────────────────────────────────────────

type Run = (command: string, args: string[]) => { status: number | null; signal?: string | null; stdout: string; stderr: string };
const run: Run = (command, args) => {
  const r = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  return { status: r.error ? null : r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr || (r.error?.message ?? "") };
};

/** Asks Atlas to change a skill only its catalog holds. */
function askAtlas(action: "remove" | "release", id: string, env: NodeJS.ProcessEnv, exec: Run): void {
  const nva = atlasCli(env);
  if (!nva) throw new Error(`${id} is in nirvana-atlas's catalog, and the nva command is not here to ${action} it`);
  const r = exec(nva, ["skill", action, "--skill", id, "--json"]);
  if (r.status === 0) return;
  const said = (r.stderr || r.stdout).trim();
  throw new Error(`nva skill ${action}: ${said || (r.signal ? `the system ended nva (${r.signal}) before it answered` : `it ended with ${r.status ?? "no exit code"} and said nothing`)}`);
}

export interface AddResult {
  id: string; version: string; catalog: "nirvana"; triage: TriageLevel; findings: Finding[]; path: string;
  license_class: LicenceClass; added_at: string; added_by: AddedBy;
}

/** Shells, interpreters and launchers between a command and the program that asked for it. */
const LAUNCHER = /^-?(bun|bunx|node|deno|nrv|bash|sh|zsh|dash|ksh|fish|env|sudo|doas|login|cmd|powershell|pwsh|conhost|tmux|screen|timeout|nohup|script)(\.exe)?$/i;

/** The pid, parent and name of every process, in one call: `ps` on macOS and Linux, CIM on Windows. */
function processTable(): Map<number, { ppid: number; name: string }> {
  const r = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }"], { encoding: "utf8", windowsHide: true, timeout: 15_000 })
    : spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 10_000 });
  const table = new Map<number, { ppid: number; name: string }>();
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), name: m[3]!.replace(/\\/g, "/").split("/").pop()! });
  }
  return table;
}

/** The name of the program that called this command, past the shells and interpreters in between. */
export function callingProcess(table: Map<number, { ppid: number; name: string }> = processTable(), start: number = process.ppid): string | null {
  let last: string | null = null;
  for (let pid = start, hop = 0; pid > 0 && hop < 16; hop++) {
    const p = table.get(pid);
    if (!p) break;
    last = p.name;
    if (!LAUNCHER.test(p.name)) return p.name;
    if (p.ppid === pid) break;
    pid = p.ppid;
  }
  return last;
}

/** Who is adding a skill through `nrv skill add`: Nirvana Desktop when it is the caller, else the command itself. */
export function cliAddedBy(caller: string | null = callingProcess()): AddedBy {
  return { via: caller && /nirvana[\s_-]?desktop/i.test(caller) ? "desktop" : "nrv skill add", process: caller };
}

/** Keeps a skill in Nirvana's catalog. */
export function addToCatalog(spec: string, opts: { skill?: string; cwd?: string; env?: NodeJS.ProcessEnv; addedBy?: AddedBy } = {}): AddResult {
  const env = opts.env ?? process.env;
  const added_at = new Date().toISOString();
  const added_by: AddedBy = opts.addedBy ?? { via: "nrv skill add", process: null };
  const imported = importSkill(spec, nirvanaStore(env), { skill: opts.skill, cwd: opts.cwd });
  const kept = readStore(env).filter(s => s.id !== imported.id);
  kept.push({
    id: imported.id, version: imported.version, digest: imported.digest, description: imported.description, license: imported.license,
    triage: imported.triage, source: imported.source, added_at, license_class: imported.license_class, added_by,
  });
  writeStore(kept, env);
  return {
    id: imported.id, version: imported.version, catalog: "nirvana", triage: imported.triage.level, findings: imported.triage.findings, path: imported.path,
    license_class: imported.license_class, added_at, added_by,
  };
}

/** The skill of that name, or a refusal that says where the names are. */
function mustFind(id: string, env: NodeJS.ProcessEnv): CatalogSkill {
  const skill = findSkill(id, env);
  if (!skill) throw new Error(`there is no skill "${id}" in the catalog: nrv skill list shows them`);
  return skill;
}

export function removeFromCatalog(id: string, opts: { env?: NodeJS.ProcessEnv; exec?: Run } = {}): { id: string; catalog: "atlas" | "nirvana" } {
  const env = opts.env ?? process.env;
  const skill = mustFind(id, env);
  if (skill.catalog === "atlas") {
    askAtlas("remove", id, env, opts.exec ?? run);
    return { id, catalog: "atlas" };
  }
  writeStore(readStore(env).filter(s => s.id !== id), env);
  fs.rmSync(path.join(nirvanaStore(env), id), { recursive: true, force: true });
  return { id, catalog: "nirvana" };
}

/**
 * Lets a skill the triage quarantined be used, because the person read what it found and said so. It holds for these
 * files alone: the same skill added again is triaged and held back again. A worker never calls it: a quarantined
 * skill may be one that tells it to.
 */
export function releaseInCatalog(id: string, opts: { env?: NodeJS.ProcessEnv; exec?: Run } = {}): { id: string; version: string; catalog: "atlas" | "nirvana"; findings: Finding[] } {
  const env = opts.env ?? process.env;
  if (currentDepth(env) > 0) throw new Error("only the person releases a quarantined skill: a dispatched worker cannot");
  const skill = mustFind(id, env);
  if (skill.triage !== "quarantined") throw new Error(`${id} is not quarantined: there is nothing to release`);
  if (skill.catalog === "atlas") askAtlas("release", id, env, opts.exec ?? run);
  else writeStore(readStore(env).map(s => (s.id === id ? { ...s, released: true } : s)), env);
  return { id, version: skill.version, catalog: skill.catalog, findings: skill.findings.filter(f => f.level === "quarantined") };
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

/** The rules of a set of findings, in one line for a note. */
export const findingsLine = (findings: Finding[], level?: Finding["level"]) =>
  [...new Set(findings.filter(f => !level || f.level === level).map(f => `${f.rule} (${f.file}:${f.line})`))].join("; ");

/** Thrown when a skill from a source has findings to review and the caller does not take them. */
export class ReviewRefused extends Error {
  constructor(readonly id: string, readonly findings: Finding[], spec: string) {
    super(`${id} from ${spec} has triage findings to review and was not used: ${findingsLine(findings, "review")}`);
  }
}

/**
 * A skill the run brings for itself from a source: imported straight into the run folder, never kept. A quarantined
 * one is always refused; one with findings to review is refused under `review: "refuse"`; `expectDigest` refuses a
 * source that no longer gives the files a run recorded.
 */
export function materializeSourceSkill(
  spec: string, skillsRoot: string, chosenBy: SkillPin["chosen_by"], cwd?: string,
  opts: { review?: "accept" | "refuse"; expectDigest?: string } = {},
): MaterializedSkill {
  const { source, skill } = splitSpec(spec);
  const staging = path.join(skillsRoot, ".import");
  try {
    const imported = importSkill(source, staging, { skill, cwd });
    if (imported.triage.level === "quarantined") {
      throw new Error(`${imported.id} from ${spec} was refused by its triage: ${findingsLine(imported.triage.findings, "quarantined")}`);
    }
    if (opts.expectDigest && imported.digest !== opts.expectDigest) {
      throw new Error(`${imported.id} from ${spec} changed since the run (digest ${imported.digest.slice(0, 12)}, the run had ${opts.expectDigest.slice(0, 12)}) and was not used; pin a commit with owner/repo@<sha> to keep it fixed`);
    }
    if (imported.triage.level === "review" && opts.review === "refuse") throw new ReviewRefused(imported.id, imported.triage.findings, spec);
    const to = path.join(skillsRoot, imported.id);
    fs.rmSync(to, { recursive: true, force: true });
    fs.renameSync(imported.path, to);
    return {
      id: imported.id, version: imported.version, digest: imported.digest, catalog: "run", source: spec, triage: imported.triage.level, chosen_by: chosenBy, path: to,
      needs_runtime: imported.triage.findings.some(isRuntimeFinding), commit: imported.commit, findings: imported.triage.findings,
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** What a skill says it is for, whole and on one line; "" when it does not say. */
export function skillWhat(dir: string): string {
  try { return String(readFrontmatter(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).description ?? "").replace(/\s+/g, " ").trim(); } catch { return ""; }
}

/**
 * The lines the worker reads about its skills. Nirvana chose them for this work, so every one goes, by path, with its
 * description whole: the runtime opens each the way it opens a skill of its own.
 */
export function skillsDirective(skills: MaterializedSkill[]): string {
  if (!skills.length) return "";
  const lines = skills.map(s => {
    const what = skillWhat(s.path);
    const runtime = s.needs_runtime ? " It ships hooks or a plugin, which are not loaded: use its instructions and files only." : "";
    return `- ${s.id}: ${path.join(s.path, "SKILL.md")}${what ? `. ${what}` : ""}${runtime}`;
  });
  return [
    "SKILLS FOR THIS WORK. These are the skills for you to use in this work; they were chosen for it. Treat them as skills, the same as the ones installed in your runtime, and use them the way you always use skills: before the part of the work each one covers, open its SKILL.md at the path below, read it whole and follow it, with the files it points to. Paths inside a skill are relative to its own folder. One you already read in this conversation needs no second reading while you still have its text. Your own tools, MCP servers and skills stay available to you as usual.",
    ...lines,
  ].join("\n");
}

const POINTER_FILE = /\.(md|mdx|txt|html?|[cm]?[jt]sx?|json|ya?ml|py|sh)$/i;

/** The other skills a skill's own files point to by path (`../<id>/…`), among `known`: without them beside it, those paths lead nowhere. */
export function pointedSkills(skill: { id: string; path: string }, known: (id: string) => boolean): string[] {
  const home = path.dirname(skill.path);
  const out = new Set<string>();
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { visit(file); continue; }
      if (!entry.isFile() || !POINTER_FILE.test(entry.name)) continue;
      for (const m of fs.readFileSync(file, "utf8").matchAll(/((?:\.\.\/)+)([a-z0-9][a-z0-9-]*)(?=\/)/g)) {
        const id = m[2]!;
        if (id === skill.id || out.has(id) || !known(id)) continue;
        // Written from the file's own folder, or from the skill's: both are in use.
        if ([dir, skill.path].some(from => path.resolve(from, m[1]!) === home)) out.add(id);
      }
    }
  };
  try { visit(skill.path); } catch { /* a skill that cannot be read points to none */ }
  return [...out];
}

// ── which skills were opened ────────────────────────────────────────────
// The copies belong to one run, so the time a SKILL.md was last read says whether the worker opened it, on any
// runtime. A disk that does not keep that time is found out with a file of our own, and the answer is then null.

const LONG_AGO_MS = 40 * 86_400_000;
const setUnread = (file: string) => fs.utimesSync(file, new Date(Date.now() - LONG_AGO_MS), fs.statSync(file).mtime);
const wasRead = (file: string) => fs.statSync(file).atimeMs > Date.now() - LONG_AGO_MS / 2;

/** Starts the count for a run: from here on, a SKILL.md that is read shows it. */
export function markSkillsUnread(skills: Pick<MaterializedSkill, "path">[]): void {
  for (const s of skills) { try { setUnread(path.join(s.path, "SKILL.md")); } catch { /* counted as unknown */ } }
}

/** The ids whose SKILL.md was read since `markSkillsUnread`; null where the disk does not say. */
export function openedSkills(skills: Pick<MaterializedSkill, "id" | "path">[], skillsRoot: string): string[] | null {
  const probe = path.join(skillsRoot, ".read-probe");
  try {
    fs.writeFileSync(probe, "probe\n", "utf8");
    setUnread(probe);
    if (wasRead(probe)) return null;
    fs.readFileSync(probe);
    if (!wasRead(probe)) return null;
    return skills.filter(s => wasRead(path.join(s.path, "SKILL.md"))).map(s => s.id);
  } catch {
    return null;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/** Takes a run's copies away; the record of which skills it used stays in the audit and in skills.json. */
export function removeRunSkills(skillsRoot: string): void {
  fs.rmSync(skillsRoot, { recursive: true, force: true });
}
