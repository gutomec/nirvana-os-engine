#!/usr/bin/env bun
/**
 * brief-squad.ts — register a brief for a squad and prepare the invocation plan.
 * Squad analogue of businesses/scripts/brief-business.ts.
 *
 * WHY THIS EXISTS (audit-trail guarantee, runtime-agnostic):
 * The agentic squad flow was "Read manifest → write enriched brief → Agent()",
 * with NO scripted step — so the ONLY way a squad dispatch left an audit trail
 * was the orchestrator agent voluntarily running `nrv audit emit dispatch_squad`.
 * Non-Claude runtimes (Codex, headless) routinely skip that, so `nrv doctor`
 * showed "no dispatches" even after real work. This script makes the audit event
 * a SIDE EFFECT of the prep step the agent must run anyway (it produces the
 * project dir + brief the subagent needs), so the trail exists on ANY runtime —
 * no reliance on the agent obeying SKILL.md.
 *
 * The actual invocation (spawning the subagent over squad.yaml + workflow) stays
 * the SKILL.md orchestrator's responsibility; this only validates + scaffolds +
 * emits the dispatch_squad / brief_received events. Every input is validated
 * before anything is written: an unknown or invalid squad, or a --project that
 * is a path, leaves no folder behind.
 *
 * Usage:
 *   bun brief-squad.ts <slug> "<brief text>" [--project <id>]
 */

import { runFolderId } from "../../_shared/lib/run-id.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { exec, paths, EXIT } from "../../_shared/lib/bun-helpers.ts";
import { engineBunCommand } from "../../_shared/lib/engine-bun.js";
import { resolveScope, enumerate, outputsDir } from "../../_shared/lib/scope.ts";
import { briefExcerpt } from "../../_shared/lib/brief-excerpt.ts";
import { scopeGuard } from "../../_shared/lib/scope-guard.ts";
import { preflightWarnings, squadPreflight } from "../../_shared/lib/squad-preflight.ts";

const skillDir = path.join(paths.CLAUDE_SKILLS_DIR, "squads");
const scope = resolveScope();

let slug = "";
let brief = "";
let projectId = "";

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--project") { projectId = argv[++i]; continue; }
  if (a === "-h" || a === "--help") {
    console.log('Usage: brief-squad <slug> "<brief>" [--project <id>]');
    process.exit(EXIT.OK);
  }
  if (!slug) slug = a;
  else if (!brief) brief = a;
  else { console.error(`ERROR: extra argument '${a}'`); process.exit(EXIT.INVALID_ARGS); }
}

if (!slug || !brief) {
  console.error('Usage: brief-squad <slug> "<brief>" [--project <id>]');
  process.exit(EXIT.INVALID_ARGS);
}

// A slug and a project id are folder NAMES, never paths: no separator of either
// OS, no '..', no drive letter, no trailing dot, no Windows device name.
const SAFE_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9_-])?$/;
const safeId = (id: string) => SAFE_ID.test(id) && !id.includes("..") && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i.test(id);
if (!safeId(slug)) {
  console.error(`ERROR: '${slug}' is not a squad slug (letters, digits, '.', '_', '-')`);
  process.exit(EXIT.INVALID_ARGS);
}
if (projectId && !safeId(projectId)) {
  console.error(`ERROR: --project must be a plain id (letters, digits, '.', '_', '-'), never a path: '${projectId}'`);
  process.exit(EXIT.INVALID_ARGS);
}

const hit = enumerate(scope, "squads").find(e => e.slug === slug && !e.overridden);
const target = hit?.dir ?? path.join(paths.SQUADS_DIR, slug);
if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
  console.error(`ERROR: squad '${slug}' not found (scope=${scope.mode})`);
  process.exit(EXIT.INVALID_ARGS);
}

// Validate the v5 manifest before dispatching (fail closed).
const validator = path.join(skillDir, "scripts", "validate-squad.ts");
const validate = exec(`${engineBunCommand()} ${JSON.stringify(validator)} ${JSON.stringify(target)}`, { silent: true });
if (!validate.ok) {
  console.error(validate.stdout || validate.stderr);
  process.exit(validate.code ?? EXIT.FAILURES);
}

// What the squad declares of its host (credentials, MCP servers): said here,
// before the dispatch, instead of surfacing as an empty string mid-run.
for (const line of preflightWarnings(squadPreflight(target, { cwd: process.cwd() }), slug)) {
  console.error(`[brief-squad] WARN: ${line}`);
}

const outputsRoot = outputsDir(scope);

// Project ID (generated when not given), same shape as brief-business. A
// generated id is claimed by creating its folder: two briefs for the same squad
// in the same second used to share one, and now the second takes the next suffix.
if (!projectId) {
  const base = runFolderId(slug);
  fs.mkdirSync(outputsRoot, { recursive: true });
  for (let n = 1; !projectId; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    try { fs.mkdirSync(path.join(outputsRoot, id)); projectId = id; }
    catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  }
}
// Only the dir we are about to write into: `handoffs/` was pre-created on the
// chance a handoff landed there, and most runs write none, so every brief left
// an empty directory behind. Whoever writes one creates it then, and the only
// reader (artifact-indexer) already guards with existsSync.
const projectDir = path.join(outputsRoot, projectId, "squads", slug);
fs.mkdirSync(projectDir, { recursive: true });

const briefFile = path.join(outputsRoot, projectId, "brief.md");
fs.mkdirSync(path.dirname(briefFile), { recursive: true });
const submitted = new Date().toISOString().replace(/\.\d+Z$/, "Z");
fs.writeFileSync(briefFile, `# Brief

**Squad:** ${slug}
**Project ID:** ${projectId}
**Submitted:** ${submitted}

## Content

${brief}

${scopeGuard()}
`);

// Audit — the whole point. Emit brief_received AND dispatch_squad with the
// normalized `squad_name` field (the improver/learning loop reads squad_name).
// Dual-write: project-local audit.jsonl + the harness daily log (so nrv glance,
// nrv doctor and validate-chain see it). This runs regardless of runtime.
//
// Both events carry `trace_id` and both carry the brief excerpt. Neither used to:
// brief_received had no trace, so buildRuns filed it under "no-trace" and the run
// that asked for the work never got its own brief; and the only emitter that did
// carry the text was the router CLI, which has no trace at all. Half the record in
// each of two events reached nobody. `brief_chars` stays: it is the TRUE length,
// which the bounded excerpt can no longer tell you.
const auditFile = path.join(projectDir, "audit.jsonl");
const excerpt = briefExcerpt(brief);
function emit(event: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({
    ts: submitted, event, trace_id: projectId, project_id: projectId, squad_name: slug,
    brief_excerpt: excerpt, brief_chars: brief.length, ...extra,
  });
  fs.appendFileSync(auditFile, line + "\n");
  try {
    const { harnessLogsDir } = require(path.join(skillDir, "..", "_shared", "lib", "log-paths.ts"));
    const auditDir = path.join(harnessLogsDir({ cwd: projectDir }), submitted.slice(0, 10));
    fs.mkdirSync(auditDir, { recursive: true });
    fs.appendFileSync(path.join(auditDir, "audit.jsonl"), line + "\n");
  } catch { /* non-fatal */ }
}
emit("brief_received");
emit("dispatch_squad");

// Open the dispatch run-ledger row for this agentic dispatch. Same reasoning as
// the audit events above, one layer up: the supervisor's never-forgotten
// guarantee only ever covered scripted dispatch, because only `nrv dispatch
// --exec` opened a run. An agent orchestrating in-session left the ledger empty,
// so a run that finished — or died — reached nobody. Making it a side effect of
// the prep step the agent must run anyway is what turns the guarantee from prose
// into coverage. Fail-soft: openAgenticRun warns and returns null, never throws.
//
// Not under a scripted dispatch: `nrv dispatch --exec` spawns this script only to scaffold and
// tracks the run in the ledger itself, which it states with NIRVANA_DISPATCH_TRACKS_RUN=1. The
// agentic row would then be a second one that no process closes, escalated to a human as
// stalled once its lease expired.
const trackedByDispatch = process.env.NIRVANA_DISPATCH_TRACKS_RUN === "1";
let runId: string | null = null;
if (!trackedByDispatch) {
  try {
    const { openAgenticRun } = require(path.join(skillDir, "..", "harness", "lib", "run-ledger.ts"));
    runId = openAgenticRun({
      projectId, traceId: projectId, targetSlug: slug, targetKind: "squad",
      outputsRoot: projectDir, projectDir,
      meta: { opened_by: "brief-squad", brief_path: briefFile },
    })?.runId ?? null;
  } catch (e: any) {
    console.error(`[brief-squad] WARN: run-ledger unavailable (${e.message}) — this dispatch will not be supervised`);
  }
}

// A business that delegates is alive: when an employee dispatches this squad under
// the business's project, beat the business's agentic row as a side effect. Its
// employee never has to remember a heartbeat. Fail-soft: beatAgenticRuns never throws.
try {
  const { beatAgenticRuns } = require(path.join(skillDir, "..", "harness", "lib", "run-ledger.ts"));
  beatAgenticRuns({ projectId, traceId: projectId, source: "brief-squad" });
} catch { /* the ledger is not this script's job */ }

// Initial HANDOFF.json — minimum state to allow resume after /clear or crash.
try {
  const { writeHandoff } = require(path.join(skillDir, "..", "_shared", "lib", "handoff.js"));
  writeHandoff(projectDir, {
    project_id: projectId,
    squad_name: slug,
    run_id: runId,
    phase: "plan",
    brief_original: brief,
    last_task_completed: null,
    next_task_id: null,
    decisions: [],
    open_questions: [],
    audit_log_path: "audit.jsonl",
    resumption_prompt_hint: `Project just received initial brief. Start the ${slug} squad entry workflow.`,
  });
} catch (e: any) {
  console.error(`[brief-squad] WARN: HANDOFF.json write failed: ${e.message}`);
}

console.log(`OK: brief registered.

  Project ID:    ${projectId}
  Squad:         ${slug}
  Project dir:   ${projectDir}
  Brief file:    ${briefFile}
  Audit log:     ${auditFile}
  Run ID:        ${runId ?? (trackedByDispatch ? "(tracked by the dispatch that spawned this step)" : "(not tracked — see the warning above)")}

Next step (run by the skill via the Agent tool):
  Spawn a subagent over ${slug}/squad.yaml + workflow, with the brief above and
  output_path in ${projectDir}. Wait for the deliverable; the worker's account of it ends the run.
${runId ? `
REQUIRED when you finish (this is what tells the owner it is done):
  nrv run-track close ${runId} --state delivered|withheld|failed [--error "<reason>"]` : ""}`);

process.exit(EXIT.OK);
