import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

import { backupConfig } from "./config-backup.ts";

const requireCjs = createRequire(import.meta.url);
// The one home every dependency lives in (AGENTS.md "Dependencies").
const NIRVANA_HOME = process.env.NIRVANA_HOME || require("node:os").homedir() + "/.nirvana";
type YamlDocument = any;
type PublishOptions = {
  afterTemporaryWrite?: (temporary: string) => void;
  beforePublish?: () => void;
  rename?: (from: string, to: string) => void;
};

/**
 * The YAML library, or a refusal a reader can act on.
 *
 * The installer runs before the shared dependency store necessarily exists, so
 * "module not found" is a reachable state and not a programming error. It used
 * to print `'yaml' lib unavailable — skipped (run 'bun install')` and carry on;
 * this keeps that sentence, because a generic resolution stack trace tells the
 * person at the terminal nothing about what to type next.
 */
function yaml(): { parseDocument: (source: string) => YamlDocument } {
  try { return requireCjs("yaml"); } catch { /* the shared store may not be linked yet */ }
  try { return requireCjs(path.join(NIRVANA_HOME, "node_modules", "yaml")); } catch { /* nor installed */ }
  throw new Error("the 'yaml' library is unavailable — run 'nrv deps install yaml', then re-run");
}

function yamlError(file: string, message: string): Error {
  return new Error(`refusing to modify invalid Hermes YAML at ${file}: ${message}`);
}

function parseYaml(raw: string, file: string): YamlDocument {
  const doc = yaml().parseDocument(raw);
  if (doc.errors.length) throw yamlError(file, doc.errors[0].message);
  return doc;
}

function mapping(value: unknown, file: string, key: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`refusing to replace ${key} in ${file}: expected a mapping`);
  return value as Record<string, unknown>;
}

function rootMapping(doc: YamlDocument, file: string): Record<string, unknown> {
  return mapping(doc.toJS(), file, "root");
}

function stringList(value: unknown, file: string, key: string): string[] {
  if (value === undefined) return [];
  const json = value && typeof (value as any).toJSON === "function" ? (value as any).toJSON() : value;
  if (!Array.isArray(json) || json.some((item) => typeof item !== "string")) {
    throw new Error(`refusing to replace ${key} in ${file}: expected a list of strings`);
  }
  return json;
}

function hookList(value: unknown, file: string, key: string): any[] {
  if (value === undefined) return [];
  const json = value && typeof (value as any).toJSON === "function" ? (value as any).toJSON() : value;
  if (!Array.isArray(json)) throw new Error(`refusing to replace ${key} in ${file}: expected a hook list`);
  return json;
}

function rendered(doc: YamlDocument, file: string): string {
  const candidate = doc.toString({ lineWidth: 0, indentSeq: false });
  parseYaml(candidate, file);
  return candidate;
}

export function readHermesYaml(raw: string, file: string): Record<string, unknown> {
  return rootMapping(parseYaml(raw, file), file);
}

/** Add only missing Hermes bridge directories, preserving any existing entries. */
export function patchHermesExternalDirs(raw: string, file: string, bridgeDir: string, projectSkillsVar: string): string | null {
  const doc = parseYaml(raw, file);
  const root = rootMapping(doc, file);
  mapping(root.skills, file, "skills");
  const current = stringList(doc.getIn(["skills", "external_dirs"]), file, "skills.external_dirs");
  const missing = [bridgeDir, projectSkillsVar].filter((entry) => !current.includes(entry));
  if (!missing.length) return null;
  doc.setIn(["skills", "external_dirs"], [...current, ...missing]);
  return rendered(doc, file);
}

/** The tools the audit hook observes. Hermes matches with `re.fullmatch` over the
 *  TOOL name (agent/shell_hooks.py, `matches_tool`), and the tools that write are
 *  `terminal`, `write_file` and `patch`. `file` is the name of their toolset, not
 *  of a tool: the matcher the engine wrote up to 0.18.1 never fired on a file
 *  write (run against the installed 0.20.5 and read at v0.23.4, 2026-11-25). */
export const HERMES_AUDIT_MATCHER = "terminal|write_file|patch";
const HERMES_AUDIT_MATCHER_BEFORE = "terminal|file";

/** Add a Nirvana Hermes audit hook only when that event has no existing Nirvana
 *  hook, and bring a Nirvana hook that still carries the matcher of earlier
 *  releases to the current one. A hook whose matcher someone changed, or took
 *  out, is theirs and stays as it is. The allowlist keys on (event, command),
 *  so a new matcher needs no new consent. The command an earlier release wrote,
 *  `bun <script> pre`, becomes the current one, which the caller approves with it. */
export function patchHermesAuditHooks(raw: string, file: string, token: string, hooks: Array<[string, string]>): string | null {
  const doc = parseYaml(raw, file);
  const root = rootMapping(doc, file);
  mapping(root.hooks, file, "hooks");
  let changed = false;
  for (const [event, command] of hooks) {
    const current = hookList(doc.getIn(["hooks", event]), file, `hooks.${event}`);
    const ours = (hook: any) => hook && typeof hook.command === "string" && hook.command.includes(token);
    if (current.some(ours)) {
      current.forEach((hook, index) => {
        if (!ours(hook)) return;
        if (hook.matcher === HERMES_AUDIT_MATCHER_BEFORE) { doc.setIn(["hooks", event, index, "matcher"], HERMES_AUDIT_MATCHER); changed = true; }
        if (/^bun [^"-]*\.ts (pre|post)$/.test(hook.command) && hook.command !== command) { doc.setIn(["hooks", event, index, "command"], command); changed = true; }
      });
      continue;
    }
    doc.setIn(["hooks", event], [...current, { matcher: HERMES_AUDIT_MATCHER, command, timeout: 5 }]);
    changed = true;
  }
  return changed ? rendered(doc, file) : null;
}

/** The part of the command every Nirvana audit hook carries (`nrv setup --with-hermes`). */
export const HERMES_HOOK_TOKEN = "audit-emit-from-hermes-hook.ts";

/** Bring every Nirvana audit hook that still carries the matcher of earlier
 *  releases to the current one, and add nothing. For a profile `--clone` copied
 *  from a config written before 0.18.2: its hooks are the person's approved
 *  ones, so a missing hook is not added here. */
export function migrateHermesAuditMatcher(raw: string, file: string, token = HERMES_HOOK_TOKEN): string | null {
  const doc = parseYaml(raw, file);
  const root = rootMapping(doc, file);
  const hooks = mapping(root.hooks, file, "hooks");
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const current = hookList(doc.getIn(["hooks", event]), file, `hooks.${event}`);
    current.forEach((hook, index) => {
      if (!hook || typeof hook.command !== "string" || !hook.command.includes(token) || hook.matcher !== HERMES_AUDIT_MATCHER_BEFORE) return;
      doc.setIn(["hooks", event, index, "matcher"], HERMES_AUDIT_MATCHER);
      changed = true;
    });
  }
  return changed ? rendered(doc, file) : null;
}

/** The folder of the bridge skill, wherever the engine was installed, and the entry of a project's skills. */
export function isNirvanaExternalDir(entry: string): boolean {
  return entry === "${NIRVANA_PROJECT_SKILLS}" || /[\\/]_shared[\\/]adapters[\\/]hermes[\\/]skills[\\/]?$/.test(entry);
}

/** Take out of a Hermes config what the engine put in it, and nothing else:
 *  the bridge skill's folders, the audit hooks and the MCP server. */
export function withoutNirvana(raw: string, file: string, server: string): string | null {
  if (!raw.trim()) return null;
  const doc = parseYaml(raw, file);
  const root = rootMapping(doc, file);
  mapping(root.skills ?? undefined, file, "skills");
  const hooks = mapping(root.hooks ?? undefined, file, "hooks");
  const servers = mapping(root.mcp_servers ?? undefined, file, "mcp_servers");
  let changed = false;
  if (doc.hasIn(["skills", "external_dirs"])) {
    const dirs = stringList(doc.getIn(["skills", "external_dirs"]) ?? undefined, file, "skills.external_dirs");
    const kept = dirs.filter((entry) => !isNirvanaExternalDir(entry));
    if (kept.length !== dirs.length) { doc.setIn(["skills", "external_dirs"], kept); changed = true; }
  }
  for (const event of Object.keys(hooks)) {
    const list = hookList(doc.getIn(["hooks", event]) ?? undefined, file, `hooks.${event}`);
    const kept = list.filter((hook) => !(hook && typeof hook.command === "string" && hook.command.includes(HERMES_HOOK_TOKEN)));
    if (kept.length === list.length) continue;
    if (kept.length) doc.setIn(["hooks", event], kept);
    else doc.deleteIn(["hooks", event]);
    changed = true;
  }
  if (server in servers) {
    if (Object.keys(servers).length === 1) doc.deleteIn(["mcp_servers"]);
    else doc.deleteIn(["mcp_servers", server]);
    changed = true;
  }
  return changed ? rendered(doc, file) : null;
}

/** Take back the approvals of the engine's audit hooks, and no other. */
export function withoutNirvanaApprovals(raw: string, file: string): string | null {
  let data: any;
  try { data = JSON.parse(raw); }
  catch (error) { throw new Error(`refusing to modify invalid Hermes allowlist JSON at ${file}: ${(error as Error).message}`); }
  if (!Array.isArray(data?.approvals)) return null;
  const kept = data.approvals.filter((entry: any) => !(typeof entry?.command === "string" && entry.command.includes(HERMES_HOOK_TOKEN)));
  return kept.length === data.approvals.length ? null : JSON.stringify({ ...data, approvals: kept }, null, 2) + "\n";
}

/** Atomically publish a validated candidate after a conflict check and retained backup. */
export function publishHermesYaml(file: string, raw: string, candidate: string, options: PublishOptions = {}): void {
  parseYaml(candidate, file);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temporary = path.join(dir, `.${path.basename(file)}.nirvana-${nonce}.tmp`);
  const mode = fs.statSync(file).mode;
  try {
    fs.writeFileSync(temporary, candidate, { encoding: "utf8", flag: "wx" });
    fs.chmodSync(temporary, mode);
    options.afterTemporaryWrite?.(temporary);
    const prepared = fs.readFileSync(temporary, "utf8");
    if (prepared !== candidate) throw new Error(`refusing to replace ${file}: the candidate changed before validation`);
    parseYaml(prepared, file);
    options.beforePublish?.();
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== raw) {
      throw new Error(`refusing to replace ${file}: it changed while the candidate was prepared`);
    }
    backupConfig(file, nonce);
    if (fs.readFileSync(file, "utf8") !== raw) {
      throw new Error(`refusing to replace ${file}: it changed while the backup was prepared`);
    }
    (options.rename ?? fs.renameSync)(temporary, file);
    const published = fs.readFileSync(file, "utf8");
    if (published !== candidate) throw new Error(`YAML readback validation failed for ${file}`);
    parseYaml(published, file);
  } finally {
    try { if (fs.existsSync(temporary)) fs.rmSync(temporary); } catch { /* preserve the original error */ }
  }
}

/** Add missing allowlist pairs without rewriting malformed JSON or existing approvals. */
export function patchHermesAllowlist(raw: string, file: string, pairs: Array<[string, string]>, now: string): string | null {
  let data: any;
  try { data = JSON.parse(raw); }
  catch (error) { throw new Error(`refusing to modify invalid Hermes allowlist JSON at ${file}: ${(error as Error).message}`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`refusing to replace ${file}: expected an object`);
  if (data.approvals !== undefined && !Array.isArray(data.approvals)) throw new Error(`refusing to replace approvals in ${file}: expected a list`);
  const approvals = Array.isArray(data.approvals) ? data.approvals : [];
  const additions = pairs.filter(([event, command]) => !approvals.some((entry: any) => entry && entry.event === event && entry.command === command));
  if (!additions.length) return null;
  return JSON.stringify({ ...data, approvals: [...approvals, ...additions.map(([event, command]) => ({ event, command, approved_at: now, script_mtime_at_approval: null }))] }, null, 2) + "\n";
}

export function publishHermesJson(file: string, raw: string | null, candidate: string, options: PublishOptions = {}): void {
  try { JSON.parse(candidate); } catch (error) { throw new Error(`refusing to publish invalid Hermes allowlist JSON at ${file}: ${(error as Error).message}`); }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const existed = raw !== null;
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temporary = path.join(dir, `.${path.basename(file)}.nirvana-${nonce}.tmp`);
  try {
    fs.writeFileSync(temporary, candidate, { encoding: "utf8", flag: "wx" });
    fs.chmodSync(temporary, existed ? fs.statSync(file).mode : 0o600);
    options.afterTemporaryWrite?.(temporary);
    const prepared = fs.readFileSync(temporary, "utf8");
    if (prepared !== candidate) throw new Error(`refusing to replace ${file}: the candidate changed before validation`);
    JSON.parse(prepared);
    options.beforePublish?.();
    if (fs.existsSync(file) !== existed || (existed && fs.readFileSync(file, "utf8") !== raw)) throw new Error(`refusing to replace ${file}: it changed while the candidate was prepared`);
    if (existed) backupConfig(file, nonce);
    if (fs.existsSync(file) !== existed || (existed && fs.readFileSync(file, "utf8") !== raw)) throw new Error(`refusing to replace ${file}: it changed while the backup was prepared`);
    (options.rename ?? fs.renameSync)(temporary, file);
    const published = fs.readFileSync(file, "utf8");
    if (published !== candidate) throw new Error(`JSON readback validation failed for ${file}`);
    JSON.parse(published);
  } finally {
    try { if (fs.existsSync(temporary)) fs.rmSync(temporary); } catch { /* preserve the original error */ }
  }
}
