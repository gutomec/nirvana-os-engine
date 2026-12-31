// delivery-pipeline.ts — fail-closed verify → gate → deliver pipeline
// (routing-360 Phase 4.2).
//
// One pipeline for all three dispatch paths (business, squad-exec, agent-x):
// every path that produces artifacts goes through the SAME verification, the
// SAME gate surface and the SAME delivery decision.
//
// What a failed gate leads to (owner rule A, 2026-10-01):
//
//   - A SERIOUS finding keeps being corrected past quality_gate.max_revisions,
//     up to SERIOUS_EXTRA_ROUNDS more rounds; still serious after them, the
//     delivery is WITHHELD (exit 2, never `delivered`, --force-deliver
//     included). Serious = the secret-leak rubric failed; a validity rubric
//     failed (json/html/pdf/yaml-valid, image sanity); the judge reported a
//     material defect; a blocking "Done when" criterion of a business brief
//     has no claim whose evidence names a file that exists under the outputs
//     root; the solo review left a blocking criterion unconfirmed.
//   - A finding that is not serious (style, wiki-lint, structure) stops at the
//     limit and is DELIVERED WITH RESERVATIONS (exit 0, _QA-RESERVATIONS.md).
//     A caller that runs unattended may ask for `gateExhaustedPolicy:
//     "withhold"` instead.
//   - The extra rounds are granted for progress: a correction that leaves the
//     same serious findings (same rubric and file, same criterion) as the
//     round before it ends the corrections, and the delivery is withheld.
//
// Every gate round is appended to <outputsRoot>/_GATE-FINDINGS.md (run state,
// never a deliverable): each failed rubric of each file with its reasoning and
// fixes, serious or not, so the run can be followed while it corrects.
//
// A run whose ledger row turns terminal under the pipeline (`nrv run-track
// stop` marks it abandoned) stops before the next gate, judge call or
// correction, spawns nothing more and keeps the row's own state.
//
// The LLM judge follows quality_gate.judge_enabled (reports | visual | true | false);
// the heuristics cover everything else, and secret-leak and the validity
// rubrics run in both modes. The text deliverables of a round share one judge
// session (planJudgeBatches), each file keeping its own verdict.
//
// Exit-code contract (BREAKING vs pre-Phase-4 — see CHANGELOG):
//   0 = delivered (gate pass), delivered with reservations, or fail-forced
//   1 = run failed (no verifiable deliverable: nothing, or only run state)
//   2 = withheld (a serious finding, the strict policy, or the completeness
//       ceiling)
//   3 = indeterminate (zero gateable artifacts — nothing was judged;
//       no gate_passed, no delivered)
//  75 = waiting on quota (QUOTA_WAIT_EXIT): the worker, a correction or the
//       judge stopped on a spent runtime quota. Nothing more runs; the row is
//       `failed` with meta.stop_reason "quota" and meta.quota_reset_at, and
//       the supervisor resumes it at or after that time.
//
// Every outcome is also written to <outputsRoot>/_STATUS.json:
//   {state, gate: "pass"|"not_assessed"|"fail"|"skipped", serious: [], reservations, exit_code}
// with state delivered | delivered_with_reservations | withheld |
// indeterminate | failed | quota_wait, the field the dispatch reads its final
// message from. A revision adds `changed_files[]`, the deliverables it changed.
//
// Ledger: the pipeline keeps marking verifying → gated → delivered|withheld
// (never-stall guarantee, bd750d6e), renews the run's lease while it judges and
// publishes, and clears the worker's pid once the worker is done. Ledger
// failures never break a delivery.
//
// deliverAfterRuntimeError() (bottom of this file) is the entry point for a
// run whose runtime returned an error verdict: with artifacts on disk it
// recovers into this same pipeline instead of abandoning them unjudged, under
// a completeness ceiling (a crashed worker may have left half the set).
//
// DeliveryArgs.completenessCeiling caps the outcome for callers whose run was
// INTERRUPTED: the gate judges quality, never completeness, so a full
// `delivered` stays reachable only through a passing manifest verification.

import * as fs from "node:fs";
import * as path from "node:path";
import { measureStatusFields, type CheckedMeasure, type InvalidMeasure } from "./measures.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { correctionEffort } from "../../_shared/lib/host-agent-driver.ts";
import { runHeadless, runtimeAvailable, AUTONOMOUS_DIRECTIVE, type Runtime } from "./host-agent-driver.ts";
import type { DispatchRole } from "../../_shared/lib/dispatch-depth.ts";
import { scopeGuard } from "../../_shared/lib/scope-guard.ts";
import { isRunStatePath } from "../../_shared/lib/run-state.ts";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { inBuildOutput, isDependencyDirName, isDependencyNoise, isSupportingFile } from "../../_shared/lib/deliverable-noise.ts";
import { briefWorkDirs, workElsewhereRule } from "../../_shared/lib/brief-work-dirs.ts";
import { applicableChecks, checksBlock, readRunChecks, runProgramChecks, settledCriteriaNote, settledCriteriaRule, type CheckResult, type ProgramCheck } from "./program-checks.ts";
import { briefInputFiles, writeSeal } from "./delivery-seal.ts";
import { claimsContract, soloDirective } from "./business-solo.ts";
import { claimProblems, criteriaFromBrief, SERIOUS_EXTRA_ROUNDS, type ClaimProblem } from "./solo-review.ts";
import { runFolderOf } from "../../_shared/lib/run-workspace.ts";
import { detectKind } from "../../_shared/lib/surface.ts";
import { GATEABLE_EXTS, rubricsForExt } from "../scripts/quality-gate.ts";
import { FILM_EXTS, SOUND_EXTS } from "./media-look.ts";
import { spawnAllSync } from "./spawn-parallel.ts";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { defaultDotenvFiles, knownSecrets, scanText } from "../../_shared/lib/secret-scan.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { judgeScope, type HarnessConfig } from "./harness-config.ts";
import * as runLedger from "./run-ledger.ts";
import { JUDGE_BATCH_FILE_MAX_CHARS, JUDGE_BATCH_MAX_CHARS, JUDGE_BATCH_MEDIA_FILES, mostSevereVerdict } from "./judge.ts";
import { isMediaOrBinary } from "../../_shared/lib/media-ref.ts";
import { collectOwnCalls, type OwnCall } from "./own-calls.ts";
import { classify, isTransportFailure, quotaStop } from "./quota-detector.ts";
import { markCooldown } from "./cooldown-registry.ts";
import { briefWithRequest } from "./work-brief.ts";
import { accountIn, pendingAccount } from "./worker-account.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

// ── deliverable surface (moved verbatim from scripts/dispatch.ts) ─────────

/** Anti-stub floor: files under 200 bytes are drafts — EXCEPT when the brief
 * names the file explicitly (a legitimate haiku.md has ~60 bytes; the user's
 * explicit ask outweighs the size heuristic). Empty (0 bytes) never passes. */
export const MIN_DELIVERABLE_BYTES = 200;

export function briefNamedFiles(briefText: string): Set<string> {
  const out = new Set<string>();
  // name.ext with a short alphabetic extension ("haicai.md", "report.html");
  // "v7.0.0" does not match (extension requires letters).
  for (const m of briefText.matchAll(/[\p{L}\p{N}_-]+\.[a-z]{1,5}\b/giu)) out.add(m[0].toLowerCase());
  return out;
}

/** The files the worker declared as its delivery in HANDOFF.json (`files`),
 * by basename. A worker that names a file there claims it as the work, which
 * weighs what the brief naming it weighs: a 75-byte haiku the brief asked to
 * hold "nothing else" is a delivery, not a stub. Only paths under the outputs
 * root count, so a declared scratch file elsewhere changes nothing. */
export function handoffNamedFiles(projectDir: string, outputsRoot: string): Set<string> {
  const out = new Set<string>();
  try {
    const handoff = JSON.parse(fs.readFileSync(path.join(projectDir, "HANDOFF.json"), "utf8"));
    const root = path.resolve(outputsRoot);
    for (const f of Array.isArray(handoff?.files) ? handoff.files : []) {
      if (typeof f !== "string" || !f.trim()) continue;
      const abs = path.resolve(root, f);
      const rel = path.relative(root, abs);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) out.add(path.basename(abs).toLowerCase());
    }
  } catch { /* no handoff, or not JSON: the brief alone names files */ }
  return out;
}

export function isDeliverable(f: string, named: Set<string>): boolean {
  try {
    const size = fs.statSync(f).size;
    return size >= MIN_DELIVERABLE_BYTES || (size > 0 && named.has(path.basename(f).toLowerCase()));
  } catch { return false; }
}

export function listFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(full));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/** listFiles() without descending into dependency trees (deliverable-noise.ts
 *  DEPENDENCY_DIRS): a `node_modules` holds tens of thousands of files and
 *  none of them is the run's work. */
export function listWorkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!isDependencyDirName(e.name)) out.push(...listWorkFiles(full)); }
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/** Legacy text-only gate surface (.md/.txt/.json). Kept exported because the
 * pre-Phase-4 tests pin it; the pipeline itself gates gateableFiles(). */
export function nonStubText(dir: string, named: Set<string>): string[] {
  return listFiles(dir).filter(f => /\.(md|txt|json)$/i.test(f) && isDeliverable(f, named));
}

/**
 * True when a path under an outputs root holds RUN STATE rather than work
 * product. Three sources, none of them a name list invented here:
 *
 *  - `isRunStateFile` (skills/_shared/lib/run-plumbing.ts) — what the run
 *    writes about itself: the worker's `_CLAIMS.json`, the
 *    gate's `_QA-RESERVATIONS.md`, `_STATUS.json` and `_GATE-FINDINGS.md`,
 *    `_work/`, `_review/`, the prompt, the session. The one list every
 *    counter, gate, verifier, report and export asks, so a run that left only
 *    these is not a delivery.
 *  - `isRunStatePath` (skills/_shared/lib/run-state.ts) — the canonical list
 *    the installer, the uninstaller and the pack builder already read. An
 *    outputs root may belong to a squad or to a business, so every kind is
 *    asked. Asked ONE KIND AT A TIME, never kindless: the kindless branch
 *    matches bare first segments, and run-state.ts documents what that cost
 *    the last time — `memory/projects` collapsing to `memory` took
 *    `memory/permanent.md` out of forty-six businesses.
 *  - a DIRECTORY segment opening with `.` or `_` — the two namespaces the
 *    engine reserves for itself.
 */
const RUN_STATE_KINDS = ["squads", "businesses", "mind-clones"] as const;

function isRunStateUnderOutputs(rel: string): boolean {
  if (isRunStateFile(rel)) return true;
  if (RUN_STATE_KINDS.some(kind => isRunStatePath(rel, kind))) return true;
  const segs = rel.split(/[\\/]/).filter(Boolean);
  return segs.slice(0, -1).some(s => s.startsWith(".") || s.startsWith("_"));
}

/**
 * True when a path sits inside a CAPTURED ENTITY — a squad, business or
 * mind-clone copied whole into the outputs root (`detectKind` finds its
 * manifest there). The run put those bytes on disk; it did not write them.
 *
 * Why identity and not the name: in trace 70341260 the directory was called
 * `backup-before`, so a reserved-prefix convention would have missed it — a
 * rule that needs the offending agent's cooperation is a request, not a rule.
 * A copied squad carries `squad.yaml` whatever the directory is called.
 */
function insideCapturedEntity(root: string, rel: string, memo: Map<string, boolean>): boolean {
  const dirs = rel.split(/[\\/]/).filter(Boolean).slice(0, -1);
  let acc = "";
  for (const seg of dirs) {
    acc = acc ? `${acc}/${seg}` : seg;
    let hit = memo.get(acc);
    if (hit === undefined) {
      hit = detectKind(path.join(root, acc)) !== null;
      memo.set(acc, hit);
    }
    if (hit) return true;
  }
  return false;
}

/** The Phase 4 gate surface: every non-stub artifact whose extension the
 * quality gate knows how to judge (quality-gate.ts GATEABLE_EXTS — includes
 * .html, .yaml/.yml, code and images), minus what the run did not write.
 *
 * Run state is dropped outright — it is never a deliverable, and if dropping
 * it empties the surface the outcome is INDETERMINATE, which is the honest
 * answer. So is dependency noise (deliverable-noise.ts): installed packages,
 * caches, lockfiles and licence texts the brief did not ask for. Build output
 * (`dist/`, `build/`, `out/`) is dropped while a source tree is left to judge
 * and kept when it IS the delivery. A captured entity is dropped only while
 * the run has work of its own left to judge: when the entity IS the
 * deliverable (a run asked to build a squad) it stays, so these filters can
 * narrow noise and never silence signal. */
export function gateableFiles(dir: string, named: Set<string>): string[] {
  const all = listWorkFiles(dir).filter(f =>
    GATEABLE_EXTS.has(path.extname(f).toLowerCase()) && isDeliverable(f, named));
  const own = all.filter(f => {
    const rel = path.relative(dir, f);
    return !isRunStateUnderOutputs(rel) && !isDependencyNoise(rel, named);
  });
  const sources = own.filter(f => !inBuildOutput(path.relative(dir, f)));
  const pool = sources.length > 0 ? sources : own;
  const memo = new Map<string, boolean>();
  const authored = pool.filter(f => !insideCapturedEntity(dir, path.relative(dir, f), memo));
  return authored.length > 0 ? authored : pool;
}

/** Non-stub artifacts under `outputsRoot` that are work, not run state — the
 * SAME discovery runDelivery uses for its `produced` list. The runtime-error
 * salvage path asks this (never a second scanner) whether a not-ok run left
 * anything worth judging: a worker that died leaving only `_work/` did not,
 * and neither did one that left only an installed `node_modules`. */
export function candidateArtifacts(outputsRoot: string, brief: string): string[] {
  return producedFiles(outputsRoot, briefNamedFiles(brief));
}

/** The work under an outputs root: non-stub, not run state, not dependency noise. */
function producedFiles(outputsRoot: string, named: Set<string>): string[] {
  return listWorkFiles(outputsRoot).filter(f => {
    const rel = path.relative(outputsRoot, f);
    return isDeliverable(f, named) && !isRunStateFile(rel) && !isDependencyNoise(rel, named);
  });
}

// ── gate runner ───────────────────────────────────────────────────────────

export interface GateRunOpts {
  gateScript: string;
  /** true → heuristic rubrics only (--offline). false → judge path
   * (--with-revisions, no --offline). */
  offline: boolean;
  /** produces[] slugs forwarded to the judge's rubric selector. */
  produces?: string[];
  /** The brief, on disk, for the judge to grade the artifact against it. */
  briefFile?: string;
  /** Judge mode only: the extensions the judge takes. A file outside the set
   *  keeps its offline heuristic rubrics. Absent = the judge takes every file. */
  judgeExts?: ReadonlySet<string>;
  /** Judge mode only: the judge also looks at pictures of each HTML page
   *  (quality-gate.ts --look). */
  look?: "visual" | "full";
  /** Files that only support the delivery (isSupportingFile): checked for a
   *  leaked secret and a broken file, never sent to the judge. */
  supporting?: ReadonlySet<string>;
  /** The judge's passes of the earlier rounds of this delivery, by file. One
   *  whose bytes did not change keeps its verdict; this run adds its own. */
  approved?: ApprovedFiles;
  /** Env for the gate child (trace/project/business ids for its audit emit). */
  env?: Record<string, string | undefined>;
  /** Called before each file is judged (the pipeline renews the run's lease
   *  here: a judge on a long report can think for minutes per file). */
  beforeFile?: (file: string) => void;
  /** Called before each batched judge session (planJudgeBatches), with its files. */
  beforeBatch?: (files: string[]) => void;
  /** Told one line before each judge call (which files, and where they stand
   *  among the round's judged files: "file 8 of 40") and for each file whose
   *  verdict is taken from a byte-identical one, so a long gate says how far
   *  it is. */
  progress?: (line: string) => void;
  /** How a file is named in those lines; default its base name. */
  label?: (file: string) => string;
  /** Asked before every gate call, batched or not: true ends the gate run at
   *  once, with nothing more spawned (the run was stopped under it). */
  shouldStop?: () => boolean;
}

/**
 * The `produces[]` slugs the judge's rubric selector receives.
 *
 * `deliveryArgs()` never passed `produces`, so `selectRubricsForProduces` was
 * always called with `[]` and every deliverable — a landing page, a dataset, a
 * video script — was judged by `prose_shortform`. The declaration exists on both
 * sides (a squad capability's `produces`, a business manifest's), so the fix is
 * to forward it; `delivery.produces_to_rubric` gates the forwarding because the
 * rubrics cover roughly 45 of the 3.024 slugs the library declares, and a slug
 * with no rubric must degrade to the fallback, never to a refusal.
 *
 * On by default: a produces slug with no rubric falls back to the rubric the
 * file's extension implies (quality-gate.ts), never to a refusal. Off returns
 * `[]`, and the judge uses the extension's rubric for every file.
 */
export function producesForRubric(produces: readonly string[] | null | undefined, enabled: boolean): string[] {
  if (!enabled) return [];
  const slugs = (produces ?? []).map(slug => String(slug ?? "").trim()).filter(Boolean);
  return [...new Set(slugs)];
}

/** The deliverables `judge_enabled: "reports"` sends to the LLM judge: the
 *  text deliverables, reports and research the offline heuristics cannot hold
 *  to the brief, HTML reports and screenplays (.fountain) included. Images and
 *  PDFs keep their heuristics here; with `judge_enabled: true` the judge gets
 *  them by path (media-ref.ts) and opens them itself. */
export const REPORT_EXTS: ReadonlySet<string> = new Set([".md", ".txt", ".html", ".fountain"]);

/** The deliverables a person sees or hears: what `judge_enabled: "visual"` sends
 *  to the judge, an HTML page as pictures of it (page-shots.ts), a video as
 *  sheets of its scenes and a sound as what was measured on it (media-look.ts). */
export const VISUAL_EXTS: ReadonlySet<string> = new Set([".html", ".png", ".jpg", ".jpeg", ".webp", ".pdf", ...FILM_EXTS, ...SOUND_EXTS]);

/** Rubrics whose failure is SERIOUS (owner rule A): a leaked secret, or a file
 *  that is not what its extension promises. Style, wiki-lint and structure
 *  findings are not here, and a failure among them stops at the normal limit. */
export const SERIOUS_RUBRICS: ReadonlySet<string> = new Set([
  "secret-leak", "json-valid", "html-valid", "pdf-valid", "media-valid", "yaml-valid", "brief-fidelity",
]);

/** What a file that only supports the delivery is checked for: a leaked secret,
 *  and that it is what its extension promises. */
function supportingRubrics(file: string): string[] {
  return rubricsForExt(path.extname(file)).filter(r => SERIOUS_RUBRICS.has(r));
}

/** One failed rubric on one file, in the words the gate gave. */
export interface GateFinding {
  rubric: string;
  reasoning: string;
  fixes: string[];
  /** A secret, an invalid file or a material defect (SERIOUS_RUBRICS, or the
   *  judge's own critique of that rubric holds a `high` item). */
  serious: boolean;
}

export interface GateFail {
  file: string;
  fixes: string[];
  /** Names of the rubrics that failed on this file. */
  failedRubrics: string[];
  /** The judge reported a material defect (a `high` critique item). */
  material: boolean;
  /** Every failed rubric with its reasoning: what `_GATE-FINDINGS.md` records. */
  findings?: GateFinding[];
  /** The issues of the judge's `high` critique items. */
  materialIssues?: string[];
  /** The judge was asked to grade this file and gave no verdict, so the
   *  heuristic rubrics decided it without reading the brief: why, as the gate
   *  said it (`judge_no_verdict`). */
  judgeNoVerdict?: string;
}

export interface GateRun {
  pass: boolean;
  fails: GateFail[];
  /** How each file was REALLY judged: "judge" only when the judge returned a
   *  verdict; a judge that gave none falls back to the heuristics, and says so. */
  modes: Record<string, "judge" | "heuristic">;
  /** Set only when `shouldStop` ended the run before every file was judged. */
  stopped?: true;
  /** The judge could not run because its runtime's quota is spent: the files
   *  it should have graded have no verdict, and the run decides nothing. */
  judgeQuota?: { resetAt: string; hint: string };
  /** Files the judge was asked to grade and gave no verdict on (a failed call,
   *  an answer that was not the schema) while the heuristics passed them:
   *  NOT_ASSESSED, with the reason. Never a pass. */
  notAssessed?: Record<string, string>;
}

/**
 * The judged files that share one judge session (quality-gate.ts --batch):
 * text files small enough to travel whole beside others
 * (JUDGE_BATCH_FILE_MAX_CHARS), grouped up to JUDGE_BATCH_MAX_CHARS, and media
 * files, which travel by path, in groups of JUDGE_BATCH_MEDIA_FILES. A file left
 * alone (a text too large, or the only one of its group) keeps its own call, so
 * nothing is ever cut to fit. Text sizes are bytes on disk, never fewer than
 * the characters the judge reads.
 */
export function planJudgeBatches(files: string[]): string[][] {
  const batches: string[][] = [];
  const media: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const f of files) {
    let bytes: number;
    try { bytes = fs.statSync(f).size; } catch { continue; }
    if (isMediaOrBinary(f)) { media.push(f); continue; }
    if (bytes > JUDGE_BATCH_FILE_MAX_CHARS) continue;
    if (current.length && size + bytes > JUDGE_BATCH_MAX_CHARS) { batches.push(current); current = []; size = 0; }
    current.push(f);
    size += bytes;
  }
  if (current.length) batches.push(current);
  for (let i = 0; i < media.length; i += JUDGE_BATCH_MEDIA_FILES) batches.push(media.slice(i, i + JUDGE_BATCH_MEDIA_FILES));
  return batches.filter(b => b.length > 1);
}

/** The judged files that repeat another one byte for byte, each mapped to the
 *  first of its kind in `files` order: its verdict is that file's, so the judge
 *  is not paid twice for the same bytes in one round. Only files of the same
 *  extension (graded by the same rubrics) and the same size are hashed. An HTML
 *  page is never a copy: its layout check reads the files around it, which may
 *  differ. */
export function byteIdenticalCopies(files: string[]): Map<string, string> {
  const bySize = new Map<string, string[]>();
  for (const f of new Set(files)) {
    const ext = path.extname(f).toLowerCase();
    if (ext === ".html") continue;
    let size: number;
    try { size = fs.statSync(f).size; } catch { continue; }
    const key = `${ext} ${size}`;
    bySize.set(key, [...(bySize.get(key) ?? []), f]);
  }
  const copies = new Map<string, string>();
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const first = new Map<string, string>();
    for (const f of group) {
      let hash: string;
      try { hash = createHash("sha256").update(fs.readFileSync(f)).digest("hex"); } catch { continue; }
      const seen = first.get(hash);
      if (seen) copies.set(f, seen); else first.set(hash, f);
    }
  }
  return copies;
}

/** What an unchecked delivery (delivery.check off) is still looked at for: the
 *  value of a secret this machine holds, in the files the gate looks for one. */
function leakRun(files: string[], projectRoot: string): GateRun {
  const known = knownSecrets({ env: process.env, dotenvFiles: defaultDotenvFiles({ cwd: process.cwd(), projectRoot }) });
  const fails: GateFail[] = [];
  for (const file of files) {
    if (!rubricsForExt(path.extname(file)).includes("secret-leak")) continue;
    let content: string;
    try { content = fs.readFileSync(file, "utf8"); } catch { continue; }
    const names = [...new Set(scanText(content, known).flatMap(f => (f.kind === "known" ? [f.name] : [])))];
    if (!names.length) continue;
    const reasoning = `The file contains the value of a secret this machine holds: ${names.join(", ")}.`;
    const fixes = names.map(n => `Remove the value of ${n} from the file (refer to it by name, or leave it out).`);
    fails.push({ file, fixes, failedRubrics: ["secret-leak"], material: false, findings: [{ rubric: "secret-leak", reasoning, fixes, serious: true }] });
  }
  return { pass: fails.length === 0, fails, modes: {} };
}

/** Judge sessions that run side by side. Each is one answer-only call of the runtime. */
export const JUDGE_PARALLEL_SESSIONS = 4;

/** A judged file that passed, with the hash of the bytes the judge read. */
export type ApprovedFiles = Map<string, { hash: string; v: any }>;

export function fileHash(file: string): string | null {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return null; }
}

/** A failed file's record, from the verdict the gate printed (null when it printed none). */
function gateFailOf(file: string, v: any): GateFail {
  const fixes: string[] = [];
  const failedRubrics: string[] = [];
  const findings: GateFinding[] = [];
  for (const r of v?.results || []) {
    if (r.passed || r.skipped) continue;
    const ruleFixes: string[] = Array.isArray(r.fix_list) ? r.fix_list.map(String) : [];
    fixes.push(...ruleFixes);
    if (r.name) failedRubrics.push(String(r.name));
    findings.push({
      rubric: String(r.name ?? "unknown"), reasoning: String(r.reasoning ?? ""), fixes: ruleFixes,
      serious: SERIOUS_RUBRICS.has(String(r.name)) || r.material === true,
    });
  }
  if (!v) findings.push({ rubric: "gate", reasoning: "the gate printed no verdict for this file", fixes: [], serious: false });
  const high = Array.isArray(v?.critique) ? v.critique.filter((c: any) => c?.severity === "high") : [];
  const noVerdict = Array.isArray(v?.judge_no_verdict?.reasons) ? v.judge_no_verdict.reasons.map(String).join("; ") : "";
  return {
    file, fixes, failedRubrics, material: high.length > 0, findings, materialIssues: high.map((c: any) => String(c?.issue ?? "")).filter(Boolean),
    ...(noVerdict ? { judgeNoVerdict: noVerdict } : {}),
  };
}

/** The failed files the heuristics decided because the judge gave no verdict,
 *  relative to the outputs root, with the reason. */
export function judgeNoVerdictFiles(run: Pick<GateRun, "fails">, outputsRoot: string): Array<{ file: string; reason: string }> {
  return run.fails.filter(fl => fl.judgeNoVerdict).map(fl => ({
    file: (path.relative(outputsRoot, fl.file) || path.basename(fl.file)).replace(/\\/g, "/"),
    reason: fl.judgeNoVerdict!,
  }));
}

/** What a correction, the findings and the reservations say under a file the
 *  heuristics decided in the judge's place. */
export const JUDGE_NO_VERDICT_NOTE = "The judge gave no verdict on this file, so these points come from offline rules that do not read the brief.";

/** Run the quality gate over each artifact; collect fix lists for failures.
 * Accepts a bare script path (legacy signature, offline heuristics) or full
 * GateRunOpts. Parses the normalized verdict {status, mode, results[]}.
 *
 * The files the judge takes go first, batched (planJudgeBatches): ONE judge
 * session per batch instead of one per file, each file still with its own
 * verdict. A file the batch did not decide (its answer did not parse, or the
 * batch child crashed) is judged by a call of its own, as every file was before.
 * A judged file that repeats another byte for byte (byteIdenticalCopies) takes
 * that file's verdict and is not judged again, and so does one the judge passed
 * in an earlier round and no correction touched (opts.approved). The sessions
 * run JUDGE_PARALLEL_SESSIONS at a time. */
export function runGateOnce(files: string[], gate: string | GateRunOpts): GateRun {
  const opts: GateRunOpts = typeof gate === "string" ? { gateScript: gate, offline: true } : gate;
  const fails: GateFail[] = [];
  const modes: GateRun["modes"] = {};
  const judged = (f: string) => !opts.offline && !opts.supporting?.has(f) && (opts.judgeExts === undefined || opts.judgeExts.has(path.extname(f).toLowerCase()));
  const judgeFlags = [
    ...(opts.produces?.length ? [`--produces=${opts.produces.join(",")}`] : []),
    ...(opts.briefFile ? [`--brief-file=${opts.briefFile}`] : []),
    ...(opts.look ? [`--look=${opts.look}`] : []),
  ];
  const spawnGates = (calls: string[][]) => spawnAllSync(calls.map(argv => [opts.gateScript, ...argv]), { ...process.env, ...(opts.env ?? {}) });
  const stopped = (): GateRun => ({ pass: false, fails, modes, stopped: true });

  const decided = new Map<string, { v: any; failed: boolean }>();
  // What the judge passed in an earlier round and nobody changed since. An HTML
  // page is judged again: its layout check reads the files around it.
  for (const f of files.filter(judged)) {
    const before = opts.approved?.get(f);
    if (before && path.extname(f).toLowerCase() !== ".html" && before.hash === fileHash(f)) decided.set(f, { v: before.v, failed: false });
  }
  if (decided.size) opts.progress?.(`gate: ${decided.size} file(s) the judge passed did not change; their verdicts stand`);

  // Progress over the judged files of this round, in the order they are sent.
  const judgedFiles = files.filter(f => judged(f) && !decided.has(f));
  const copyOf = byteIdenticalCopies(judgedFiles);
  const label = opts.label ?? ((f: string) => path.basename(f));
  const placed = new Set<string>();
  const place = (batch: string[]): number => { const from = placed.size + 1; for (const f of batch) placed.add(f); return from; };

  // Every judge session of the round: the batches, then each file that travels alone.
  const batches = planJudgeBatches(judgedFiles.filter(f => !copyOf.has(f)));
  const inBatch = new Set(batches.flat());
  const sessions = [...batches, ...judgedFiles.filter(f => !copyOf.has(f) && !inBatch.has(f)).map(f => [f])];
  for (let at = 0; at < sessions.length; at += JUDGE_PARALLEL_SESSIONS) {
    if (opts.shouldStop?.()) return stopped();
    const group = sessions.slice(at, at + JUDGE_PARALLEL_SESSIONS);
    // The longest wait is told last: the lease it renews covers the whole group.
    for (const session of group) if (session.length === 1) opts.beforeFile?.(session[0]);
    for (const session of group) if (session.length > 1) opts.beforeBatch?.(session);
    for (const session of group) {
      const from = place(session);
      opts.progress?.(session.length > 1
        ? `gate: judging files ${from}-${from + session.length - 1} of ${judgedFiles.length} in one session (${session.map(label).join(", ")})`
        : `gate: judging file ${from} of ${judgedFiles.length} (${label(session[0])})`);
    }
    const results = spawnGates(group.map(session => session.length > 1
      ? ["--batch", "--auto", "--with-revisions", ...judgeFlags, ...session]
      : [session[0], "--auto", "--with-revisions", ...judgeFlags]));
    for (const [i, session] of group.entries()) {
      const g = results[i];
      let out: any = null;
      try { out = JSON.parse(g.stdout); } catch { out = null; }
      // The judge's runtime is out of quota: every judged file would fail the
      // same way, one call each. The run stops here and says it could not judge.
      if (out?.judge_unavailable?.reason === "quota") return { pass: false, fails, modes, judgeQuota: judgeQuotaOf(out.judge_unavailable) };
      if (session.length === 1) { decided.set(session[0], { v: out, failed: g.status !== 0 }); continue; }
      if (g.status !== 0 || out?.mode !== "batch" || !out.verdicts || typeof out.verdicts !== "object") continue;
      for (const f of session) {
        const v = out.verdicts[f];
        if (v && typeof v === "object") decided.set(f, { v, failed: v.status !== "PASS" && v.status !== "NOT_ASSESSED" });
      }
    }
  }

  // The automatic checks of what no judge sees, side by side: a page is measured in a browser of its own, and one
  // at a time a site of ten pages waited for ten of them.
  const checkFlags = (f: string): string[] => (opts.supporting?.has(f) ? [`--rubrics=${supportingRubrics(f).join(",")}`, "--offline"] : ["--offline"]);
  const unjudged = files.filter(f => !judged(f) && !decided.has(f) && !copyOf.has(f));
  for (let at = 0; at < unjudged.length; at += JUDGE_PARALLEL_SESSIONS) {
    if (opts.shouldStop?.()) return stopped();
    const group = unjudged.slice(at, at + JUDGE_PARALLEL_SESSIONS);
    for (const f of group) opts.beforeFile?.(f);
    for (const [i, g] of spawnGates(group.map(f => [f, "--auto", ...checkFlags(f)])).entries()) {
      // One whose group died with no answer is checked again on its own, below.
      if (g.status === null) continue;
      let v: any = null;
      try { v = JSON.parse(g.stdout); } catch { v = null; }
      if (v?.judge_unavailable?.reason === "quota") return { pass: false, fails, modes, judgeQuota: judgeQuotaOf(v.judge_unavailable) };
      decided.set(group[i], { v, failed: g.status !== 0 });
    }
  }

  const notAssessed: Record<string, string> = {};
  const outcome = new Map<string, { v: any; failed: boolean }>();
  for (const f of files) {
    let d = decided.get(f);
    // A byte-identical copy of a file already decided this round: its verdict,
    // naming this file. The first of its kind comes earlier in `files`.
    const first = copyOf.get(f);
    const firstOutcome = first ? outcome.get(first) : undefined;
    if (!d && first && firstOutcome) {
      opts.progress?.(`gate: file ${place([f])} of ${judgedFiles.length} (${label(f)}) has the same bytes as ${label(first)}; its verdict is reused`);
      d = { v: firstOutcome.v && typeof firstOutcome.v === "object" ? { ...firstOutcome.v, artifact: f, same_bytes_as: first } : firstOutcome.v, failed: firstOutcome.failed };
    }
    if (!d) {
      if (opts.shouldStop?.()) return stopped();
      opts.beforeFile?.(f);
      if (judged(f)) opts.progress?.(`gate: judging ${label(f)} on its own (its batch gave no verdict for it)`);
      const [g] = spawnGates([[f, "--auto", ...(judged(f) ? ["--with-revisions", ...judgeFlags] : checkFlags(f))]]);
      let v: any = null;
      try { v = JSON.parse(g.stdout); } catch { v = null; }
      if (v?.judge_unavailable?.reason === "quota") return { pass: false, fails, modes, judgeQuota: judgeQuotaOf(v.judge_unavailable) };
      d = { v, failed: g.status !== 0 };
    }
    outcome.set(f, d);
    modes[f] = d.v?.mode === "judge" ? "judge" : "heuristic";
    if (opts.approved && d.v?.mode === "judge" && d.v.status === "PASS") {
      const hash = fileHash(f);
      if (hash) opts.approved.set(f, { hash, v: d.v });
    }
    if (d.failed) fails.push(gateFailOf(f, d.v));
    else if (d.v?.status === "NOT_ASSESSED") {
      const reasons = Array.isArray(d.v.not_assessed?.reasons) ? d.v.not_assessed.reasons.map(String) : [];
      notAssessed[f] = reasons.join("; ") || "the judge gave no verdict";
    }
  }
  return { pass: fails.length === 0, fails, modes, ...(Object.keys(notAssessed).length ? { notAssessed } : {}) };
}

function judgeQuotaOf(u: any): { resetAt: string; hint: string } {
  return { resetAt: String(u?.reset_at ?? ""), hint: String(u?.hint ?? "judge runtime quota exhausted") };
}

/** A serious finding with its identity. `key` names WHAT failed and WHERE
 *  (rubric + file, or the criterion id), normalized for case, separators and
 *  spacing: two rounds with the same keys made no progress, however the prose
 *  of the finding changed between them. */
export interface SeriousFinding {
  key: string;
  /** The one-line form `serious[]`, `_STATUS.json` and the audit carry. */
  text: string;
  /** The reasoning or the reason, for the operator's line and the findings file. */
  detail: string;
}

export function findingKey(...parts: string[]): string {
  return parts.map(p => p.replace(/\\/g, "/").replace(/\s+/g, " ").trim().toLowerCase()).join("|");
}

/** The SERIOUS findings of one gate run, with their identity, relative to the root. */
export function seriousFindingsOf(run: GateRun, outputsRoot: string): SeriousFinding[] {
  const out: SeriousFinding[] = [];
  for (const fl of run.fails) {
    const rel = path.relative(outputsRoot, fl.file) || path.basename(fl.file);
    for (const r of fl.failedRubrics) {
      if (!SERIOUS_RUBRICS.has(r)) continue;
      const finding = fl.findings?.find(x => x.rubric === r);
      out.push({ key: findingKey("rubric", r, rel), text: `${rel}: ${r} failed`, detail: finding?.reasoning || finding?.fixes[0] || "" });
    }
    if (fl.material) out.push({ key: findingKey("material", rel), text: `${rel}: the judge reports a material defect`, detail: (fl.materialIssues ?? []).join("; ") });
  }
  return out;
}

/** A failure the gate names without a rubric, as `failed_rubrics` carries it. */
export const MATERIAL_DEFECT = "material-defect";
export const UNPROVEN_CRITERION = "unproven-blocking-criterion";

/** What failed in one gate round, by name: the rubrics, a material defect, a
 *  blocking criterion left without proof. The audit carries it as
 *  `failed_rubrics` so a later run can be told what keeps failing
 *  (entity-performance.ts) without the outputs folder still being there. */
export function failedRubricNames(run: GateRun, claims: number): string[] {
  const names = new Set<string>();
  for (const fl of run.fails) {
    for (const r of fl.failedRubrics) names.add(r);
    if (fl.material) names.add(MATERIAL_DEFECT);
  }
  if (claims > 0) names.add(UNPROVEN_CRITERION);
  return [...names].sort();
}

/** The SERIOUS findings of one gate run, one line each, relative to the root. */
export function seriousGateFindings(run: GateRun, outputsRoot: string): string[] {
  return seriousFindingsOf(run, outputsRoot).map(f => f.text);
}

/** True when two rounds carry the same serious findings (by key): the
 *  correction between them made no progress on what withholds the delivery. */
export function sameSeriousFindings(a: readonly SeriousFinding[], b: readonly SeriousFinding[]): boolean {
  if (!a.length || !b.length) return false;
  const ka = new Set(a.map(f => f.key));
  const kb = new Set(b.map(f => f.key));
  return ka.size === kb.size && [...ka].every(k => kb.has(k));
}

/** One line of a finding for the dispatch log: whitespace folded, cut at `max`. */
export function shortLine(text: string, max = 160): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** "judge" when every judged file got a judge verdict, "heuristic" when none
 *  did, "mixed" otherwise. Never "judge" for a file the judge did not grade. */
export function gateModeOf(run: Pick<GateRun, "modes">): "judge" | "heuristic" | "mixed" {
  const values = Object.values(run.modes);
  const judged = values.filter(m => m === "judge").length;
  if (judged === 0) return "heuristic";
  return judged === values.length ? "judge" : "mixed";
}

export type GateOutcome = "pass" | "not_assessed" | "fail" | "indeterminate";

/**
 * Gate decision wrapper. runGateOnce([]) is vacuously {pass:true}, which used
 * to emit `gate_passed` with files:0 for runs delivering only non-gateable
 * artifacts. An empty gated-file list is an INDETERMINATE outcome, never a
 * pass. A file the judge could not assess makes a passing round
 * `not_assessed`: the verdicts of one delivery resolve to the most severe
 * (fail > not_assessed > pass). Exported for tests.
 */
export function decideGateOutcome(files: string[], gatePass: boolean, notAssessedFiles = 0): GateOutcome {
  if (files.length === 0) return "indeterminate";
  return mostSevereVerdict([gatePass ? "pass" : "fail", ...(notAssessedFiles > 0 ? ["not_assessed"] : [])]);
}

// ── the delivery pipeline ─────────────────────────────────────────────────

/** Exit code of a delivery that stopped on a spent runtime quota (EX_TEMPFAIL):
 *  not a verdict, a pause until the reset. `nrv run-track status` uses the
 *  same code for "not done yet". */
export const QUOTA_WAIT_EXIT = 75;

export type DeliveryExitCode = 0 | 1 | 2 | 3 | typeof QUOTA_WAIT_EXIT;

/** The outcome in one word: what the dispatch prints its final message from,
 *  and what `_STATUS.json` records beside the deliverables. */
export type DeliveryState = "delivered" | "delivered_with_reservations" | "withheld" | "indeterminate" | "failed" | "quota_wait";

/** The state `nrv revise` records when its worker changed no deliverable: the
 *  change it was asked for was not applied, and nothing was judged or
 *  delivered. Never a state of this pipeline, which only runs on a change. */
export const NO_CHANGES_APPLIED = "no_changes_applied";

/** Why a delivery is waiting: which step met the spent quota, and when the
 *  quota resets (the time the runtime named, else now + its window's default). */
export interface QuotaWait {
  step: "worker" | "correction" | "judge";
  resetAt: string;
  /** True when the runtime's message named the reset time. */
  named: boolean;
  hint: string;
}

export interface DeliveryLedger {
  handle: runLedger.LedgerHandle;
  runId: string;
}

/** Lease the pipeline holds on the run while it judges (renewed before every
 *  file and every correction) and while the publication runs after the gate.
 *  Without it a run that was only being gated looked dead to the supervisor. */
const GATE_LEASE_SEC = 900;
const BATCH_LEASE_SEC = 1800;
const PUBLISH_LEASE_SEC = 1800;

export interface CompletenessCeiling {
  reason: string;
  /** What the cap does to an outcome that would otherwise be delivered.
   *  "withhold" (default): a human decides (supervisor salvage of a stalled
   *  run). "reservations": it ships WITH RESERVATIONS naming the reason, never
   *  as a full pass (a worker that crashed or timed out after writing). A
   *  serious finding is withheld either way. */
  mode?: "withhold" | "reservations";
}

export interface DeliveryArgs {
  brief: string;
  outputsRoot: string;
  /** Manifest path the dispatch was given (--manifest). When set (and a
   * business slug exists), verification runs through verify-deliverable.ts
   * and its exit code is honored; otherwise the homegrown scan applies. */
  manifest?: string | null;
  /**
   * The business promised files through its roles' `acceptance[]` (Business Protocol
   * 2.0 §11, businesses/lib/acceptance.ts). Those entries are a completeness proof the
   * same way a manifest is, so verification runs through verify-deliverable.ts for them
   * too — a business that never wrote a `deliverables.json` stops falling back to the
   * output scan, which only knows whether SOMETHING was written.
   */
  acceptancePromisesPaths?: boolean;
  pid: string;
  /** Business slug; null for squad-only / agent-x paths. */
  slug: string | null;
  targetKind: "business" | "squad" | "agent-x";
  runtime: Runtime;
  /** cwd for revision runs (the project scaffold dir). */
  projectDir: string;
  projectRoot: string;
  /** cwd for the verify-deliverable spawn (must see <cwd>/outputs/<pid>). */
  workingDir?: string;
  /** Session to resume for auto-revisions. */
  sessionId?: string | null;
  maxRevisions?: number;
  /** Rounds a SERIOUS finding gets beyond `maxRevisions` (rule A). Default
   *  SERIOUS_EXTRA_ROUNDS, and 0 when `maxRevisions` is 0: that is how an
   *  unattended caller (the supervisor's salvage, the sweep, the Gauntlet's
   *  final gate) says no correction runs here at all. */
  seriousExtraRounds?: number;
  /** What a NON-serious failure becomes once the corrections are spent:
   *  "accept" (default) delivers the last attempt WITH RESERVATIONS;
   *  "withhold" keeps the strict exit 2, for a caller nobody watches. A
   *  serious finding is withheld under both. */
  gateExhaustedPolicy?: "accept" | "withhold";
  /** The cheap claims check: every blocking "Done when" criterion of the brief
   *  needs a claim in `_CLAIMS.json` whose evidence names a file that exists
   *  under the outputs root; one that has none is serious. Default: on for a
   *  business (its worker writes the claims), off otherwise. */
  claimsCheck?: boolean;
  /** This run did ONE part of a larger work (`--part-of <work>`): no judge and
   *  no opinion here. It gets the checks a program decides (a leaked secret, a
   *  broken file, a promised file that is missing) and waits for the one
   *  judgment of the whole work, `nrv work judge <work>`. */
  partOf?: string | null;
  /** The workers of a route of several squads, each with the folder it wrote
   *  in: a correction goes to the session that made the file at fault. Absent:
   *  one worker, `sessionId`. */
  workers?: Array<{ dir: string; label: string; sessionId: string | null; runtime: Runtime; onSession?: (sessionId: string) => void }>;
  /** Blocking criteria the solo review left unconfirmed
   *  (SoloReviewOutcome.blockingMissed). Each one is serious; the pipeline
   *  cannot re-run the review, so they withhold the delivery. */
  reviewBlockingMissed?: string[];
  maxBudgetUsd?: number;
  timeoutMs?: number;
  yolo?: boolean;
  /** The role the producing run carried. A revision round continues that run,
   *  so it carries the same stamp, and a `solo` producer (a business) gets the
   *  solo directive too. Absent when the producer ran without one. */
  producerRole?: DispatchRole;
  /** The producer's squad environment (squad-env.ts squadRunEnv): a revision
   *  round continues that worker, so it runs with the same variables, the
   *  squad's NODE_PATH, ESM hook, PATH and venv. Absent when it had none. */
  env?: Record<string, string>;
  rulesDirective?: string;
  /** --force-deliver: deliver despite a failed gate (gate:"fail-forced").
   *  Never over a serious finding or the completeness ceiling. */
  forceDeliver?: boolean;
  /**
   * COMPLETENESS CEILING. The gate judges QUALITY, not completeness: it reads
   * the files that exist and says whether they are good, never whether they are
   * all of them. For a run that was interrupted that distinction decides
   * everything — half of a book can be excellent prose.
   *
   * When this is set, a full `delivered` becomes reachable ONLY through a
   * PASSING manifest verification (verify-deliverable.ts, the one completeness
   * proof the system has: promised paths vs disk truth). Without one the best
   * outcome is what `mode` says: withheld (default) or delivered with
   * reservations. It is a cap on the OUTCOME, not a second pipeline:
   * verification and the gate run exactly as they always do.
   * deliverAfterRuntimeError sets `{ mode: "reservations" }` when the caller
   * passes none.
   */
  completenessCeiling?: CompletenessCeiling | null;
  /** produces[] slugs for the judge's rubric selector (optional). */
  produces?: string[];
  /** Acceptance criteria a program decides (program-checks.ts). Absent: the
   *  ones the dispatch wrote beside the brief (`checks.json`), so a revision
   *  and a supervisor recovery run the same checks as the first delivery. */
  programChecks?: ProgramCheck[];
  config: HarnessConfig;
  ledger?: DeliveryLedger | null;
  /** Audit emitter (dispatch.ts passes its replay-aware facade). */
  audit: (event: string, payload: Record<string, any>) => void;
  /** Says a phase begins (verify, gate, a correction round), for the run's events. Its end is in the audit. */
  phaseStarted?: (phase: "verify" | "gate" | "revision", data?: Record<string, unknown>) => void;
  /** Post-gate hook, called ONLY when delivery will proceed. dispatch.ts hangs
   * the PDF/HTML/zip steps here. A throw is reported, never fatal: the
   * publication is not the deliverable. */
  afterGate?: (ctx: { gateOutcome: DeliveryResult["gateOutcome"]; produced: string[] }) => { zipPath?: string | null } | void;
  /** Called whenever a revision run rotates the session id. */
  onSession?: (sessionId: string) => void;
  /** A revision's own account of the deliverables it changed (revise.ts),
   *  asked each time `_STATUS.json` is written and recorded as `changed_files`,
   *  so the corrections after the gate count too. Absent outside a revision. */
  changedFiles?: () => string[];
  // ── test seams ──
  runHeadlessImpl?: typeof runHeadless;
  verifyScript?: string;
  gateScript?: string;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export interface DeliveryResult {
  exitCode: DeliveryExitCode;
  /** True for `delivered` and `delivered_with_reservations`. */
  delivered: boolean;
  state: DeliveryState;
  /** `skipped`: nothing judged the delivery (delivery.check is off, or it is a
   *  part of a larger work, judged with it). */
  gateOutcome: GateOutcome | "fail-forced" | "fail-accepted" | "skipped";
  produced: string[];
  gatedFiles: string[];
  revisionsUsed: number;
  sessionId: string | null;
  zipPath: string | null;
  verifySource: "manifest" | "acceptance" | "scan";
  /** Reason string when the completeness ceiling capped an otherwise
   * deliverable outcome; null when no cap bound the result. */
  ceilingApplied: string | null;
  /** The serious findings left at the end (empty unless withheld for them). */
  serious: string[];
  /** `_QA-RESERVATIONS.md` when one sits beside the deliverables, else null. */
  reservations: string | null;
  /** Set when the run's ledger row was already terminal (`nrv run-track stop`
   *  marks it abandoned) and the pipeline stopped without spawning anything
   *  more: the row's state and reason, e.g. "abandoned: stopped by the user". */
  stopped?: string;
  /** Set when the delivery stopped on a spent quota (state `quota_wait`). */
  quotaWait?: QuotaWait;
  /** The last round of program checks; empty when the run declares none. */
  checks?: CheckResult[];
}

/** What `<outputsRoot>/_STATUS.json` holds. */
export interface DeliveryStatus {
  state: DeliveryState | typeof NO_CHANGES_APPLIED;
  /** The worker's account of the work: its final answer (worker-account.ts). A status written without one keeps the one on disk. */
  summary?: string;
  /** `not_assessed`: the judge gave no verdict on some file while the
   *  heuristics passed it (`not_assessed[]` names the files and why). */
  gate: "pass" | "not_assessed" | "fail" | "skipped";
  /** Only with gate `not_assessed`: each file the judge could not assess, and why. */
  not_assessed?: Array<{ file: string; reason: string }>;
  /** Only when the gate failed files its judge gave no verdict on: the
   *  heuristics decided each of them without reading the brief, and why the
   *  judge did not. */
  judge_no_verdict?: Array<{ file: string; reason: string }>;
  /** The choices the brief did not make (own-calls.ts): the brief's "(assumed)"
   *  decisions and the assumptions and premises written in the deliverables,
   *  each with its file and line. Changing one is an ordinary revision. */
  own_calls?: OwnCall[];
  serious: string[];
  reservations: string | null;
  exit_code: DeliveryExitCode;
  /** The larger work this run did one part of. With gate `skipped` it was not
   *  judged yet: `nrv work judge <part_of>` judges every part together, and
   *  then writes the gate here. */
  part_of?: string;
  /** The work whose one judgment gave this part its gate. */
  judged_with?: string;
  /** The status of the judgment of a whole work: the parts it judged and where each one's files are. */
  parts?: Array<{ id: string; label: string; project: string; outputs_root: string }>;
  /** The owner put the delivery back as it was before a correction (delivery-versions.ts): which version, and when. */
  went_back?: { version: number; of: string; at: string };
  /** Only on a run stopped under the pipeline (DeliveryResult.stopped). */
  stopped?: string;
  /** Only on a delivery waiting on quota: when it resets and which step met it. */
  quota_reset_at?: string;
  quota_step?: QuotaWait["step"];
  quota_hint?: string;
  /** Only on a delivery waiting on quota that the supervisor took up again
   *  after the reset: when. The state stays until that run writes its own. */
  resumed_at?: string;
  /** The program checks of the last round. `not_measured` is never a pass. */
  checks?: Array<{ id: string; state: CheckResult["state"]; blocking: boolean }>;
  /** True when `_SEAL.json` records the hashes of what was delivered. */
  sealed?: boolean;
  /** `_DECISIONS.md`, when the worker recorded the choices it made alone. */
  decisions?: string;
  /** Only on a run that failed verification: the promised files still missing
   *  or under their floor after the correction rounds. */
  missing_deliverables?: string[];
  /** Only on a revision: the deliverables it added, removed or wrote, relative
   *  to the outputs root with `/` separators, or by absolute path in a work
   *  folder the brief names outside it. Empty with state `no_changes_applied`. */
  changed_files?: string[];
  /** What the worker measured (`_MEASURES.json`, measures.ts), each entry checked and with its factor. */
  measures?: CheckedMeasure[];
  /** The entries of `_MEASURES.json` that are not measures, and why. */
  measures_invalid?: InvalidMeasure[];
  /**
   * What each end of the run and of its revisions measured, oldest first: a revision writes over `measures`, so
   * the factor of each version is kept here for a host app to compare. Carried over by every write of the status.
   */
  measures_history?: MeasuresAtEnd[];
}

export interface MeasuresAtEnd {
  at: string;
  /** True for the end of a revision, false for the run's own delivery. */
  revision: boolean;
  measures: CheckedMeasure[];
}

/** The ends a status keeps: the newest, when a run is revised over and over. */
export const MEASURES_HISTORY_MAX = 50;

/** A revision's `changed_files`, for every `_STATUS.json` written on its behalf. */
function revisionFields(args: Pick<DeliveryArgs, "changedFiles" | "partOf">): Pick<DeliveryStatus, "changed_files" | "part_of"> {
  const part = args.partOf ? { part_of: args.partOf } : {};
  if (!args.changedFiles) return part;
  try { return { ...part, changed_files: args.changedFiles() }; } catch { return part; }
}

export const STATUS_FILE = "_STATUS.json";

/** Rounds a run gets to write the promised files verify-deliverable found
 *  missing or stubbed, before it fails. None when the caller allows no
 *  correction at all (maxRevisions 0). */
export const VERIFY_CORRECTION_ROUNDS = 1;

/** What the gate found, round by round, beside the deliverables: for whoever
 *  follows the run while it corrects (the orchestrator, an operator). Run state
 *  (run-plumbing.ts RUN_STATE_FILES), never a deliverable. */
export const GATE_FINDINGS_FILE = "_GATE-FINDINGS.md";

/** Cap on one finding's reasoning in `_GATE-FINDINGS.md`: a judge's critique
 *  can run long, and the file is read between rounds, not archived. */
const FINDING_TEXT_MAX = 2_000;

/** Append to `_GATE-FINDINGS.md`, creating it with its header. */
export function appendGateFindings(outputsRoot: string, block: string): void {
  const file = path.join(outputsRoot, GATE_FINDINGS_FILE);
  try {
    const header = fs.existsSync(file) ? "" : [
      "# Gate findings",
      "",
      "What the quality gate found in each round of this run, written by the engine for whoever follows it. Run state, not a deliverable.",
      "",
    ].join("\n");
    fs.appendFileSync(file, `${header}\n${block.trimEnd()}\n`, "utf8");
  } catch { /* an unwritable outputs root: the dispatch log carries the serious lines */ }
}

/** One gate round as a `_GATE-FINDINGS.md` section: every failed rubric of
 *  every file, serious first, then the blocking criteria without proof. */
export function gateRoundBlock(o: {
  round: number; pass: boolean; outputsRoot: string; run: GateRun;
  claims: ClaimProblem[]; serious: number;
}): string {
  const clip = (t: string) => (t.length > FINDING_TEXT_MAX ? `${t.slice(0, FINDING_TEXT_MAX - 1)}…` : t);
  const lines = [`### Round ${o.round}${o.round === 0 ? " (first gate)" : ` (after correction ${o.round})`} · ${o.pass ? "PASS" : "FAIL"} · ${new Date().toISOString()}`, ""];
  if (o.pass) { lines.push("No findings."); return lines.join("\n"); }
  lines.push(`${o.serious} serious finding(s).`, "");
  const noVerdict = judgeNoVerdictFiles(o.run, o.outputsRoot);
  if (noVerdict.length) {
    lines.push("The judge gave no verdict on these files, so the offline rules decided them without reading the brief:", "");
    for (const n of noVerdict) lines.push(`- \`${n.file}\`: ${clip(n.reason)}`);
    lines.push("");
  }
  const entries = o.run.fails.flatMap(fl => {
    const rel = (path.relative(o.outputsRoot, fl.file) || path.basename(fl.file)).replace(/\\/g, "/");
    const found = fl.findings ?? fl.failedRubrics.map(rubric => ({ rubric, reasoning: "", fixes: [], serious: SERIOUS_RUBRICS.has(rubric) }));
    const rows = found.map(f => ({ serious: f.serious, text: [
      `- ${f.serious ? "**SERIOUS** " : ""}\`${rel}\` · \`${f.rubric}\`${f.reasoning ? `: ${clip(f.reasoning.replace(/\s+/g, " ").trim())}` : ""}`,
      ...f.fixes.map(x => `  - fix: ${clip(x.replace(/\s+/g, " ").trim())}`),
    ] }));
    if (fl.material && !found.some(f => f.serious && !SERIOUS_RUBRICS.has(f.rubric))) {
      rows.push({ serious: true, text: [`- **SERIOUS** \`${rel}\` · judge: material defect${fl.materialIssues?.length ? `: ${clip(fl.materialIssues.join("; "))}` : ""}`] });
    }
    return rows;
  });
  for (const e of [...entries.filter(x => x.serious), ...entries.filter(x => !x.serious)]) lines.push(...e.text);
  for (const c of o.claims) lines.push(`- **SERIOUS** blocking criterion \`${c.id}\` (${c.description}): ${clip(c.why)}`);
  return lines.join("\n");
}

/** The run's brief on disk (the dispatch writes it beside HANDOFF.json), or null. */
function briefFileOf(projectDir: string): string | null {
  const file = path.join(projectDir, "brief.md");
  return fs.existsSync(file) ? file : null;
}

export function writeDeliveryStatus(outputsRoot: string, status: DeliveryStatus): void {
  try {
    fs.mkdirSync(outputsRoot, { recursive: true });
    const file = path.join(outputsRoot, STATUS_FILE);
    // The measures of the earlier ends stay: this end's, when it measured, goes after them.
    const history = [...earlierMeasures(file), ...(status.measures ? [{ at: new Date().toISOString(), revision: Array.isArray(status.changed_files), measures: status.measures }] : [])].slice(-MEASURES_HISTORY_MAX);
    // The worker's account: the one it gave in this process, else the one already kept.
    const summary = status.summary ?? pendingAccount(outputsRoot) ?? accountIn(outputsRoot);
    fs.writeFileSync(file, JSON.stringify({ ...status, ...(summary ? { summary } : {}), ...(history.length ? { measures_history: history } : {}) }, null, 2) + "\n", "utf8");
  } catch { /* an unwritable outputs root: the returned result carries the same fields */ }
}

/** The measures history of the status already on disk; none when there is no status or it does not read. */
function earlierMeasures(file: string): MeasuresAtEnd[] {
  try {
    const kept = (JSON.parse(fs.readFileSync(file, "utf8")) as DeliveryStatus).measures_history;
    return Array.isArray(kept) ? kept.filter(end => end && typeof end.at === "string" && Array.isArray(end.measures)) : [];
  } catch {
    return [];
  }
}

const SKILLS_DEFAULT = (() => {
  // Mirrored tree: this file lives in harness/lib, so skills/ is two up.
  return path.resolve(path.join(import.meta.dir, "..", ".."));
})();

function ledgerTry<T>(fn: () => T, warn: (m: string) => void): T | null {
  try { return fn(); } catch (e) { warn(`[run-ledger] ${(e as Error)?.message ?? e}`); return null; }
}

/**
 * A spent quota ends the delivery for now, whichever step met it: the worker
 * (deliverAfterRuntimeError), a correction or the judge (runDelivery).
 *
 * Measured on 2026-10-14: a worker stopped on Codex's usage limit went on into
 * the gate, two corrections that both hit the same limit within 16 seconds,
 * a no-progress verdict and `withheld`, and the gate's mode was `heuristic`
 * because the judge was on the same exhausted runtime. Every step after the
 * stop spent calls against a runtime known to be dead and buried the cause
 * under findings it could not have fixed.
 *
 * So: the runtime is cooled down until the reset, the ledger row goes to
 * `failed` with meta.stop_reason "quota" and meta.quota_reset_at (the
 * supervisor resumes it at or after that time, without spending a retry),
 * `_STATUS.json` names the quota and the reset, and nothing more runs.
 */
function recordQuotaWait(args: DeliveryArgs, q: QuotaWait, error: string, extra: { files: number; revisions: number; gateRan: boolean }): void {
  const warn = args.warn ?? ((l: string) => console.error(l));
  const led = args.ledger ?? null;
  // The judge may run on another runtime than the worker: only the worker's
  // own stops say anything about args.runtime.
  if (q.step !== "judge") {
    const ttlSec = Math.max(60, Math.ceil((Date.parse(q.resetAt) - Date.now()) / 1000));
    try { markCooldown(args.projectRoot, args.runtime, ttlSec, q.hint, "5h"); } catch { /* the ledger and the status still carry the reset */ }
  }
  const metaPatch = { stop_reason: "quota", quota_reset_at: q.resetAt, quota_reset_named: q.named, quota_step: q.step, runtime_errored: q.step === "worker" || undefined };
  if (led) {
    ledgerTry(() => {
      const row = runLedger.getRun(led.handle, led.runId);
      if (!row || runLedger.isTerminal(row.state)) return;
      if (row.state === "failed") { runLedger.patchMeta(led.handle, led.runId, metaPatch); return; }
      runLedger.markState(led.handle, led.runId, "failed", { error, metaPatch });
    }, warn);
  }
  args.audit("x_delivery_quota_wait", {
    trace_id: args.pid, project_id: args.pid, business_slug: args.slug, runtime: args.runtime,
    step: q.step, reset_at: q.resetAt, reset_named: q.named, hint: q.hint,
    files: extra.files, revisions: extra.revisions, outputs_root: args.outputsRoot,
  });
  writeDeliveryStatus(args.outputsRoot, {
    state: "quota_wait", gate: extra.gateRan ? "fail" : "skipped", serious: [],
    reservations: fs.existsSync(path.join(args.outputsRoot, "_QA-RESERVATIONS.md")) ? path.join(args.outputsRoot, "_QA-RESERVATIONS.md") : null,
    exit_code: QUOTA_WAIT_EXIT, quota_reset_at: q.resetAt, quota_step: q.step, quota_hint: q.hint,
    ...revisionFields(args),
  });
  const local = new Date(q.resetAt);
  warn(`  ⏸ ${q.step === "judge" ? "the judge" : q.step === "correction" ? "a correction" : "the worker"} stopped on a spent quota (${q.hint}); nothing more runs until ${Number.isFinite(local.getTime()) ? local.toLocaleString() : q.resetAt}${q.named ? "" : " (no reset time named; the window's default)"}. The files stay in ${args.outputsRoot}.`);
}

/** Append a block to `_QA-RESERVATIONS.md`, keeping what is already there:
 *  the solo review, the producer or an earlier round may have written to it,
 *  and a reader handed only the newest note concludes the others never happened. */
function appendReservations(outputsRoot: string, block: string): string | null {
  const file = path.join(outputsRoot, "_QA-RESERVATIONS.md");
  let existing = "";
  try { existing = fs.readFileSync(file, "utf8").trim(); } catch { /* none yet */ }
  try {
    fs.writeFileSync(file, existing ? `${existing}\n\n---\n\n${block}` : block, "utf8");
    return file;
  } catch { return null; }
}

interface TurnFindings { checks: CheckResult[]; fails: GateFail[]; claims: ClaimProblem[] }
type Crew = NonNullable<DeliveryArgs["workers"]>[number];

/** One correction turn per worker whose files have findings. With one worker
 *  (no `workers`) that is one turn with all of them. A finding on a file no
 *  worker's folder holds goes to the last one, who saw the work complete. */
export function correctionTurns(workers: readonly Crew[] | undefined, outputsRoot: string, findings: TurnFindings): Array<TurnFindings & { worker: Crew | null }> {
  if (!workers || workers.length < 2) return [{ worker: null, ...findings }];
  const inside = (dir: string, file: string) => { const rel = path.relative(path.resolve(dir), path.resolve(file)); return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel); };
  const last = workers[workers.length - 1];
  const ownerOfFile = (file: string) => workers.find(w => inside(w.dir, file)) ?? last;
  const ownerOfCheck = (c: CheckResult) => workers.find(w => c.id.startsWith(`${path.relative(outputsRoot, w.dir).replace(/\\/g, "/")}:`)) ?? last;
  return workers.map(worker => ({
    worker,
    checks: findings.checks.filter(c => ownerOfCheck(c) === worker),
    fails: findings.fails.filter(f => ownerOfFile(f.file) === worker),
    claims: worker === last ? findings.claims : [],
  })).filter(t => t.checks.length || t.fails.length || t.claims.length);
}

export function runDelivery(args: DeliveryArgs): DeliveryResult {
  const log = args.log ?? ((l: string) => console.log(l));
  const warn = args.warn ?? ((l: string) => console.error(l));
  const runHeadlessImpl = args.runHeadlessImpl ?? runHeadless;
  const verifyScript = args.verifyScript ?? path.join(SKILLS_DEFAULT, "businesses", "scripts", "verify-deliverable.ts");
  const gateScript = args.gateScript ?? path.join(SKILLS_DEFAULT, "harness", "scripts", "quality-gate.ts");
  // Retry ceiling (owner policy, 2026-08-21): a QA loop must terminate. It has
  // ONE home — `quality_gate.max_revisions`, default 2. The scripted callers
  // pass that setting (dispatch.ts, revise.ts); `NIRVANA_MAX_GATE_RETRIES`
  // still overrides, and an explicit args.maxRevisions always wins — the
  // unattended sweep passes 0 on purpose.
  const envCap = Number.parseInt(process.env.NIRVANA_MAX_GATE_RETRIES ?? "", 10);
  const settingCap = (() => {
    try { return Number(resolveSetting("quality_gate.max_revisions").value); }
    catch { return 2; }
  })();
  // delivery.check off: no verification, no judge and no correction. What the
  // worker returned goes out, unless it carries a secret.
  const checked = args.config.delivery?.check !== false;
  const maxRevisions = !checked ? 0 : args.maxRevisions
    ?? (Number.isFinite(envCap) && envCap >= 0 ? envCap : (Number.isFinite(settingCap) && settingCap >= 0 ? settingCap : 2));
  const seriousExtra = !checked ? 0 : args.seriousExtraRounds ?? (maxRevisions > 0 ? SERIOUS_EXTRA_ROUNDS : 0);
  const led = args.ledger ?? null;
  const mark = (state: runLedger.RunState, extra?: runLedger.MarkStateExtra) => {
    if (!led) return;
    ledgerTry(() => {
      // Already there (deliverAfterRuntimeError walks an errored run straight
      // into verification): keep what is new instead of a same-state throw.
      const row = runLedger.getRun(led.handle, led.runId);
      if (row?.state === state) { if (extra?.metaPatch) runLedger.patchMeta(led.handle, led.runId, extra.metaPatch); return; }
      runLedger.markState(led.handle, led.runId, state, extra ?? {});
    }, warn);
  };
  const renew = (seconds: number) => {
    if (led) ledgerTry(() => runLedger.renewLease(led.handle, led.runId, seconds, "delivery-pipeline"), warn);
  };
  // The worker has ended: its pid is history. Left on the row, a reader that
  // finds it dead while the gate still runs calls a live delivery "killed".
  const workerEnded = () => {
    if (led) ledgerTry(() => runLedger.clearChildPid(led.handle, led.runId), warn);
  };
  // quality-gate.ts and verify-deliverable.ts each anchor their audit on the artifact they
  // were handed. With an outputs root outside the project tree that walk finds no project and
  // lands in `~/.harness-logs`, which is how one trace's `gate_passed` ended up in a different
  // file from its own `dispatch_squad`. The run already knows which project it belongs to, so
  // it says so — an explicit HARNESS_LOGS_DIR the caller can still override.
  const gateEnv = {
    NIRVANA_TRACE_ID: args.pid,
    NIRVANA_PROJECT_ID: args.pid,
    // Resolved from the project root the same way the dispatch resolves its own — walking up
    // from it — so the two answers cannot disagree even when the root carries no marker.
    HARNESS_LOGS_DIR: harnessLogsDir({ cwd: args.projectRoot }),
    ...(args.slug ? { NIRVANA_BUSINESS_SLUG: args.slug } : {}),
    // The run's runtime, for the judge (judge.ts resolveJudgePreferredRuntime):
    // with review.runtime `same` it judges there, and it is the last default
    // before the PATH scan. A gate started by the desktop app finds no session
    // to read it from, and the scan took the first CLI installed.
    NIRVANA_RUNTIME: args.runtime,
  };
  let sessionId: string | null = args.sessionId ?? null;
  // Local alias named `emit` so check-audit-parity's literal scan sees the
  // events this pipeline emits.
  const emit = args.audit;

  // Read again at verify time: the worker writes HANDOFF.json during the run.
  const namedInBrief = briefNamedFiles(args.brief);
  for (const n of handoffNamedFiles(args.projectDir, args.outputsRoot)) namedInBrief.add(n);
  let verifySource: DeliveryResult["verifySource"] = "scan";
  let produced: string[] = [];
  let gatedFiles: string[] = [];
  let revUsed = 0;
  let gateRan = false;
  const programChecks = args.programChecks ?? readRunChecks(args.projectDir);
  let lastChecks: CheckResult[] = [];
  let sealed = false;
  // Set once the last gate round is known: the files the judge could not assess.
  let notAssessedFiles: Array<{ file: string; reason: string }> = [];
  /** The failed files of the last round the heuristics decided in the judge's place. */
  let noVerdictFiles: Array<{ file: string; reason: string }> = [];
  const reservationsOnDisk = (): string | null => {
    const file = path.join(args.outputsRoot, "_QA-RESERVATIONS.md");
    return fs.existsSync(file) ? file : null;
  };
  /** Every exit goes through here: the result, and `_STATUS.json` beside the work. */
  const finish = (r: {
    exitCode: DeliveryExitCode; state: DeliveryState; gateOutcome: DeliveryResult["gateOutcome"];
    serious?: string[]; reservations?: string | null; zipPath?: string | null; ceilingApplied?: string | null;
    missingDeliverables?: string[];
  }): DeliveryResult => {
    const res: DeliveryResult = {
      exitCode: r.exitCode, delivered: r.state === "delivered" || r.state === "delivered_with_reservations",
      state: r.state, gateOutcome: r.gateOutcome, produced, gatedFiles, revisionsUsed: revUsed, sessionId,
      zipPath: r.zipPath ?? null, verifySource, ceilingApplied: r.ceilingApplied ?? null,
      serious: r.serious ?? [], reservations: r.reservations ?? null,
      ...(lastChecks.length ? { checks: lastChecks } : {}),
    };
    const ownCalls = produced.length ? collectOwnCalls({ files: produced, brief: args.brief, briefFile: briefFileOf(args.projectDir) }) : [];
    writeDeliveryStatus(args.outputsRoot, {
      state: res.state,
      gate: !gateRan || r.gateOutcome === "skipped" ? "skipped" : r.gateOutcome === "pass" || r.gateOutcome === "not_assessed" ? r.gateOutcome : "fail",
      ...(gateRan && r.gateOutcome === "not_assessed" ? { not_assessed: notAssessedFiles } : {}),
      ...(gateRan && noVerdictFiles.length ? { judge_no_verdict: noVerdictFiles } : {}),
      serious: res.serious, reservations: res.reservations, exit_code: res.exitCode,
      ...revisionFields(args),
      ...(lastChecks.length ? { checks: lastChecks.map(c => ({ id: c.id, state: c.state, blocking: c.blocking })) } : {}),
      ...(sealed ? { sealed: true } : {}),
      ...(fs.existsSync(path.join(args.outputsRoot, "_DECISIONS.md")) ? { decisions: path.join(args.outputsRoot, "_DECISIONS.md") } : {}),
      ...(r.missingDeliverables?.length ? { missing_deliverables: r.missingDeliverables } : {}),
      ...(ownCalls.length ? { own_calls: ownCalls } : {}),
      ...measureStatusFields(args.outputsRoot),
    });
    if (ownCalls.length && res.delivered) log(`  ${ownCalls.length} choice(s) the brief did not make: own_calls in ${path.join(args.outputsRoot, STATUS_FILE)}; to change one: nrv revise ${args.pid} "<change>"`);
    return res;
  };

  // A run closed under the pipeline (`nrv run-track stop` marks its row
  // abandoned, "stopped by the user") must not keep spending: the row is read
  // before every expensive step (the gate, each judge call, each correction)
  // and, once terminal, nothing more is spawned. Its state is the row's own:
  // nothing here writes over it.
  let stop: string | null = null;
  const stopped = (): boolean => {
    if (stop || !led) return stop !== null;
    const row = ledgerTry(() => runLedger.getRun(led.handle, led.runId), warn);
    if (row && runLedger.isTerminal(row.state)) stop = `${row.state}${row.last_error ? `: ${row.last_error}` : ""}`;
    return stop !== null;
  };
  const finishStopped = (step: string): DeliveryResult => {
    const state = stop!.split(":")[0];
    warn(`  run ${led!.runId} was stopped (${stop}) before the ${step}: nothing more runs; the artifacts stay in ${args.outputsRoot}`);
    emit("x_delivery_stopped", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, run_id: led!.runId, ledger_state: state, reason: stop, step, revisions: revUsed });
    if (gateRan) appendGateFindings(args.outputsRoot, `Stopped before the ${step}: the run's ledger row is ${stop}.\n`);
    // The run's existing semantics (run-track's exit by state): a delivered or
    // withheld row keeps the _STATUS.json whoever closed it wrote.
    const exitCode: DeliveryExitCode = state === "delivered" ? 0 : state === "withheld" ? 2 : 1;
    const res: DeliveryResult = {
      exitCode, delivered: state === "delivered",
      state: state === "delivered" ? "delivered" : state === "withheld" ? "withheld" : "failed",
      gateOutcome: "indeterminate", produced, gatedFiles, revisionsUsed: revUsed, sessionId,
      zipPath: null, verifySource, ceilingApplied: null, serious: [], reservations: reservationsOnDisk(), stopped: stop!,
    };
    if (state === "abandoned") {
      writeDeliveryStatus(args.outputsRoot, {
        state: "failed", gate: gateRan ? "fail" : "skipped", serious: [], reservations: res.reservations, exit_code: exitCode, stopped: stop!,
        ...revisionFields(args),
      });
    }
    return res;
  };

  /** A spent quota met by a correction or by the judge: recordQuotaWait, and nothing more runs. */
  const finishQuota = (q: QuotaWait, error: string): DeliveryResult => {
    recordQuotaWait(args, q, error, { files: produced.length, revisions: revUsed, gateRan });
    return {
      exitCode: QUOTA_WAIT_EXIT, delivered: false, state: "quota_wait", gateOutcome: "indeterminate", produced, gatedFiles,
      revisionsUsed: revUsed, sessionId, zipPath: null, verifySource, ceilingApplied: null, serious: [],
      reservations: reservationsOnDisk(), quotaWait: q,
    };
  };
  const judgeQuotaWait = (run: GateRun): DeliveryResult => {
    const q = run.judgeQuota!;
    const named = !!q.resetAt && Number.isFinite(Date.parse(q.resetAt));
    // The gate says it could not judge: no gate_passed, no gate_failed, and no
    // heuristic verdict standing in for the judge's.
    emit("x_gate_unjudged_quota", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: gatedFiles.length, revisions: revUsed, reset_at: q.resetAt || null, hint: q.hint });
    if (gateRan) appendGateFindings(args.outputsRoot, `Not judged: the judge's runtime is out of quota (${q.hint}). No verdict was given; the delivery waits for the reset.\n`);
    return finishQuota({ step: "judge", resetAt: named ? q.resetAt : new Date(Date.now() + 30 * 60_000).toISOString(), named, hint: q.hint }, `judge: ${q.hint}`);
  };

  if (stopped()) return finishStopped("verification");

  // The folders the brief places the work in, outside the outputs root: the
  // claims may cite files there, and every correction is told to work there.
  const workDirs = briefWorkDirs(args.brief, args.outputsRoot);
  const solo = args.producerRole === "solo";
  // A business is one solo worker: its correction runs as that worker, with
  // the directive that keeps it from dispatching, never the generic one.
  const directive = solo ? soloDirective(args.rulesDirective ?? "") : AUTONOMOUS_DIRECTIVE + (args.rulesDirective ?? "");
  /** One correction turn of the producer: a verify shortfall or a gate finding. */
  const correct = (resume: string | undefined, prompt: string, label: string, runtime: Runtime = args.runtime, effort?: string) => runHeadlessImpl({
    runtime, prompt, cwd: args.projectRoot, addDirs: [args.projectDir, args.outputsRoot, ...workDirs],
    sessionId: resume,
    appendSystemPrompt: directive,
    maxBudgetUsd: args.maxBudgetUsd, timeoutMs: args.timeoutMs, yolo: args.yolo,
    ...(args.producerRole ? { dispatchRole: args.producerRole } : {}),
    ...(args.env && Object.keys(args.env).length ? { env: args.env } : {}),
    label, ...(effort ? { effort } : {}),
    // The producer's run folder, which is also where its session lives: a
    // runtime that keys sessions by directory resumes only from there.
    workspace: runFolderOf(args.projectDir, args.projectRoot) ?? undefined,
    ...(led ? { ledger: { runId: led.runId, watchDir: args.outputsRoot } } : {}),
  });

  // ── Step: verify ───────────────────────────────────────────────────────
  if (checked) args.phaseStarted?.("verify");
  mark("verifying");
  workerEnded();
  renew(GATE_LEASE_SEC);
  let manifestVerified = false;

  const promisedSource: "manifest" | "acceptance" | null = checked && args.slug ? (args.manifest ? "manifest" : args.acceptancePromisesPaths ? "acceptance" : null) : null;
  if (promisedSource) {
    // Promised-paths path: verify-deliverable.ts owns the disk-truth check and its
    // exit code is honored (0 pass · 1 fail · 2 indeterminate → fall back to
    // the scan below). It emits verify_passed/verify_failed itself. The promise comes
    // from the run's manifest, or — with no manifest — from the roles' acceptance[].
    const runVerify = () => spawnSync("bun", [...ENGINE_BUN_ARGS, verifyScript, args.pid, args.slug!, "--outputs-root", args.outputsRoot], {
      windowsHide: true,
      encoding: "utf8",
      cwd: args.workingDir ?? process.cwd(),
      env: { ...process.env, ...gateEnv },
    });
    /** What a FAIL report names: the files missing and those under their floor. */
    const shortfall = (stdout: string | null): string[] => {
      try {
        const r = JSON.parse(stdout || "");
        return [...(Array.isArray(r?.missing) ? r.missing : []), ...(Array.isArray(r?.empty_or_stub) ? r.empty_or_stub : [])].map(String);
      } catch { return []; }
    };
    let v = runVerify();
    // A promised file missing or stubbed goes back to the same worker session,
    // the way a gate finding does; when it lands the gate runs as usual. A
    // caller that allows no correction (maxRevisions 0) gets none here either.
    const verifyRounds = maxRevisions > 0 ? VERIFY_CORRECTION_ROUNDS : 0;
    for (let round = 1; v.status === 1 && round <= verifyRounds; round++) {
      const lacking = shortfall(v.stdout);
      if (!lacking.length) break;
      if (stopped()) return finishStopped(`verify correction ${round}`);
      warn(`  verify (${promisedSource}): ${lacking.length} promised file(s) missing or stubbed — correction ${round}/${verifyRounds}`);
      for (const l of lacking) warn(`    - ${shortLine(l)}`);
      args.phaseStarted?.("revision", { round, limit: verifyRounds, step: "verify", missing: lacking.length });
      const prompt = [
        "The delivery check found promised files missing or under their size floor. Write each one at exactly this path, with the real content its seat owes, then end your turn:",
        "",
        ...lacking.map(l => `  - ${l}`),
        "",
        `The deliverables are in ${path.resolve(args.outputsRoot)}.`,
        ...(solo ? ["Then update participation.json wherever what it says changed."] : []),
        scopeGuard(),
        "Do not print a summary: write the files.",
      ].join("\n");
      const rr = correct(sessionId || undefined, prompt, `verify correction ${round}`);
      emit("x_verify_correction", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, round, ok: rr.ok, missing: lacking.length });
      if (rr.sessionId) {
        sessionId = rr.sessionId;
        args.onSession?.(rr.sessionId);
        if (led) ledgerTry(() => runLedger.recordSession(led.handle, led.runId, rr.sessionId), warn);
      }
      workerEnded();
      v = runVerify();
    }
    if (v.status === 0) {
      verifySource = promisedSource;
      manifestVerified = true;
      log(`  verify (${promisedSource}): PASS`);
    } else if (v.status === 1) {
      warn(`  verify (${promisedSource}): FAIL — deliverables missing or stubbed`);
      warn((v.stdout || v.stderr || "").trim().slice(0, 800));
      verifySource = promisedSource;
      mark("failed", { error: "verify-deliverable: FAIL" });
      return finish({ exitCode: 1, state: "failed", gateOutcome: "indeterminate", missingDeliverables: shortfall(v.stdout) });
    } else {
      // exit 2 (indeterminate: no promised paths on either side) or spawn error → scan.
      warn(`  verify (${promisedSource}): indeterminate (rc=${v.status}) — falling back to output scan`);
    }
  }

  // The work, never the run's own bookkeeping: a worker that wrote only its
  // summary, its claims or its scratch folder delivered nothing.
  const nonStub = listWorkFiles(args.outputsRoot).filter(f => isDeliverable(f, namedInBrief));
  produced = producedFiles(args.outputsRoot, namedInBrief);
  if (produced.length === 0 && !manifestVerified) {
    const onlyState = nonStub.length > 0;
    warn(onlyState
      ? `  verify: only run state under ${args.outputsRoot} (summary, claims, scratch): that is not a delivery`
      : `  verify: no non-stub deliverable under ${args.outputsRoot}`);
    emit("verify_failed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, outputs_root: args.outputsRoot, ...(onlyState ? { reason: "only run state" } : {}) });
    mark("failed", { error: onlyState ? "verify: only run state, no deliverable" : "verify: no non-stub deliverable" });
    return finish({ exitCode: 1, state: "failed", gateOutcome: "indeterminate" });
  }
  if (!checked) {
    log(`  not checked: delivery.check is off, so ${produced.length} file(s) go out as they came`);
    emit("x_delivery_unchecked", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: produced.length, reason: "delivery.check is off" });
  } else if (!manifestVerified) {
    log(`  verify: ${produced.length} file(s) delivered`);
    emit("verify_passed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: produced.length });
  }

  // ── Step: quality gate (ALL gateable artifacts) ────────────────────────
  // quality_gate.judge_enabled: "reports" (default) judges the text
  // deliverables, the reports and research the offline heuristics cannot hold
  // to the brief; true judges every gateable file; false none. judge.ts picks
  // the judge's runtime (the run's, handed over in gateEnv, counts there);
  // without a runtime the gate stays on the heuristics, and secret-leak and
  // the validity rubrics run either way.
  const scope = judgeScope(args.config.quality_gate.judge_enabled);
  // A part of a larger work is never judged alone: the judge sees the whole, at the end.
  const part = checked && args.partOf ? args.partOf : null;
  const judgeMode = checked && !part && scope !== "off" && runtimeAvailable(args.runtime);
  if (checked) args.phaseStarted?.("gate", { judge: judgeMode });
  // The judge grades against the brief (JudgeInput.brief). It lives in the
  // run's workspace, beside HANDOFF.json, never among the deliverables.
  let briefFile: string | undefined;
  if (judgeMode && args.brief?.trim()) {
    briefFile = path.join(args.projectDir, "gate-brief.md");
    // The judge reads text: a Request given by path travels with its words.
    // The judge is told which criteria a program decides, so it does not ask for their opposite:
    // those of this run, never those of a squad capability the worker did not use.
    try { fs.writeFileSync(briefFile, briefWithRequest(args.brief, { baseDirs: [args.projectRoot] }) + settledCriteriaNote(applicableChecks(programChecks, args.outputsRoot)), "utf8"); } catch { briefFile = undefined; }
  }
  const approved: ApprovedFiles = new Map();
  const gateOpts: GateRunOpts = {
    gateScript, offline: !judgeMode, approved, produces: args.produces, briefFile, env: gateEnv,
    beforeFile: () => renew(GATE_LEASE_SEC),
    // One session judges the whole batch, so the lease covers the batch.
    beforeBatch: () => renew(BATCH_LEASE_SEC),
    // "file 8 of 40" in the run's log, instead of hours of silence on a delivery with many images.
    progress: (line) => log(`  ${line}`),
    label: (f) => path.relative(args.outputsRoot, f).replace(/\\/g, "/") || path.basename(f),
    shouldStop: stopped,
    ...(judgeMode && scope === "reports" ? { judgeExts: REPORT_EXTS } : {}),
    ...(judgeMode && scope === "visual" ? { judgeExts: VISUAL_EXTS, look: "visual" as const } : {}),
    ...(judgeMode && scope === "all" ? { look: "full" as const } : {}),
  };
  if (!checked) { /* said above: nothing is judged */ }
  else if (part) log(`  part of ${part}: automatic checks only (a leaked secret, a broken file, a promised file missing); the judge sees the whole work at the end`);
  else if (!judgeMode) log(`  gate mode: offline heuristics${scope === "off" ? " (quality_gate.judge_enabled=false)" : ` (no ${args.runtime} runtime for the judge)`}`);
  else if (scope === "reports") log(`  gate mode: LLM judge on text deliverables (${[...REPORT_EXTS].join(", ")}); heuristics for the rest`);
  else if (scope === "visual") log("  gate mode: LLM judge on what a person sees or hears (images, PDFs, videos, sounds and pictures of each page); heuristics for the rest");
  else log("  gate mode: LLM judge on every gateable file, and on pictures of each page");

  gatedFiles = gateableFiles(args.outputsRoot, namedInBrief);

  if (checked && gatedFiles.length === 0) {
    // Zero gateable files: nothing was judged, so claiming gate_passed OR
    // delivered would be fiction. Fail-closed policy (Phase 4): withhold,
    // exit 3, human decides. Ledger reaches a TERMINAL state (withheld with
    // gate:"indeterminate") so the supervisor never re-dispatches a finished
    // run.
    warn("  gate: no gateable artifacts among the deliverables — outcome INDETERMINATE (no gate_passed, no delivered)");
    emit("x_gate_skipped_no_files", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: 0 });
    mark("gated", { metaPatch: { gate: "indeterminate", revisions: 0 } });
    mark("withheld", { metaPatch: { gate: "indeterminate", files: produced.length } });
    return finish({ exitCode: 3, state: "indeterminate", gateOutcome: "indeterminate", reservations: reservationsOnDisk() });
  }

  // The claims check (rule A): a business worker proves each blocking "Done
  // when" criterion with a claim whose evidence names a file on disk. Cheap,
  // no model, and the one completeness signal a run with no manifest has.
  const criteria = (args.claimsCheck ?? args.targetKind === "business") ? criteriaFromBrief(args.brief) : [];
  interface Evaluation { files: string[]; run: GateRun; claims: ClaimProblem[]; checks: CheckResult[]; serious: string[]; seriousFindings: SeriousFinding[]; pass: boolean }
  const evaluate = (): Evaluation => {
    const files = gateableFiles(args.outputsRoot, namedInBrief);
    if (!checked) {
      const run = leakRun(files, args.projectRoot);
      const seriousFindings = seriousFindingsOf(run, args.outputsRoot);
      return { files, run, claims: [], checks: [], serious: seriousFindings.map(f => f.text), seriousFindings, pass: run.pass };
    }
    // The programs first: they cost nothing and their answer is exact. While
    // one of them fails, the judge is not asked: its opinion of a deliverable
    // that is about to be rewritten is paid for and thrown away.
    const checks = programChecks.length
      ? runProgramChecks(programChecks, { outputsRoot: args.outputsRoot, projectDir: args.projectDir, env: { ...gateEnv, ...(args.env ?? {}) }, shouldStop: stopped, beforeCheck: () => renew(GATE_LEASE_SEC) })
      : [];
    lastChecks = checks;
    // A program that found nothing to read in a direct run: the worker gets one
    // round to produce it. After that round it is "not measured", as any other.
    const failedChecks = checks.filter(c => c.state === "fail" || (c.absent && revUsed === 0));
    if (checks.length) {
      emit("x_program_checks", {
        trace_id: args.pid, project_id: args.pid, business_slug: args.slug, round: revUsed,
        passed: checks.filter(c => c.state === "pass").map(c => c.id), failed: failedChecks.map(c => c.id),
        not_measured: checks.filter(c => c.state === "not_measured").map(c => c.id),
      });
    }
    const support = files.filter(f => isSupportingFile(path.relative(args.outputsRoot, f), namedInBrief));
    // Evidence delivered alone is the delivery, and the judge reads it.
    const supporting = new Set(part ? files : support.length < files.length ? support : []);
    if (judgeMode && supporting.size) log(`  gate: ${supporting.size} supporting file(s) (checks, evidence, logs) get the automatic checks only`);
    const run = runGateOnce(files, { ...gateOpts, supporting, ...(failedChecks.length ? { offline: true } : {}) });
    const claims = criteria.length ? claimProblems(args.outputsRoot, criteria, workDirs) : [];
    const seriousFindings = [
      ...seriousFindingsOf(run, args.outputsRoot),
      ...claims.map(c => ({ key: findingKey("criterion", c.id), text: `blocking criterion ${c.id} (${c.description}): ${c.why}`, detail: "" })),
      ...failedChecks.filter(c => c.blocking).map(c => ({ key: findingKey("check", c.id, ...c.lines), text: `program check ${c.id} (${c.description}) failed`, detail: c.lines[0] ?? "" })),
    ];
    return { files, run, claims, checks, serious: seriousFindings.map(f => f.text), seriousFindings, pass: run.pass && claims.length === 0 && failedChecks.length === 0 };
  };
  // Every round goes to _GATE-FINDINGS.md, for whoever follows the run.
  const findingsFile = path.join(args.outputsRoot, GATE_FINDINGS_FILE);
  const recordRound = (e: Evaluation) => appendGateFindings(args.outputsRoot, [
    gateRoundBlock({ round: revUsed, pass: e.pass, outputsRoot: args.outputsRoot, run: e.run, claims: e.claims, serious: e.serious.length }),
    ...(e.checks.length ? ["", ...checksBlock(e.checks)] : []),
  ].join("\n"));

  if (stopped()) return finishStopped("quality gate");
  let ev = evaluate();
  // Unchecked, only a leaked secret leaves a verdict and a finding behind.
  gateRan = checked || !ev.pass;
  if (ev.run.stopped) return finishStopped("quality gate");
  if (gateRan) appendGateFindings(args.outputsRoot, `## Gate run · ${args.pid} · ${new Date().toISOString()}\n`);
  if (ev.run.judgeQuota) return judgeQuotaWait(ev.run);
  if (gateRan) recordRound(ev);
  // The serious findings the round before the last correction carried.
  let previousSerious: SeriousFinding[] | null = null;
  // Ids of the program checks that passed in some earlier round of this delivery.
  const approvedByProgram = new Set<string>();
  let noProgress = false;
  // A correction's runtime could not run at all (not a quota): the loop ends
  // and the last real round decides.
  let runtimeBlocked = false;
  rounds: while (!ev.pass) {
    // A serious finding keeps being corrected past the normal limit, up to
    // `seriousExtra` more rounds; the limit is read again every round, so a
    // round that clears the serious part falls back to the normal one.
    const limit = ev.serious.length ? maxRevisions + seriousExtra : maxRevisions;
    if (revUsed >= limit) break;
    // The extra rounds are granted for progress: when the correction just made
    // left the same serious findings (same rubric and file, same criterion) as
    // the round before it, another one will not do better. The run ends now,
    // withheld, with the findings on record. The normal rounds always run.
    if (revUsed >= maxRevisions && previousSerious && sameSeriousFindings(previousSerious, ev.seriousFindings)) {
      noProgress = true;
      warn(`  gate: correction ${revUsed} left the same ${ev.serious.length} serious finding(s) as the round before it — no progress, stopping the corrections (${findingsFile})`);
      appendGateFindings(args.outputsRoot, `No progress: round ${revUsed} carries the same serious findings as round ${revUsed - 1}, so no further correction runs and the delivery is withheld.\n`);
      break;
    }
    if (stopped()) return finishStopped(`correction round ${revUsed + 1}`);
    revUsed++;
    args.phaseStarted?.("revision", { round: revUsed, limit, serious: ev.serious.length });
    const limitSource = ev.serious.length && seriousExtra
      ? `max_revisions ${maxRevisions} + ${seriousExtra} for serious findings`
      : `max_revisions ${maxRevisions}`;
    warn(`  gate FAIL — auto-revision ${revUsed}/${limit} (${limitSource}${ev.serious.length ? `; ${ev.serious.length} serious finding(s)` : ""})`);
    for (const f of ev.seriousFindings) warn(`    ! ${shortLine(f.detail ? `${f.text} · ${f.detail}` : f.text)}`);
    if (revUsed === 1) warn(`    findings: ${findingsFile}`);
    previousSerious = ev.seriousFindings;
    // Full paths and the outputs root: a round that has to start cold (below)
    // has no conversation to recover them from.
    const failedChecks = ev.checks.filter(c => c.state === "fail" || (c.absent && revUsed === 1));
    // A criterion a program had approved now fails: the last correction broke
    // it while answering another finding. This round undoes that and nothing
    // else, or the two kinds of finding take turns until the rounds run out.
    const regressed = failedChecks.filter(c => approvedByProgram.has(c.id));
    for (const c of ev.checks) { if (c.state === "pass") approvedByProgram.add(c.id); }
    if (regressed.length) appendGateFindings(args.outputsRoot, `Round ${revUsed}: the last correction broke ${regressed.map(c => c.id).join(", ")}, which a program had approved. The next correction restores it and answers nothing else.\n`);
    // Each finding goes to whoever made the file, in the session that made it.
    for (const turn of correctionTurns(args.workers, args.outputsRoot, regressed.length
      ? { checks: regressed, fails: [], claims: [] }
      : { checks: failedChecks, fails: ev.run.fails, claims: ev.claims })) {
      if (stopped()) return finishStopped(`correction round ${revUsed}`);
      const fixLines = regressed.length ? [
        "Your last correction broke a criterion that a program had already approved. Restore it: fix exactly the lines below and change nothing else. Whatever finding led you to that change is overruled by the program.",
        ...turn.checks.flatMap(c => [`  ${c.id} — ${c.description}:`, ...c.lines.map(l => `    - ${l}`)]), "",
      ] : [
        // What a program found comes first: it is exact, and it is checked again
        // by the same program after the correction.
        ...(turn.checks.length
          ? ["A program checked the deliverables and these points are wrong (each line is one thing to fix; the same program runs again after your correction):",
            ...turn.checks.flatMap(c => [`  ${c.id} — ${c.description}:`, ...c.lines.map(l => `    - ${l}`)]), ""]
          : []),
        ...turn.fails.flatMap(fl => [
          `File ${path.resolve(fl.file)}:`,
          // Offline rules do not read the brief: a point that only goes against
          // what it asked for is no defect, and padding or restructuring the
          // file to silence it bends the work.
          ...(fl.judgeNoVerdict ? [`  (${JUDGE_NO_VERDICT_NOTE} Fix each point that is a real defect, and a leaked secret or an invalid file always is. A point that only goes against what the brief asked for stays as the brief asked, and _DECISIONS.md says why.)`] : []),
          ...fl.fixes.map(x => `  - ${x}`),
        ]),
        ...(turn.claims.length
          ? ["Blocking criteria of the brief with no proof in _CLAIMS.json:", ...turn.claims.map(c => `  - ${c.id} (${c.description}): ${c.why}`)]
          : []),
      ];
      const fixPrompt = [
        "The quality gate rejected the deliverables. Fix EXACTLY these points, rewriting the files at the same path:",
        "",
        ...fixLines,
        "",
        ...settledCriteriaRule(applicableChecks(programChecks, args.outputsRoot)),
        `The deliverables are in ${path.resolve(turn.worker?.dir ?? args.outputsRoot)}.`,
        workElsewhereRule(path.resolve(turn.worker?.dir ?? args.outputsRoot), workDirs),
        ...(turn.claims.length
          ? [`Each blocking criterion needs an entry in _CLAIMS.json whose files exist under ${path.resolve(args.outputsRoot)}${workDirs.length ? ` or under ${workDirs.join(", ")}` : ""}. _CLAIMS.json is ${claimsContract(criteria, [path.resolve(args.outputsRoot), ...workDirs])}`]
          : []),
        ...(solo ? ["Then update _CLAIMS.json wherever what it says changed."] : []),
        scopeGuard(),
        "Do not print a summary: deliver the corrected files.",
      ].join("\n");
      const turnRuntime = turn.worker?.runtime ?? args.runtime;
      const turnSession = turn.worker ? turn.worker.sessionId : sessionId;
      const revise = (resume: string | undefined, prompt: string) => correct(resume, prompt, `revision ${revUsed}${turn.worker ? ` · ${turn.worker.label}` : ""}`, turnRuntime, correctionEffort(turnRuntime, revUsed > 1 && ev.serious.length > 0));
      let rr = revise(turnSession || undefined, fixPrompt);
      let coldRetry = false;
      // A stop kills the correction's worker, which reads like a session that
      // did not resume: the cold retry below would start a new one.
      if (!rr.ok && stopped()) return finishStopped(`cold retry of correction ${revUsed}`);
      // A spent quota is not a session that failed to resume: a cold retry would
      // meet the same limit, and so would every round after it.
      const quotaNow = !rr.ok ? classify(turnRuntime, rr) : null;
      if (!rr.ok && turnSession && quotaNow?.kind !== "quota_exhausted" && quotaNow?.kind !== "auth_failed") {
        // The session could not be resumed (expired, pruned, another runtime).
        // Without a second try the gate re-ran on unchanged files and the round
        // was spent; a cold run gets the brief the resumed one would have had.
        coldRetry = true;
        warn(`  revision ${revUsed}: the session did not resume — retrying cold`);
        rr = revise(undefined, [fixPrompt, "", "The brief these deliverables answer:", args.brief].join("\n"));
      }
      // The runtime answered from a NEW conversation (agy on an id it no longer
      // knows): the correction ran without the run's context. Not re-run (the
      // turn was paid); said here and in the audit.
      if (rr.resumeLost) {
        warn(`  revision ${revUsed}: the session did NOT resume — this correction ran without the previous context`);
        for (const w of rr.warnings ?? []) warn(`    ${w}`);
      }
      // A correction whose runtime failed (a spent quota, a credential, the
      // transport) did not run: it is not a round. Counted, it used to spend the
      // limit and, re-gated on unchanged files, read as "no progress" — two such
      // "rounds" in 16 seconds withheld a delivery on 2026-10-14.
      const failure = !rr.ok ? classify(turnRuntime, rr) : null;
      const notARound = !!failure && (failure.kind !== "error" || isTransportFailure([rr.error, rr.stderr].filter(Boolean).join("\n")));
      emit("revision_auto", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, attempt: revUsed, ok: rr.ok, ...(turn.worker ? { worker: turn.worker.label } : {}), ...(coldRetry ? { cold_retry: true } : {}), ...(rr.resumeLost ? { resume_lost: true } : {}), ...(ev.serious.length ? { serious: ev.serious.length } : {}), failed_rubrics: failedRubricNames(ev.run, ev.claims.length), ...(notARound ? { counted: false, runtime_failure: failure!.kind === "error" ? "transport" : failure!.kind } : {}) });
      if (rr.sessionId) {
        if (turn.worker) { turn.worker.sessionId = rr.sessionId; turn.worker.onSession?.(rr.sessionId); }
        else { sessionId = rr.sessionId; args.onSession?.(rr.sessionId); }
        if (led) ledgerTry(() => runLedger.recordSession(led.handle, led.runId, rr.sessionId), warn);
      }
      workerEnded();
      if (notARound) {
        revUsed--;
        previousSerious = null;
        const why = String(rr.error || rr.stderr || `exit ${rr.exitCode}`);
        if (failure!.kind === "quota_exhausted") {
          appendGateFindings(args.outputsRoot, `Correction ${revUsed + 1} did not run: the runtime's quota is spent (${failure!.hint}). Not counted as a round; the delivery waits for the reset.\n`);
          const q = quotaStop(why, turnRuntime);
          return finishQuota({ step: "correction", resetAt: q?.resetAt ?? new Date(Date.now() + failure!.ttlSec * 1000).toISOString(), named: q?.named ?? false, hint: failure!.hint }, why);
        }
        const kind = failure!.kind === "error" ? "transport" : failure!.kind;
        warn(`  correction ${revUsed + 1} did not run (${kind}: ${shortLine(why)}): not counted as a round, and no further correction runs on this runtime`);
        appendGateFindings(args.outputsRoot, `Correction ${revUsed + 1} did not run (${kind}: ${shortLine(why)}). Not counted as a round; the corrections stop here.\n`);
        runtimeBlocked = true;
        break rounds;
      }
    }
    if (stopped()) return finishStopped(`gate after correction ${revUsed}`);
    ev = evaluate();
    if (ev.run.stopped) return finishStopped(`gate after correction ${revUsed}`);
    if (ev.run.judgeQuota) return judgeQuotaWait(ev.run);
    recordRound(ev);
  }
  if (runtimeBlocked) emit("x_corrections_blocked", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, revisions: revUsed });
  gatedFiles = ev.files;

  notAssessedFiles = Object.entries(ev.run.notAssessed ?? {}).map(([f, reason]) => ({ file: path.relative(args.outputsRoot, f).replace(/\\/g, "/") || path.basename(f), reason }));
  noVerdictFiles = judgeNoVerdictFiles(ev.run, args.outputsRoot);
  const gateOutcome = (!checked || part) && ev.pass ? "skipped" : decideGateOutcome(ev.files, ev.pass, notAssessedFiles.length);
  const mode = gateModeOf(ev.run);
  const judgedFiles = Object.values(ev.run.modes).filter(m => m === "judge").length;
  mark("gated", { metaPatch: { gate: gateOutcome, revisions: revUsed } });
  const serious = [
    ...ev.serious,
    ...(args.reviewBlockingMissed ?? []).map(id => `review: blocking criterion ${id} was not confirmed`),
  ];
  // The completeness ceiling binds ONLY when the manifest did not prove the
  // deliverable set complete.
  const ceiling = args.completenessCeiling && !manifestVerified ? args.completenessCeiling : null;
  const ceilingWithholds = !!ceiling && (ceiling.mode ?? "withhold") === "withhold";

  if (gateOutcome === "skipped") {
    // Nothing judged it: neither gate_passed nor gate_failed.
    if (part) {
      log(`  ready: ${ev.files.length} file(s) pass the automatic checks${revUsed ? ` after ${revUsed} correction(s)` : ""}; not judged yet, ${part} is judged when every part is ready`);
      emit("x_part_ready", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, part_of: part, files: ev.files.length, revisions: revUsed });
    }
  } else if (gateOutcome === "pass") {
    log(`  gate PASS (${ev.files.length} file(s)${revUsed ? `, after ${revUsed} revision(s)` : ""}, ${mode} mode)`);
    emit("gate_passed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: ev.files.length, revisions: revUsed, mode, judged_files: judgedFiles });
  } else if (gateOutcome === "not_assessed") {
    // Not a pass: the judge did not look at these files. The run is not
    // blocked for it; the delivery says so and the person decides.
    warn(`  gate NOT ASSESSED: the judge gave no verdict on ${notAssessedFiles.length} file(s) the heuristics passed (${notAssessedFiles.map(n => n.file).join(", ")})`);
    for (const n of notAssessedFiles) warn(`    ? ${shortLine(`${n.file}: ${n.reason}`)}`);
    emit("x_gate_not_assessed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: ev.files.length, revisions: revUsed, mode, judged_files: judgedFiles, not_assessed: notAssessedFiles });
  } else {
    // A fail the heuristics gave in the judge's place: what they flag was found
    // without reading the brief, and the person reading the run must know it.
    if (noVerdictFiles.length) {
      warn(`  the judge gave no verdict on ${noVerdictFiles.length} failed file(s): the offline rules decided them without reading the brief (${noVerdictFiles.map(n => n.file).join(", ")})`);
      for (const n of noVerdictFiles) warn(`    ? ${shortLine(`${n.file}: ${n.reason}`)}`);
    }
    emit("gate_failed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: ev.files.length, revisions: revUsed, mode, judged_files: judgedFiles, serious: ev.serious.length, failed_rubrics: failedRubricNames(ev.run, ev.claims.length), ...(noVerdictFiles.length ? { judge_no_verdict: noVerdictFiles } : {}) });
  }

  const withhold = (verdict: DeliveryResult["gateOutcome"], why: { ceiling?: string; serious?: string[] }): DeliveryResult => {
    emit("x_delivery_withheld", {
      trace_id: args.pid, project_id: args.pid, business_slug: args.slug,
      files: produced.length, gated_files: ev.files.length, revisions: revUsed,
      outputs_root: args.outputsRoot, gate: verdict,
      ceiling: why.ceiling ? "completeness" : null, ceiling_reason: why.ceiling ?? null,
      ...(why.serious?.length ? { serious: why.serious } : {}),
      ...(noProgress ? { no_progress: true } : {}),
    });
    mark("withheld", {
      metaPatch: {
        gate: verdict, files: produced.length, revisions: revUsed,
        ...(why.ceiling ? { ceiling: "completeness", ceiling_reason: why.ceiling } : {}),
        ...(why.serious?.length ? { serious: why.serious } : {}),
        ...(noProgress ? { no_progress: true } : {}),
      },
    });
    return finish({ exitCode: 2, state: "withheld", gateOutcome: verdict, serious: why.serious, ceilingApplied: why.ceiling ?? null, reservations: reservationsOnDisk() });
  };
  const withholdByCeiling = (reason: string, verdict: DeliveryResult["gateOutcome"]): DeliveryResult => {
    warn(`  delivery WITHHELD by the completeness ceiling: the gate (${verdict}) judges the QUALITY of what exists, not whether the set is complete, and no verified manifest proves that. The artifacts stay in ${args.outputsRoot}; a human decides.`);
    return withhold(verdict, { ceiling: reason });
  };
  const deliver = (verdict: DeliveryResult["gateOutcome"], given: string[], ceilingApplied: string | null): DeliveryResult => {
    // A blocking criterion its program could not measure is not a pass: the
    // delivery goes out, and says which criterion nobody verified.
    const unmeasured = ev.checks.filter(c => c.state === "not_measured" && c.blocking);
    const blocks = unmeasured.length ? [...given, [
      "# QA reservations — criteria that were not measured",
      "",
      "A program decides these acceptance criteria, and it could not run to an answer. Not measured is not approved:",
      "",
      ...unmeasured.flatMap(c => [`- ${c.id} — ${c.description}`, ...c.lines.map(l => `  - ${l}`)]),
      "",
    ].join("\n")] : given;
    if (unmeasured.length) warn(`  ${unmeasured.length} blocking criterion(s) NOT MEASURED by their program (${unmeasured.map(c => c.id).join(", ")}) — delivered with reservations`);
    let reservations: string | null = null;
    for (const block of blocks) reservations = appendReservations(args.outputsRoot, block) ?? reservations;
    if (blocks.length) {
      emit("x_delivered_with_reservations", {
        trace_id: args.pid, project_id: args.pid, business_slug: args.slug,
        files: produced.length, gated_files: ev.files.length, revisions: revUsed, ceiling: maxRevisions,
        ...(ceilingApplied ? { completeness_ceiling: ceilingApplied } : {}),
      });
    }
    // Publication (PDF, HTML, zip) can run an agent of its own: the run keeps
    // its lease through it, and a publication that throws is reported, not fatal.
    renew(PUBLISH_LEASE_SEC);
    let hook: ReturnType<NonNullable<DeliveryArgs["afterGate"]>> | undefined;
    try { hook = args.afterGate?.({ gateOutcome: verdict, produced }); }
    catch (e) {
      const error = (e as Error)?.message ?? String(e);
      warn(`  ⚠ publication after the gate failed: ${error} (the deliverables are in ${args.outputsRoot})`);
      emit("x_after_gate_failed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, error });
    }
    const zipPath = hook && typeof hook === "object" ? hook.zipPath ?? null : null;
    const withReservations = blocks.length > 0;
    // The seal: the hash of every file that goes out under this verdict, so a
    // later edit shows as a change to something approved (delivery-seal.ts).
    const seal = writeSeal(args.outputsRoot, {
      trace: args.pid, gate: verdict, state: withReservations ? "delivered_with_reservations" : "delivered",
      // Every work file, the small ones too: a total in a four-byte file is part of what was approved.
      files: listWorkFiles(args.outputsRoot).filter(f => { const r = path.relative(args.outputsRoot, f); return !isRunStateFile(r) && !isDependencyNoise(r, namedInBrief); }),
      inputs: briefInputFiles(args.brief, args.outputsRoot),
    });
    sealed = !!seal;
    // The choices the worker made alone: what the person reads to ask for another way.
    if (fs.existsSync(path.join(args.outputsRoot, "_DECISIONS.md"))) log(`  decisions the worker made on its own: ${path.join(args.outputsRoot, "_DECISIONS.md")}`);
    if (seal) emit("x_delivery_sealed", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: seal.files.length, inputs: seal.inputs.length, gate: verdict });
    emit("delivered", { trace_id: args.pid, project_id: args.pid, business_slug: args.slug, files: produced.length, gate: verdict, zip: zipPath, ...(withReservations ? { reservations: true } : {}) });
    mark("delivered", {
      metaPatch: {
        gate: verdict, files: produced.length, zip: zipPath, revisions: revUsed,
        ...(withReservations ? { reservations: true } : {}),
        ...(ceilingApplied ? { ceiling: "completeness", ceiling_reason: ceilingApplied } : {}),
      },
    });
    return finish({
      exitCode: 0, state: withReservations ? "delivered_with_reservations" : "delivered", gateOutcome: verdict,
      zipPath, reservations: reservations ?? (withReservations ? reservationsOnDisk() : null), ceilingApplied,
    });
  };
  const incompleteBlock = (reason: string): string => [
    "# QA reservations — the set may be incomplete",
    "",
    `Delivered with reservations: ${reason}.`,
    "The quality gate judges the files that exist, not whether they are all of them. Check the deliverables against the brief before relying on them as the whole.",
    "",
  ].join("\n");

  // The files the judge could not assess, for the person who decides on them.
  const notAssessedBlock = (): string => [
    "# QA reservations — not assessed by the judge",
    "",
    "The LLM judge was asked to grade these files and gave no verdict; the heuristic rubrics passed them. Not assessed is not approved:",
    "",
    ...notAssessedFiles.map(n => `- \`${n.file}\`: ${n.reason}`),
    "",
  ].join("\n");

  if ((gateOutcome === "pass" || gateOutcome === "not_assessed" || gateOutcome === "skipped") && serious.length === 0) {
    if (ceiling && ceilingWithholds) return withholdByCeiling(ceiling.reason, gateOutcome);
    const blocks = [...(gateOutcome === "not_assessed" ? [notAssessedBlock()] : []), ...(ceiling ? [incompleteBlock(ceiling.reason)] : [])];
    return deliver(gateOutcome, blocks, ceiling?.reason ?? null);
  }

  if (serious.length) {
    // Rule A: what is still serious after the extended corrections never ships.
    warn(`  ${serious.length} SERIOUS finding(s) left after ${revUsed} correction round(s)${noProgress ? " (the last one made no progress)" : ""} — delivery WITHHELD (artifacts stay at ${args.outputsRoot}; findings in ${findingsFile}):`);
    for (const s of serious) warn(`    - ${s}`);
    if (args.forceDeliver) warn("  --force-deliver overrides a quality verdict, never a serious finding.");
    return withhold(gateOutcome, { serious });
  }

  if (args.forceDeliver) {
    // The ceiling outranks --force-deliver: that flag overrides a QUALITY
    // verdict, and completeness is not a quality verdict.
    if (ceiling && ceilingWithholds) return withholdByCeiling(ceiling.reason, "fail-forced");
    warn(`  gate still FAIL after ${revUsed} revision(s) — DELIVERING ANYWAY (--force-deliver, gate:"fail-forced")`);
    return deliver("fail-forced", ceiling ? [incompleteBlock(ceiling.reason)] : [], ceiling?.reason ?? null);
  }

  if ((args.gateExhaustedPolicy ?? "accept") === "withhold") {
    // Strict on request (an unattended caller): withhold. No `delivered`, exit 2.
    warn(`  gate still FAIL after ${revUsed} revision(s) — delivery WITHHELD (artifacts stay at ${args.outputsRoot}; use 'nrv revise ${args.pid} "<fix>"' or --force-deliver)`);
    return withhold("fail", {});
  }

  // Rule A: nothing serious is left, so the last attempt ships WITH
  // RESERVATIONS — a QA loop ends in a delivery, not a stall. Loudly:
  // _QA-RESERVATIONS.md names what the gate still flags (and that the QA
  // judgement itself may be wrong), the audit carries
  // x_delivered_with_reservations, the ledger meta records it. The
  // completeness ceiling still outranks: reservations cover a QUALITY verdict,
  // never a missing deliverable.
  if (ceiling && ceilingWithholds) return withholdByCeiling(ceiling.reason, "fail-accepted");
  const gateBlock = [
    "# QA reservations — delivered after the gate retry ceiling",
    "",
    `The quality gate still failed after ${revUsed} revision attempt(s) (limit ${maxRevisions}, quality_gate.max_revisions).`,
    "Nothing it flags is serious (no leaked secret, no invalid file, no material defect, no unproven blocking criterion), so the last attempt was delivered WITH RESERVATIONS instead of looping or withholding.",
    "",
    "What the gate still flags — judge these points yourself; the QA verdict can also be the wrong side (over-strict rubric, contract mismatch):",
    "",
    ...ev.run.fails.flatMap(fl => [`- ${path.basename(fl.file)}:`, ...(fl.judgeNoVerdict ? [`  - ${JUDGE_NO_VERDICT_NOTE} Why: ${shortLine(fl.judgeNoVerdict)}`] : []), ...fl.fixes.map(x => `  - ${x}`)]),
    "",
    `Iterate deliberately: nrv revise ${args.pid} "<fix instruction>"`,
    "",
  ].join("\n");
  warn(`  gate still FAIL after ${revUsed} revision(s), nothing serious — ACCEPTED WITH RESERVATIONS (_QA-RESERVATIONS.md)`);
  return deliver("fail-accepted", [...(ceiling ? [incompleteBlock(ceiling.reason)] : []), gateBlock], ceiling?.reason ?? null);
}

// ── runtime-error salvage ─────────────────────────────────────────────────

export interface RuntimeErrorArgs extends DeliveryArgs {
  /** The runtime's error verdict (host-agent-driver `error` / stderr). */
  runtimeError: string;
  /** Identity fields for the x_ event (squad_slug, employee, …). */
  errorContext?: Record<string, any>;
}

export interface RuntimeErrorOutcome {
  /** true when artifacts existed and the delivery pipeline ran over them, or
   *  when the run was already stopped (`result.stopped` says so). */
  judged: boolean;
  candidates: number;
  /** 1 when there was nothing to judge; QUOTA_WAIT_EXIT when the worker
   * stopped on a spent quota (nothing judged, `result.quotaWait` says until
   * when); otherwise the pipeline's own code (0 delivered · 2 withheld ·
   * 3 indeterminate). */
  exitCode: DeliveryExitCode;
  /** Null only when nothing was produced and nothing was decided. */
  result: DeliveryResult | null;
}

/**
 * Policy for a dispatched run whose runtime came back not-ok (a crash, a
 * timeout, a usage or turn limit).
 *
 * A runtime error is not proof that nothing was produced: the common case is a
 * limit hit at the very END of a long run, after the deliverables were already
 * written. Abandoning those files is exactly the failure Phase 4 exists to
 * prevent — unjudged artifacts sitting on disk, with no verify, no gate and no
 * delivered/withheld decision. Delivering them as a full pass is the opposite
 * failure: the worker never said it was done.
 *
 * So, with nothing on disk (run state does not count), the ledger row is
 * marked `failed` with the runtime's verdict. With artifacts, the row goes
 * STRAIGHT into verification carrying that verdict (last_error, and
 * meta.runtime_errored to the terminal row) — never through a transient
 * `failed`, which a waiter reads as final — and the run recovers into the SAME
 * delivery pipeline under a completeness ceiling: a serious finding is
 * withheld, anything else ships WITH RESERVATIONS naming the error, and only a
 * passing manifest verification lifts the cap. A caller may pass its own
 * `completenessCeiling`.
 */
export function deliverAfterRuntimeError(args: RuntimeErrorArgs): RuntimeErrorOutcome {
  const warn = args.warn ?? ((l: string) => console.error(l));
  const led = args.ledger ?? null;
  const candidates = candidateArtifacts(args.outputsRoot, args.brief);
  // A worker killed by `nrv run-track stop` comes back as a runtime error, and
  // its row is already terminal: runDelivery says so and spawns nothing.
  const closed = led ? ledgerTry(() => runLedger.getRun(led.handle, led.runId), warn) : null;
  if (closed && runLedger.isTerminal(closed.state)) {
    const result = runDelivery(args);
    return { judged: true, candidates: candidates.length, exitCode: result.exitCode, result };
  }
  // A worker that stopped on a spent quota was interrupted, not finished: no
  // gate, no correction, no judge on a runtime known to be dead. The row waits
  // for the reset (recordQuotaWait); what it wrote stays on disk for the resume.
  const quota = quotaStop(args.runtimeError, args.runtime);
  if (quota) {
    const q: QuotaWait = { step: "worker", resetAt: quota.resetAt, named: quota.named, hint: quota.hint };
    recordQuotaWait(args, q, args.runtimeError, { files: candidates.length, revisions: 0, gateRan: false });
    const result: DeliveryResult = {
      exitCode: QUOTA_WAIT_EXIT, delivered: false, state: "quota_wait", gateOutcome: "indeterminate", produced: candidates, gatedFiles: [],
      revisionsUsed: 0, sessionId: args.sessionId ?? null, zipPath: null, verifySource: "scan", ceilingApplied: null, serious: [],
      reservations: null, quotaWait: q,
    };
    return { judged: false, candidates: candidates.length, exitCode: QUOTA_WAIT_EXIT, result };
  }
  if (led) {
    ledgerTry(() => {
      if (candidates.length === 0) {
        runLedger.markState(led.handle, led.runId, "failed", { error: args.runtimeError, metaPatch: { runtime_errored: true } });
        return;
      }
      if (runLedger.getRun(led.handle, led.runId)?.state === "dispatched") runLedger.markState(led.handle, led.runId, "running");
      runLedger.markState(led.handle, led.runId, "verifying", { error: args.runtimeError, metaPatch: { runtime_errored: true } });
    }, warn);
  }

  if (candidates.length === 0) {
    writeDeliveryStatus(args.outputsRoot, { state: "failed", gate: "skipped", serious: [], reservations: null, exit_code: 1, ...revisionFields(args) });
    return { judged: false, candidates: 0, exitCode: 1, result: null };
  }

  warn(`  ⚠ the runtime reported an error (${args.runtimeError}) AFTER producing ${candidates.length} file(s).`);
  warn("    The artifacts are NOT abandoned: they go on to verification and the quality gate. A serious finding withholds them; otherwise they ship with reservations naming the error, never as a full pass.");
  args.audit("x_runtime_errored_with_artifacts", {
    trace_id: args.pid, project_id: args.pid, business_slug: args.slug,
    ...(args.errorContext ?? {}),
    target_kind: args.targetKind, runtime: args.runtime,
    error: args.runtimeError, candidates: candidates.length,
    outputs_root: args.outputsRoot,
  });

  const completenessCeiling = args.completenessCeiling ?? {
    reason: `the worker ended with a runtime error (${args.runtimeError.slice(0, 200)}), so nothing proves the set it left is complete`,
    mode: "reservations" as const,
  };
  const result = runDelivery({ ...args, completenessCeiling });
  return { judged: true, candidates: candidates.length, exitCode: result.exitCode, result };
}
