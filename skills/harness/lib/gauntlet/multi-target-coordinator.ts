import { createHash } from "node:crypto";
import { canonicalJson } from "../run-kernel/canonical-json.ts";
import type { CompiledGauntletDecision, CompiledMultiTargetPlan, ManifestPhase } from "../plan-compiler.ts";
import type { AggregateGauntletBudgetReservation } from "./aggregate-budget.ts";

export type MultiTargetNodeState = "pending" | "running" | "delivered" | "withheld" | "failed" | "skipped" | "stalled";

export interface MultiTargetNodeProjection {
  nodeId: string;
  waveIndex: number;
  /** Adapter target the node runs as (`support` for phases that call no adapter); absent on snapshots persisted before the field existed. */
  targetKind?: CompiledGauntletDecision["targetKind"];
  mode: "standard" | "gauntlet";
  state: MultiTargetNodeState;
  outputPaths: string[];
  reportedCostUsd: number;
  grantedCostUsd: number;
  /** False when the node ran and its adapter found no cost event: `reportedCostUsd` is unknown, not zero. */
  costObserved?: boolean;
  reason?: string;
  blockedBy: string[];
}

export interface MultiTargetCoordinatorSnapshot {
  schemaVersion: "nirvana.multi-target-coordinator/v1alpha1";
  planDigest: string;
  reservationDigest: string | null;
  state: "ready" | "running" | "delivered" | "withheld" | "failed";
  currentWave: number;
  nodes: MultiTargetNodeProjection[];
  reportedCostUsd: number;
  terminalReason?: string;
  version: number;
  /** Execution attempt of the plan: absent or 1 at first, incremented by `retryMultiTargetSnapshot`. */
  attempt?: number;
  /** Set when this run of the plan stopped starting parts because what they cost reached its limit (USD). */
  costLimitReachedUsd?: number;
}

export interface MultiTargetAdapterInput {
  nodeId: string;
  target: { kind: "business" | "squad" | "agent-x" | "synthesis"; id: string };
  mode: "standard" | "gauntlet";
  intensity?: "light" | "balanced" | "exhaustive";
  grantedCostUsd: number;
  upstreamPaths: string[];
  outputPath: string;
  /** Execution attempt of the plan (1, then one more per `--retry-failed`); the node's Run id carries it. */
  attempt: number;
  idempotencyKey: string;
  resume: boolean;
  /** What is left of this run's cost limit when the node starts (USD): the most the node may spend. Absent with no limit. */
  remainingCostUsd?: number;
  /** Aborted by the port when the node lease is lost mid-run; adapters must stop their side effect. */
  signal?: AbortSignal;
}

export interface MultiTargetAdapterResult {
  state: "delivered" | "withheld" | "failed";
  reportedCostUsd: number;
  /** False when the adapter ran the node and found no cost event for it; absent when nothing ran. */
  costObserved?: boolean;
  outputPaths?: string[];
  reason?: string;
}

export interface MultiTargetCoordinatorPorts {
  standard: { run(input: MultiTargetAdapterInput): Promise<MultiTargetAdapterResult> };
  gauntlet: { run(input: MultiTargetAdapterInput): Promise<MultiTargetAdapterResult> };
  state?: {
    load(): Promise<MultiTargetCoordinatorSnapshot | null> | MultiTargetCoordinatorSnapshot | null;
    save(snapshot: MultiTargetCoordinatorSnapshot): Promise<void> | void;
  };
  journal?: {
    persistSnapshots(input: { planDigest: string; reservationDigest: string | null }): Promise<void> | void;
    emit(event: { type: string; nodeId?: string; waveIndex?: number; payload?: Record<string, unknown> }): Promise<void> | void;
  };
  lease?: {
    claim?(nodeId: string): Promise<boolean> | boolean;
    canResume(nodeId: string): Promise<boolean> | boolean;
    release?(nodeId: string): Promise<boolean> | boolean;
  };
  /** Whether the computer has room for one more node while `running` are under way. Asked only
   *  when one already runs: with none running, a ready node always starts. */
  capacity?: {
    canStart(running: number): Promise<boolean> | boolean;
    /** How long to wait before asking again when it said no and nothing ended meanwhile. */
    recheckMs?: number;
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function validateDigests(plan: CompiledMultiTargetPlan, reservation: AggregateGauntletBudgetReservation | null): void {
  const { digest: planDigest, ...planSnapshot } = plan;
  if (digest(planSnapshot) !== planDigest) throw new Error("multi-target coordinator: plan digest mismatch");
  if (!reservation) return;
  const { digest: reservationDigest, ...reservationSnapshot } = reservation;
  if (digest(reservationSnapshot) !== reservationDigest) throw new Error("multi-target coordinator: reservation digest mismatch");
  if (reservation.policyDigest !== plan.digest) throw new Error("multi-target coordinator: reservation policy digest mismatch");
  if (reservation.status === "rejected") throw new Error(`multi-target coordinator: reservation rejected: ${reservation.reason}`);
}

function decisionMap(plan: CompiledMultiTargetPlan): Map<string, CompiledGauntletDecision> {
  return new Map([...plan.decisions, ...(plan.synthesis ? [plan.synthesis] : [])].map((decision) => [decision.nodeId, decision]));
}

function phaseMap(plan: CompiledMultiTargetPlan): Map<string, ManifestPhase> {
  return new Map(plan.manifest.phases.map((phase) => [phase.id, phase]));
}

function initialSnapshot(
  plan: CompiledMultiTargetPlan,
  reservation: AggregateGauntletBudgetReservation | null
): MultiTargetCoordinatorSnapshot {
  const decisions = decisionMap(plan);
  const allocations = new Map(reservation?.allocations.map((allocation) => [allocation.nodeId, allocation]) ?? []);
  const nodes = plan.manifest.parallel_waves.flatMap((wave, waveIndex) => wave.map((nodeId) => {
    const decision = decisions.get(nodeId);
    return {
      nodeId,
      waveIndex,
      targetKind: decision?.targetKind ?? "support",
      mode: decision?.mode ?? "standard",
      state: "pending",
      outputPaths: [],
      reportedCostUsd: 0,
      grantedCostUsd: allocations.get(nodeId)?.grantedUsd ?? 0,
      blockedBy: [],
    } satisfies MultiTargetNodeProjection;
  })).sort((left, right) => left.waveIndex - right.waveIndex || left.nodeId.localeCompare(right.nodeId));
  return {
    schemaVersion: "nirvana.multi-target-coordinator/v1alpha1",
    planDigest: plan.digest,
    reservationDigest: reservation?.digest ?? null,
    state: "ready",
    currentWave: -1,
    nodes,
    reportedCostUsd: 0,
    version: 1,
  };
}

function assertResumeSnapshot(
  snapshot: MultiTargetCoordinatorSnapshot,
  plan: CompiledMultiTargetPlan,
  reservation: AggregateGauntletBudgetReservation | null
): void {
  if (snapshot.planDigest !== plan.digest || snapshot.reservationDigest !== (reservation?.digest ?? null)) {
    throw new Error("multi-target coordinator: persisted snapshot does not match plan and reservation");
  }
}

function adapterTarget(decision: CompiledGauntletDecision): MultiTargetAdapterInput["target"] {
  if (decision.targetKind === "support") throw new Error(`multi-target coordinator: support node ${decision.nodeId} has no adapter`);
  return { kind: decision.targetKind, id: decision.nodeId };
}

function terminalState(snapshot: MultiTargetCoordinatorSnapshot): Pick<MultiTargetCoordinatorSnapshot, "state" | "terminalReason"> {
  const failed = snapshot.nodes.find((node) => node.state === "failed" || node.state === "stalled");
  if (failed) return { state: "failed", terminalReason: failed.reason ?? `node ${failed.nodeId} failed` };
  const withheld = snapshot.nodes.find((node) => node.state === "withheld" || node.state === "skipped");
  if (withheld) return { state: "withheld", terminalReason: withheld.reason ?? `node ${withheld.nodeId} was withheld` };
  return { state: "delivered" };
}

function cloneSnapshot<T>(snapshot: T): T {
  return structuredClone(snapshot);
}

/** The adapter's idempotency key. A retried plan changes it for the nodes it runs again, so the
 * result marker of the failed attempt never answers for the new one. */
function nodeIdempotencyKey(planDigest: string, nodeId: string, attempt: number | undefined): string {
  const base = `multi-target:${planDigest}:${nodeId}`;
  return attempt && attempt > 1 ? `${base}:attempt-${attempt}` : base;
}

/** Node states a retry sends back to `pending`; `delivered` is preserved with its outputs. */
export const RETRYABLE_NODE_STATES: ReadonlySet<MultiTargetNodeState> = new Set(["failed", "withheld", "skipped", "stalled"]);

/**
 * The snapshot a new Run starts from when a `failed` or `withheld` plan is retried
 * after its cause was fixed: same plan and reservation (digests are re-checked),
 * `delivered` nodes kept as they are, every other terminal node back to `pending`,
 * the attempt incremented (so the adapters get fresh idempotency keys) and the
 * version incremented over the previous snapshot. Delivered nodes persisted before
 * `costObserved` existed, with a zero cost, are marked as cost-unobserved: they ran
 * and nothing was found, which is what the field states.
 */
export function retryMultiTargetSnapshot(input: {
  previous: MultiTargetCoordinatorSnapshot;
  plan: CompiledMultiTargetPlan;
  reservation: AggregateGauntletBudgetReservation | null;
}): { snapshot: MultiTargetCoordinatorSnapshot; resetNodes: string[] } {
  const { previous, plan, reservation } = input;
  assertResumeSnapshot(previous, plan, reservation);
  if (previous.state !== "failed" && previous.state !== "withheld") {
    throw new Error(`multi-target coordinator: only a failed or withheld plan can be retried (state ${previous.state})`);
  }
  const decisions = decisionMap(plan);
  const snapshot = cloneSnapshot(previous);
  const resetNodes: string[] = [];
  for (const node of snapshot.nodes) {
    if (RETRYABLE_NODE_STATES.has(node.state)) {
      resetNodes.push(node.nodeId);
      node.state = "pending";
      node.outputPaths = [];
      node.reportedCostUsd = 0;
      node.blockedBy = [];
      delete node.reason;
      delete node.costObserved;
      continue;
    }
    const decision = decisions.get(node.nodeId);
    if (node.state === "delivered" && node.costObserved === undefined && node.reportedCostUsd === 0 && decision && decision.targetKind !== "support") {
      node.costObserved = false;
    }
  }
  snapshot.state = "ready";
  snapshot.currentWave = -1;
  delete snapshot.terminalReason;
  snapshot.reportedCostUsd = snapshot.nodes.reduce((sum, node) => sum + node.reportedCostUsd, 0);
  snapshot.attempt = (previous.attempt ?? 1) + 1;
  snapshot.version = previous.version + 1;
  return { snapshot, resetNodes: resetNodes.sort() };
}

export async function coordinateMultiTargetPlan(input: {
  plan: CompiledMultiTargetPlan;
  reservation: AggregateGauntletBudgetReservation | null;
  ports: MultiTargetCoordinatorPorts;
  /** The most nodes under way at once; unbounded when omitted. */
  maxParallel?: number;
  /**
   * The most this run of the plan may cost (USD): once what its nodes reported reaches it, no other node starts, the
   * ones under way finish, and each node is given what is left as its own limit. A resumed plan counts from zero again.
   */
  maxCostUsd?: number;
}): Promise<MultiTargetCoordinatorSnapshot> {
  validateDigests(input.plan, input.reservation);
  const hasGauntlet = [...input.plan.decisions, ...(input.plan.synthesis ? [input.plan.synthesis] : [])]
    .some((decision) => decision.mode === "gauntlet");
  if (hasGauntlet && !input.reservation) throw new Error("multi-target coordinator: gauntlet decisions require an aggregate reservation");

  const persisted = await input.ports.state?.load() ?? null;
  let snapshot = persisted ? cloneSnapshot(persisted) : initialSnapshot(input.plan, input.reservation);
  assertResumeSnapshot(snapshot, input.plan, input.reservation);
  if (snapshot.state === "delivered" || snapshot.state === "withheld" || snapshot.state === "failed") return snapshot;

  await input.ports.journal?.persistSnapshots({ planDigest: input.plan.digest, reservationDigest: input.reservation?.digest ?? null });
  if (!persisted) await input.ports.state?.save(cloneSnapshot(snapshot));
  const decisions = decisionMap(input.plan);
  const phases = phaseMap(input.plan);

  // A node starts as soon as every node it depends on is delivered, not when its whole wave
  // is: a part that waits for one fast part never waits for a slow one it does not need.
  // At most `maxParallel` run at once, fewer while the computer has no room (ports.capacity).
  const maxParallel = Math.max(1, Math.floor(input.maxParallel ?? Number.POSITIVE_INFINITY));
  const terminal = (state: MultiTargetNodeState) => ["delivered", "withheld", "failed", "skipped", "stalled"].includes(state);
  type Finished = { nodeId: string; result: MultiTargetAdapterResult };
  const running = new Map<string, Promise<Finished>>();
  const limit = input.maxCostUsd !== undefined && Number.isFinite(input.maxCostUsd) && input.maxCostUsd > 0 ? input.maxCostUsd : null;
  // What the nodes that ended in this run reported: the limit is this run's, never the earlier attempts'.
  let spent = 0;
  let limited = false;
  delete snapshot.costLimitReachedUsd;
  const startNode = (node: MultiTargetNodeProjection, decision: CompiledGauntletDecision, phase: ManifestPhase, resume: boolean): Promise<Finished> => {
    const upstreamPaths = phase.depends_on.flatMap((dependencyId) =>
      snapshot.nodes.find((item) => item.nodeId === dependencyId)?.outputPaths ?? []
    );
    const adapter = decision.mode === "gauntlet" ? input.ports.gauntlet : input.ports.standard;
    return adapter.run({
      nodeId: node.nodeId,
      target: adapterTarget(decision),
      mode: decision.mode,
      intensity: decision.intensity,
      grantedCostUsd: node.grantedCostUsd,
      upstreamPaths: [...upstreamPaths].sort(),
      outputPath: phase.outputs_path,
      attempt: snapshot.attempt ?? 1,
      idempotencyKey: nodeIdempotencyKey(input.plan.digest, node.nodeId, snapshot.attempt),
      resume,
      ...(limit !== null ? { remainingCostUsd: Math.max(0, Number((limit - spent).toFixed(6))) } : {}),
    }).then(
      (result) => ({ nodeId: node.nodeId, result }),
      (error: unknown) => ({ nodeId: node.nodeId, result: { state: "failed" as const, reportedCostUsd: 0, reason: String((error as Error).message) } }),
    );
  };

  // A failure of the coordinator itself (its journal, its snapshot) surfaces only once the parts already
  // running have ended: each records its own result, which a resumed plan reads instead of starting the part
  // again, and none is left renewing a lease the resumed plan holds.
  try {
  for (;;) {
    let progressed = false;
    let held = false;
    // Every node of this pass is recorded as running in one saved snapshot before any of them starts:
    // after a crash each of them resumes, and none started without being recorded.
    const starting: Array<{ node: MultiTargetNodeProjection; decision: CompiledGauntletDecision; phase: ManifestPhase; resume: boolean }> = [];
    for (const node of snapshot.nodes) {
      const nodeId = node.nodeId;
      if (terminal(node.state) || running.has(nodeId) || starting.some((item) => item.node === node)) continue;
      const waveIndex = node.waveIndex;
      const resume = node.state === "running";
      if (resume && !(await input.ports.lease?.canResume(nodeId))) {
        node.state = "stalled";
        node.reason = "running node has no recoverable lease";
        await input.ports.journal?.emit({ type: "multi_target.node_stalled", nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
        progressed = true;
        continue;
      }

      const phase = phases.get(nodeId)!;
      const dependencies = phase.depends_on.map((dependencyId) => snapshot.nodes.find((item) => item.nodeId === dependencyId));
      if (!resume) {
        const waiting = phase.depends_on.filter((_, index) => dependencies[index]?.state !== "delivered");
        // A dependency that ended without a delivery blocks this node for good; one still under way makes it wait.
        const blockedBy = phase.depends_on.filter((_, index) => {
          const dependency = dependencies[index];
          return !!dependency && terminal(dependency.state) && dependency.state !== "delivered";
        });
        if (blockedBy.length) {
          node.state = "skipped";
          node.blockedBy = blockedBy.sort();
          node.reason = `blocked by incomplete dependencies: ${node.blockedBy.join(", ")}`;
          await input.ports.journal?.emit({ type: "multi_target.node_skipped", nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
          progressed = true;
          continue;
        }
        if (waiting.length) continue;
      }

      const decision = decisions.get(nodeId);
      if (!decision || decision.targetKind === "support") {
        node.state = "delivered";
        node.outputPaths = [phase.outputs_path];
        await input.ports.journal?.emit({ type: "multi_target.support_completed", nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
        progressed = true;
        continue;
      }
      const busy = running.size + starting.length;
      if (busy >= maxParallel) continue;
      // The limit reached: no other node starts, and the ones under way finish their step.
      if (!resume && limit !== null && spent >= limit) {
        limited = true;
        continue;
      }
      if (busy > 0 && input.ports.capacity && !(await input.ports.capacity.canStart(busy))) {
        held = true;
        continue;
      }
      if (!resume && input.ports.lease?.claim && !(await input.ports.lease.claim(nodeId))) {
        node.state = "stalled";
        node.reason = "node lease claim was not acquired";
        await input.ports.journal?.emit({ type: "multi_target.node_stalled", nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
        progressed = true;
        continue;
      }
      node.state = "running";
      starting.push({ node, decision, phase, resume });
      await input.ports.journal?.emit({ type: "multi_target.node_started", nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
      progressed = true;
    }
    if (starting.length) {
      snapshot.state = "running";
      snapshot.currentWave = Math.max(snapshot.currentWave, ...starting.map((item) => item.node.waveIndex));
      snapshot.version++;
      await input.ports.state?.save(cloneSnapshot(snapshot));
      for (const { node, decision, phase, resume } of starting) running.set(node.nodeId, startNode(node, decision, phase, resume));
    }

    if (!running.size) {
      if (progressed) continue;
      break;
    }
    const recheck = held ? new Promise<null>((resolve) => setTimeout(() => resolve(null), input.ports.capacity?.recheckMs ?? 30_000)) : null;
    const finished = await Promise.race<Finished | null>([...running.values(), ...(recheck ? [recheck] : [])]);
    if (!finished) continue;
    running.delete(finished.nodeId);
    const { nodeId, result } = finished;
    const node = snapshot.nodes.find((item) => item.nodeId === nodeId)!;
    const waveIndex = node.waveIndex;
    const phase = phases.get(nodeId)!;
    const invalidCost = !Number.isFinite(result.reportedCostUsd) || result.reportedCostUsd < 0;
    const overBudget = node.mode === "gauntlet" && result.reportedCostUsd > node.grantedCostUsd;
    node.reportedCostUsd = invalidCost ? 0 : result.reportedCostUsd;
    spent += node.reportedCostUsd;
    if (result.costObserved !== undefined) node.costObserved = result.costObserved;
    node.outputPaths = result.outputPaths?.length ? [...result.outputPaths].sort() : [phase.outputs_path];
    if (invalidCost || overBudget) {
      node.state = "failed";
      node.reason = invalidCost ? "adapter reported an invalid cost" : `reported cost ${result.reportedCostUsd} exceeds grant ${node.grantedCostUsd}`;
      await input.ports.journal?.emit({ type: "multi_target.budget_exceeded", nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
    } else {
      node.state = result.state;
      node.reason = result.reason;
      await input.ports.journal?.emit({ type: `multi_target.node_${result.state}`, nodeId, waveIndex, payload: { node: cloneSnapshot(node) } });
    }
    if (result.costObserved === false) {
      // No node payload: the projection replays nodes from the terminal event above; this one is the signal
      // that the budget guard was blind for this node and the reported cost is unknown, not zero.
      await input.ports.journal?.emit({ type: "multi_target.cost_unobserved", nodeId, waveIndex, payload: { nodeId, waveIndex, mode: node.mode, state: node.state } });
    }
    await input.ports.lease?.release?.(nodeId);
    snapshot.reportedCostUsd = snapshot.nodes.reduce((sum, item) => sum + item.reportedCostUsd, 0);
    snapshot.version++;
    await input.ports.state?.save(cloneSnapshot(snapshot));
  }
  } catch (error) {
    await Promise.allSettled(running.values());
    throw error;
  }

  // Nothing runs and nothing can start: a node still waiting never had what it waits for, or the limit was reached.
  const limitReason = `the plan reached its cost limit of USD ${limit} (USD ${Number(spent.toFixed(6))} in this run)`;
  for (const node of snapshot.nodes) {
    if (terminal(node.state)) continue;
    node.state = "skipped";
    node.blockedBy = (phases.get(node.nodeId)?.depends_on ?? []).filter((id) => snapshot.nodes.find((item) => item.nodeId === id)?.state !== "delivered").sort();
    node.reason = limited ? limitReason : node.blockedBy.length ? `blocked by incomplete dependencies: ${node.blockedBy.join(", ")}` : "never became ready";
    await input.ports.journal?.emit({ type: "multi_target.node_skipped", nodeId: node.nodeId, waveIndex: node.waveIndex, payload: { node: cloneSnapshot(node) } });
  }
  Object.assign(snapshot, terminalState(snapshot));
  if (limited && limit !== null && snapshot.state !== "delivered") {
    snapshot.costLimitReachedUsd = limit;
    if (snapshot.state === "withheld") snapshot.terminalReason = limitReason;
  }
  snapshot.version++;
  await input.ports.state?.save(cloneSnapshot(snapshot));
  await input.ports.journal?.emit({ type: "multi_target.plan_terminal", payload: { state: snapshot.state, reason: snapshot.terminalReason } });
  return snapshot;
}
