// slow-commands.ts: a worker does not sit in front of a slow command.
//
// Much of the time of a work with builds, tests or renders goes by with nobody
// thinking: one command after another, each waited for. Every worker is told how
// to run them, and a Claude Code worker is reminded right after one that took
// long, when it is about to choose the next (run-messages-hook.ts).

import * as os from "node:os";

/** A command that took this long is worth a word. */
export const SLOW_COMMAND_MS = 20_000;

/** How many heavy commands this computer runs side by side without slowing the person's own work. */
export const sideBySide = (cores = os.cpus().length, bytes = os.totalmem()): number => Math.max(1, Math.min(3, Math.floor(cores / 4), Math.floor(bytes / (5 * 1024 ** 3))));

export function slowCommandsDirective(most = sideBySide()): string {
  return `\n\nSLOW COMMANDS: ${most > 1
    ? `split a slow command (a test suite, a render, a conversion of many files) into parts that do not depend on each other and run up to ${most} of them at the same time, in one step`
    : "this computer has room for one heavy command at a time: run them one after the other"}. `
    + "Give each its own time limit, never wait with `sleep` for something you can be told of, and do not run again what already passed and did not change. Every check you would do is still done.";
}

/** Commands whose whole point is to wait for somebody else's work. */
const WAITS = /\bnrv\s+(?:job\s+wait|dispatch|revise|work|exec|ask|multi-target)\b/;

/** What a worker reads after a command that took long, or "" when there is nothing to say. */
export function slowCommandNote(payload: Record<string, unknown>): string {
  const ms = Number(payload.duration_ms);
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  if (payload.tool_name !== "Bash" || !(ms >= SLOW_COMMAND_MS) || input.run_in_background === true || WAITS.test(String(input.command ?? ""))) return "";
  return `That command took ${Math.round(ms / 1000)} s. If you run it or one like it again, split it into independent parts${sideBySide() > 1 ? ` and run up to ${sideBySide()} at the same time` : ""}, and run only what your change touched; keep every check the work needs.`;
}
