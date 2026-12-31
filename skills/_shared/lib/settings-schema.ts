/**
 * settings-schema.ts — the one table of the engine's operational settings.
 *
 * Every switch a user may configure is declared here once: a dot-separated
 * key (`section.name`), a strict zod type, the default, the scopes a value may
 * live in, a short description, the legacy environment variable it answers to
 * and how that variable encodes the value. settings.ts resolves the table
 * (env > project > global > engine default > default); `nrv config`,
 * `nrv doctor` and the Glance settings panel read it, never a private copy.
 *
 * Secrets (API keys, license, provenance) are deliberately absent: the keys of
 * services live in keys.ts (`nrv keys`), so `secret` is always false here and a
 * reader may rely on it.
 * Variables that identify a process or a run (NIRVANA_TRACE_ID,
 * NIRVANA_PROJECT_ROOT, HARNESS_LOGS_DIR, ...) are plumbing, not settings;
 * docs/architecture/configuration.md lists them and says why.
 *
 * `description` and `expects` are what the user reads; like all code,
 * identifiers and comments, they are English.
 */

import { z } from "zod";
import { expandPath } from "./env-path.js";

export type SettingScope = "global" | "project";
export type SettingKind = "string" | "boolean" | "number" | "enum";
export type SettingValue = string | number | boolean;
export type SettingsEnv = Record<string, string | undefined>;

export interface SettingSpec<T extends SettingValue = SettingValue> {
  key: string;
  kind: SettingKind;
  type: z.ZodType<T>;
  default: T;
  scopes: SettingScope[];
  description: string;
  /** What a valid value looks like, for refusals and `nrv config explain`. */
  expects: string;
  /** Enum choices, when `kind` is "enum". */
  options?: readonly string[];
  /** Legacy environment variable; null when the key has no env form. */
  env: string | null;
  /** Other variables that also set the key (compatibility with older releases). */
  envAliases?: string[];
  secret: false;
  /**
   * How a variable encodes the value. Returns the candidate value (validated
   * afterwards), or null when the text means "no effect" for that variable.
   * Default: the variable's own text, read by kind (see `coerceText`).
   */
  fromEnv?: (raw: string, variable: string) => SettingValue | null;
  /** The value as the variable spells it, for pinning into children; null = leave the variable unset. */
  toEnv?: (value: T) => string | null;
  /**
   * Values a past release accepted and this one does not. Read from a file or a
   * variable, such a value never breaks the machine that stored it: it reads as
   * `to` (null = as if the key were not set there) with one warning naming
   * where it came from. Written (`nrv config set`, the Glance), it is refused
   * with `why`.
   */
  retired?: Record<string, { to: T | null; why: string }>;
  /**
   * The project's own value lives in its manifest (`.nirvana/project.yaml`)
   * under this name, not in its config.yaml: the manifest held it before there
   * was a value for every project, and every reader goes there.
   */
  manifest?: "scope" | "orchestration_mode";
}

const TRUE_WORDS = new Set(["1", "true", "on", "yes"]);
const FALSE_WORDS = new Set(["0", "false", "off", "no"]);

/** `1|true|on|yes` → true, `0|false|off|no` → false, anything else → null. */
export function parseBooleanWord(raw: string): boolean | null {
  const word = raw.trim().toLowerCase();
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  return null;
}

/** Text (a variable, a CLI argument) read by the setting's kind. An unreadable
 * text comes back as-is so validation names it in the refusal. */
export function coerceText(spec: SettingSpec, raw: string): SettingValue {
  if (spec.kind === "boolean") return parseBooleanWord(raw) ?? raw;
  if (spec.kind === "number") {
    const trimmed = raw.trim();
    const n = Number(trimmed);
    return trimmed !== "" && Number.isFinite(n) ? n : raw;
  }
  return raw;
}

export type Validation = { ok: true; value: SettingValue } | { ok: false; message: string };

/** Strict validation against the zod type; the message is what the user reads. */
export function validateSettingValue(spec: SettingSpec, value: unknown): Validation {
  const parsed = spec.type.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data as SettingValue };
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
  const retired = retiredValue(spec, value);
  if (retired) return { ok: false, message: `${spec.key}: ${shown} was retired (${retired.why}); expected ${spec.expects}` };
  return { ok: false, message: `${spec.key}: invalid value ${shown}; expected ${spec.expects}` };
}

/** The retirement entry `value` matches, if any (case- and space-insensitive). */
export function retiredValue(spec: SettingSpec, value: unknown): { to: SettingValue | null; why: string } | null {
  if (!spec.retired || typeof value !== "string") return null;
  return spec.retired[value.trim().toLowerCase()] ?? null;
}

const nonNegativeInt = z.number().int().min(0);
const nonNegative = z.number().min(0);

interface Common {
  scopes?: SettingScope[];
  env?: string | null;
  envAliases?: string[];
  fromEnv?: SettingSpec["fromEnv"];
}

function stringSetting(key: string, description: string, opts: Common & {
  default?: string; type?: z.ZodType<string>; expects: string; toEnv?: (value: string) => string | null;
}): SettingSpec<string> {
  return {
    key, kind: "string", type: opts.type ?? z.string(), default: opts.default ?? "",
    scopes: opts.scopes ?? ["global", "project"], description, expects: opts.expects,
    env: opts.env ?? null, ...(opts.envAliases ? { envAliases: opts.envAliases } : {}), secret: false,
    ...(opts.fromEnv ? { fromEnv: opts.fromEnv } : {}),
    // An empty string is "not set": pinning it would only shadow a child's own resolution.
    toEnv: opts.toEnv ?? ((value) => (value === "" ? null : value)),
  };
}

function booleanSetting(key: string, description: string, opts: Common & {
  default: boolean; toEnv?: (value: boolean) => string | null;
}): SettingSpec<boolean> {
  return {
    key, kind: "boolean", type: z.boolean(), default: opts.default,
    scopes: opts.scopes ?? ["global", "project"], description, expects: "true | false",
    env: opts.env ?? null, ...(opts.envAliases ? { envAliases: opts.envAliases } : {}), secret: false,
    ...(opts.fromEnv ? { fromEnv: opts.fromEnv } : {}),
    toEnv: opts.toEnv ?? ((value) => (value ? "1" : "0")),
  };
}

function numberSetting(key: string, description: string, opts: Common & {
  default: number; type: z.ZodType<number>; expects: string;
}): SettingSpec<number> {
  return {
    key, kind: "number", type: opts.type, default: opts.default,
    scopes: opts.scopes ?? ["global", "project"], description, expects: opts.expects,
    env: opts.env ?? null, secret: false, toEnv: (value) => String(value),
  };
}

function enumSetting<const O extends readonly [string, ...string[]]>(key: string, description: string, options: O, opts: Common & {
  default: O[number]; toEnv?: (value: O[number]) => string | null;
  retired?: Record<string, { to: O[number] | null; why: string }>;
  manifest?: SettingSpec["manifest"];
}): SettingSpec<O[number]> {
  return {
    key, kind: "enum", type: z.enum(options), default: opts.default, options,
    scopes: opts.scopes ?? ["global", "project"], description, expects: options.join(" | "),
    env: opts.env ?? null, ...(opts.envAliases ? { envAliases: opts.envAliases } : {}), secret: false,
    ...(opts.fromEnv ? { fromEnv: opts.fromEnv } : {}),
    toEnv: opts.toEnv ?? ((value) => value),
    ...(opts.retired ? { retired: opts.retired } : {}),
    ...(opts.manifest ? { manifest: opts.manifest } : {}),
  };
}

/** A folder of the person's: empty (the default place), or absolute once `~` and `$HOME` are expanded. */
function folderSetting(key: string, description: string, env: string): SettingSpec<string> {
  return stringSetting(key, description, {
    env, type: z.string().refine((value) => value === "" || expandPath(value) !== null),
    expects: "a full path (~/ and $HOME/ are accepted) or empty",
    // env-path.js already warns of a variable that is not a full path, and its readers go on without it.
    fromEnv: (raw) => (expandPath(raw) === null ? null : raw),
    // Never pinned into a child: it may work in another project.
    toEnv: () => null,
  });
}

/** `0|false|off|no` switches it off; any other text keeps today's default (on). */
const offWordDisables: SettingSpec["fromEnv"] = (raw) => parseBooleanWord(raw) !== false;

export const MULTI_TARGET_KILL_SWITCH_ENV = "NIRVANA_MULTI_TARGET_KILL_SWITCH";
export const MULTI_TARGET_ENGINE_ENV = "NIRVANA_MULTI_TARGET_ENGINE";

export const SETTINGS = {
  "multi_target.enabled": booleanSetting("multi_target.enabled",
    "Whether `nrv multi-target run` executes plans (false = kill switch: refuses with exit 4).",
    {
      default: true, env: MULTI_TARGET_KILL_SWITCH_ENV, envAliases: [MULTI_TARGET_ENGINE_ENV],
      // The kill switch at 1|true|on switches the engine off; the legacy opt-in
      // flag at 0|false|off does the same, and at 1 (or anything else) it
      // changes nothing, so an environment of the opt-in era keeps working.
      fromEnv: (raw, variable) => {
        const word = parseBooleanWord(raw);
        if (variable === MULTI_TARGET_KILL_SWITCH_ENV) return word === null ? raw : !word;
        return word === false ? false : null;
      },
      toEnv: (enabled) => (enabled ? "0" : "1"),
    }),

  // A plan's parts run side by side when none waits for another; each is a whole
  // agent session, so the computer holds only a few at once (harness/lib/machine-room.ts
  // holds one more back while memory or the processor is short).
  "multi_target.max_parallel": numberSetting("multi_target.max_parallel",
    "Parts of one plan that may run at the same time, when none waits for another. One more starts only while the computer has room for it.",
    { default: 3, type: z.number().int().min(1), env: "NIRVANA_MULTI_TARGET_MAX_PARALLEL", expects: "integer >= 1" }),
  // What one run of a plan may cost, as a whole; a plan's own max_cost_usd and --max-cost beat it.
  "multi_target.max_cost_usd": numberSetting("multi_target.max_cost_usd",
    "The most one run of a plan may cost, in USD: once what its parts reported reaches it, no other part starts and the plan stops, to go on with --retry-failed. 0 = no limit.",
    { default: 0, type: nonNegative, env: "NIRVANA_MULTI_TARGET_MAX_COST_USD", expects: "number >= 0 (USD)" }),
  "multi_target.machine_check": booleanSetting("multi_target.machine_check",
    "Whether a plan looks at the computer's free memory and load before it starts one more part beside those at work (false = only multi_target.max_parallel limits them).",
    { default: true, env: "NIRVANA_MULTI_TARGET_MACHINE_CHECK" }),

  "gauntlet.default_mode": enumSetting("gauntlet.default_mode",
    "Execution mode when the dispatch gets no --execution-mode.",
    ["standard", "gauntlet", "auto"], { default: "standard", env: "NIRVANA_EXECUTION_MODE" }),
  "gauntlet.default_intensity": enumSetting("gauntlet.default_intensity",
    "Gauntlet intensity when the dispatch gets no --gauntlet-intensity.",
    ["light", "balanced", "exhaustive"], { default: "balanced", env: "NIRVANA_GAUNTLET_INTENSITY" }),
  "gauntlet.evaluator": stringSetting("gauntlet.evaluator",
    "Gauntlet evaluator; empty = automatic selection (an installed squad with quality.specification_conformance, otherwise judge-x).",
    {
      env: "NIRVANA_GAUNTLET_EVALUATOR",
      type: z.string().regex(/^(|heuristic|agent-x|judge-x|squad:[^:\s]+(?::[^\s]+)?)$/),
      expects: "squad:<slug>[:<capability>] | judge-x | agent-x | heuristic | empty",
    }),
  "gauntlet.business_allowlist": stringSetting("gauntlet.business_allowlist",
    "Businesses (comma-separated slugs) allowed to run in gauntlet mode.",
    {
      env: "NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST",
      type: z.string().regex(/^$|^[A-Za-z0-9._-]+(?:\s*,\s*[A-Za-z0-9._-]+)*$/),
      expects: "comma-separated slugs (or empty)",
    }),
  "gauntlet.business_kill_switch": booleanSetting("gauntlet.business_kill_switch",
    "Turns off the business Gauntlet canary even with an allowlist.",
    { default: false, env: "NIRVANA_BUSINESS_GAUNTLET_KILL_SWITCH" }),
  "gauntlet.auto_allowed": booleanSetting("gauntlet.auto_allowed",
    "Lets auto mode choose gauntlet (otherwise auto resolves to standard).",
    { default: false, env: "NIRVANA_ALLOW_AUTO_GAUNTLET" }),
  "gauntlet.requirements_source": enumSetting("gauntlet.requirements_source",
    "Where the judge's contract comes from: brief = brief-conformance only (today's default); capability = brief-conformance plus the declared acceptance[].",
    ["brief", "capability"], { default: "brief", env: "NIRVANA_GAUNTLET_REQUIREMENTS_SOURCE" }),

  "delivery.check": booleanSetting("delivery.check",
    "Checks a delivery before it reaches the person: the second review, the verification, the quality gate with its judge, and the corrections they ask for. false = what the worker returned goes out as it is; only the value of a secret this machine holds still withholds it.",
    { default: true, env: "NIRVANA_DELIVERY_CHECK" }),
  "delivery.produces_to_rubric": booleanSetting("delivery.produces_to_rubric",
    "Passes the target's produces[] to the quality gate's rubric selector, so a research report is judged by the research rubric; a produces entry with no rubric falls back to inference by file extension. false = the judge uses only the rubric inferred from the extension.",
    { default: true, env: "NIRVANA_PRODUCES_TO_RUBRIC" }),

  // Decision models (System One): typed, calibrated answers to closed questions,
  // used for routing, runtime choice on request and the gate's fallback. See _shared/DECISION_MODELS.md.
  "decision.provider": enumSetting("decision.provider",
    "Decision model: auto (default) = the first available in the order local, typesafe, gemini, openai, subscription; a name = only that one; off = never.",
    ["auto", "local", "typesafe", "gemini", "openai", "subscription", "off"], { default: "auto", env: "NIRVANA_DECISION_PROVIDER" }),
  "decision.local_url": stringSetting("decision.local_url",
    "URL of a JEV-27B server the user started (the /v1/decide contract); empty (default) = no local model. The engine never downloads or starts it.",
    { env: "NIRVANA_DECISION_LOCAL_URL", type: z.string().regex(/^$|^https?:\/\/\S+$/), expects: "http(s)://host:port or empty" }),
  "decision.min_confidence": numberSetting("decision.min_confidence",
    "Minimum confidence (0 to 1) for the engine to act on a decision by itself; below it the decision is only a signal.",
    { default: 0.7, env: "NIRVANA_DECISION_MIN_CONFIDENCE", type: z.number().min(0).max(1), expects: "number between 0 and 1" }),

  "execution.default_runtime": stringSetting("execution.default_runtime",
    "Runtime used when the session is not identified, by a run and by the quality gate's judge; empty = first one available on PATH.",
    { env: "NIRVANA_DEFAULT_RUNTIME", type: z.string().regex(/^[A-Za-z0-9._-]*$/), expects: "runtime name (claude-code, codex, antigravity-cli, ...) or empty" }),
  // Empty is the default, and empty means PASS NOTHING: the child CLI uses what
  // its own configuration says, which is the user's default. Dispatching codex
  // is running `codex` with no `--model` and no effort; dispatching claude is a
  // bare `claude`. A value here is the user asking for something else on purpose.
  "execution.model": stringSetting("execution.model",
    "Model pinned on Nirvana spawns (--model); empty (default) = specify nothing and the CLI uses the user's default.",
    { env: "NIRVANA_MODEL", expects: "model id or alias (opus, sonnet, haiku, fable, ...) or empty" }),
  "execution.effort": stringSetting("execution.effort",
    "Effort pinned on Nirvana spawns; empty (default) = a worker on the runtime of the session that started it takes that session's effort (Claude Code, Codex), else nothing is specified and the CLI uses the user's default.",
    { env: "NIRVANA_EFFORT", expects: "low | medium | high | xhigh | max or empty" }),
  "execution.fallbacks": stringSetting("execution.fallbacks",
    "Where the work goes on when an AI program reaches its limit, in order: program[:model[@provider]][$budget], such as codex:gpt-6.1-sol$10,claude-code. Empty (default) = the run keeps its program and says why it stopped.",
    { env: "LLM_CASCADE", toEnv: () => null, expects: "programs separated by commas, or empty" }),
  "execution.child_env": enumSetting("execution.child_env",
    "Environment a dispatched agent receives: inherit = the parent process's whole environment (local default); declared = only the system base, the NIRVANA_* scope, the credentials of the runtime about to run and the env_vars that installed squads declare (the nrv serve default).",
    ["inherit", "declared"], { default: "inherit", env: "NIRVANA_CHILD_ENV" }),
  // Agents dispatching agents is bounded, and the bound is finite on purpose:
  // the failure mode is exponential. Reported from a live run — two dispatches
  // became fifteen agents, each opening its own subagents, one of them looping
  // against the project contract's orchestration rule.
  "execution.max_dispatch_depth": numberSetting("execution.max_dispatch_depth",
    "Maximum depth of a chain of agents dispatching agents; 0 = unlimited. The default 4 covers both topologies: in the terminal, business (1), seat (2) and the squad used by the seat (3); in Glance the maestro is itself a child, so everything moves down one level and the squad sits at 4.",
    { default: 4, type: nonNegativeInt, env: "NIRVANA_MAX_DISPATCH_DEPTH", expects: "integer >= 0" }),
  // A business, or a squad dispatched on its own, may ask another runtime for a
  // piece of its work (harness/lib/runtime-calls.ts). The limits are a number of
  // calls and a time, not dollars: only claude-code applies a spend ceiling.
  "execution.runtime_calls": numberSetting("execution.runtime_calls",
    "Calls to another runtime a running business or squad may make in one work, corrections included, when its brief does not say how many. 0 = none unless the brief declares them.",
    { default: 10, type: nonNegativeInt, env: "NIRVANA_RUNTIME_CALLS", expects: "integer >= 0" }),
  "execution.runtime_calls_max": numberSetting("execution.runtime_calls_max",
    "The most calls to another runtime a brief may declare for one work (its `Runtime calls` line). 0 = no work calls another runtime.",
    { default: 40, type: nonNegativeInt, env: "NIRVANA_RUNTIME_CALLS_MAX", expects: "integer >= 0" }),
  "execution.runtime_calls_parallel": numberSetting("execution.runtime_calls_parallel",
    "Calls to another runtime one work may have running at the same time.",
    { default: 3, type: z.number().int().min(1), env: "NIRVANA_RUNTIME_CALLS_PARALLEL", expects: "integer >= 1" }),
  "execution.runtime_call_timeout_min": numberSetting("execution.runtime_call_timeout_min",
    "Minutes one call to another runtime may take before it is ended.",
    { default: 10, type: z.number().positive(), env: "NIRVANA_RUNTIME_CALL_TIMEOUT_MIN", expects: "number > 0 (minutes, fractions allowed)" }),
  // The profile is a layer of defaults (profiles.ts), resolved between the
  // user's files and the engine defaults; `none` keeps the engine defaults.
  "execution.profile": enumSetting("execution.profile",
    "Performance profile: max = highest quality and highest token use; balanced = balance (recommended); economy = lowest use; none = no profile, engine defaults apply. An explicitly set key always beats the profile.",
    ["none", "max", "balanced", "economy"], { default: "none", env: "NIRVANA_PROFILE" }),
  // Measured on real runs: 76% of the plan went to re-reading context, and a
  // worker's conversation grew to 650k-870k tokens before the runtime
  // compacted it. The ceiling makes the worker compact early; its state lives
  // on disk (PROGRESS.md), so what leaves the context is tool output it has
  // already turned into files.
  // Rendering a page and reading screenshots of it is the costliest check a
  // worker can choose: one squad's verify step took 110+ captures per viewport
  // profile, each an image the model reads. The user reviews the result and
  // asks for changes; only the max profile pays for it.
  "execution.visual_checks": booleanSetting("execution.visual_checks",
    "Lets dispatched agents check their own visual work by rendering it: screenshots, capture passes across viewports, Lighthouse runs, reading images of their output. Off, whoever makes a page, a video or a sound looks at it once before delivering (nrv look: a computer and a phone, the scenes, the volume) and skips every other such step, even when a squad's workflow asks for it; the judge looks at the whole when everything is ready (quality_gate.judge_enabled visual or true). Off in every profile.",
    { default: false, env: "NIRVANA_VISUAL_CHECKS", fromEnv: (raw) => parseBooleanWord(raw) ?? raw }),
  "execution.context_window": numberSetting("execution.context_window",
    "Context ceiling, in tokens, for the agents Nirvana dispatches: above it the runtime compacts the conversation. 0 = the runtime default. Applies to claude-code (CLAUDE_CODE_AUTO_COMPACT_WINDOW) and codex (model_auto_compact_token_limit).",
    { default: 0, type: nonNegativeInt, env: "NIRVANA_CONTEXT_WINDOW", expects: "integer >= 0 (tokens)" }),
  // 2026 models read what they need when they need it (Anthropic: context on
  // demand; OpenAI: "prompting the model to read files before every edit is a
  // great way to burn context"). A whole persona pasted three times over made
  // the task 0.2% of a 169k-character prompt; the card names the file instead.
  "execution.dna_injection": enumSetting("execution.dna_injection",
    "Depth of mind-clone DNA injection: reference = a card (path, one_liner, routing) and the executor reads the file when needed; fragments = the phase's layers; full = the whole persona.",
    ["reference", "fragments", "full"], { default: "reference", env: "NIRVANA_DNA_INJECTION" }),
  // A worker that hangs (a TUI parked on a dialog, a CLI waiting on a dead
  // socket) used to keep its dispatch open forever: nothing ended it, so the
  // completion notice the orchestrating agent waits on never came. The heartbeat
  // sidecar now ends it. Sized from 213 healthy runs (2026-08-28 to 10-15): the
  // longest silent gap of a delivered run was 71.8 min, and the longest wait for
  // a first sign of life 25.5 min. These are hang detectors, never spend
  // ceilings: a run that keeps showing activity is never ended by them.
  "execution.stall_timeout_min": numberSetting("execution.stall_timeout_min",
    "Minutes of total silence (no worker output, no file written under the run folder, no hook-recorded tool activity, no live child run) after which a dispatch ends its worker and exits 76 as stalled. A hang detector, not a spend or time ceiling: a worker that keeps showing activity runs as long as it needs. 0 = off.",
    { default: 90, type: nonNegative, env: "NIRVANA_STALL_TIMEOUT_MIN", expects: "number >= 0 (minutes, fractions allowed); 0 = off" }),
  "execution.stall_no_start_min": numberSetting("execution.stall_no_start_min",
    "Minutes after the worker starts with no activity of any kind (nothing printed, written, run or dispatched) after which the dispatch ends it and exits 76 as stalled: a worker that never started. A hang detector, not a spend or time ceiling. 0 = off.",
    { default: 45, type: nonNegative, env: "NIRVANA_STALL_NO_START_MIN", expects: "number >= 0 (minutes, fractions allowed); 0 = off" }),
  // Off by default since 0.15: an interactive TUI in a terminal tab can stop on
  // a trust, permission or plan dialog that no one answers, and the headless
  // child cannot. `on` is for the owner who wants to watch workers in Orca.
  "execution.orca_workers": enumSetting("execution.orca_workers",
    "Inside Orca, run dispatched workers in visible Orca terminal tabs: off (default) = the invisible headless child, also inside an Orca terminal; on = an Orca worker terminal per dispatch, falling back to the headless child when the agent stops on a dialog.",
    ["off", "on"], {
      default: "off", env: "NIRVANA_ORCA_WORKERS",
      // The variable predates the enum as a boolean (1/true/0/false).
      fromEnv: (raw) => { const word = parseBooleanWord(raw); return word === null ? raw : word ? "on" : "off"; },
    }),
  "execution.headless_skip_permissions": booleanSetting("execution.headless_skip_permissions",
    "Headless children run with full access: every runtime skips its own CLI approvals (claude --dangerously-skip-permissions); false = restricted path.",
    { default: true, env: "NIRVANA_HEADLESS_SKIP_PERMISSIONS", fromEnv: offWordDisables }),

  // What waits for the person: the work a bot starts and each use of a
  // connector it may use only when asked (bot-approval.ts). Apps that put
  // their own tools' questions to the person read it too: skip is one switch
  // for everything on the machine that would stop to ask.
  "approvals.mode": enumSetting("approvals.mode",
    "Whether work waits for the person's approval: ask (default) = a bot's dispatch and revise, and each use of a connector it may use only when asked, wait for the person's answer; skip = they start at once, recorded in the call's events, and apps reading this setting stop asking too. A connector the bot was not given stays refused.",
    ["ask", "skip"], { default: "ask", env: "NIRVANA_APPROVALS" }),
  "briefing.template": stringSetting("briefing.template",
    "The brief template the orchestrator writes with (nrv brief templates lists them); empty = slim, or the template briefing.altitude maps to when that is set. Names: slim, standard, detailed, karpathy, or one of your own in <project>/.nirvana/brief-templates/ or ~/.nirvana/brief-templates/. Wins over briefing.altitude.",
    { default: "", env: "NIRVANA_BRIEF_TEMPLATE", type: z.string().regex(/^(|[A-Za-z0-9][A-Za-z0-9._-]*)$/), expects: "template name (slim, standard, detailed, karpathy, or your own)" }),
  "briefing.altitude": enumSetting("briefing.altitude",
    "Deprecated: use briefing.template. Read only while briefing.template is unset: outcome = the standard template; guided = standard plus a suggested structure; prescriptive = the detailed template.",
    ["outcome", "guided", "prescriptive"], { default: "outcome", env: "NIRVANA_BRIEF_ALTITUDE",
      // The default is not handed to a child: a variable reads as a stored
      // altitude there, and would pick the standard template over slim.
      toEnv: (value) => (value === "outcome" ? null : value) }),
  "glance.execution": booleanSetting("glance.execution",
    "Glance runs Messages through a child process; false = cockpit without execution.",
    { default: true, env: "NIRVANA_GLANCE_EXECUTION", fromEnv: offWordDisables }),
  // 0, like every other cap here. A ceiling is the owner's to name: it is
  // HARD, so one chosen by the engine can end a turn halfway with everything
  // spent and nothing delivered. This defaulted to 5 and was the only place
  // the engine put a number on someone else's money by itself.
  "glance.maestro_max_budget_usd": numberSetting("glance.maestro_max_budget_usd",
    "Spend ceiling in USD for one maestro turn in the Glance chat (claude --max-budget-usd); 0 = no ceiling, and that is the default.",
    { default: 0, type: nonNegative, expects: "number >= 0 (USD); 0 = no ceiling" }),

  // Enforced today only by a served Glance instance (`glance --host` beyond loopback), against
  // the log already pinned to the project (the tenant). The default (365) is the same number
  // already declared, and never wired to anything, in
  // HarnessConfigSchema.audit.project_retention_days — not a new policy. A legal document has a
  // filing deadline and an LGPD obligation: the real value is the project owner's call, made
  // via `nrv config set audit.project_retention_days <n> --scope project`.
  "audit.project_retention_days": numberSetting("audit.project_retention_days",
    "Retention days for a served project's audit log before rotation deletes the day's directory; the right value for a legal obligation (e.g. LGPD) is the owner's decision, not an engine default.",
    { default: 365, type: z.number().int().positive(), expects: "integer > 0 (days)" }),

  "runtime.provider_catalog_dir": stringSetting("runtime.provider_catalog_dir",
    "Provider catalog directories (separated by : or ; on Windows); empty = ~/.nirvana/providers and <project>/.nirvana/providers.",
    { env: "NIRVANA_PROVIDER_CATALOG_DIR", expects: "list of paths separated by the system delimiter, or empty" }),
  "runtime.allow_stale_catalog": booleanSetting("runtime.allow_stale_catalog",
    "Accepts an expired provider catalog (with a warning) instead of leaving runtime and model unresolved.",
    { default: false, env: "NIRVANA_ALLOW_STALE_CATALOG" }),

  "routing.mode": enumSetting("routing.mode",
    "How the router picks the target: agentic = an agent reads the registries; cards = one tool-less call over the compiled cards. The keyword match (BM25) only builds shortlists (nrv find, the clone search) and never decides who executes.",
    ["agentic", "cards"], {
      default: "agentic", env: "NIRVANA_ROUTING_MODE",
      // Measured on 48 labeled requests (2026-10-13): AMBIGUOUS on 42, the right business on 4 of 42.
      retired: { fast: { to: null, why: "the keyword match never decides who executes; it only builds shortlists" } },
    }),
  "routing.dense": enumSetting("routing.dense",
    "Neural arm of the keyword router (the BM25 shortlist): off; fallback = consulted only on NO_MATCH, suggests, never dispatches.",
    ["off", "fallback"], {
      default: "off", env: "NIRVANA_ROUTER_DENSE",
      fromEnv: (raw) => {
        const word = raw.trim().toLowerCase();
        if (word === "1") return "fallback";
        if (word === "0") return "off";
        return raw;
      },
      toEnv: (value) => (value === "fallback" ? "1" : "0"),
    }),
  "routing.on_router_failure": enumSetting("routing.on_router_failure",
    "When the router fails in transport (after 1 retry): agent-x-only = goes straight to agent-x (default); fail = ends without dispatching anything. The keyword match is never a fallback.",
    ["agent-x-only", "fail"], {
      default: "agent-x-only",
      retired: { cascade: { to: "agent-x-only", why: "the keyword match is never a fallback for the router; a failure goes to agent-x" } },
    }),
  "routing.jev": enumSetting("routing.jev",
    "TypeSafe's Jev classifier as the first step of --auto routing and of the voice pick: auto = on when TYPESAFE_API_KEY is configured (`nrv keys set TYPESAFE_API_KEY`, or the environment), and then the request text is sent to TypeSafe; off = never, even with the key. Without the key it has no effect.",
    ["auto", "off"], { default: "auto", env: "NIRVANA_ROUTING_JEV" }),
  "routing.timeout_ms": numberSetting("routing.timeout_ms",
    "Ceiling for one agentic router call, in milliseconds. A timeout is not retried: the dispatch goes straight to routing.on_router_failure.",
    { default: 300_000, type: z.number().int().min(1), expects: "integer > 0 (ms)", env: "NIRVANA_ROUTING_TIMEOUT_MS" }),
  "routing.effort": enumSetting("routing.effort",
    "Effort of the engine's own choices before the work: the router's call under --auto (which business or squad takes the request) and the pick of the skills the work gets. A decision, not the work: measured on 2026-12-27, the same request was routed to the same business in 30 s at low, 41 s at medium and 60 to 90 s at the session's xhigh. auto (default) = low for a short request, medium for a long one or one in several parts (no runtime offers an automatic effort of its own: Claude Code ignores 'auto', Codex takes the levels its model lists); inherit = the calling session's effort, as the work takes it.",
    ["auto", "low", "medium", "high", "xhigh", "max", "inherit"], { default: "auto", env: "NIRVANA_ROUTING_EFFORT" }),
  "routing.runs_on": stringSetting("routing.runs_on",
    "The AI program the engine's own choices before the work run on (which business or squad takes a request under --auto, which skills it gets), with its model after a colon when it is not the program's own: antigravity-cli, or antigravity-cli:<model>. For a fast, cheap model on steps that only choose; the work and its judge never run there. When it is not installed or gives no answer, the choice is made on the program of the work, as with the default: empty.",
    { env: "NIRVANA_ROUTING_RUNS_ON", expects: "a runtime, or runtime:model, or empty" }),
  "routing.reuse_hours": numberSetting("routing.reuse_hours",
    "How long the router's choice for a request is reused: the same request routed again (a scaffold, then the same dispatch with --exec; a retry) skips the router call. A changed library, routing runtime or runtime rule routes afresh. 0 = always ask the router.",
    { default: 24, type: nonNegativeInt, expects: "integer >= 0 (hours); 0 = off", env: "NIRVANA_ROUTING_REUSE_HOURS" }),
  "routing.digest_token_budget": numberSetting("routing.digest_token_budget",
    "Token budget for the routing digest (chars/4); above it the digest degrades in tiers. 0 = no ceiling (default).",
    { default: 0, type: nonNegativeInt, expects: "integer >= 0 (tokens); 0 = no ceiling" }),

  "skills.select": enumSetting("skills.select",
    "Which Agent Skills a dispatch brings besides the ones the request names: auto = those its business or squad lists, plus every one Nirvana finds the work needs, however many; declared = only the listed ones; off = none (a skill the request names still comes).",
    ["auto", "declared", "off"], {
      default: "auto", env: "NIRVANA_SKILLS_SELECT",
      retired: Object.fromEntries(["fill", "top:1", "top:2", "top:3", "top:4", "top:5"].map(old =>
        [old, { to: "auto" as const, why: "the pick has no ceiling: every skill the work needs comes" }])),
    }),
  "skills.source": enumSetting("skills.source",
    "Where a skill the engine picks on its own may come from: declared = nowhere, only the listed ones; catalog = your skill catalog; registry = the catalog, and skills.sh when nothing there fits (a few keywords are sent to skills.sh). A skill the request names is looked up on skills.sh whenever the catalog does not have it.",
    ["declared", "catalog", "registry"], { default: "catalog", env: "NIRVANA_SKILLS_SOURCE" }),
  "skills.trust": enumSetting("skills.trust",
    "The triage a skill the engine picks on its own must have: ok = no finding; review = findings to look at are accepted. A quarantined skill is never used unless released in the catalog; a skill the request names or a squad lists may have findings to look at.",
    ["ok", "review"], { default: "ok", env: "NIRVANA_SKILLS_TRUST" }),

  "tools.browser": booleanSetting("tools.browser",
    "Nirvana's web browser for every worker: Playwright CLI through `nrv browser`, attached with no question to the Chrome the person has open when it lets programs in, else to a Chrome profile kept for Nirvana, and installed on its first use. false (the default) = workers use the browser of the runtime they run on, as the person set it up there. On a computer with no Chrome, workers read public pages as text with `nrv browser read` either way.",
    { default: false, env: "NIRVANA_TOOLS_BROWSER" }),
  "tools.computer": booleanSetting("tools.computer",
    "Nirvana's computer use for every worker: the person's desktop apps through Open Computer Use and `nrv computer` (macOS 14+, Windows, Linux), with Accessibility and Screen Recording given once to its own app, and installed on its first use. false (the default) = workers use the computer use of the runtime they run on, if it has one.",
    { default: false, env: "NIRVANA_TOOLS_COMPUTER" }),

  "host.orca": enumSetting("host.orca",
    "Orca host: auto = only inside an Orca terminal; on = whenever the app responds; off = never call Orca.",
    ["auto", "on", "off"], { default: "auto", env: "NIRVANA_ORCA_HOST" }),

  "supervisor.progress_ping_sec": numberSetting("supervisor.progress_ping_sec",
    "Interval in seconds of the progress notice for a long run; 0 silences it.",
    { default: 1800, env: "NIRVANA_PROGRESS_PING_SEC", type: nonNegativeInt, expects: "integer >= 0 (seconds)" }),
  "supervisor.stall_threshold_ms": numberSetting("supervisor.stall_threshold_ms",
    "Milliseconds without activity until a run is treated as stalled (supervisor and driver heartbeat).",
    { default: 300_000, env: "NIRVANA_STALL_THRESHOLD_MS", type: z.number().int().positive(), expects: "integer > 0 (milliseconds)" }),
  "supervisor.touch_events_max": numberSetting("supervisor.touch_events_max",
    "Ceiling on artifact_touched events the heartbeat emits per headless execution; 0 turns off file reporting.",
    { default: 500, env: "NIRVANA_TOUCH_EVENTS_MAX", type: nonNegativeInt, expects: "integer >= 0 (events)" }),

  "updates.check": booleanSetting("updates.check",
    "Checks whether a new engine release exists (daily cache); false turns it off.",
    {
      default: true, scopes: ["global"], env: "NIRVANA_NO_UPDATE_CHECK",
      // The legacy variable is an opt-out: NIRVANA_NO_UPDATE_CHECK=1 means "do not check".
      fromEnv: (raw) => { const word = parseBooleanWord(raw); return word === null ? raw : !word; },
      toEnv: (check) => (check ? null : "1"),
    }),

  "updates.tidy": booleanSetting("updates.tidy",
    "After an engine update, removes what the engine keeps for itself and no longer needs, as `nrv tidy` does: its backups, trash, old copies of its skills, search cache and browser files older than 30 days, the newest copy of each kept; false keeps them.",
    { default: true, scopes: ["global"], env: "NIRVANA_TIDY_AFTER_UPDATE" }),

  "notify.on_finish": booleanSetting("notify.on_finish",
    "Shows a desktop notification when `nrv dispatch` or `nrv revise` ends, naming the project, the final state and the deliverables folder, which a click opens on macOS; false turns it off.",
    { default: true, env: "NIRVANA_NOTIFY_ON_FINISH" }),
  // What a project sees and how its agents reach Nirvana: the project's own
  // choice is in its manifest, the one for every other project in the global
  // config.yaml. Never pinned into a child: it may work in another project.
  "library.scope": enumSetting("library.scope",
    "Which library a project sees: global (default) = the businesses, squads and mind-clones of the user's library; project = only those in the project's own .nirvana folder; merge = both, the project's winning over one of the same name. A project's own choice is kept in its .nirvana/project.yaml (also `nrv init --scope`); a project with none follows the global one.",
    ["global", "project", "merge"], {
      default: "global", env: "NIRVANA_SCOPE", manifest: "scope", toEnv: () => null,
      fromEnv: (raw) => (["global", "project", "merge"].includes(raw.toLowerCase()) ? raw.toLowerCase() : null),
    }),
  // own-settings.js puts these five in the environment before a program's first line.
  "library.squads_dir": folderSetting("library.squads_dir",
    "Folder of the user's squads; empty (default) = ~/squads.", "SQUADS_DIR"),
  "library.businesses_dir": folderSetting("library.businesses_dir",
    "Folder of the user's businesses; empty (default) = ~/businesses. The mind-clones inside it (_library/dna) go with it unless library.mind_clones_dir says otherwise.", "BUSINESSES_DIR"),
  "library.mind_clones_dir": folderSetting("library.mind_clones_dir",
    "Folder of the user's mind-clones; empty (default) = _library/dna inside the businesses folder.", "DNA_LIBRARY"),
  "library.include_only": stringSetting("library.include_only",
    "The only squads and businesses of the user's library a project sees, by slug; empty (default) = all of them.",
    { env: "NIRVANA_GLOBAL_INCLUDE_ONLY", toEnv: () => null, expects: "slugs separated by commas, or empty" }),
  "library.exclude": stringSetting("library.exclude",
    "Squads and businesses of the user's library a project does not see, by slug; empty (default) = none.",
    { env: "NIRVANA_GLOBAL_EXCLUDE", toEnv: () => null, expects: "slugs separated by commas, or empty" }),
  "orchestrator.mode": enumSetting("orchestrator.mode",
    "When the agents working in a project use Nirvana: on-demand (default) = only when the request names Nirvana, or one of the user's businesses, squads or mind-clones; always = every concrete deliverable goes through it. A project's own choice is kept in its .nirvana/project.yaml (also `nrv init --orchestrators`); a project with none follows the global one. Claude Code, Codex and Antigravity are told the mode in force as a session starts; a project's own choice also rewrites the engine's note in its AGENTS.md (and in a CLAUDE.md or GEMINI.md it keeps), for every other runtime.",
    ["on-demand", "always"], { default: "on-demand", manifest: "orchestration_mode" }),
  "orchestrator.decisions": enumSetting("orchestrator.decisions",
    "Who settles an open point of a request: ask (default) = the orchestrator may ask the user what a professional default does not settle; auto = it asks nothing, decides every open point itself and reports each decision with its reason. Meant to be set per project.",
    ["ask", "auto"], { default: "ask", env: "NIRVANA_ORCHESTRATOR_DECISIONS" }),
  "orchestrator.question_timeout_min": numberSetting("orchestrator.question_timeout_min",
    "Minutes a worker waits for the person's answer to a question it asks mid-run (`nrv ask`, only in a run started with --ask-person while orchestrator.decisions is ask). Past it, the professional default the worker named stands and the run goes on; an approval (a gate, an action outside the machine, a paid spend) is refused instead.",
    { default: 15, type: z.number().min(1).max(60), env: "NIRVANA_QUESTION_TIMEOUT_MIN", expects: "number from 1 to 60 (minutes)" }),

  "budget.default_max_cost_usd": numberSetting("budget.default_max_cost_usd",
    "Cost ceiling per run in USD; 0 = unlimited.", { default: 0, type: nonNegative, expects: "number >= 0 (USD)" }),
  "budget.default_max_tokens": numberSetting("budget.default_max_tokens",
    "Token ceiling per run; 0 = unlimited.", { default: 0, type: nonNegativeInt, expects: "integer >= 0" }),
  "budget.default_max_handoffs": numberSetting("budget.default_max_handoffs",
    "Handoff ceiling per run; 0 = unlimited.", { default: 0, type: nonNegativeInt, expects: "integer >= 0" }),
  "budget.default_max_duration_seconds": numberSetting("budget.default_max_duration_seconds",
    "Maximum duration of a run in seconds; 0 = unlimited.", { default: 0, type: nonNegativeInt, expects: "integer >= 0 (seconds)" }),
  "budget.on_budget_exceeded": enumSetting("budget.on_budget_exceeded",
    "What to do when a ceiling > 0 is exceeded.", ["abort", "warn", "escalate"], { default: "warn" }),
  "budget.auto_invoke_budget_usd": numberSetting("budget.auto_invoke_budget_usd",
    "USD ceiling for the automatic invocation of a validated capability; 0 = no ceiling.", { default: 0, type: nonNegative, expects: "number >= 0 (USD)" }),
  "baselines.squad_capability_usd": numberSetting("baselines.squad_capability_usd",
    "Estimated cost of a squad capability with no estimate of its own.", { default: 0.3, type: nonNegative, expects: "number >= 0 (USD)" }),
  "baselines.business_usd": numberSetting("baselines.business_usd",
    "Estimated cost of a business with no estimate of its own.", { default: 0.8, type: nonNegative, expects: "number >= 0 (USD)" }),
  "baselines.per_handoff_usd": numberSetting("baselines.per_handoff_usd",
    "Estimated cost per handoff.", { default: 0.05, type: nonNegative, expects: "number >= 0 (USD)" }),

  // How the judge looks at the finished work. `reports` (the default) reads the
  // text deliverables (.md, .txt, .html), the reports and research whose content
  // the heuristics cannot check against the brief, and leaves code, images and
  // data files to their heuristic rubrics. `visual` looks at what a person sees:
  // images, PDFs and pictures of each HTML page. `true` does both, on every
  // gateable file. `false` keeps the offline heuristics only.
  "quality_gate.judge_enabled": {
    key: "quality_gate.judge_enabled", kind: "enum",
    // A YAML `true`/`false` written before this key had three values is still
    // valid and reads as the matching word, so every value has one spelling.
    // `off` is accepted as a spelling of `false`, the way the judge is turned off.
    type: z.union([z.boolean(), z.enum(["reports", "visual", "true", "false", "off"])])
      .transform((v) => (v === true ? "true" : v === false || v === "off" ? "false" : v)) as unknown as z.ZodType<"reports" | "visual" | "true" | "false">,
    default: "reports", options: ["reports", "visual", "true", "false"], scopes: ["global", "project"],
    description: "The LLM judge of the finished work, on the session's runtime (execution.default_runtime when there is no session; the run's with review.runtime same). It judges once, when every part is ready, against what was asked. reports (default) = reads the text deliverables (.md, .txt, .html); visual = looks at images, PDFs, the scenes of each video and pictures of each HTML page, and reads what was measured on each sound; true = reads and looks, on everything the gate covers; false = offline heuristics only. Secret-leak and file-validity checks run either way.",
    expects: "reports | visual | true | false", env: "NIRVANA_JUDGE_ENABLED", secret: false,
    fromEnv: (raw) => {
      const named = raw.trim().toLowerCase();
      if (named === "reports" || named === "visual") return named;
      const word = parseBooleanWord(raw);
      return word === null ? raw : word ? "true" : "false";
    },
    toEnv: (value) => value,
  } as SettingSpec<"reports" | "visual" | "true" | "false">,
  "quality_gate.html_layout": booleanSetting("quality_gate.html_layout",
    "Renders HTML deliverables in a headless browser at 360, 390, 768 and 1440px and sends back a page that scrolls sideways or hides its heading under a fixed navigation. Needs a Chromium-family browser and puppeteer-core in the shared store; without them the check is skipped.",
    { default: true, env: "NIRVANA_HTML_LAYOUT", fromEnv: (raw) => parseBooleanWord(raw) ?? raw }),
  "quality_gate.pdf_layout": booleanSetting("quality_gate.pdf_layout",
    "Reads where each word of a PDF deliverable landed (pdftotext -bbox, poppler) and sends back a PDF where text prints over other text or runs off the page. Without pdftotext the check is skipped.",
    { default: true, env: "NIRVANA_PDF_LAYOUT", fromEnv: (raw) => parseBooleanWord(raw) ?? raw }),
  "quality_gate.max_revisions": numberSetting("quality_gate.max_revisions",
    "Automatic corrections after a failed gate. A style finding left after them ships with _QA-RESERVATIONS.md; a serious one (secret leak, invalid file, material defect, unproven blocking criterion) gets up to 3 more rounds and is then withheld.", { default: 2, type: nonNegativeInt, expects: "integer >= 0" }),
  "quality_gate.escalate_after": numberSetting("quality_gate.escalate_after",
    "Revisions before escalating (reserved; today it follows max_revisions).", { default: 2, type: nonNegativeInt, expects: "integer >= 0" }),
  "quality_gate.rubric_fallback": stringSetting("quality_gate.rubric_fallback",
    "Rubric used when produces[] matches none.", { default: "prose_shortform", type: z.string().min(1), expects: "rubric name" }),
  // The judge returns a verdict in JSON; at the model's own default effort it
  // spent 8,700 tokens reasoning about a 1,100-character post (82 s, US$ 0.56,
  // measured 2026-11-23). `model` keeps that default; `max` sets it.
  "quality_gate.judge_effort": enumSetting("quality_gate.judge_effort",
    "Reasoning effort of the quality gate's LLM judge, on runtimes that take one (claude, codex): low | medium | high | xhigh | max, or model = the runtime's own default. The judge also starts answer-only, without tools, MCP servers, skills or hooks.",
    ["low", "medium", "high", "xhigh", "max", "model"], { default: "medium", env: "NIRVANA_JUDGE_EFFORT" }),
  "quality_gate.default_judge_model": stringSetting("quality_gate.default_judge_model",
    "Judge model; inherit = the model configured in the user's runtime.", { default: "inherit", type: z.string().min(1), expects: "model id or inherit" }),

  // The review of a solo delivery (solo-review.ts): one reviewer for the whole
  // delivery, never one per seat, decided by a rule rather than by an LLM.
  "review.policy": enumSetting("review.policy",
    "When a solo-mode delivery goes through review: always = always; rule = when the user asks, when the business manifest marks the delivery as sensitive or when the deterministic gate fails; on-request = only when the user asks or the gate fails; never = never.",
    ["always", "rule", "on-request", "never"], { default: "rule", env: "NIRVANA_REVIEW_POLICY" }),
  "review.runtime": enumSetting("review.runtime",
    "Reviewer runtime: other (default) = another installed runtime that is not paused and that no NOT_USE_* rule vetoes for this brief, falling back to the session's own when there is none or when it fails; same = the runtime of the session. A different model misses different errors. With same, the quality gate's judge also runs on the run's runtime.",
    ["other", "same"], { default: "other", env: "NIRVANA_REVIEW_RUNTIME" }),
  "review.max_rounds": numberSetting("review.max_rounds",
    "Fix rounds after a failed review; once exhausted, the delivery ships with _QA-RESERVATIONS.md.",
    { default: 1, type: nonNegativeInt, env: "NIRVANA_REVIEW_MAX_ROUNDS", expects: "integer >= 0" }),
  "bots.use": enumSetting("bots.use",
    "How the bots of a bot host (Orca, OpenMausBot, OpenBot) use Nirvana-OS: on-demand (default) = only when the request names Nirvana-OS, one of the owner's businesses, squads or mind-clones, or asks for a team; always = every concrete deliverable goes through it. A bot whose name or description names Nirvana always does.",
    ["on-demand", "always"], { default: "on-demand", env: "NIRVANA_BOTS_USE" }),

  // The admission gate's rollout switches. `verify.mode` is what the HOOKS
  // read (creation, install, activation, pack build); the explicit CLI
  // (`nrv validate`) is never governed by it — a user who asks for a verdict
  // gets the honest one. Defaults ship the gate in report-only so an existing
  // machine keeps installing what it already has.
  "verify.mode": enumSetting("verify.mode",
    "How the admission gate hooks treat a finding: report = creation reports it, install and activation keep it quiet unless they refuse; warn = every gate shows it; block = refuses a non-baselined error.",
    ["report", "warn", "block"], { default: "report", env: "NIRVANA_VERIFY_MODE" }),
  "verify.enforce_on_install": booleanSetting("verify.enforce_on_install",
    "Install refuses an entity with a non-baselined error (escape: --skip-validate).",
    { default: false, env: "NIRVANA_VERIFY_ENFORCE_ON_INSTALL" }),
  "verify.enforce_on_activate": booleanSetting("verify.enforce_on_activate",
    "`nrv activate` refuses a squad with a non-baselined error before installing dependencies (escape: --skip-verify).",
    { default: false, env: "NIRVANA_VERIFY_ENFORCE_ON_ACTIVATE" }),
} as const;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValueOf<K extends SettingKey> = (typeof SETTINGS)[K] extends SettingSpec<infer T> ? T : never;

/** The table in declaration order: the order `nrv config list` and `nrv doctor` print. */
export const SETTINGS_SCHEMA: SettingSpec[] = Object.values(SETTINGS) as SettingSpec[];
export const SETTING_KEYS: SettingKey[] = Object.keys(SETTINGS) as SettingKey[];

export function getSettingSpec(key: string): SettingSpec | undefined {
  return (SETTINGS as Record<string, SettingSpec>)[key] ?? runtimeRuleSpec(key);
}

/** The section of config.yaml with the person's rules on which AI program does what. */
export const RUNTIME_RULES = "runtime_rules";

/**
 * `runtime_rules.use_codex: "when the task is code"` sends work to a program,
 * `runtime_rules.not_use_codex` keeps work from it. One key per program, so
 * they are not in the table: a list shows the ones that are set. Which names
 * are programs is runtime-rules.ts's to say.
 */
function runtimeRuleSpec(key: string): SettingSpec | undefined {
  const match = /^runtime_rules\.((not_)?use_([a-z0-9_]+))$/.exec(key);
  if (!match) return undefined;
  const program = match[3]!.replace(/_/g, "-");
  return stringSetting(key,
    match[2] ? `When work must not run on ${program}, in the user's own words.` : `When work runs on ${program}, in the user's own words.`,
    { env: match[1]!.toUpperCase(), toEnv: () => null, expects: "a sentence saying when" });
}

/** The spec without its zod type: what a JSON consumer (the CLI, the Glance panel) gets. */
export interface SettingInfo {
  key: string;
  kind: SettingKind;
  default: SettingValue;
  scopes: SettingScope[];
  description: string;
  expects: string;
  options: string[] | null;
  env: string | null;
  envAliases: string[];
  secret: false;
}

export function settingInfo(spec: SettingSpec): SettingInfo {
  return {
    key: spec.key, kind: spec.kind, default: spec.default, scopes: [...spec.scopes], description: spec.description,
    expects: spec.expects, options: spec.options ? [...spec.options] : null, env: spec.env, envAliases: [...(spec.envAliases ?? [])], secret: false,
  };
}
