// system-model.ts — the model a dispatch passes to a child, which is NOTHING
// unless the user pinned one.
//
// Owner doctrine (2026-09-12): no model and no effort is ever specified by
// default; the default is whatever the user's own system is set to.
// Dispatching codex means running `codex` with no `--model` and no effort, so
// codex uses what the user configured in their own codex. Dispatching claude
// means running `claude` bare, so it uses what the user configured in their own
// claude. Only when the user names a model or an effort does the dispatch carry
// one.
//
// This file used to do the opposite, for a reason that made sense at the time:
// Claude Code's `/model` is session-local, a child `claude -p` does not inherit
// it, and the judge was falling to the CLI default. The fix was to read the
// user's model from wherever it could be found and pass `--model`. Two things
// were wrong with it.
//
// It guessed from a VENDOR env var. `ANTHROPIC_MODEL` is set on many machines
// and has nothing to do with Nirvana, and the lookup below it ignored the
// runtime. Measured: with `ANTHROPIC_MODEL=claude-opus-5` exported, the
// resolver answered `opus` for every runtime, so the driver ran
// `agy --model opus`, `pi --model opus`,
// `qwen --model opus` — model ids those vendors do not have. Only the codex
// adapter guarded itself (`isOpenAiModelId`), and the Orca worker path did not
// even do that.
//
// And it read `~/.claude/settings.json`. That file is Claude Code's OWN config:
// a `claude` child reads it without being told. Passing it back as `--model`
// added nothing and made the engine the author of a decision that was never
// its to make.
//
// What is left is the explicit pin and only that: `execution.model`
// (`NIRVANA_MODEL`, or the project/global config). Empty is the default, and
// empty means the child decides.
import * as fs from "node:fs";
import * as path from "node:path";
import { hostFilesDir, resolveSetting } from "./settings.ts";

// Sanitizes a model id: strips real ANSI escapes AND ANSI fragments that leak
// into a saved value (Claude Code's `/model` can record the label in bold and
// leave "[1m]" glued to the id, e.g. "claude-fable-5[1m]" — an invalid id that
// makes the CLI fall back to the default). Returns the clean id or "" if
// nothing remains.
export function sanitizeModelId(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = String(raw);
  s = s.replace(/\x1b\[[0-9;]*m/g, "");     // real ANSI (ESC [ ... m)
  s = s.replace(/\[[0-9;]*m\]?/g, "");      // leaked fragment "[1m]" / "[22m"
  s = s.replace(/[^\x20-\x7e]/g, "").trim(); // drop non-printables
  const m = s.match(/^[A-Za-z0-9][A-Za-z0-9._-]*/); // first valid id token
  return m ? m[0] : "";
}

// Normalizes a model id to the ALIAS (opus/sonnet/haiku/fable) when it is a
// known Claude family — version-proof unlike the full id. Non-Claude models
// (gpt-*, gemini-*, custom) pass through untouched. We prefer the alias because
// it survives version bumps and is what `--model` and settings.json accept.
const CLAUDE_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;
export function toAlias(model: string): string {
  if (!model) return model;
  const m = model.toLowerCase();
  if ((CLAUDE_ALIASES as ReadonlyArray<string>).includes(m)) return m;
  const fam = m.match(/^claude-(opus|sonnet|haiku|fable)\b/);
  return fam ? fam[1] : model;
}

/** A model id as a run or a host names it, or "": an OmniRoute-style `provider/model` or `auto/best-free` is kept whole. */
export function cleanModelId(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/.test(s) ? s : "";
}

/** Set by `nrv dispatch --model` for the run's own processes: `{ "<runtime>": "<model>" }`. */
export const RUN_MODELS_ENV = "NIRVANA_RUN_MODELS";

function modelsIn(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [runtime, model] of Object.entries(raw as Record<string, unknown>)) {
    const id = cleanModelId(model);
    if (id) out[runtime] = id;
  }
  return out;
}

/**
 * The models this process's run was started with, as its session record keeps
 * them (`run_models`), so `nrv revise` continues on the same model; null when
 * the run named none.
 */
export function runModelsRecord(env: NodeJS.ProcessEnv = process.env): Record<string, string> | null {
  if (!env[RUN_MODELS_ENV]) return null;
  try {
    const models = modelsIn(JSON.parse(env[RUN_MODELS_ENV]!));
    return Object.keys(models).length ? models : null;
  } catch {
    return null;
  }
}

/** The model this run was started with for `runtime` (`nrv dispatch --model`), or null. */
export function runModel(runtime: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!runtime || !env[RUN_MODELS_ENV]) return null;
  try {
    return modelsIn(JSON.parse(env[RUN_MODELS_ENV]!))[runtime] ?? null;
  } catch {
    return null;
  }
}

/**
 * Where a host keeps the model each runtime's runs use when a run names none:
 * `<NIRVANA_HOME|~>/.nirvana/runtime-models.json`, `{ "models": { "<runtime>": "<model>" } }`.
 * Nirvana Desktop writes it for the runtimes the person set to "best of the
 * rankings", and keeps it current as the rankings change.
 */
export function runtimeModelsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(hostFilesDir(env), "runtime-models.json");
}

/** The model a host keeps for `runtime`'s runs, or null. */
export function hostModel(runtime: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!runtime) return null;
  try {
    return modelsIn((JSON.parse(fs.readFileSync(runtimeModelsFile(env), "utf8")) as { models?: unknown }).models)[runtime] ?? null;
  } catch {
    return null;
  }
}

/**
 * The model a spawn on `runtime` passes, or null.
 *
 * null is the normal answer and means "pass no model": the child CLI uses
 * whatever its own configuration says, which is the user's default. Only a
 * choice the person made names one, the most specific first:
 *
 * 1. the run's own model (`nrv dispatch --model`, for the run's runtime only);
 * 2. the model a host keeps for this runtime (`runtime-models.json`), which
 *    exists only when the person asked their host for it;
 * 3. the pin, `execution.model` / `NIRVANA_MODEL`, which applies to every
 *    runtime: a user who writes `NIRVANA_MODEL=gpt-5.3-codex` and then
 *    dispatches agy has made a mistake the engine should surface, not
 *    silently rewrite.
 *
 * Without a runtime, only the pin (what `nrv doctor` reports).
 */
export function resolveSystemModel(runtime?: string): string | null {
  const chosen = runModel(runtime) ?? hostModel(runtime);
  if (chosen) return chosen;
  const pinned = sanitizeModelId(resolveSetting("execution.model").value);
  return pinned ? toAlias(pinned) : null;
}

/** The effort level the USER PINNED, or null — same contract as the model.
 *  `low | medium | high | xhigh | max`, the levels `claude --effort` accepts
 *  and the range `model_reasoning_effort` takes in codex's own config. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: string): value is EffortLevel {
  return (EFFORT_LEVELS as ReadonlyArray<string>).includes(value);
}

/**
 * The effort this run's workers were given (`nrv dispatch --effort`, a part's
 * `effort` in a plan), over the person's setting. Of the producing work only: a
 * run asked at `low` still gets its judge and its routing at their own.
 */
export const RUN_EFFORT_ENV = "NIRVANA_RUN_EFFORT";
export function runEffort(env: NodeJS.ProcessEnv = process.env): EffortLevel | null {
  const raw = (env[RUN_EFFORT_ENV] ?? "").trim().toLowerCase();
  return isEffortLevel(raw) ? raw : null;
}

/** One level up, to `xhigh` at most: `max` is only ever the person's choice. */
export function effortAbove(level: EffortLevel): EffortLevel {
  return EFFORT_LEVELS[Math.max(EFFORT_LEVELS.indexOf(level), Math.min(EFFORT_LEVELS.indexOf(level) + 1, EFFORT_LEVELS.indexOf("xhigh")))];
}

export function resolvePinnedEffort(): EffortLevel | null {
  const raw = String(resolveSetting("execution.effort").value ?? "").trim().toLowerCase();
  if (!raw) return null;
  if (!isEffortLevel(raw)) {
    console.error(`[effort] execution.effort='${raw}' is not one of ${EFFORT_LEVELS.join(" | ")} — passing no effort.`);
    return null;
  }
  return raw;
}
