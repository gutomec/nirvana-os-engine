// multi-target-dispatch-adapters.ts — production adapters for the multi-target
// coordinator. Each node runs the existing single-target dispatch script as a
// subprocess, so the legacy contract (exit codes, artifacts, audit, session
// files, canaries) is preserved verbatim: nothing here re-implements dispatch.
//
// Target selection is always explicit, never keyword routing: dispatch.ts
// resolves `--business <slug>`, `--squad <slug>` and `--agent-x` without
// consulting the router (synthesis nodes run as agent-x).
//
// Cost source: `agent_executed.cost_usd` events in the harness audit log,
// filtered by trace and by the target discriminator each legacy path writes
// (`business_slug`, `squad_slug`, `employee: "agent-x"`). The run-ledger stores
// no cost, and the audit log is per project and append-only, which makes it
// the one source every dispatch path already feeds. Every agent-x child of a
// plan (an `agent` node, the synthesis) shares `employee: "agent-x"` under the
// same trace, so the adapter names the node in the child's environment
// (NIRVANA_MULTI_TARGET_NODE_ID); runAgentX stamps it as `node_id` on the
// event and the matcher reads it back.
//
// The child is told where that log is. Without HARNESS_LOGS_DIR in its env,
// dispatch.ts anchors its audit on the scaffold it creates
// (`<projectRoot>/outputs/<projectId>/.nirvana/logs/harness`), while this
// adapter reads `harnessLogsDir({ projectRoot })`: the first real smoke run
// delivered a USD 2.15 node that the coordinator recorded as USD 0. The adapter
// now pins HARNESS_LOGS_DIR to the directory it reads (a value the caller set
// wins), and when no cost event exists for a node that ran, the result says so
// (`costObserved: false`) instead of reporting a silent zero.
//
// Run identity: every node of a plan shares `--project`, and the dispatch derives the
// canonical Run id `run_<project>` from it, so the nodes of one plan published and ended one
// Run (the first real resumption: wave 1 completed it, wave 2 replayed its events, wave 3
// died on `illegal transition completed -> completed`). The adapter names the Run of every
// spawn, `run_<project>_<node>_a<attempt>` (nodeRunId); with `--run-id` the dispatch keeps it
// in the project kernel beside the plan's own `run_mt_<project>`, and NIRVANA_PROJECT_ROOT is
// pinned to the root the adapter runs in so that kernel is the one the child opens.

import { outputsBaseDir } from "../../../_shared/lib/project-root.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getJob, jobOutcome, jobStoreFile, openJobStore, waitJob } from "../../../_shared/lib/job-store.ts";
import { jobLogTail, startDetachedJob } from "../job-launch.ts";
import { harnessLogsDir } from "../../../_shared/lib/log-paths.ts";
import { scopeGuard } from "../../../_shared/lib/scope-guard.ts";
import { settingsEnvForChild } from "../../../_shared/lib/settings.ts";
import type { CompiledMultiTargetPlan, ManifestPhase } from "../plan-compiler.ts";
import type { MultiTargetAdapterInput, MultiTargetAdapterResult, MultiTargetCoordinatorPorts } from "./multi-target-coordinator.ts";
import { parseAuditLine } from "../../../_shared/lib/cloudevents.js";
import { accountIn } from "../worker-account.ts";
import { factsFile } from "../work-facts.ts";
import { workFolder } from "../work-record.ts";
import { ENGINE_BUN_ARGS } from "../../../_shared/lib/engine-bun.js";

export const MULTI_TARGET_RESULT_MARKER = ".multi-target-result.json";
export const MULTI_TARGET_INSTRUCTION_FILE = "DISPATCH-INSTRUCTION.md";
export const MULTI_TARGET_BRIEF_FILE = "dispatch-brief.md";
/**
 * A plan's folder: under the project's outputs, where its parts' runs and the judgment of the whole are too, so
 * everything one plan made is in one place (`<project>/outputs/<plan>`). A plan an engine before 0.19.50 began
 * keeps the folder that engine gave it, `<project>/.nirvana/outputs/<plan>`, so resuming or retrying it finds what
 * its parts delivered there.
 */
export const planWorkspace = (projectRoot: string, projectId: string): string => {
  const current = path.join(outputsBaseDir(projectRoot), projectId);
  const earlier = path.join(projectRoot, ".nirvana", "outputs", projectId);
  return !fs.existsSync(path.join(current, "manifest.json")) && fs.existsSync(path.join(earlier, "manifest.json")) ? earlier : current;
};
/** Set on every child; an agent-x child copies it as `node_id` onto its `agent_executed` event. */
export const MULTI_TARGET_NODE_ID_ENV = "NIRVANA_MULTI_TARGET_NODE_ID";

export interface DispatchSpawnRequest {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  /** The part's own name in the job store, the `--project` of its dispatch. */
  project?: string;
  /** Where the part's job is noted, with `key`: a resumed plan waits on that job instead of starting another. */
  jobFile?: string;
  key?: string;
}

export interface DispatchSpawnResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** The job the part ran as, when it ran as one. */
  jobId?: string;
}

export type DispatchSpawn = (request: DispatchSpawnRequest) => Promise<DispatchSpawnResult>;

/** What one part of a plan asks of its dispatch beyond its brief: from the node's `payload` in the plan file. */
export interface MultiTargetNodeOptions {
  /** The business or squad that does the part, when the part's id is not its slug: one business may do several parts. */
  slug?: string;
  runtime?: string;
  model?: string;
  effort?: string;
  skills?: string[];
  skillsMode?: "auto" | "fill" | "declared" | "off";
  intake?: Record<string, string>;
  /** The worker may ask the person (`--ask-person`): the caller follows the part and passes the answers. */
  askPerson?: boolean;
  safe?: boolean;
  /** One of several attempts at the same brief (attempts.ts): a work of its own, judged at its own end, so no `--part-of`. */
  attempt?: boolean;
}

export interface DispatchMultiTargetAdaptersInput {
  projectRoot: string;
  projectId: string;
  workspaceRoot?: string;
  plan: CompiledMultiTargetPlan;
  nodeBriefs: Record<string, string>;
  nodeOptions?: Record<string, MultiTargetNodeOptions>;
  runtime?: string;
  dispatchScriptPath?: string;
  env?: Record<string, string>;
  spawn?: DispatchSpawn;
  budgetUsd?: Record<string, number>;
}

export interface MultiTargetResultMarker {
  idempotencyKey: string;
  state: MultiTargetAdapterResult["state"];
  exitCode: number | null;
  reportedCostUsd: number;
  /** False when the subprocess ran and the audit log had no cost event for it; absent on markers written before the field existed. */
  costObserved?: boolean;
  finishedAt: string;
  reason?: string;
}

const DEFAULT_DISPATCH_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "dispatch.ts");
const BUSINESS_ALLOWLIST_ENV = "NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST";

const JOB_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "job.ts");

/** Where a part notes the job it runs as. */
export const MULTI_TARGET_JOB_FILE = ".multi-target-job.json";

/**
 * Each part as a job of its own, as `nrv dispatch --detach` starts one: it shows in `nrv job list` and in the
 * app with its log, its questions and the messages sent to it, outlives the plan's own process, and a resumed
 * plan finds it running and waits on it instead of starting the part again.
 */
export const jobSpawn: DispatchSpawn = async (request) => {
  const db = openJobStore(jobStoreFile(request.env));
  try {
    let noted: { key?: string; jobId?: string } = {};
    if (request.jobFile) { try { noted = JSON.parse(fs.readFileSync(request.jobFile, "utf8")); } catch { /* none yet */ } }
    let job = noted.jobId && noted.key === request.key ? getJob(db, noted.jobId) : null;
    if (!job) {
      const [, script, ...args] = request.command;
      const started = startDetachedJob(db, { script, args, command: ["dispatch", ...args], cwd: request.cwd, env: request.env, project: request.project ?? null });
      if (!started.ok) return { exitCode: 1, stdout: "", stderr: started.error, jobId: started.job.id };
      job = started.job;
      if (request.jobFile) fs.writeFileSync(request.jobFile, JSON.stringify({ key: request.key, jobId: job.id }, null, 2), "utf8");
    }
    const id = job.id;
    // `nrv job cancel` in a process of its own: this one keeps reaping the part's process while it ends,
    // which a wait in this process would hold up (an unreaped process still reads as alive).
    const stop = () => {
      Bun.spawn([process.execPath, ...ENGINE_BUN_ARGS, JOB_SCRIPT, "cancel", id], { cwd: request.cwd, env: request.env, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    };
    if (request.signal?.aborted) stop();
    else request.signal?.addEventListener("abort", stop, { once: true });
    try {
      for (;;) {
        const waited = await waitJob(db, id, 60_000, { pollMs: 250 });
        if (waited.job && !waited.timedOut) {
          return { exitCode: jobOutcome(waited.job).code, stdout: "", stderr: jobLogTail(waited.job, 20), jobId: id };
        }
        if (!waited.job) return { exitCode: 1, stdout: "", stderr: `job ${id} is gone from the job store`, jobId: id };
      }
    } finally {
      request.signal?.removeEventListener("abort", stop);
    }
  } finally {
    db.close();
  }
};

/** A part's own name: the plan's, then the part's id, in the characters `--project` takes. */
export function partProjectId(projectId: string, nodeId: string): string {
  return `${projectId}-${nodeId}`.replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** The part's process tied to the plan's own: kept for callers that need it to end with the plan. */
export const directSpawn: DispatchSpawn = async (request) => {
  const child = Bun.spawn(request.command, {
    windowsHide: true,
    cwd: request.cwd, env: request.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const kill = () => { try { child.kill(); } catch { /* already gone */ } };
  if (request.signal?.aborted) kill();
  else request.signal?.addEventListener("abort", kill, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    request.signal?.removeEventListener("abort", kill);
  }
};

function failed(reason: string): MultiTargetAdapterResult {
  return { state: "failed", reportedCostUsd: 0, reason };
}

function summarizeStderr(stderr: string): string {
  const flat = stderr.replace(/\s+/g, " ").trim();
  if (!flat) return "no stderr";
  return flat.length > 300 ? `…${flat.slice(-300)}` : flat;
}

function mapExitCode(exitCode: number | null, stderr: string): Pick<MultiTargetAdapterResult, "state" | "reason"> {
  if (exitCode === 0) return { state: "delivered" };
  if (exitCode === 2) return { state: "withheld", reason: "delivery withheld: the quality gate failed after the revision budget (exit 2)" };
  if (exitCode === 3) return { state: "withheld", reason: "indeterminate: nothing was judged (exit 3)" };
  return { state: "failed", reason: `dispatch exit ${exitCode ?? "signal"}: ${summarizeStderr(stderr)}` };
}

function mergeAllowlist(existing: string | undefined, slug: string): string {
  const slugs = (existing ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!slugs.includes(slug)) slugs.push(slug);
  return slugs.join(",");
}

/** Canonical Run id of one node attempt, `run_<project>_<node>_a<attempt>`, each part sanitized the way
 * dispatch's canonicalRunIdFor sanitizes a project id: distinct per node and per `--retry-failed` attempt. */
export function nodeRunId(projectId: string, nodeId: string, attempt: number): string {
  const part = (value: string) => value.replace(/[^A-Za-z0-9-]/g, "-");
  return `run_${part(projectId)}_${part(nodeId)}_a${attempt}`;
}

function readMarker(file: string): MultiTargetResultMarker | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as MultiTargetResultMarker; } catch { return null; }
}

/** A squad node's id may carry the capability the plan chose (`<slug>:<capabilityId>`,
 *  the grammar `--squad` takes). The slug is what the audit and the allowlist speak. */
export function squadSlugOf(id: string): string {
  return id.split(":", 1)[0];
}

/** Exported with `observedCostUsd`: the Gauntlet evaluator adapter reads the cost of its
 * subprocess from the same source, with the same discriminators. With `nodeId`, an agent-x
 * target only matches the events its own child stamped with that node id (an `agent` node and
 * the synthesis of one plan share the trace); without it, every agent-x event of the trace. */
export function costMatcher(target: Pick<MultiTargetAdapterInput["target"], "kind" | "id"> & { nodeId?: string }): (event: Record<string, unknown>) => boolean {
  if (target.kind === "business") return (event) => event.business_slug === target.id;
  if (target.kind === "squad") return (event) => event.squad_slug === squadSlugOf(target.id) && !event.business_slug;
  if (target.nodeId !== undefined) return (event) => event.employee === "agent-x" && event.node_id === target.nodeId;
  return (event) => event.employee === "agent-x";
}

/** Sum of `agent_executed.cost_usd` for this trace and target across every day folder of the audit log,
 * and whether any such event was found at all (`observed`): a node that ran without leaving one has an
 * unknown cost, not a zero one. */
export function observeCost(logsDir: string, projectId: string, matches: (event: Record<string, unknown>) => boolean): { costUsd: number; observed: boolean } {
  let days: string[];
  try { days = fs.readdirSync(logsDir).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)); } catch { return { costUsd: 0, observed: false }; }
  let total = 0;
  let observed = false;
  for (const day of days) {
    let text: string;
    try { text = fs.readFileSync(path.join(logsDir, day, "audit.jsonl"), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let event: Record<string, unknown>;
      try { event = parseAuditLine(line) as Record<string, unknown>; } catch { continue; }
      if (event.event !== "agent_executed" || event.trace_id !== projectId || !matches(event)) continue;
      const cost = Number(event.cost_usd);
      if (!Number.isFinite(cost)) continue;
      observed = true;
      if (cost > 0) total += cost;
    }
  }
  return { costUsd: total, observed };
}

/** `observeCost` without the flag, for callers that only carry a number (the Gauntlet evaluator scorecard). */
export function observedCostUsd(logsDir: string, projectId: string, matches: (event: Record<string, unknown>) => boolean): number {
  return observeCost(logsDir, projectId, matches).costUsd;
}

/** The per-node DISPATCH-INSTRUCTION.md. Exported so the scope-guard gate and
 * the tests render it without spawning a dispatch. */
export interface DeliveredFile { path: string; bytes: number }

const DELIVERED_FILES_SHOWN = 40;

const formatSize = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** The files a phase delivered: its outputs folder, deepest first by path, without the engine's own hidden files. */
export function deliveredFiles(outputsDir: string, limit = 500): DeliveredFile[] {
  const out: DeliveredFile[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= limit || depth > 6) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= limit) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile()) { try { out.push({ path: full, bytes: fs.statSync(full).size }); } catch { /* gone meanwhile */ } }
    }
  };
  walk(outputsDir, 0);
  // The deliverables first, then the engine's own _STATUS and the like.
  const rank = (file: DeliveredFile) => (path.basename(file.path).startsWith("_") ? 2 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
}

export function renderInstruction(args: {
  phase: ManifestPhase;
  input: MultiTargetAdapterInput;
  projectId: string;
  workspaceRoot: string;
  nodeDir: string;
  outputsDir: string;
  deliverable: string;
  /** The outputs folder of each phase this one starts after. */
  upstreams: string[];
  /** Each upstream phase's account of its work (its final answer), by its outputs folder. */
  upstreamAccounts?: Record<string, string | null>;
  /** What each upstream phase delivered, by its outputs folder: the files in it. */
  upstreamFiles?: Record<string, DeliveredFile[]>;
  downstreams: ManifestPhase[];
  /** The numbers and facts the parts share (work-facts.ts); null for an attempt, a work of its own. */
  factsFile: string | null;
}): string {
  const { phase, input } = args;
  const mode = input.mode === "gauntlet" ? `gauntlet (intensity ${input.intensity ?? "light"})` : "standard";
  const filesOf = (dir: string): string => {
    const files = args.upstreamFiles?.[dir];
    if (!files?.length) return "";
    const shown = files.slice(0, DELIVERED_FILES_SHOWN).map((file) => `  - \`${file.path}\` (${formatSize(file.bytes)})`);
    const more = files.length > DELIVERED_FILES_SHOWN ? [`  - and ${files.length - DELIVERED_FILES_SHOWN} more under \`${dir}/\``] : [];
    return ["", "  What it delivered, on disk:", ...shown, ...more].join("\n");
  };
  const accountOf = (dir: string): string => {
    const text = args.upstreamAccounts?.[dir]?.trim();
    return text ? ["", "  Its account of the work:", "", ...text.split("\n").map((line) => (line.trim() ? `  > ${line}` : "  >"))].join("\n") : "";
  };
  const upstream = args.upstreams.length
    ? args.upstreams.map((dir) => `- Its delivery: \`${dir}/\`. Start from its account below; open its files only when you need them.${accountOf(dir)}${filesOf(dir)}`).join("\n")
    : "This is the first wave. Nothing ran before you; produce from `brief-enriched.md` alone.";
  const downstream = args.downstreams.length
    ? args.downstreams.map((consumer) => `- **${consumer.id}** (\`${consumer.target}\`) reads your \`outputs/\` and starts from your account of the work. Produce shapes it can consume.`).join("\n")
    : "No phase consumes your outputs directly; the orchestrator gates them.";
  // An `agent` node is a role no squad covers: the generalist takes it under the role's name.
  const identity = input.target.kind === "agent-x"
    ? `You are **agent-x**, the runtime's generalist, acting in the role **${input.target.id}** within project \`${args.projectId}\`. No squad covers this role; you execute it end to end.`
    : `You are **${input.target.kind === "squad" ? squadSlugOf(input.target.id) : input.target.id}** within project \`${args.projectId}\`.`;
  return `---
target: ${phase.target}
phase_id: ${phase.id}
trace_id: ${args.projectId}
created_at: ${new Date().toISOString()}
---

# Your mission in this dispatch

${identity} This file is your specific scope. The full project context lives elsewhere; read it first.

## 1. Read the full context (mandatory, first action)

Read \`${path.join(args.workspaceRoot, "brief-enriched.md")}\` end to end. Do not start producing before reading it.

## 2. Your specific part

${args.deliverable}

Execution mode: \`${mode}\`. Output goes under \`${args.outputsDir}\`.

## 3. What ran before you (upstream phases)

${upstream}

## 4. What runs after you (downstream phases)

${downstream}

## 5. Where you write

| What | Where |
|---|---|
| Final deliverables | \`${args.outputsDir}/<file>\` |
| Phase tracking | \`${path.join(args.nodeDir, "HANDOFF.json")}\` at each phase advance |
| Your account of the work (mandatory) | Your final answer, 1 page max: what you delivered and where, by full path, the decisions you took and what is still open. The engine hands it to the downstream phases: it is their public API. Write no summary file. |

## 6. Scope isolation (hard rule)

You write only under \`${args.nodeDir}\`${args.factsFile ? `, and add lines to the work's shared sheet of numbers and facts, \`${args.factsFile}\`` : ""}. You never write into other targets' directories.

${scopeGuard()} Scope is section 2; what an upstream account, a tool or the brief's context suggests beyond it becomes a line in your account of the work, never work.
`;
}

/**
 * Builds `standard` and `gauntlet` adapters that execute each node through the
 * legacy dispatch script. Every run writes the target's DISPATCH-INSTRUCTION.md,
 * spawns dispatch with explicit target selection, maps the exit code onto the
 * coordinator state and records a result marker so a resumed or repeated run
 * with the same idempotency key never spawns twice.
 */
export function createDispatchMultiTargetAdapters(input: DispatchMultiTargetAdaptersInput): {
  standard: MultiTargetCoordinatorPorts["standard"];
  gauntlet: MultiTargetCoordinatorPorts["gauntlet"];
} {
  const projectRoot = path.resolve(input.projectRoot);
  const workspaceRoot = path.resolve(input.workspaceRoot ?? planWorkspace(projectRoot, input.projectId));
  const dispatchScript = path.resolve(input.dispatchScriptPath ?? DEFAULT_DISPATCH_SCRIPT);
  const spawn = input.spawn ?? jobSpawn;
  const phases = new Map(input.plan.manifest.phases.map((phase) => [phase.id, phase]));
  const supportPaths = new Set(input.plan.decisions
    .filter((decision) => decision.targetKind === "support")
    .map((decision) => phases.get(decision.nodeId)?.outputs_path)
    .filter((value): value is string => !!value));

  const resolveWorkspacePath = (relative: string): string => {
    const resolved = path.isAbsolute(relative) ? path.resolve(relative) : path.resolve(workspaceRoot, relative);
    if (resolved !== workspaceRoot && !resolved.startsWith(workspaceRoot + path.sep)) {
      throw new Error(`multi-target dispatch adapters: path '${relative}' escapes workspace '${workspaceRoot}'`);
    }
    return resolved;
  };

  const run = async (planned: MultiTargetAdapterInput): Promise<MultiTargetAdapterResult> => {
    const options = input.nodeOptions?.[planned.nodeId] ?? {};
    // The part's id names it in the plan; who does it is its slug, when the plan gave one.
    const adapterInput: MultiTargetAdapterInput = options.slug && (planned.target.kind === "business" || planned.target.kind === "squad")
      ? { ...planned, target: { ...planned.target, id: options.slug } }
      : planned;
    const phase = phases.get(adapterInput.nodeId);
    if (!phase) return failed(`no manifest phase for node ${adapterInput.nodeId}`);
    const outputsDir = resolveWorkspacePath(adapterInput.outputPath);
    const nodeDir = path.dirname(outputsDir);
    const markerFile = path.join(nodeDir, MULTI_TARGET_RESULT_MARKER);
    const marker = readMarker(markerFile);
    if (marker && marker.idempotencyKey === adapterInput.idempotencyKey) {
      return { state: marker.state, reportedCostUsd: marker.reportedCostUsd, outputPaths: [adapterInput.outputPath],
        costObserved: marker.costObserved ?? marker.reportedCostUsd > 0,
        ...(marker.reason ? { reason: marker.reason } : {}) };
    }
    if (adapterInput.signal?.aborted) return failed(`aborted: ${String(adapterInput.signal.reason)}`);

    const upstreams = adapterInput.upstreamPaths
      .filter((upstream) => !supportPaths.has(upstream))
      .map((upstream) => resolveWorkspacePath(upstream));
    let deliverable = input.nodeBriefs[adapterInput.nodeId]?.trim() ?? "";
    if (adapterInput.target.kind === "synthesis") {
      deliverable = [
        deliverable || "Synthesize the upstream phase outputs into the final deliverable.",
        "", "Upstream deliveries to synthesize (their accounts of the work are in your instruction file):",
        ...upstreams.map((dir) => `- ${dir}`),
      ].join("\n");
    } else if (!deliverable) {
      return failed(`no sub-brief for node ${adapterInput.nodeId}`);
    }

    fs.mkdirSync(outputsDir, { recursive: true });
    const instructionFile = path.join(nodeDir, MULTI_TARGET_INSTRUCTION_FILE);
    fs.writeFileSync(instructionFile, renderInstruction({
      phase, input: adapterInput, projectId: input.projectId, workspaceRoot, nodeDir, outputsDir, deliverable, upstreams,
      upstreamAccounts: Object.fromEntries(upstreams.map((dir) => [dir, accountIn(dir)])),
      upstreamFiles: Object.fromEntries(upstreams.map((dir) => [dir, deliveredFiles(dir)])),
      factsFile: options.attempt ? null : factsFile(workFolder(input.projectId, projectRoot)),
      downstreams: phase.consumed_by.map((id) => phases.get(id)).filter((consumer): consumer is ManifestPhase => !!consumer),
    }), "utf8");
    const briefFile = path.join(nodeDir, MULTI_TARGET_BRIEF_FILE);
    fs.writeFileSync(briefFile, `${deliverable}

Read ${instructionFile} before producing anything: it gives the account of each phase you start after and every file they delivered, and fixes your output path (${outputsDir}). End your turn with your account of the work as your final answer.
`, "utf8");

    const command = ["bun", ...ENGINE_BUN_ARGS, dispatchScript];
    if (adapterInput.target.kind === "business") command.push("--business", adapterInput.target.id);
    // The node id carries `<slug>:<capabilityId>` when the plan named a capability;
    // the dispatch parses that grammar, so the id travels verbatim.
    else if (adapterInput.target.kind === "squad") command.push("--squad", adapterInput.target.id);
    else command.push("--agent-x");
    // Each part has a name of its own: it is revised, told and stopped alone. `--part-of` keeps them one work.
    const partProject = partProjectId(input.projectId, adapterInput.nodeId);
    command.push("--brief-file", briefFile, "--exec", "--project", partProject,
      "--run-id", nodeRunId(input.projectId, adapterInput.nodeId, adapterInput.attempt), "--outputs-root", outputsDir);
    // One plan is one work: its nodes are judged together, at the end (multi-target.ts). An attempt is a whole
    // work beside others at the same brief, never a part of theirs: its own dispatch judges it.
    if (!options.attempt) command.push("--part-of", input.projectId);
    const runtime = options.runtime ?? input.runtime;
    if (runtime) command.push("--runtime", runtime);
    if (options.model) command.push("--model", options.model);
    if (options.effort) command.push("--effort", options.effort);
    for (const skill of options.skills ?? []) command.push("--skill", skill);
    if (options.skillsMode) command.push(`--skills=${options.skillsMode}`);
    for (const [name, value] of Object.entries(options.intake ?? {})) if (value.trim()) command.push("--intake", `${name}=${value.trim()}`);
    if (options.askPerson) command.push("--ask-person");
    if (options.safe) command.push("--safe");
    // What is left of the plan run's cost limit is the most this node may spend too.
    const budgets = [adapterInput.mode === "gauntlet" ? adapterInput.grantedCostUsd : NaN, input.budgetUsd?.[adapterInput.nodeId] ?? NaN, adapterInput.remainingCostUsd ?? NaN]
      .filter((value) => Number.isFinite(value) && value > 0);
    if (budgets.length) command.push("--max-budget", String(Math.min(...budgets)));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...input.env })) if (value !== undefined) env[key] = value;
    env[MULTI_TARGET_NODE_ID_ENV] = adapterInput.nodeId;
    // The dispatch opens `<NIRVANA_PROJECT_ROOT || cwd>/.nirvana/run-kernel.sqlite`: the node's
    // Run lands beside the plan's `run_mt_<project>` whatever the caller's shell carries.
    env.NIRVANA_PROJECT_ROOT = projectRoot;
    // The effective settings, as the variables the child reads (settings.ts settingsEnvForChild):
    // the project's and the user's config hold in the child, and the allowlist below merges into
    // the effective one, not only into what the shell carried.
    Object.assign(env, settingsEnvForChild({ env, projectRoot }));
    if (adapterInput.mode === "gauntlet") {
      command.push("--execution-mode=gauntlet", `--gauntlet-intensity=${adapterInput.intensity ?? "light"}`);
      if (adapterInput.target.kind === "business") env[BUSINESS_ALLOWLIST_ENV] = mergeAllowlist(env[BUSINESS_ALLOWLIST_ENV], adapterInput.target.id);
    }

    // The child writes its audit where this adapter reads the cost from; a caller's HARNESS_LOGS_DIR wins.
    const logsDir = env.HARNESS_LOGS_DIR ? path.resolve(env.HARNESS_LOGS_DIR) : harnessLogsDir({ projectRoot });
    env.HARNESS_LOGS_DIR = logsDir;

    const spawned = await spawn({
      windowsHide: true, command, cwd: projectRoot, env, signal: adapterInput.signal,
      project: partProject, jobFile: path.join(nodeDir, MULTI_TARGET_JOB_FILE), key: adapterInput.idempotencyKey,
    } as DispatchSpawnRequest);
    if (adapterInput.signal?.aborted) return failed(`aborted: ${String(adapterInput.signal.reason)}`);

    const { costUsd: reportedCostUsd, observed: costObserved } = observeCost(logsDir, partProject, costMatcher({ ...adapterInput.target, nodeId: adapterInput.nodeId }));
    const outcome = mapExitCode(spawned.exitCode, spawned.stderr);
    const record: MultiTargetResultMarker = {
      idempotencyKey: adapterInput.idempotencyKey, state: outcome.state, exitCode: spawned.exitCode, reportedCostUsd, costObserved,
      finishedAt: new Date().toISOString(), ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
    fs.writeFileSync(markerFile, JSON.stringify(record, null, 2), "utf8");
    return { state: outcome.state, reportedCostUsd, costObserved, outputPaths: [adapterInput.outputPath], ...(outcome.reason ? { reason: outcome.reason } : {}) };
  };

  return { standard: { run }, gauntlet: { run } };
}
