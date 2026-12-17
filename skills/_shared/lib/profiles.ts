/**
 * profiles.ts — the three performance profiles an install can pick.
 *
 * A profile is a bundle of defaults, resolved as its own layer between the
 * user's files and the engine defaults (settings.ts):
 *
 *   env > project > global > PROFILE > engine default > schema default
 *
 * So choosing `economy` moves many switches at once, and any key the user
 * sets explicitly (project, global or env) still wins over the profile.
 *
 * What a profile never sets: the model. `execution.model` reaches every
 * runtime's `--model` unchanged (only codex filters non-OpenAI ids), so one id
 * cannot be right for claude, codex and agy at once. Each runtime keeps the
 * model its own configuration names; a profile tunes what is runtime-neutral:
 * the context ceiling of a worker, the review policy, routing and the judge.
 *
 * Nor does `max` or `balanced` set the effort (they did until 0.19.36, `xhigh`
 * and `high`): a worker runs at the effort of the session that started it on
 * the same runtime, else at the one its CLI's configuration names, which is the
 * effort the person uses when they work directly. Pinning one here lowered a
 * Codex set to `xhigh` to `high` on every run of a balanced install. `economy`
 * keeps `medium`, because choosing it is asking to spend less.
 */

import type { SettingValue } from "./settings-schema.ts";

export const PROFILE_NAMES = ["max", "balanced", "economy"] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export function isProfileName(value: unknown): value is ProfileName {
  return typeof value === "string" && (PROFILE_NAMES as ReadonlyArray<string>).includes(value);
}

/** The defaults each profile brings. Every key must exist in the schema and
 *  every value must validate against it (settings-profiles.test.ts). */
export const PROFILE_PRESETS: Record<ProfileName, Readonly<Record<string, SettingValue>>> = {
  // Highest quality, highest token use: no context ceiling,
  // every delivery reviewed, two correction rounds, and agents that render
  // their visual work to check it. The reviewer runs on another installed
  // runtime when there is one, in every profile: the same model misses the same
  // errors, and the review falls back to the session's runtime when the other
  // one is absent, paused or fails.
  max: {
    "execution.context_window": 0,
    "execution.visual_checks": true,
    "review.policy": "always",
    "review.runtime": "other",
    "review.max_rounds": 2,
    "routing.mode": "agentic",
    "quality_gate.judge_enabled": "reports",
    "quality_gate.judge_effort": "model",
    "skills.select": "top:3",
    "skills.source": "registry",
  },
  // The recommended default: a 400k ceiling, review when a rule asks for it,
  // and the judge on the text deliverables (.md, .txt, .html), which the
  // offline heuristics cannot hold to the brief.
  balanced: {
    "execution.context_window": 400000,
    "review.policy": "rule",
    "review.runtime": "other",
    "review.max_rounds": 1,
    "routing.mode": "cards",
    "quality_gate.judge_enabled": "reports",
    "quality_gate.judge_effort": "medium",
    "skills.select": "fill",
    "skills.source": "catalog",
  },
  // Lowest token use: a 200k ceiling, medium effort, review only when the user
  // asks or the gate fails, no per-report judge.
  economy: {
    "execution.effort": "medium",
    "execution.context_window": 200000,
    "review.policy": "on-request",
    "review.runtime": "other",
    "review.max_rounds": 1,
    "routing.mode": "cards",
    "quality_gate.judge_enabled": "false",
    "quality_gate.judge_effort": "low",
    "gauntlet.default_intensity": "light",
    "skills.select": "declared",
    "skills.source": "declared",
  },
};

/** The value a profile sets for `key`, or undefined when it leaves the key alone. */
export function profileValue(profile: string, key: string): SettingValue | undefined {
  if (!isProfileName(profile)) return undefined;
  const preset = PROFILE_PRESETS[profile];
  return Object.prototype.hasOwnProperty.call(preset, key) ? preset[key] : undefined;
}
