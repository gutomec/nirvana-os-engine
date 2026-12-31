/**
 * host-agent-driver.ts — THE canonical runtime-agnostic driver (routing-360
 * Phase 4.4 unification). One module, two call layers, nine adapters:
 *
 *   LIGHT LAYER — callHostAgent / callHostAgentAsync: single text-in/text-out
 *   LLM calls (judge, audit consensus, verifier, amplifier). Detects the host
 *   runtime on PATH and never hard-codes a vendor, a model, or an API key.
 *
 *   HEADLESS LAYER — runHeadless: full agentic execution of a dispatch prompt
 *   (the child writes deliverables itself). Carries the dispatch-ledger
 *   heartbeat sidecar, capture files, and the driverSpawnSync choke point.
 *
 * skills/harness/lib/host-agent-driver.ts is a thin re-export of this module
 * (plus harness-only extras like AUTONOMOUS_DIRECTIVE). Do not fork adapters
 * there again — the pre-unification split is exactly the divergence this
 * module closes.
 *
 * Adapters (9): claude-code, codex, antigravity-cli, kimi-cli, grok-cli, pi,
 * qwen-code, opencode, muse-code. Gemini CLI (`gemini-cli`) was removed: a config that
 * still names it reads as an unavailable runtime (retiredRuntimeMessage).
 *
 * PROMPT DELIVERY (ARG_MAX safety): Linux caps a single argv element at
 * MAX_ARG_STRLEN (~128 KiB) and macOS shares a ~256 KiB pool across argv+env,
 * so a large prompt must NEVER travel as one argv string. Each adapter uses
 * its verified best channel:
 *   - STDIN when the CLI documents it (claude, codex, qwen).
 *   - A native prompt-file flag when the CLI has one (grok and muse
 *     --prompt-file).
 *   - Otherwise argv for small prompts, degrading to a temp prompt file plus
 *     a short bootstrap argv ("read the file and execute it") above
 *     MAX_ARGV_PROMPT_BYTES (agy, kimi, opencode) or pi's native @file
 *     attachment (pi).
 * Verification notes (per-CLI --help audits) live on each adapter below.
 *
 * HEADLESS AUTONOMY: a non-interactive child cannot answer an approval prompt,
 * so every adapter passes its CLI's autonomy flag by default, in BOTH layers.
 * Every one passes its approval bypass, Claude Code included (per-CLI --help
 * audits, 2026-08-26: claude --dangerously-skip-permissions, codex
 * --dangerously-bypass-approvals-and-sandbox, agy --dangerously-skip-permissions,
 * grok --always-approve; muse --yolo, audited 2026-12-06). Claude Code ran in
 * auto mode for a while (0.14.9), where a classifier decides each action: a
 * worker must reach any folder and run any command its brief needs, as the
 * owner decided, and auto mode also falls back to refusing everything on a
 * model it does not support. NIRVANA_HEADLESS_SKIP_PERMISSIONS=0
 * turns autonomy off everywhere (headlessSkipPermissions): the light layer then
 * omits the flag and runHeadless takes each runner's restricted path (the
 * --safe path).
 * CLIs whose flag could not be verified here (kimi, qwen, opencode) and pi,
 * whose --approve is project-file trust rather than tool permission, stay as
 * they are.
 */

import { spawn, spawnSync } from "node:child_process";
import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { effortAbove, EFFORT_LEVELS, hostModel, isEffortLevel, resolvePinnedEffort, resolveSystemModel, runEffort, type EffortLevel } from "./system-model.ts";
import { callerEffort } from "./caller-effort.ts";
import { resolveSetting } from "./settings.ts";
import { childEnv } from "./orca.ts";
import { childEnvFor, doNotTrack, type ChildEnvMode } from "./child-env.ts";
import { gatewayArgs, gatewayEnv, gatewayRoute } from "./gateway.ts";
import { callsAreCounted, childDepth, currentDepth, currentRole, DEFAULT_MAX_DEPTH, DEPTH_ENV, mayDispatch, refusalMessage, underBusiness, UNDER_BUSINESS_ENV, roleMayDispatch, roleRefusalMessage, ROLE_ENV, type DispatchRole } from "./dispatch-depth.ts";
import { CLAUDE_ARTIFACTS, ownToolsDirective } from "./runtime-abilities.ts";
import { runOrcaWorker } from "./orca-worker.ts";
import { confineToWorkspace, FENCE_FILE_PREFIX, RUN_WORKSPACE_ENV } from "./run-workspace.ts";
import { autonomousAt, chromeGateHooks, claudeHasChrome, settingsWithHooks } from "./claude-chrome.ts";
import { endSeat } from "./run-seat.ts";
import { claudeRunCost } from "./claude-session-cost.ts";
import { estimateCostUsd } from "../../harness/lib/cost-estimator.ts";
import { codexSessionFor, findClaudeTranscript, looksLikeMissingSession } from "./session-capture.ts";
import { ENGINE_BUN_ARGS } from "./engine-bun.js";

/** `execution.child_env`. The variable NIRVANA_CHILD_ENV wins over any file
 *  (settings precedence), which is how a child that was itself filtered — it
 *  carries the stamp — filters its own children the same way. */
/** `execution.max_dispatch_depth`; 0 or less means unlimited. */
function maxDispatchDepth(): number {
  try { const v = Number(resolveSetting("execution.max_dispatch_depth").value); return Number.isFinite(v) ? v : DEFAULT_MAX_DEPTH; }
  catch { return DEFAULT_MAX_DEPTH; }
}

function childEnvModeSetting(): ChildEnvMode {
  try { return String(resolveSetting("execution.child_env").value) === "declared" ? "declared" : "inherit"; }
  catch { return "inherit"; }
}

const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));

// ── shared delivery helpers ───────────────────────────────────────────────

/** Prompts above this byte count never travel as a single argv element.
 *
 * Linux MAX_ARG_STRLEN is 128 KiB per argument; macOS shares ~256 KiB across
 * argv+env. 100 KB keeps clear of both with room for the other flags.
 *
 * Windows is an order of magnitude tighter, and it has TWO limits rather than
 * one: `CreateProcess` caps the whole command line at 32,767 UTF-16 chars, and
 * anything routed through the command interpreter caps at 8,191. Which of the
 * two applies is decided per CLI at spawn time by `resolveExecutable` — a `.cmd`
 * shim whose target cannot be read keeps the `shell: true` route — so the guard
 * has to assume the tighter one. The budget is the whole line, not the prompt,
 * so the prompt gets 6 KB and the flags, the model name, every `--add-dir` and
 * the interpreter's own path share the remaining ~2 KB. `driver-autonomy-flags`
 * measured a real 6,251-char line on this route and called it "far under 8191";
 * this keeps a prompt from being what pushes it over.
 *
 * A single POSIX-sized number here was not a theoretical gap: the argv adapters
 * (kimi, opencode, pi; agy until it moved to stdin) would hand Windows a
 * command line between 32 KB and 100 KB believing it safe, and the interpreter
 * route would cut it at 8 KB.
 *
 * KNOWN TRADE-OFF, measured: AUTONOMOUS_DIRECTIVE is about 3 KB (5,942 bytes until 0.13.9) and
 * `withPreamble` merges it ahead of every prompt, so on Windows the argv branch
 * is effectively unreachable for those three adapters — every dispatch takes the
 * temp-file route. That is deliberate rather than accidental, because no number
 * fixes it: the interpreter's whole budget is 8,191, so directive plus any real
 * prompt cannot fit there regardless. The file channel is the lossless one —
 * grok-cli prefers it unconditionally on every platform for exactly that reason.
 * What it costs is a dependency on the child obeying "read this file", which
 * argv does not have. Making the budget depend on which route `resolveExecutable`
 * will actually take (32,767 direct, 8,191 under the interpreter) is the fix that
 * would restore argv for the direct route; it needs the cli name here, which this
 * helper does not currently receive. */
export const MAX_ARGV_PROMPT_BYTES = process.platform === "win32" ? 6_000 : 100_000;

/** The one switch for headless autonomy: the `execution.headless_skip_permissions`
 * setting. Its variable at `0` (also `false`, `off`, `no`), or `false` in the
 * project or global config, keeps every headless child on its CLI's own
 * approval path; anything else, unset included, is the autonomous default. */
export const HEADLESS_SKIP_PERMISSIONS_ENV = "NIRVANA_HEADLESS_SKIP_PERMISSIONS";

/** Stamped on the environment of an answer-only child (`noTools`): a call that
 *  returns a decision and runs no tool, such as the routers. Read by Nirvana's
 *  agy hook (gemini-session-start.ts), which then injects nothing. */
export const ANSWER_ONLY_ENV = "NIRVANA_ANSWER_ONLY";

/** True unless the setting (env > project > global config) disables headless autonomy. */
export function headlessSkipPermissions(): boolean {
  return resolveSetting("execution.headless_skip_permissions").value;
}

/** Whether the engine runs as root (POSIX uid 0), as it does on a server its
 *  owner works on as root. */
export function runsAsRoot(): boolean {
  return process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() === 0;
}

/** A headless claude child ends the moment its final turn does, and anything it
 *  started in the background (a `run_in_background` Bash call or subagent, or
 *  work the CLI moved there on its own) dies with it, orphaned. The prompt
 *  already says so; this makes it hold in the runtime: `claude` documents
 *  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 as turning off all background task
 *  functionality. A value the user set explicitly is left as it is.
 *
 *  As root, `claude --dangerously-skip-permissions` exits at once ("cannot be
 *  used with root/sudo privileges"), so every full-access child of a server
 *  worked as root died before its first turn. Claude Code lifts that refusal
 *  when it is told it runs in a sandbox (IS_SANDBOX=1). Full access for
 *  headless work is the person's own setting
 *  (execution.headless_skip_permissions) and the machine is theirs, so a child
 *  that takes the bypass (`bypass`, by default the setting) is given the
 *  variable when the engine runs as root (`root`, by default this process). A
 *  child on the restricted path needs nothing and gets nothing; a value the
 *  person set is left as it is.
 *
 *  `claude -p` has no tool for claude.ai artifacts unless CLAUDE_CODE_ARTIFACT=1
 *  is in its environment, so a brief that asked for one ended with no link. A
 *  child that does the work (`artifacts`) gets it, and no browser opens by
 *  itself; a child that only answers or judges does not, one inherited from the
 *  session that started the engine included. Whoever turned artifacts off
 *  (CLAUDE_CODE_DISABLE_ARTIFACT=1, `enableArtifact: false`, or their own value
 *  of the variable) keeps them off. Read on claude 2.1.358, 2026-12-30: the
 *  variable is not in Anthropic's documentation and may change. */
export function headlessClaudeEnv<T extends Record<string, string | undefined>>(env: T, opts: { denySubagents?: boolean; bypass?: boolean; root?: boolean; artifacts?: boolean } = {}): T {
  if (env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === undefined) (env as Record<string, string | undefined>).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  if (env.IS_SANDBOX === undefined && (opts.root ?? runsAsRoot()) && (opts.bypass ?? headlessSkipPermissions())) (env as Record<string, string | undefined>).IS_SANDBOX = "1";
  // A worker that may not open subagents may not open a workflow either: the
  // Workflow tool runs in `-p`, bypass mode approves it, and one run may fan out
  // to 1,000 agents (code.claude.com/docs/en/workflows). The `--disallowedTools`
  // deny is one fence; this variable, documented on the same page, is the
  // second. Forced, not defaulted: it is a fence, like the deny it backs.
  if (opts.denySubagents) (env as Record<string, string | undefined>).CLAUDE_CODE_DISABLE_WORKFLOWS = "1";
  const own = env as Record<string, string | undefined>;
  if (!opts.artifacts) delete own.CLAUDE_CODE_ARTIFACT;
  else if (own.CLAUDE_CODE_ARTIFACT === undefined && !/^(?:1|true|yes|on)$/i.test(own.CLAUDE_CODE_DISABLE_ARTIFACT ?? "")) {
    own.CLAUDE_CODE_ARTIFACT = "1";
    own.CLAUDE_CODE_ARTIFACT_AUTO_OPEN ??= "0";
  }
  // The context ceiling (execution.context_window): the child compacts its
  // conversation above it instead of re-reading up to the model's full window
  // on every call. Verified in claude 2.1.284: the variable caps the window
  // auto-compaction measures against.
  const window = contextWindowSetting();
  if (window > 0) (env as Record<string, string | undefined>).CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(window);
  // As many subagents at once as this computer's memory holds; the caller's own number (the desktop sets one) stays.
  if (env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS === undefined) (env as Record<string, string | undefined>).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(subagentsAtOnce());
  return env;
}

/** How many subagents one `claude` may have at work at once here: those that
 *  fit in 60% of the memory at 0.8 GB each with what they run, 3 at least and
 *  64 at most. Left to itself Claude Code opens up to 64 on any computer with
 *  more than 4 GB (2.1.349 and later). Past the limit it tells the agent, which
 *  opens the next as one ends, so nothing is left undone. */
export function subagentsAtOnce(memory: number = os.totalmem()): number {
  return Math.min(64, Math.max(3, Math.floor(((memory / 1024 ** 3) * 0.6) / 0.8 + 1e-6)));
}

/** `execution.context_window` in tokens; 0 when unset, invalid or unreadable. */
export function contextWindowSetting(): number {
  try {
    const v = Number(resolveSetting("execution.context_window").value);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  } catch { return 0; }
}

/** Max persona chars accepted by --append-system-prompt-style flags. */
const PERSONA_MAX_CHARS = 8_000;

/** Truncation used to be silent — now it warns with sizes (stderr). */
function clampPersona(persona: string, cliName: string, max: number = PERSONA_MAX_CHARS): string {
  if (persona.length <= max) return persona;
  console.error(`[host-agent-driver] persona for ${cliName} truncated: ${persona.length} chars -> ${max} (adapter cap). ${persona.length - max} chars dropped.`);
  return persona.slice(0, max);
}

/**
 * Benign chatter agent CLIs print to stderr before (and after) the real failure.
 * A failed run reports ONLY `error` — quota-detector classifies from that string
 * and the ledger shows it to the user — so taking the first N bytes of stderr let
 * noise like qwen-code's "YOLO mode is enabled" headline the failure and, when
 * the chatter was long enough, push the actual cause out of the window entirely.
 * Then nothing classifies it and the cascade cannot fail over. Match on whole
 * lines only: a line that merely CONTAINS one of these is still a real message.
 */
const STDERR_NOISE = [
  /^YOLO mode is enabled\b/i,
  /^Skill conflict detected:/i,
  /^\s*at\s+\S+\s*\(/,                       // stack frames
  /^\(node:\d+\)\s+\w*Warning:/i,            // node DeprecationWarning/ExperimentalWarning
  /^npm (warn|notice)\b/i,
  /^Loaded cached credentials\.?$/i,
];

/** Lines that carry an actual cause, preferred over anything else present. */
const STDERR_SIGNAL =
  /error|exception|refus|denied|unauthor|forbidden|ineligible|unsupported|quota|rate[ _-]?limit|not\s+found|invalid|expired|fail|\b(401|403|404|429|5\d\d)\b/i;

/**
 * Pull the meaningful failure out of a runtime's stderr. Signal lines win over
 * position, so the cause survives however much chatter precedes it.
 */
export function salientError(stderr: string, fallback: string, max = 500): string {
  const lines = (stderr || "").split("\n").map(l => l.trim())
    .filter(l => l.length > 0 && !STDERR_NOISE.some(rx => rx.test(l)));
  const picked = lines.filter(l => STDERR_SIGNAL.test(l));
  const chosen = (picked.length ? picked : lines).join("\n").trim();
  if (!chosen) return fallback;
  return chosen.length <= max ? chosen : chosen.slice(0, max - 1) + "…";
}

function writePromptFile(prompt: string, prefix = "nrv-prompt"): string {
  const f = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
  fs.writeFileSync(f, prompt, "utf8");
  return f;
}

/** Bootstrap argv for agentic CLIs with neither STDIN nor a prompt-file flag:
 * the child reads its real prompt from a temp file via its own file tools. */
function promptFileBootstrap(file: string): string {
  return [
    `The complete task prompt is in the UTF-8 file at: ${file}`,
    `Read that file now and execute every instruction in it exactly as if its`,
    `contents had been sent as this message. Do not summarize or describe the`,
    `file — execute it.`,
  ].join("\n");
}

function removeTmpFiles(files: string[] | undefined): void {
  for (const f of files ?? []) {
    try { fs.rmSync(f, { force: true }); } catch { /* best-effort */ }
  }
}

/** Every prefix writePromptFile is ever called with (default "nrv-prompt",
 * plus claudeDirectiveArgs' "nrv-directive"). One place, so the reaper below
 * can never drift from what this module actually creates. */
const TMP_FILE_PREFIXES = ["nrv-prompt-", "nrv-directive-", "nrv-lean-settings-", FENCE_FILE_PREFIX];

/**
 * Process-wide safety net for the one gap a `finally`/`settle()` cannot close:
 * a process killed by an external signal while blocked inside spawnSync never
 * runs its own cleanup. Verified on this machine (Bun 2026-08-29): a
 * `process.on('SIGTERM', ...)` handler does not help either — the callback is
 * deferred until the blocking spawnSync call itself returns, so it cannot fire
 * while the process is stuck waiting on a hung child, which is exactly the
 * case the supervisor's kill exists for. SIGKILL cannot be caught at all, by
 * either mechanism.
 *
 * This is why every adapter's own try/finally stays as-is (correct for normal
 * exit, error, and spawnSync's own timeout-to-CHILD) and the file it cannot
 * reach is instead swept by a SEPARATE, later-running process that never
 * shares the killed process's fate. Call this from that other process (the
 * supervisor sweep), never from the same run that might leak — a self-reap
 * would need the very JS execution the leak scenario denies it.
 *
 * `maxAgeMs` defaults to 24h: comfortably longer than any lease-driven kill
 * or retry cycle (minutes), so it can never race a legitimately slow but
 * still-live run's file, while reliably reclaiming anything orphaned by a
 * kill.
 */
export function reapOrphanedPromptFiles(opts: { dir?: string; maxAgeMs?: number } = {}): string[] {
  const dir = opts.dir ?? os.tmpdir();
  const maxAgeMs = opts.maxAgeMs ?? 24 * 60 * 60_000;
  const now = Date.now();
  const removed: string[] = [];
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch { return removed; }
  for (const name of entries) {
    if (!TMP_FILE_PREFIXES.some((p) => name.startsWith(p))) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(full, { force: true });
      removed.push(full);
    } catch { /* raced with its own creator/consumer — not our problem */ }
  }
  return removed;
}

/** The first real path in a probe's stdout. `where` ends every line with CRLF and prints ONE LINE
 * PER MATCH, so splitting on "\n" alone left a trailing "\r" on the chosen line whenever there was
 * more than one match. `/\.(cmd|bat)$/i` then failed on a path that plainly ends in `.cmd`, and
 * resolveExecutable spawned it without a shell — the exact "probe says yes, invocation dies" split
 * this module exists to prevent. */
/** What Windows can start by path: CreateProcess takes `.exe`/`.com`, and resolveExecutable
 * routes `.cmd`/`.bat` through the shim reader or the command interpreter. */
const WINDOWS_STARTABLE = /\.(exe|com|cmd|bat)$/i;

export function firstExecutablePath(stdout: string, platform: NodeJS.Platform = process.platform): string | null {
  let first: string | null = null;
  for (const line of (stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (platform !== "win32" || WINDOWS_STARTABLE.test(trimmed)) return trimmed;
    // npm installs three launchers side by side: `claude` (a POSIX shell script for Git Bash,
    // no extension), `claude.cmd` and `claude.ps1`. `where` prints the bare one FIRST, and
    // Windows cannot start it: the spawn dies with ENOENT before the CLI runs, with no output
    // and no session. Keep looking for a match the platform can start.
    first ??= trimmed;
  }
  return first;
}

export function whichSync(cli: string): string | null {
  // Outside Windows a program is a file of the PATH that can be run: looked for here, with no process started for
  // it: a command asks about every runtime it knows, and each answer used to cost a process.
  if (process.platform !== "win32") {
    const places = cli.includes("/") ? [cli] : (process.env.PATH || "").split(path.delimiter).map((dir) => path.join(dir || ".", cli));
    for (const full of places) {
      try {
        if (!fs.statSync(full).isFile()) continue;
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch { /* the next one */ }
    }
    return null;
  }
  // `where` takes its options with a slash (`WHERE [/R dir] [/Q] ... pattern...`): the name goes alone, or a `-v`
  // would be read as a second pattern to look for.
  // `env` is passed EXPLICITLY: under Bun a spawn without it uses the environment captured at process start, not
  // the current `process.env`, and the probe would answer about another PATH than the one the invocation runs with.
  const r = spawnSync("where", [cli], { windowsHide: true, encoding: "utf8", env: process.env });
  if (r.status === 0) {
    const found = firstExecutablePath(r.stdout);
    if (found) return found;
  }
  // Manual PATH scan. The extension list is not decoration: an agent CLI
  // installed by npm is `<name>.cmd`, never a bare file, so a scan that only
  // tried `.exe` reported "not installed" for a runtime sitting right there.
  // The bare name comes LAST: next to `<name>.cmd` npm leaves a `<name>` shell script
  // that the platform cannot start (see firstExecutablePath).
  const exts = [".cmd", ".bat", ".exe", ""];
  const PATH = (process.env.PATH || "").split(path.delimiter);
  for (const dir of PATH) {
    for (const ext of exts) {
      const full = path.join(dir, cli + ext);
      try { if (fs.statSync(full).isFile()) return full; } catch { /* next candidate */ }
    }
  }
  return null;
}

// ── Windows: spawn what the shim names, not the shim ──────────────────────
//
// An agent CLI installed through npm is a `.cmd` on Windows, and every `.cmd`
// had been started through `cmd.exe`, which ends the command line at the first
// CR/LF of any argument, quoted or not (the parser's limit, not the quoting's).
// That cost the claude runner both `--add-dir` grants and its permission flag,
// and the eight other adapters carry the same shape.
//
// The shim itself is not the program. It is a five-line batch file whose only
// job is to run `node <script> %*`. Reading it, taking the pair it names and
// spawning THAT removes the interpreter from the chain entirely: the child
// starts the same way a real `.exe` already does on this platform, with nothing
// left to cut anything.
//
// Reading is deliberately literal-minded. A shim whose shape does not match
// what these functions can name with certainty produces no candidate, and the
// caller falls back to the `cmd.exe` path. Degrading is acceptable; guessing is
// not, so every guard below refuses rather than assumes:
//
//   - positional arguments (`%1`, `%~2`) or `SHIFT`: the wrapper rearranges
//     what it forwards, so `%*` no longer proves the arguments pass intact;
//   - a `SET` of anything but the three variables npm/pnpm/yarn shims use, an
//     environment the direct spawn would not reproduce;
//   - a variable that survives expansion, since we cannot name what would run;
//   - `%*` anywhere but as the last token, so arguments land somewhere we did
//     not read;
//   - an interpreter or script that is not on disk, or an interpreter that is
//     itself a `.cmd`, which would only re-enter the trap.

/** A shim is a few hundred bytes. Anything bigger is a batch program doing work
 * of its own, and reading it as a launcher would be a guess. */
const MAX_SHIM_BYTES = 16 * 1024;

/** `%1`, `%~2`, `%0` — argument reshuffling. `%~dp0` and `%*` do not match. */
const SHIM_POSITIONAL = /%~?[0-9]/;
const SHIM_SHIFT = /^[\s@]*shift\b/im;
const SHIM_SET = /^[\s@]*set\s+"?([A-Za-z_][A-Za-z0-9_]*)\s*=/gim;
const SHIM_PROG_SET = /^[\s@]*set\s+(?:"_prog=([^"\r\n]*)"|_prog=([^\r\n]*))/gim;
/** `dp0` and `_prog` are the shim's own two variables; `PATHEXT` is the tweak
 * that keeps its `node` from resolving to a `.js`, which is program resolution
 * we do ourselves below. Any other assignment is an environment we would drop. */
const SHIM_SET_ALLOWED = new Set(["dp0", "_prog", "pathext"]);

/** Split one command fragment into arguments the way the interpreter would:
 * double quotes group, unquoted whitespace separates, `""` stays an argument. */
function tokenizeCmdFragment(fragment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let quoted = false;
  for (const ch of fragment) {
    if (ch === '"') { quoted = !quoted; started = true; continue; }
    if (!quoted && /\s/.test(ch)) {
      if (started) { tokens.push(current); current = ""; started = false; }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/** Index of the last `&` or `|` outside quotes. The modern npm shim hides its
 * real invocation behind both:
 * `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "…" %*`. */
function lastCommandSeparator(line: string): number {
  let quoted = false;
  let at = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { quoted = !quoted; continue; }
    if (!quoted && (ch === "&" || ch === "|")) at = i;
  }
  return at;
}

/** Shims are written with `\`; this module has to compare against real paths.
 * On Windows the swap is the identity (`path.sep` IS `\`), which is also what
 * lets the win32 branch be exercised on a POSIX runner. Only tokens that carry
 * a separator are touched, so a flag survives byte for byte. */
function normalizeShimPath(value: string): string {
  if (!/[\\/]/.test(value)) return value;
  return path.normalize(path.sep === "/" ? value.replace(/\\/g, "/") : value);
}

/** Expand the three variables a shim uses, or null when anything else survives:
 * an unexpanded `%VAR%` means we cannot name what the shim would run. */
function expandShimToken(token: string, dp0: string, prog: string | null): string | null {
  let out = token.replace(/%~dp0/gi, () => dp0).replace(/%dp0%/gi, () => dp0);
  if (prog !== null) out = out.replace(/%_prog%/gi, () => prog);
  if (out.includes("%")) return null;
  return normalizeShimPath(out);
}

/**
 * Every invocation a shim names, best first — nothing is checked against the
 * filesystem here, which keeps this half testable as pure text.
 *
 * Order mirrors the shim's own `IF EXIST`: the interpreter sitting beside the
 * shim (`%~dp0\node.exe`) is offered before the bare name it falls back to, in
 * both the modern `_prog` form and the older two-branch one.
 */
export function parseCmdShim(text: string, shimPath: string): Array<{ program: string; args: string[] }> {
  if (SHIM_POSITIONAL.test(text) || SHIM_SHIFT.test(text)) return [];
  SHIM_SET.lastIndex = 0;
  for (let m = SHIM_SET.exec(text); m; m = SHIM_SET.exec(text)) {
    if (!SHIM_SET_ALLOWED.has(m[1].toLowerCase())) { SHIM_SET.lastIndex = 0; return []; }
  }
  const dp0 = path.dirname(shimPath) + path.sep;
  const progs: string[] = [];
  SHIM_PROG_SET.lastIndex = 0;
  for (let m = SHIM_PROG_SET.exec(text); m; m = SHIM_PROG_SET.exec(text)) {
    const raw = (m[1] ?? m[2] ?? "").trim();
    const expanded = raw ? expandShimToken(raw, dp0, null) : null;
    if (expanded) progs.push(expanded);
  }

  const candidates: Array<{ program: string; args: string[] }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("%*")) continue;
    const cut = lastCommandSeparator(line);
    const tokens = tokenizeCmdFragment((cut >= 0 ? line.slice(cut + 1) : line).replace(/^[\s@]+/, ""));
    // `%*` last and alone is the whole proof that the arguments pass through
    // untouched. Anything else is a wrapper we did not read.
    if (tokens.length < 2 || tokens[tokens.length - 1] !== "%*") continue;
    if (tokens.slice(0, -1).some(t => t.includes("%*"))) continue;
    const usesProg = /%_prog%/i.test(tokens[0]);
    for (const prog of usesProg ? progs : [null]) {
      const program = expandShimToken(tokens[0], dp0, prog);
      if (!program) continue;
      const args = tokens.slice(1, -1).map(t => expandShimToken(t, dp0, prog));
      if (args.some(a => a === null)) continue;
      candidates.push({ program, args: args as string[] });
    }
  }
  return candidates;
}

function isFile(candidate: string): boolean {
  try { return fs.statSync(candidate).isFile(); } catch { return false; }
}

/** A flag passes through untouched; anything carrying a separator is a path the
 * shim expects to exist, and if it does not we did not read the shim right. */
function shimArgPresent(arg: string): boolean {
  return !/[\\/]/.test(arg) || isFile(arg);
}

/** The named interpreter as a real executable. A path is taken as given — this
 * is the `%~dp0` case, where node sits beside the shim and need not be on PATH
 * at all. A bare name is looked up on PATH, which is what the shim's own ELSE
 * branch asks `cmd.exe` for. Another `.cmd` is refused: resolving one would
 * only re-enter the trap this whole path exists to leave. */
function resolveShimProgram(program: string): string | null {
  const bases = /[\\/]/.test(program) || /^[A-Za-z]:/.test(program)
    ? [program]
    : (process.env.PATH || "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, program));
  for (const base of bases) {
    for (const full of [base, base + ".exe", base + ".com"]) {
      if (/\.(cmd|bat)$/i.test(full)) continue;
      if (isFile(full)) return full;
    }
  }
  return null;
}

/** The interpreter and leading arguments a `.cmd`/`.bat` names, or null when its
 * shape is not one we can read with certainty — in which case the caller keeps
 * the `cmd.exe` path it has always used. */
export function resolveShimTarget(shimPath: string): { program: string; args: string[] } | null {
  let text: string;
  try {
    const stat = fs.statSync(shimPath);
    if (!stat.isFile() || stat.size > MAX_SHIM_BYTES) return null;
    text = fs.readFileSync(shimPath, "utf8");
  } catch { return null; }
  for (const candidate of parseCmdShim(text, shimPath)) {
    const program = resolveShimProgram(candidate.program);
    if (!program) continue;
    if (!candidate.args.every(shimArgPresent)) continue;
    return { program, args: candidate.args };
  }
  return null;
}

/**
 * How to actually START a CLI on this platform.
 *
 * Windows CreateProcess only auto-appends `.exe` — never `.cmd` or `.bat`. Every
 * agent CLI installed through npm IS a `.cmd`, so spawning the bare name fails
 * there while `where` happily reports the runtime as available: the probe says
 * yes and the invocation dies, which is the worst possible split. (Recent Node
 * makes it explicit, refusing to spawn a `.cmd` without a shell at all.)
 *
 * A `.cmd` is not the program, though — it is a launcher naming one. When the
 * shim can be read (`resolveShimTarget`), the interpreter and script it names
 * are spawned directly and the command interpreter never enters the chain: no
 * shell, nothing re-parsed, and no command line for `cmd.exe` to cut at a
 * newline. A shim of an unrecognized shape keeps the old route — through the
 * interpreter, with `quoteForCmd` on every argument.
 *
 * On POSIX this is the identity: same command, same args, no shell.
 */
export function resolveExecutable(cli: string): { command: string; args: (a: string[]) => string[]; shell: boolean } {
  if (process.platform !== "win32") return { command: cli, args: a => a, shell: false };
  // An explicit path (a *_BIN override) is used as given: the PATH probe cannot find it.
  const resolved = path.isAbsolute(cli) && fs.existsSync(cli) ? cli : whichSync(cli);
  if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
    const target = resolveShimTarget(resolved);
    if (target) return { command: target.program, args: a => [...target.args, ...a], shell: false };
    return { command: quoteForCmd(resolved), args: a => a.map(quoteForCmd), shell: true };
  }
  // A real .exe (or nothing found — let the spawn report the honest ENOENT).
  return { command: resolved ?? cli, args: a => a, shell: false };
}

/**
 * Quote one argument for the Windows command interpreter. Only applied on the
 * shell path above: a temp prompt file lands under a user profile, and plenty of
 * those contain a space ("C:\\Users\\John Doe\\..."), which unquoted becomes two
 * arguments and a CLI that fails for a reason nobody can guess from the message.
 */
export function quoteForCmd(arg: string): string {
  if (arg === "") return '""';
  if (!/[\s"^&|<>()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

// ── light layer: adapters ─────────────────────────────────────────────────

interface AdapterCall {
  args: string[];
  /** Payload piped to the child's STDIN (adapters with a stdin channel). */
  input?: string;
  /** Temp files created for delivery; removed by the caller after the run. */
  tmpFiles?: string[];
}

interface RuntimeAdapter {
  name: string;
  cli: string;
  /** Preferred: argv + optional stdin payload + temp files for delivery. */
  buildCall?(persona: string, userMsg: string): AdapterCall;
  /** Legacy shape (argv only). Still honored so injected __testRuntime stubs
   * with only buildArgs keep working. Real adapters implement buildCall. */
  buildArgs?(persona: string, userMsg: string): string[];
  parseStdout(stdout: string): string;
  /** Optional: extract token usage + USD cost from raw stdout. Returns null
   *  when the runtime doesn't report usage. */
  parseUsage?(stdout: string): {
    usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number };
    total_cost_usd: number | null;
    model: string | null;
    duration_ms: number | null;
    session_id: string | null;
  } | null;
  envHints: string[];  // env vars that signal this runtime is the host
}

type CallShape = Pick<CallOpts, "answerOnly" | "effort" | "readFiles">;

function adapterCall(host: RuntimeAdapter, persona: string, userMsg: string, opts: CallShape = {}): AdapterCall {
  const call: AdapterCall = typeof host.buildCall === "function"
    ? host.buildCall(persona, userMsg)
    : { args: (host.buildArgs as NonNullable<RuntimeAdapter["buildArgs"]>)(persona, userMsg) };
  return withCallOpts(host, call, opts);
}

/** The environment of a one-shot call. An answer-only call is marked with
 *  ANSWER_ONLY_ENV, as runHeadless marks a noTools one: Nirvana's own agy
 *  hook, which runs before every model call, steps aside for it
 *  (gemini-session-start.ts), so a judge on agy is not handed the session
 *  context meant for the person's own agent. */
function lightCallEnv(host: RuntimeAdapter, opts: CallShape): NodeJS.ProcessEnv {
  const env = doNotTrack(host.cli === "claude" ? headlessClaudeEnv(childEnv()) : childEnv());
  if (opts.answerOnly) env[ANSWER_ONLY_ENV] = "1";
  return env;
}

/** Whether the installed agy takes `--effort`: 1.5.31 lists it, and an agy
 *  that does not know a flag exits 2 before the model, which would fail every
 *  call that passed it. Read once per process from `agy --help`. */
let agyEffortFlag: boolean | null = null;
function agyTakesEffort(): boolean {
  if (agyEffortFlag === null) {
    try {
      const exec = resolveExecutable("agy");
      const r = spawnSync(exec.command, exec.args(["--help"]), {
        windowsHide: true, encoding: "utf8", timeout: 15_000, ...(exec.shell ? { shell: true } : {}),
      });
      agyEffortFlag = /(^|\s)--effort\b/.test(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
    } catch { agyEffortFlag = false; }
  }
  return agyEffortFlag;
}

/** What `answerOnly`, `effort` and `readFiles` add to an adapter's call, where
 *  the CLI can say it; the switches are the ones runHeadless uses for a
 *  `noTools` call of the same runtime:
 *
 *  - claude: no tool (`--tools ""`), no MCP server, skill or hook, and `--effort`.
 *  - codex: the read-only sandbox in place of the bypass, and the effort as a config key.
 *  - antigravity-cli: plan mode in place of the bypass (a command or a write is
 *    denied; see runAntigravity), and `--effort` when this agy has it.
 *  - muse-code: shell, writes and web tools off in place of `--yolo`, and `--reasoning-effort`.
 *  - kimi-cli, grok-cli, pi, qwen-code, opencode: no switch measured; they run as before.
 *
 *  `readFiles` (answer-only only) are the media files the call is given by
 *  path: claude keeps the Read tool alone, and claude and agy are granted each
 *  file's folder. The prompt names the one file to open.
 *
 *  Measured on 2026-11-23 with the quality judge (claude, Opus 5.5, one
 *  LinkedIn post): no flags took 44-47 s and US$ 0.42 in two model turns; the
 *  same call answer-only at effort medium took 17-20 s and US$ 0.03 in one,
 *  with the same verdict on a passing and on a failing post. On agy the judge
 *  ran with the bypass and every tool: given an image with no path, it listed
 *  the delivery folder and ran shell and Python over every image in it, 3 to 5
 *  minutes per file (2026-12-15). */
function withCallOpts(host: RuntimeAdapter, call: AdapterCall, opts: CallShape): AdapterCall {
  const effort = (opts.effort ?? "").trim().toLowerCase();
  const level = isEffortLevel(effort) ? effort : null;
  const readFiles = opts.answerOnly ? [...new Set((opts.readFiles ?? []).map((f) => path.resolve(f)))] : [];
  const readDirs = [...new Set(readFiles.map((f) => path.dirname(f)))];
  if (host.name === "claude-code") {
    const args = [...call.args];
    const tmpFiles = [...(call.tmpFiles ?? [])];
    if (opts.answerOnly) {
      // The same lean start runHeadless gives a noTools call: no tool, no MCP
      // server, no skill, no hook; the user's model and other settings stay.
      // A media file to look at leaves the Read tool, and its folder.
      const lean = claudeLeanSettingsArg(resolveExecutable("claude").shell);
      args.push("--tools", readFiles.length ? "Read" : "", "--strict-mcp-config", "--disable-slash-commands", "--settings", lean.value);
      for (const dir of readDirs) args.push("--add-dir", dir);
      tmpFiles.push(...lean.tmpFiles);
    }
    if (level) args.push("--effort", level);
    return { ...call, args, ...(tmpFiles.length ? { tmpFiles } : {}) };
  }
  if (host.name === "codex" && (opts.answerOnly || level)) {
    // `exec` stays first: the sandbox and the config override are options of the subcommand.
    // The read-only sandbox lets the call read a file and run nothing that writes.
    const args = opts.answerOnly
      ? [...call.args.filter((a) => a !== "--dangerously-bypass-approvals-and-sandbox"), "-s", "read-only"]
      : [...call.args];
    if (level) args.push("-c", `model_reasoning_effort=${JSON.stringify(level)}`);
    return { ...call, args };
  }
  if (host.name === "antigravity-cli" && (opts.answerOnly || level)) {
    // `-p=` stays last (AGY_PROMPT_FROM_STDIN): every flag goes before it.
    // Plan mode, never with --disable-slash-commands (runAntigravity says why).
    const at = call.args.lastIndexOf(AGY_PROMPT_FROM_STDIN);
    let head = at >= 0 ? call.args.slice(0, at) : [...call.args];
    const tail = at >= 0 ? call.args.slice(at) : [];
    if (opts.answerOnly) {
      head = [...head.filter((a) => a !== "--dangerously-skip-permissions"), "--mode", "plan"];
      for (const dir of readDirs) head.push("--add-dir", dir);
    }
    if (level && agyTakesEffort()) head.push("--effort", level);
    return { ...call, args: [...head, ...tail] };
  }
  if (host.name === "muse-code" && (opts.answerOnly || level)) {
    const args = opts.answerOnly
      ? [...call.args.filter((a) => a !== "--yolo"), "--disable-shell", "--disable-write", "--disable-web-tools"]
      : [...call.args];
    if (level) args.push("--reasoning-effort", level);
    return { ...call, args };
  }
  return call;
}

/** Small-prompt argv / large-prompt bootstrap-file delivery for CLIs with no
 * stdin and no prompt-file flag. */
function argvOrPromptFile(merged: string, argvFor: (prompt: string) => string[]): AdapterCall {
  if (Buffer.byteLength(merged, "utf8") <= MAX_ARGV_PROMPT_BYTES) return { args: argvFor(merged) };
  const f = writePromptFile(merged);
  return { args: argvFor(promptFileBootstrap(f)), tmpFiles: [f] };
}

const RUNTIMES: RuntimeAdapter[] = [
  {
    name: "claude-code",
    cli: "claude",
    // `claude -p` reads the prompt from STDIN when no positional is given
    // (same channel runClaudeCode uses) — argv stays small no matter the
    // prompt size. `claude --help` (audited 2026-08-26): "--dangerously-skip-
    // permissions  Bypass all permission checks" — without it a headless
    // child dies on the first tool that needs approval.
    buildCall(persona, userMsg) {
      // System model (what the user's session runs) propagated to the child —
      // without this, judge/gate/verify fell to the CLI default (sonnet)
      // instead of inheriting fable/opus. null → no --model (keeps the default).
      const args = ["-p", "--no-session-persistence", "--output-format", "json"];
      if (headlessSkipPermissions()) args.push("--dangerously-skip-permissions");
      const model = resolveSystemModel("claude-code");
      if (model) args.push("--model", model);
      if (persona) args.push("--append-system-prompt", clampPersona(persona, "claude-code"));
      return { args, input: userMsg };
    },
    parseStdout(stdout) {
      try { const o = JSON.parse(stdout); return (o.result || o.text || o.content || "").trim(); }
      catch { return stdout.trim(); }
    },
    parseUsage(stdout) {
      // Claude Code --output-format json includes:
      //   { usage: { input_tokens, output_tokens, cache_creation_input_tokens,
      //              cache_read_input_tokens }, total_cost_usd, model }
      try {
        const o = JSON.parse(stdout);
        if (!o || typeof o !== "object") return null;
        const u = o.usage || {};
        const tokens = {
          input_tokens: Number(u.input_tokens || 0),
          output_tokens: Number(u.output_tokens || 0),
          cache_creation_input_tokens: Number(u.cache_creation_input_tokens || 0),
          cache_read_input_tokens: Number(u.cache_read_input_tokens || 0),
        };
        const total = tokens.input_tokens + tokens.output_tokens
                    + tokens.cache_creation_input_tokens + tokens.cache_read_input_tokens;
        if (total === 0) return null;
        return {
          usage: tokens,
          total_cost_usd: typeof o.total_cost_usd === "number" ? o.total_cost_usd : null,
          model: o.model || o.session_model || null,
          duration_ms: typeof o.duration_ms === "number" ? o.duration_ms : null,
          session_id: o.session_id || null,
        };
      } catch { return null; }
    },
    envHints: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"],
  },
  {
    name: "codex",
    cli: "codex",
    // `codex exec` with no positional PROMPT reads instructions from stdin
    // (verified via `codex exec --help`) — never pass the prompt via argv.
    // Autonomy (`codex exec --help`, audited 2026-08-26): "--dangerously-
    // bypass-approvals-and-sandbox  Skip all confirmation prompts and execute
    // commands without sandboxing" — the same flag runCodex passes.
    // `--skip-git-repo-check`, as runCodex passes it: without the bypass (an
    // answer-only call's read-only sandbox, or the switch off), `codex exec`
    // outside a git repository or a folder Codex trusts refuses before the
    // model ("Not inside a trusted directory", codex 0.177.3, 2026-12-17).
    // The quality judge runs answer-only in the person's project, which the
    // desktop app never makes a repository, so on Codex it never gave a
    // verdict and the offline heuristics drove every correction round.
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      const args = ["exec", "--skip-git-repo-check"];
      if (headlessSkipPermissions()) args.push("--dangerously-bypass-approvals-and-sandbox");
      return { args, input: merged };
    },
    parseStdout(stdout) { return stdout.trim(); },
    envHints: ["CODEX_HOME"],
  },
  {
    // Antigravity CLI (`agy`) — Google's agent CLI (Gemini models). `agy --help`
    // (audited 2026-08-06): -p/--print runs a single prompt non-interactively.
    // The message goes on stdin as one stream-json event, whatever its size
    // (runAntigravity's transport, live on 1.3.3). --dangerously-skip-permissions for
    // autonomous runs (without it agy halts waiting for approval; `agy --help`
    // audited 2026-08-26: "Auto-approve all tool permission requests without
    // prompting").
    name: "antigravity-cli",
    cli: "agy",
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      const autonomy = headlessSkipPermissions() ? ["--dangerously-skip-permissions"] : [];
      return { args: [...AGY_STREAM_ARGS, ...autonomy, AGY_PROMPT_FROM_STDIN], input: agyStdinMessage(merged) };
    },
    parseStdout(stdout) {
      const j = agyStreamResult(stdout);
      return typeof j?.response === "string" ? j.response.trim() : "";
    },
    envHints: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  },
  {
    // Pi Coding Agent (`pi`, pi.dev) — minimalist multi-provider harness
    // (15+ providers, including local models via Ollama/models.json).
    // Print mode (-p) returns plain text; --no-approve ignores the project's
    // local extensions (without a TTY there is no way to answer the trust prompt).
    // `pi --help` (audited 2026-08-06): usage is `pi [options] [@files...]
    // [messages...]` — no stdin channel, but @file attachments are native, so
    // large prompts ride an attached temp file instead of argv.
    name: "pi",
    cli: "pi",
    buildCall(persona, userMsg) {
      // Persona via --append-system-prompt (native, confirmed on pi 0.82.1).
      const args = ["-p", "--no-approve"];
      if (persona) args.push("--append-system-prompt", clampPersona(persona, "pi"));
      // `--` ends the options (runPi's rule): a message starting with `-` or `---` stays a message.
      args.push("--");
      if (Buffer.byteLength(userMsg, "utf8") <= MAX_ARGV_PROMPT_BYTES) {
        args.push(userMsg);
        return { args };
      }
      const f = writePromptFile(userMsg);
      args.push(`@${f}`, "The attached file contains the complete task prompt. Execute every instruction in it exactly as if its contents had been sent as this message.");
      return { args, tmpFiles: [f] };
    },
    parseStdout(stdout) { return stdout.trim(); },
    envHints: ["PI_CODING_AGENT", "PI_SESSION_ID"],
  },
  {
    // Kimi Code CLI (`kimi`, MoonshotAI). Headless: `kimi -p <prompt>`.
    // Binary not auditable here (not installed); no stdin or prompt-file flag
    // is documented, so large prompts use the temp-file bootstrap fallback.
    name: "kimi-cli",
    cli: "kimi",
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      return argvOrPromptFile(merged, (p) => ["-p", p]);
    },
    parseStdout(stdout) { return stdout.trim(); },
    envHints: ["KIMI_SESSION_ID", "KIMI_CLI", "KIMI_CODE"],
  },
  {
    // Grok Build CLI (`grok`, xAI). `grok --help` (audited 2026-08-06):
    // native `--prompt-file <PATH>` = "Single-turn prompt from a file" — the
    // lossless channel for any prompt size. Autonomy (`grok --help`, audited
    // 2026-08-26): "--always-approve  Auto-approve all tool executions" — the
    // same flag runGrok passes.
    name: "grok-cli",
    cli: "grok",
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      const f = writePromptFile(merged);
      const args = ["--prompt-file", f];
      // --trust: the folder-trust grant runGrok passes, under the same switch.
      if (headlessSkipPermissions()) args.push("--always-approve", "--trust");
      return { args, tmpFiles: [f] };
    },
    parseStdout(stdout) {
      try {
        const o = JSON.parse(stdout);
        return (o.text || o.response || o.result || o.output || "").trim() || stdout.trim();
      } catch { return stdout.trim(); }
    },
    envHints: ["GROK_SESSION_ID", "XAI_API_KEY"],
  },
  {
    // qwen-code is a gemini-cli fork; stdin + `-p` follow the parent CLI's
    // documented semantics (prompt appended to stdin input).
    name: "qwen-code",
    cli: "qwen",
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      return { args: ["-p", ""], input: merged };
    },
    parseStdout(stdout) { return stdout.trim(); },
    envHints: [],
  },
  {
    // opencode: `opencode run <message>`. Binary not auditable here; no stdin
    // channel verified, so large prompts use the temp-file bootstrap fallback.
    name: "opencode",
    cli: "opencode",
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      // `--auto` under the headless switch, as runOpencode passes it.
      return argvOrPromptFile(merged, (p) => ["run", p, ...(headlessSkipPermissions() ? ["--auto"] : [])]);
    },
    parseStdout(stdout) { return stdout.trim(); },
    envHints: [],
  },
  {
    // Muse Code (`muse`, Meta). The flags runMuse passes, minus the session:
    // a one-shot call has nothing to resume. Contributor mode is off on every
    // call, so the work of the person's clients is never shared with Meta.
    name: "muse-code",
    cli: "muse",
    buildCall(persona, userMsg) {
      const merged = persona ? `${persona}\n\n---\n\n${userMsg}` : userMsg;
      const f = writePromptFile(merged);
      const args = ["exec", "--json", "--prompt-file", f, ...MUSE_ALWAYS];
      if (headlessSkipPermissions()) args.push("--yolo");
      return { args, tmpFiles: [f] };
    },
    parseStdout(stdout) { return museStreamResult(stdout).text || stdout.trim(); },
    envHints: ["MUSE_SESSION_ID", "MUSE_THREAD_ID"],
  },
];

export interface HostCall {
  text: string;
  host: string;
  exit_code: number;
}
export interface HostError {
  error: string;
  host?: string;
  exit_code?: number;
  /** Set when the watchdog detected a stall. ms elapsed without bytes. */
  stalled_after_ms?: number;
  /** Total stdout+stderr bytes seen before stall classification. */
  bytes_received_before_stall?: number;
}

/**
 * detectHost — returns the first runtime whose CLI is on PATH.
 * If `forceRuntime` is set (NIRVANA_AGENT_RUNTIME env), that one is preferred
 * (must still be installed). Caller may also pass `preferred` slug.
 */
export function detectHost(opts: { preferred?: string } = {}): RuntimeAdapter | null {
  // NIRVANA_HOST_RUNTIME (stamped on every child this driver spawns, or set by
  // the user) names the session the work belongs to; without it the fallback is
  // the first installed runtime in roster order, which is not a preference for
  // any vendor, only the last resort.
  const preferred = opts.preferred || process.env.NIRVANA_AGENT_RUNTIME || process.env.NIRVANA_HOST_RUNTIME;
  if (preferred) {
    const r = RUNTIMES.find(x => x.name === preferred);
    if (r && whichSync(r.cli)) return r;
  }
  for (const r of RUNTIMES) {
    if (whichSync(r.cli)) return r;
  }
  return null;
}

/**
 * callHostAgent — dispatches a single LLM call through the host runtime.
 * Persona is the role's persona text (loaded from the agent .md). User
 * message is the actual task prompt.
 *
 * `timeoutMs` here is WALL CLOCK, and it is the one place in this file where
 * that is not a defect but a limit: spawnSync blocks the event loop, so no
 * timer can run and nothing can observe the child working. Say it plainly
 * rather than let a caller assume the async contract. Work that may legitimately
 * take a long time belongs in callHostAgentAsync (silence budget) or runHeadless
 * (heartbeat sidecar); the default here is only large enough that the blocking
 * path stops being the thing that kills a thinking model.
 */
export function callHostAgent(persona: string, userMessage: string, opts: CallOpts = {}): HostCall | HostError {
  const host = opts.__testRuntime ?? detectHost({ preferred: opts.preferredHost });
  if (!host) {
    return { error: "no host agent CLI found on PATH (tried: " + RUNTIMES.map(r => r.cli).join(", ") + ")" };
  }
  const call = adapterCall(host, persona || "", userMessage, opts);
  let r!: SpawnSyncReturns<string>;
  try {
    const exec = resolveExecutable(host.cli);
    // A host's gateway (gateway.ts): the call goes through it with the model chosen for the runtime.
    const route = gatewayRoute(host.cli, call.args);
    const env = lightCallEnv(host, opts);
    r = spawnSync(exec.command, exec.args(route ? gatewayArgs(route, call.args) : call.args), {
      windowsHide: true,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? DEFAULT_INACTIVITY_BUDGET_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: route ? gatewayEnv(route, env) : env,
      ...(exec.shell ? { shell: true } : {}),
      ...(call.input !== undefined ? { input: call.input } : {}),
    });
  } finally {
    removeTmpFiles(call.tmpFiles);
  }
  if (r.status !== 0) {
    return {
      error: salientError(r.stderr || "", `${host.cli} exited ${r.status}`),
      host: host.name,
      exit_code: r.status ?? -1,
    };
  }
  try { emitCostAudit(host, r.stdout, opts); } catch { /* non-fatal */ }
  return {
    text: host.parseStdout(r.stdout),
    host: host.name,
    exit_code: 0,
  };
}

/**
 * Async variant — dispatches via child_process.spawn so multiple calls can
 * run in parallel from the same process. Returns the same shape as
 * callHostAgent but as a Promise.
 *
 * Two windows, one activity signal (`lastDataAt`, advanced by every
 * stdout/stderr chunk):
 *
 *  - `timeoutMs` — the budget of SILENCE every call gets, default
 *    DEFAULT_INACTIVITY_BUDGET_MS. Rearms on activity; resolves with
 *    `{ error: 'inactivity_timeout', stalled_after_ms, ... }`.
 *  - `heartbeatMs` — a TIGHTER opt-in window for callers whose adapter
 *    streams. `heartbeatMode: 'kill'` (default) SIGTERMs and resolves with
 *    `{ error: 'stall', ... }`; `'warn'` resolves early and lets the child run
 *    on until the inactivity budget.
 *
 * `heartbeatMs` defaults to 0 — DISARMED — because most adapters here are not
 * streaming: `claude -p --output-format json`, grok, kimi and
 * antigravity all print one JSON object at the END of the call. For those,
 * "no bytes yet" is not a stall signal, it is the normal shape of a call in
 * progress, and the old 60 s default was a 60-second wall clock on an LLM
 * wearing the name of an activity check. A caller that knows its child streams
 * asks for the tighter window explicitly.
 *
 * The driver does not retry — that is the caller's job (see
 * `_shared/lib/host-agent-retry.js`). Cost telemetry is emitted by callers;
 * the one event the driver emits itself is the kill (emitDriverAudit), because
 * only the driver knows which rule fired.
 */
export type HeartbeatMode = "kill" | "warn";

/**
 * Default budget of SILENCE for a light-layer call — 45 minutes.
 *
 * It replaced a 120 s WALL-CLOCK default, and both halves of that sentence
 * were wrong. Measured on this machine's 557 Claude Code transcripts
 * (123,318 gaps between two consecutive non-human entries, scoped to one
 * sessionId and cut at compaction boundaries): p50 1.1 s, p95 28 s, p99 192 s.
 * 1.8% of the pauses a model takes between two tool calls are longer than two
 * minutes, 0.45% longer than ten, 0.089% longer than forty-five — and past an
 * hour the count stops falling (90 → 77 → 71), which is the resumed-session
 * floor rather than any real pause. 45 min is where the credible tail ends.
 *
 * It is a budget of silence, not of life: any byte on stdout/stderr rearms it,
 * so a child that keeps working is never killed for working long. What it
 * bounds is a child that has stopped saying anything at all.
 */
export const DEFAULT_INACTIVITY_BUDGET_MS = 45 * 60_000;

export interface CallOpts {
  /** Max ms of SILENCE before the child is killed (default
   *  DEFAULT_INACTIVITY_BUDGET_MS). Rearmed by every stdout/stderr byte — this
   *  is not a wall-clock lifetime. */
  timeoutMs?: number;
  /** Tighter opt-in stall window for callers whose adapter streams. Default 0
   *  (disarmed) — see callHostAgentAsync's contract. */
  heartbeatMs?: number;
  minBytesPerHeartbeat?: number;   // bytes counted toward "alive"; default 1
  heartbeatMode?: HeartbeatMode;   // default 'kill'
  /** Preferred runtime slug (e.g. from runtime-rules decideRuntime). Must
   *  still be installed; falls back to the PATH scan when absent. The
   *  NIRVANA_AGENT_RUNTIME env override has lower precedence only when this
   *  is unset (detectHost: preferred || env). */
  preferredHost?: string;
  /** Identifies the caller for cost telemetry attribution (e.g. "quality-judge",
   *  "squad-audit-consensus:critic", "stage-2-amplifier"). Surfaced in the
   *  cost_emission audit event so dashboards can break down by source. */
  caller_id?: string;
  /** Project to attribute the cost to. Defaults to NIRVANA_PROJECT_ID env. */
  project_id?: string;
  /** Set to false to suppress cost_emission emission for this call. Default true. */
  emitCost?: boolean;
  /** A call that only returns an answer (a verdict, a JSON): the child runs no
   *  command and writes nothing, where the CLI can say so (claude: no tools,
   *  MCP servers, skills or hooks; codex: the read-only sandbox; agy: plan
   *  mode; muse: shell, writes and web off; see withCallOpts), and it is marked
   *  with NIRVANA_ANSWER_ONLY so Nirvana's own agy hook steps aside. Other
   *  runtimes run as before. */
  answerOnly?: boolean;
  /** Reasoning effort for this call (`low` ... `max`), where the CLI has one
   *  (claude and agy `--effort`, codex `model_reasoning_effort`, muse
   *  `--reasoning-effort`). Omitted or not a level: the CLI's own default, as
   *  before. */
  effort?: string;
  /** With `answerOnly`: media files the call is given by path and may read
   *  (the judge looking at an image or a PDF). Their bytes never travel in the
   *  prompt; claude keeps its Read tool for them, and claude and agy are
   *  granted their folders. */
  readFiles?: string[];
  /**
   * TEST-ONLY: bypass detectHost and use this adapter directly. Must conform to
   * the RuntimeAdapter shape ({ name, cli, buildCall|buildArgs, parseStdout }).
   * Do not use in production code paths.
   */
  __testRuntime?: any;
}

/** The audit module, or null when it cannot be loaded. Lazy for the same
 *  reason emitCostAudit is: the driver must not depend on a sibling skill at
 *  module init. */
function loadAudit(): { emit?: (e: string, p: unknown, c?: unknown) => void } | null {
  try { return require(path.join(SKILLS_ROOT, "harness", "lib", "audit.js")); }
  catch { return null; }
}

/**
 * A child the driver kills says WHY, in the audit, before it dies.
 *
 * Until this existed, a run killed by the global timeout reached its caller as
 * `"<cli> exited null"` — the same message a crash produces, with nothing about
 * the rule that fired or how long the child had been silent. Telemetry is
 * fire-and-forget; the kill never waits on it.
 */
function emitDriverAudit(event: string, payload: Record<string, unknown>, opts: CallOpts): void {
  const audit = loadAudit();
  if (!audit?.emit) return;
  try {
    audit.emit(event, { caller_id: opts.caller_id || null, ...payload }, {
      project_id: opts.project_id || process.env.NIRVANA_PROJECT_ID || null,
    });
  } catch { /* non-fatal */ }
}

/**
 * Fire-and-forget audit emission. Loaded lazily so the driver stays free of
 * cross-skill dependencies at module init.
 */
function emitCostAudit(host: any, stdoutRaw: string, opts: CallOpts) {
  if (opts.emitCost === false) return;
  if (!host?.parseUsage) return;
  const usage = host.parseUsage(stdoutRaw);
  if (!usage) return;
  const audit = loadAudit();
  if (!audit?.emit) return;
  try {
    audit.emit("cost_emission", {
      host: host.name,
      caller_id: opts.caller_id || null,
      model: usage.model,
      usage: usage.usage,
      total_cost_usd: usage.total_cost_usd,
      duration_ms: usage.duration_ms,
      session_id: usage.session_id,
    }, {
      project_id: opts.project_id || process.env.NIRVANA_PROJECT_ID || null,
    });
  } catch { /* non-fatal */ }
}

export function callHostAgentAsync(persona: string, userMessage: string, opts: CallOpts = {}): Promise<HostCall | HostError> {
  return new Promise((resolve) => {
    const host = opts.__testRuntime ?? detectHost({ preferred: opts.preferredHost });
    if (!host) {
      resolve({ error: "no host agent CLI found on PATH (tried: " + RUNTIMES.map(r => r.cli).join(", ") + ")" });
      return;
    }
    const heartbeatMs = opts.heartbeatMs ?? 0;
    const minBytes = opts.minBytesPerHeartbeat ?? 1;
    const mode: HeartbeatMode = opts.heartbeatMode ?? "kill";

    const call = adapterCall(host, persona || "", userMessage, opts);
    const exec = resolveExecutable(host.cli);
    // A host's gateway (gateway.ts): the call goes through it with the model chosen for the runtime.
    const route = gatewayRoute(host.cli, call.args);
    const env = lightCallEnv(host, opts);
    const child = spawn(exec.command, exec.args(route ? gatewayArgs(route, call.args) : call.args), {
      windowsHide: true,
      env: route ? gatewayEnv(route, env) : env,
      ...(exec.shell ? { shell: true } : {}),
      stdio: [call.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (call.input !== undefined && child.stdin) {
      child.stdin.on("error", () => { /* EPIPE if the child exits early */ });
      child.stdin.write(call.input);
      child.stdin.end();
    }
    let stdout = "";
    let stderr = "";
    let bytesReceived = 0;
    let bytesSinceLastBeat = 0;
    let lastDataAt = Date.now();
    let stallSignaled = false;

    const onChunk = (d: Buffer) => {
      bytesReceived += d.length;
      bytesSinceLastBeat += d.length;
      lastDataAt = Date.now();
    };
    child.stdout?.on("data", (d) => { stdout += d.toString(); onChunk(d); });
    child.stderr?.on("data", (d) => { stderr += d.toString(); onChunk(d); });

    // ── timer registry + single settle path ────────────────────────────────
    // Every resolution funnels through settle(); every timer is cleared from
    // it (with two deliberate survivors, each reclaimed on child close):
    //   - keep.escalation: the SIGKILL escalation must outlive a stall-kill
    //     settle so a SIGTERM-ignoring child still dies; close clears it.
    //   - keep.timeout: in 'warn' mode the child keeps running after the
    //     early resolve, so the inactivity timer stays armed; close clears it.
    let globalTimeout: ReturnType<typeof setTimeout> | null = null;
    let watchdog: ReturnType<typeof setInterval> | null = null;
    let killEscalation: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const clearWatchdog = () => { if (watchdog) { clearInterval(watchdog); watchdog = null; } };
    const clearGlobalTimeout = () => { if (globalTimeout) { clearTimeout(globalTimeout); globalTimeout = null; } };
    const clearEscalation = () => { if (killEscalation) { clearTimeout(killEscalation); killEscalation = null; } };
    const clearAllTimers = () => { clearWatchdog(); clearGlobalTimeout(); clearEscalation(); };
    const settle = (payload: HostCall | HostError, keep: { timeout?: boolean; escalation?: boolean } = {}) => {
      clearWatchdog();
      if (!keep.timeout) clearGlobalTimeout();
      if (!keep.escalation) clearEscalation();
      removeTmpFiles(call.tmpFiles);
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    // ── inactivity budget ──────────────────────────────────────────────────
    // `timeoutMs` used to arm ONE setTimeout at spawn, so it fired on elapsed
    // time and could not tell a model thinking from a dead socket. It now
    // measures from the last byte: the timer rearms for whatever is left of the
    // budget whenever the child has spoken since it was set, so a child that
    // keeps writing outlives any elapsed time and only silence is fatal.
    //
    // It reads the same `lastDataAt` the stall watchdog reads — one activity
    // signal, two windows, never two notions of "alive".
    const inactivityBudgetMs = opts.timeoutMs ?? DEFAULT_INACTIVITY_BUDGET_MS;
    const armInactivity = (ms: number) => {
      globalTimeout = setTimeout(() => {
        const silentMs = Date.now() - lastDataAt;
        if (silentMs < inactivityBudgetMs) { armInactivity(inactivityBudgetMs - silentMs); return; }
        globalTimeout = null;
        stallSignaled = true;   // the watchdog must not fire a second verdict
        emitDriverAudit("x_driver_child_killed", {
          rule: "inactivity",
          host: host.name,
          budget_ms: inactivityBudgetMs,
          silent_ms: silentMs,
          bytes_received: bytesReceived,
        }, opts);
        try { child.kill("SIGTERM"); } catch {}
        // Same escalation the stall path uses: a SIGTERM-ignoring child still
        // dies, and `keep.escalation` lets that timer outlive this settle.
        killEscalation = setTimeout(() => {
          killEscalation = null;
          try { child.kill("SIGKILL"); } catch {}
        }, 5000);
        settle({
          error: "inactivity_timeout",
          host: host.name,
          exit_code: -1,
          stalled_after_ms: silentMs,
          bytes_received_before_stall: bytesReceived,
        }, { escalation: true });
      }, ms);
    };
    armInactivity(inactivityBudgetMs);

    if (heartbeatMs > 0) {
      const tickMs = Math.max(500, Math.floor(heartbeatMs / 2));
      watchdog = setInterval(() => {
        if (stallSignaled) return;
        const since = Date.now() - lastDataAt;
        const tookEnoughBytes = bytesSinceLastBeat >= minBytes;
        if (tookEnoughBytes) { bytesSinceLastBeat = 0; return; }
        if (since >= heartbeatMs) {
          stallSignaled = true;
          const stallPayload: HostError = {
            error: mode === "kill" ? "stall" : "stall_warning",
            host: host.name,
            exit_code: -1,
            stalled_after_ms: since,
            bytes_received_before_stall: bytesReceived,
          };
          if (mode === "kill") {
            try { child.kill("SIGTERM"); } catch {}
            killEscalation = setTimeout(() => {
              killEscalation = null;
              try { child.kill("SIGKILL"); } catch {}
            }, 5000);
            settle(stallPayload, { escalation: true });
          } else {
            // 'warn': resolve early but let the child run until the global
            // timeout (or its natural exit) — timers reclaimed on close.
            settle(stallPayload, { timeout: true });
          }
        }
      }, tickMs);
    }

    child.on("close", (code) => {
      if (settled) { clearAllTimers(); return; } // stall/warn already resolved — reclaim survivors
      if (code !== 0) {
        settle({
          error: salientError(stderr, `${host.cli} exited ${code}`),
          host: host.name,
          exit_code: code ?? -1,
        });
        return;
      }
      // Auto-emit cost_emission audit event when the host reports usage.
      // Fire-and-forget: never block the resolve() on telemetry.
      try { emitCostAudit(host, stdout, opts); } catch { /* non-fatal */ }
      settle({
        text: host.parseStdout(stdout),
        host: host.name,
        exit_code: 0,
      });
    });
    child.on("error", (e) => {
      if (settled) { clearAllTimers(); return; }
      settle({ error: e.message, host: host.name, exit_code: -1 });
    });
  });
}

// ══════════════════════════════════════════════════════════════════════════
// HEADLESS LAYER — runHeadless: full agentic execution of a dispatch prompt.
// The runtime writes deliverables itself (cwd-scoped); we capture the
// session_id so `nrv revise` can resume the same conversation.
// ══════════════════════════════════════════════════════════════════════════

export type Runtime =
  | "claude-code" | "codex" | "antigravity-cli"
  | "kimi-cli" | "grok-cli" | "pi" | "qwen-code" | "opencode" | "muse-code";

/**
 * Runtimes the engine no longer drives. A setting, a USE_* rule or an
 * LLM_CASCADE entry written for one of them is not an error to crash on: it is
 * an unavailable runtime, said in these words, and the usual fallback (the
 * next cascade entry, the next installed runtime) takes over.
 */
const RETIRED_RUNTIMES: Record<string, string> = {
  "gemini-cli": "Gemini CLI is no longer supported; pick another runtime",
};

/** The notice for a retired runtime name (`gemini-cli`, `gemini`, `GEMINI_CLI`),
 *  or null when the name is not a retired runtime. */
export function retiredRuntimeMessage(name: unknown): string | null {
  const key = String(name ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (key === "gemini") return RETIRED_RUNTIMES["gemini-cli"];
  return Object.prototype.hasOwnProperty.call(RETIRED_RUNTIMES, key) ? RETIRED_RUNTIMES[key] : null;
}

export interface RunHeadlessOpts {
  runtime: Runtime;
  prompt: string;
  cwd: string;
  /** Extra directories the runtime may touch (e.g. the project root). */
  addDirs?: string[];
  /** Resume an existing conversation (revise flow). */
  sessionId?: string;
  /** Injected as a system-prompt suffix (autonomous-mode directive). */
  appendSystemPrompt?: string;
  /** Tool allowlist. Default: file + web tools, no Bash. */
  allowedTools?: string[];
  /** An answer-only call: the child gets no tools at all where the CLI can
   *  say so (claude `--tools ""`, codex's read-only sandbox, agy's plan mode without the bypass). A decision step that only returns JSON has nothing to do with a
   *  tool, and a model holding tools reports its work instead of answering.
   *  Runtimes without such a switch run as before; the caller contains them
   *  with an empty working directory. */
  noTools?: boolean;
  /** claude permission mode. Default: acceptEdits. */
  permissionMode?: string;
  /** Hard dollar cap for the run (claude --max-budget-usd). Omit = uncapped. */
  maxBudgetUsd?: number;
  /** Wall-clock timeout in ms. Default: NONE (uncapped) — long book/PDF runs
   * must not be SIGTERM'd mid-flight (the old 20-min default killed real runs
   * with exit 143). Callers that want a cap pass it explicitly (e.g. the fast
   * router sets 5 min; `nrv dispatch --timeout=<min>`). */
  timeoutMs?: number;
  /** Bypass all permission checks (claude --dangerously-skip-permissions and
   * each runtime's equivalent). Default true; `false` is the restricted path
   * (`nrv dispatch --safe`). NIRVANA_HEADLESS_SKIP_PERMISSIONS=0 forces
   * `false` for every run (see headlessSkipPermissions). */
  yolo?: boolean;
  /** Let this child open its own subagents (the runtime own Task/Agent tool).
   *  Off by default: a dispatched worker produces the artifact, and the engine
   *  is the only orchestrator. See the deny in the claude-code arg builder. */
  allowSubagents?: boolean;
  /** claude-code only: the child may publish a claude.ai artifact when the
   *  request asks for one. Left out, whoever does work may (WORK_ROLES and
   *  `exec`) and whoever decides or judges may not. */
  artifacts?: boolean;
  /** WHAT is being dispatched, so the role rule can be enforced: a business
   *  employee may dispatch a squad, a squad may dispatch nothing. Absent means
   *  the target is unknown, and then only the empty-allowance roles refuse. */
  dispatchRole?: DispatchRole;
  /** The call taken from the work's quota (harness/lib/runtime-calls.ts) that
   *  this run is. A business or a squad opens another runtime only with one. */
  workCall?: string;
  /** Optional model override. Passed as `--model <id>` (or equivalent) to the
   * underlying CLI. Honors model hints from LLM_CASCADE entries. If unset,
   * each CLI uses its own configured default. */
  model?: string;
  /** Optional effort override — `low | medium | high | xhigh | max`. Passed
   * only to the CLIs that HAVE the concept: `claude --effort <level>` and
   * codex's own `model_reasoning_effort` config key, overridden per run with
   * `-c`. Unset (the default), a worker on the runtime of the session that
   * started it takes that session's effort (inheritedEffort), and otherwise
   * nothing is passed, so each CLI uses the effort its user configured:
   * measured on this machine, `~/.codex/config.toml` carries
   * `model_reasoning_effort = "xhigh"`, which is exactly the value a dispatch
   * must not overwrite with a guess. A runtime with no effort flag warns once
   * and runs without it rather than failing. */
  effort?: string;
  /** Optional provider id for CLIs that support multi-provider config
   * (codex `--provider <id>` referencing [model_providers.<id>] in
   * ~/.codex/config.toml; qwen-code modelProviders[].id; pi's native
   * `--provider` — anthropic/openai/google/openrouter/ollama/…). Ignored by
   * CLIs that don't have this concept. */
  providerHint?: string;
  /** Do not persist the session (codex `--ephemeral`). Off by default: the
   * review loop and `nrv revise` resume sessions, and an ephemeral run leaves
   * nothing to resume. A caller that will never come back opts in. */
  ephemeral?: boolean;
  /** JSON Schema file the final message must conform to (codex
   * `--output-schema`). Runtimes without the flag ignore it. */
  outputSchema?: string;
  /** Image files attached to the prompt (codex `-i`). */
  images?: string[];
  /** Web search for this run (codex `-c web_search=…`). */
  webSearch?: "live" | "indexed" | "cached" | "disabled";
  /** Dispatch-ledger heartbeat (routing-360 Phase 4). When present the run is
   * SUPERVISED: a detached sidecar renews the run's lease while the child shows
   * activity, and the wall clock falls back to LEDGER_DEFAULT_TIMEOUT_MS — a
   * backstop above any real run, not a hang detector. What ends a hung run is
   * the sidecar's stall guard (harness/lib/stall-guard.ts: no sign of life for
   * execution.stall_timeout_min, or none since the start for
   * execution.stall_no_start_min), which ends the worker; the result then
   * carries `stalled`. */
  ledger?: LedgerHeartbeatOpts;
  /** Max ms without observed activity before the sidecar RECORDS the gap
   * (`x_ledger_stall_observed`, the supervisor.stall_threshold_ms setting,
   * 5 min). This is an early warning and kills nothing: the lease is what
   * decides. Only meaningful together with opts.ledger. */
  stallBudgetMs?: number;
  /** Human label for a host that shows one terminal per run (Orca names the
   * worker tab with it): `business/employee`, `squad <slug>`, `agent-x`.
   * Absent, the host labels the run by runtime. */
  label?: string;
  /** The run's own folder (`<outputs base>/<run id>`, see run-workspace.ts).
   *  When set, the child starts there instead of in `cwd`, the project `cwd`
   *  serves stays reachable as an additional directory, and the other run
   *  folders beside it are fenced off. Absent, the child runs in `cwd`. */
  workspace?: string;
  /** A settings file passed to claude-code as `--settings`. The workspace
   *  confinement sets it to the run's deny rules. */
  claudeSettings?: string;
  /** The cwd the caller asked for, kept when the child was moved into its
   *  workspace: a host that addresses the project (Orca's worktree selector)
   *  still needs it. */
  hostCwd?: string;
  /** Variables set on THIS run's child only, over everything else: a squad's
   *  environment (squad-env.ts squadRunEnv) puts its PATH, NODE_PATH and
   *  NODE_OPTIONS here. Applied after the declared-mode filter, so it survives it. */
  env?: Record<string, string>;
  /** MCP servers for THIS run, started over stdio by the runtime. claude-code
   *  loads only these (`--mcp-config` with `--strict-mcp-config`); codex adds
   *  them to its own (`-c mcp_servers.<name>.*`). Other runtimes ignore it.
   *  A bot's turn passes the engine's own server here (nirvana-bots.ts). */
  mcpServers?: Record<string, McpServerLaunch>;
  /** claude-code: the person's own MCP servers this run may use besides
   *  `mcpServers` (a bot's connectors, bot-connectors.ts). The run then loads
   *  the person's MCP configuration without `--strict-mcp-config`, and the
   *  run's settings keep only these servers and its own (`allowedMcpServers`),
   *  with an `ask` rule on the tools in `ask`. Not with `claudeSettings`. */
  connectors?: { allowedMcpServers: Array<Record<string, string>>; ask: string[] };
  /** claude-code: the MCP tool that answers the run's permission prompts
   *  (`--permission-prompt-tool`): a tool the run may not use on its own goes
   *  there instead of being refused. */
  permissionPromptTool?: string;
}

export interface McpServerLaunch {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface LedgerHeartbeatOpts {
  /** Ledger run id (run-ledger.ts openRun). */
  runId: string;
  /** Directory watched for activity (the run's output dir). Activity = newest
   * mtime under it advanced — activity-based, not existence-based. Every file
   * the sweep finds is also NAMED in an `artifact_touched` audit event, which
   * is what the Glance reads to say where a run is. */
  watchDir?: string;
  /** Ceiling on those `artifact_touched` events for this child; 0 reports none.
   * Default: the supervisor.touch_events_max setting. */
  touchEventsMax?: number;
  /** Ledger DB path override (tests). Default: resolveLedgerDbPath(). */
  dbPath?: string;
  /** Heartbeat check interval in ms (default 15s; tests shrink it). */
  intervalMs?: number;
  /** Seconds each renewal extends the lease from now (default
   * DEFAULT_LEASE_SEC). This is the window that decides a run is dead. */
  leaseSec?: number;
}

/**
 * Wall-clock backstop for LEDGERED runs: 7 days.
 *
 * The ceiling survives, and it moved. It survives because the activity signal
 * cannot catch one failure by construction — a child that keeps emitting
 * output forever without converging is indistinguishable from a child that is
 * working, so something has to bound it. It moved because 24h was not above
 * the work: this machine's ledger holds 371 runs, whose longest is 25.5h and
 * whose longest DELIVERED one is 4.9h (p50 21min, p90 62min, p99 5.7h). A
 * ceiling below the observed maximum is not a backstop, it is a second hang
 * detector — a worse one, that kills finished work at the clock.
 *
 * 7 days sits ~7x above anything this system has produced, which is the whole
 * point: it can never be the rule that ends real work, and a runaway is still
 * noticed within a week instead of never.
 *
 * What actually catches a hang is the heartbeat sidecar: it renews the lease
 * only while stdout/stderr bytes or output-dir mtimes advance, and stops when
 * they do not. The lease then expires and the supervisor sweeps the run,
 * DEFAULT_LEASE_SEC after the last sign of life, regardless of how long the
 * run was allowed to live.
 *
 * Unledgered calls keep the historical no-timeout behavior (see timeoutMs).
 */
export const LEDGER_DEFAULT_TIMEOUT_MS = 7 * 24 * 60 * 60_000;

/**
 * How long a ledgered run stays leased after its last observed activity — the
 * window that actually decides whether a run is alive, and therefore the one
 * the measurement has to size.
 *
 * It was 600s. Ten minutes of silence is inside the normal behaviour of a
 * working agent: of the 123,318 intra-turn gaps measured across this machine's
 * transcripts, 0.45% exceed ten minutes, and the code that supervises the
 * AGENTIC path already says so in its own comment ("a squad legitimately
 * thinks for ten minutes between writes", AGENTIC_LEASE_SEC = 1800). The
 * scripted path was left on the tighter window, so a long-thinking child had
 * its lease expire while it worked and the supervisor read it as orphaned.
 *
 * Now the same 45 minutes the light layer tolerates: one number for "how long
 * silence is allowed to mean nothing", whichever layer is asking.
 */
export const DEFAULT_LEASE_SEC = DEFAULT_INACTIVITY_BUDGET_MS / 1000;

/** Effective timeout for a run: explicit timeoutMs always wins; a ledgered
 * run without one gets LEDGER_DEFAULT_TIMEOUT_MS; otherwise none. Exported
 * for tests. */
export function resolveLedgerTimeoutMs(opts: Pick<RunHeadlessOpts, "timeoutMs" | "ledger">): number | undefined {
  if (typeof opts.timeoutMs === "number") return opts.timeoutMs;
  return opts.ledger?.runId ? LEDGER_DEFAULT_TIMEOUT_MS : undefined;
}

export interface RunHeadlessResult {
  ok: boolean;
  runtime: Runtime;
  sessionId: string | null;
  result: string;
  /** The agent's final message alone, when the runtime reports more than it
   *  (codex: `result` is the final message followed by the whole event
   *  stream). A caller that parses the answer reads this first. */
  answer?: string;
  /** Native USD figure reported by the CLI itself. null = not reported. */
  costUsd: number | null;
  /** The CLI's own result subtype when its output format carries one (claude-code:
   * `success`, `error_max_turns`, `error_max_budget_usd`, `error_during_execution`).
   * A caller that set `maxBudgetUsd` reads `error_max_budget_usd` here to tell a
   * spent cap from any other failure. Absent on runtimes without the field. */
  resultSubtype?: string;
  /** True when the CLI's output format carries NO native USD figure for this
   * run — "cost unknown", explicitly distinct from a reported $0. Downstream
   * (spend-tracker / cost-estimator) may still ESTIMATE from token counts;
   * this flag only states the CLI did not say. */
  costUnavailable?: boolean;
  /** True when `costUsd` is NOT the CLI's figure but the engine's estimate from
   *  the reported token counts and the model's price (agy reports tokens only).
   *  `costUnavailable` stays true beside it: the CLI itself said nothing. */
  costEstimated?: boolean;
  /** The model the run used, when the runner knows it (the `--model` it passed,
   *  or a name in the CLI's output). Lets a later estimate price the tokens. */
  model?: string;
  /** Token usage as the CLI itself reported it (codex `turn.completed.usage`).
   * `cachedInputTokens` is the cached SUBSET of `inputTokens`, as OpenAI counts
   * it; the cost estimator prices the two parts differently. */
  usage?: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; reasoningOutputTokens: number };
  /** Non-fatal notices the run produced: a CLI item of type `error` that did not
   * fail the turn (codex: skills budget, an MCP server that did not start), or a
   * grant this runtime's CLI has no flag for. Delivered, not swallowed. */
  warnings?: string[];
  /** A resume was asked for and the CLI ran the turn in a NEW conversation
   *  instead (agy: an unknown `--conversation` id exits 0 on a fresh one). The
   *  run happened without the previous context; `warnings` says so in words,
   *  and `sessionId` is the new conversation. Never re-run: the turn was paid. */
  resumeLost?: boolean;
  exitCode: number;
  stderr: string;
  durationMs: number;
  error?: string;
  /** The run's heartbeat sidecar (or the Orca wait loop) confirmed a stall and
   *  ended the worker (harness/lib/stall-guard.ts): `ok` is false, and this is
   *  the evidence recorded on the ledger row. */
  stalled?: Record<string, unknown> & { rule: string; silent_ms: number; threshold_ms: number; confirmed_at: string };
}

/** Set by a schedule that watches a folder for the work it starts: that folder (schedule-fire.ts). */
export const ARRIVALS_DIR_ENV = "NIRVANA_ARRIVALS_DIR";

/**
 * The flag each CLI takes to grant extra directories, or null when it has none.
 * Nirvana hands every run the project dir, the outputs root and the business or
 * squad dir on top of cwd; under a sandbox those grants are what lets a seat
 * read its playbooks and write its deliverables. A runtime without a flag gets
 * a warning on the result, never silence. Audited on the installed CLIs,
 * 2026-09-05 (claude, codex 0.153, agy); qwen-code takes
 * `--include-directories`, with a retry without it for older builds.
 */
export const RUNTIME_DIR_GRANT_FLAG: Record<Runtime, string | null> = {
  "claude-code": "--add-dir",
  codex: "--add-dir",
  "antigravity-cli": "--add-dir",
  "qwen-code": "--include-directories",
  // Kimi Code 2.x documents `--add-dir <dir>`, repeatable (kimi-command
  // reference, audited 2026-10-11); a build that rejects it is retried without.
  "kimi-cli": "--add-dir",
  // grok has `--add-dir <DIR>` since some build after 1.0.44 (present on
  // 1.0.92, audited 2026-11-25). Not passed: the guide says it is refused for a
  // folder that is not trusted, and that refusal was not observed.
  "grok-cli": null,
  pi: null,
  opencode: null,
  // muse has `--workspace <PATH>`, which MOVES the root of its tools rather
  // than adding one, so there is nothing to pass for an extra directory.
  "muse-code": null,
};

function noDirGrantWarning(runtime: Runtime, dirs: string[] | undefined): { warnings: string[] } | {} {
  if (!dirs?.length) return {};
  const why = runtime === "grok-cli" ? "the engine does not pass grok's --add-dir yet" : `${runtime} has no directory-grant flag`;
  return { warnings: [`${why}; not granted by the CLI: ${dirs.join(", ")}`] };
}

/** Conservative allowlist used only when the caller asks for safe mode
 * (--safe). Default trust mode passes NO allowlist (all tools available). */
export const DEFAULT_ALLOWED_TOOLS = ["Write", "Edit", "Read", "Glob", "Grep", "WebSearch", "WebFetch"];

// ── managed (ledgered) child spawn ────────────────────────────────────────
// runHeadless is synchronous by design (spawnSync), which means the event
// loop is BLOCKED while the child runs — no in-process timer can ever fire.
// The async light layer's dangling-timer bug class is therefore avoided
// structurally: the heartbeat lives in a detached sidecar PROCESS
// (harness/lib/run-ledger.ts heartbeat) instead of in timers. To let that
// sidecar observe stdout/stderr growth mid-run, a ledgered spawn redirects
// the child's output to capture files (read back after exit for result
// parsing).

/** The effort to pass to THIS runtime, or null.
 *
 * Three CLIs always have the concept: `claude --effort <level>`, codex's
 * `model_reasoning_effort` config key and `muse --reasoning-effort <level>`
 * (which takes every engine level, low to max). agy has `--effort` since
 * 1.5.31 (1.6.4 takes none to max), so it takes one when the installed agy
 * lists the flag (agyTakesEffort). For every other runtime an effort the
 * caller asked for cannot be honoured, and that is said once rather than
 * silently dropped — the alternative would be a brief that says "use xhigh"
 * appearing to have been obeyed. */
const EFFORT_CAPABLE = new Set<string>(["claude-code", "codex", "muse-code"]);
const effortWarned = new Set<string>();

/** Whether `runtime` can be given an effort level. */
export function takesEffort(runtime: string): boolean {
  return EFFORT_CAPABLE.has(runtime) || (runtime === "antigravity-cli" && agyTakesEffort());
}

/** Runtimes whose adapter passes no model at all. */
const NO_MODEL_FLAG = new Set<string>(["opencode"]);

/** What a spawn on `runtime` passes right now when the call names nothing, as
 *  each adapter decides it (`nrv doctor`): the model and where it comes from,
 *  the effort and where it comes from, and whether the runtime takes each. A
 *  pin the adapter drops (a Claude model pinned while dispatching codex) is
 *  named in `modelDropped`; an effort it cannot take, in `effortAsked`. */
export interface SettingsPassed {
  model: string | null;
  modelSource: "host" | "pin" | null;
  modelTaken: boolean;
  modelDropped: string | null;
  effort: EffortLevel | null;
  effortSource: "pin" | "session" | null;
  effortTaken: boolean;
  effortAsked: EffortLevel | null;
}
export function settingsPassedTo(runtime: string): SettingsPassed {
  const modelTaken = !NO_MODEL_FLAG.has(runtime);
  const resolved = resolveSystemModel(runtime);
  const modelSource = resolved ? (hostModel(runtime) ? "host" : "pin") : null;
  const dropped = !modelTaken || (runtime === "codex" && !!resolved && !isOpenAiModelId(resolved));
  const pinnedEffort = resolvePinnedEffort();
  const asked = pinnedEffort ?? inheritedEffort(runtime);
  const effortTaken = takesEffort(runtime);
  return {
    model: dropped ? null : resolved,
    modelSource: dropped ? null : modelSource,
    modelTaken,
    modelDropped: dropped ? resolved : null,
    effort: effortTaken ? asked : null,
    effortSource: effortTaken && asked ? (pinnedEffort ? "pin" : "session") : null,
    effortTaken,
    effortAsked: asked,
  };
}

/** The requested effort a runtime cannot take, announced once. */
function warnEffortUnsupported(opts: { effort?: string; answerOnly?: boolean }, runtime: string): void {
  const raw = (opts.effort ?? "").trim().toLowerCase() || (opts.answerOnly ? "" : runEffort()) || resolvePinnedEffort() || "";
  if (!raw || !isEffortLevel(raw) || takesEffort(runtime)) return;
  if (effortWarned.has(runtime)) return;
  effortWarned.add(runtime);
  console.error(`[effort] ${runtime} has no effort setting — the requested '${raw}' is not passed; the CLI runs at its own default.`);
}

/** The runtime hosting the session this process runs in, by its env markers
 *  (runtime-rules detectCurrentHost, which honours NIRVANA_HOST_RUNTIME, the
 *  name the engine stamps on every child). Loaded at call time: runtime-rules
 *  imports this module. */
let sessionHostOf: ((env: NodeJS.ProcessEnv) => string | null) | null | undefined;
function callerRuntime(): string | null {
  if (sessionHostOf === undefined) {
    try { sessionHostOf = require(path.join(import.meta.dir, "..", "..", "harness", "lib", "runtime-rules.ts")).detectCurrentHost; }
    catch { sessionHostOf = null; }
  }
  try { return sessionHostOf ? sessionHostOf(process.env) : null; } catch { return null; }
}

/** The effort of the session that started this work, when that session is
 *  `runtime` itself (caller-effort.ts), or null. A worker takes it only when no
 *  effort was set: by the call, `execution.effort` or the economy profile. */
export function inheritedEffort(runtime: string): EffortLevel | null {
  if (!EFFORT_CAPABLE.has(runtime)) return null;
  try { return callerEffort(runtime, callerRuntime()); } catch { return null; }
}

/**
 * The effort a correction runs at, or undefined to leave it as the run's. Work
 * given a lowered effort that did not pass is corrected at the usual one, and
 * what a correction already failed to fix goes one level up. Low pays where the
 * result is checked, and only what failed is done again with more thought.
 */
export function correctionEffort(runtime: string, again: boolean): EffortLevel | undefined {
  if (!takesEffort(runtime)) return undefined;
  const given = runEffort();
  const usual = resolvePinnedEffort() ?? inheritedEffort(runtime);
  const lowered = given && (!usual || EFFORT_LEVELS.indexOf(given) < EFFORT_LEVELS.indexOf(usual));
  const first = lowered ? usual ?? effortAbove(given) : given ?? usual;
  if (!first) return undefined;
  return again ? effortAbove(first) : lowered ? first : undefined;
}

function effortFor(opts: { effort?: string; answerOnly?: boolean }, runtime: string): string | null {
  const raw = (opts.effort ?? "").trim().toLowerCase() || (opts.answerOnly ? "" : runEffort()) || resolvePinnedEffort() || "";
  if (!raw) return inheritedEffort(runtime);
  if (!isEffortLevel(raw)) {
    if (!effortWarned.has(`bad:${raw}`)) {
      effortWarned.add(`bad:${raw}`);
      console.error(`[effort] '${raw}' is not one of ${EFFORT_LEVELS.join(" | ")} — passing no effort.`);
    }
    return null;
  }
  return takesEffort(runtime) ? raw : null;   // the warn fires in dispatchToRunner
}

interface ManagedSpawnCtx { outFile: string; errFile: string }
let managedCtx: ManagedSpawnCtx | null = null;

/** The runtime the child being spawned IS. A CLI exports its session markers to
 * everything it starts, so a codex child launched from a Claude Code session
 * inherits `CLAUDECODE=1` and any `nrv` it runs would read the session as
 * claude-code — the work would climb back to the vendor the user is not in.
 * Stamping the target's own name closes that: `NIRVANA_HOST_RUNTIME` is the
 * explicit override `detectCurrentHost` checks before any vendor marker, so a
 * dispatched child answers with itself, on every OS and for the runtimes whose
 * markers we could not measure. */
let spawnAsRuntime: string | null = null;
/** The role stamped on the next child. Same idiom and same safety as
 *  spawnAsRuntime above: set by runHeadless immediately around a SYNCHRONOUS
 *  spawn, saved and restored, so it cannot leak across calls. */
let spawnAsRole: string | null = null;
/** The run folder the next child is confined to (run-workspace.ts), stamped on
 *  its environment so a dispatch it starts nests inside the same run. Same
 *  save-and-restore idiom as the two above. */
let spawnInWorkspace: string | null = null;
/** The run's own variables (RunHeadlessOpts.env), laid over the child's
 *  environment last. Same save-and-restore idiom as the three above. */
let spawnExtraEnv: Record<string, string> | null = null;
/** True while runClaudeCode spawns a worker that may not open its own agents,
 *  so the claude child also gets CLAUDE_CODE_DISABLE_WORKFLOWS. Same
 *  save-and-restore idiom as the four above. */
let spawnDenySubagents = false;
/** True while runClaudeCode spawns a child that may publish a claude.ai
 *  artifact (RunHeadlessOpts.artifacts). Same idiom as the five above. */
let spawnArtifacts = false;

/** All runners spawn their child through this. Pass-through to spawnSync when
 * unledgered (zero behavior change); with an active ledger context, stdout/
 * stderr go to capture files the heartbeat sidecar watches.
 *
 * env note: Node snapshots the LIVE process.env at spawn time; Bun instead
 * inherits the process's ORIGINAL environment, ignoring runtime mutations.
 * Passing the live process.env explicitly restores Node semantics (and lets
 * hermetic tests inject a fake runtime binary via PATH). */
function driverSpawnSync(cmd: string, args: string[], options: SpawnSyncOptions & { encoding: "utf8" }): SpawnSyncReturns<string> {
  const isClaude = cmd === "claude";
  // A host's gateway (gateway.ts): a claude or codex call goes through it with
  // the model chosen for that runtime. Here, so it holds for every runner.
  const route = gatewayRoute(cmd, args);
  if (route) args = gatewayArgs(route, args);
  // Every runtime adapter reaches the OS through here, so Windows `.cmd`
  // resolution belongs here too — sixteen call sites, one rule. No-op on POSIX.
  const exec = resolveExecutable(cmd);
  cmd = exec.command;
  args = exec.args(args);
  // childEnv(): the live process.env minus Orca's pane identity, so a child the
  // engine spawns inside an Orca terminal is not reported to Orca as that
  // pane's agent (see _shared/lib/orca.js). Outside Orca it is process.env.
  // childEnvFor(): in `declared` mode (execution.child_env, or NIRVANA_CHILD_ENV
  // stamped by a parent that already filtered) the child sees only the base the
  // OS needs, the engine's scope, the credentials of the runtime being spawned
  // and the variables the installed squads declare — never the operator's
  // whole environment.
  const baseEnv = childEnvFor(childEnv(), { mode: childEnvModeSetting(), runtime: spawnAsRuntime ?? null });
  // DO_NOT_TRACK=1 unless the user set it (child-env.ts doNotTrack).
  doNotTrack(baseEnv);
  // The child knows how deep it is, so ITS own dispatches count from here. The
  // NIRVANA_ prefix survives the declared-mode allowlist, so the counter cannot
  // be dropped by a filtered spawn.
  baseEnv[DEPTH_ENV] = String(childDepth());
  // And WHAT it is, so its own dispatches answer to the role rule.
  if (spawnAsRole) baseEnv[ROLE_ENV] = spawnAsRole;
  if (underBusiness(spawnAsRole)) baseEnv[UNDER_BUSINESS_ENV] = "1";
  // And WHERE it runs, so what it dispatches belongs to its run.
  if (spawnInWorkspace) baseEnv[RUN_WORKSPACE_ENV] = spawnInWorkspace;
  if (spawnExtraEnv) Object.assign(baseEnv, spawnExtraEnv);
  // The bypass is what root is refused: a child on the restricted path (`--safe`, an explicit mode) is not told it is sandboxed.
  if (isClaude) headlessClaudeEnv(baseEnv, { denySubagents: spawnDenySubagents, bypass: args.includes("--dangerously-skip-permissions"), artifacts: spawnArtifacts });
  if (route) gatewayEnv(route, baseEnv);
  options = {
    // Windows: a process without its own console makes Windows allocate a VISIBLE
    // one for every child it spawns, and `stdio: "ignore"` does not prevent it.
    // Every runtime adapter reaches the OS through here, so this is the one place
    // the rule has to hold; a caller that really wants the window can override it
    // with `...options` below. No-op on POSIX.
    windowsHide: true,
    env: spawnAsRuntime ? { ...baseEnv, NIRVANA_HOST_RUNTIME: spawnAsRuntime } : baseEnv,
    ...(exec.shell ? { shell: true } : {}),
    ...options,
  };
  if (!managedCtx) return spawnSync(cmd, args, options) as SpawnSyncReturns<string>;
  // "w" truncates between attempts (some runners retry without a flag); the
  // sidecar treats ANY size change as activity, so truncation is safe.
  const outFd = fs.openSync(managedCtx.outFile, "w");
  const errFd = fs.openSync(managedCtx.errFile, "w");
  try {
    // `input` (when given) overrides stdio[0] per Node semantics.
    const r = spawnSync(cmd, args, { windowsHide: true, ...options, stdio: ["pipe", outFd, errFd] }) as SpawnSyncReturns<string>;
    let stdout = "";
    let stderr = "";
    try { stdout = fs.readFileSync(managedCtx.outFile, "utf8"); } catch { /* keep "" */ }
    try { stderr = fs.readFileSync(managedCtx.errFile, "utf8"); } catch { /* keep "" */ }
    return { ...r, stdout, stderr };
  } finally {
    try { fs.closeSync(outFd); } catch { /* already closed */ }
    try { fs.closeSync(errFd); } catch { /* already closed */ }
  }
}

/** What the process does when a ledgered run comes back stalled. */
export type LedgerStallHandler = (stall: NonNullable<RunHeadlessResult["stalled"]>, result: RunHeadlessResult, opts: RunHeadlessOpts) => void;
let ledgerStallHandler: LedgerStallHandler | null = null;

/**
 * Register what this process does when a ledgered run comes back stalled.
 * `nrv dispatch` and `nrv revise` register a handler that reports and exits 76,
 * so a stall ends the whole dispatch at once, whichever worker it hit (the
 * producer, a seat, a correction round), with no gate and no cascade retry.
 * Without one, the caller gets the result with `stalled` set and `ok` false.
 */
export function onLedgerStall(handler: LedgerStallHandler | null): void {
  ledgerStallHandler = handler;
}

type StallGuardModule = typeof import("../../harness/lib/stall-guard.ts");
let _stallGuard: StallGuardModule | null | false = null;
function stallGuard(): StallGuardModule | null {
  if (_stallGuard === null) {
    try { _stallGuard = require(path.join(import.meta.dir, "..", "..", "harness", "lib", "stall-guard.ts")) as StallGuardModule; }
    catch { _stallGuard = false; }
  }
  return _stallGuard || null;
}

/** The stall the ledger confirmed for this run since `sinceMs`, if any. */
function ledgerStallSince(led: LedgerHeartbeatOpts, sinceMs: number): RunHeadlessResult["stalled"] | null {
  try {
    const guard = stallGuard();
    if (!guard) return null;
    const { openLedger, getRun } = require(path.join(import.meta.dir, "..", "..", "harness", "lib", "run-ledger.ts"));
    const stall = guard.confirmedStallOf(getRun(openLedger(led.dbPath), led.runId), sinceMs - 1_000);
    return stall ? (stall as unknown as RunHeadlessResult["stalled"]) : null;
  } catch { return null; }
}

/** Wraps a runner call with the heartbeat sidecar + capture files. EVERY exit
 * path (return or throw) stops the sidecar and removes the temp dir — the
 * managed equivalent of "clear all timers". The sidecar also carries the stall
 * guard (execution.stall_timeout_min, execution.stall_no_start_min): on a
 * confirmed stall it ends the worker, the call below returns, and the result
 * says `stalled`. */
function runWithLedgerHeartbeat(opts: RunHeadlessOpts, runner: (o: RunHeadlessOpts) => RunHeadlessResult): RunHeadlessResult {
  const led = opts.ledger!;
  const startedMs = Date.now();
  const thresholds = stallGuard()?.resolveStallThresholds() ?? { silenceMs: 0, noStartMs: 0 };
  const effective: RunHeadlessOpts = { ...opts, timeoutMs: resolveLedgerTimeoutMs(opts) };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-hb-"));
  const outFile = path.join(tmpDir, "child-stdout.log");
  const errFile = path.join(tmpDir, "child-stderr.log");
  const doneFile = path.join(tmpDir, "done");
  fs.writeFileSync(outFile, "");
  fs.writeFileSync(errFile, "");

  // run-ledger.ts lives in the harness skill; resolve relative to THIS module
  // so both the repo tree and installed copies find it.
  const runLedgerPath = path.join(import.meta.dir, "..", "..", "harness", "lib", "run-ledger.ts");
  const sidecarArgs = [
    runLedgerPath, "heartbeat",
    "--run-id", led.runId,
    "--out", outFile, "--err", errFile, "--done", doneFile,
    // NIRVANA_HEARTBEAT_INTERVAL_MS: tests shorten the tick for a whole dispatch.
    "--interval", String(led.intervalMs ?? (Number(process.env.NIRVANA_HEARTBEAT_INTERVAL_MS) || 15_000)),
    "--stall", String(opts.stallBudgetMs ?? resolveSetting("supervisor.stall_threshold_ms").value),
    "--lease", String(led.leaseSec ?? DEFAULT_LEASE_SEC),
    "--parent", String(process.pid),
    "--stall-kill-ms", String(thresholds.silenceMs),
    "--no-start-ms", String(thresholds.noStartMs),
  ];
  if (led.watchDir) {
    sidecarArgs.push("--watch", led.watchDir);
    sidecarArgs.push("--touch-max", String(led.touchEventsMax ?? resolveSetting("supervisor.touch_events_max").value));
  }
  if (led.dbPath) sidecarArgs.push("--db", led.dbPath);

  let sidecarPid: number | null = null;
  try {
    // Live env (not Bun's original-env snapshot) so audit/state paths set at
    // runtime reach the sidecar.
    const sc = spawn(process.execPath, [...ENGINE_BUN_ARGS, ...sidecarArgs], { windowsHide: true, detached: true, stdio: "ignore", env: { ...process.env } });
    sc.unref();
    sidecarPid = sc.pid ?? null;
  } catch (e) {
    console.error(`[run-ledger] heartbeat sidecar failed to start: ${(e as Error)?.message ?? e}`);
  }

  managedCtx = { outFile, errFile };
  let result: RunHeadlessResult;
  try {
    result = runner(effective);
  } finally {
    managedCtx = null;
    // Belt and suspenders: sentinel (sidecar polls it) + SIGTERM + cleanup.
    try { fs.writeFileSync(doneFile, "done"); } catch { /* best-effort */ }
    if (sidecarPid) { try { process.kill(sidecarPid, "SIGTERM"); } catch { /* already gone */ } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
  const stall = result.stalled ?? ((thresholds.silenceMs > 0 || thresholds.noStartMs > 0) ? ledgerStallSince(led, startedMs) : null);
  if (stall) {
    const reason = stallGuard()?.stallReason(stall as never) ?? `stalled (${stall.rule})`;
    result = { ...result, ok: false, stalled: stall, error: `stalled: ${reason}`, warnings: [...(result.warnings ?? []), `stalled: ${reason}`] };
    if (ledgerStallHandler) ledgerStallHandler(stall, result, opts);
  }
  return result;
}

// ── per-runtime headless runners ──────────────────────────────────────────

// FAILURE CONTRACT (defect: pi-style exit-0-on-provider-failure, generalized):
// a turn that failed upstream must never report ok:true. Every adapter that
// emits a machine-readable envelope verifies it beyond the exit code. What
// "failure" looks like, per adapter:
//   claude-code: single JSON object, `is_error: true` (subtype carries the
//     class, e.g. error_max_turns) — exit code may still be 0.
//   codex: JSONL event stream; a terminal `error` event or `turn.failed`
//     with no subsequent `turn.completed` (a later completed turn = internal
//     retry succeeded, clears the failure).
//   qwen-code: single JSON object; an `error` field in the
//     envelope marks a failed run even on exit 0.
//   antigravity-cli: single JSON object; `is_error: true` or an `error`
//     field.
//   kimi-cli: NDJSON stream; an `error` event or a terminal `result` event
//     with `is_error: true` (a result with is_error:false clears earlier
//     error events — internal retry).
//   grok-cli: single JSON object; `is_error: true`, an `error` field, or the
//     `{"type":"error","message":...}` failure envelope.
//   pi: JSONL stream; assistant `message_end` with `stopReason: "error"` /
//     `errorMessage` (a later successful turn clears it).
//   opencode: no machine envelope verified — exit code is the only signal.
//   muse-code: JSONL event stream; a `run.terminal.*` event whose `terminal`
//     is not "completed", or no terminal event at all.

/** Message extracted from an envelope `error` field (string or object). */
function envelopeErrorMessage(err: unknown): string | null {
  if (err == null) return null;
  if (typeof err === "string") return err.trim() || "runtime reported an error";
  if (typeof err === "object") {
    const o = err as Record<string, unknown>;
    const msg = o.message ?? o.msg ?? o.detail;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
    try { return JSON.stringify(err).slice(0, 300); } catch { return "runtime reported an error"; }
  }
  return String(err);
}

/** The whole answer of a Claude Code run. When something it left in the background
 *  ends, the program takes another turn, and `result` is only what that last turn
 *  said, often one line; the account of the work is in `earlier_results` (2.1.353:
 *  the answers of the turns before, in order, only when there were any). */
export function withEarlierAnswers(earlier: unknown, last: string): string {
  const before = Array.isArray(earlier) ? earlier.filter((t): t is string => typeof t === "string" && !!t.trim()) : [];
  return before.length ? [...before, last].map((t) => t.trim()).filter(Boolean).join("\n\n") : last;
}

function runClaudeCode(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  const args: string[] = ["-p", "--output-format", "json"];

  // Every run has an id before it starts: a resume names the session it
  // continues, a fresh run takes one the engine chose (`claude --help`, 2.1.301:
  // `--session-id <uuid>` "Use a specific session ID for the conversation").
  // A run that is killed, times out or fails before printing its JSON still
  // left a session under that id, and `nrv revise` can continue it.
  const preassigned = opts.sessionId ? null : randomUUID();
  if (preassigned) workerStarts(opts, preassigned);
  if (opts.sessionId) args.push("--resume", opts.sessionId);
  else args.push("--session-id", preassigned!);
  // Model and effort: the caller's explicit value, else the user's pin, else
  // NOTHING — a bare `claude` uses what the user configured in their claude.
  const ccModel = opts.model ?? resolveSystemModel("claude-code");
  if (ccModel) args.push("--model", ccModel);
  const ccEffort = effortFor(opts, "claude-code");
  if (ccEffort) args.push("--effort", ccEffort);

  // Full access by default. EXPLICIT caller settings (allowedTools / permissionMode)
  // always take precedence — so focused text-only calls like the brief-proxy or
  // a decision step can lock down permissions without the trust
  // default overriding them.
  const safe = opts.yolo === false;
  const explicitTools = opts.allowedTools !== undefined;
  const explicitPerm = opts.permissionMode !== undefined;

  // `claude --help` (audited 2026-09-29): `--tools <tools...>` — 'Use "" to
  // disable all tools'.
  if (opts.noTools) args.push("--tools", "");
  // An answer-only call also starts lean: it uses no MCP server, no skill and
  // no hook, and each of them costs startup time and leaks the user's session
  // rules into the answer (the cards router once wrote the user's prose rules
  // into its done-criteria). `claude --help` (audited 2026-10-13 on 2.1.296):
  // `--strict-mcp-config` "Only use MCP servers from --mcp-config" (none given,
  // so none load) and `--disable-slash-commands` "Disable all skills". Hooks go
  // through `--settings`: `disableAllHooks` turns hooks off
  // (code.claude.com/docs/en/settings-reference), and a key passed there
  // "overrides the same key in your project and user settings files, and a key
  // you leave out keeps its value from those files" (docs/en/settings), so the
  // user's model and the rest of their settings stay. `--setting-sources ""`
  // is never the tool here: it drops the user's configured model too.
  const settingsTmp: string[] = [];
  if (opts.noTools) {
    args.push("--strict-mcp-config", "--disable-slash-commands");
    if (!opts.claudeSettings) {
      const lean = claudeLeanSettingsArg(resolveExecutable("claude").shell);
      args.push("--settings", lean.value);
      settingsTmp.push(...lean.tmpFiles);
    }
  }
  if (explicitTools) {
    if (opts.allowedTools!.length > 0) args.push("--allowedTools", opts.allowedTools!.join(" "));
    // length === 0 → caller asked for "no tools": skip the flag and let
    // permissionMode govern (default mode denies tool calls in headless).
  } else if (safe) {
    args.push("--allowedTools", DEFAULT_ALLOWED_TOOLS.join(" "));
  }

  if (explicitPerm) {
    args.push("--permission-mode", opts.permissionMode!);
  } else if (safe) {
    args.push("--permission-mode", "acceptEdits");
  } else {
    args.push("--dangerously-skip-permissions");
  }

  // A dispatched worker does not open its own agents. This is the leg of the
  // recursion the engine cannot otherwise see: a depth counter only counts
  // ENGINE dispatches, while the runtime's own subagent tool multiplies inside
  // one child and never passes through here. Reported from a live run — two
  // dispatches became fifteen agents, "each opening its own subagents, and
  // those opened more".
  //
  // Denying is the right shape rather than narrowing --allowedTools: a worker
  // legitimately needs the broad tool set to produce an artifact, and
  // enumerating it would go stale on the next CLI release. `claude --help`
  // (audited 2026-09-18) documents `--disallowedTools`, which applies as a deny
  // list on top of the trust flags. Both spellings are passed because the tool
  // was renamed across versions; a name the CLI does not know is inert.
  //
  // A caller that genuinely orchestrates — not a worker — opts back in with
  // `allowSubagents: true`.
  //
  // `Workflow` joins the list: the dynamic-workflow tool runs in `-p`, bypass
  // mode approves it, and one call may spawn up to 1,000 agents
  // (code.claude.com/docs/en/workflows, audited 2026-10-11 on 2.1.296). The
  // child env also carries CLAUDE_CODE_DISABLE_WORKFLOWS=1 (headlessClaudeEnv).
  if (!opts.allowSubagents) args.push("--disallowedTools", "Task", "Agent", "Workflow");

  // Claude in Chrome, Claude Code's own browser in the person's Chrome, for a
  // worker with full access and the whole tool set, where Claude Code found the
  // extension (claude-chrome.ts). In autonomous mode the person allowed it; out
  // of it, the first use asks them, through a hook in the worker's settings.
  const chrome = !safe && !explicitPerm && !explicitTools && !opts.noTools && claudeHasChrome({ ...process.env, ...(opts.env ?? {}) })
    ? (autonomousAt(opts.hostCwd ?? opts.cwd) ? "allowed" : "asks")
    : null;
  if (chrome) args.push("--chrome");
  let claudeSettings = opts.claudeSettings;
  if (chrome === "asks") {
    claudeSettings = settingsWithHooks(claudeSettings, chromeGateHooks());
    settingsTmp.push(claudeSettings);
  }

  if (typeof opts.maxBudgetUsd === "number") args.push("--max-budget-usd", String(opts.maxBudgetUsd));
  if (claudeSettings) args.push("--settings", claudeSettings);
  for (const d of opts.addDirs ?? []) args.push("--add-dir", d);
  // The run's own MCP servers, from a file: a JSON value in argv does not survive a Windows shell.
  // `claude --help` (2.1.335): `--mcp-config <configs...>` "Load MCP servers from JSON files or
  // strings", and `--strict-mcp-config` "Only use MCP servers from --mcp-config".
  const servers = Object.entries(opts.mcpServers ?? {});
  if (servers.length) {
    const file = path.join(os.tmpdir(), `nrv-mcp-${randomUUID()}.json`);
    const mcpServers = Object.fromEntries(servers.map(([name, s]) => [name, { type: "stdio", command: s.command, args: s.args, env: s.env ?? {} }]));
    fs.writeFileSync(file, JSON.stringify({ mcpServers }), { encoding: "utf8", mode: 0o600 });
    settingsTmp.push(file);
    args.push("--mcp-config", file);
    if (!opts.noTools && !opts.connectors) args.push("--strict-mcp-config");
  }
  // The person's connectors the run may use, and nothing else of their MCP
  // configuration: `allowedMcpServers` also has to name the run's own servers,
  // by their exact command, or they would not load either.
  if (opts.connectors && !opts.noTools) {
    const file = path.join(os.tmpdir(), `nrv-settings-${randomUUID()}.json`);
    const allowedMcpServers = [...servers.map(([, s]) => ({ serverCommand: [s.command, ...s.args] })), ...opts.connectors.allowedMcpServers];
    fs.writeFileSync(file, JSON.stringify({ allowedMcpServers, permissions: { ask: opts.connectors.ask } }), { encoding: "utf8", mode: 0o600 });
    settingsTmp.push(file);
    args.push("--settings", file);
  }
  if (opts.permissionPromptTool) args.push("--permission-prompt-tool", opts.permissionPromptTool);

  // The directive goes LAST, and under a shell it does not go through argv at all
  // (claudeDirectiveArgs). Defence in depth: the file delivery is the cure, and last
  // position means that even a runtime whose CLI lacks the file flag can only ever lose
  // the tail of the directive — never an `--add-dir` grant or the permission mode, which
  // is what a 6251-character command line silently dropped before this.
  const directive = claudeDirectiveArgs(opts.appendSystemPrompt ?? "", resolveExecutable("claude").shell);
  args.push(...directive.args);

  let r!: SpawnSyncReturns<string>;
  const previousDenySubagents = spawnDenySubagents;
  spawnDenySubagents = !opts.allowSubagents;
  const previousArtifacts = spawnArtifacts;
  spawnArtifacts = !!opts.artifacts;
  try {
    r = driverSpawnSync("claude", args, {
      cwd: opts.cwd,
      input: opts.prompt,
      encoding: "utf8",
      ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    spawnDenySubagents = previousDenySubagents;
    spawnArtifacts = previousArtifacts;
    removeTmpFiles(directive.tmpFiles);
    removeTmpFiles(settingsTmp);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stdout = r.stdout || "";
  const stderr = (r.stderr || "").trim();

  // claude --output-format json prints a single JSON object:
  // { type:"result", subtype, is_error, result, session_id, total_cost_usd, ... }
  let sessionId: string | null = null;
  let result = "";
  let costUsd: number | null = null;
  let resultSubtype: string | undefined;
  let isError = exitCode !== 0;
  try {
    const parsed = JSON.parse(stdout.trim());
    sessionId = parsed.session_id ?? opts.sessionId ?? preassigned;
    result = withEarlierAnswers(parsed.earlier_results, typeof parsed.result === "string" ? parsed.result : JSON.stringify(parsed.result ?? ""));
    // A resumed session reports its cumulative total (claude 2.1.277+): the
    // run's own spend is the difference from the total last recorded for it.
    costUsd = claudeRunCost({ resumedFrom: opts.sessionId, sessionId, reportedUsd: typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : null });
    if (typeof parsed.subtype === "string") resultSubtype = parsed.subtype;
    if (typeof parsed.is_error === "boolean") isError = isError || parsed.is_error;
  } catch {
    // Non-JSON stdout (e.g. early crash, a kill, a timeout). Keep raw for
    // diagnostics. The session is still the one the run was given, when it
    // exists: a resumed one always does, a fresh one once its transcript was
    // written (a CLI that died before its first turn left nothing to resume).
    result = stdout.trim();
    if (opts.sessionId) sessionId = opts.sessionId;
    else if (preassigned && findClaudeTranscript(preassigned)) sessionId = preassigned;
  }

  return {
    ok: !isError && exitCode === 0,
    runtime: "claude-code",
    sessionId,
    result,
    costUsd,
    ...(costUsd === null ? { costUnavailable: true } : {}),
    ...(resultSubtype !== undefined ? { resultSubtype } : {}),
    exitCode,
    stderr,
    durationMs,
    // On an error verdict the claude CLI puts the cause in `result` and leaves
    // stderr empty — so a caller reading `error` saw only the generic fallback
    // while the real cause sat unread in the result field. When result is empty
    // too (a budget or turn cap stops the run before any text), the subtype is
    // the only thing that says why: `error_max_budget_usd` beats a bare verdict.
    error: isError
      ? salientError(stderr || (result === '""' ? "" : result), `runtime returned an error verdict${resultSubtype && resultSubtype !== "success" ? ` (${resultSubtype})` : ""}`)
      : undefined,
  };
}

// codex / qwen lack a --append-system-prompt flag, so we fold the directive
// into the user prompt as a preamble for those runtimes.
function withPreamble(opts: RunHeadlessOpts): string {
  return opts.appendSystemPrompt ? `${opts.appendSystemPrompt}\n\n---\n\n${opts.prompt}` : opts.prompt;
}

/**
 * What one tool call returns on Codex is cut at about 10,000 tokens and loses its middle, whatever
 * `max_output_tokens` the command inside it asks for and whatever `tool_output_token_limit` says (0.177.3,
 * 2026-12-28): a worker that opened its skills, its seats and a card in one `cat` was given the end of the
 * last one and never saw the rest. The first line below is what raises that limit, per call. A run that has
 * no tools is not told.
 */
export const CODEX_WHOLE_READS = [
  "READING FILES WHOLE ON THIS PROGRAM: one tool call returns about 10,000 tokens and drops the middle of anything longer. To read a brief, a skill, a seat, a card, a persona or an input:",
  '- make `// @exec: {"max_output_tokens": 60000}` the first line of the call, and pass `max_output_tokens: 60000` to `tools.exec_command` too;',
  "- open at most about 150,000 characters in one call, and a longer file in parts.",
  'When an output says "truncated", you have not read it: open what is missing before you go on. For searches and logs keep the usual short output.',
].join("\n");

// Codex CLI (codex exec). Flags audited against codex 0.153.4 (`codex exec
// --help`, 2026-09-05). Resume is a subcommand (`codex exec resume <id>`). The
// session id comes from `thread.started.thread_id` in the --json stream; if it
// cannot be captured the run still completes but `nrv revise` will not resume.
// Prompt via STDIN (no positional → stdin). Cost: codex reports TOKEN COUNTS in
// `turn.completed.usage`, never USD → costUnavailable, and the usage is handed
// back whole so the cost-estimator prices cached input at the cached rate.
//
// Autonomy: trust (default) is `--dangerously-bypass-approvals-and-sandbox`.
// --safe is `--approve-for-me`, which by itself means the workspace-write
// sandbox (its own help says so, and 0.153.4 rejects it combined with `-s`:
// "cannot be used with '--approve-for-me'", found by running it). The sandbox
// stays, and every approval a human would answer goes to Codex's own reviewer
// agent instead of blocking a run nobody is watching. `-s workspace-write`
// alone used to be the safe path, and it stalled at the first escalation
// because `exec` inherits `approval_policy` from the user's config.
function isOpenAiModelId(m: string): boolean { return /^(gpt-|o[1-9]|codex)/i.test(m); }

function runCodex(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  const lastMsg = path.join(os.tmpdir(), `codex-last-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  // `exec` and `exec resume` take different flags: cwd, the grants and the
  // reviewed-approval path exist ONLY on the exec parent (audited against
  // 0.155.1). Sent after the subcommand they are a parse error, exit 2, before
  // the model — and `-C` is not droppable, so the retry below cannot rescue it.
  // Built on the parent, they hold in both modes.
  // Grants: under workspace-write only cwd is writable; the project dir, the
  // outputs root and the business/squad dir come through --add-dir.
  const base = ["exec", "-C", opts.cwd];
  for (const directory of opts.addDirs ?? []) base.push("--add-dir", directory);
  // No tool switch exists; the read-only sandbox (`codex exec --help`, audited
  // 2026-09-30) is the closest, and it replaces both autonomy paths.
  if (opts.noTools) base.push("-s", "read-only");
  else if (opts.yolo === false) base.push("--approve-for-me");
  if (opts.sessionId) base.push("resume", opts.sessionId);
  const args = [...base, "--json", "--skip-git-repo-check", "-o", lastMsg];
  // Only an OpenAI id reaches `--model`. resolveSystemModel returns the
  // session's Claude alias when NIRVANA_MODEL is set — that is its contract —
  // and `--model opus` is a hard error here, so anything that is not an OpenAI
  // id is dropped and codex keeps its configured default.
  const cxModel = opts.model ?? resolveSystemModel("codex");
  if (cxModel && isOpenAiModelId(cxModel)) args.push("--model", cxModel);
  // Effort is a config key here, not a flag: `-c model_reasoning_effort=...`
  // overrides ~/.codex/config.toml for this run only. Passing nothing leaves
  // the user's own value in force.
  const cxEffort = effortFor(opts, "codex");
  if (cxEffort) args.push("-c", `model_reasoning_effort=${JSON.stringify(cxEffort)}`);
  // The context ceiling, as codex's own config key (present in codex 0.159).
  const cxWindow = contextWindowSetting();
  if (cxWindow > 0) args.push("-c", `model_auto_compact_token_limit=${cxWindow}`);
  // A dispatched worker does not open its own agents (the claude runner's rule):
  // codex ships `multi_agent` on by default, and `agents.enabled = false` is
  // the documented switch (developers.openai.com/codex/subagents, audited
  // 2026-10-11). A config key, not `--disable multi_agent`: an unknown `-c`
  // key is tolerated by older builds, an unknown `--disable` feature exits 1.
  if (!opts.allowSubagents) args.push("-c", "agents.enabled=false");
  // `--provider` no longer exists on `codex exec` ("unexpected argument" on
  // 0.153); the provider is a config key, overridable per run with -c.
  if (opts.providerHint) args.push("-c", `model_provider=${JSON.stringify(opts.providerHint)}`);
  if (opts.ephemeral && !opts.sessionId) args.push("--ephemeral");
  if (opts.outputSchema) args.push("--output-schema", opts.outputSchema);
  for (const img of opts.images ?? []) args.push("-i", img);
  if (opts.webSearch) args.push("-c", `web_search=${JSON.stringify(opts.webSearch)}`);
  // The run's own MCP servers, as config keys over the person's (TOML values: a JSON string or
  // array is a valid TOML one).
  for (const [name, server] of Object.entries(opts.mcpServers ?? {})) {
    const key = `mcp_servers.${name}`;
    args.push("-c", `${key}.command=${JSON.stringify(server.command)}`, "-c", `${key}.args=${JSON.stringify(server.args)}`);
    const env = Object.entries(server.env ?? {});
    if (env.length) args.push("-c", `${key}.env={${env.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(",")}}`);
  }
  if (opts.yolo !== false && !opts.noTools) args.push("--dangerously-bypass-approvals-and-sandbox");

  const spawnOpts = {
    cwd: opts.cwd,
    input: opts.noTools ? withPreamble(opts) : `${CODEX_WHOLE_READS}\n\n---\n\n${withPreamble(opts)}`,
    encoding: "utf8" as const,
    ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
    maxBuffer: 64 * 1024 * 1024,
  };
  const warnings: string[] = [];
  // Flags audited on 0.153.4 are not all on the Codex a client runs:
  // --approve-for-me arrived in 0.147 (2026-08-07), --add-dir and --ephemeral
  // later than the adapter's previous audit. clap answers an unknown flag with
  // exit 2 and "error: unexpected argument '<flag>' found" before anything
  // runs. Rather than turning every dispatch on an older Codex into that
  // error, the optional flags are dropped one at a time as Codex names them,
  // each drop recorded as a warning, and the run proceeds with what that
  // version has. --approve-for-me falls back to the pre-0.147 restricted path.
  const takesValue = new Set(["--add-dir", "-c", "--output-schema", "-i", "--model"]);
  const droppable = new Set(["--add-dir", "--approve-for-me", "--ephemeral", "--output-schema", "-i", "-c", "--model"]);
  let r = driverSpawnSync("codex", args, spawnOpts);
  for (let attempt = 0; attempt < 4; attempt++) {
    const m = (r.status ?? 1) !== 0 ? (r.stderr || "").match(/unexpected argument '([^']+)'/) : null;
    const flag = m?.[1];
    if (!flag || !droppable.has(flag) || !args.includes(flag)) break;
    const next: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === flag) { if (takesValue.has(flag)) i++; continue; }
      next.push(args[i]);
    }
    if (flag === "--approve-for-me") next.splice(next.includes("resume") ? next.indexOf("resume") : next.length, 0, "-s", "workspace-write");
    warnings.push(`codex: this version does not know ${flag}; retried without it${flag === "--approve-for-me" ? " (restricted path is -s workspace-write, which stalls on the first approval)" : flag === "--add-dir" ? " (extra directories were not granted)" : ""}`);
    args.length = 0; args.push(...next);
    r = driverSpawnSync("codex", args, spawnOpts);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();

  let sessionId: string | null = opts.sessionId ?? null;
  let streamError: string | null = null;
  let usage: RunHeadlessResult["usage"];
  for (const line of (r.stdout || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j = JSON.parse(t);
      sessionId = j.session_id || j.thread_id || j.conversation_id || j?.session?.id || j?.msg?.session_id || sessionId;
      // Failure contract: exit 0 does not mean the turn succeeded. Terminal
      // `error` events / `turn.failed` mark failure; a LATER turn.completed
      // (codex-internal retry) clears it. An `item` of type `error` is a
      // notice, not a failure — the turn goes on to completion after it.
      const evType = j.type ?? j?.msg?.type;
      if (evType === "error") {
        streamError = envelopeErrorMessage(j.message ?? j?.msg?.message ?? j) || "codex stream error event";
      } else if (evType === "turn.failed") {
        streamError = envelopeErrorMessage(j.error ?? j?.msg?.error) || "codex turn failed";
      } else if (evType === "turn.completed") {
        streamError = null;
        // Since 0.178 (openai/codex#66928) `codex exec` runs an active goal's
        // follow-up turns too, and each `turn.completed` carries that turn's
        // own tokens, no longer the thread's running total; codex's own SDK
        // adds them up. Older builds end the run on the first completed turn,
        // so the sum is that one count.
        const u = j.usage;
        if (u && typeof u === "object") {
          const prev = usage;
          usage = {
            inputTokens: (prev?.inputTokens ?? 0) + (Number(u.input_tokens) || 0),
            cachedInputTokens: (prev?.cachedInputTokens ?? 0) + (Number(u.cached_input_tokens) || 0),
            cacheWriteInputTokens: (prev?.cacheWriteInputTokens ?? 0) + (Number(u.cache_write_input_tokens) || 0),
            outputTokens: (prev?.outputTokens ?? 0) + (Number(u.output_tokens) || 0),
            reasoningOutputTokens: (prev?.reasoningOutputTokens ?? 0) + (Number(u.reasoning_output_tokens) || 0),
          };
        }
      } else if (evType === "item.completed" && j.item?.type === "error" && j.item?.message) {
        warnings.push(String(j.item.message));
      }
    } catch { /* not a json line */ }
  }
  // The stream names the thread on its first event, so a run killed or timed
  // out after it started still has it. When the stream carries none (an older
  // codex, output lost), the session codex filed for this folder since the run
  // started is the one (session-capture.ts).
  if (!sessionId && !opts.ephemeral) sessionId = codexSessionFor(opts.cwd, started);
  let lastMsgContent = "";
  try { lastMsgContent = fs.readFileSync(lastMsg, "utf8"); } catch { /* ignore */ }
  try { fs.rmSync(lastMsg, { force: true }); } catch { /* ignore */ }

  // Result is the agent's final message FOLLOWED BY the JSONL event stream.
  // The stream carries `turn.completed.usage` events that the cost-estimator
  // needs (input_tokens, output_tokens). Concatenating preserves both.
  const result = (lastMsgContent || "").trim()
    + ((lastMsgContent && r.stdout) ? "\n\n--- codex event stream ---\n" : "")
    + ((r.stdout || "").trim());

  const ok = exitCode === 0 && streamError === null;
  return {
    ok, runtime: "codex", sessionId, result, ...(lastMsgContent.trim() ? { answer: lastMsgContent.trim() } : {}),
    costUsd: null, costUnavailable: true, exitCode, stderr, durationMs,
    ...(usage ? { usage } : {}),
    ...(warnings.length ? { warnings } : {}),
    error: ok ? undefined : (streamError || salientError(stderr, "codex exec failed")),
  };
}

/** Prefix of a session id the engine made up because agy returned none. */
export const SYNTHETIC_AGY_SID = "nrv-agy-";

/**
 * agy's stdin transport (verified live on agy 1.3.3, 2026-10-13). Both formats
 * are stream-json; `-p=` goes LAST and in the `=` form, because a bare `-p`
 * followed by another flag takes that flag as the prompt and exits 2. Every
 * other flag sits before it.
 */
const AGY_STREAM_ARGS = ["--input-format", "stream-json", "--output-format", "stream-json"];
const AGY_PROMPT_FROM_STDIN = "-p=";

/** The one NDJSON line a turn sends on stdin. The caller closes stdin after it,
 *  so agy ends after that turn. The text is passed whole: what comes first in
 *  it (the fixed part, see withPreamble) is the first thing the model reads. */
export function agyStdinMessage(text: string): string {
  return JSON.stringify({ event: AGY_USER_EVENT, message: { content: text } }) + "\n";
}
/** agy's stream-json input event name. A constant, not a literal in the object:
 *  check-audit-parity reads every `event: "<name>"` literal as an audit event. */
const AGY_USER_EVENT = "user";

/** The `result` object of agy's final `{"event":"result","result":{...}}`
 *  stream-json line (the same shape `--output-format json` printed whole), or
 *  null when the stream carries none. */
export function agyStreamResult(stdout: string): Record<string, any> | null {
  const lines = (stdout || "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t);
      if (ev?.event === "result" && ev.result && typeof ev.result === "object") return ev.result;
    } catch { /* not an event line */ }
  }
  return null;
}

/** The conversation id any stream-json event of an agy run named (the `init`
 *  event carries it before the turn starts), or null. */
export function agyStreamConversationId(stdout: string): string | null {
  for (const line of (stdout || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t);
      for (const o of [ev, ev?.result, ev?.data]) {
        const id = o?.conversation_id || o?.conversationId || o?.session_id || o?.sessionId;
        if (typeof id === "string" && id) return id;
      }
    } catch { /* not an event line */ }
  }
  return null;
}

/** agy's words for a `--conversation` id it does not know: a warning on 1.3.3, an error since 1.5.20. */
const AGY_CONVERSATION_NOT_FOUND = /conversation\s+["'`]?[^"'`\s]*["'`]?\s+not found/i;

/**
 * A resume agy did not honour, read from its output, or null when it held (or
 * nothing says otherwise). Two signs, either one enough: stderr carries
 * `conversation "<id>" not found` (agy 1.3.3), or the envelope's conversation
 * id differs from the one asked for. agy exits 0 in both cases, having run the
 * turn in a new conversation, so the caller must not re-run it: the result
 * carries the warning and the new id (null when the envelope named none).
 */
export function agyResumeLost(requested: string, stdout: string, stderr: string): { newId: string | null; warning: string } | null {
  let returned: string | null = null;
  try {
    const j = JSON.parse(stdout);
    const id = j?.session_id || j?.sessionId || j?.conversation_id;
    if (typeof id === "string" && id) returned = id;
  } catch { /* no envelope: only stderr can tell */ }
  const notFound = AGY_CONVERSATION_NOT_FOUND.test(stderr);
  if (!notFound && (returned === null || returned === requested)) return null;
  const newId = returned !== null && returned !== requested ? returned : null;
  const why = notFound ? `agy reported conversation "${requested}" not found` : `agy answered from conversation ${returned}`;
  return {
    newId,
    warning: `agy: resume failed: --conversation ${requested} did not resume that conversation (${why}); `
      + `this run started a new conversation${newId ? ` ${newId}` : ""} WITHOUT the previous context`,
  };
}

// Antigravity CLI (`agy`), Google's agent CLI (Gemini models).
// Prompt delivery: stdin, always, as one stream-json `user` event
// (AGY_STREAM_ARGS, agyStdinMessage). It used to be argv for small prompts and
// a "read this file" bootstrap above MAX_ARGV_PROMPT_BYTES, which on Windows
// (6,000 bytes) was almost every call. Live on agy 1.3.3 (2026-10-13) that
// broke twice: in `--mode plan` the model reached for a shell command to read
// the file, agy auto-denied it and the router got an empty answer; and the
// temp path made every message different, so no prefix cache could hit. Stdin
// has neither problem and no size limit, and one path for every size keeps the
// bytes of the message identical however long the request is.
function runAntigravity(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  // `agy` does not let us choose a conversation id up front, so when its
  // envelope carries none the id below is OURS: a placeholder that names no
  // conversation in agy. It is marked (SYNTHETIC_AGY_SID) so a resume knows the
  // difference: a real id resumes THAT conversation (`--conversation <id>`,
  // `agy --help` audited 2026-10-01), a placeholder can only fall back to
  // `--continue` (the most recent conversation in this directory), which can
  // resume the wrong one when two runs share a directory.
  const sid = opts.sessionId || `${SYNTHETIC_AGY_SID}${randomUUID()}`;
  workerStarts(opts, sid);
  // Output is stream-json too (stdin needs it): NDJSON events, the last one
  // `{"event":"result","result":{...}}` whose object is what
  // `--output-format json` printed whole, so the handling below is unchanged.
  // Resume = --continue (most recent conversation); we can't set our own id
  // upfront. Autonomy = --dangerously-skip-permissions (without it headless agy
  // auto-denies every tool that needs a permission; answer-only calls rely on
  // exactly that, below).
  //
  // Never TEXT output: under non-TTY, `agy -p` in TEXT mode can drop the
  // final response from stdout (documented terminal-render bug).
  //
  // ONE spawn, never a re-spawn. Since agy 1.2.10 a model or agent error in the
  // middle of a turn exits 3 with an `AGY_ERROR` line, after the turn was paid
  // for. The two retries that used to sit here (without --output-format on any
  // stderr naming "unknown"/"invalid", and --conversation → --continue on any
  // stderr naming "conversation") matched those messages and ran the whole
  // turn again, and `--continue` can attach to another conversation in the
  // same directory. Every supported agy has --output-format (1.3.3 help), and
  // no agy output proves that a failed --conversation run never reached the
  // model, so both are gone: a failed run is reported as failed, and the
  // callers' own recovery (the delivery pipeline's cold retry) decides.
  const args = [...AGY_STREAM_ARGS];
  const resumeById = !!opts.sessionId && !opts.sessionId.startsWith(SYNTHETIC_AGY_SID);
  if (opts.sessionId) args.push(...(resumeById ? ["--conversation", opts.sessionId!] : ["--continue"]));
  const agyModel = opts.model ?? resolveSystemModel("antigravity-cli");
  if (agyModel) args.push("--model", agyModel);
  // The effort asked for, when this agy lists `--effort` (takesEffort).
  const agyEffort = effortFor(opts, "antigravity-cli");
  if (agyEffort) args.push("--effort", agyEffort);
  // An answer-only call (the routers) runs in agy's plan mode and never with
  // the bypass, whatever execution.headless_skip_permissions says. Live on agy
  // 1.3.3 (2026-10-13): `--mode plan` without --dangerously-skip-permissions
  // answers a JSON-only prompt normally (exit 0, `response` holds it), and a
  // tool that needs a permission (write_file, command) is auto-denied: exit 0,
  // empty `response`, `denied_actions` naming it, nothing written. Never
  // together with `--disable-slash-commands`: agy warns that plan mode "has no
  // effect while slash command expansion is disabled".
  if (opts.noTools) args.push("--mode", "plan");
  else if (opts.yolo !== false) args.push("--dangerously-skip-permissions");
  for (const d of opts.addDirs ?? []) args.push("--add-dir", d);
  args.push(AGY_PROMPT_FROM_STDIN);

  const r = driverSpawnSync("agy", args, {
    cwd: opts.cwd,
    input: agyStdinMessage(withPreamble(opts)),
    encoding: "utf8",
    ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
    maxBuffer: 64 * 1024 * 1024,
  });

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();

  let sessionId: string | null = sid;
  let result = "";
  let envelopeError: string | null = null;
  let costUsd: number | null = null;
  let usage: RunHeadlessResult["usage"];
  let reportedModel: string | null = null;
  const j = agyStreamResult(r.stdout || "");
  // No result event: the turn did not finish (or never started), whatever the
  // exit code says. stderr carries the reason.
  if (!j) {
    envelopeError = salientError(stderr, `agy printed no result event (exit ${exitCode})`);
    // Killed, timed out or failed mid-turn: the conversation still exists, and
    // the stream's first event already named it.
    sessionId = agyStreamConversationId(r.stdout || "") ?? sid;
  } else {
    sessionId = j.session_id || j.sessionId || j.conversation_id || sid;
    // Token counts (`agy -p --output-format json`, 1.2.13: `usage` carries
    // input_tokens, output_tokens, thinking_tokens, cache_read_tokens and
    // total_tokens; no USD and no model name). Handed back whole, as the codex
    // runner does, so the cost estimator can price the run when the model is
    // known; before this the block was dropped with the envelope and every agy
    // run recorded no cost at all. Thinking tokens bill as output, so they count
    // in outputTokens and are named again as the reasoning subset.
    const u = j.usage;
    if (u && typeof u === "object") {
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      usage = {
        inputTokens: n(u.input_tokens),
        cachedInputTokens: n(u.cache_read_tokens),
        cacheWriteInputTokens: 0,
        outputTokens: n(u.output_tokens) + n(u.thinking_tokens),
        reasoningOutputTokens: n(u.thinking_tokens),
      };
    }
    if (typeof j.response === "string") result = j.response;
    else if (typeof j.result === "string") result = j.result;
    // Failure contract: is_error / error in the envelope = failed run.
    if (j.is_error === true) envelopeError = envelopeErrorMessage(j.error) || "agy returned is_error";
    else if (j.error != null) envelopeError = envelopeErrorMessage(j.error);
    // A tool headless agy cannot ask about was auto-denied and the model gave
    // no answer: exit 0, `status: SUCCESS`, `response: ""` and `denied_actions`
    // (agy 1.3.3). That is a failed run, not an empty success, and it is not
    // re-run: the same prompt asks for the same tool.
    else if (result.trim() === "" && Array.isArray(j.denied_actions) && j.denied_actions.length) {
      envelopeError = agyDeniedActionsError(j.denied_actions);
    }
    if (typeof j.total_cost_usd === "number" && Number.isFinite(j.total_cost_usd)) costUsd = j.total_cost_usd;
    if (typeof j.model === "string" && j.model) reportedModel = j.model;
  }

  // A resume by id that agy did not honour. agy 1.3.3 answers an unknown
  // `--conversation <id>` with exit 0, `warning: conversation "<id>" not found`
  // on stderr and a NEW conversation_id in the envelope: the turn ran, paid,
  // with none of the previous context. Not re-run; said, and the new id kept.
  // Since 1.5.20 agy refuses that id before any turn: exit 1, the same words on
  // stderr and, on 1.6.6, an envelope with `num_turns: 0` that repeats the id.
  // Nothing ran, so nothing was lost: a failed resume, whose error the callers
  // read as a missing session (session-capture.ts) and start afresh.
  const refused = resumeById && exitCode !== 0 && AGY_CONVERSATION_NOT_FOUND.test(stderr) && !(Number(j?.num_turns) > 0);
  if (refused) sessionId = null;
  const lost = resumeById && !refused ? agyResumeLost(opts.sessionId!, j ? JSON.stringify(j) : "", stderr) : null;
  if (lost) sessionId = lost.newId;

  // No USD in agy's envelope (1.3.3: token counts only, and no model name). The
  // tokens are priced when the model is known, from the envelope or from the
  // `--model` this run passed, with the estimator's price table; otherwise the
  // cost stays null, which every reader shows as unknown, never as $0.
  const model = reportedModel ?? agyModel ?? null;
  let costEstimated = false;
  if (costUsd === null && usage && usage.inputTokens + usage.outputTokens > 0 && model) {
    costUsd = estimateCostUsd("antigravity-cli", model, { costUsd: null, usage } as RunHeadlessResult);
    costEstimated = costUsd !== null;
  }

  const ok = exitCode === 0 && envelopeError === null;
  return {
    ok, runtime: "antigravity-cli", sessionId, result,
    costUsd, ...(costEstimated || costUsd === null ? { costUnavailable: true } : {}),
    ...(costEstimated ? { costEstimated: true } : {}),
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
    ...(lost ? { resumeLost: true, warnings: [lost.warning] } : {}),
    exitCode, stderr, durationMs,
    error: ok ? undefined : (envelopeError || salientError(stderr, "agy failed")),
  };
}

/** The error of an agy run that produced no answer because headless agy
 *  auto-denied the tools it asked for. Names each denied action. */
export function agyDeniedActionsError(denied: unknown[]): string {
  const names = denied.map((d: any) => {
    const action = typeof d?.action === "string" ? d.action : typeof d === "string" ? d : "";
    const label = typeof d?.display_name === "string" && d.display_name && d.display_name !== action ? ` (${d.display_name})` : "";
    return action ? `${action}${label}` : "";
  }).filter(Boolean);
  return `agy produced no answer: headless agy auto-denied the tool permission(s) it cannot prompt for`
    + ` (${names.length ? names.join(", ") : "unnamed action"}); not re-run`;
}

/**
 * True only when the CLI provably refused `flag` while parsing argv, so no
 * model call happened and running again without the flag cannot pay for a
 * turn twice. All of it must hold: a non-zero exit (exactly `usageExit` when
 * the CLI reserves one for usage errors, as clap does with 2); stderr naming
 * THAT flag in an unknown / unrecognized / unexpected / no-such option or
 * argument message, or an invalid value for it; and no JSON object on stdout
 * (a session, a usage block or a stream event means a turn started). A word
 * like "unknown" anywhere else (a model error, a tool's output) proves nothing.
 */
export function argvRejectedFlag(
  res: { status: number | null; stdout?: string | null; stderr?: string | null },
  flag: string,
  usageExit?: number,
): boolean {
  const status = res.status ?? 1;
  if (status === 0 || (usageExit !== undefined && status !== usageExit)) return false;
  for (const line of String(res.stdout ?? "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { const j = JSON.parse(t); if (j && typeof j === "object") return false; } catch { /* not JSON */ }
  }
  const name = flag.replace(/^-+/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = `["'\`]?(?:--?)?${name}(?![\\w-])`;
  const unknown = new RegExp(`(?:unknown|unrecognized|unexpected|no such)\\s+(?:option|argument|flag)s?\\b[^\\n]*?(?<![\\w-])${named}`, "i");
  const badValue = new RegExp(`invalid value\\b[^\\n]*?(?<![\\w-])["'\`]?--${name}(?![\\w-])`, "i");
  const err = String(res.stderr ?? "");
  return unknown.test(err) || badValue.test(err);
}

// Kimi Code CLI (`kimi`, MoonshotAI/kimi-code). Open-weight Moonshot models
// (K2.x / K3), 1M context, agentic-coding-first. Free + agentic when authed
// with a Kimi.com account via `kimi` → `/login` (OAuth, no API key); paid via
// a `[providers.*]` type="openai" block in ~/.kimi-code/config.toml pointing at
// api.moonshot.ai or OpenRouter. The free OAuth tier reports no per-call spend
// → costUnavailable unless a result event carries total_cost_usd.
//
// Headless: `kimi -p <prompt>` is one-shot (no TUI); the model is picked with
// `-m <id>` (e.g. `k3`). We ask for `--output-format stream-json` (NDJSON) —
// like agy's stream-json it survives non-TTY spawns where plain-text render can
// drop the final line. Old builds may lack the flag → retry without it (stdout
// then carries the plain assistant text). The model comes ONLY from the cascade
// entry (`kimi-cli:k3`), never hardcoded — engine stays model-agnostic.
// Prompt delivery: no stdin or prompt-file flag documented (binary not
// auditable here) — argv for small prompts, temp-file bootstrap above
// MAX_ARGV_PROMPT_BYTES.
function runKimi(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  let sid: string | null = opts.sessionId || null;
  // Its id is known only once kimi names it, except on a resume.
  workerStarts(opts, sid);
  const delivery = argvOrPromptFile(withPreamble(opts), (p) => ["-p", p]);
  // `--session <id>` resumes a session that exists, and only on a resume. Kimi
  // Code 2.x refuses an id it does not know before any model call: `Session
  // "<id>" not found.`, exit 1 (apps/kimi-code/src/cli/v2/run-v2-print.ts, the
  // same from 2.1.1 to 2.9.0). A fresh run passes no id: kimi creates the
  // session and names it on a stream-json `session.resume_hint` line
  // (docs/en/reference/kimi-command.md, 2.9.0), which the stream reader below
  // records as the session id.
  const args = [...delivery.args, "--output-format", "stream-json", ...(sid ? ["--session", sid] : [])];
  const kmModel = opts.model ?? resolveSystemModel("kimi-cli");
  if (kmModel) args.push("-m", kmModel);
  for (const d of opts.addDirs ?? []) args.push("--add-dir", d);
  const warnings: string[] = [];

  const spawnOpts = {
    cwd: opts.cwd,
    encoding: "utf8" as const,
    ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
    maxBuffer: 64 * 1024 * 1024,
  };
  let r!: SpawnSyncReturns<string>;
  try {
    r = driverSpawnSync("kimi", args, spawnOpts);
    // A build without --add-dir (the legacy Python kimi-cli line) rejects it
    // while parsing argv, before the model: drop the grants once, and say so.
    // Only on that proof (argvRejectedFlag): kimi reserves no usage exit code
    // (commander exits 1, click 2), so the rejected flag must be named and
    // stdout must carry no event. Anything else is a turn that ran, and paid.
    if (args.includes("--add-dir") && argvRejectedFlag(r, "--add-dir")) {
      for (let i = args.indexOf("--add-dir"); i >= 0; i = args.indexOf("--add-dir")) args.splice(i, 2);
      warnings.push(`kimi-cli: this version does not know --add-dir; retried without it (not granted by the CLI: ${(opts.addDirs ?? []).join(", ")})`);
      r = driverSpawnSync("kimi", args, spawnOpts);
    }
    // A build without `--session`, on the same proof: the run goes on, and
    // its id is only what its own output names.
    if (args.includes("--session") && argvRejectedFlag(r, "--session")) {
      args.splice(args.indexOf("--session"), 2);
      warnings.push("kimi-cli: this version does not know --session; retried without it (the session id is only what kimi reports)");
      sid = null;
      r = driverSpawnSync("kimi", args, spawnOpts);
    }
    // A build without stream-json output, on the same proof.
    if (argvRejectedFlag(r, "--output-format")) {
      const i = args.indexOf("--output-format");
      r = driverSpawnSync("kimi", [...args.slice(0, i), ...args.slice(i + 2)], spawnOpts);
    }
  } finally {
    removeTmpFiles(delivery.tmpFiles);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();
  const rawStdout = (r.stdout || "").trim();

  // stream-json = one message per line: "an Assistant message; when the model
  // calls a tool, an Assistant message with `tool_calls` is emitted first,
  // followed by the corresponding Tool message, then subsequent Assistant
  // messages" (kimi-command reference, audited 2026-10-11). Only assistant
  // messages make the result: a Tool message carries the tool's output (file
  // dumps, command output), which used to land in the worker's result. The
  // answer is the last assistant message without tool_calls (else the last
  // assistant text). Lines with no role keep the older event reading; if the
  // output isn't NDJSON (plain-text fallback path) keep the whole stdout.
  const roleOf = (j: any): string | null =>
    typeof j?.role === "string" ? j.role : typeof j?.message?.role === "string" ? j.message.role : null;
  const textOf = (content: unknown): string => typeof content === "string" ? content
    : Array.isArray(content) ? content.map((part: any) => typeof part === "string" ? part
      : (part?.type === undefined || part?.type === "text") && typeof part?.text === "string" ? part.text : "").join("")
    : "";
  let sessionId: string | null = sid;
  let assistant = "";
  let sawRole = false;
  let lastAssistant = "";
  let finalAssistant = "";
  let sawJson = false;
  let streamError: string | null = null;
  let costUsd: number | null = null;
  for (const line of rawStdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j = JSON.parse(t);
      sawJson = true;
      sessionId = j.session_id || j.sessionId || j.conversation_id || j?.session?.id || sessionId;
      // Failure contract: an `error` event marks failure; a terminal `result`
      // event is authoritative (is_error true = fail; false clears earlier
      // error events — internal retry succeeded).
      if (j.type === "error") {
        streamError = envelopeErrorMessage(j.message ?? j.error ?? j) || "kimi stream error event";
      } else if (j.type === "result") {
        if (j.is_error === true) streamError = envelopeErrorMessage(j.error ?? j.result) || "kimi returned is_error";
        else if (j.is_error === false) streamError = null;
        if (typeof j.total_cost_usd === "number" && Number.isFinite(j.total_cost_usd)) costUsd = j.total_cost_usd;
      }
      const role = roleOf(j);
      if (role !== null) {
        sawRole = true;
        if (role === "assistant") {
          const message = typeof j.role === "string" ? j : j.message;
          const text = textOf(message?.content);
          if (text.trim()) {
            lastAssistant = text;
            if (!(Array.isArray(message?.tool_calls) && message.tool_calls.length)) finalAssistant = text;
          }
        }
        continue;
      }
      const piece = typeof j.text === "string" ? j.text
        : typeof j.content === "string" ? j.content
        : typeof j.response === "string" ? j.response
        : typeof j.message === "string" ? j.message
        : typeof j?.delta?.text === "string" ? j.delta.text
        : typeof j?.message?.content === "string" ? j.message.content
        : "";
      if (piece) assistant += piece;
    } catch { /* not a json line */ }
  }
  const result = sawRole ? (finalAssistant || lastAssistant).trim()
    : (sawJson && assistant) ? assistant.trim() : rawStdout;

  const ok = exitCode === 0 && streamError === null;
  return {
    ok, runtime: "kimi-cli", sessionId, result,
    ...(warnings.length ? { warnings } : {}),
    costUsd, ...(costUsd === null ? { costUnavailable: true } : {}),
    exitCode, stderr, durationMs,
    error: ok ? undefined : (streamError || salientError(stderr, "kimi failed")),
  };
}

// Grok Build CLI (`grok`, xAI). Agentic coding + native media gen (image/i2v).
// Two auth rails: (A) `grok` subscription login ($0 marginal, same rail the
// grok-studio-nirvana squad uses) or (B) xAI API via XAI_API_KEY (pay-per-token).
// Model comes ONLY from the cascade entry (`grok-cli:<model>`) — engine stays
// model-agnostic. Cost comes from the JSON itself (`total_cost_usd`) when the
// build reports it; on the subscription rail it may come absent/zero →
// costUnavailable when absent.
//
// Prompt delivery: native `--prompt-file <PATH>` ("Single-turn prompt from a
// file", verified `grok --help` 2026-08-06) — lossless at any prompt size.
// `--always-approve` auto-approves tool executions (without it a headless run
// hangs waiting for approval) — it is the DOCUMENTED flag; `--yolo` is only a
// hidden alias that vanishes without notice between builds. `--output-format
// json` returns a single object (real keys: text/sessionId/total_cost_usd).
// Old builds may lack `--output-format` (retry without it) or even
// `--prompt-file` (retry with -p argv — small prompts only at that point).
//
// Folder trust (grok 1.0.x): project AGENTS.md, project skills under
// `.agents/skills`, project hooks and project MCP load only in a trusted
// folder, and "headless startup with these sources requires `--trust` or a
// prior grant" (~/.grok/docs/user-guide/22-permissions-and-safety.md, 1.0.44).
// A run folder is new on every dispatch, so the autonomous path passes the
// hidden `--trust` (parsed by 1.0.44: `grok --trust --version`); `--safe`
// leaves trust to the user. A build that does not know the flag rejects it
// while parsing argv, before any model call, so that one error is retried
// without it.
//
// Resume: `-r <id>` continues the session (`grok --help`, 1.0.44: "-r,
// --resume [<SESSION_ID_OR_TITLE>]"); without it a revise started a fresh
// conversation.
/** clap's exit code for a usage error (grok 1.0.44: an unknown flag exits 2). */
const GROK_USAGE_EXIT = 2;

function runGrok(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  let sid: string | null = opts.sessionId || randomUUID();
  workerStarts(opts, sid);
  const merged = withPreamble(opts);
  const promptFile = writePromptFile(merged);
  let withTrust = opts.yolo !== false;
  // A fresh run takes the id the engine chose: `-s, --session-id <uuid>` "Use
  // a specific session UUID for a new conversation" (`grok --help`, 1.0.52).
  let withSessionId = !opts.sessionId;
  const buildArgs = (delivery: string[], withFormat: boolean): string[] => {
    const a = [...delivery, ...(withFormat ? ["--output-format", "json"] : []), "--cwd", opts.cwd];
    if (opts.sessionId) a.push("-r", opts.sessionId);
    else if (withSessionId) a.push("--session-id", sid!);
    if (opts.yolo !== false) a.push("--always-approve");
    if (withTrust) a.push("--trust");
    const gkModel = opts.model ?? resolveSystemModel("grok-cli");
    if (gkModel) a.push("-m", gkModel);
    return a;
  };

  const spawnOpts = {
    cwd: opts.cwd,
    encoding: "utf8" as const,
    ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
    maxBuffer: 64 * 1024 * 1024,
  };
  // A retry runs only on proof the flag was refused while parsing argv: grok
  // parses with clap, which exits 2 on a usage error (`error: unexpected
  // argument '--x' found`, grok 1.0.44) before any model call; a turn that
  // failed exits 1, 130 or 143 and was paid for. argvRejectedFlag also wants
  // the flag named and no JSON on stdout.
  const rejected = (res: SpawnSyncReturns<string>, flag: string): boolean => argvRejectedFlag(res, flag, GROK_USAGE_EXIT);
  let r!: SpawnSyncReturns<string>;
  try {
    let delivery = ["--prompt-file", promptFile];
    r = driverSpawnSync("grok", buildArgs(delivery, true), spawnOpts);
    if (withTrust && rejected(r, "--trust")) {
      withTrust = false;
      r = driverSpawnSync("grok", buildArgs(delivery, true), spawnOpts);
    }
    if (withSessionId && rejected(r, "--session-id")) {
      withSessionId = false;
      sid = null;
      r = driverSpawnSync("grok", buildArgs(delivery, true), spawnOpts);
    }
    if (rejected(r, "--prompt-file")) {
      // Very old build without --prompt-file → argv fallback (ARG_MAX-unsafe
      // above MAX_ARGV_PROMPT_BYTES, but the flagless build leaves no choice).
      delivery = ["-p", merged];
      r = driverSpawnSync("grok", buildArgs(delivery, true), spawnOpts);
    }
    if (rejected(r, "--output-format")) {
      r = driverSpawnSync("grok", buildArgs(delivery, false), spawnOpts);
    }
  } finally {
    removeTmpFiles([promptFile]);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();
  const rawStdout = (r.stdout || "").trim();

  // --output-format json = single object; parse defensively (schema varies by
  // build), else keep the whole stdout (plain-text fallback path).
  let sessionId: string | null = sid;
  let result = rawStdout;
  let costUsd: number | null = null;
  let envelopeError: string | null = null;
  try {
    const j = JSON.parse(rawStdout);
    sessionId = j.session_id || j.sessionId || j.conversation_id || j?.session?.id || sid;
    if (typeof j.response === "string") result = j.response;
    else if (typeof j.result === "string") result = j.result;
    else if (typeof j.output === "string") result = j.output;
    else if (typeof j.text === "string") result = j.text;
    // Failure contract: is_error / error in the envelope = failed run.
    if (j.is_error === true) envelopeError = envelopeErrorMessage(j.error) || "grok returned is_error";
    else if (j.error != null) envelopeError = envelopeErrorMessage(j.error);
    // grok's failure envelope (1.0.44): `{"type":"error","message":"..."}`,
    // with neither field above. Its message is the error, not stderr's noise.
    else if (j.type === "error") envelopeError = envelopeErrorMessage(j.message ?? j) || "grok reported an error";
    const cost = j.total_cost_usd ?? j.totalCostUsd ?? j.cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost)) costUsd = cost;
  } catch { /* plain text — keep stdout */ }

  const ok = exitCode === 0 && envelopeError === null;
  return {
    ok, runtime: "grok-cli", sessionId, result,
    ...noDirGrantWarning("grok-cli", opts.addDirs),
    costUsd, ...(costUsd === null ? { costUnavailable: true } : {}),
    exitCode, stderr, durationMs,
    error: ok ? undefined : (envelopeError || salientError(stderr, "grok failed")),
  };
}

// Pi Coding Agent (`pi`, Earendil — pi.dev). Minimalist multi-provider
// harness: ONE runtime gives access to 15+ providers (Anthropic, OpenAI,
// Google, Bedrock, Groq, xAI, OpenRouter…) AND to LOCAL MODELS (Ollama,
// llama.cpp, LM Studio, vLLM — custom providers in ~/.pi/agent/models.json).
// Model and provider come ONLY from the LLM_CASCADE `pi:<model>@<provider>`
// entry — never hardcoded; the @provider becomes the native `--provider`
// (pi is, with codex, the only runtime that truly honors providerHint).
//
// Headless (VERIFIED against `pi 0.82.1` on 2026-07-28): `pi -p --mode json
// "<prompt>"` — JSONL event stream on stdout: header {"type":"session","id":
// "<uuid>", ...} and the assistant text in `message_end` events with
// message.content = [{type:"text",text}]. Deterministic session via
// `--session-id <uuid>` ("exact project session ID, creating it if missing")
// — we generate the id on the 1st run and `nrv
// revise` resumes with the SAME id. `--append-system-prompt` exists (the
// directive goes as a REAL system prompt, not folded into the user prompt).
//
// Prompt delivery: `pi --help` (audited 2026-08-06) documents no stdin, but
// `pi [options] [@files...] [messages...]` — @file attachments are native.
// Small prompts stay argv; above MAX_ARGV_PROMPT_BYTES the prompt rides an
// attached temp file plus a short pointer message.
//
// Confirmed QUIRK: pi exits with EXIT 0 even when the provider fails — the
// error comes in the stream (message.stopReason === "error" +
// message.errorMessage, e.g. 403 "used all available credits"). ok/error come
// from the STREAM, not just the exit code. Real cost comes in
// message.usage.cost.total (summed per assistant turn).
//
// No permission popups by design; `-a/--approve` trusts the project's LOCAL
// FILES (extensions/settings — without a TTY there is no way to answer the
// trust prompt) and `--safe` uses `-na/--no-approve`. Old builds without
// `--mode` → retry in plain print mode `-p` (text on stdout).
function runPi(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  const sid = opts.sessionId || randomUUID();
  workerStarts(opts, sid);
  const flags: string[] = ["--session-id", sid];
  if (opts.appendSystemPrompt) flags.push("--append-system-prompt", opts.appendSystemPrompt);
  const piModel = opts.model ?? resolveSystemModel("pi");
  if (piModel) flags.push("--model", piModel);
  // `--provider` travels only WITH `--model`: since pi 1.0.0 "--provider
  // without --model now fails with an error" (CHANGELOG, issue #10236), where
  // 0.8x ignored it. Alone, it is dropped and pi uses its configured default.
  const droppedProvider = !!opts.providerHint && !piModel;
  if (opts.providerHint && piModel) flags.push("--provider", opts.providerHint);
  flags.push(opts.yolo === false ? "--no-approve" : "--approve");
  // The prompt goes after `--`: a brief that starts with `-` or `---` (YAML
  // front matter, a bullet) is otherwise parsed as an option (`pi --help`:
  // `pi -p -- "- Summarize"`). `@file` attachments still work after it
  // (verified in pi 0.84.3 dist/cli/args.js).
  flags.push("--");

  let promptArgs: string[] = [opts.prompt];
  let tmpFiles: string[] | undefined;
  if (Buffer.byteLength(opts.prompt, "utf8") > MAX_ARGV_PROMPT_BYTES) {
    const f = writePromptFile(opts.prompt);
    tmpFiles = [f];
    promptArgs = [`@${f}`, "The attached file contains the complete task prompt. Execute every instruction in it exactly as if its contents had been sent as this message."];
  }

  const spawnOpts = {
    cwd: opts.cwd,
    encoding: "utf8" as const,
    ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
    maxBuffer: 64 * 1024 * 1024,
  };
  let r!: SpawnSyncReturns<string>;
  try {
    r = driverSpawnSync("pi", ["-p", "--mode", "json", ...flags, ...promptArgs], spawnOpts);
    if ((r.status ?? 1) !== 0 && /--mode|unknown|unrecognized|invalid (option|flag|argument)/i.test(r.stderr || "")) {
      r = driverSpawnSync("pi", ["-p", ...flags, ...promptArgs], spawnOpts);
    }
  } finally {
    removeTmpFiles(tmpFiles);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();
  const rawStdout = (r.stdout || "").trim();

  // JSONL events: session id from the header, LAST assistant text from the
  // message_end events (the final answer), stream error and summed cost. If
  // stdout is not JSONL (print-mode fallback), keep the whole stdout as result.
  let sessionId: string | null = sid;
  let assistant = "";
  let sawJson = false;
  let costUsd: number | null = null;
  let streamError: string | null = null;
  for (const line of rawStdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j = JSON.parse(t);
      sawJson = true;
      if (j.type === "session") { sessionId = j.id || j.session_id || sessionId; continue; }
      const msg = j.message;
      if (j.type === "message_end" && msg && msg.role === "assistant") {
        let text = "";
        if (typeof msg.content === "string") text = msg.content;
        else if (Array.isArray(msg.content)) {
          text = msg.content
            .map((b: any) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : ""))
            .join("");
        }
        if (text.trim()) assistant = text; // last assistant wins
        // Exit 0 does not mean success: the provider error comes in the turn
        // itself. A later successful turn (pi-internal retry) clears the error.
        if (msg.stopReason === "error" || typeof msg.errorMessage === "string") {
          streamError = msg.errorMessage || "pi assistant turn ended with stopReason=error";
        } else {
          streamError = null;
        }
        const cost = msg?.usage?.cost?.total;
        if (typeof cost === "number" && Number.isFinite(cost)) costUsd = (costUsd ?? 0) + cost;
      }
    } catch { /* not a json line */ }
  }
  const result = (sawJson && assistant) ? assistant.trim() : rawStdout;
  const ok = exitCode === 0 && streamError === null;

  const piWarnings = [
    ...(((noDirGrantWarning("pi", opts.addDirs) as { warnings?: string[] }).warnings) ?? []),
    ...(droppedProvider ? [`pi: --provider ${opts.providerHint} needs --model (pi 1.0.0 rejects it alone); not passed, pi used its configured provider`] : []),
  ];
  return {
    ok, runtime: "pi", sessionId, result,
    ...(piWarnings.length ? { warnings: piWarnings } : {}),
    costUsd, ...(costUsd === null ? { costUnavailable: true } : {}),
    exitCode, stderr, durationMs,
    error: ok ? undefined : (streamError || salientError(stderr, "pi failed")),
  };
}

// qwen-code (`qwen`) — gemini-cli fork; stdin + `-p` follow the parent CLI's
// documented semantics ("-p ... appended to input on stdin"). Binary not
// auditable here, so flags stay minimal; unrecognized approval-mode flags
// retry without them. No session flags until verified → sessionId null (no
// resume). No native USD figure → costUnavailable.
function runQwen(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  let args = ["-p", ""];
  const qwModel = opts.model ?? resolveSystemModel("qwen-code");
  if (qwModel) args.push("--model", qwModel);
  // qwen-code is a gemini-cli fork and takes the same workspace-grant flag; a
  // build that does not know it is retried without it below.
  for (const d of opts.addDirs ?? []) args.push("--include-directories", d);
  if (opts.yolo !== false) args.push("--approval-mode", "yolo");

  const spawnOpts = {
    cwd: opts.cwd,
    input: withPreamble(opts),
    encoding: "utf8" as const,
    ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
    maxBuffer: 64 * 1024 * 1024,
  };
  let r = driverSpawnSync("qwen", args, spawnOpts);
  if ((r.status ?? 1) !== 0 && /include[- ]directories/i.test(r.stderr || "")) {
    args = args.filter((a, i, arr) => a !== "--include-directories" && arr[i - 1] !== "--include-directories");
    r = driverSpawnSync("qwen", args, spawnOpts);
  }
  if ((r.status ?? 1) !== 0 && /approval[- ]mode|unknown|unrecognized|invalid (option|flag|argument)/i.test(r.stderr || "")) {
    const i = args.indexOf("--approval-mode");
    if (i >= 0) r = driverSpawnSync("qwen", [...args.slice(0, i), ...args.slice(i + 2)], spawnOpts);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();
  const rawStdout = (r.stdout || "").trim();

  // Plain text by default; if the fork emits a gemini-style JSON envelope,
  // honor its `error` field (failure contract).
  let envelopeError: string | null = null;
  try {
    const j = JSON.parse(rawStdout);
    if (j && typeof j === "object" && j.error != null) envelopeError = envelopeErrorMessage(j.error);
  } catch { /* plain text */ }

  const ok = exitCode === 0 && envelopeError === null;
  return {
    ok, runtime: "qwen-code", sessionId: null, result: rawStdout,
    costUsd: null, costUnavailable: true, exitCode, stderr, durationMs,
    error: ok ? undefined : (envelopeError || salientError(stderr, "qwen failed")),
  };
}

// opencode (`opencode run <message>`) — no stdin channel or machine envelope
// verified (binary not auditable here): argv for small prompts, temp-file
// bootstrap above MAX_ARGV_PROMPT_BYTES; exit code is the only failure
// signal. No session capture, no native USD figure → costUnavailable.
//
// Autonomy: `opencode run --auto` "Auto-approve[s] permissions that are not
// explicitly denied" (opencode.ai/docs/cli, audited 2026-10-11), the bypass
// every other adapter passes by default; `--safe` (yolo false) leaves the
// user's own permission config in charge. Since 2.4.4 `--auto` rejects a
// request whose policy marks it `metadata.required` (a managed policy, or a
// shell deny policy) instead of approving it. With no default model
// configured, 2.4.5 runs `opencode run` on the model of the user's most recent
// session; the driver passes no `-m`.
function runOpencode(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  const delivery = argvOrPromptFile(withPreamble(opts), (p) => ["run", p, ...(opts.yolo !== false ? ["--auto"] : [])]);

  let r!: SpawnSyncReturns<string>;
  try {
    r = driverSpawnSync("opencode", delivery.args, {
      cwd: opts.cwd,
      encoding: "utf8",
      ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    removeTmpFiles(delivery.tmpFiles);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();

  return {
    ok: exitCode === 0, runtime: "opencode", sessionId: null,
    ...noDirGrantWarning("opencode", opts.addDirs),
    result: (r.stdout || "").trim(),
    costUsd: null, costUnavailable: true, exitCode, stderr, durationMs,
    error: exitCode === 0 ? undefined : salientError(stderr, "opencode failed"),
  };
}

// Muse Code (`muse`, Meta Superintelligence Labs). Headless, verified against
// muse 1.4.25 on 2026-12-06: `muse exec --json --prompt-file <f>` prints a
// JSONL event stream. Every event carries `stream: {kind: "session", id}`, the
// session id; `run.output.delta` events carry the model's text; `run.usage`
// the tokens; and one `run.terminal.<state>` event closes the run with
// `terminal` ("completed" on success) and `reason`.
//
// Sessions: `--session-id <uuid>` starts a session under the id the engine
// chose, and the same flag on a later run continues it (measured: the second
// run remembered the file the first one wrote). `nrv revise` resumes with it.
// An id muse no longer has starts a NEW session under it, silently; the
// stream tells the two apart, since `run.model.configured` says where the
// model came from: "startup" for a new session, "replay" for a continued one.
// A resume that reads "startup" is reported as lost (resumeLost).
//
// Autonomy: `--yolo` = "Disable approval and sandbox, trust this workspace
// (this run)", the bypass every other adapter passes. `--safe` keeps Muse's
// own defaults: the sandbox, and an AI judge that reviews each action that
// needs approval (`--approval-judge on`). An answer-only call gets no shell,
// no file writes and no web tools.
//
// Privacy: `--contributor-mode off` on every run. Contributor mode, on by
// default for subscriptions, lets Meta use the session to improve its models;
// a dispatched run carries the person's clients' work.
//
// Cost: Muse Code is paid by a subscription allowance, not per call, so there
// is no USD figure (costUnavailable); the tokens are reported in `usage`.
const MUSE_ALWAYS = ["--contributor-mode", "off", "--disable-request-user-input"];

/** What one `muse exec --json` stream says: the final text, the session, how
 *  the run ended and the tokens. The text is the LAST message the model wrote:
 *  muse's own terminal text joins every message of the run, and after an
 *  answer a reminder agent may send the model back to work (measured: the
 *  same answer twice in one terminal text). Each message is the output of one
 *  model task (`task_kind` "model.<provider>.response"), so a new one starts
 *  when such a task starts. */
export function museStreamResult(stdout: string): {
  text: string;
  sessionId: string | null;
  terminal: string | null;
  reason: string | null;
  sawJson: boolean;
  model: string | null;
  /** Where muse took the model from: "startup" (a new session), "replay" (a continued one). */
  modelSource: string | null;
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number } | null;
} {
  let sessionId: string | null = null;
  let terminal: string | null = null;
  let reason: string | null = null;
  let terminalText = "";
  let sawJson = false;
  let model: string | null = null;
  let modelSource: string | null = null;
  let usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number } | null = null;
  const modelTasks = new Set<string>();
  const messages: string[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let e: any;
    try { e = JSON.parse(t); } catch { continue; }
    sawJson = true;
    if (e?.stream?.kind === "session" && typeof e.stream.id === "string") sessionId = e.stream.id;
    const type = String(e?.payload_type ?? "");
    const p = e?.payload ?? {};
    if (type === "task.lifecycle.proposed" && /^model\./.test(String(p?.event?.task_kind ?? ""))) {
      modelTasks.add(String(p.task_id ?? p.event.task_id));
    } else if (type === "task.lifecycle.started" && modelTasks.has(String(p.task_id ?? p?.event?.task_id))) {
      messages.push("");
    } else if (type === "run.output.delta" && typeof p.text === "string") {
      if (!messages.length) messages.push("");
      messages[messages.length - 1] += p.text;
    } else if (type === "run.model.configured") {
      if (typeof p.model_id === "string") model = p.model_id;
      if (typeof p.source === "string") modelSource = p.source;
    } else if (type === "run.usage" && Array.isArray(p.models)) {
      usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
      for (const m of p.models) {
        usage.inputTokens += Number(m?.input_tokens) || 0;
        usage.cachedInputTokens += Number(m?.cached_tokens) || 0;
        usage.outputTokens += Number(m?.output_tokens) || 0;
        usage.reasoningOutputTokens += Number(m?.reasoning_tokens) || 0;
      }
    } else if (type.startsWith("run.terminal.")) {
      terminal = typeof p.terminal === "string" ? p.terminal : type.slice("run.terminal.".length);
      reason = p.reason == null ? null : typeof p.reason === "string" ? p.reason : JSON.stringify(p.reason);
      if (typeof p.text === "string") terminalText = p.text;
    }
  }
  const last = [...messages].reverse().find((m) => m.trim());
  return { text: (last ?? terminalText).trim(), sessionId, terminal, reason, sawJson, model, modelSource, usage };
}

function runMuse(opts: RunHeadlessOpts): RunHeadlessResult {
  const started = Date.now();
  const sid = opts.sessionId || randomUUID();
  workerStarts(opts, sid);
  const promptFile = writePromptFile(withPreamble(opts));
  const args = ["exec", "--json", "--prompt-file", promptFile, "--session-id", sid, ...MUSE_ALWAYS];
  if (opts.noTools) args.push("--disable-shell", "--disable-write", "--disable-web-tools");
  else if (opts.yolo !== false) args.push("--yolo");
  const museModel = opts.model ?? resolveSystemModel("muse-code");
  if (museModel) args.push("--model", museModel);
  const museEffort = effortFor(opts, "muse-code");
  if (museEffort) args.push("--reasoning-effort", museEffort);
  if (opts.ephemeral && !opts.sessionId) args.push("--no-session-log");
  if (opts.outputSchema) args.push("--output-schema", opts.outputSchema);
  for (const img of opts.images ?? []) args.push("--image", img);
  if (opts.webSearch === "disabled" && !opts.noTools) args.push("--disable-web-tools");

  let r!: SpawnSyncReturns<string>;
  try {
    r = driverSpawnSync("muse", args, {
      cwd: opts.cwd,
      encoding: "utf8",
      ...(typeof opts.timeoutMs === "number" ? { timeout: opts.timeoutMs } : {}),
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    removeTmpFiles([promptFile]);
  }

  const durationMs = Date.now() - started;
  const exitCode = r.status ?? (r.signal ? 124 : 1);
  const stderr = (r.stderr || "").trim();
  const rawStdout = (r.stdout || "").trim();
  const stream = museStreamResult(rawStdout);

  // Exit 0 is not the verdict ("not a correctness guarantee", `muse exec
  // --help`): the terminal event is. A stream that never reached one ended
  // early (killed, or the CLI crashed) and delivered nothing reliable.
  let streamError: string | null = null;
  if (stream.sawJson && stream.terminal === null) streamError = "muse ended without finishing the run";
  else if (stream.terminal !== null && stream.terminal !== "completed") {
    streamError = `muse run ${stream.terminal}${stream.reason ? `: ${stream.reason}` : ""}`;
  }
  const ok = exitCode === 0 && streamError === null;
  const lost = !!opts.sessionId && stream.modelSource === "startup";
  const warnings = [
    ...(((noDirGrantWarning("muse-code", opts.addDirs) as { warnings?: string[] }).warnings) ?? []),
    ...(lost ? [`muse: resume failed: --session-id ${opts.sessionId} named no session muse still has; this run started a new session WITHOUT the previous context`] : []),
  ];
  return {
    ok, runtime: "muse-code", sessionId: stream.sessionId ?? sid,
    result: stream.sawJson ? stream.text : rawStdout,
    ...(warnings.length ? { warnings } : {}),
    ...(lost ? { resumeLost: true } : {}),
    costUsd: null, costUnavailable: true,
    ...(stream.model || museModel ? { model: (stream.model || museModel)! } : {}),
    ...(stream.usage ? { usage: { ...stream.usage, cacheWriteInputTokens: 0 } } : {}),
    exitCode, stderr, durationMs,
    error: ok ? undefined : (streamError || salientError(stderr, "muse failed")),
  };
}

/**
 * Runtimes whose CLI accepts a hard spend cap. Only claude-code takes
 * `--max-budget-usd`; the rest have no equivalent flag, so a cap handed to
 * them cannot bind the run itself.
 */
const BUDGET_CAPABLE: ReadonlySet<Runtime> = new Set<Runtime>(["claude-code"]);

/** One warning per (runtime, cap) per process — a team chain must not spam. */
const _warnedUncappable = new Set<string>();

/** The roles that make a deliverable; a runtime called for a piece ("exec") works as itself. */
const WORK_ROLES: ReadonlySet<string> = new Set<DispatchRole | "">(["business", "employee", "squad", "agent-x", "solo"]);

export function runHeadless(opts: RunHeadlessOpts): RunHeadlessResult {
  // WHO may dispatch WHAT. The owner's rule: a business employee may use a
  // squad to build its deliverable; a squad executes and never dispatches.
  // Checked before the depth ceiling because it is the sharper of the two — a
  // squad dispatched straight from the maestro sits at depth 1 with room
  // underneath, and depth alone would let it open another squad.
  if (!roleMayDispatch(opts.dispatchRole ?? null)) {
    const error = roleRefusalMessage(opts.dispatchRole ?? null);
    console.error(`[driver] ${error}`);
    try { loadAudit()?.emit?.("x_dispatch_role_refused", { role: currentRole(), target: opts.dispatchRole ?? null, runtime: opts.runtime }); }
    catch { /* audit is never the reason a refusal fails to happen */ }
    return { ok: false, runtime: opts.runtime, sessionId: null, result: "", costUsd: null, exitCode: null, stderr: error, durationMs: 0, error };
  }
  // A business or a squad may call another runtime, and only a call the quota
  // of its work has already counted: whatever else opens a raw runtime from
  // inside a worker (a squad activation's fixer, a script) stays refused.
  if (opts.dispatchRole === "exec" && callsAreCounted() && !opts.workCall) {
    const error = "dispatch refused: a running work calls another runtime only through nrv exec --piece, which counts it. Produce the deliverable yourself with the tools you have.";
    console.error(`[driver] ${error}`);
    try { loadAudit()?.emit?.("x_dispatch_role_refused", { role: currentRole(), target: "exec", runtime: opts.runtime, reason: "uncounted" }); }
    catch { /* audit is never the reason a refusal fails to happen */ }
    return { ok: false, runtime: opts.runtime, sessionId: null, result: "", costUsd: null, exitCode: null, stderr: error, durationMs: 0, error };
  }
  // Agents dispatching agents, bounded. The ceiling is read here because this
  // is the one funnel every dispatch of every runtime passes through, and a
  // refusal has to look like a failed run so callers already handle it.
  const maxDepth = maxDispatchDepth();
  if (!mayDispatch(maxDepth)) {
    const error = refusalMessage(maxDepth);
    console.error(`[driver] ${error}`);
    // Fire and forget through the driver own lazy accessor: a refusal must
    // happen whether or not the sibling skill can be loaded.
    try { loadAudit()?.emit?.("x_dispatch_depth_refused", { depth: currentDepth(), max_depth: maxDepth, runtime: opts.runtime }); }
    catch { /* audit is never the reason a refusal fails to happen */ }
    return { ok: false, runtime: opts.runtime, sessionId: null, result: "", costUsd: null, exitCode: null, stderr: error, durationMs: 0, error };
  }
  // The operator's switch outranks the caller: with the bypass disabled every
  // runner takes its restricted path, the same one `--safe` selects.
  if (!headlessSkipPermissions() && opts.yolo !== false) opts = { ...opts, yolo: false };
  // Restricted, a runtime reads only the folders it was granted: the one whose
  // arriving files started this work is one of them. Codex reads the whole disk
  // either way, and its grant would also let it write there.
  const arrivals = process.env[ARRIVALS_DIR_ENV];
  if (arrivals && path.isAbsolute(arrivals) && opts.yolo === false && !opts.noTools && opts.runtime !== "codex") opts = { ...opts, addDirs: [...(opts.addDirs ?? []), arrivals] };
  // A worker knows what the runtime it runs on makes: told here, where the
  // runtime is settled, since a cascade may have moved the work to another one.
  if (opts.appendSystemPrompt && !opts.noTools && WORK_ROLES.has(opts.dispatchRole ?? "")) {
    opts = { ...opts, appendSystemPrompt: `${opts.appendSystemPrompt}\n${ownToolsDirective(opts.runtime)}` };
  }
  // Who makes something can publish it as a claude.ai artifact, and is told when; a router, a planner and a judge cannot.
  const publishes = opts.runtime === "claude-code" && !opts.noTools && (opts.artifacts ?? (WORK_ROLES.has(opts.dispatchRole ?? "") || opts.dispatchRole === "exec"));
  opts = { ...opts, artifacts: publishes, ...(publishes ? { appendSystemPrompt: [opts.appendSystemPrompt, CLAUDE_ARTIFACTS].filter(Boolean).join("\n") } : {}) };
  // A budget cap the runtime cannot enforce is worse than no cap: the caller
  // believes the run is bounded. The contract calls the cap HARD, so say
  // plainly when it is not being applied. The caller-side accumulator
  // (spend-tracker, consulted by the cascade between runs) still bounds
  // multi-run flows; this is about THIS run's own ceiling.
  if (typeof opts.maxBudgetUsd === "number" && !BUDGET_CAPABLE.has(opts.runtime)) {
    const key = `${opts.runtime}:${opts.maxBudgetUsd}`;
    if (!_warnedUncappable.has(key)) {
      _warnedUncappable.add(key);
      console.error(
        `[driver] WARNING: a ceiling of $${opts.maxBudgetUsd} was requested, but runtime '${opts.runtime}' does not accept a spend limit; ` +
        `this run is NOT limited. Only claude-code applies the ceiling in its own CLI. ` +
        `Across runs, the LLM_CASCADE spend accumulator still applies.`,
      );
    }
  }
  // A worker that may call other runtimes carries its own id, so the calls it
  // leaves running when it ends are ended with it.
  const worker = opts.workspace && (opts.dispatchRole === "solo" || opts.dispatchRole === "squad") ? randomUUID() : null;
  if (worker) opts = { ...opts, env: { ...(opts.env ?? {}), NIRVANA_WORKER_ID: worker } };
  // The pictures a worker takes of its own page (nrv look) go with its run.
  const looks = WORK_ROLES.has(opts.dispatchRole ?? "") && !opts.noTools ? path.join(os.tmpdir(), `nrv-look-${randomUUID()}`) : null;
  if (looks) opts = { ...opts, env: { ...(opts.env ?? {}), NIRVANA_LOOK_DIR: looks } };
  // Ledgered runs get the heartbeat sidecar + the 7-day wall-clock backstop;
  // unledgered calls are byte-for-byte the historical behavior.
  try {
    if (opts.ledger?.runId) return runWithLedgerHeartbeat(opts, dispatchToRunner);
    return dispatchToRunner(opts);
  } finally {
    if (worker) endCallsOfWorker(worker);
    if (looks) try { fs.rmSync(looks, { recursive: true, force: true }); } catch { /* the system empties its temporary folder */ }
  }
}

/** End what a worker's calls still run when its own run is over. Lazy, like the
 *  rest of the harness the driver reaches: without it there were no calls. */
function endCallsOfWorker(worker: string): void {
  try {
    const { endRunningCalls } = require(path.join(import.meta.dir, "..", "..", "harness", "lib", "runtime-calls.ts")) as typeof import("../../harness/lib/runtime-calls.ts");
    const ended = endRunningCalls({ worker }, "the worker that asked for it ended first");
    if (ended) console.error(`[driver] ended ${ended} call(s) to another runtime the worker left running`);
  } catch (e) { console.error(`[driver] the worker's calls to other runtimes could not be checked: ${(e as Error)?.message ?? e}`); }
}

function dispatchToRunner(opts: RunHeadlessOpts): RunHeadlessResult {
  // Said once per runtime, here rather than in each adapter: only some
  // runtimes take an effort (takesEffort), and a brief that asked for one on
  // any other runtime must not look as though it was obeyed.
  warnEffortUnsupported(opts, opts.runtime);
  const previousSpawnAs = spawnAsRuntime;
  const previousSpawnRole = spawnAsRole;
  const previousExtraEnv = spawnExtraEnv;
  spawnAsRuntime = opts.runtime;
  spawnAsRole = opts.dispatchRole ?? null;
  // An answer-only child (the routers) is marked, so the hooks a runtime runs
  // around it (Nirvana's own agy PreInvocation hook) can step aside; the depth
  // variable already marks every dispatched child.
  const extraEnv = { ...(opts.env ?? {}), ...(opts.noTools ? { [ANSWER_ONLY_ENV]: "1" } : {}) };
  spawnExtraEnv = Object.keys(extraEnv).length ? extraEnv : null;
  try {
    return dispatchToRunnerInner(opts);
  } finally {
    spawnAsRuntime = previousSpawnAs;
    spawnAsRole = previousSpawnRole;
    spawnExtraEnv = previousExtraEnv;
  }
}

// ── session homes and continuation ────────────────────────────────────────
//
// A runtime keeps a session under the folder it was started in (claude under
// `projects/<cwd>`, pi and kimi per project), and resumes it only from there.
// Every resume in this process therefore runs where its session was made,
// whatever folder the caller computed for it: a correction round of a run
// that continued an earlier project's session must not move to the new run's
// folder and lose it.

/** Session id → the folder it was started in, for the sessions of this process. */
const sessionHomes = new Map<string, string>();

/** The folder a session of this process was started in, or null. */
export function sessionHome(sessionId: string | null | undefined): string | null {
  return sessionId ? sessionHomes.get(sessionId) ?? null : null;
}

/** An earlier project's session the next worker of this dispatch continues
 *  (`nrv dispatch --continue-from <project>`). */
export interface SessionContinuation {
  sessionId: string;
  /** The runtime that owns the session: only a worker on it can continue it. */
  runtime: Runtime;
  /** The folder the session was started in. */
  workspace: string | null;
  /** The project the session belongs to, for the audit. */
  fromProject: string;
  /** What the worker is told in place of its prompt, when the session holds the brief already (work that was paused). */
  prompt?: string;
  /** What goes before the prompt when the session turns out to be gone and the worker starts fresh. */
  freshNote?: string;
}

/** A worker as it starts: its AI program, its session (null while the program has not named it) and which one it is. */
export interface WorkerSession { runtime: Runtime; sessionId: string | null; cwd: string; worker: number }
let workerListener: ((s: WorkerSession) => void) | null = null;
let workersStarted = 0;
let noteForNextWorker: string | null = null;

/** Told each worker's session as it starts, so a run stopped midway can be taken up in it (live-session.ts). */
export function onWorkerSession(listener: ((s: WorkerSession) => void) | null): void {
  workerListener = listener;
  workersStarted = 0;
}
/** Goes before the prompt of the next worker of this process; consumed once. */
export function tellNextWorker(note: string | null): void {
  noteForNextWorker = note;
}
const isWorker = (opts: RunHeadlessOpts): boolean => !!opts.dispatchRole && WORKER_ROLES.has(opts.dispatchRole) && !opts.noTools;
function workerStarts(opts: RunHeadlessOpts, sessionId: string | null): void {
  if (!workerListener || !isWorker(opts)) return;
  try { workerListener({ runtime: opts.runtime, sessionId, cwd: opts.cwd, worker: Math.max(1, workersStarted) }); } catch { /* never decides a run */ }
}

let pendingContinuation: SessionContinuation | null = null;
const WORKER_ROLES = new Set<string>(["solo", "squad", "agent-x"]);

/** Hands an earlier session to the next worker this process runs (a business's
 *  solo worker, a squad, agent-x) on the same runtime. Consumed once; null
 *  clears it. A judge, a router or a reviewer never takes it. */
export function continueSessionOnNextWorker(c: SessionContinuation | null): void {
  pendingContinuation = c;
}

function dispatchToRunnerInner(requested: RunHeadlessOpts): RunHeadlessResult {
  let req = requested;
  let continuation: SessionContinuation | null = null;
  // A correction resumes the session of the worker before it: only a new session is another worker.
  if (isWorker(req) && !req.sessionId) workersStarted++;
  if (noteForNextWorker && isWorker(req) && !req.sessionId) {
    req = { ...req, prompt: `${noteForNextWorker}\n\n${req.prompt}` };
    noteForNextWorker = null;
  }
  if (pendingContinuation && !req.sessionId && !req.noTools && req.runtime === pendingContinuation.runtime
      && req.dispatchRole && WORKER_ROLES.has(req.dispatchRole)) {
    continuation = pendingContinuation;
    pendingContinuation = null;
    if (continuation.workspace) sessionHomes.set(continuation.sessionId, continuation.workspace);
    req = { ...req, sessionId: continuation.sessionId, ...(continuation.prompt ? { prompt: continuation.prompt } : {}) };
  }
  const home = sessionHome(req.sessionId);
  if (home && req.workspace !== home) req = { ...req, workspace: home };
  let result = runInWorkspace(req);
  if (continuation) {
    const missing = !result.ok && looksLikeMissingSession([result.error, result.stderr].filter(Boolean).join("\n"));
    try {
      loadAudit()?.emit?.(missing ? "x_continue_fresh_session" : "x_session_continued", {
        from_project: continuation.fromProject, runtime: req.runtime, session_id: continuation.sessionId,
        ...(missing ? { reason: "resume_failed", error: String(result.error || result.stderr || "").slice(0, 300) } : { result_session_id: result.sessionId }),
      });
    } catch { /* audit never decides a run */ }
    // The session is gone (pruned, deleted): the worker runs fresh, in its own
    // run folder, with the brief it was given. Said in the warnings and the audit.
    if (missing) {
      result = runInWorkspace(continuation.freshNote ? { ...requested, prompt: `${continuation.freshNote}\n\n${requested.prompt}` } : requested);
      result = { ...result, warnings: [...(result.warnings ?? []), `continue-from ${continuation.fromProject}: session ${continuation.sessionId} could not be resumed; this run started a fresh session`] };
    }
  }
  return result;
}

function runInWorkspace(requested: RunHeadlessOpts): RunHeadlessResult {
  // A worker with a workspace starts in its own run folder, fenced off from
  // the runs beside it (run-workspace.ts). Done here, once, so every runtime
  // and the Orca transport below get the same cwd and the same fence.
  const { opts, cleanup } = confineToWorkspace(requested);
  const previousWorkspace = spawnInWorkspace;
  spawnInWorkspace = opts.workspace ? opts.cwd : null;
  try {
    const result = runConfined(opts);
    // Where this session lives: a later resume in this process runs there.
    if (result.sessionId && opts.workspace && !sessionHomes.has(result.sessionId)) sessionHomes.set(result.sessionId, opts.cwd);
    return result;
  } finally {
    spawnInWorkspace = previousWorkspace;
    cleanup();
    // The member the worker worked as ends with it, whichever run this was:
    // the first, a correction that resumed it, or a Gauntlet candidate.
    endSeat(requested.workspace);
  }
}

function runConfined(opts: RunHeadlessOpts): RunHeadlessResult {
  // Inside Orca (host.orca, host.orca_workers) the dispatch runs as a visible
  // worker terminal; null means the transport does not apply or could not
  // start, and the headless child below runs exactly as everywhere else.
  workerStarts(opts, opts.sessionId ?? null);
  const viaOrca = runOrcaWorker(opts);
  if (viaOrca) return viaOrca;
  switch (opts.runtime) {
    case "claude-code":
      return runClaudeCode(opts);
    case "codex":
      return runCodex(opts);
    case "antigravity-cli":
      return runAntigravity(opts);
    case "kimi-cli":
      return runKimi(opts);
    case "grok-cli":
      return runGrok(opts);
    case "pi":
      return runPi(opts);
    case "qwen-code":
      return runQwen(opts);
    case "opencode":
      return runOpencode(opts);
    case "muse-code":
      return runMuse(opts);
    default: {
      const retired = retiredRuntimeMessage(opts.runtime);
      const known = "claude-code | codex | antigravity-cli | kimi-cli | grok-cli | pi | qwen-code | opencode | muse-code";
      return {
        ok: false, runtime: opts.runtime, sessionId: null, result: "", costUsd: null, costUnavailable: true,
        exitCode: 2, stderr: "", durationMs: 0,
        error: retired ? `${retired} (${known}).` : `unknown runtime '${opts.runtime}'. Use ${known}.`,
      };
    }
  }
}

/** The runtime roster, from the single source of truth. `RUNTIMES` used to be
 * reachable only through the __testables seam, so consumers that needed the
 * list (nrv doctor) grew hardcoded copies — the doctor's had 3 of the 9, and
 * grok/pi/agy/kimi/qwen/opencode never appeared in its report on any OS.
 * Derive from here; a 10th adapter then shows up everywhere automatically. */
export function listRuntimes(): { name: Runtime; cli: string }[] {
  return RUNTIMES.map((r) => ({ name: r.name as Runtime, cli: r.cli }));
}

// Mirrors RUNTIMES above. Kept as a literal Record<Runtime, string> ON PURPOSE:
// the exhaustive key type makes adding a Runtime member a compile error here,
// which a derived Object.fromEntries would silently satisfy. The mirror is
// drift-proofed by doctor-runtimes.test.ts instead.
const RUNTIME_BINS: Record<Runtime, string> = {
  "claude-code": "claude",
  "codex": "codex",
  "antigravity-cli": "agy",
  "kimi-cli": "kimi",
  "grok-cli": "grok",
  "pi": "pi",
  "qwen-code": "qwen",
  "opencode": "opencode",
  "muse-code": "muse",
};

/** True if the runtime's CLI binary is on PATH. Cross-platform: uses `where`
 * on Windows, `which` elsewhere. */
export function runtimeAvailable(runtime: Runtime): boolean {
  // An unknown name is NOT installed, and neither is a retired one (gemini-cli):
  // a typo or an old config must never pass an availability gate.
  const bin = Object.prototype.hasOwnProperty.call(RUNTIME_BINS, runtime) ? RUNTIME_BINS[runtime] : undefined;
  if (!bin) return false;
  return whichSync(bin) !== null;
}

/**
 * How the multi-line system directive reaches `claude`, per start path.
 *
 * When a `.cmd`/`.bat` runtime cannot be read as a launcher, it is still started through the
 * command interpreter (resolveExecutable), and cmd.exe ends the command line at the first
 * CR/LF of an argument however it is quoted: quoteForCmd cannot help, because the limit is
 * the parser and not the escaping. The directive is the one argument here that spans lines,
 * so under a shell it travels as `--append-system-prompt-file <temp file>` and the command
 * line stays single-line. Without a shell it stays inline, exactly as before.
 *
 * resolveExecutable now spawns the pair a readable shim names, so the shell branch is the
 * exception rather than the rule. This stays as the defense for whatever falls into it.
 */
/** The settings an answer-only claude call starts with: hooks off, nothing
 * else touched. Inline JSON on a direct spawn; under a shell (Windows `.cmd`
 * shims) the quotes would not survive cmd.exe, so the JSON goes in a temp file
 * the caller removes, as the directive does. */
export const CLAUDE_LEAN_SETTINGS = JSON.stringify({ disableAllHooks: true });

export function claudeLeanSettingsArg(shell: boolean): { value: string; tmpFiles: string[] } {
  if (!shell) return { value: CLAUDE_LEAN_SETTINGS, tmpFiles: [] };
  const f = path.join(os.tmpdir(), `nrv-lean-settings-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, CLAUDE_LEAN_SETTINGS, "utf8");
  return { value: f, tmpFiles: [f] };
}

export function claudeDirectiveArgs(directive: string, shell: boolean): { args: string[]; tmpFiles?: string[] } {
  if (!directive) return { args: [] };
  if (!shell) return { args: ["--append-system-prompt", directive] };
  const file = writePromptFile(directive, "nrv-directive");
  return { args: ["--append-system-prompt-file", file], tmpFiles: [file] };
}

/** TEST-ONLY seams. Not part of the public driver contract. */
export const __testables = {
  RUNTIMES,
  clampPersona,
  argvOrPromptFile,
  promptFileBootstrap,
  envelopeErrorMessage,
  TMP_FILE_PREFIXES,
  withCallOpts,
  /** Stands in for the `agy --help` probe (null: probe again). */
  setAgyTakesEffort: (value: boolean | null) => { agyEffortFlag = value; },
};

if (import.meta.main) {
  const host = detectHost();
  if (!host) { console.log("no-host-detected"); process.exit(0); }
  console.log(JSON.stringify({ host: host.name, cli: host.cli }, null, 2));
}
