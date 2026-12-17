// run-message-delivery.ts — whether a message reaches the work under way, by runtime.
//
// `nrv job tell` keeps a message for the run whatever its runtime; what differs
// is whether the worker reads it while it works (run-messages.ts). Said here,
// so whoever sent it can tell the person the truth: read at the next step, or
// not before the work ends.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codexConfigPath, codexHookTrustEntries, codexHooksPath } from "./codex-hooks.ts";
import { readRunEvents } from "./run-events.ts";

export interface MessageDelivery {
  /** The runtime the run's worker is on, when the run names it. */
  runtime: string | null;
  /** true: read at its next step. false: not while it works. null: the runtime is not known. */
  live: boolean | null;
  /** In words for the person. */
  how: string;
}

/** The runtime a dispatch was started on, as its recorded command names it (`--runtime`, `--exec=<rt>`). */
export function runtimeOfCommand(command: readonly string[] | null | undefined): string | null {
  const args = command ?? [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const joined = /^--(?:runtime|exec)=(.+)$/.exec(arg);
    if (joined) {
      const value = joined[1]!.trim();
      if (value && value !== "auto") return value;
    } else if (arg === "--runtime" && args[i + 1] && !args[i + 1]!.startsWith("-")) {
      return args[i + 1]!.trim();
    }
  }
  return null;
}

/**
 * The runtime a job's worker is on: as its command names it, else as its run
 * said when it started (`run.started`, whose runtime the dispatch chose).
 */
export function runtimeOfJob(job: { command?: readonly string[] | null; run_dir?: string | null }): string | null {
  const named = runtimeOfCommand(job.command);
  if (named || !job.run_dir) return named;
  const started = readRunEvents(job.run_dir).events.find((event) => event.type === "run.started");
  const runtime = started?.data?.runtime;
  return typeof runtime === "string" && runtime ? runtime : null;
}

/** The engine's Codex PostToolUse hook is there and trusted, so `codex exec` runs it. */
export function codexHookReady(hooksFile = codexHooksPath(), configFile = codexConfigPath()): boolean {
  try {
    const raw = fs.readFileSync(hooksFile, "utf8");
    if (!raw.includes("audit-emit-from-hook.ts")) return false;
    const doc = JSON.parse(raw);
    const post = (doc?.hooks?.PostToolUse ?? []).flatMap((group: any) => group?.hooks ?? []).some((h: any) => typeof h?.command === "string" && h.command.includes("audit-emit-from-hook.ts") && /\bpost\s+codex\b/.test(h.command));
    if (!post) return false;
    return codexHookTrustEntries(hooksFile, configFile, "audit-emit-from-hook.ts").some((entry) => entry.event === "PostToolUse" && entry.trusted);
  } catch { return false; }
}

/** The engine's Antigravity PreInvocation hook is in agy's hooks file. */
export function agyHookReady(hooksFile = path.join(os.homedir(), ".gemini", "config", "hooks.json")): boolean {
  try {
    const doc = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
    return (doc?.["nirvana-os"]?.PreInvocation ?? []).some((h: any) => typeof h?.command === "string" && h.command.includes("gemini-session-start.ts") && h.command.includes("--agy"));
  } catch { return false; }
}

export function messageDelivery(
  runtime: string | null,
  ready: { codex?: () => boolean; agy?: () => boolean } = {},
): MessageDelivery {
  if (!runtime) return { runtime: null, live: null, how: "The run does not say which runtime does the work, so it is not known whether the message reaches it while it works." };
  if (runtime === "claude-code") return { runtime, live: true, how: "Claude Code reads it after the tool call it is making, in the session it is working in." };
  if (runtime === "codex") {
    return (ready.codex ?? codexHookReady)()
      ? { runtime, live: true, how: "Codex reads it after its next command or file change, in the session it is working in." }
      : { runtime, live: false, how: "Codex does not have the engine's hook trusted on this computer (`nrv install` sets it), so the message does not reach this work while it runs." };
  }
  if (runtime === "antigravity-cli") {
    return (ready.agy ?? agyHookReady)()
      ? { runtime, live: true, how: "Antigravity reads it before its next model call, in the session it is working in." }
      : { runtime, live: false, how: "Antigravity does not have the engine's hook on this computer (`nrv install` sets it), so the message does not reach this work while it runs." };
  }
  return { runtime, live: false, how: `${runtime} takes no message while it works, so it does not reach this work before it ends. A brief sent with it still counts when the delivery is judged.` };
}
