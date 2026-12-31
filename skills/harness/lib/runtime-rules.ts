// runtime-rules.ts — per-runtime routing rules written by the USER in natural
// language, in the `runtime_rules` of config.yaml (`nrv config set
// runtime_rules.use_codex "…" --global`), or in a variable of the same name:
//
//   use_codex: "When you need to generate images or refine visuals"
//   use_antigravity: "When doing deep research on the internet"
//   not_use_hermes: "Never for code"
//
// A rule only picks the PREFERRED runtime (head of the queue) for the dispatch
// exec; resilience (quota/budget/cooldown) remains execution.fallbacks' job
// (cascade-runner.ts) — routing is semantic, fallback is mechanical, never mix them.
//
// Two decision modes, mirroring the harness routing-mode:
//   - agentic: the rules go VERBATIM into the agentic-router prompt ("runtime"
//     field in the output JSON) and as a block appended to the AUTONOMOUS_DIRECTIVE
//     (the maestro honors the rules when delegating sub-tasks).
//   - fast: BM25 of the brief against the rules' text (zero-token, deterministic).
//
// Precedence: explicit flag (--exec=<rt> | --runtime) > rule > default.
// Default = the runtime the USER IS ALREADY USING (session host, detected via
// env markers), not a fixed value — if nothing exists/is configured, the
// system stays on whatever is running.
//
// A host app's settings (runtime-policy.json, written by Nirvana Desktop)
// prevail over the runtime_rules of config.yaml and over execution.default_runtime: the person
// set them where they work. See readAppRuntimePolicy.
//
// Hermes is a valid target only on the agentic path (delegation via `hermes -z`):
// there is no quota classifier nor session id for it in runHeadless. In fast,
// if it wins, it degrades to the next in the ranking with a warn.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { listRuntimes, retiredRuntimeMessage, runtimeAvailable, type Runtime } from "../../_shared/lib/host-agent-driver.ts";
import { hostFilesDir, resolveSetting, runtimeRuleLayers } from "../../_shared/lib/settings.ts";
import { resolveCascadeRoot } from "./cascade.ts";
import { parseWorkBrief, requestWords } from "./work-brief.ts";

const require = createRequire(import.meta.url);
const { buildIndex, query } = require("./bm25.js");

export type RoutableRuntime = Runtime | "hermes";

export interface RuntimeRule {
  runtime: RoutableRuntime;
  rule: string;              // the rule text, verbatim
  envKey: string;            // e.g. "USE_CODEX" | "NOT_USE_ANTIGRAVITY"
  sourceFile: string | null; // the config.yaml or the host app's file it came from (null = process.env)
  /** true = NEGATIVE rule (NOT_USE_*): VETOES the runtime for matching briefs.
   *  Veto beats positive rule; explicit flag beats everything. */
  negate: boolean;
}

export interface RuntimeDecision {
  runtime: Runtime;
  /** flag = CLI (--exec=<rt>/--runtime); brief = explicit mention in the brief
   *  text ("use agy to..."); rule = USE_*; default = session host;
   *  decision = a decision model picked it on the last rung (decision-runtime.ts). */
  source: "flag" | "brief" | "rule" | "default" | "decision";
  rule?: RuntimeRule;
  method?: "bm25" | "agentic";
  score?: number;
  /** Brief excerpt that named the runtime (source === "brief"). */
  mention?: string;
  /** Vetoes (NOT_USE_*) that matched the brief and changed/limited the choice. */
  vetoes?: Array<{ envKey: string; runtime: RoutableRuntime; score: number }>;
  /** The caller named this runtime and it is not installed here. The choice is
   *  still theirs — this is not a silent substitution — but a caller must refuse
   *  to run rather than spend another vendor's quota behind their back. */
  unavailable?: boolean;
}

/** Everything the engine needs to RECOGNISE one runtime, in one entry:
 *  the extra names a human types, the env vars that identify a live session of
 *  it, and how a brief writes it. Typed `Record<Runtime, …>`, so the compiler
 *  refuses a roster the driver grew past — the same drift that left four tables
 *  in this file stuck at seven names while the driver carried nine.
 *
 *  `markers` are env vars a CLI exports to its own children. For the six that
 *  are installed here they were measured; for `kimi-cli`, `qwen-code` and
 *  `opencode` they follow each vendor's own convention and are UNVERIFIED (no
 *  binary on this machine to read). Our own dispatches never depend on the
 *  guess: the driver stamps `NIRVANA_HOST_RUNTIME` on every child it spawns,
 *  and that is checked before any marker. */
interface RuntimeIdentity {
  /** USE_<suffix> / typed names beyond the canonical one (upper snake). */
  aliases: string[];
  /** Env vars whose presence identifies a session of this runtime. */
  markers: string[];
  /** Alternation fragment for a brief mention — no anchors, no capture. */
  mention: string;
  /** Derivative of another runtime, so it inherits the parent's env vars and
   *  must be tested BEFORE the parent or it answers with the parent's name.
   *  Also set for a CLI measured to keep the vars of the agent that started
   *  it, for the same reason. */
  fork?: true;
}

const RUNTIME_IDENTITY: Record<Runtime, RuntimeIdentity> = {
  "claude-code": {
    aliases: ["CLAUDE", "CLAUDECODE"],
    markers: ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT"],
    mention: "claude(?:[- ]code)?",
  },
  codex: {
    aliases: ["CODEX_CLI"],
    markers: ["CODEX_SANDBOX", "CODEX_THREAD_ID", "CODEX_SESSION_ID"],
    mention: "codex(?:[- ]cli)?",
  },
  "antigravity-cli": {
    aliases: ["ANTIGRAVITY", "AGY"],
    markers: ["ANTIGRAVITY_SESSION_ID", "AGY_SESSION_ID", "ANTIGRAVITY_CLI"],
    mention: "agy|antigravity(?:[- ]cli)?",
    fork: true,   // Google, Gemini family
  },
  pi: {
    aliases: ["PI_CLI", "PI_DEV", "PI_CODING_AGENT"],
    markers: ["PI_CODING_AGENT", "PI_SESSION_ID"],
    mention: "pi(?:[- ](?:cli|dev|coding[- ]agent))?",
  },
  "kimi-cli": {
    aliases: ["KIMI", "KIMI_CODE"],
    markers: ["KIMI_SESSION_ID", "KIMI_CLI", "KIMI_CODE"],
    mention: "kimi(?:[- ](?:code|cli))?",
  },
  "grok-cli": {
    aliases: ["GROK"],
    markers: ["GROK_SESSION_ID", "GROK_CLI"],
    mention: "grok(?:[- ]cli)?",
  },
  "qwen-code": {
    aliases: ["QWEN", "QWEN_CLI"],
    markers: ["QWEN_SESSION_ID", "QWEN_CODE", "QWEN_CLI"],
    mention: "qwen(?:[- ]code)?",
    fork: true,   // gemini-cli fork; ships the parent's vars
  },
  opencode: {
    aliases: ["OPEN_CODE", "OPENCODE_CLI"],
    markers: ["OPENCODE_SESSION_ID", "OPENCODE_CLI", "OPENCODE"],
    mention: "opencode",
  },
  "muse-code": {
    aliases: ["MUSE", "MUSE_CODE"],
    // Measured on muse 1.4.25 (2026-12-06): its shell commands see
    // MUSE_SESSION_ID and MUSE_THREAD_ID, and also every variable of the agent
    // it was started from (CLAUDE_CODE_SESSION_ID when started inside Claude
    // Code), so it is tested first.
    markers: ["MUSE_SESSION_ID", "MUSE_THREAD_ID"],
    mention: "muse(?:[- ]code)?",
    fork: true,
  },
};

/** The canonical USE_ suffix for a runtime: `antigravity-cli` → `ANTIGRAVITY_CLI`. */
const envSuffix = (r: Runtime): string => r.toUpperCase().replace(/-/g, "_");

// USE_<suffix> → canonical runtime. Unknown suffix → warn, never breaks.
// Derived: canonical name + declared aliases, for every runtime the driver has.
const RUNTIME_ALIASES: Record<string, RoutableRuntime> = (() => {
  const table: Record<string, RoutableRuntime> = { HERMES: "hermes" };
  for (const { name } of listRuntimes()) {
    table[envSuffix(name)] = name;
    for (const alias of RUNTIME_IDENTITY[name]?.aliases ?? []) table[alias] = name;
  }
  return table;
})();

// The roster, DERIVED. Three copies of this list lived in three files and all
// three had stopped at seven names while the driver grew to nine, so a user who
// wrote `qwen-code` or `opencode` had their entry dropped without a word. The
// driver owns the list; everyone else asks it.
const EXEC_RUNTIMES: ReadonlyArray<Runtime> = listRuntimes().map((r) => r.name);

// Portuguese and English stopwords removed before BM25: with short rules,
// function words ("a", "the", "when") produce false matches — "write a poem"
// must not match "a million tokens" on "a" alone.
// i18n-user-facing: PT stopword data matched against user input
const STOPWORDS = new Set([
  "a", "o", "as", "os", "um", "uma", "uns", "umas", "de", "do", "da", "dos", "das",
  "em", "no", "na", "nos", "nas", "por", "para", "pra", "com", "sem", "sobre",
  "que", "quando", "se", "e", "ou", "ao", "aos", "for", "ser", "estar", "fazer",
  "precisar", "preciso", "precisa", "quiser", "vai", "via",
  "the", "an", "of", "to", "in", "on", "at", "and", "or", "when", "is", "are",
  "be", "need", "needs", "use", "using", "with", "you", "your",
]);
const stripStop = (text: string): string =>
  text.split(/\s+/).filter(w => !STOPWORDS.has(w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""))).join(" ");

/** Runtime HOSTING this session (the one the user is using), detected via the
 *  env markers each CLI sets on its subprocesses.
 *  NIRVANA_HOST_RUNTIME is the explicit override. null = not identified
 *  (bare terminal, cron, or a host without an exec-target like Hermes). */
export function detectCurrentHost(env: NodeJS.ProcessEnv = process.env): Runtime | null {
  const explicit = (env.NIRVANA_HOST_RUNTIME || "").toUpperCase().replace(/-/g, "_");
  if (explicit && RUNTIME_ALIASES[explicit] && RUNTIME_ALIASES[explicit] !== "hermes") {
    return RUNTIME_ALIASES[explicit] as Runtime;
  }
  for (const name of detectionOrder()) {
    if (RUNTIME_IDENTITY[name]?.markers.some((m) => env[m])) return name;
  }
  return null;
}

/** One process's parent and command line, or null when it cannot be read. */
export type ProcessLookup = (pid: number) => { ppid: number; args: string } | null;

/** POSIX: one `ps` per ancestor (cheap, and the chain is short). */
const psLookup: ProcessLookup = (pid) => {
  const r = spawnSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8", windowsHide: true });
  const m = (r.stdout || "").trim().match(/^(\d+)\s+(.*)$/);
  return m ? { ppid: Number(m[1]), args: m[2] } : null;
};

/** Parses `Get-CimInstance Win32_Process | ConvertTo-Json` output (an array, or
 *  a bare object when there is exactly one process) into a pid table. */
export function parseWindowsProcessTable(json: string): Map<number, { ppid: number; args: string }> {
  const table = new Map<number, { ppid: number; args: string }>();
  let rows: unknown;
  try { rows = JSON.parse(json); } catch { return table; }
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    const r = row as { ProcessId?: number; ParentProcessId?: number; CommandLine?: string | null } | null;
    if (r && typeof r.ProcessId === "number") {
      table.set(r.ProcessId, { ppid: Number(r.ParentProcessId) || 0, args: r.CommandLine || "" });
    }
  }
  return table;
}

/** Windows: ONE query for the whole process table, then the walk happens in
 *  memory. Spawning PowerShell per ancestor would cost a second or more each. */
function windowsLookup(): ProcessLookup {
  let table: Map<number, { ppid: number; args: string }> | null = null;
  return (pid) => {
    if (!table) {
      const r = spawnSync("powershell", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
      ], { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
      table = r.status === 0 ? parseWindowsProcessTable(r.stdout || "") : new Map();
    }
    return table.get(pid) ?? null;
  };
}

/** The first `limit` tokens of a command line, quotes removed, so
 *  `"C:\\Program Files\\nodejs\\node.exe" C:\\x\\codex.js` keeps its spaces. */
function commandTokens(args: string, limit: number): string[] {
  const out: string[] = [];
  for (const m of args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    out.push(m[1] ?? m[2] ?? m[3]);
    if (out.length >= limit) break;
  }
  return out;
}

/** A path's last segment, split on BOTH separators (a Windows path is not a
 *  path to POSIX basename), lowercased, minus a launcher extension. */
function cliBasename(token: string): string {
  const last = token.split(/[\\/]/).pop() ?? token;
  return last.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|js|mjs|cjs)$/, "");
}

/**
 * The runtime whose CLI launched this process, found by walking the parent
 * chain. Some hosts export no session marker (Antigravity's `agy` exports
 * none), but `nrv` still runs as their descendant. The first two tokens of each
 * ancestor's command line are matched by basename against the runtimes' CLIs,
 * so `node /opt/homebrew/bin/codex` counts as codex. POSIX only; null when
 * no ancestor is a known CLI.
 */
export function hostFromAncestors(lookup?: ProcessLookup, start: number = process.ppid): Runtime | null {
  const look = lookup ?? (process.platform === "win32" ? windowsLookup() : psLookup);
  const byCli = new Map(listRuntimes().map((r) => [r.cli.toLowerCase(), r.name]));
  let pid = start;
  for (let depth = 0; pid > 1 && depth < 12; depth++) {
    const proc = look(pid);
    if (!proc) return null;
    const tokens = commandTokens(proc.args, 2);
    for (const token of tokens) {
      const hit = byCli.get(cliBasename(token));
      if (hit) return hit;
    }
    // `node <pkg>\\grok-cli\\dist\\index.js`: the CLI is the package directory.
    if (tokens[1]) {
      for (const segment of tokens[1].toLowerCase().split(/[\\/]/)) {
        const m = segment.match(/^(.+)-cli$/);
        const hit = m ? byCli.get(m[1]) : undefined;
        if (hit) return hit;
      }
    }
    pid = proc.ppid;
  }
  return null;
}

/** The runtime hosting this session: env markers first (pure, cheap), then the
 *  parent chain for hosts that export nothing. `NRV_HOST_ANCESTRY=0` turns the
 *  process walk off (tests, sandboxes). THE one resolver every caller uses for
 *  "which runtime is the user working in": `detectCurrentHost` alone misses
 *  hosts without a marker and answers null, which is how a run ended up on
 *  another vendor than the session. */
export function detectSessionHost(env: NodeJS.ProcessEnv = process.env): Runtime | null {
  const marked = detectCurrentHost(env);
  if (marked) return marked;
  if (env.NRV_HOST_ANCESTRY === "0" || process.env.NRV_HOST_ANCESTRY === "0") return null;
  return hostFromAncestors();
}

/** Roster order, with the derivatives moved to the front: a derivative session
 *  (`qwen-code` forked the Gemini CLI) may export its parent's vars, so testing
 *  it last could answer with another runtime's name. */
function detectionOrder(): Runtime[] {
  const names = listRuntimes().map((r) => r.name);
  return [...names.filter((n) => RUNTIME_IDENTITY[n]?.fork), ...names.filter((n) => !RUNTIME_IDENTITY[n]?.fork)];
}

/** Canonical runtime for a user-typed name (`claude`, `agy`, `pi-dev`, …) through the
 *  same alias table as USE_* and NIRVANA_HOST_RUNTIME. Unknown names pass through. */
export function canonicalRuntimeName(name: string): Runtime {
  const alias = RUNTIME_ALIASES[name.trim().toUpperCase().replace(/-/g, "_")];
  return alias && alias !== "hermes" ? (alias as Runtime) : (name.trim() as Runtime);
}

/** The runtimes a text names, in the order it names them: canonical names, aliases and product names ("Claude Code"). */
export function runtimesNamedIn(text: string): Runtime[] {
  const words = text.split(/[^A-Za-z0-9_-]+/).filter(Boolean);
  const out: Runtime[] = [];
  for (let i = 0; i < words.length; i++) {
    const pair = words[i + 1] ? canonicalRuntimeName(`${words[i]}-${words[i + 1]}`) : null;
    const one = canonicalRuntimeName(words[i]);
    const name = pair && EXEC_RUNTIMES.includes(pair) ? pair : EXEC_RUNTIMES.includes(one) ? one : null;
    if (name && name === pair) i++;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * What a host app decided for the runtime of the work, in its own settings:
 * `<host files dir>/runtime-policy.json`, which Nirvana Desktop writes and keeps
 * current. When it is there it prevails over the runtime_rules and over
 * execution.default_runtime, here and in every run the work starts; only a
 * runtime named for one piece of work (the flag, or the brief in the person's
 * own words) goes past it.
 *
 * - `conversation`: the work runs where it comes from (the session host); with
 *   no session (a schedule, a bot, a bare terminal), on `runtime`, the app's own.
 * - `best` / `cheapest`: on `pick`, the runtime the app chose for the best or the
 *   cheapest model, wherever the work comes from.
 * - `manual`: the person's rules, matched as USE_* rules are, and what none of
 *   them takes runs as in `conversation`.
 */
export interface AppRuntimePolicy {
  /** The app that wrote it, as it names itself. */
  app: string;
  mode: "conversation" | "best" | "cheapest" | "manual";
  runtime: Runtime | null;
  pick: Runtime | null;
  rules: RuntimeRule[];
  file: string;
}

const POLICY_MODES = new Set(["conversation", "best", "cheapest", "manual"]);

export function appRuntimePolicyFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(hostFilesDir(env), "runtime-policy.json");
}

/** The host app's runtime policy, or null when no app wrote one (or what it wrote cannot be read). */
export function readAppRuntimePolicy(env: NodeJS.ProcessEnv = process.env): AppRuntimePolicy | null {
  const file = appRuntimePolicyFile(env);
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || !POLICY_MODES.has(String(raw.mode))) return null;
  const mode = raw.mode as AppRuntimePolicy["mode"];
  const known = (name: unknown): Runtime | null => {
    if (typeof name !== "string" || !name.trim()) return null;
    const runtime = canonicalRuntimeName(name);
    return EXEC_RUNTIMES.includes(runtime) ? runtime : null;
  };
  const rules: RuntimeRule[] = [];
  if (mode === "manual" && Array.isArray(raw.rules)) {
    for (const item of raw.rules.slice(0, 50) as Array<Record<string, unknown>>) {
      const runtime = known(item?.runtime);
      const when = typeof item?.when === "string" ? item.when.trim().slice(0, 500) : "";
      if (!runtime || !when) continue;
      const negate = item.not === true;
      rules.push({ runtime, rule: when, envKey: `${negate ? "NOT_USE" : "USE"}_${envSuffix(runtime)}`, sourceFile: file, negate });
    }
  }
  return {
    app: typeof raw.app === "string" && raw.app.trim() ? raw.app.trim().slice(0, 60) : "the host app",
    mode,
    runtime: known(raw.runtime),
    pick: mode === "best" || mode === "cheapest" ? known(raw.pick) : null,
    rules,
    file,
  };
}

/** Default exec runtime once flag, brief mention and rules are silent, in the order
 *  dispatch.ts applies: the session host, then NIRVANA_DEFAULT_RUNTIME, then the first
 *  runtime installed on PATH, then claude-code (only when nothing is installed or known).
 *  With a host app's policy: its pick first (best or cheapest), then the session host, then
 *  the app's own runtime, and execution.default_runtime is not read. Pure but for `available`,
 *  so the dispatch and the Glance execution runner cannot disagree about which runtime a child would pick. */
export function resolveDefaultRuntime(input: {
  detectedHost: Runtime | null;
  envDefault: string;
  normalize: (name: string) => Runtime;
  firstAvailable: () => Runtime | null;
  /** readAppRuntimePolicy(): the host app's settings, or null. */
  policy?: AppRuntimePolicy | null;
  /** Whether a runtime the policy names is installed (default: on PATH now). */
  available?: (r: Runtime) => boolean;
}): { runtime: Runtime; from: "app" | "host" | "env" | "path-scan" | "fallback" } {
  const policy = input.policy ?? null;
  const available = input.available ?? runtimeAvailable;
  // Set to the best or the cheapest model, the app chose a runtime for it: the work goes there, wherever it comes from.
  if (policy?.pick && available(policy.pick)) return { runtime: policy.pick, from: "app" };
  if (input.detectedHost) return { runtime: input.detectedHost, from: "host" };
  if (policy) {
    // No session to follow: the app's own runtime. The app's settings prevail over execution.default_runtime.
    if (policy.runtime && available(policy.runtime)) return { runtime: policy.runtime, from: "app" };
    const scanned = input.firstAvailable();
    return scanned ? { runtime: scanned, from: "path-scan" } : { runtime: "claude-code", from: "fallback" };
  }
  // A default naming a retired runtime (gemini-cli) is skipped, never run: the
  // next source (first runtime on PATH) takes over, and the user is told why.
  const retired = input.envDefault ? retiredRuntimeMessage(input.envDefault) : null;
  if (retired) console.error(`[runtime-rules] default runtime '${input.envDefault}': ${retired} — using the next available one.`);
  if (input.envDefault && !retired) return { runtime: input.normalize(input.envDefault), from: "env" };
  const scanned = input.firstAvailable();
  if (scanned) return { runtime: scanned, from: "path-scan" };
  return { runtime: "claude-code", from: "fallback" };
}

export interface RunRuntimeChoice extends RuntimeDecision {
  /** What session detection found; null when the CLI exports no marker. */
  hostDetected: Runtime | null;
  /** Where the DEFAULT came from, when neither flag, brief nor rule decided. */
  defaultFrom: "app" | "host" | "env" | "path-scan" | "fallback";
  /** The host app's settings, when they decided (readAppRuntimePolicy). */
  policy: AppRuntimePolicy | null;
  /** Runtimes actually installed here, in roster order. */
  installed: Runtime[];
}

/**
 * THE house rule for which runtime a run uses, in one place.
 *
 * The default is the session the user is sitting in: if they are working in
 * Codex, the work runs in Codex, on that CLI's own configured model. They may
 * name another one — flag, or a mention in the brief, or a USE_* rule — and
 * that wins, provided it is installed here.
 *
 * It lives here because the rule was duplicated and drifted. `dispatch.ts`
 * resolved it properly while the business director of the time (and therefore
 * every seat of every org chart) carried a literal `?? "claude-code"`: a client
 * working in Codex had the director run on a Claude Code session they never
 * use, which failed on a stale credential and dropped the whole business to
 * `agent-x`. One resolver, so a third caller cannot drift again.
 */
export function resolveRunRuntime(opts: {
  brief?: string;
  explicit?: Runtime | null;
  projectRoot?: string | null;
  mode?: "agentic" | "fast";
  env?: NodeJS.ProcessEnv;
  /** Test seam: which runtimes count as installed. */
  available?: (r: Runtime) => boolean;
}): RunRuntimeChoice {
  const env = opts.env ?? process.env;
  const available = opts.available ?? runtimeAvailable;
  const installed = listRuntimes().map((r) => r.name).filter(available);
  const hostDetected = detectSessionHost(env);
  let envDefault = "";
  try { envDefault = String(resolveSetting("execution.default_runtime").value ?? "").trim(); } catch { envDefault = ""; }
  const policy = readAppRuntimePolicy(env);
  const { runtime: hostDefault, from: defaultFrom } = resolveDefaultRuntime({
    detectedHost: hostDetected,
    envDefault,
    normalize: canonicalRuntimeName,
    firstAvailable: () => installed[0] ?? null,
    policy,
    available,
  });
  const decision = decideRuntime({
    brief: opts.brief ?? "",
    explicitRuntime: opts.explicit ?? null,
    defaultRuntime: hostDefault,
    rules: loadRuntimeRules(opts.projectRoot ?? null, env),
    mode: opts.mode ?? "agentic",
    available,
  });
  return { ...decision, hostDetected, defaultFrom, installed, policy };
}

/** The sentence a caller prints when the runtime the user named is not here. */
export function unavailableRuntimeMessage(choice: { runtime: Runtime; installed: Runtime[] }): string {
  const green = choice.installed.length ? choice.installed.join(", ") : "none";
  const retired = retiredRuntimeMessage(choice.runtime);
  if (retired) return `runtime '${choice.runtime}': ${retired}. Installed right now: ${green}.`;
  return `runtime '${choice.runtime}' was requested but is not installed on this machine. `
    + `Installed right now: ${green}. `
    + `Install it, or name one of those instead — the work is not silently moved to another vendor.`;
}

/** Whether the end of a USE_<suffix> variable or of a use_<suffix> setting names a program of the roster. */
export function isRuntimeSuffix(suffix: string): boolean {
  return Object.hasOwn(RUNTIME_ALIASES, suffix.toUpperCase());
}

/** The names a rule may end in, for a refusal. */
export function runtimeSuffixes(): string[] {
  return Object.keys(RUNTIME_ALIASES).map((name) => name.toLowerCase());
}

/** The person's rules on which program does what: USE_<rt> attracts, NOT_USE_<rt>
 *  is a veto. A variable of the environment, then `runtime_rules` of the
 *  project's config.yaml, then of the global one; the first to define a key wins.
 *  A host app's settings prevail: with its policy, its rules (or none) take
 *  the place of these. */
export function loadRuntimeRules(projectRoot: string | null, env: NodeJS.ProcessEnv = process.env): RuntimeRule[] {
  const policy = readAppRuntimePolicy(env);
  if (policy) return policy.rules;
  const claimed = new Set<string>();
  const rules: RuntimeRule[] = [];
  const collect = (vars: Record<string, string | undefined>, sourceFile: string | null) => {
    for (const [name, value] of Object.entries(vars)) {
      const key = sourceFile ? name.toUpperCase() : name;
      const m = key.match(/^(NOT_USE|USE)_([A-Z0-9_]+)$/);
      if (!m || !value || !String(value).trim() || claimed.has(key)) continue;
      claimed.add(key);
      const runtime = RUNTIME_ALIASES[m[2]];
      if (!runtime) {
        // Only complain about a rule the user WROTE. `USE_*` is a common prefix
        // in the wild — a CI runner with Bazel exports USE_BAZEL_FALLBACK_VERSION,
        // and every `nrv` call on that machine printed "unknown runtime" at it.
        const retired = retiredRuntimeMessage(m[2]);
        if (retired) {
          console.error(`[runtime-rules] ${key}${sourceFile ? ` (${sourceFile})` : ""}: ${retired} — rule ignored.`);
        } else if (sourceFile) {
          console.error(`[runtime-rules] unknown runtime in ${name} (${sourceFile}) — rule ignored. Known: ${runtimeSuffixes().join(", ")}`);
        }
        continue;
      }
      rules.push({ runtime, rule: String(value).trim(), envKey: key, sourceFile, negate: m[1] === "NOT_USE" });
    }
  };
  collect(env as Record<string, string | undefined>, null);
  for (const layer of runtimeRuleLayers({ env, projectRoot: projectRoot && resolveCascadeRoot(projectRoot) })) collect(layer.rules, layer.path);
  return rules;
}

// EXPLICIT runtime mention in the brief ("Use agy to research...").
// Requires an instrumental cue before the name (use/via/using/with..., plus
// their Portuguese forms)
// so CONTENT is not confused with INSTRUCTION — a brief ABOUT the statue of
// Hermes must not route to Hermes. The runtime name alone is not enough.
// DERIVED from the same identity table as detection and USE_*, for one reason
// measured here: this pair used to be two hand-written lists, and the cue's
// name alternation had stopped four names earlier than the map beside it —
// `kimi-cli` and `grok-cli` sat in the map where nothing could ever reach them,
// and neither list had heard of `qwen-code` or `opencode`.
const MENTION_PAIRS: Array<[Runtime | "hermes", string]> = [
  ...listRuntimes().map((r) => [r.name, RUNTIME_IDENTITY[r.name].mention] as [Runtime, string]),
  ["hermes", "hermes"],
];
const MENTION_NAMES: Array<[RegExp, RoutableRuntime]> =
  MENTION_PAIRS.map(([rt, frag]) => [new RegExp(`^(?:${frag})$`, "i"), rt]);
/** Each fragment stays WHOLE inside its own group — several carry an internal
 *  `|` (pi's `cli|dev|coding-agent`), and splitting on it shreds the pattern.
 *  Longest group first, so no name is cut short by a shorter sibling. */
const MENTION_ALTERNATION = MENTION_PAIRS
  .map(([, frag]) => `(?:${frag})`)
  .sort((a, b) => b.length - a.length)
  .join("|");
// The cue is an instruction VERB (optionally followed by a preposition), or a
// preposition that only counts right after such a verb. Bare prepositions
// ("with", "on", and their Portuguese forms) are NOT cues: "a landing page with
// Claude Code as its subject" and "using pi to 5 digits" are content, not an order.
// i18n-user-facing: PT cue verbs in the pattern below are matched against user input
const MENTION_CUE = new RegExp(
  "\\b(?:"
  + "(?:use|using|usa|usar|usando|utilize|utilizar|utilizando|rode|rodar|rodando|execute|executar|executando|despache|despachar)(?:\\s+(?:isso|it|this|tudo|esse|essa))?(?:\\s+(?:via|pelo|pela|com|no|na|em|on|with|through))?" // i18n-user-facing: PT cue data matched against user input
  + "|run(?:ning)?(?:\\s+(?:it|this))?\\s+(?:on|with|through|via)"
  + "|via|pelo|pela|through" // i18n-user-facing: PT cue data matched against user input
  + ")"
  + `\\s+(?:o\\s+|a\\s+|the\\s+)?((?:${MENTION_ALTERNATION}))\\b`,
  "gi",
);

/** The user's own words: the "## Request (verbatim)" section when the text is a
 *  work brief (everything else is engine-written context), else the whole text.
 *  Backticked and quoted spans are dropped: a runtime named inside them is
 *  being talked about, not asked for. */
/** One `## <name>` section of a work brief, or null. */
function briefSection(brief: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = brief.match(new RegExp(`^##\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, "im"));
  return m ? m[1] : null;
}

/**
 * Where a runtime request is read. A six-section brief is one part of a request
 * the orchestrator split ("write the copy, and use codex for the html"): the
 * user's verbatim words are copied into every part's brief, so they cannot say
 * which part runs where. The orchestrator's own words for THIS part (Decisions,
 * Your part) can. A raw brief (the shell path, no orchestrator) is the user's
 * words: its Request section, or the whole text.
 */
function mentionScope(brief: string): string {
  const parsed = parseWorkBrief(brief);
  // A labelled brief (the slim template): Goal is this part, and the user's
  // words are in the file its Request names.
  if (parsed.format === "labels") {
    if (parsed.sections.Goal !== undefined) return [parsed.sections.Decisions ?? "", parsed.sections.Goal].join("\n");
    return requestWords(brief) ?? brief;
  }
  const part = briefSection(brief, "Your part");
  if (part !== null) return [briefSection(brief, "Decisions") ?? "", part].join("\n");
  return briefSection(brief, "Request (verbatim)") ?? brief;
}

function userWords(brief: string): string {
  return mentionScope(brief)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/"[^"\n]*"/g, " ")
    .replace(/\u201c[^\u201d\n]*\u201d/g, " ");
}

/** `runtime <name>` in the brief's scope, the explicit form an orchestrator
 *  writes under Decisions (like `squad <slug>` and `clone <slug>`). */
function markedRuntime(brief: string): { runtime: RoutableRuntime; mention: string } | null {
  const m = mentionScope(brief).match(/(?:^|\n)\s*(?:[-*]\s*)?runtime[\s:=]+`?([A-Za-z][A-Za-z0-9_-]*)`?/i);
  if (!m) return null;
  for (const [re, rt] of MENTION_NAMES) if (re.test(m[1])) return { runtime: rt, mention: m[0].trim() };
  return null;
}

/** Detects an instrumental mention of a runtime in the brief. null when: none,
 *  or more than one distinct runtime named (ambiguous — no guessing). */
export function detectRuntimeMention(brief: string): { runtime: RoutableRuntime; mention: string } | null {
  if (!brief?.trim()) return null;
  const marked = markedRuntime(brief);
  if (marked) return marked;
  const found = new Map<RoutableRuntime, string>();
  const words = userWords(brief);
  for (const m of words.matchAll(MENTION_CUE)) {
    const name = m[1];
    for (const [re, rt] of MENTION_NAMES) {
      if (re.test(name)) {
        // "using pi to 5 digits": pi the number, not the CLI. The pattern also
        // holds the Portuguese words for digits/decimals. i18n-user-facing
        if (rt === "pi" && /^\s*(?:\S+\s+){0,2}?(?:\d|digits?\b|decimals?\b|d[ií]gitos?\b|casas\b|decimais\b)/i.test(words.slice((m.index ?? 0) + m[0].length))) break; if (!found.has(rt)) found.set(rt, m[0].trim()); break; }
    }
  }
  // A runtime the brief's `Runtime calls` line names makes pieces of the work
  // (runtime-calls.ts): "use codex for the images" beside it does not move the
  // whole part there.
  for (const called of runtimesNamedIn(parseWorkBrief(brief).sections["Runtime calls"] ?? "")) found.delete(called);
  if (found.size !== 1) {
    if (found.size > 1) console.error(`[runtime-rules] the brief names more than one runtime (${[...found.keys()].join(", ")}) — ambiguous mention, ignoring.`);
    return null;
  }
  const [runtime, mention] = [...found.entries()][0];
  return { runtime, mention };
}

/** Vetoes matching the brief: BM25 of the brief against the NOT_USE_* rules.
 *  Any veto with score ≥ minScore applies (no tie logic — a veto does not
 *  choose, it only blocks). */
export function matchedVetoes(
  brief: string,
  rules: RuntimeRule[],
  opts: { minScore?: number } = {},
): Array<{ rule: RuntimeRule; score: number }> {
  const negatives = rules.filter(r => r.negate);
  if (!negatives.length || !brief?.trim()) return [];
  const minScore = opts.minScore ?? Number(process.env.NIRVANA_RULE_MIN_SCORE || "0.15");
  const index = buildIndex(negatives.map((r, i) => ({ id: i, text: stripStop(r.rule) })));
  const hits = query(index, stripStop(brief), { topK: negatives.length, minScore: 0 });
  return hits
    .map((h: { doc: { id: number }; score: number }) => ({ rule: negatives[h.doc.id], score: h.score }))
    .filter((h: { score: number }) => h.score >= minScore);
}

/** Deterministic match (fast mode): BM25 of the brief against the POSITIVE
 *  rules' text. null when: no rules, raw top score < minScore, or a tie
 *  (2nd place within 5% of the 1st = ambiguous, no decision). */
export function resolveRuntimeByRules(
  brief: string,
  rules: RuntimeRule[],
  opts: { minScore?: number; allowHermes?: boolean } = {},
): { rule: RuntimeRule; score: number; ranked: Array<{ rule: RuntimeRule; score: number }> } | null {
  // Only positive rules choose; NOT_USE_* acts as a veto in decideRuntime.
  // hermes stays in the ranking even in fast (for the warn + degrade at the top);
  // excluding hermes as the WINNER happens further down.
  const usable = rules.filter(r => !r.negate);
  if (!usable.length || !brief?.trim()) return null;
  const minScore = opts.minScore ?? Number(process.env.NIRVANA_RULE_MIN_SCORE || "0.15");

  const index = buildIndex(usable.map((r, i) => ({ id: i, text: stripStop(r.rule) })));
  const hits = query(index, stripStop(brief), { topK: usable.length, minScore: 0 });
  const ranked = hits
    .map((h: { doc: { id: number }; score: number }) => ({ rule: usable[h.doc.id], score: h.score }))
    .filter((h: { score: number }) => h.score > 0);
  if (!ranked.length) return null;

  let top = ranked[0];
  // hermes is not an exec-target: in fast it degrades to the next in the ranking.
  if (!opts.allowHermes && top.rule.runtime === "hermes") {
    console.error(`[runtime-rules] ${top.rule.envKey} won, but hermes only works in agentic mode (delegation) — using the next in the ranking.`);
    const next = ranked.find((r: { rule: RuntimeRule }) => r.rule.runtime !== "hermes");
    if (!next) return null;
    top = next;
  }
  if (top.score < minScore) return null;
  const second = ranked.find((r: { rule: RuntimeRule }) => r.rule !== top.rule);
  if (second && top.score > 0 && (top.score - second.score) / top.score < 0.05) return null; // tie = ambiguous

  return { rule: top.rule, score: top.score, ranked };
}

/** Precedence flag > brief mention > rule > default. A runtime the user named
 *  (flag or brief) that is not installed is returned marked `unavailable`; an
 *  unavailable RULE target degrades to the next in the ranking and, finally,
 *  to the default (= the user's current host). */
export function decideRuntime(opts: {
  brief: string;
  explicitRuntime: Runtime | null;
  defaultRuntime: Runtime;
  rules: RuntimeRule[];
  mode: "agentic" | "fast";
  available?: (r: Runtime) => boolean;
}): RuntimeDecision {
  const avail = opts.available ?? (() => true);

  // The explicit flag beats EVERYTHING, vetoes included: it is the user's
  // direct action right now, stronger than any config. It does NOT beat
  // reality: a runtime that is not on this machine cannot run the work, and
  // quietly serving it from another vendor is the defect this whole file
  // exists to prevent. The choice is returned as asked, marked unavailable,
  // and the caller refuses with the list of what is installed.
  if (opts.explicitRuntime) {
    return avail(opts.explicitRuntime)
      ? { runtime: opts.explicitRuntime, source: "flag" }
      : { runtime: opts.explicitRuntime, source: "flag", unavailable: true };
  }

  // Explicit mention in the BRIEF ("Use agy to research...") = the user
  // speaking directly. Beats vetoes and rules (config); loses only to the flag.
  // hermes named → delegation only (the maestro sees it via directive); flow continues.
  const mention = detectRuntimeMention(opts.brief);
  if (mention && mention.runtime !== "hermes") {
    if (avail(mention.runtime as Runtime)) {
      return { runtime: mention.runtime as Runtime, source: "brief", mention: mention.mention };
    }
    // The user asked for it in their own words: same contract as the flag. Do
    // not warn and serve it from another vendor; return it marked unavailable.
    return { runtime: mention.runtime as Runtime, source: "brief", mention: mention.mention, unavailable: true };
  }
  // Vetoes (NOT_USE_*) matching this brief: they block the runtime both in the
  // positive-rule choice and in the default. Veto beats positive rule.
  const vetoHits = matchedVetoes(opts.brief, opts.rules);
  const vetoed = new Set(vetoHits.map(v => v.rule.runtime));
  const vetoInfo = vetoHits.length
    ? vetoHits.map(v => ({ envKey: v.rule.envKey, runtime: v.rule.runtime, score: v.score }))
    : undefined;
  const blocked = (r: RoutableRuntime): boolean => {
    if (!vetoed.has(r)) return false;
    const v = vetoHits.find(x => x.rule.runtime === r)!;
    console.error(`[runtime-rules] ${v.rule.envKey} vetoes ${r} for this brief ("${v.rule.rule}") — skipping.`);
    return true;
  };

  const hit = resolveRuntimeByRules(opts.brief, opts.rules, { allowHermes: false });
  if (hit) {
    const candidates = [hit, ...hit.ranked.filter(r => r.rule !== hit.rule)];
    for (const c of candidates) {
      if (c.rule.runtime === "hermes") continue;
      if (blocked(c.rule.runtime)) continue;
      if (avail(c.rule.runtime as Runtime)) {
        return { runtime: c.rule.runtime as Runtime, source: "rule", rule: c.rule, method: "bm25", score: c.score, vetoes: vetoInfo };
      }
      console.error(`[runtime-rules] ${c.rule.envKey} → ${c.rule.runtime} unavailable on this machine — trying the next one.`);
    }
  }

  // Default: if the default itself is vetoed for this brief, look for the
  // first available, non-vetoed exec-runtime. If EVERYTHING is vetoed,
  // ignore the vetoes with a warning — never leave the user without execution.
  if (vetoed.has(opts.defaultRuntime)) {
    const alt = EXEC_RUNTIMES.find(r => r !== opts.defaultRuntime && !vetoed.has(r) && avail(r));
    if (alt) {
      console.error(`[runtime-rules] default ${opts.defaultRuntime} vetoed for this brief — using ${alt}.`);
      return { runtime: alt, source: "default", vetoes: vetoInfo };
    }
    console.error(`[runtime-rules] every available runtime is vetoed for this brief — ignoring the vetoes and staying on the default (${opts.defaultRuntime}).`);
  }
  return { runtime: opts.defaultRuntime, source: "default", vetoes: vetoInfo };
}

/** Verbatim block for the agentic-router prompt (--auto path). */
export function formatRulesForRouterPrompt(rules: RuntimeRule[]): string {
  if (!rules.length) return "";
  const positives = rules.filter(r => !r.negate).map(r => `- ${r.envKey} (${r.runtime}): "${r.rule}"`);
  const negatives = rules.filter(r => r.negate).map(r => `- ${r.envKey}: NEVER use ${r.runtime} when "${r.rule}"`);
  return [
    "## USER RUNTIME RULES",
    ...(positives.length ? ["The user defined which agentic CLI each type of task must run on:", ...positives] : []),
    ...(negatives.length ? ["VETOES (they take priority over the positive rules):", ...negatives] : []),
    'If the brief clearly matches a rule, include the "runtime" field in your output JSON with the canonical runtime',
    `(one of: ${EXEC_RUNTIMES.join(", ")}). NEVER return a vetoed runtime for this brief. hermes is NEVER an execution runtime: messaging tasks are DELEGATED by the maestro via \`hermes -z\`.`,
    'With no clear match, omit the "runtime" field.',
  ].join("\n");
}

/** Block appended to the AUTONOMOUS_DIRECTIVE: the maestro honors the rules
 *  when DELEGATING sub-tasks (nrv dispatch ... --exec=<rt>; messaging via hermes -z). */
export function formatRulesForDirective(rules: RuntimeRule[]): string {
  if (!rules.length) return "";
  const lines = rules.filter(r => !r.negate).map(r => `- ${r.rule} → ${r.runtime === "hermes" ? "delegate via `hermes -z \"<prompt>\"`" : `use \`--exec=${r.runtime}\` when dispatching`}`);
  return [
    "",
    "USER ROUTING RULES (mandatory when delegating sub-tasks):",
    ...lines,
    ...rules.filter(r => r.negate).map(r => `- ${r.rule} → NEVER use ${r.runtime} (user veto; it prevails over the rules above)`),
    "With no rule match, stay on the current runtime.",
  ].join("\n");
}
