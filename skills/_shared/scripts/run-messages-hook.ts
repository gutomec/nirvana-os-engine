#!/usr/bin/env bun
/**
 * run-messages-hook.ts — hands a running worker what the person told its run.
 *
 *   bun run-messages-hook.ts claude-code     a PostToolUse hook of Claude Code
 *
 * The engine puts it in the settings file of each Claude Code worker it starts
 * in a run folder (run-workspace.ts), never in the person's own settings, so it
 * runs only inside dispatched work. After each tool call it looks in the run's
 * `_MESSAGES/` for what this session has not had yet and answers with it as
 * `additionalContext`, which the model reads before its next step, in the same
 * session (run-messages.ts has the whole design). Codex gets the same from the
 * engine's `post codex` audit hook, Antigravity from its PreInvocation hook.
 * After a command that took long it also says how to run the next one
 * (slow-commands.ts): of these programs only Claude Code tells its hook the time.
 *
 * Failure mode: never block the tool call. Anything wrong ends it with exit 0
 * and no output.
 */

const RUN_WORKSPACE_ENV = "NIRVANA_RUN_WORKSPACE";

async function readStdin(timeoutMs = 1000): Promise<string> {
  return await new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { buf += chunk; });
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", () => resolve(buf));
    setTimeout(() => resolve(buf), timeoutMs);
  });
}

async function main(): Promise<void> {
  const workspace = process.env[RUN_WORKSPACE_ENV];
  // Outside a run there is nothing to deliver: no module is loaded.
  if (!workspace) return;
  const raw = await readStdin();
  let payload: Record<string, unknown> = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch { /* tolerate */ }
  const { messageFolders, claimUndelivered, deliveryText, markRead } = await import("../lib/run-messages.ts");
  const session = typeof payload.session_id === "string" && payload.session_id ? payload.session_id : `pid-${process.ppid}`;
  const items = claimUndelivered(messageFolders(workspace), session);
  const { slowCommandNote } = await import("../lib/slow-commands.ts");
  const text = [deliveryText(items), slowCommandNote(payload)].filter(Boolean).join("\n\n");
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: text } }));
  if (items.length) markRead(items, "claude-code", session);
}

if (import.meta.main) {
  main().then(() => process.exit(0), () => process.exit(0));
}
