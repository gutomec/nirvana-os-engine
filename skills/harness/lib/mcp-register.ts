// mcp-register.ts — `nrv mcp register`: the server, written where each host
// installed on this machine reads its MCP servers, in that host's documented way.
//
//   claude   `claude mcp add --scope user nirvana -- <server>` (the CLI writes
//            its own config; the engine reads ~/.claude.json only to know
//            whether the entry is already there, and backs it up first).
//   codex    `[mcp_servers.nirvana]` in $CODEX_HOME/config.toml (~/.codex),
//            with `tool_timeout_sec` above the 45 s a tool may block.
//   hermes   `mcp_servers.nirvana` in the default profile's config.yaml and in
//            each Nirvana team profile's (a profile whose SOUL.md carries a
//            team's section), with `timeout` above 45 s. A team profile's
//            entry carries HERMES_HOME, so the server knows the caller is a
//            member and applies the member rules.
//   muse     `muse mcp add nirvana --user -- <server>` (the CLI writes
//            `mcpServers.nirvana` in $XDG_CONFIG_HOME/muse/settings.json, or
//            ~/.config/muse; the engine reads that file only to know whether
//            the entry is already there, and backs it up first). Muse gives a
//            tool 300 s by default (measured on muse 1.4.25), above the 45 s a
//            tool may block, so no timeout is written.
//
// Runs only when called. Idempotent: an entry that already matches is left
// alone. Every file the engine edits is backed up first (config-backup.ts). A
// host that is not installed is never touched. OpenBot and Orca run agent CLIs
// (Claude Code, Codex) that read the configs above, so nothing is written for
// them.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseDocument } from "yaml";
import { backupConfig } from "../../_shared/lib/config-backup.ts";
import { codexConfigPath, codexHome } from "../../_shared/lib/codex-hooks.ts";
import { hermesBinary, hermesRoot, hermesSoulFile, listHermesProfiles } from "../../_shared/lib/hermes-bots.ts";
import { resolveExecutable, whichSync } from "../../_shared/lib/host-agent-driver.ts";
import { teamOfText } from "../../_shared/lib/team-hosts.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

export const MCP_SERVER_NAME = "nirvana";
/** The tool timeout written for hosts that have one: above the 45 s a tool blocks. */
export const HOST_TOOL_TIMEOUT_S = 120;
export type McpHost = "claude" | "codex" | "hermes" | "muse";
export const MCP_HOSTS: McpHost[] = ["claude", "codex", "hermes", "muse"];

export interface ServerLaunch { command: string; args: string[] }

/** How a host starts the server: bun and the engine's mcp.ts, both absolute,
 *  so a host started without the person's shell PATH (an app launched from the
 *  desktop) still finds it, and on Windows no `.cmd` launcher is involved. The
 *  installed engine's copy is preferred over the one running this command. */
export function serverLaunch(env: NodeJS.ProcessEnv = process.env): ServerLaunch {
  const here = path.join(import.meta.dir, "..", "scripts", "mcp.ts");
  const installed = env.NIRVANA_SKILLS_DIR
    ? path.join(env.NIRVANA_SKILLS_DIR, "harness", "scripts", "mcp.ts")
    : path.join(os.homedir(), ".nirvana", "skills", "harness", "scripts", "mcp.ts");
  const script = path.resolve(fs.existsSync(installed) ? installed : here);
  // `which bun` gives the stable link a package manager keeps; execPath can be a versioned path.
  const bun = whichSync("bun") ?? process.execPath;
  return { command: path.resolve(bun), args: [...ENGINE_BUN_ARGS, script] };
}

export interface HostResult {
  host: McpHost;
  /** registered: written now; unchanged: already there; skipped: not installed; failed: tried and could not. */
  outcome: "registered" | "unchanged" | "skipped" | "failed" | "would-register";
  detail: string;
  files: string[];
  backups: string[];
}

const nonce = () => `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

/** Write a file through a temp file and a rename, after a backup of the old one. */
function replaceFile(file: string, text: string, backups: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const n = nonce();
  if (fs.existsSync(file)) backups.push(backupConfig(file, n));
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.nirvana-${n}.tmp`);
  const mode = fs.existsSync(file) ? fs.statSync(file).mode : 0o600;
  fs.writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

// ── Claude Code ──────────────────────────────────────────────────────

function claudeBinary(): string | null {
  const named = process.env.NIRVANA_CLAUDE_BIN;
  if (named) return fs.existsSync(named) ? named : null;
  return whichSync("claude");
}

/** Where Claude Code keeps its user-scope MCP servers. */
export function claudeUserConfig(): string {
  return process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(os.homedir(), ".claude.json");
}

function runCli(bin: string, args: string[]): { ok: boolean; out: string } {
  const exe = resolveExecutable(bin);
  const r = spawnSync(exe.command, exe.args(args), { encoding: "utf8", shell: exe.shell, windowsHide: true, timeout: 60_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() || (r.error ? r.error.message : "") };
}

function registerClaude(launch: ServerLaunch, dryRun: boolean): HostResult {
  const res: HostResult = { host: "claude", outcome: "skipped", detail: "", files: [], backups: [] };
  const bin = claudeBinary();
  if (!bin) { res.detail = "Claude Code is not installed (no `claude` command)"; return res; }
  const file = claudeUserConfig();
  let current: any = null;
  try { current = JSON.parse(fs.readFileSync(file, "utf8"))?.mcpServers?.[MCP_SERVER_NAME] ?? null; } catch { /* no config yet */ }
  const same = current && current.command === launch.command && isDeepStrictEqual(current.args ?? [], launch.args);
  const add = ["mcp", "add", "--scope", "user", MCP_SERVER_NAME, "--", launch.command, ...launch.args];
  if (same) { res.outcome = "unchanged"; res.detail = `already registered in ${file}`; return res; }
  if (dryRun) {
    res.outcome = "would-register";
    res.detail = [current && `claude mcp remove --scope user ${MCP_SERVER_NAME}`, `claude ${add.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`].filter(Boolean).join(" && ");
    return res;
  }
  try { if (fs.existsSync(file)) res.backups.push(backupConfig(file, nonce())); } catch (e) { res.outcome = "failed"; res.detail = `could not back up ${file}: ${(e as Error).message}`; return res; }
  if (current) {
    const rm = runCli(bin, ["mcp", "remove", "--scope", "user", MCP_SERVER_NAME]);
    if (!rm.ok) { res.outcome = "failed"; res.detail = `claude mcp remove failed: ${rm.out}`; return res; }
  }
  const r = runCli(bin, add);
  if (!r.ok) { res.outcome = "failed"; res.detail = `claude mcp add failed: ${r.out}`; return res; }
  res.outcome = "registered"; res.files.push(file); res.detail = `claude mcp add --scope user ${MCP_SERVER_NAME}`;
  return res;
}

// ── Muse Code ────────────────────────────────────────────────────────

function museBinary(): string | null {
  const named = process.env.NIRVANA_MUSE_BIN;
  if (named) return fs.existsSync(named) ? named : null;
  return whichSync("muse");
}

/** Where Muse Code keeps its user settings, MCP servers included. */
export function museUserSettings(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "muse", "settings.json");
}

function registerMuse(launch: ServerLaunch, dryRun: boolean): HostResult {
  const res: HostResult = { host: "muse", outcome: "skipped", detail: "", files: [], backups: [] };
  const bin = museBinary();
  if (!bin) { res.detail = "Muse Code is not installed (no `muse` command)"; return res; }
  const file = museUserSettings();
  let current: any = null;
  try { current = JSON.parse(fs.readFileSync(file, "utf8"))?.mcpServers?.[MCP_SERVER_NAME] ?? null; } catch { /* no settings yet */ }
  const same = current && current.command === launch.command && isDeepStrictEqual(current.args ?? [], launch.args);
  const add = ["mcp", "add", MCP_SERVER_NAME, "--user", "--", launch.command, ...launch.args];
  if (same) { res.outcome = "unchanged"; res.detail = `already registered in ${file}`; return res; }
  if (dryRun) {
    res.outcome = "would-register";
    res.detail = [current && `muse mcp remove ${MCP_SERVER_NAME} --user`, `muse ${add.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`].filter(Boolean).join(" && ");
    return res;
  }
  try { if (fs.existsSync(file)) res.backups.push(backupConfig(file, nonce())); } catch (e) { res.outcome = "failed"; res.detail = `could not back up ${file}: ${(e as Error).message}`; return res; }
  // `muse mcp add` refuses a name that already exists, so an older entry goes first.
  if (current) {
    const rm = runCli(bin, ["mcp", "remove", MCP_SERVER_NAME, "--user"]);
    if (!rm.ok) { res.outcome = "failed"; res.detail = `muse mcp remove failed: ${rm.out}`; return res; }
  }
  const r = runCli(bin, add);
  if (!r.ok) { res.outcome = "failed"; res.detail = `muse mcp add failed: ${r.out}`; return res; }
  res.outcome = "registered"; res.files.push(file); res.detail = `muse mcp add ${MCP_SERVER_NAME} --user`;
  return res;
}

// ── Codex ────────────────────────────────────────────────────────────

function codexInstalled(): boolean {
  const named = process.env.NIRVANA_CODEX_BIN;
  if (named) return fs.existsSync(named);
  return Boolean(whichSync("codex")) || fs.existsSync(codexHome());
}

const TABLE_HEADER_RE = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;

/** The dotted key of a table header, unquoted: `mcp_servers."nirvana".env` → mcp_servers.nirvana.env. */
function headerKey(inner: string): string {
  return inner.split(".").map((p) => p.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")).join(".");
}

/** The config.toml text with the engine's table in place of any earlier one. */
export function codexWithServer(raw: string, launch: ServerLaunch): string {
  const nl = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let multiline: string | null = null;
  for (const line of lines) {
    if (!multiline) {
      const m = TABLE_HEADER_RE.exec(line);
      if (m) {
        const key = headerKey(m[1]);
        skipping = key === `mcp_servers.${MCP_SERVER_NAME}` || key.startsWith(`mcp_servers.${MCP_SERVER_NAME}.`);
      }
    }
    for (const q of ['"""', "'''"]) {
      if (multiline && multiline !== q) continue;
      if ((line.split(q).length - 1) % 2 === 1) multiline = multiline ? null : q;
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].trim() === "") kept.pop();
  const block = [
    `[mcp_servers.${MCP_SERVER_NAME}]`,
    `command = ${JSON.stringify(launch.command)}`,
    `args = [${launch.args.map((a) => JSON.stringify(a)).join(", ")}]`,
    `tool_timeout_sec = ${HOST_TOOL_TIMEOUT_S}`,
  ];
  return [...kept, ...(kept.length ? [""] : []), ...block, ""].join(nl);
}

function registerCodex(launch: ServerLaunch, dryRun: boolean): HostResult {
  const res: HostResult = { host: "codex", outcome: "skipped", detail: "", files: [], backups: [] };
  if (!codexInstalled()) { res.detail = "Codex is not installed (no `codex` command and no Codex home)"; return res; }
  const file = codexConfigPath();
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  let doc: Record<string, any> = {};
  try { doc = raw.trim() ? Bun.TOML.parse(raw) as Record<string, any> : {}; }
  catch (e) { res.outcome = "failed"; res.detail = `${file} is not valid TOML, nothing was changed: ${(e as Error).message}`; return res; }
  const want = { command: launch.command, args: launch.args, tool_timeout_sec: HOST_TOOL_TIMEOUT_S };
  if (isDeepStrictEqual(doc.mcp_servers?.[MCP_SERVER_NAME], want)) { res.outcome = "unchanged"; res.detail = `already registered in ${file}`; return res; }
  const next = codexWithServer(raw, launch);
  // The edit must change our entry and nothing else, or it is not written.
  let parsed: Record<string, any>;
  try { parsed = Bun.TOML.parse(next) as Record<string, any>; }
  catch (e) { res.outcome = "failed"; res.detail = `the edit of ${file} would not be valid TOML (${(e as Error).message}); nothing was changed. Add the [mcp_servers.${MCP_SERVER_NAME}] table by hand.`; return res; }
  const strip = (d: Record<string, any>) => { const c = structuredClone(d); if (c.mcp_servers) { delete c.mcp_servers[MCP_SERVER_NAME]; if (!Object.keys(c.mcp_servers).length) delete c.mcp_servers; } return c; };
  if (!isDeepStrictEqual(strip(parsed), strip(doc)) || !isDeepStrictEqual(parsed.mcp_servers?.[MCP_SERVER_NAME], want)) {
    res.outcome = "failed";
    res.detail = `${file} defines ${MCP_SERVER_NAME} in a form this command does not edit (an inline table?); nothing was changed. Replace it with a [mcp_servers.${MCP_SERVER_NAME}] table by hand.`;
    return res;
  }
  if (dryRun) { res.outcome = "would-register"; res.detail = `would write [mcp_servers.${MCP_SERVER_NAME}] in ${file}`; return res; }
  replaceFile(file, next, res.backups);
  res.outcome = "registered"; res.files.push(file); res.detail = `[mcp_servers.${MCP_SERVER_NAME}] in ${file}`;
  return res;
}

// ── Hermes Agent ─────────────────────────────────────────────────────

/** The config files of the default profile and of every Nirvana team profile. */
export function hermesConfigTargets(): Array<{ file: string; profile: string; home: string | null }> {
  const out: Array<{ file: string; profile: string; home: string | null }> = [{ file: path.join(hermesRoot(), "config.yaml"), profile: "default", home: null }];
  for (const p of listHermesProfiles()) {
    let soul = "";
    try { soul = fs.readFileSync(hermesSoulFile(p.dir), "utf8"); } catch { continue; }
    if (teamOfText(soul)) out.push({ file: path.join(p.dir, "config.yaml"), profile: p.id, home: p.dir });
  }
  return out;
}

function registerHermes(launch: ServerLaunch, dryRun: boolean): HostResult {
  const res: HostResult = { host: "hermes", outcome: "skipped", detail: "", files: [], backups: [] };
  if (!hermesBinary()) { res.detail = "Hermes Agent is not installed (no `hermes` command)"; return res; }
  const notes: string[] = [];
  let changed = 0;
  let failed = 0;
  for (const t of hermesConfigTargets()) {
    const want: Record<string, unknown> = { command: launch.command, args: launch.args, timeout: HOST_TOOL_TIMEOUT_S, ...(t.home ? { env: { HERMES_HOME: t.home } } : {}) };
    const raw = fs.existsSync(t.file) ? fs.readFileSync(t.file, "utf8") : "";
    const doc = parseDocument(raw);
    if (doc.errors.length) { failed++; notes.push(`${t.profile}: ${t.file} is not valid YAML, left alone (${doc.errors[0].message})`); continue; }
    const current = doc.getIn(["mcp_servers", MCP_SERVER_NAME]);
    const currentJs = current && typeof (current as any).toJSON === "function" ? (current as any).toJSON() : current;
    if (isDeepStrictEqual(currentJs, want)) { notes.push(`${t.profile}: already registered`); continue; }
    const root = doc.contents as any;
    if (root && !(typeof root.setIn === "function")) { failed++; notes.push(`${t.profile}: ${t.file} is not a mapping, left alone`); continue; }
    const servers = doc.getIn(["mcp_servers"]);
    if (servers !== undefined && servers !== null && typeof (servers as any).set !== "function") { failed++; notes.push(`${t.profile}: mcp_servers in ${t.file} is not a mapping, left alone`); continue; }
    if (servers === null) doc.setIn(["mcp_servers"], doc.createNode({}));
    doc.setIn(["mcp_servers", MCP_SERVER_NAME], doc.createNode(want));
    if (dryRun) { changed++; notes.push(`${t.profile}: would write mcp_servers.${MCP_SERVER_NAME} in ${t.file}`); continue; }
    // As Hermes itself writes it: long lines whole, lists not indented, so the rest of the file stays as it was.
    replaceFile(t.file, doc.toString({ lineWidth: 0, indentSeq: false }), res.backups);
    changed++; res.files.push(t.file); notes.push(`${t.profile}: mcp_servers.${MCP_SERVER_NAME} in ${t.file}`);
  }
  res.outcome = failed && !changed ? "failed" : changed ? (dryRun ? "would-register" : "registered") : "unchanged";
  res.detail = notes.join("; ");
  return res;
}

/** Register the server with the chosen hosts that are installed here. */
export function registerMcp(hosts: McpHost[], opts: { dryRun?: boolean; launch?: ServerLaunch } = {}): HostResult[] {
  const launch = opts.launch ?? serverLaunch();
  const dryRun = Boolean(opts.dryRun);
  return hosts.map((h) => {
    try {
      return h === "claude" ? registerClaude(launch, dryRun)
        : h === "codex" ? registerCodex(launch, dryRun)
        : h === "muse" ? registerMuse(launch, dryRun)
        : registerHermes(launch, dryRun);
    } catch (e) {
      return { host: h, outcome: "failed", detail: (e as Error).message, files: [], backups: [] } as HostResult;
    }
  });
}
