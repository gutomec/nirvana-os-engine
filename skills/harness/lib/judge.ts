/**
 * judge.ts — runs the LLM judge against an artifact + rubric and returns a
 * structured verdict. Delegates the actual LLM call to host-agent-driver so
 * the harness stays runtime-agnostic.
 *
 * Phase 3 da nirvana-evolution.
 *
 * The judge prompt is constructed from the rubric body. The schema the judge
 * must return is documented in each rubric's markdown. We validate the
 * response against `JudgeOutput`; a malformed or failed call comes back with
 * `schema_valid: false`, which the gate reads as "no judge verdict" (it falls
 * back to the heuristic rubrics) rather than as a defect in the artifact.
 *
 * The verdict is not the model's to state: `ruleVerdict` derives it from the
 * critique severities and the score, so a deliverable fails only for a
 * material defect or a score below the rubric's threshold.
 *
 * Side effects: emits `judge_invoked` and `critique_generated` audit events.
 */

import type { RubricMeta } from "./rubric-selector.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import type { MediaRef } from "../../_shared/lib/media-ref.ts";
import { quotaStop } from "./quota-detector.ts";

/** The judge's call: answer-only, at the effort `quality_gate.judge_effort`
 *  names (`model` = the runtime's default, so no level is passed). A setting
 *  that cannot be read leaves the effort to the runtime. `readFiles` are the
 *  media files the judge is given by path: the driver lets it read those and
 *  nothing more, where the runtime can say so. */
export function judgeCallOpts(readFiles: string[] = []): { answerOnly: true; effort?: string; readFiles?: string[] } {
  let effort = "";
  try { effort = String(resolveSetting("quality_gate.judge_effort").value ?? ""); } catch { /* the runtime's default */ }
  return {
    answerOnly: true,
    ...(effort && effort !== "model" ? { effort } : {}),
    ...(readFiles.length ? { readFiles } : {}),
  };
}

// Lazy-load audit + host-agent-driver because they're CommonJS / async respectively.
let _audit: { emit: (e: string, payload: unknown, ctx?: unknown) => void } | null = null;
function audit() {
  if (_audit) return _audit;
  try {
    _audit = require("./audit.js");
    return _audit!;
  } catch {
    _audit = { emit: () => {} };
    return _audit!;
  }
}

let _hostDriver: typeof import("../../_shared/lib/host-agent-driver.ts") | null = null;
export async function hostDriver() {
  if (_hostDriver) return _hostDriver;
  try {
    _hostDriver = await import("../../_shared/lib/host-agent-driver.ts");
  } catch (e) {
    _hostDriver = null;
  }
  return _hostDriver;
}

/** First runtime on the driver's roster that is actually installed here. */
async function firstInstalledRuntime(driverOverride?: unknown): Promise<string | null> {
  try {
    const driver = (driverOverride as typeof import("../../_shared/lib/host-agent-driver.ts") | undefined) ?? await hostDriver();
    if (!driver || typeof driver.listRuntimes !== "function") return null;
    return driver.listRuntimes().map((r) => r.name).find((n) => driver.runtimeAvailable(n)) ?? null;
  } catch { return null; }
}

/** A setting the judge's runtime choice reads, "" when it cannot be read. */
function runtimeSetting(key: "review.runtime" | "execution.default_runtime"): string {
  try { return String(resolveSetting(key).value ?? "").trim(); } catch { return ""; }
}

/**
 * The judge's runtime. In order, skipping a runtime that is not installed:
 *
 *  1. NIRVANA_AGENT_RUNTIME, the explicit runtime of the engine's one-shot
 *     calls (the driver's detectHost reads the same variable).
 *  2. With review.runtime `same`, the runtime of the run being judged: the
 *     delivery pipeline hands it to the gate child as NIRVANA_RUNTIME.
 *  3. A runtime the brief names, then the USE_* / NOT_USE_* rules for this
 *     brief (runtime-rules.ts decideRuntime, fast mode).
 *  4. What those fall back to, a NOT_USE_* rule that matches the brief moving
 *     it: the session's runtime (`detectSessionHost`: env markers, then the
 *     process tree), then execution.default_runtime, then the run's runtime.
 *  5. null: the driver's PATH scan.
 *
 * The session comes before execution.default_runtime, as in resolveRunRuntime:
 * that setting is the runtime used "when the session is not identified", and
 * the run itself is resolved in that order. It used to stop at the session:
 * a gate started by the desktop app finds no session, so the PATH scan picked
 * the first CLI installed (claude) for a person working on antigravity-cli,
 * which failed every judge call (2026-12-15).
 *
 * review.runtime `other` changes nothing here: it names another runtime for
 * the solo review (solo-review.ts pickReviewRuntime), not for the judge.
 */
export async function resolveJudgePreferredRuntime(
  input: JudgeInput,
  opts: JudgeOpts,
  available: (runtime: string) => boolean,
): Promise<string | null> {
  let rules_mod: any;
  try {
    rules_mod = opts.__testRuntimeRules ?? await import("./runtime-rules.ts");
  } catch {
    return null;
  }
  try {
    // A name as it is written (`agy`, `claude`), canonical and installed, or null.
    const installed = (name: unknown): string | null => {
      const raw = String(name ?? "").trim();
      if (!raw) return null;
      const canonical = typeof rules_mod.canonicalRuntimeName === "function" ? String(rules_mod.canonicalRuntimeName(raw)) : raw;
      return available(canonical) ? canonical : null;
    };
    const explicit = installed(process.env.NIRVANA_AGENT_RUNTIME);
    if (explicit) return explicit;
    const runRuntime = installed(process.env.NIRVANA_RUNTIME);
    if (runRuntime && runtimeSetting("review.runtime") === "same") return runRuntime;
    const projectRoot = process.env.NIRVANA_PROJECT_ROOT || process.cwd();
    const rules = rules_mod.loadRuntimeRules(projectRoot);
    const detect = rules_mod.detectSessionHost ?? rules_mod.detectCurrentHost;
    const signal = installed(detect?.() ?? null) ?? installed(runtimeSetting("execution.default_runtime")) ?? runRuntime;
    if ((!rules || rules.length === 0) && !signal) return null;
    // Without a signal the default is the first INSTALLED runtime, never a
    // vendor literal; with none installed there is nothing to prefer.
    const defaultRuntime = signal ?? (await firstInstalledRuntime(opts.__testDriver));
    if (!defaultRuntime) return null;
    const decision = rules_mod.decideRuntime({
      brief: input.brief ?? "",
      explicitRuntime: null,
      defaultRuntime,
      rules,
      mode: "fast",
      available,
    });
    if (!decision?.runtime) return null;
    // A "default" decision with no signal is only the first installed runtime,
    // the one the driver's PATH scan finds too; a veto that moved it is kept.
    if (decision.source === "default" && !signal && decision.runtime === defaultRuntime) return null;
    return decision.runtime;
  } catch (e) {
    console.error(`[judge] runtime-rules consultation failed (${(e as Error)?.message ?? e}) — falling back to PATH-scan host detection.`);
    return null;
  }
}

export interface JudgeInput {
  rubric: RubricMeta;
  /** The text of a text deliverable, whole. Empty for a media file (`media`). */
  artifact: string;
  /** A media or binary deliverable (image, video, audio, PDF, archive): the
   *  judge is given its absolute path, type and size, and opens that one file
   *  itself. Its bytes never travel in the prompt. */
  media?: MediaRef;
  /** What a program measured on an HTML page (page-shots.ts), a video or a sound (media-look.ts), a line each. */
  measured?: string[];
  /** Which piece of a deliverable larger than one session this call holds. */
  piece?: { n: number; of: number };
  /** Pictures of an HTML page as a browser shows it (page-shots.ts), by path:
   *  given when the judgment includes looking. With an empty `artifact` the
   *  judge only looks; with the text it does both. */
  seen?: MediaRef[];
  artifact_kind?: string;
  brief?: string;
  context?: Record<string, unknown>;
  trace_id?: string;
  business_slug?: string;
  squad_name?: string;
}

export interface CriteriaScore {
  name: string;
  score: number;
  weight: number;
  rationale: string;
  severity: "low" | "medium" | "high" | null;
  fixable: boolean;
}

export interface CritiqueItem {
  id: string;
  severity: "low" | "medium" | "high";
  issue: string;
  suggested_fix: string;
}

export interface JudgeOutput {
  verdict: "pass" | "fail";
  total_score: number;
  criteria_scores: CriteriaScore[];
  critique: CritiqueItem[];
  rubric_name: string;
  judge_runtime: string;
  raw_response_chars?: number;
  schema_valid: boolean;
  schema_errors?: string[];
}

/**
 * The verdict, from the critique and the score. A deliverable fails when it has
 * a material defect (a `high` critique item) or scores below the rubric's
 * threshold; a score AT the threshold passes. Small slips are `low` items and
 * reach the author as notes, never as a fail on their own; taste is no item.
 *
 * It used to be the model's own `verdict`, under a persona told to prefer
 * "fail" at the threshold: real text deliverables scoring exactly 70 against a
 * threshold of 70 were failed and sent back for revision over wording.
 */
export function ruleVerdict(out: Pick<JudgeOutput, "total_score" | "critique">, passThreshold: number): "pass" | "fail" {
  const material = out.critique.some((c) => c.severity === "high");
  return material || out.total_score < passThreshold ? "fail" : "pass";
}

/** A gate verdict on one delivery. `not_assessed`: the judge could not give a
 *  verdict (its call failed or its answer was not the schema) while the
 *  heuristic rubrics passed. It is not a pass: "could not look" never reads
 *  as "looked and found nothing". */
export type GateVerdictValue = "pass" | "not_assessed" | "fail";

const VERDICT_SEVERITY: Record<GateVerdictValue, number> = { pass: 0, not_assessed: 1, fail: 2 };

/** The most severe of several verdicts on one delivery: fail > not_assessed >
 *  pass. A value this code does not know counts as a fail, and no verdict at
 *  all is `not_assessed`, so nothing unknown or missing becomes a pass. */
export function mostSevereVerdict(verdicts: readonly string[]): GateVerdictValue {
  if (!verdicts.length) return "not_assessed";
  let worst: GateVerdictValue = "pass";
  for (const v of verdicts) {
    const known: GateVerdictValue = Object.hasOwn(VERDICT_SEVERITY, v) ? v as GateVerdictValue : "fail";
    if (VERDICT_SEVERITY[known] > VERDICT_SEVERITY[worst]) worst = known;
  }
  return worst;
}

/** What the judge may charge for, the same for every rubric, one file or a batch.
 *  The rubrics used to score a format of their own (a hook in the first three
 *  seconds, a call to action, captions, one H1, hero then social proof): work
 *  that did exactly what the person asked was sent back until it looked like
 *  every other delivery, and a raw log was failed for having no header. The
 *  form of a deliverable is the person's, so it counts only when they asked. */
export const SCOPE_LINES = [
  `What you judge: whether the deliverable does what the brief asked, and whether`,
  `what is in it is right and works. Nothing else.`,
  `The form is not yours to judge. Format, length, structure, order, headings,`,
  `opening, closing, tone, style, wording, punctuation, pacing, visual taste,`,
  `captions, music, a call to action, a summary, a header or a legend belong to the`,
  `person and to whoever did the work. Raise one only when the brief asks for it,`,
  `and quote in the item the words that ask. When the brief does not ask, its`,
  `absence, or a choice you would not have made, is not an item at any severity and`,
  `never lowers a score.`,
  `Never ask for a change that only makes the deliverable more like others of its`,
  `type. When the brief carries the person's own words, they win over the rest of it.`,
  `A file that only supports the delivery (a log, a raw output, a capture, notes) is`,
  `judged on whether it is true, never on how it is presented.`,
];

/** How a critique item is graded: the same scale for one file or a batch. */
export const SEVERITY_LINES = [
  `Severity of each critique item:`,
  `- "high": a MATERIAL defect. A part the brief asked for is missing or unusable;`,
  `  a fact, number, name or citation is wrong or invented; the deliverable`,
  `  contradicts the brief, or contradicts itself in a way that would mislead the`,
  `  person who uses it; it claims work that was not done; a criterion the rubric`,
  `  marks as a hard gate is broken for the deliverable as a whole or on a claim it`,
  `  depends on; a size, length, duration or count the brief states (its`,
  `  "Measure:" lines, or the request's own words) is missed by more than about a`,
  `  fifth, counted in the deliverable itself, not in its notes or a rendered copy.`,
  `- "medium": a part of the request done only halfway, or something wrong that does`,
  `  not stop the deliverable from doing its job.`,
  `- "low": a small slip that is plainly wrong, such as a typo. A matter of taste is`,
  `  not an item, not even a low one.`,
  `Not defects: professional defaults the executor declared as assumptions (for`,
  `example under an "## Assumptions" heading, in any language), anything the brief`,
  `did not ask for, and choices of method, format or length the brief left open.`,
];

/** The limit of a judge that reads files one by one. The judge of a whole work
 *  (work-judge.ts) has the list of its files, and does not get this. */
const CONTENT_ONLY_LINES = [
  // The judge reads a file's text. Asked for "the post saved as UTF-8 in the
  // workspace, its full path reported", it called a saved 71-word post
  // materially defective for not stating its own path (2026-11-25).
  `You see the CONTENT of each delivered file and nothing else. What the brief asks`,
  `of the delivery around that content (that the file is saved, where, under what`,
  `name or encoding, that its path is reported, what the executor says in its`,
  `reply, that other files exist) cannot be read from the content and is checked`,
  `outside this judgment. Never raise an item for one of those, at any severity,`,
  `and never lower a score for it: a file you are reading was saved.`,
];

/** The fields of a verdict, spelled out for every rubric. Only prose-longform
 *  declares them in its body; the others say "Default" or "Same as
 *  prose-longform", so a judge that saw one of those alone made up the names of
 *  the critique fields, and an item arrived with a severity and no text. */
const OUTPUT_SCHEMA_LINES = [
  `OUTPUT SCHEMA (the default: it applies whenever the rubric declares no JSON`,
  `schema of its own). Use exactly these field names:`,
  `{`,
  `  "verdict": "pass" | "fail",`,
  `  "total_score": <0-100>,`,
  `  "criteria_scores": [`,
  `    { "name": "<criterion>", "score": <0-10>, "weight": <number>,`,
  `      "rationale": "<short>", "severity": "low"|"medium"|"high"|null,`,
  `      "fixable": true|false }`,
  `  ],`,
  `  "critique": [`,
  `    { "id": "<c1>", "severity": "high"|"medium"|"low",`,
  `      "issue": "<the concrete problem, never empty>",`,
  `      "suggested_fix": "<what to change, actionable>" }`,
  `  ]`,
  `}`,
];

function verdictLines(threshold: string): string[] {
  return [
    `Verdict: "fail" only when there is at least one "high" item or the total score`,
    `is below the pass threshold (${threshold}); otherwise "pass". A score AT the`,
    `threshold passes. Small slips never make the verdict fail on their own: list them`,
    `as "low" items so they reach the author as notes.`,
    `Score each criterion on what is there, and do not deduct twice for one problem.`,
  ];
}

function buildPersona(rubric: RubricMeta): string {
  return [
    `You are the quality judge of an autonomous multi-agent system.`,
    `You apply ONE rubric: "${rubric.display_name}".`,
    `You decide whether the deliverable does what the brief asked, and you name`,
    `what is missing, wrong or broken.`,
    ``,
    ...SCOPE_LINES,
    ``,
    `You MUST return ONLY a single JSON object matching the output schema below,`,
    `or the JSON schema the rubric declares at its end when it declares one. No`,
    `prose, no markdown fences, no preamble. JSON only.`,
    ``,
    ...OUTPUT_SCHEMA_LINES,
    ``,
    ...SEVERITY_LINES,
    ...CONTENT_ONLY_LINES,
    ``,
    ...verdictLines(String(rubric.pass_threshold)),
    ``,
    `========================`,
    `RUBRIC BODY:`,
    `========================`,
    rubric.body,
  ].join("\n");
}

/** Above this an artifact is worth flagging to the judge, so a long deliverable
 *  is not graded as if its opening were the whole of it. It is a NOTICE, never a
 *  cut: the artifact always travels whole. */
export const JUDGE_LARGE_ARTIFACT_CHARS = 30_000;

/** A media file as the judge reads it: where it is, what it is, how large. */
export function mediaRefLines(ref: MediaRef): string[] {
  return [`- path: ${ref.path}`, `- type: ${ref.type}`, `- size_bytes: ${ref.size_bytes}`];
}

/** The answer a judge gives when it cannot open a media file, instead of a
 *  verdict made up from the brief. It is no verdict: the gate reports the file
 *  as not assessed. */
export const CANNOT_INSPECT = "cannot_inspect";

const isVideo = (ref?: MediaRef | null): boolean => !!ref?.type.startsWith("video/");
const isAudio = (ref?: MediaRef | null): boolean => !!ref?.type.startsWith("audio/");

/** The pictures of a page, or of the scenes of a video (`of`), as the judge is told to use them. */
export function seenLines(seen: readonly MediaRef[], of?: MediaRef | null): string[] {
  if (isVideo(of)) return [
    `Sheets of the scenes of this video, in order. Each holds several moments of it, left to right and top to bottom, and its name says from when to when. Open each one at its path and judge what a viewer sees:`,
    ...seen.map((ref) => `- ${ref.path} (${ref.type}, ${ref.size_bytes} bytes)`),
    `Raise what is broken to the eye (text cut, covered or unreadable, a scene that is empty, black, still or repeated where it should not be) and what the brief asked to see and is not there. How you would have directed it is not an item.`,
  ];
  return [
    `Pictures of this page as a browser shows it, top to bottom, first on a computer and then on a phone. Open each one at its path and judge what a visitor sees:`,
    ...seen.map((ref) => `- ${ref.path} (${ref.type}, ${ref.size_bytes} bytes)`),
    `Raise what is broken to the eye (text cut, covered or unreadable, parts on top of each other, an empty section, a picture that did not load) and what the brief asked to see and is not there. How you would have designed it is not an item.`,
  ];
}

/** What a judge does with a video or a sound that came with what a program saw
 *  and measured on it: few programs play one, and saying "I cannot open it"
 *  left the whole file unjudged. */
export function playLines(ref: MediaRef | null | undefined, looked: boolean): string[] {
  if (!looked || !(isVideo(ref) || isAudio(ref))) return [];
  return [isVideo(ref)
    ? `Open the video itself only when your file-reading tool plays video. When it does not, judge it by its scenes and by what was measured, and never answer ${CANNOT_INSPECT} for it.`
    : `When your file-reading tool plays sound, listen to it. When it does not, judge it by what was measured and by the words heard, never answer ${CANNOT_INSPECT} for it, and say nothing of what only an ear tells (a voice, a tone, a mix).`];
}

/** What a program measured on a page, a video or a sound, as the judge is told to use it. */
export function measuredLines(measured: readonly string[], of?: MediaRef | null): string[] {
  const it = isVideo(of) ? "video" : isAudio(of) ? "sound" : "page";
  return measured.length ? [
    `Measured on this ${it} by a program. Take it as it is: it needs no check of yours, and what it covers is no reason to leave the ${it} without a verdict.`,
    ...measured.map((line) => `- ${line}`),
    `Raise one of these as a problem when it gets in the way of what the person asked for.`,
  ] : [];
}

/** A call that would fail the same way again: nobody signed in, no program, more text than it takes. */
const FAILS_AGAIN = /not (?:signed|logged) in|log ?in|authenticat|unauthori[sz]ed|ENOENT|not installed|not found|too (?:long|large|many)|context (?:window|length)/i;
/** How long a failed call waits before it is made once more. */
const JUDGE_AGAIN_MS = 2_000;
type HostDriver = typeof import("../../_shared/lib/host-agent-driver.ts");

/** One call of the judge, made once more when it failed for a reason that may
 *  have passed. A spent quota, a program that went silent (the wait was already
 *  long) and an error that would repeat are answered as they came. */
export async function callJudge(driver: Pick<HostDriver, "callHostAgentAsync">, persona: string, message: string, options: Parameters<HostDriver["callHostAgentAsync"]>[2], againMs = JUDGE_AGAIN_MS) {
  const call = await driver.callHostAgentAsync(persona, message, options);
  if (!("error" in call) || call.stalled_after_ms !== undefined || FAILS_AGAIN.test(call.error) || quotaStop(call.error)) return call;
  audit().emit("x_judge_called_again", { error: call.error.slice(0, 200) }, {});
  await new Promise((resolve) => setTimeout(resolve, againMs));
  return driver.callHostAgentAsync(persona, message, options);
}

// ── nothing is judged by a piece of it ──────────────────────────────────────
//
// A judge that sees part of a deliverable and speaks of all of it is worse than
// none. What one session cannot hold is shared among several, each with a whole
// piece, and together they see everything.

/** Pictures one session opens, at most: a program carries only so many. */
export const SESSION_PICTURES = 15;
/** Characters of deliverables in one session: about a third of a window of 200,000 tokens, the smallest in use. */
const SESSION_TEXT = 300_000;
/** The programs whose models take a million tokens. */
const WIDE_SESSION_TEXT = 1_200_000;
const WIDE_PROGRAMS: ReadonlySet<string> = new Set(["claude-code", "antigravity-cli"]);
/** The text one session on this program holds. `narrow`: the wide one was refused (an account may have the smaller window). */
export const sessionText = (runtime: string | null, narrow = false): number => (!narrow && runtime && WIDE_PROGRAMS.has(runtime) ? WIDE_SESSION_TEXT : SESSION_TEXT);
/** A call refused for holding more than the model takes. */
export const TOO_MUCH = /too (?:long|large)|context (?:window|length)|maximum context/i;

/** The text in pieces of at most `room`, cut at the end of a line where there is one. Joined, they are the text. */
export function textPieces(text: string, room: number): string[] {
  const pieces: string[] = [];
  let at = 0;
  while (text.length - at > room) {
    const line = text.lastIndexOf("\n", at + room - 1);
    const end = line >= at + room / 2 ? line + 1 : at + room;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return [...pieces, text.slice(at)];
}
export const groupsOf = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** What a session with a piece of a file is told. */
export const PIECE_LINE = "The rest of it is with other sessions, which judge it now: raise only what is wrong in what you were given, never that something is missing, unfinished or cut where your piece begins or ends.";

function buildUserMessage(input: JudgeInput): string {
  const briefBlock = input.brief ? `\n## Brief\n${input.brief}\n` : "";
  const kindBlock = input.artifact_kind ? `\n## Artifact kind\n${input.artifact_kind}\n` : "";
  const ctxBlock = input.context ? `\n## Context\n${JSON.stringify(input.context, null, 2)}\n` : "";
  if (input.media) {
    // The rule for every media file handed to a model: its path, never its
    // bytes. Without the path the judge was handed an empty block, listed the
    // delivery folder and audited every image in it, once per image.
    const looked = !!(input.seen?.length || input.measured?.length);
    return [
      `## Artifact to evaluate (a media file, given by its path)`,
      ...mediaRefLines(input.media),
      ``,
      ...(input.piece ? [`You were given part ${input.piece.n} of ${input.piece.of} of its pictures. ${PIECE_LINE}`, ``] : []),
      ...(input.seen?.length ? [...seenLines(input.seen, input.media), ``] : []),
      ...(input.measured?.length ? [...measuredLines(input.measured, input.media), ``] : []),
      ...(playLines(input.media, looked).length ? playLines(input.media, looked) : [`Its content is not in this message. Open the file at that path with your file-reading tool and judge what you see.`]),
      `Inspect ONLY ${looked ? "what is listed here" : "that file"}: do not list its folder, and do not open, audit or compare any other file. The files beside it are judged on their own.`,
      `If you cannot open a file of this type, do not guess from the brief: return {"${CANNOT_INSPECT}": "<why>"} instead of the verdict.`,
      briefBlock,
      kindBlock,
      ctxBlock,
      ``,
      `## Your task`,
      `Return the verdict JSON. No other text.`,
    ].join("\n");
  }
  return [
    `## Artifact to evaluate`,
    ...(input.piece ? [`You were given piece ${input.piece.n} of ${input.piece.of} of this file. ${PIECE_LINE}`, ``] : []),
    ...(input.seen?.length ? [...seenLines(input.seen), ``] : []),
    ...(input.measured?.length ? [...measuredLines(input.measured), ``] : []),
    // The whole artifact. This used to be `.slice(0, 30_000)` with a
    // `[…truncated…]` marker, which made the gate certify what it had not read:
    // `quality-gate.ts` hands over a file's full content, so a 300 KB report was
    // graded on its first ten percent and `gate_passed` was emitted for the file.
    // A 120-page opinion could pass on its introduction. A judge that reads part
    // of a deliverable and returns a verdict on all of it is worse than no judge,
    // because the verdict is believed. When an artifact is large enough to be
    // worth flagging, the size is stated below and on `judge_invoked`, and the
    // model is told to weigh coverage — never silently handed a fragment.
    ...(input.seen?.length && !input.artifact ? [] : [`\`\`\``, input.artifact, `\`\`\``]),
    input.artifact.length > JUDGE_LARGE_ARTIFACT_CHARS
      ? `\n> This artifact has ${input.artifact.length} characters, above ${JUDGE_LARGE_ARTIFACT_CHARS}. It was delivered WHOLE above: judge the whole, not only the beginning.\n`
      : ``,
    briefBlock,
    kindBlock,
    ctxBlock,
    ``,
    `## Your task`,
    `Return the verdict JSON. No other text.`,
  ].join("\n");
}

function validateJudgeOutput(parsed: unknown, rubric: RubricMeta): { ok: true; data: JudgeOutput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!parsed || typeof parsed !== "object") return { ok: false, errors: ["response_not_object"] };
  const o = parsed as Record<string, unknown>;
  // The judge could not open the media file it was given: no verdict, and the
  // reason says why instead of a list of missing fields.
  const cannot = typeof o[CANNOT_INSPECT] === "string" ? String(o[CANNOT_INSPECT]).replace(/\s+/g, " ").trim() : "";
  if (cannot && o.verdict === undefined) return { ok: false, errors: [`${CANNOT_INSPECT}: ${cannot.slice(0, 200)}`] };
  if (o.verdict !== "pass" && o.verdict !== "fail") errors.push("verdict_invalid");
  if (typeof o.total_score !== "number" || o.total_score < 0 || o.total_score > 100) errors.push("total_score_out_of_range");
  if (!Array.isArray(o.criteria_scores)) errors.push("criteria_scores_not_array");
  if (!Array.isArray(o.critique)) errors.push("critique_not_array");
  // A critique item with a severity and no text is not a finding: nobody can
  // read it or correct it, yet a `high` one withheld a delivery after two
  // corrections with nothing to correct. The answer is not the schema.
  else if (o.critique.some((it) => !String((it as CritiqueItem | null)?.issue ?? "").trim())) errors.push("critique_item_without_issue");
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      verdict: o.verdict as "pass" | "fail",
      total_score: o.total_score as number,
      criteria_scores: (o.criteria_scores as CriteriaScore[]).map((c) => ({
        name: String(c.name ?? ""),
        score: Number(c.score ?? 0),
        weight: Number(c.weight ?? 0),
        rationale: String(c.rationale ?? ""),
        severity: ((c.severity ?? null) as CriteriaScore["severity"]),
        fixable: Boolean(c.fixable ?? false),
      })),
      critique: (o.critique as CritiqueItem[]).map((it, i) => ({
        id: String(it.id ?? `c${i + 1}`),
        severity: ((it.severity ?? "medium") as CritiqueItem["severity"]),
        issue: String(it.issue ?? ""),
        suggested_fix: String(it.suggested_fix ?? ""),
      })),
      rubric_name: rubric.name,
      judge_runtime: "",
      schema_valid: true,
    },
  };
}

export function extractJsonFromText(text: string): unknown | null {
  // Strip markdown fences if any.
  let s = text.trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  // Find outermost { ... }
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

export interface JudgeOpts {
  mock?: boolean;
  mockOutput?: Partial<JudgeOutput>;
  timeoutMs?: number;
  /** How long a failed call waits before it is made once more. */
  againMs?: number;
  /** TEST-ONLY: replaces the lazily imported _shared host-agent-driver.
   * Must expose callHostAgentAsync (and optionally runtimeAvailable). */
  __testDriver?: unknown;
  /** TEST-ONLY: replaces the lazily imported runtime-rules module. Must
   * expose loadRuntimeRules, decideRuntime and detectSessionHost (or the
   * older detectCurrentHost). */
  __testRuntimeRules?: unknown;
}

/**
 * Mock judge — useful for unit tests and dry runs (no LLM cost).
 */
export function mockJudge(input: JudgeInput, override?: Partial<JudgeOutput>): JudgeOutput {
  const score = override?.total_score ?? 85;
  return {
    verdict: override?.verdict ?? (score >= input.rubric.pass_threshold ? "pass" : "fail"),
    total_score: score,
    criteria_scores: override?.criteria_scores ?? [
      { name: "mock", score: 8, weight: 10, rationale: "mocked", severity: null, fixable: true },
    ],
    critique: override?.critique ?? [],
    rubric_name: input.rubric.name,
    judge_runtime: "mock",
    schema_valid: true,
  };
}

/** Sessions of one judgment at the same time. */
const PARALLEL_PIECES = 4;

/** Judges one deliverable, whole: in one session, or in as many as it takes. */
export async function judge(input: JudgeInput, opts: JudgeOpts = {}): Promise<JudgeOutput> {
  if (opts.mock) return judgeSession(input, opts);
  let runtime: string | null = null;
  if (input.artifact.length > SESSION_TEXT) {
    const driver = (opts.__testDriver as HostDriver | undefined) ?? await hostDriver();
    if (driver) runtime = await resolveJudgePreferredRuntime(input, opts, (r) => { try { return typeof driver.runtimeAvailable === "function" ? driver.runtimeAvailable(r as never) : true; } catch { return true; } });
  }
  for (let narrow = false; ; narrow = true) {
    const texts = input.artifact ? textPieces(input.artifact, sessionText(runtime, narrow)) : [];
    const looks = groupsOf(input.seen ?? [], SESSION_PICTURES);
    const of = Math.max(texts.length, looks.length, 1);
    const { artifact: _all, seen: _seen, measured, ...rest } = input;
    const sessions = Array.from({ length: of }, (_, i): JudgeInput => ({ ...rest, artifact: texts[i] ?? "",
      ...(looks[i] ? { seen: looks[i] } : {}), ...(i === 0 && measured ? { measured } : {}), ...(of > 1 ? { piece: { n: i + 1, of } } : {}) }));
    const answers: JudgeOutput[] = [];
    for (const group of groupsOf(sessions, PARALLEL_PIECES)) answers.push(...await Promise.all(group.map((session) => judgeSession(session, opts))));
    if (!narrow && texts.length && sessionText(runtime) > SESSION_TEXT && answers.some((a) => !a.schema_valid && TOO_MUCH.test((a.schema_errors ?? []).join(" ")))) continue;
    return ofPieces(answers);
  }
}

/** The verdict of a deliverable judged in pieces. One piece without a verdict leaves the whole without one: it was not seen whole. */
function ofPieces(answers: JudgeOutput[]): JudgeOutput {
  const failed = answers.findIndex((a) => !a.schema_valid);
  if (failed >= 0) return answers.length === 1 ? answers[0] : { ...answers[failed], schema_errors: [`piece ${failed + 1} of ${answers.length}: ${(answers[failed].schema_errors ?? []).join(", ")}`] };
  const worst = answers.reduce((a, b) => (b.total_score < a.total_score ? b : a));
  return { ...worst, verdict: answers.some((a) => a.verdict === "fail") ? "fail" : "pass", critique: answers.flatMap((a, i) => a.critique.map((c) => (answers.length > 1 ? { ...c, id: `${i + 1}.${c.id}` } : c))) };
}

/** One session of the judge, through host-agent-driver. */
async function judgeSession(input: JudgeInput, opts: JudgeOpts): Promise<JudgeOutput> {
  audit().emit("judge_invoked", {
    rubric_name: input.rubric.name,
    artifact_chars: input.artifact.length,
    // So a verdict on a very large artifact can be told apart afterwards.
    artifact_large: input.artifact.length > JUDGE_LARGE_ARTIFACT_CHARS,
    ...(input.media ? { media_type: input.media.type, media_bytes: input.media.size_bytes } : {}),
    pass_threshold: input.rubric.pass_threshold,
    target_model: input.rubric.target_model,
  }, {
    trace_id: input.trace_id,
    business_slug: input.business_slug,
    squad_name: input.squad_name,
  });

  if (opts.mock) return mockJudge(input, opts.mockOutput);

  const driver = (opts.__testDriver as typeof import("../../_shared/lib/host-agent-driver.ts") | undefined) ?? await hostDriver();
  if (!driver) {
    return {
      verdict: "fail",
      total_score: 0,
      criteria_scores: [],
      critique: [{ id: "infra", severity: "high", issue: "host-agent-driver unavailable", suggested_fix: "run judge in mock mode or install a supported host runtime" }],
      rubric_name: input.rubric.name,
      judge_runtime: "none",
      schema_valid: false,
      schema_errors: ["no_runtime_available"],
    };
  }

  const persona = buildPersona(input.rubric);
  const userMsg = buildUserMessage(input);

  // The runtime resolveJudgePreferredRuntime names; without a signal the
  // driver keeps its PATH scan.
  const available = (r: string): boolean => {
    try { return typeof driver.runtimeAvailable === "function" ? driver.runtimeAvailable(r as never) : true; }
    catch { return true; }
  };
  const preferredHost = await resolveJudgePreferredRuntime(input, opts, available);

  const call = await callJudge(driver, persona, userMsg, {
    // No floor of our own: the driver's budget is a budget of SILENCE, and a
    // judge grading a long artifact against a seven-criterion rubric routinely
    // thinks for more than the 60s this used to allow. `claude -p
    // --output-format json` prints nothing until it is done, so those 60s were
    // a wall clock, and the verdict they produced was a runtime error.
    ...(typeof opts.timeoutMs === "number" ? { timeoutMs: opts.timeoutMs } : {}),
    ...(preferredHost ? { preferredHost } : {}),
    ...judgeCallOpts([...(input.media ? [input.media.path] : []), ...(input.seen ?? []).map((ref) => ref.path)]),
  }, opts.againMs);

  if ("error" in call) {
    return {
      verdict: "fail",
      total_score: 0,
      criteria_scores: [],
      critique: [{ id: "judge_runtime_error", severity: "high", issue: `judge LLM call failed: ${call.error}`, suggested_fix: "retry with backoff or fall back to mock" }],
      rubric_name: input.rubric.name,
      judge_runtime: "error",
      schema_valid: false,
      schema_errors: [call.error],
    };
  }

  const parsed = extractJsonFromText(call.text);
  const v = validateJudgeOutput(parsed, input.rubric);
  if (!v.ok) {
    audit().emit("critique_generated", {
      rubric_name: input.rubric.name,
      schema_valid: false,
      schema_errors: v.errors,
    }, { trace_id: input.trace_id });
    return {
      verdict: "fail",
      total_score: 0,
      criteria_scores: [],
      critique: [{ id: "schema_invalid", severity: "high", issue: `judge response did not match schema: ${v.errors.join(", ")}`, suggested_fix: "judge output rejected; treat as fail and request fresh generation" }],
      rubric_name: input.rubric.name,
      judge_runtime: call.host,
      schema_valid: false,
      schema_errors: v.errors,
      raw_response_chars: call.text.length,
    };
  }

  const result: JudgeOutput = {
    ...v.data,
    verdict: ruleVerdict(v.data, input.rubric.pass_threshold),
    judge_runtime: call.host,
    raw_response_chars: call.text.length,
  };

  audit().emit("critique_generated", {
    rubric_name: input.rubric.name,
    verdict: result.verdict,
    // What the model itself said, when the rule disagreed with it.
    ...(v.data.verdict !== result.verdict ? { model_verdict: v.data.verdict } : {}),
    total_score: result.total_score,
    critique_count: result.critique.length,
    material_count: result.critique.filter((c) => c.severity === "high").length,
    schema_valid: true,
    judge_runtime: result.judge_runtime,
  }, {
    trace_id: input.trace_id,
    business_slug: input.business_slug,
    squad_name: input.squad_name,
  });

  return result;
}

// ── batched judging ─────────────────────────────────────────────────────────
//
// One judge session per text deliverable made a software delivery with ten
// markdown documents cost ten full runtime sessions per gate round, and every
// correction round paid it again. A batch hands the judge every small text
// deliverable of the round in ONE session and takes back one verdict per
// (file, rubric) pair, in the same JudgeOutput the single-file path returns, so
// the gate's verdicts, fix lists and findings still name each file.
//
// Nothing is cut to fit: a file above JUDGE_BATCH_FILE_MAX_CHARS is judged on
// its own (whole), and the files of one batch add up to at most
// JUDGE_BATCH_MAX_CHARS, so a delivery larger than that takes more than one
// batch rather than an excerpt of each file.
//
// Media files travel by path (JudgeInput.media), so their size on disk says
// nothing about the prompt: they share a session in groups of at most
// JUDGE_BATCH_MEDIA_FILES, since the judge opens each one. A book with forty
// illustrations used to open forty sessions, one after the other.

/** Above this a file is judged on its own, never inside a batch. */
export const JUDGE_BATCH_FILE_MAX_CHARS = JUDGE_LARGE_ARTIFACT_CHARS;
/** What the files of one batched call add up to, at most. */
export const JUDGE_BATCH_MAX_CHARS = 120_000;
/** Media files one batched call opens, at most. */
export const JUDGE_BATCH_MEDIA_FILES = 5;

export interface JudgeBatchItem {
  /** Short id the judge answers with ("F1"). */
  id: string;
  /** What the judge reads as the file's name (a path relative to the delivery). */
  label: string;
  /** The text of a text file, whole; empty for a media file. */
  artifact: string;
  /** A media file: given by its absolute path, type and size (JudgeInput.media). */
  media?: MediaRef;
  /** Pictures of an HTML page (JudgeInput.seen). */
  seen?: MediaRef[];
  /** What a program measured on an HTML page (JudgeInput.measured). */
  measured?: string[];
  /** The rubrics this file is graded by (an HTML page: its content rubric and design). */
  rubrics: RubricMeta[];
}

export interface JudgeBatchInput {
  items: JudgeBatchItem[];
  brief?: string;
  trace_id?: string;
  business_slug?: string;
  squad_name?: string;
}

export type JudgeBatchResult =
  /** `cannot_inspect`: the media files the judge said it could not open, by
   *  file id, with its reason. They have no verdict, and judging them again on
   *  their own would get the same answer. */
  | { ok: true; judge_runtime: string; verdicts: Map<string, Map<string, JudgeOutput>>; cannot_inspect?: Map<string, string> }
  /** `unparseable`: the answer held no usable verdict, so the caller judges the
   *  files one by one. The other reasons say nothing would answer a second call. */
  | { ok: false; reason: "no_runtime" | "call_failed" | "unparseable"; error: string };

function buildBatchPersona(rubrics: RubricMeta[]): string {
  return [
    `You are the quality judge of an autonomous multi-agent system.`,
    `You judge SEVERAL deliverables of one delivery in one pass. Each file names the`,
    `rubric(s) it is graded by. Grade each file by its own rubric(s) alone, as if it`,
    `were the only file: a defect of one file never lowers the score of another.`,
    `You decide whether each deliverable does what the brief asked, and you name`,
    `what is missing, wrong or broken.`,
    ``,
    ...SCOPE_LINES,
    ``,
    `You MUST return ONLY a single JSON object {"verdicts": [ ... ]} with one entry`,
    `per (file, rubric) pair listed under "Your task". Each entry is`,
    `{"file": "<file id>", "rubric": "<rubric name>"} plus every field of the output`,
    `schema below, or of the JSON schema that rubric declares at its end when it`,
    `declares one. No prose, no markdown fences, no preamble. JSON only.`,
    ``,
    ...OUTPUT_SCHEMA_LINES,
    ``,
    ...SEVERITY_LINES,
    ...CONTENT_ONLY_LINES,
    ``,
    ...verdictLines("stated in the header of the rubric the entry applies"),
    ...rubrics.flatMap((r) => [
      ``,
      `========================`,
      `RUBRIC "${r.name}": ${r.display_name} (pass threshold ${r.pass_threshold})`,
      `========================`,
      r.body,
    ]),
  ].join("\n");
}

function buildBatchUserMessage(input: JudgeBatchInput): string {
  const media = input.items.some((it) => it.media);
  const inline = (it: JudgeBatchItem) => !it.media && !(it.seen?.length && !it.artifact);
  return [
    ...(input.brief ? [`## Brief`, input.brief, ``] : []),
    `## Files to evaluate`,
    // Said only when a media file is listed, so a text-only batch reads as it always did.
    `Each ${media ? "text " : ""}file is delivered WHOLE between its two markers.`,
    ...(media ? [
      `A media file is not inline: it is given by its absolute path, type and size. Open the file at that path with your file-reading tool and judge what you see.`,
      `Open ONLY the paths listed here: never list a folder, and never open, audit or compare a file that is not listed.`,
      `If you cannot open one, do not guess from the brief: give its entry as {"file": "<file id>", "${CANNOT_INSPECT}": "<why>"}.`,
    ] : []),
    ...input.items.flatMap((it) => [
      ``,
      `### File ${it.id}: ${it.label} (rubrics: ${it.rubrics.map((r) => r.name).join(", ")})`,
      ...(it.media ? [`Media file, given by its path:`, ...mediaRefLines(it.media)] : []),
      ...(it.seen?.length ? seenLines(it.seen, it.media) : []),
      ...(it.measured?.length ? measuredLines(it.measured, it.media) : []),
      ...playLines(it.media, !!(it.seen?.length || it.measured?.length)),
      ...(inline(it) ? [
        `<<<${it.id}`,
        it.artifact,
        `${it.id}>>>`,
      ] : []),
    ]),
    ``,
    `## Your task`,
    `Return {"verdicts": [...]} with exactly these entries:`,
    ...input.items.flatMap((it) => it.rubrics.map((r) => `- file "${it.id}", rubric "${r.name}"`)),
    `No other text.`,
  ].join("\n");
}

/** The verdicts of a batched answer, by file id then rubric name. An entry that
 *  names no listed pair or fails the schema is dropped (its file is judged on
 *  its own); null when the answer holds no usable entry at all. An entry that
 *  says a listed media file could not be opened goes to `cannotInspect`. */
function parseBatchAnswer(text: string, items: JudgeBatchItem[], cannotInspect?: Map<string, string>): Map<string, Map<string, JudgeOutput>> | null {
  const parsed = extractJsonFromText(text) as { verdicts?: unknown } | null;
  const list = parsed && Array.isArray(parsed.verdicts) ? parsed.verdicts : null;
  if (!list) return null;
  const byId = new Map(items.map((it) => [it.id, it]));
  const out = new Map<string, Map<string, JudgeOutput>>();
  for (const entry of list as Record<string, unknown>[]) {
    const item = byId.get(String(entry?.file ?? "").trim());
    if (!item) continue;
    const cannot = item.media && entry.verdict === undefined && typeof entry[CANNOT_INSPECT] === "string" ? String(entry[CANNOT_INSPECT]).replace(/\s+/g, " ").trim() : "";
    if (cannot) { cannotInspect?.set(item.id, cannot.slice(0, 200)); continue; }
    const named = String(entry?.rubric ?? "").trim();
    const rubric = item.rubrics.find((r) => r.name === named) ?? (item.rubrics.length === 1 && !named ? item.rubrics[0] : undefined);
    if (!rubric) continue;
    const v = validateJudgeOutput(entry, rubric);
    if (!v.ok) continue;
    const verdicts = out.get(item.id) ?? new Map<string, JudgeOutput>();
    verdicts.set(rubric.name, { ...v.data, verdict: ruleVerdict(v.data, rubric.pass_threshold), raw_response_chars: text.length });
    out.set(item.id, verdicts);
  }
  return out.size || cannotInspect?.size ? out : null;
}

/**
 * Judge several artifacts in ONE runtime session. Each verdict is derived by
 * `ruleVerdict` with its own rubric's threshold, exactly as `judge()` does, and
 * the audit records one `judge_invoked` for the session and one
 * `critique_generated` per verdict.
 */
export async function judgeBatch(input: JudgeBatchInput, opts: JudgeOpts = {}): Promise<JudgeBatchResult> {
  const rubrics = [...new Map(input.items.flatMap((it) => it.rubrics).map((r) => [r.name, r])).values()];
  const chars = input.items.reduce((n, it) => n + it.artifact.length, 0);
  const media = input.items.flatMap((it) => [...(it.media ? [it.media.path] : []), ...(it.seen ?? []).map((ref) => ref.path)]);
  const ctx = { trace_id: input.trace_id, business_slug: input.business_slug, squad_name: input.squad_name };
  audit().emit("judge_invoked", {
    rubric_name: rubrics.map((r) => r.name).join("+"),
    artifact_chars: chars,
    artifact_large: false,
    batch_files: input.items.length,
    ...(media.length ? { batch_media_files: media.length } : {}),
  }, ctx);

  if (opts.mock) {
    const verdicts = new Map(input.items.map((it) => [it.id, new Map(it.rubrics.map((r) => [r.name, mockJudge({ rubric: r, artifact: it.artifact }, opts.mockOutput)]))]));
    return { ok: true, judge_runtime: "mock", verdicts };
  }

  const driver = (opts.__testDriver as typeof import("../../_shared/lib/host-agent-driver.ts") | undefined) ?? await hostDriver();
  if (!driver) return { ok: false, reason: "no_runtime", error: "host-agent-driver unavailable" };
  const available = (r: string): boolean => {
    try { return typeof driver.runtimeAvailable === "function" ? driver.runtimeAvailable(r as never) : true; }
    catch { return true; }
  };
  const preferredHost = await resolveJudgePreferredRuntime({ rubric: rubrics[0], artifact: "", brief: input.brief }, opts, available);
  const call = await callJudge(driver, buildBatchPersona(rubrics), buildBatchUserMessage(input), {
    ...(typeof opts.timeoutMs === "number" ? { timeoutMs: opts.timeoutMs } : {}),
    ...(preferredHost ? { preferredHost } : {}),
    ...judgeCallOpts(media),
  }, opts.againMs);
  if ("error" in call) return { ok: false, reason: "call_failed", error: call.error };

  const cannotInspect = new Map<string, string>();
  const verdicts = parseBatchAnswer(call.text, input.items, cannotInspect);
  if (!verdicts) {
    audit().emit("critique_generated", { rubric_name: rubrics.map((r) => r.name).join("+"), schema_valid: false, schema_errors: ["batch_unparseable"], batch_files: input.items.length }, ctx);
    return { ok: false, reason: "unparseable", error: "the batched answer held no usable verdict" };
  }
  for (const [id, byRubric] of verdicts) {
    for (const v of byRubric.values()) {
      v.judge_runtime = call.host;
      audit().emit("critique_generated", {
        rubric_name: v.rubric_name, verdict: v.verdict, total_score: v.total_score,
        critique_count: v.critique.length, material_count: v.critique.filter((c) => c.severity === "high").length,
        schema_valid: true, judge_runtime: call.host, batch_file: id,
      }, ctx);
    }
  }
  if (cannotInspect.size) {
    audit().emit("critique_generated", { rubric_name: rubrics.map((r) => r.name).join("+"), schema_valid: false, schema_errors: [CANNOT_INSPECT], batch_files: input.items.length, cannot_inspect_files: cannotInspect.size, judge_runtime: call.host }, ctx);
  }
  return { ok: true, judge_runtime: call.host, verdicts, ...(cannotInspect.size ? { cannot_inspect: cannotInspect } : {}) };
}

export const __internal__ = { buildPersona, buildUserMessage, validateJudgeOutput, extractJsonFromText, buildBatchPersona, buildBatchUserMessage, parseBatchAnswer };
