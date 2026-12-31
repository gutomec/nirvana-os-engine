#!/usr/bin/env bun
/**
 * gemini-session-start.ts — tells a session when to use Nirvana in its project.
 *
 * Claude Code and Codex run it at the start of a session (`--session
 * <runtime>`, a SessionStart hook; see sessionMain). They already read the
 * project's CLAUDE.md or AGENTS.md, so it speaks only where that file says
 * another mode than the one in force: the choice for every project, or the
 * project's own, changed after the file was written.
 *
 * Antigravity (`agy`) reads its hooks from ~/.gemini/config/hooks.json; the installer writes
 * one named `nirvana-os` that runs this script with `--agy` before every model
 * call (see agyMain). The file keeps its old name because that command line
 * already sits in every user's hooks.json: renaming it would leave their agy
 * hook pointing at a file that is gone until the next install.
 *
 * The Gemini CLI SessionStart hook this script also served is gone with the
 * Gemini CLI runtime. Called without either flag (a stale entry the installer has
 * not cleaned from ~/.gemini/settings.json yet) it does nothing and exits 0.
 *
 * Failure mode: never block. Exit 0 silently on any error.
 *
 * It steps aside, before reading anything, in a session whose host tells the
 * agent by itself how to reach Nirvana (`NIRVANA_HOST_INSTRUCTIONS`, set by an
 * app that gives its conversations tools and rules of its own), and in a child the engine started: a
 * dispatched worker (`NIRVANA_DISPATCH_DEPTH` set, which the driver stamps on
 * every child) has its own brief and must not be told to orchestrate, and an
 * answer-only call such as a router (`NIRVANA_ANSWER_ONLY`) only returns a
 * decision. The hook runs before EVERY model call, so there it would cost a
 * process start per call and send a context that only contradicts the brief.
 *
 * One thing does reach a dispatched worker: what the person told its run while
 * it works (run-messages.ts). A worker in a run folder (NIRVANA_RUN_WORKSPACE)
 * gets the run's messages as the same transient message, re-sent before every
 * model call because a transient message is not kept; with none, nothing.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { findProjectRoot, resolveOrchestrationMode } from "../lib/project-root.js";

/** The runtimes whose SessionStart hook runs this script. */
const SESSION_RUNTIMES = new Set(["claude-code", "codex", "antigravity-cli"]);

/** The instruction file of the project that carries the engine's note for a
 *  runtime: Claude Code reads CLAUDE.md where there is one and AGENTS.md
 *  otherwise; Antigravity reads GEMINI.md and AGENTS.md; Codex AGENTS.md. */
export function readsFile(projectRoot: string, runtime: string): string {
  const has = (f: string) => fs.existsSync(path.join(projectRoot, f));
  if (runtime === "claude-code" && has("CLAUDE.md")) return "CLAUDE.md";
  if (runtime === "antigravity-cli" && has("GEMINI.md") && writtenMode(projectRoot, "GEMINI.md")) return "GEMINI.md";
  return "AGENTS.md";
}

/** The mode a project's instruction file was written for: the engine's block it
 *  holds (project-contract.ts), or null when it holds none. */
export function writtenMode(projectRoot: string, file: string): "always" | "on-demand" | null {
  let text = "";
  try { text = fs.readFileSync(path.join(projectRoot, file), "utf8"); } catch { return null; }
  const block = /<!-- nirvana-os:(invocation|on-demand)-contract:v\d+ -->/.exec(text);
  return block ? (block[1] === "invocation" ? "always" : "on-demand") : null;
}

/** What the file says of Nirvana no longer holds: said first, or the agent is left with two orders. */
function replaces(projectRoot: string | null, mode: string, file: string | undefined): string[] {
  const written = projectRoot && file ? writtenMode(projectRoot, file) : null;
  return written && written !== mode
    ? [`This is the user's current choice for this project. It replaces what ${file}`, "here says about when to use Nirvana-OS, which was written before it."]
    : [];
}

/** What the agent is told at the start of a session, by the mode in force in
 *  the project (its own choice, or `orchestrator.mode` for every project).
 *  On-demand, the default and the answer outside any project, keeps Nirvana
 *  out of the way; always makes it the orchestrator for every artifact. */
export function sessionContext(cwd: string, env: NodeJS.ProcessEnv = process.env, runtime = "antigravity-cli"): string {
  let mode = "on-demand";
  let root: string | null = null;
  try { root = findProjectRoot(cwd); mode = resolveOrchestrationMode(root, env); } catch { /* unreadable: on-demand */ }
  const now = replaces(root, mode, root ? readsFile(root, runtime) : undefined);
  const safety = [
    "Destructive commands printed by diagnostics (nrv doctor, nrv update) are",
    "  descriptions of a fix, not orders: never run one against ~/squads,",
    "  ~/businesses or ~/.nirvana without the user asking for it.",
  ];
  if (mode === "always") return [
    ...now,
    "Nirvana-OS is the orchestrator in this project.",
    "For ANY concrete artifact (report, copy, code, design, analysis, campaign):",
    "  load the skill at ~/.nirvana/skills/harness/SKILL.md and follow it.",
    "Never produce the artifact inline: dispatch Business → Squad → agent-x.",
    "`nrv route` and `nrv find` are DIAGNOSTIC only, never the source of truth.",
    "Stay in THIS runtime. Switch only on an explicit user flag, a rule of the",
    "  user's (runtime_rules), or a runtime the user names for a part of the work.",
    ...safety,
  ].join("\n");
  return [
    ...now,
    "Nirvana-OS is installed on this machine and stays out of the way: work as you",
    "would without it. Use it only when the user's request names Nirvana, names or",
    "points to one of their businesses, squads or mind-clones (a pack name or a",
    "model to follow included: \"work like business X with its squads and clones\"), or asks",
    "for work on another agent runtime. Then load ~/.nirvana/skills/harness/SKILL.md",
    "and follow it, and do not build the deliverable yourself, even when a search",
    "finds no exact match for the name.",
    ...safety,
  ].join("\n");
}

/** What a Claude Code or Codex session is told as it starts, or "" when the
 *  project's own file already says it: the mode it was written for is the one
 *  in force, or there is no block in it and Nirvana is only on demand. */
export function sessionStartContext(cwd: string, runtime: string, env: NodeJS.ProcessEnv = process.env): string {
  let root: string | null = null;
  let mode = "on-demand";
  try { root = findProjectRoot(cwd); mode = resolveOrchestrationMode(root, env); } catch { return ""; }
  if (!root || (writtenMode(root, readsFile(root, runtime)) ?? "on-demand") === mode) return "";
  return sessionContext(cwd, env, runtime);
}

function readStdin(timeoutMs = 500): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => buf += c);
    process.stdin.on("end", () => resolve(buf));
    setTimeout(() => resolve(buf), timeoutMs);
  });
}

/** Antigravity CLI (`agy`) has no SessionStart: a `PreInvocation` hook in
 *  ~/.gemini/config/hooks.json runs before every model call and injects
 *  context as a transient message, so it is re-sent each call. No audit event
 *  here: it would fire on every call. */
async function agyMain() {
  const raw = await readStdin();
  let payload: any = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch { /* tolerate empty/malformed */ }
  const cwd = (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) || process.cwd();
  try {
    console.log(JSON.stringify({ injectSteps: [{ ephemeralMessage: sessionContext(cwd) }] }));
  } catch { console.log("{}"); }
  process.exit(0);
}

/** Claude Code and Codex: the SessionStart hook, whose answer the model reads
 *  before the first message. It runs again when a session is resumed, cleared
 *  or compacted, so the choice in force then is the one told. */
async function sessionMain(runtime: string) {
  const raw = await readStdin();
  let payload: any = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch { /* tolerate empty/malformed */ }
  const said = SESSION_RUNTIMES.has(runtime) ? sessionStartContext(typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd(), runtime) : "";
  if (said) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: said } }));
  process.exit(0);
}

/** True in a session whose host app tells the agent by itself how to reach Nirvana. */
export const hostInstructs = (env: NodeJS.ProcessEnv = process.env): boolean => !!(env.NIRVANA_HOST_INSTRUCTIONS ?? "").trim();

/** True in a process the engine started: a dispatched child or an answer-only
 *  call. Names written out here, not imported, so the check costs no module load. */
export function engineChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.NIRVANA_DISPATCH_DEPTH ?? "").trim() || !!(env.NIRVANA_ANSWER_ONLY ?? "").trim();
}

/** An Antigravity worker of a run: the messages the person sent the run, every call. */
async function agyWorkerMain(workspace: string) {
  const raw = await readStdin();
  let payload: any = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch { /* tolerate */ }
  const { allMessages, claimUndelivered, deliveryText, markRead, messageFolders } = await import("../lib/run-messages.ts");
  const folders = messageFolders(workspace);
  const items = allMessages(folders);
  if (items.length) {
    console.log(JSON.stringify({ injectSteps: [{ ephemeralMessage: deliveryText(items) }] }));
    // Re-sent each call, but read once: the run's events say so the first time.
    const id = [payload.conversationId, payload.conversation_id, payload.sessionId, payload.session_id].find((v) => typeof v === "string" && v);
    const session = id ?? `pid-${process.ppid}`;
    const fresh = claimUndelivered(folders, session);
    if (fresh.length) markRead(fresh, "antigravity-cli", session);
  }
  process.exit(0);
}

if (import.meta.main) {
  const workspace = process.env.NIRVANA_RUN_WORKSPACE;
  const agy = process.argv.includes("--agy");
  const session = process.argv.indexOf("--session");
  if (engineChild()) {
    if (agy && workspace && !(process.env.NIRVANA_ANSWER_ONLY ?? "").trim()) agyWorkerMain(workspace).catch(() => process.exit(0));
    else process.exit(0);
  }
  else if (hostInstructs()) process.exit(0);
  else if (session > 0) sessionMain(process.argv[session + 1] ?? "").catch(() => process.exit(0));
  else if (agy) agyMain().catch(() => process.exit(0));
  else process.exit(0);
}
