# Multi-target Gauntlet policy

## Status

The `nirvana.multi-target-gauntlet-policy/v1alpha1` contract compiles a global policy into explicit decisions per target and for the synthesis. The implementation is in `skills/harness/lib/plan-compiler.ts` and stays disconnected from the executor.

The compiler projects the policy onto the manifest produced by `compileManifest`. So IDs, dependencies, parallel waves, topological order and output paths have a single source. The policy neither creates nor rewrites the DAG.

## Scopes

| Scope | Targets | Explicit synthesis |
| --- | --- | --- |
| `final-only` | `standard` | `gauntlet` |
| `each-target` | `gauntlet` | `standard`, when declared |
| `critical-targets` | critical targets only | `standard`, when declared |
| `each-target-and-final` | `gauntlet` | `gauntlet` |
| `adaptive` | according to deterministic signals | `gauntlet`, when declared |

`final-only` and `each-target-and-final` require `synthesisNodeId`. The reference must point at a `deliverable` node. The synthesis is never inferred from the last node or the last wave.

## Compiled decisions

Each Business, Squad or agent target receives:

- `mode`: `standard` or `gauntlet`;
- `intensity`, only when the mode is `gauntlet`;
- effective limits for cost, duration and rounds;
- `reason`, with the signal or rule that determined the decision;
- `source`: backward-compatible default, global scope or target override;
- the canonical type `business`, `squad` or `agent-x`.

Auxiliary phases, such as the brief, also get an explicit `standard` decision with type `support`. `deliverable` nodes do not appear in this list: when declared as the synthesis, they have their own decision in the `synthesis` field.

An `agent` node (a role with no specialized squad, executed by agent-x) compiles to the `agent-x` type and enters every scope, `criticalTargetIds`, `targets` and the aggregate reservation exactly like a squad: the same `adaptive` signals, the same conservative inheritance, the same floors and apportionment.

With no explicit policy, every target stays `standard` and there is no implicit synthesis.

## Adaptive

The `adaptive` scope uses only serializable data already present in the plan:

- declared criticality;
- declared `high` risk;
- fan-in of at least two nodes;
- transitive fan-out to at least two dependents;
- estimated cost equal to or above half the global limit.

There is no call to an LLM, benchmark, network, runtime or external state. The same graph and the same policy produce the same snapshot and SHA-256 digest.

## Conservative inheritance

An override may lower intensity and limits, but never raise them. The effective intensity uses the lower level between parent and child. Each effective limit uses the smaller value declared between the two levels.

Missing references, cycles, and invalid scopes, intensities, modes, risks and limits prevent the compiled plan from being emitted.

## Synthesis limits

`policy.synthesis` gives the synthesis its own intensity and limits, in the form `{ "intensity": "light", "limits": { "maxCostUsd": 10 } }`. For convenience, `policy.targets[<synthesisNodeId>]` means the same thing: both spellings produce the same snapshot and the same digest, and declaring both is an error at `/policy/targets/<id>`. The synthesis's mode still comes from the scope, so `mode` in that entry is refused with the path and an explanation, as are `critical`, `risk` and `estimatedCostUsd`.

Limits inherit as they do for targets: each effective limit is the smaller of the global one and the synthesis's. Intensity is stricter, because a value above the global intensity is an error at `/policy/synthesis/intensity`, not a silent cut. The synthesis's compiled decision carries the effective limits and `source: "target-override"`; without an override, it carries the global limits and `source: "scope"`. In a scope that does not select the synthesis it stays `standard`, and the override has no effect. `policy.synthesis` without `synthesisNodeId` is an error at `/policy/synthesis`.

## Aggregate cost reservation

`reserveAggregateGauntletBudget` projects a reservation onto the `CompiledMultiTargetPlan`. The reservation digest includes `policyDigest`, tying the allocation to the exact snapshot that produced it. The function calls no executor, runtime, network or real consumption meter.

The policy's global `maxCostUsd` is the aggregate ceiling. Each decision's effective limit is its individual request. `standard` decisions record a request and a grant of zero. Each allocation reports target, wave, requested amount, granted amount, balance and reason. Totals per wave make parallelism visible without changing the DAG.

Amounts are converted to dollar micros before the calculation. This avoids floating-point divergence. The order is stable:

1. reserve the safe floor of each Gauntlet decision, with USD 1 for `light`, USD 2 for `balanced` and USD 5 for `exhaustive`;
2. reject the whole reservation when the ceiling or an individual limit cannot fit those floors;
3. fill the synthesis's request, when there is one: `min(ceiling, the synthesis's maxCostUsd)`, or the whole ceiling when the synthesis has no limit of its own;
4. apportion the balance proportionally among targets, with one-micro remainders distributed by largest fraction and then by ID.

The granted sum never exceeds the ceiling or the individual request. The synthesis is protected, but it cannot consume the floors already reserved for the targets, and what it does not ask for stays with them. With no limit of its own it asks for the whole ceiling and the targets stay at the floor: in a `light` plan with a USD 32 ceiling, a squad limited to USD 20 and a synthesis with no limit, the synthesis gets USD 31 and the squad USD 1. With `synthesis.limits.maxCostUsd: 10`, the synthesis gets USD 10, the squad USD 20 and the USD 2 balance is held back, because no request was left open. With two USD 12 targets under `balanced` intensity and the same USD 10 synthesis, the floors add up to USD 6, the synthesis fills USD 10 and the remaining USD 18 goes USD 9 to each target.

No policy or no `maxCostUsd` returns a null reservation and leaves the plan unchanged. An explicit zero is a real ceiling: an active Gauntlet is rejected because it cannot fit its safe floor. Duration is not summed because parallel waves share wall-clock time. Rounds stay as local limits, since summing them does not describe aggregate consumption.

## Limitations and next cutover

The coordinator consumes decisions and reservations through the Run Kernel ports and the dispatch adapters, with a public entry point in `nrv multi-target run` ([Multi-target command](gauntlet-multi-target-cli.md)). The reservation is preventive and does not represent money spent; observed cost comes from each node's `agent_executed` events. No existing dispatch route was changed.
