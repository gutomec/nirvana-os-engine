// claude-chrome.ts — Claude in Chrome, Claude Code's own browser, for the work it does headless.
//
// Claude in Chrome acts in the person's own Chrome, signed in as them, through
// its extension. `claude --help` (2.1.358): `--chrome` "Turn on Claude in
// Chrome"; a headless `claude -p` has it only when told. Its tools are named
// `mcp__claude-in-chrome__<tool>`.
//
// Where the person turned on autonomous mode (`approvals.mode: skip`, for the
// project or for everything) a worker gets it with nothing more: they allowed
// everything. Where they did not, it is turned on all the same, and a hook
// stands before each of its tools: the first use asks the person for their OK
// as an approval (nrv ask-person's kind), and only a yes lets it through for the
// rest of the run (scripts/chrome-gate-hook.ts).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { engineBunCommand } from "./engine-bun.js";
import { resolveSetting } from "./settings.ts";

/** The tools of Claude in Chrome, as a hook's matcher names them. */
export const CHROME_TOOLS_MATCHER = "mcp__claude-in-chrome__.*";
/** In a run folder: the question that asked the person for their Chrome, by id. */
export const CHROME_GATE_FILE = "_CHROME.json";
export const CHROME_GATE_HOOK_SCRIPT = path.join(import.meta.dir, "..", "scripts", "chrome-gate-hook.ts");

/**
 * Whether Claude Code found the Chrome extension: it records that itself, in
 * its own `.claude.json` (`cachedChromeExtensionInstalled`), under
 * `CLAUDE_CONFIG_DIR` when that is set. Where it found none (a server, a
 * computer with no Chrome), nothing is turned on.
 */
export function claudeHasChrome(env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = env.CLAUDE_CONFIG_DIR?.trim() || os.homedir();
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8"))?.cachedChromeExtensionInstalled === true;
  } catch {
    return false;
  }
}

/** Whether the person turned on autonomous mode where the work runs. */
export function autonomousAt(cwd?: string): boolean {
  try {
    return resolveSetting("approvals.mode", cwd ? { cwd } : {}).value === "skip";
  } catch {
    return false;
  }
}

/** How long a worker's first use of Chrome may wait for the person: their whole time to answer, and a minute more. */
export function chromeGateTimeoutS(): number {
  const minutes = Number(resolveSetting("orchestrator.question_timeout_min").value) || 15;
  return minutes * 60 + 60;
}

type Hooks = Record<string, unknown[]>;

/** The hook that asks the person before Claude in Chrome's tools, run by the bun that runs the engine. */
export function chromeGateHooks(bun: string = process.execPath): Hooks {
  const runner = /^bun(\.exe)?$/i.test(path.basename(bun)) ? bun : "bun";
  return {
    PreToolUse: [{ matcher: CHROME_TOOLS_MATCHER, hooks: [{ type: "command", command: `${engineBunCommand(runner)} "${CHROME_GATE_HOOK_SCRIPT}"`, timeout: chromeGateTimeoutS() }] }],
  };
}

/**
 * A settings file holding what `settings` held (a file, a JSON text, or
 * nothing) with `hooks` added to its own, written where only this user reads.
 * Claude Code takes one `--settings`, so the worker's fence and hooks and these
 * go in the same file.
 */
export function settingsWithHooks(settings: string | undefined, hooks: Hooks): string {
  let base: Record<string, unknown> = {};
  if (settings) {
    try {
      const text = settings.trim().startsWith("{") ? settings : fs.readFileSync(settings, "utf8");
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed;
    } catch {
      base = {};
    }
  }
  const own = (base.hooks && typeof base.hooks === "object" ? base.hooks : {}) as Hooks;
  const merged: Hooks = { ...own };
  for (const [event, entries] of Object.entries(hooks)) merged[event] = [...(Array.isArray(own[event]) ? own[event] : []), ...entries];
  const file = path.join(os.tmpdir(), `nrv-settings-${randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...base, hooks: merged }), { encoding: "utf8", mode: 0o600 });
  return file;
}
