// bot-turn.ts — one turn of one of the person's bots (nirvana-bots.ts): the
// task goes to the bot's runtime with its SOUL.md and the engine's MCP server,
// in a folder of its own that holds what it makes. The bot continues its
// runtime session from the turn before, unless another of its calls is
// running now.
//
// The bot reaches Nirvana through `nrv mcp`, started by its runtime with the
// bot's name and call in the environment: that is how the server knows a bot
// is asking, and asks the person before any work starts (bot-approval.ts).
// On claude-code the bot has file and web tools and the nirvana server, and
// no shell; on codex it works under Codex's workspace sandbox. On claude-code
// it also has the connectors the person gave it (bot-connectors.ts), and no
// other server of theirs: an "allowed" one's tools run, an "ask" one's go
// through the nirvana server's permission tool, which asks the person.
//
// With `approvals.mode: skip` nothing waits for the person: the bot's MCP
// server starts work at once, and every connector it was given runs as an
// "allowed" one. A connector it was not given stays out.
//
// The turn writes the call's events (_EVENTS.jsonl): started, what it does
// (from the hooks), the person's approvals, and how it ended.
import * as fs from "node:fs";
import * as path from "node:path";
import { appendRunEvent, type RunActor } from "../../_shared/lib/run-events.ts";
import { botSession, botSoul, saveBotSession, type NirvanaBot } from "../../_shared/lib/nirvana-bots.ts";
import { DEFAULT_ALLOWED_TOOLS, runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import { looksLikeMissingSession } from "../../_shared/lib/session-capture.ts";
import { serverLaunch } from "./mcp-register.ts";
import { claudeConnectorRules, connectorLabel, type BotConnector } from "../../_shared/lib/bot-connectors.ts";
import { getSettingSpec } from "../../_shared/lib/settings-schema.ts";
import { resolveSetting, type ResolveOptions } from "../../_shared/lib/settings.ts";

export const BOT_MCP_NAME = "nirvana";
/** The nirvana server's tool that answers a bot's permission prompts (mcp-server.ts). */
export const BOT_PERMISSION_TOOL = `mcp__${BOT_MCP_NAME}__permission_prompt`;

/** Set on the bot's MCP server: who is asking, and the call its approvals belong to. */
export const BOT_ENV = {
  id: "NIRVANA_BOT_ID",
  name: "NIRVANA_BOT_NAME",
  run: "NIRVANA_BOT_RUN",
  job: "NIRVANA_BOT_JOB",
  /** Where the call was made from: the work a bot starts runs there. */
  cwd: "NIRVANA_BOT_CWD",
} as const;

/** Whether nothing waits for the person (`approvals.mode: skip`). An unreadable setting asks. */
export function approvalsSkipped(opts: ResolveOptions = {}): boolean {
  try {
    return resolveSetting("approvals.mode", opts).value === "skip";
  } catch {
    return false;
  }
}

/** The variable that carries approvals.mode to the bot's MCP server, resolved where the project's setting can be read. */
const APPROVALS_ENV = getSettingSpec("approvals.mode")!.env!;

export const BOT_DIRECTIVE = [
  "## Working as a Nirvana bot",
  "",
  "- The current folder is yours for this task: the files you make here are what you deliver.",
  "- The nirvana tools are the person's Nirvana. `find` shortlists the businesses and squads that fit a request; `dispatch` starts one of them, and `job_wait` follows it until it ends.",
  "- Starting work spends the person's tokens, so `dispatch` and `revise` ask the person first. When the answer is to wait, call `approval_wait` with the id it gives; never ask twice for the same work. If the person refuses, do not start it another way: say what you would have done.",
  "- End with a short answer: what you did, and where the files are.",
].join("\n");

/** The same, when the person turned approvals off: the work starts at once. */
const BOT_DIRECTIVE_SKIP = BOT_DIRECTIVE.replace(
  /^- Starting work spends.*$/m,
  "- The person turned approvals off: `dispatch` and `revise` start the work at once. Starting work spends the person's tokens, so start only what the task needs.",
);

/** The directive, with the person's connectors the bot may use. */
export function botDirective(connectors: BotConnector[], skip = false): string {
  const base = skip ? BOT_DIRECTIVE_SKIP : BOT_DIRECTIVE;
  if (!connectors.length) return base;
  const named = connectors.map((c) => `${connectorLabel(c.name)}${c.access === "ask" ? " (the person approves each use)" : ""}`).join(", ");
  const asks = connectors.some((c) => c.access === "ask");
  return [
    base,
    `- You may also use these connectors of the person's: ${named}. Load their tools with ToolSearch when you need them.${asks ? " A use the person does not approve is not tried another way: say what you would have done." : ""}`,
  ].join("\n");
}

export interface BotTurnResult {
  state: "done" | "failed";
  answer: string | null;
  reason: string | null;
  /** Files the bot made in its folder, relative to it. */
  files: string[];
  seconds: number;
  costUsd: number | null;
  sessionId: string | null;
}

/** The files a turn left in its folder, without the engine's own (`_…`) and hidden ones. */
export function madeFiles(folder: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else if (entry.isFile() && out.length < 500) out.push(relative);
    }
  };
  walk(folder, "");
  return out.sort();
}

export interface BotTurnOptions {
  /** The call's folder: where the bot works and its events go. */
  folder: string;
  /** Where the call was made from. */
  cwd: string;
  job: string | null;
  timeoutMs: number;
  /** Continue the bot's session; false when another call of the bot runs now. */
  resume: boolean;
}

export function runBotTurn(bot: NirvanaBot, task: string, opts: BotTurnOptions): BotTurnResult {
  const actor: RunActor = { kind: "bot", id: bot.id, name: bot.name };
  fs.mkdirSync(opts.folder, { recursive: true });
  // Read where the call was made from, so the project's own setting counts.
  const skip = approvalsSkipped({ cwd: opts.cwd });
  appendRunEvent(opts.folder, { type: "run.started", job: opts.job, actor, data: { bot: bot.id, name: bot.name, runtime: bot.runtime, task, ...(skip ? { approvals: "skip" } : {}) } });
  appendRunEvent(opts.folder, { type: "agent.started", job: opts.job, actor, data: { runtime: bot.runtime, model: bot.model, ...(bot.effort ? { effort: bot.effort } : {}) } });
  const started = Date.now();
  const launch = serverLaunch(process.env);
  const given = bot.runtime === "claude-code" ? bot.connectors : [];
  const connectors = skip ? given.map((c) => ({ ...c, access: "allowed" as const })) : given;
  const rules = claudeConnectorRules(connectors);
  const turn = (sessionId: string | null) => runHeadless({
    runtime: bot.runtime,
    prompt: task,
    cwd: opts.folder,
    model: bot.model ?? undefined,
    ...(bot.effort ? { effort: bot.effort } : {}),
    appendSystemPrompt: `${botSoul(bot).trim()}\n\n${botDirective(connectors, skip)}`,
    ...(sessionId ? { sessionId } : {}),
    yolo: false,
    ...(bot.runtime === "claude-code" ? { allowedTools: [...DEFAULT_ALLOWED_TOOLS, `mcp__${BOT_MCP_NAME}`, ...(connectors.length ? ["ToolSearch", ...rules.allow] : [])] } : {}),
    ...(connectors.length ? { connectors: { allowedMcpServers: rules.allowedMcpServers, ask: rules.ask } } : {}),
    ...(rules.ask.length ? { permissionPromptTool: BOT_PERMISSION_TOOL } : {}),
    timeoutMs: opts.timeoutMs,
    label: `bot ${bot.id}`,
    // The hooks write what the bot does into the call's events.
    env: { [RUN_WORKSPACE_ENV]: opts.folder },
    mcpServers: {
      [BOT_MCP_NAME]: {
        command: launch.command,
        args: launch.args,
        env: {
          [BOT_ENV.id]: bot.id,
          [BOT_ENV.name]: bot.name,
          [BOT_ENV.run]: opts.folder,
          [BOT_ENV.cwd]: opts.cwd,
          [APPROVALS_ENV]: skip ? "skip" : "ask",
          ...(opts.job ? { [BOT_ENV.job]: opts.job } : {}),
          ...(process.env.NIRVANA_SKILLS_DIR ? { NIRVANA_SKILLS_DIR: process.env.NIRVANA_SKILLS_DIR } : {}),
        },
      },
    },
  });
  const previous = opts.resume ? botSession(bot) : null;
  let result = turn(previous);
  // A session the runtime no longer has: the bot starts a new one. Claude Code
  // and Codex say it in their error, and only there.
  if (!result.ok && previous && looksLikeMissingSession([result.error, result.stderr].filter(Boolean).join("\n"))) result = turn(null);
  const seconds = Math.round((Date.now() - started) / 1000);
  const answer = (result.answer ?? result.result ?? "").trim() || null;
  if (result.ok && result.sessionId) saveBotSession(bot, result.sessionId);
  if (answer) fs.writeFileSync(path.join(opts.folder, "_ANSWER.md"), `${answer}\n`, "utf8");
  const files = madeFiles(opts.folder);
  const state = result.ok ? "done" : "failed";
  const reason = result.ok ? null : (result.error || result.stderr?.trim().split("\n").slice(-3).join(" ") || `the ${bot.runtime} turn failed (exit ${result.exitCode})`);
  appendRunEvent(opts.folder, { type: "agent.finished", job: opts.job, actor, data: { ok: result.ok, seconds, files: files.length } });
  appendRunEvent(opts.folder, { type: "run.finished", job: opts.job, actor, data: { state, seconds, ...(answer ? { answer } : {}), ...(reason ? { reason } : {}) } });
  return { state, answer, reason, files, seconds, costUsd: typeof result.costUsd === "number" ? result.costUsd : null, sessionId: result.sessionId ?? null };
}
