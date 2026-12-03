// bot-connectors.ts — what a bot may reach outside Nirvana: the MCP servers
// the person already set up in the bot's runtime (Claude Code's claude.ai
// connectors, its plugins' servers and their own). A bot has none until the
// person gives it one, and each one it has is either "ask" (the person
// approves each use, or every use for the rest of the call) or "allowed".
//
// On claude-code the run stays closed: `allowedMcpServers` in the run's
// settings keeps only the bot's connectors and the engine's server, a server
// matched by its URL, or by its name when it runs on this computer. The tools
// of an "ask" connector carry an `ask` rule, which Claude Code applies over
// any `allow` rule of the person's own settings, so each use reaches the
// engine's permission tool (bot-approval.ts) and the person.
// Measured on Claude Code 2.1.336, 2026-12-03: a server name does not match a
// claude.ai connector or a plugin's server, its URL does; `--strict-mcp-config`
// loads no claude.ai connector at all.
//
// The connectors a runtime offers come from `claude mcp list` (names and
// URLs) and from the first line of a stream-json run (whether each one is
// signed in): the list calls a claude.ai Google connector connected when the
// run finds it needs a sign-in. The run is stopped on that line.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const CONNECTOR_ACCESS = ["ask", "allowed"] as const;
export type ConnectorAccess = (typeof CONNECTOR_ACCESS)[number];
/** The runtimes whose connectors a bot can use. */
export const CONNECTOR_RUNTIMES = ["claude-code"] as const;
const MAX_CONNECTORS = 40;

/** One of the person's connectors given to a bot. */
export interface BotConnector {
  /** The server's name in the runtime, as `claude mcp list` gives it. */
  name: string;
  /** Where a remote server answers; none for a server that runs on this computer. */
  url?: string;
  access: ConnectorAccess;
}

export type ConnectorStatus = "connected" | "needs-auth" | "failed" | "pending" | "unknown";

/** A connector the bot's runtime offers. */
export interface AvailableConnector {
  name: string;
  url: string | null;
  status: ConnectorStatus;
  /** claude.ai: the person's account; plugin: a Claude Code plugin's; local: their own configuration. */
  source: "claude.ai" | "plugin" | "local";
}

const isRuntime = (runtime: string) => (CONNECTOR_RUNTIMES as readonly string[]).includes(runtime);
export const connectorsWorkOn = isRuntime;

/** A URL a connector may have: https, or http on this computer. */
function connectorUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return value;
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return value;
  } catch { /* not a URL */ }
  return null;
}

/** The connectors in a bot.yaml or a caller's list, as far as they are valid; the rest is left out. */
export function readConnectors(value: unknown): BotConnector[] {
  if (!Array.isArray(value)) return [];
  const out: BotConnector[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || out.length >= MAX_CONNECTORS) continue;
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name || name.length > 120 || /[\r\n]/.test(name) || out.some((c) => c.name === name)) continue;
    if (!(CONNECTOR_ACCESS as readonly unknown[]).includes(raw.access)) continue;
    const url = raw.url === undefined || raw.url === null ? null : connectorUrl(raw.url);
    if (raw.url !== undefined && raw.url !== null && !url) continue;
    out.push({ name, ...(url ? { url } : {}), access: raw.access as ConnectorAccess });
  }
  return out;
}

/** How Claude Code names a server's tools: `mcp__<server>__<tool>`, the server's name with anything else than letters, digits, `_` and `-` as `_`. */
export function connectorToolPrefix(name: string): string {
  return `mcp__${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** The connector a tool belongs to; the longest name wins when two prefixes fit. */
export function connectorOfTool(tool: string, connectors: BotConnector[]): BotConnector | null {
  let best: BotConnector | null = null;
  let bestLength = 0;
  for (const connector of connectors) {
    const prefix = `${connectorToolPrefix(connector.name)}__`;
    if (tool.startsWith(prefix) && tool.length > prefix.length && prefix.length > bestLength) {
      best = connector;
      bestLength = prefix.length;
    }
  }
  return best;
}

/** The name a person reads: "Gmail" for "claude.ai Gmail", "slack" for "plugin:engineering:slack". */
export function connectorLabel(name: string): string {
  if (name.startsWith("claude.ai ")) return name.slice("claude.ai ".length);
  const plugin = /^plugin:[^:]+:(.+)$/.exec(name);
  return plugin ? plugin[1]! : name;
}

/** What a claude-code run adds for the bot's connectors: the servers it may load, and the tools that ask the person. */
export function claudeConnectorRules(connectors: BotConnector[]): { allowedMcpServers: Array<Record<string, string>>; ask: string[]; allow: string[] } {
  return {
    allowedMcpServers: connectors.map((c) => (c.url ? { serverUrl: c.url } : { serverName: c.name })),
    ask: connectors.filter((c) => c.access === "ask").map((c) => connectorToolPrefix(c.name)),
    allow: connectors.filter((c) => c.access === "allowed").map((c) => connectorToolPrefix(c.name)),
  };
}

const sourceOf = (name: string): AvailableConnector["source"] => (name.startsWith("claude.ai ") ? "claude.ai" : name.startsWith("plugin:") ? "plugin" : "local");

/** `claude mcp list`: one server a line, `<name>: <url or command> - <mark> <status>`. A server with nothing to start (not configured) is left out. */
export function parseClaudeMcpList(text: string): AvailableConnector[] {
  const out: AvailableConnector[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const colon = line.indexOf(": ");
    if (colon <= 0) continue;
    const name = line.slice(0, colon);
    const rest = /^(.*?) - ([✔✘!-]) (.*)$/u.exec(line.slice(colon + 2));
    if (!rest) continue;
    const target = rest[1]!.replace(/\s*\((HTTP|SSE|stdio)\)$/i, "").trim();
    const said = rest[3]!;
    if (!target || /^not configured/i.test(said)) continue;
    const status: ConnectorStatus = /^connected/i.test(said) ? "connected" : /^needs auth/i.test(said) ? "needs-auth" : /^failed/i.test(said) ? "failed" : "unknown";
    const url = /^https?:\/\//i.test(target) ? connectorUrl(target) : null;
    if (/^https?:\/\//i.test(target) && !url) continue;
    out.push({ name, url, status, source: sourceOf(name) });
  }
  return out;
}

/** The statuses in a stream-json run's first line (`system`/`init`), by server name. */
export function parseInitStatuses(line: string): Map<string, ConnectorStatus> | null {
  try {
    const data = JSON.parse(line) as { type?: string; subtype?: string; mcp_servers?: Array<{ name?: unknown; status?: unknown }> };
    if (data.type !== "system" || data.subtype !== "init" || !Array.isArray(data.mcp_servers)) return null;
    const known: ConnectorStatus[] = ["connected", "needs-auth", "failed", "pending"];
    return new Map(data.mcp_servers.filter((s) => typeof s.name === "string").map((s) => [s.name as string, known.includes(s.status as ConnectorStatus) ? (s.status as ConnectorStatus) : "unknown"]));
  } catch {
    return null;
  }
}

interface Ran { code: number | null; stdout: string }

type Executable = { command: string; args: (a: string[]) => string[]; shell: boolean };

function runClaude(exe: Executable, args: string[], opts: { cwd: string; input?: string; timeoutMs: number; until?: (line: string) => boolean }): Promise<Ran> {
  return new Promise((resolve) => {
    let stdout = "";
    let done = false;
    const child = spawn(exe.command, exe.args(args), { cwd: opts.cwd, env: process.env, shell: exe.shell, stdio: ["pipe", "pipe", "ignore"] });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    const timer = setTimeout(() => { child.kill(); finish(null); }, opts.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (opts.until && stdout.split("\n").some(opts.until)) { child.kill(); finish(0); }
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}

/** The connectors the runtime offers now, with whether each is signed in. Null with a reason when it cannot say. */
export async function availableConnectors(runtime: string, timeoutMs = 60_000): Promise<{ connectors: AvailableConnector[] } | { connectors: null; reason: string }> {
  if (!isRuntime(runtime)) return { connectors: null, reason: `A bot on ${runtime} has no connectors yet; they work on ${CONNECTOR_RUNTIMES.join(" and ")}.` };
  // The driver is loaded here only: bot.yaml readers keep this module light.
  const { claudeLeanSettingsArg, resolveExecutable } = await import("./host-agent-driver.ts");
  const exe = resolveExecutable("claude");
  // An empty folder: no project's servers, no session left in a project's history.
  const place = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-connectors-"));
  const lean = claudeLeanSettingsArg(exe.shell);
  try {
    const isInit = (line: string) => parseInitStatuses(line) !== null;
    const [listed, probe] = await Promise.all([
      runClaude(exe, ["mcp", "list"], { cwd: place, timeoutMs }),
      runClaude(exe, ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--model", "haiku", "--tools", "", "--settings", lean.value], { cwd: place, input: "ok", timeoutMs, until: isInit }),
    ]);
    if (listed.code !== 0) return { connectors: null, reason: "claude mcp list did not answer. Is Claude Code installed and signed in?" };
    const connectors = parseClaudeMcpList(listed.stdout);
    const statuses = probe.stdout.split("\n").map(parseInitStatuses).find((s) => s) ?? null;
    return { connectors: connectors.map((c) => ({ ...c, status: statuses?.get(c.name) ?? c.status })) };
  } finally {
    fs.rmSync(place, { recursive: true, force: true });
    for (const f of lean.tmpFiles) fs.rmSync(f, { force: true });
  }
}
