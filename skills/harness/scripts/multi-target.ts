#!/usr/bin/env bun
// multi-target.ts — `nrv multi-target plan|run|status`: the scripted entry of
// the multi-target engine.
//
// A plan declared in a file (schema nirvana.multi-target-plan/v1alpha1, by
// convention at .nirvana/plans/<trace_id>.json) is compiled into the manifest,
// the Gauntlet policy and the aggregate reservation, then executed by
// coordinateMultiTargetPlan over the Run Kernel ports and the production
// dispatch adapters. Nothing here re-implements dispatch: every node still runs
// scripts/dispatch.ts as a subprocess with its own exit codes, audit chain and
// canaries, and no existing dispatch route changes.
//
//   nrv multi-target plan   <file> [--project <id>]                       compile and print, no execution
//   nrv multi-target run    <file> [--project <id>] [--runtime <rt>] [--owner <id>] [--max-cost <usd>] [--retry-failed] [--detach] [--json]
//   nrv multi-target status <file|runId> [--project <id>] [--json]        read-only projection
//
// `run` is on by default: the `multi_target.enabled` setting (settings.ts).
// NIRVANA_MULTI_TARGET_KILL_SWITCH=1|true|on turns it off, and so does
// NIRVANA_MULTI_TARGET_ENGINE=0|false|off (the opt-in flag of the first
// releases; `=1` is still accepted and changes nothing), or
// `multi_target.enabled: false` in the project or global config. A refusal
// names what switched it off, audits `x_multi_target_disabled`, exits 4 and
// touches neither the kernel nor the workspace. Repeating `run` with the same plan
// resumes: the coordinator is idempotent, completed nodes never spawn twice,
// and a terminal Run answers without executing anything.
//
// `--retry-failed` reopens a plan whose Run ended `failed` or `withheld` once
// its cause was fixed. The Run state machine (lib/run-kernel/lifecycle.ts) has
// no transition out of a terminal state, so the retry is a NEW canonical Run
// chained to the previous one by `parentRunId`: `run_mt_<projectId>`, then
// `run_mt_<projectId>_r2`, `_r3`... The new Run starts from the previous
// coordinator snapshot with `delivered` nodes preserved (outputs and result
// markers untouched) and every other terminal node back to `pending`, so only
// what is missing executes. `run` and `status` always address the latest Run
// of that chain.
//
// Each part starts as soon as every part it waits for is delivered, up to
// `multi_target.max_parallel` at once and one more only while the computer has
// room (lib/machine-room.ts). Each runs as a job of its own (`nrv job list`),
// named `<project>-<part>`, so it is told, revised and stopped alone, outlives
// this process, and a resumed plan waits on it instead of starting it again.
// `--detach` runs the plan itself as a job and returns its id at once.
//
// The nodes are parts of one work (`--part-of <project>`): none is judged alone.
// Once all of them are delivered, `nrv work judge <project>` judges the whole
// and sends each problem to the session of the node that made it.
//
// Exit codes: 0 delivered · 1 failed · 2 withheld · 75 the judge waits for its
// quota (repeat the command) · 4 invalid plan, invalid
// arguments, engine switched off, or a retry refused (plan or reservation
// changed, Run not terminal, nothing to reopen).
//
import { EFFORT_LEVELS } from "../../_shared/lib/system-model.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { z } from "zod";
import type { DependencyGraph } from "../../_shared/lib/dependency-graph.ts";
import { compileMultiTargetGauntletPolicy, type CompiledMultiTargetPlan, type MultiTargetGauntletPolicy } from "../lib/plan-compiler.ts";
import { reserveAggregateGauntletBudget, type AggregateGauntletBudgetReservation } from "../lib/gauntlet/aggregate-budget.ts";
import { coordinateMultiTargetPlan, retryMultiTargetSnapshot, type MultiTargetCoordinatorSnapshot, type MultiTargetNodeProjection } from "../lib/gauntlet/multi-target-coordinator.ts";
import { createRunKernelMultiTargetPorts, type RunKernelMultiTargetPorts } from "../lib/gauntlet/run-kernel-multi-target-ports.ts";
import { createDispatchMultiTargetAdapters, MULTI_TARGET_JOB_FILE, partProjectId, planWorkspace, type MultiTargetNodeOptions } from "../lib/gauntlet/multi-target-dispatch-adapters.ts";
import { machineRoom } from "../lib/machine-room.ts";
import { isWorkPlan, workPlanToPlan } from "../lib/work-plan.ts";
import { adoptJob, JOB_ID_ENV, startDetachedJob } from "../lib/job-launch.ts";
import { createJob, JOB_CANCELLED_EXIT, listJobs, noteJob, openJobStore, refreshJob } from "../../_shared/lib/job-store.ts";
import { projectMultiTargetRun } from "../lib/gauntlet/multi-target-projection.ts";
import { appendEvent, createRun, getRun, openKernel, transitionRun, type KernelHandle } from "../lib/run-kernel/store.ts";
import { canonicalJson } from "../lib/run-kernel/canonical-json.ts";
import { canTransition, TERMINAL_RUN_STATES } from "../lib/run-kernel/lifecycle.ts";
import type { CanonicalRunState, RunProjection } from "../lib/run-kernel/types.ts";
import { detectExecutionRuntime } from "../lib/control-plane/execution-runner.ts";
import { canonicalRuntimeName } from "../lib/runtime-rules.ts";
import { freezeExecutionSnapshot } from "../lib/runtime-snapshot.ts";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { MULTI_TARGET_ENGINE_ENV, MULTI_TARGET_KILL_SWITCH_ENV } from "../../_shared/lib/settings-schema.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { QUOTA_WAIT_EXIT } from "../lib/delivery-pipeline.ts";
import { openFacts } from "../lib/work-facts.ts";
import { findWork, workFolder } from "../lib/work-record.ts";
import { attemptsAccount, isAttemptsPlan, writeAttemptsAccount } from "../lib/attempts.ts";
import { accountIn } from "../lib/worker-account.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const requireCjs = createRequire(import.meta.url);
const auditLib = requireCjs("../lib/audit.js") as {
  emit(event: string, payload: Record<string, unknown>, ctx?: Record<string, unknown>): unknown;
};

export const PLAN_SCHEMA_VERSION = "nirvana.multi-target-plan/v1alpha1";
export const ENGINE_FLAG = MULTI_TARGET_ENGINE_ENV;
export const KILL_SWITCH = MULTI_TARGET_KILL_SWITCH_ENV;
const DISPATCH_SCRIPT_ENV = "NIRVANA_DISPATCH_SCRIPT";
const EXIT = { delivered: 0, failed: 1, withheld: 2, invalid: 4 } as const;
const TERMINAL_NODE_STATES = new Set<MultiTargetNodeProjection["state"]>(["delivered", "withheld", "failed", "skipped", "stalled"]);

// ── plan file ───────────────────────────────────────────────────────────────

const NodeSchema = z.strictObject({
  id: z.string().min(1),
  type: z.enum(["company", "squad", "agent", "deliverable", "brief"]),
  payload: z.record(z.string(), z.unknown()).optional(),
});
const EdgeSchema = z.strictObject({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  type: z.string().min(1),
  meta: z.record(z.string(), z.unknown()).optional(),
});
// A node's payload may carry other keys (a composition's own); these are the ones a dispatch reads.
const NodeOptionsSchema = z.object({
  slug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9._-]+)?$/, "a business or squad slug (a squad may add :<capability>)").optional(),
  runtime: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "a runtime id, such as claude-code or codex").optional(),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]*$/, "a model id").optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  skills: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@\/-]*$/, "a skill name of the catalog")).optional(),
  skills_mode: z.enum(["auto", "fill", "declared", "off"]).optional(),
  intake: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.string()).optional(),
  ask_person: z.boolean().optional(),
  safe: z.boolean().optional(),
  // One of several attempts at the same brief (attempts.ts): a work of its own, judged at its own end.
  attempt: z.boolean().optional(),
});
const PlanFileSchema = z.strictObject({
  schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
  projectId: z.string().min(1).optional(),
  brief: z.string().min(1),
  // Numbers, names, prices and dates more than one part gives, settled before any part starts (work-facts.ts).
  facts: z.array(z.string().min(1)).optional(),
  briefs: z.record(z.string(), z.string().min(1)),
  graph: z.strictObject({ nodes: z.array(NodeSchema), edges: z.array(EdgeSchema) }),
  // Handed to the policy compiler untouched: it owns every semantic check.
  policy: z.record(z.string(), z.unknown()).optional(),
  runtime: z.string().min(1).optional(),
  budgetUsd: z.record(z.string(), z.number().nonnegative()).optional(),
  // The most one run of the plan may cost: no part starts once what the parts reported reaches it.
  maxCostUsd: z.number().positive().optional(),
});
export type MultiTargetPlanFile = z.infer<typeof PlanFileSchema>;

export interface PlanIssue { path: string; message: string }
export interface LoadedPlan {
  file: MultiTargetPlanFile;
  compiled: CompiledMultiTargetPlan;
  reservation: AggregateGauntletBudgetReservation | null;
}

/** Shape and cross-reference checks of the plan file; graph semantics belong to the compiler. */
export function validatePlanFile(raw: unknown): { plan: MultiTargetPlanFile | null; issues: PlanIssue[] } {
  const parsed = PlanFileSchema.safeParse(raw);
  if (!parsed.success) {
    return { plan: null, issues: parsed.error.issues.map((issue) => ({ path: `/${issue.path.join("/")}`, message: issue.message })) };
  }
  const plan = parsed.data;
  const issues: PlanIssue[] = [];
  const nodeIds = new Set(plan.graph.nodes.map((node) => node.id));
  for (const id of Object.keys(plan.briefs)) if (!nodeIds.has(id)) issues.push({ path: `/briefs/${id}`, message: "node not found in graph" });
  for (const node of plan.graph.nodes) {
    if ((node.type === "company" || node.type === "squad" || node.type === "agent") && !plan.briefs[node.id]) {
      issues.push({ path: `/briefs/${node.id}`, message: `executable node ${node.id} has no brief` });
    }
  }
  for (const id of Object.keys(plan.budgetUsd ?? {})) if (!nodeIds.has(id)) issues.push({ path: `/budgetUsd/${id}`, message: "node not found in graph" });
  plan.graph.nodes.forEach((node, index) => {
    const parsed = NodeOptionsSchema.safeParse(node.payload ?? {});
    if (!parsed.success) for (const issue of parsed.error.issues) issues.push({ path: `/graph/nodes/${index}/payload/${issue.path.join("/")}`, message: issue.message });
  });
  return { plan: issues.length ? null : plan, issues };
}

/** What each part asks of its dispatch beyond its brief: who does it, on which runtime and model, with which skills. */
export function nodeOptionsOf(plan: MultiTargetPlanFile): Record<string, MultiTargetNodeOptions> {
  const options: Record<string, MultiTargetNodeOptions> = {};
  for (const node of plan.graph.nodes) {
    const parsed = NodeOptionsSchema.safeParse(node.payload ?? {});
    if (!parsed.success) continue;
    const { slug, runtime, model, effort, skills, skills_mode: skillsMode, intake, ask_person: askPerson, safe, attempt } = parsed.data;
    const picked: MultiTargetNodeOptions = {
      ...(slug ? { slug } : {}), ...(runtime ? { runtime } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(skills?.length ? { skills } : {}),
      ...(skillsMode ? { skillsMode } : {}), ...(intake && Object.keys(intake).length ? { intake } : {}), ...(askPerson ? { askPerson } : {}), ...(safe ? { safe } : {}),
      ...(attempt ? { attempt } : {}),
    };
    if (Object.keys(picked).length) options[node.id] = picked;
  }
  return options;
}

export function compilePlanFile(plan: MultiTargetPlanFile): { loaded: LoadedPlan | null; issues: PlanIssue[] } {
  const compiled = compileMultiTargetGauntletPolicy(plan.graph as DependencyGraph, plan.policy as MultiTargetGauntletPolicy | undefined);
  if (!compiled.plan) return { loaded: null, issues: compiled.issues };
  const reserved = reserveAggregateGauntletBudget(compiled.plan);
  if (reserved.issues.length) return { loaded: null, issues: reserved.issues };
  if (reserved.reservation?.status === "rejected") {
    return { loaded: null, issues: [{ path: "/policy/limits/maxCostUsd", message: `reservation rejected: ${reserved.reservation.reason}` }] };
  }
  return { loaded: { file: plan, compiled: compiled.plan, reservation: reserved.reservation }, issues: [] };
}

export function loadPlanFile(file: string): { loaded: LoadedPlan | null; issues: PlanIssue[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { loaded: null, issues: [{ path: "/", message: `cannot read plan file: ${(error as Error).message}` }] };
  }
  // The plain shape (parts, who does each, what each waits for) becomes the engine's plan first.
  if (isWorkPlan(raw)) {
    const dir = path.dirname(path.resolve(file));
    const converted = workPlanToPlan(raw, (briefFile) => fs.readFileSync(path.resolve(dir, briefFile), "utf8"));
    if (!converted.plan) return { loaded: null, issues: converted.issues };
    raw = converted.plan;
  }
  const validated = validatePlanFile(raw);
  if (!validated.plan) return { loaded: null, issues: validated.issues };
  return compilePlanFile(validated.plan);
}

// ── identity ────────────────────────────────────────────────────────────────

/** Same root Glance uses for the kernel: NIRVANA_PROJECT_ROOT, else the cwd. */
export function resolveProjectRoot(): string {
  return path.resolve(process.env.NIRVANA_PROJECT_ROOT || process.cwd());
}

/** --project, else the plan's projectId, else the plan file name (`.nirvana/plans/<trace_id>.json`),
 *  reduced to the characters `nrv dispatch --project` accepts (a name with spaces would be refused). */
export function resolveProjectId(file: string, plan: MultiTargetPlanFile | null, flagValue: string | undefined): string {
  return flagValue || plan?.projectId || path.basename(file, path.extname(file)).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "plan";
}

/** `run_mt_<projectId>` for the first attempt; `_r<attempt>` appended for every retry of the plan. */
export function multiTargetRunId(projectId: string, attempt = 1): string {
  const base = `run_mt_${projectId.replace(/[^A-Za-z0-9-]/g, "-")}`;
  return attempt > 1 ? `${base}_r${attempt}` : base;
}

/** The latest Run of the plan's chain: attempt 1, then every `_r<n>` that exists, in order. */
export function resolveMultiTargetRun(kernel: KernelHandle, projectId: string): { run: RunProjection | null; runId: string; attempt: number } {
  let attempt = 1;
  let run = getRun(kernel, projectId, multiTargetRunId(projectId, attempt));
  if (!run) return { run: null, runId: multiTargetRunId(projectId, attempt), attempt };
  for (;;) {
    const next = getRun(kernel, projectId, multiTargetRunId(projectId, attempt + 1));
    if (!next) break;
    run = next;
    attempt++;
  }
  return { run, runId: run.runId, attempt };
}

export interface EngineGate {
  enabled: boolean;
  /** The variable, or the key `multi_target.enabled` when a config file switched it off. */
  variable: string | null;
  value: string | null;
  /** Where the refusal came from: `env`, `project` or `global`. */
  source: string | null;
  /** The config file, when one switched it off. */
  path: string | null;
  message: string;
}

/**
 * `run` is on unless the `multi_target.enabled` setting switches it off: the
 * kill switch variable at 1|true|on, the legacy opt-in flag at 0|false|off
 * (at `1`, or any other value, it changes nothing, so an environment set up
 * for the opt-in era keeps working), or `false` in the project or global
 * config. The message names what switched the engine off.
 */
export function engineGate(env: Record<string, string | undefined>): EngineGate {
  const enabled = resolveSetting("multi_target.enabled", { env });
  if (enabled.value) return { enabled: true, variable: null, value: null, source: null, path: null, message: "" };
  if (enabled.source === "env") {
    return {
      enabled: false, variable: enabled.variable!, value: enabled.raw!, source: "env", path: null,
      message: `The multi-target engine is switched off by ${enabled.variable}=${enabled.raw}. Remove the variable to run; plan and status always work.`,
    };
  }
  return {
    enabled: false, variable: "multi_target.enabled", value: "false", source: enabled.source, path: enabled.path ?? null,
    message: `The multi-target engine is switched off by multi_target.enabled=false in ${enabled.path}. Run nrv config set multi_target.enabled true (or nrv config unset multi_target.enabled) to run; plan and status always work.`,
  };
}

function exitForRunState(state: CanonicalRunState): number {
  if (state === "completed" || state === "delivered_with_reservations") return EXIT.delivered;
  if (state === "withheld") return EXIT.withheld;
  return EXIT.failed;
}

// ── audit (legacy chain, trace_id = projectId) ──────────────────────────────

let auditContext: { projectRoot: string; projectId: string } | null = null;
// Named `emit` so check-audit-parity's literal scan lists these x_ events.
function emit(event: string, payload: Record<string, unknown>): void {
  if (!auditContext) return;
  try {
    auditLib.emit(event, payload, { trace_id: auditContext.projectId, project_id: auditContext.projectId, cwd: auditContext.projectRoot });
  } catch { /* the audit must never take the run down */ }
}

// ── workspace and output ────────────────────────────────────────────────────

function workspaceRoot(projectRoot: string, projectId: string): string {
  return planWorkspace(projectRoot, projectId);
}

function writeWorkspace(projectRoot: string, projectId: string, loaded: LoadedPlan): string {
  const ws = workspaceRoot(projectRoot, projectId);
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "manifest.json"), JSON.stringify(loaded.compiled.manifest, null, 2) + "\n", "utf8");
  const brief = loaded.file.brief;
  fs.writeFileSync(path.join(ws, "brief-enriched.md"), brief.endsWith("\n") ? brief : `${brief}\n`, "utf8");
  openFacts(workFolder(projectId, projectRoot), loaded.file.facts);
  return ws;
}

function emitPlanCompiled(loaded: LoadedPlan, ws: string, file: string): void {
  emit("x_multi_target_plan_compiled", {
    plan_file: path.resolve(file), plan_digest: loaded.compiled.digest, reservation_digest: loaded.reservation?.digest ?? null,
    waves: loaded.compiled.manifest.parallel_waves.map((wave) => [...wave].sort()),
    node_count: loaded.compiled.manifest.phases.length, workspace: ws,
  });
}

function printPlan(projectId: string, loaded: LoadedPlan, ws: string): void {
  const { compiled, reservation } = loaded;
  console.log(`Multi-target plan: ${projectId}`);
  console.log(`  plan digest ............ ${compiled.digest}`);
  console.log(`  reservation digest .... ${reservation?.digest ?? "(no reservation: no Gauntlet decision under an aggregate cap)"}`);
  console.log("  waves:");
  compiled.manifest.parallel_waves.forEach((wave, index) => console.log(`    ${index}: ${[...wave].sort().join(", ")}`));
  console.log("  decisions:");
  for (const decision of [...compiled.decisions, ...(compiled.synthesis ? [compiled.synthesis] : [])]) {
    const mode = decision.mode === "gauntlet" ? `gauntlet ${decision.intensity ?? "light"}` : "standard";
    console.log(`    ${decision.nodeId.padEnd(24)} ${decision.targetKind.padEnd(10)} ${mode.padEnd(18)} ${decision.reason}`);
  }
  if (reservation) {
    console.log(`  allocations (cap USD ${reservation.aggregateCapUsd} · granted USD ${reservation.grantedUsd} · balance USD ${reservation.balanceUsd}):`);
    for (const allocation of reservation.allocations.filter((item) => item.reason !== "standard_no_reservation")) {
      console.log(`    ${allocation.nodeId.padEnd(24)} wave ${allocation.waveIndex}  requested ${allocation.requestedUsd}  granted ${allocation.grantedUsd}  ${allocation.reason}`);
    }
  }
  console.log(`  workspace: ${ws} (manifest.json, brief-enriched.md)`);
}

const COST_UNOBSERVED = "cost not observed";

function costUnobservedNodes(projection: MultiTargetCoordinatorSnapshot | null): string[] {
  return projection?.nodes.filter((node) => node.costObserved === false).map((node) => node.nodeId) ?? [];
}

function printStatus(run: RunProjection, projection: MultiTargetCoordinatorSnapshot | null): void {
  console.log(`Run ${run.runId} (project ${run.projectId}): ${run.state}${run.parentRunId ? ` · reopened from ${run.parentRunId}` : ""}`);
  if (!projection) {
    console.log("  the coordinator has not saved a snapshot yet: no wave has started.");
    return;
  }
  const reason = projection.terminalReason ? ` · ${projection.terminalReason}` : "";
  const attempt = projection.attempt && projection.attempt > 1 ? ` · attempt ${projection.attempt}` : "";
  console.log(`  plan ${projection.state} · current wave ${projection.currentWave} · reported cost USD ${projection.reportedCostUsd}${attempt}${reason}`);
  for (const node of projection.nodes) {
    const notes = [node.reason, node.blockedBy.length ? `blocked by ${node.blockedBy.join(", ")}` : "", node.costObserved === false ? COST_UNOBSERVED : ""]
      .filter(Boolean).join(" · ");
    console.log(`    wave ${node.waveIndex}  ${node.nodeId.padEnd(24)} ${(node.targetKind ?? "").padEnd(10)} ${node.mode.padEnd(9)} ${node.state.padEnd(10)} USD ${node.reportedCostUsd}/${node.grantedCostUsd}${notes ? `  ${notes}` : ""}`);
  }
}

function report(args: {
  json: boolean; projectId: string; runId: string; run: RunProjection; projection: MultiTargetCoordinatorSnapshot | null;
  ws: string; file: string; code: number;
}): number {
  if (args.json) {
    console.log(JSON.stringify({ projectId: args.projectId, runId: args.runId, run: args.run, projection: args.projection, exitCode: args.code }, null, 2));
    return args.code;
  }
  console.log("");
  if (args.code === EXIT.delivered) console.log("✓ Multi-target plan delivered.");
  else if (args.code === EXIT.withheld) console.log("⚠ Multi-target plan WITHHELD: a node was withheld or skipped; nothing was marked as delivered.");
  else console.log("✗ Multi-target plan failed.");
  console.log(`  Run:        ${args.runId} (${args.run.state})${args.run.parentRunId ? ` · reopened from ${args.run.parentRunId}` : ""}`);
  if (args.projection) {
    console.log(`  Cost:       USD ${args.projection.reportedCostUsd}${args.projection.terminalReason ? ` · ${args.projection.terminalReason}` : ""}`);
    const unobserved = costUnobservedNodes(args.projection);
    if (unobserved.length) console.log(`  Warning:    ${COST_UNOBSERVED} in ${unobserved.length} node(s): ${unobserved.join(", ")} (the real cost of these nodes is unknown, not zero)`);
  }
  console.log(`  Workspace:  ${args.ws}`);
  console.log(`  Status:     nrv multi-target status ${args.file}`);
  if (args.code !== EXIT.delivered) console.log(`  Reopen:     nrv multi-target run ${args.file} --retry-failed (${args.run.state === "cancelled" ? "to go on" : "after fixing the cause"}; delivered nodes do not run again)`);
  return args.code;
}

// ── commands ────────────────────────────────────────────────────────────────

/**
 * The most one run of the plan may cost (USD): `--max-cost`, else the plan's own maxCostUsd, else
 * `multi_target.max_cost_usd` when it is above 0; null with none. "invalid" for a --max-cost that is no amount.
 */
function planCostLimit(argv: string[], plan: MultiTargetPlanFile): number | null | "invalid" {
  const given = flag(argv, "max-cost");
  if (given !== undefined) {
    const value = Number(given);
    return Number.isFinite(value) && value > 0 ? value : "invalid";
  }
  if (plan.maxCostUsd !== undefined) return plan.maxCostUsd;
  const setting = Number(resolveSetting("multi_target.max_cost_usd").value);
  return Number.isFinite(setting) && setting > 0 ? setting : null;
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return undefined;
  const a = argv[i];
  return a.includes("=") ? a.split("=").slice(1).join("=") : argv[i + 1];
}

function usage(code: number): never {
  console.error([
    "usage:",
    "  nrv multi-target plan   <file> [--project <id>]",
    "  nrv multi-target run    <file> [--project <id>] [--runtime <rt>] [--owner <id>] [--max-cost <usd>] [--retry-failed] [--detach] [--json]",
    "  --max-cost is the most one run of the plan may cost (USD): no part starts once what the parts reported reaches it, the ones",
    "  under way finish, and each part is given what is left as its own limit. Default: the plan's maxCostUsd, else multi_target.max_cost_usd.",
    "  nrv multi-target status <file|runId> [--project <id>] [--json]",
    "",
    `  run works without any variable; ${KILL_SWITCH}=1, ${ENGINE_FLAG}=0 or nrv config set multi_target.enabled false switch it off. plan and status always work.`,
    "  --retry-failed reopens a failed or withheld Run as a new chained Run: delivered nodes stay, the rest go back to pending.",
    "  exit: 0 delivered · 1 failed · 2 withheld · 4 invalid plan or arguments, engine switched off, or retry refused",
  ].join("\n"));
  process.exit(code);
}

function reportIssues(issues: PlanIssue[]): number {
  console.error(`Invalid plan (${issues.length} problem${issues.length === 1 ? "" : "s"}):`);
  for (const issue of issues) console.error(`  ${issue.path}: ${issue.message}`);
  return EXIT.invalid;
}

function transition(kernel: KernelHandle, projectId: string, runId: string, to: CanonicalRunState, actor: { kind: string; id: string }, payload?: Record<string, unknown>): RunProjection {
  return transitionRun(kernel, {
    projectId, runId, to, actor, correlationId: runId, idempotencyKey: `multi-target:${runId}:transition:${to}`,
    ...(payload ? { payload } : {}),
  });
}

function commandPlan(file: string, argv: string[]): number {
  const { loaded, issues } = loadPlanFile(file);
  if (!loaded) return reportIssues(issues);
  const projectRoot = resolveProjectRoot();
  const projectId = resolveProjectId(file, loaded.file, flag(argv, "project"));
  auditContext = { projectRoot, projectId };
  const ws = writeWorkspace(projectRoot, projectId, loaded);
  emitPlanCompiled(loaded, ws, file);
  printPlan(projectId, loaded, ws);
  console.log(`Nothing was executed. To run: nrv multi-target run ${file}.`);
  return EXIT.delivered;
}

/** The one judgment of the plan, after its last node (scripts/work.ts). Returns its exit code. */
function judgePlan(projectId: string, projectRoot: string, ws: string, json: boolean): number {
  const args = ["judge", projectId, `--request-file=${path.join(ws, "brief-enriched.md")}`];
  // The judgment is a job of its own, as `nrv work judge` is: listed beside the parts, in the job store and in an app that shows jobs.
  let jobEnv: Record<string, string> = {};
  try {
    const db = openJobStore();
    try {
      const job = createJob(db, { command: ["work", ...args], cwd: projectRoot, project: projectId, detached: true });
      jobEnv = { [JOB_ID_ENV]: job.id };
    } finally { db.close(); }
  } catch { /* no job store: the judgment runs, unlisted */ }
  const r = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, path.join(import.meta.dir, "work.ts"), ...args],
    { windowsHide: true, cwd: projectRoot, env: { ...process.env, NIRVANA_PROJECT_ROOT: projectRoot, ...jobEnv }, stdio: ["ignore", json ? 2 : "inherit", "inherit"] });
  return r.status ?? EXIT.failed;
}

/** The plan as a job of its own: its id at once, the plan running on after this command ends. One plan runs once at a time. */
function detachRun(file: string, argv: string[], projectId: string, json: boolean): number {
  const db = openJobStore();
  try {
    const already = listJobs(db, { status: "running", limit: 1000 })
      .map((job) => refreshJob(db, job))
      .find((job) => job.status === "running" && job.project === projectId && job.command[0] === "multi-target");
    if (already) {
      console.error(`✗ Plan ${projectId} is already running as job ${already.id}. Wait for it: nrv job wait ${already.id}`);
      return EXIT.invalid;
    }
    const args = ["run", path.resolve(file), ...argv.filter((item) => item !== "--detach" && item !== "--json")];
    const started = startDetachedJob(db, { script: import.meta.path, args, command: ["multi-target", ...args], cwd: process.cwd(), project: projectId });
    if (!started.ok) {
      console.error(`✗ ${started.error}`);
      return EXIT.failed;
    }
    emit("x_multi_target_detached", { job_id: started.job.id, plan_file: path.resolve(file) });
    if (json) console.log(JSON.stringify({ job_id: started.job.id, project_id: projectId, log_file: started.job.log_file }));
    else {
      console.log(`▶ Plan ${projectId} running in the background as job ${started.job.id}.`);
      console.log(`  Wait: nrv job wait ${started.job.id}   Parts: nrv multi-target status ${path.resolve(file)}   Stop: nrv job cancel ${started.job.id}`);
    }
    return EXIT.delivered;
  } finally {
    db.close();
  }
}

async function commandRun(file: string, argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const retryFailed = argv.includes("--retry-failed");
  const gate = engineGate(process.env);
  if (!gate.enabled) {
    // A refusal opens no kernel and writes no workspace; the audit line is its only trace.
    auditContext = { projectRoot: resolveProjectRoot(), projectId: resolveProjectId(file, null, flag(argv, "project")) };
    emit("x_multi_target_disabled", { plan_file: path.resolve(file), variable: gate.variable, value: gate.value, source: gate.source, path: gate.path, exit: EXIT.invalid });
    console.error(gate.message);
    return EXIT.invalid;
  }
  const { loaded, issues } = loadPlanFile(file);
  if (!loaded) return reportIssues(issues);
  const projectRoot = resolveProjectRoot();
  const projectId = resolveProjectId(file, loaded.file, flag(argv, "project"));
  auditContext = { projectRoot, projectId };
  const costLimit = planCostLimit(argv, loaded.file);
  if (costLimit === "invalid") {
    console.error("--max-cost takes an amount in USD above 0.");
    return EXIT.invalid;
  }
  if (argv.includes("--detach")) return detachRun(file, argv, projectId, json);
  // Started as a job, the plan records how it ended; its folder holds the account of the whole (writePlanAccount).
  let account: string | null = null;
  const jobId = adoptJob(["multi-target", "run", path.resolve(file), ...argv], () => account);
  const ws = writeWorkspace(projectRoot, projectId, loaded);
  account = ws;
  // Known from here: whoever reads the job finds the plan's folder while it runs, and once it was stopped.
  if (jobId) {
    try {
      const jobs = openJobStore();
      noteJob(jobs, jobId, { outputs_dir: ws, cost_limit_usd: costLimit });
      jobs.close();
    } catch { /* the folder is recorded when the plan ends */ }
  }
  emitPlanCompiled(loaded, ws, file);
  if (!json) printPlan(projectId, loaded, ws);

  const owner = flag(argv, "owner") || `${os.hostname()}:${process.pid}`;
  const runtimeFlag = flag(argv, "runtime");
  const runtime = runtimeFlag || loaded.file.runtime;
  const policySnapshotRef = `snapshot_${loaded.compiled.digest.slice(0, 24)}`;
  const actor = { kind: "cli", id: owner };
  const logsDir = process.env.HARNESS_LOGS_DIR ? path.resolve(process.env.HARNESS_LOGS_DIR) : harnessLogsDir({ projectRoot });
  const kernel = openKernel(path.join(projectRoot, ".nirvana", "run-kernel.sqlite"));
  let onStop: ((signal: NodeJS.Signals) => void) | null = null;
  try {
    const chain = resolveMultiTargetRun(kernel, projectId);
    let run = chain.run;
    let runId = chain.runId;
    if (run && run.policySnapshotRef !== policySnapshotRef) {
      console.error(`✗ Run ${runId} already exists with a different plan (${run.policySnapshotRef}; the current plan is ${policySnapshotRef}).`);
      console.error("  Use another --project for this plan, or restore the file that originated the Run.");
      return EXIT.invalid;
    }
    // A retry is a new Run chained to the terminal one: the kernel state machine admits no
    // transition out of `failed` or `withheld`, so the same Run can never run again.
    let retry: { previousRunId: string; snapshot: MultiTargetCoordinatorSnapshot; resetNodes: string[] } | null = null;
    if (retryFailed) {
      const refuse = (message: string): number => { console.error(`✗ ${message}`); return EXIT.invalid; };
      if (!run) return refuse(`Nothing to reopen: plan ${projectId} never ran. Use nrv multi-target run without --retry-failed.`);
      if (!TERMINAL_RUN_STATES.has(run.state)) return refuse(`Run ${runId} is not terminal (${run.state}); repeat the command without --retry-failed to resume.`);
      if (!REOPENABLE_RUN_STATES.has(run.state)) return refuse(`Run ${runId} is ${run.state}: only a failed, withheld or cancelled Run can be reopened.`);
      const previous = projectMultiTargetRun(kernel, projectId, runId);
      if (!previous) return refuse(`Run ${runId} has no coordinator snapshot; nothing to reopen.`);
      let reopened: ReturnType<typeof retryMultiTargetSnapshot>;
      try {
        reopened = retryMultiTargetSnapshot({ previous, plan: loaded.compiled, reservation: loaded.reservation });
      } catch (error) {
        return refuse(`The plan or the reservation changed since Run ${runId} (${(error as Error).message}). Restore the file that originated the Run or use another --project.`);
      }
      retry = { previousRunId: runId, ...reopened };
      runId = multiTargetRunId(projectId, chain.attempt + 1);
      run = null;
    } else if (run && TERMINAL_RUN_STATES.has(run.state)) {
      if (!json) {
        console.log(`Run ${runId} is already terminal (${run.state}); nothing was executed.`);
        if (REOPENABLE_RUN_STATES.has(run.state)) console.log(`  ${run.state === "cancelled" ? "To go on" : "Once the cause is fixed"}, reopen only what is missing: nrv multi-target run ${file} --retry-failed`);
      }
      return report({ json, projectId, runId, run, projection: projectMultiTargetRun(kernel, projectId, runId), ws, file, code: exitForRunState(run.state) });
    }
    const resumed = !!run;
    if (!run) {
      run = createRun(kernel, {
        projectId, runId, traceId: projectId, ...(retry ? { parentRunId: retry.previousRunId } : {}),
        planId: `plan_${runId}`, target: { kind: "agent-x", slug: "agent-x" },
        policySnapshotRef, actor, correlationId: runId, idempotencyKey: `multi-target:${runId}:create`,
      });
      // The runtime every node inherits, frozen from the provider catalogs the way the
      // canaries freeze theirs: `--runtime`, else the plan's, else the session host. The
      // journal keeps this snapshot after any catalog update; a resumed Run never refreezes.
      const runtimeSource = runtimeFlag ? "flag" : loaded.file.runtime ? "plan" : "default";
      const runtimeId = runtime ? canonicalRuntimeName(runtime) : detectExecutionRuntime().runtime;
      const snapshot = freezeExecutionSnapshot({ runtimeId, runtimeSource, projectRoot });
      appendEvent(kernel, { projectId, runId, traceId: projectId, type: "runtime.selection_snapshot", actor, correlationId: runId,
        idempotencyKey: `multi-target:${runId}:execution-snapshot`,
        payload: { ref: `snapshot_${createHash("sha256").update(canonicalJson(snapshot)).digest("hex").slice(0, 24)}`, snapshot } });
      if (snapshot.errors?.length) {
        // RT-002: an incompatible runtime ends the Run before any node, reasons journaled.
        emit("x_runtime_incompatible", { run_id: runId, runtime: runtimeId, runtime_source: runtimeSource, errors: snapshot.errors, rejected: snapshot.rejected ?? [] });
        run = transition(kernel, projectId, runId, "rolled_back", actor, { reason: "runtime_incompatible", errors: snapshot.errors });
        console.error(`✗ Runtime ${runtimeId} is incompatible with the provider catalog; Run ${runId} was closed before any node ran.`);
        for (const error of snapshot.errors) console.error(`  ${error}`);
        return report({ json, projectId, runId, run, projection: null, ws, file, code: EXIT.failed });
      }
    }
    emit("x_multi_target_run_started", {
      run_id: runId, plan_digest: loaded.compiled.digest, reservation_digest: loaded.reservation?.digest ?? null,
      owner, runtime: runtime ?? null, resumed, retried_from: retry?.previousRunId ?? null,
    });
    if (!json) {
      if (resumed) console.log(`▶ Resuming Run ${runId} (state ${run.state}, owner ${owner})`);
      else if (retry) console.log(`▶ Run ${runId} created from ${retry.previousRunId} (owner ${owner}); back to pending: ${retry.resetNodes.join(", ")}`);
      else console.log(`▶ Run ${runId} created (owner ${owner})`);
    }
    if (run.state === "prepared") run = transition(kernel, projectId, runId, "running", actor);

    const adapters = createDispatchMultiTargetAdapters({
      projectRoot, projectId, plan: loaded.compiled, nodeBriefs: loaded.file.briefs, nodeOptions: nodeOptionsOf(loaded.file), runtime,
      dispatchScriptPath: process.env[DISPATCH_SCRIPT_ENV] || undefined, budgetUsd: loaded.file.budgetUsd,
    });
    const ports = createRunKernelMultiTargetPorts({ kernel, projectId, runId, ownerId: owner, actor, correlationId: runId, ...adapters });
    // Stopped from outside (nrv job cancel, Ctrl+C): before the process ends, the snapshot, the Run and the account
    // say the plan was cancelled, so nobody reads it as running and a retry goes on from what was delivered. The parts
    // at work got the same signal and stop with it.
    const why = (signal: NodeJS.Signals) => `cancelled (${signal})`;
    onStop = (signal: NodeJS.Signals): void => {
      try {
        closeStopped({ kernel, projectId, runId, actor, ws, loaded, projectRoot, save: (snapshot) => ports.state.save(snapshot), reason: why(signal) });
      } catch { /* the job's row already says it was cancelled */ }
      try { kernel.close(); } catch { /* it ends here anyway */ }
      process.exit(JOB_CANCELLED_EXIT);
    };
    // `on`, never `once`: whoever cancels signals the group and then each process, and a second signal with no
    // handler left ended the plan while it was closing.
    process.on("SIGTERM", onStop);
    process.on("SIGINT", onStop);
    // Every node's terminal projection also reaches the legacy audit chain, and so does
    // a node whose cost the adapter could not observe.
    const journal: RunKernelMultiTargetPorts["journal"] = {
      persistSnapshots: ports.journal.persistSnapshots,
      emit(event) {
        ports.journal.emit(event);
        if (event.type === "multi_target.cost_unobserved") {
          const payload = event.payload as { mode?: string; state?: string } | undefined;
          emit("x_multi_target_cost_unobserved", {
            run_id: runId, node_id: event.nodeId, wave: event.waveIndex, mode: payload?.mode ?? null, state: payload?.state ?? null, logs_dir: logsDir,
          });
          return;
        }
        const node = (event.payload as { node?: MultiTargetNodeProjection } | undefined)?.node;
        if (!node || !TERMINAL_NODE_STATES.has(node.state)) return;
        emit("x_multi_target_node_terminal", {
          run_id: runId, node_id: node.nodeId, wave: node.waveIndex, target_kind: node.targetKind ?? null, mode: node.mode, state: node.state,
          cost_usd: node.reportedCostUsd, cost_observed: node.costObserved ?? null, granted_usd: node.grantedCostUsd, reason: node.reason ?? null, blocked_by: node.blockedBy,
        });
        if (!json) {
          const cost = `USD ${node.reportedCostUsd}${node.costObserved === false ? ` (${COST_UNOBSERVED})` : ""}`;
          console.log(`  · wave ${node.waveIndex} ${node.nodeId}: ${node.state}${node.reason ? ` (${node.reason})` : ""} · ${cost}`);
        }
      },
    };
    if (retry) {
      // The new Run starts from the reopened snapshot: the coordinator loads it, skips every
      // delivered node and executes the ones sent back to pending.
      journal.emit({ type: "multi_target.plan_retried", payload: { previousRunId: retry.previousRunId, resetNodes: retry.resetNodes } });
      ports.state.save(retry.snapshot);
      emit("x_multi_target_plan_retried", {
        run_id: runId, previous_run_id: retry.previousRunId, reset_nodes: retry.resetNodes, attempt: retry.snapshot.attempt ?? null, snapshot_version: retry.snapshot.version,
      });
    }

    let snapshot: MultiTargetCoordinatorSnapshot;
    try {
      // Parts that wait for nothing go out together, a few at a time, and one more only while the computer has room.
      const maxParallel = Number(resolveSetting("multi_target.max_parallel").value) || 3;
      const machineCheck = resolveSetting("multi_target.machine_check").value !== false;
      let heldFor: string | null = null;
      const capacity = {
        canStart(running: number): boolean {
          const room = machineRoom();
          if (!room.room && room.reason !== heldFor) {
            heldFor = room.reason ?? null;
            emit("x_multi_target_held", { run_id: runId, running, reason: room.reason ?? null, free_percent: room.freePercent, load_per_core: room.loadPerCore });
            if (!json) console.log(`  · waiting to start another part: ${room.reason} (${running} running)`);
          }
          if (room.room) heldFor = null;
          return room.room;
        },
      };
      snapshot = await coordinateMultiTargetPlan({
        plan: loaded.compiled, reservation: loaded.reservation, maxParallel, ...(costLimit !== null ? { maxCostUsd: costLimit } : {}),
        ports: { ...ports, journal, ...(machineCheck ? { capacity } : {}) },
      });
    } catch (error) {
      const message = (error as Error).message;
      emit("x_multi_target_terminal", { run_id: runId, state: "error", error: message, exit: EXIT.failed });
      console.error(`✗ The coordinator stopped with an error: ${message}`);
      console.error(`  Run ${runId} is still in ${getRun(kernel, projectId, runId)?.state ?? "?"}; repeat the command to resume.`);
      return EXIT.failed;
    }
    let current = getRun(kernel, projectId, runId)!;
    if (current.state === "running") current = transition(kernel, projectId, runId, "verifying", actor);
    const judged = snapshot.state === "delivered" && findWork(projectId, projectRoot) ? judgePlan(projectId, projectRoot, ws, json) : EXIT.delivered;
    if (judged === QUOTA_WAIT_EXIT) return QUOTA_WAIT_EXIT;
    const terminal: CanonicalRunState = snapshot.state !== "delivered" ? (snapshot.state === "withheld" ? "withheld" : "failed")
      : judged === EXIT.delivered ? "completed" : judged === EXIT.withheld ? "withheld" : "failed";
    if (current.state === "verifying") {
      current = transition(kernel, projectId, runId, terminal, actor, { reason: snapshot.terminalReason ?? null, cost_usd: snapshot.reportedCostUsd });
    }
    const code = exitForRunState(current.state);
    const parts = planParts(loaded, projectId, snapshot, projectRoot);
    writePlanAccount(ws, { projectId, runId, kernelState: current.state, snapshot, judged: snapshot.state === "delivered" && !!findWork(projectId, projectRoot), parts });
    recordAttempts(ws, loaded, parts, snapshot);
    emit("x_multi_target_terminal", {
      run_id: runId, state: snapshot.state, kernel_state: current.state, cost_usd: snapshot.reportedCostUsd,
      cost_unobserved_nodes: costUnobservedNodes(snapshot), reason: snapshot.terminalReason ?? null, exit: code,
    });
    return report({ json, projectId, runId, run: current, projection: snapshot, ws, file, code });
  } finally {
    if (onStop) {
      process.off("SIGTERM", onStop);
      process.off("SIGINT", onStop);
    }
    kernel.close();
  }
}

/** Run states a `--retry-failed` reopens: what was delivered stays, the rest goes back to pending. */
const REOPENABLE_RUN_STATES: ReadonlySet<string> = new Set(["failed", "withheld", "cancelled"]);

/** What closing a stopped plan needs: its kernel and Run, who closes it, where its account goes and why it stopped. */
interface StopContext {
  kernel: KernelHandle;
  projectId: string;
  runId: string;
  actor: { kind: string; id: string };
  ws: string;
  loaded: LoadedPlan;
  projectRoot: string;
  save: (snapshot: MultiTargetCoordinatorSnapshot) => void;
  reason: string;
  /** Closed from outside, by whoever cancelled it, because the plan could not close itself. */
  closedBy?: "canceller";
}

/** A plan stopped from outside, closed: its snapshot, its Run and its account say it was cancelled. */
function closeStopped(c: StopContext): void {
  const now = projectMultiTargetRun(c.kernel, c.projectId, c.runId);
  const snapshot = now ? stoppedSnapshot(now, c.reason) : null;
  if (snapshot) c.save(snapshot);
  let current = getRun(c.kernel, c.projectId, c.runId);
  if (current && canTransition(current.state, "cancelling")) current = transition(c.kernel, c.projectId, c.runId, "cancelling", c.actor, { reason: c.reason });
  if (current && canTransition(current.state, "cancelled")) {
    current = transition(c.kernel, c.projectId, c.runId, "cancelled", c.actor, { reason: c.reason, cost_usd: snapshot?.reportedCostUsd ?? null });
  } else if (current && canTransition(current.state, "failed")) {
    // Stopped while the whole was being judged: the Run cannot pass through cancelling from there.
    current = transition(c.kernel, c.projectId, c.runId, "failed", c.actor, { reason: c.reason, cost_usd: snapshot?.reportedCostUsd ?? null });
  }
  if (snapshot) {
    const parts = planParts(c.loaded, c.projectId, snapshot, c.projectRoot);
    writePlanAccount(c.ws, { projectId: c.projectId, runId: c.runId, kernelState: "cancelled", snapshot, judged: false, parts, ...(c.closedBy ? { closedBy: c.closedBy } : {}) });
    recordAttempts(c.ws, c.loaded, parts, snapshot);
  }
  emit("x_multi_target_terminal", { run_id: c.runId, state: "cancelled", kernel_state: current?.state ?? null, cost_usd: snapshot?.reportedCostUsd ?? null, reason: c.reason, exit: JOB_CANCELLED_EXIT, ...(c.closedBy ? { closed_by: c.closedBy } : {}) });
}

/**
 * `stopped <file>`: a plan whose process ended before it could close itself is closed by whoever cancelled it, the
 * way it closes itself. Windows ends a job with taskkill, which no handler of the plan sees; elsewhere a plan still
 * there after its TERM is killed. A Run already closed is left as it is. Called by `nrv job cancel`, not by people.
 */
function commandStopped(file: string, argv: string[]): number {
  const { loaded, issues } = loadPlanFile(file);
  if (!loaded) return reportIssues(issues);
  const projectRoot = resolveProjectRoot();
  const projectId = resolveProjectId(file, loaded.file, flag(argv, "project"));
  auditContext = { projectRoot, projectId };
  const kernelPath = path.join(projectRoot, ".nirvana", "run-kernel.sqlite");
  if (!fs.existsSync(kernelPath)) return EXIT.delivered;
  const kernel = openKernel(kernelPath);
  try {
    const { run, runId } = resolveMultiTargetRun(kernel, projectId);
    if (!run || TERMINAL_RUN_STATES.has(run.state)) return EXIT.delivered;
    const owner = `${os.hostname()}:${process.pid}`;
    const actor = { kind: "cli", id: owner };
    const none = { run: async () => { throw new Error("a stopped plan starts no part"); } } as unknown as RunKernelMultiTargetPorts["standard"];
    const ports = createRunKernelMultiTargetPorts({ kernel, projectId, runId, ownerId: owner, actor, correlationId: runId, standard: none, gauntlet: none });
    closeStopped({ kernel, projectId, runId, actor, ws: workspaceRoot(projectRoot, projectId), loaded, projectRoot, save: (snapshot) => ports.state.save(snapshot), reason: flag(argv, "reason") || "cancelled", closedBy: "canceller" });
    return EXIT.delivered;
  } finally {
    kernel.close();
  }
}

/**
 * The snapshot a plan stopped from outside leaves: the parts at work stopped with it, the ones not started left out,
 * the plan ended with the reason, and the version one past the last, so it is the one every reader replays.
 */
export function stoppedSnapshot(current: MultiTargetCoordinatorSnapshot, reason: string): MultiTargetCoordinatorSnapshot {
  const snapshot = structuredClone(current);
  // Windows may end a part a moment before its plan, which then writes the part as one that failed on its own and
  // leaves out what waited for it. They stopped with the plan as the others did.
  const cancelled = `dispatch exit ${JOB_CANCELLED_EXIT}:`;
  const stopped = new Set<string>();
  for (const node of snapshot.nodes) {
    if (node.state !== "running" && !(node.state === "failed" && node.reason?.startsWith(cancelled))) continue;
    Object.assign(node, { state: "failed", reason: "stopped with the plan" });
    stopped.add(node.nodeId);
  }
  const left = (node: (typeof snapshot.nodes)[number]) =>
    !stopped.has(node.nodeId) && (node.state === "pending" || (node.state === "skipped" && node.blockedBy.length > 0 && node.blockedBy.every((id) => stopped.has(id))));
  for (let node = snapshot.nodes.find(left); node; node = snapshot.nodes.find(left)) {
    Object.assign(node, { state: "skipped", reason: "the plan was cancelled" });
    stopped.add(node.nodeId);
  }
  snapshot.state = "failed";
  snapshot.terminalReason = reason;
  snapshot.version = current.version + 1;
  return snapshot;
}

function commandStatus(target: string, argv: string[]): number {
  const json = argv.includes("--json");
  let projectId: string;
  // By plan file the status is the latest Run of the chain; a run id addresses that Run alone.
  let runId: string | null = null;
  let planned: LoadedPlan | null = null;
  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    const { loaded, issues } = loadPlanFile(target);
    if (!loaded) return reportIssues(issues);
    planned = loaded;
    projectId = resolveProjectId(target, loaded.file, flag(argv, "project"));
  } else {
    const project = flag(argv, "project");
    if (!project) {
      console.error("status <runId> requires --project <id>; or pass the plan file.");
      return EXIT.invalid;
    }
    projectId = project;
    runId = target;
  }
  const kernelPath = path.join(resolveProjectRoot(), ".nirvana", "run-kernel.sqlite");
  if (!fs.existsSync(kernelPath)) {
    console.error(`No Run Kernel at ${kernelPath}: nothing was executed in this project.`);
    return EXIT.failed;
  }
  const kernel = openKernel(kernelPath);
  let run: RunProjection | null;
  let projection: MultiTargetCoordinatorSnapshot | null = null;
  try {
    if (runId) run = getRun(kernel, projectId, runId);
    else ({ run, runId } = resolveMultiTargetRun(kernel, projectId));
    if (run) projection = projectMultiTargetRun(kernel, projectId, runId);
  } finally {
    kernel.close();
  }
  if (!run) {
    console.error(`Run ${runId} not found in project ${projectId}.`);
    return EXIT.failed;
  }
  const parts = planned ? planParts(planned, projectId, projection) : undefined;
  if (json) console.log(JSON.stringify({ projectId, runId, run, projection, ...(parts ? { parts } : {}) }, null, 2));
  else printStatus(run, projection);
  return EXIT.delivered;
}

/**
 * The account of the whole plan, in its folder's `_STATUS.json`: how it ended, each part, and `summary`
 * (each part with where its delivery is and the start of its own account), as a single dispatch leaves
 * it, for whoever reads the plan's job.
 */
export function writePlanAccount(ws: string, args: { projectId: string; runId: string; kernelState: string; snapshot: MultiTargetCoordinatorSnapshot; judged: boolean; parts: PlanPartStatus[]; closedBy?: "canceller" }): void {
  const state = args.kernelState === "completed" ? "delivered" : args.kernelState === "withheld" ? "withheld" : args.kernelState === "cancelled" ? "cancelled" : "failed";
  const delivered = args.parts.filter((part) => part.state === "delivered").length;
  // A part that stopped on a spent quota says when it resets in its own account: the plan can go on after the latest.
  const quotaOf = (part: PlanPartStatus): string | null => {
    if (part.state !== "failed") return null;
    try {
      const status = JSON.parse(fs.readFileSync(path.join(part.outputs, "_STATUS.json"), "utf8")) as { state?: unknown; quota_reset_at?: unknown };
      return status.state === "quota_wait" && typeof status.quota_reset_at === "string" && Number.isFinite(Date.parse(status.quota_reset_at)) ? status.quota_reset_at : null;
    } catch { return null; }
  };
  const resets = state === "failed" ? args.parts.map(quotaOf).filter((at): at is string => at !== null) : [];
  const quotaResetAt = resets.length ? resets.reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest)) : null;
  // A plan stopped at its cost limit is not taken up on its own, whatever quota a part met.
  const stop = args.snapshot.costLimitReachedUsd !== undefined
    ? { stop_reason: "cost_limit", cost_limit_usd: args.snapshot.costLimitReachedUsd }
    : quotaResetAt ? { stop_reason: "quota", quota_reset_at: quotaResetAt } : {};
  try {
    const who = (part: PlanPartStatus) => (part.slug ? `${part.kind} ${part.slug}` : part.kind === "agent-x" ? "agent-x" : part.kind);
    const lines = [
      `# ${args.projectId}`, "",
      `${state === "delivered" ? "Delivered" : state === "withheld" ? "Withheld" : state === "cancelled" ? "Cancelled" : "Not delivered"}: ${delivered} of ${args.parts.length} parts delivered${args.judged ? ", then judged as a whole" : ""}.${args.snapshot.terminalReason ? ` ${args.snapshot.terminalReason}` : ""}`,
      ...("stop_reason" in stop && stop.stop_reason === "quota" ? ["", `A part stopped on a spent quota. The plan can go on with --retry-failed after ${quotaResetAt}.`] : []),
      ...(args.closedBy === "canceller" ? ["", "The plan ended before it could close itself, and was closed by whoever cancelled it."] : []), "",
      "## Parts", "",
      ...args.parts.flatMap((part) => {
        const head = (accountIn(part.outputs) ?? "").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).slice(0, 3);
        return [
          `- **${part.id}** (${who(part)}${part.after.length ? `, after ${part.after.join(", ")}` : ""}): ${part.state}${quotaOf(part) ? ` (stopped on a spent quota, which resets at ${quotaOf(part)})` : part.reason ? ` (${part.reason})` : ""}. Delivery: \`${part.outputs}\``,
          ...head.map((line) => `  > ${line.length > 200 ? line.slice(0, 197) + "..." : line}`),
        ];
      }), "",
    ];
    fs.writeFileSync(path.join(ws, "_STATUS.json"), JSON.stringify({
      state, work: args.projectId, run_id: args.runId, cost_usd: args.snapshot.reportedCostUsd, judged: args.judged,
      reason: args.snapshot.terminalReason ?? null,
      ...stop,
      ...(args.closedBy ? { closed_by: args.closedBy } : {}),
      parts: args.parts.map((part) => ({ id: part.id, kind: part.kind, slug: part.slug, after: part.after, state: part.state, reason: quotaOf(part) ? `stopped on a spent quota, which resets at ${quotaOf(part)}` : part.reason, outputs: part.outputs })),
      summary: lines.join("\n").trimEnd(),
    }, null, 2) + "\n", "utf8");
  } catch { /* the plan's own end is told by its exit code */ }
}

/** A plan of attempts (attempts.ts) also says which attempt is best, in `_ATTEMPTS.json` and its account. */
function recordAttempts(ws: string, loaded: LoadedPlan, parts: PlanPartStatus[], snapshot: MultiTargetCoordinatorSnapshot | null): void {
  if (!isAttemptsPlan(loaded.file)) return;
  const options = nodeOptionsOf(loaded.file);
  writeAttemptsAccount(ws, attemptsAccount(parts.map((part) => {
    const node = snapshot?.nodes.find((item) => item.nodeId === part.id);
    return { id: part.id, runtime: options[part.id]?.runtime ?? null, model: options[part.id]?.model ?? null, state: part.state, outputs: part.outputs, costUsd: node && node.costObserved !== false ? node.reportedCostUsd : null };
  })));
}

export interface PlanPartStatus {
  id: string;
  /** Who does it: `business`, `squad`, `agent-x` or `synthesis`, and the slug when there is one. */
  kind: string;
  slug: string | null;
  /** The parts it waits for. */
  after: string[];
  state: string;
  reason: string | null;
  blockedBy: string[];
  /** The part's own name, its job's `--project`, and its job once it started. */
  project: string;
  jobId: string | null;
  outputs: string;
}

/** Each part of the plan for a reader that shows them: who does it, what it waits for, where it stands, its job. */
export function planParts(loaded: LoadedPlan, projectId: string, projection: MultiTargetCoordinatorSnapshot | null, projectRoot = resolveProjectRoot()): PlanPartStatus[] {
  const ws = planWorkspace(projectRoot, projectId);
  const options = nodeOptionsOf(loaded.file);
  const decisions = new Map([...loaded.compiled.decisions, ...(loaded.compiled.synthesis ? [loaded.compiled.synthesis] : [])].map((decision) => [decision.nodeId, decision]));
  const support = new Set(loaded.file.graph.nodes.filter((node) => node.type === "brief").map((node) => node.id));
  return loaded.compiled.manifest.phases.filter((phase) => !support.has(phase.id)).map((phase) => {
    const node = projection?.nodes.find((item) => item.nodeId === phase.id);
    const kind = decisions.get(phase.id)?.targetKind ?? "support";
    let jobId: string | null = null;
    try { jobId = JSON.parse(fs.readFileSync(path.join(ws, path.dirname(phase.outputs_path), MULTI_TARGET_JOB_FILE), "utf8")).jobId ?? null; } catch { /* not started */ }
    return {
      id: phase.id, kind,
      slug: kind === "business" || kind === "squad" ? options[phase.id]?.slug ?? phase.id : null,
      after: phase.depends_on.filter((id) => !support.has(id)),
      state: node?.state ?? "pending", reason: node?.reason ?? null, blockedBy: node?.blockedBy ?? [],
      project: partProjectId(projectId, phase.id), jobId,
      outputs: path.join(ws, phase.outputs_path).replace(/[\\/]+$/, ""),
    };
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") usage(sub ? 0 : EXIT.invalid);
  const target = argv[1];
  if (!target || target.startsWith("--")) usage(EXIT.invalid);
  const rest = argv.slice(2);
  let code: number;
  if (sub === "plan") code = commandPlan(target, rest);
  else if (sub === "run") code = await commandRun(target, rest);
  else if (sub === "status") code = commandStatus(target, rest);
  else if (sub === "stopped") code = commandStopped(target, rest);
  else usage(EXIT.invalid);
  process.exit(code);
}
