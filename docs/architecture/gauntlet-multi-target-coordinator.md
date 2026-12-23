# Multi-target Gauntlet coordinator

## Status and boundary

`coordinateMultiTargetPlan` is the internal boundary that consumes `CompiledMultiTargetPlan` and `AggregateGauntletBudgetReservation`. It runs the existing manifest by its dependencies: each node starts as soon as every node it depends on is delivered. The `nrv multi-target run` command connects it to the CLI and the dispatch adapters ([Multi-target command](gauntlet-multi-target-cli.md)); no existing dispatch route calls it.

The coordinator does not recompile policy, recompute the reservation or build another DAG. Before any side effect, it recomputes the snapshot digests, requires `reservation.policyDigest` to match `plan.digest` and refuses rejected reservations. A plan with Gauntlet decisions cannot start without an aggregate reservation.

## Execution by dependencies

Dependencies come exclusively from the manifest phases' `depends_on`. A node waits for no wave: it starts as soon as every node it depends on is delivered, so a short branch of the graph never waits for a long one beside it. Each pass over the nodes records every node it starts as running in one saved snapshot before any adapter is called, then waits for the first running node to end and applies its result at once (budget, cost, lease release, snapshot). `waveIndex` stays in the events and the projection as the node's depth in the graph.

Two limits decide how many run at once. `maxParallel` (from `multi_target.max_parallel` in `nrv multi-target run`, unbounded when omitted) caps the running nodes. The `capacity` port, when given, is asked before each start past the first: `canStart(running)` false holds the node, and the coordinator asks again when a node ends or after `recheckMs` (30 s by default). The command wires it to `lib/machine-room.ts`, which holds while less than 20% of memory is free or the load passes 2 per core, unless `multi_target.machine_check` is false. The first node always starts.

`maxCostUsd`, when given, is the most this run may cost: the coordinator adds what each node that ends in this run reports, and once that reaches the limit it starts no other node (a node resumed as running still finishes). Each node starts with `remainingCostUsd`, what is left of the limit, which the dispatch adapter turns into `--max-budget`. The nodes left are skipped with the limit as their reason; a plan that did not deliver ends with `costLimitReachedUsd` in its snapshot and, when withheld, the limit as its `terminalReason`. A resumed or retried plan counts from zero again.

A failure of the coordinator itself (its journal, its snapshot) surfaces only after the nodes already running have ended: each records its own result, which a resumed plan reads, and none is left renewing a lease the resumed plan holds.

An executable node receives:

- a target typed as `business`, `squad`, `agent-x` or `synthesis`;
- the already compiled `standard` or `gauntlet` mode;
- the intensity, when applicable;
- the grant from the aggregate reservation;
- the paths of every delivered predecessor;
- the phase's own `outputs_path`;
- an idempotency key derived from the policy digest and the node ID;
- an explicit resume signal.

`standard` uses only the injected legacy adapter. `gauntlet` uses only the injected Gauntlet adapter. `support` phases, such as the brief, are projected as delivered without calling an adapter. The synthesis uses an adapter only when it exists as an explicit decision.

## Failures and budget

Only `delivered` satisfies a dependency. A node one of whose dependencies ended `withheld`, `failed`, `stalled` or `skipped` is skipped at once, with `blockedBy` naming only the dependencies that ended without delivering; nodes that do not depend on it go on. Nodes already running continue until their result, because joint cancellation is not yet part of the policy. When nothing runs and nothing can start, every node left is skipped: blocked by its dependencies, or `never became ready`.

The cost reported by a Gauntlet decision must be finite, non-negative and less than or equal to the grant. Exceeding it produces `failed`, the `multi_target.budget_exceeded` event and a block on consumers. Costs from `standard` adapters are recorded but not debited from the Gauntlet reservation.

An adapter may return `costObserved: false`: the node ran and no cost event was found. The coordinator copies the flag into the node projection (`MultiTargetNodeProjection.costObserved`), emits the node's terminal event as always and then `multi_target.cost_unobserved { nodeId, waveIndex, mode, state }`, with no `node` payload, so that the projection is still rebuilt only from the terminal events. The budget check does not change: it compares what was reported, and an unobserved cost is zero to it, which is exactly the blindness the event reports.

The plan's terminal state is `failed` when there is a failure or a node without a recoverable lease. With no failure, withholding or a skip produces `withheld`. Only all nodes delivered produces `delivered`.

## Resume and projection

The `state` and `journal` ports are injectable. The first loads and persists `MultiTargetCoordinatorSnapshot`; each node in the projection carries `targetKind` (`business`, `squad`, `agent-x`, `synthesis` or `support`), absent only in snapshots recorded before the field existed. The second persists the immutable references and receives typed events. `createRunKernelMultiTargetPorts` implements both on top of the canonical journal, sequence and outbox, plus the operational lease per node.

Terminal nodes do not run again. A node persisted as `running` is resubmitted only when the lease port confirms recovery; in that case, the adapter receives the same idempotency key and `resume: true`. Without a lease, the node becomes `stalled` and no side effect is assumed safe.

## Retrying a failed plan

`retryMultiTargetSnapshot({ previous, plan, reservation })` derives, from a terminal `failed` or `withheld` snapshot, the snapshot a new Run restarts from. It recomputes the digests (`assertResumeSnapshot`) and refuses any other state. `delivered` nodes stay as they are; `failed`, `withheld`, `skipped` and `stalled` (`RETRYABLE_NODE_STATES`) go back to `pending`, with no reason, blockers or outputs. The plan goes back to `ready`, `currentWave` to `-1`, `attempt` gets the previous value plus one and `version` the previous value plus one. The function returns the snapshot and the ordered list of reopened nodes; the previous snapshot is not changed.

The `attempt` goes into the idempotency key the coordinator hands to the adapter: `multi-target:<digest>:<node>` on the first attempt and `multi-target:<digest>:<node>:attempt-<n>` from the second on. That way the `.multi-target-result.json` marker of the failed attempt does not answer for the new one, while a crash in the middle of the retry can still be resumed with the same key.

A node delivered in a snapshot older than the `costObserved` field, with zero cost and an executable decision, becomes `costObserved: false`: it ran and nothing was observed. Support nodes, which never run, do not get the mark.

The `run --retry-failed` command ([command](gauntlet-multi-target-cli.md)) creates the chained Run, records `multi_target.plan_retried { previousRunId, resetNodes }` and the retry snapshot in the new Run's journal, and calls the coordinator, which loads the snapshot through the `state` port, skips delivered nodes and runs the rest.

## Limitations and next cutover

There is no cancellation policy and no human recovery. The production adapters and the public command exist ([adapters](gauntlet-multi-target-adapters.md), [command](gauntlet-multi-target-cli.md)); the command runs by default with a kill switch through an environment variable, and no existing dispatch route forwards to the coordinator.
