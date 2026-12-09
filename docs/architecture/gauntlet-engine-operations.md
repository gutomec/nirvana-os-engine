# Gauntlet Engine operations

## Activation

The default mode is still `standard`. Legacy manifests without `execution` keep their behavior. An explicit choice uses:

```bash
nrv run <business> "<brief>" --execution-mode=gauntlet --gauntlet-intensity=balanced
```

The available profiles are `light`, `balanced` and `exhaustive`. The `auto` mode picks Gauntlet only when the policy allows automatic selection and the brief was classified as verifiable and of medium or high risk. The decision and its reason go into the audit.

### Business canary

The Business canary requires an explicit allowlist and accepts `light`, `balanced` and `exhaustive`:

```bash
export NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST="business-slug"
nrv run business-slug "<brief>" --execution-mode=gauntlet --gauntlet-intensity=light
```

Several slugs are separated by commas. There is no default value and no hardcoded Business. For an immediate operational rollback:

```bash
export NIRVANA_BUSINESS_GAUNTLET_KILL_SWITCH=1
```

The kill switch and any bypass are evaluated before the producer. A failure before production may fall back to the legacy executor. Once production starts, the canary ends in an auditable way and never triggers legacy production in the same attempt.

### Multi-target engine from a plan file

`nrv multi-target` takes a plan declared in `.nirvana/plans/<trace_id>.json` to the multi-target coordinator, with Run Kernel ports and real dispatch adapters:

```bash
nrv multi-target plan .nirvana/plans/proj-x.json            # compiles and prints waves, decisions and reservation
nrv multi-target run .nirvana/plans/proj-x.json             # executes; running it again resumes
nrv multi-target status .nirvana/plans/proj-x.json --json   # Run projection, no side effects
```

`run` executes with no variable set; `NIRVANA_MULTI_TARGET_KILL_SWITCH=1` turns it off, and so does `NIRVANA_MULTI_TARGET_ENGINE=0`. Exit 0 delivered, 1 failed, 2 withheld, 4 invalid plan or engine off. Each node runs `nrv dispatch` as a subprocess with an explicit target (`--business`, `--squad`, `--agent-x`), so exit codes, audit and canaries of the legacy path do not change. Schema, audit, resume and limitations are in [Multi-target command](gauntlet-multi-target-cli.md).

## Application contract

The `skills/harness/lib/gauntlet/` module exposes the compiler, evaluator registry, durable store and controller. The caller creates the Run in the kernel, compiles the plan and starts `GauntletController`. Before each fan-out it calls `beginRound` with the cost reservation. Candidates, revisions and scorecards are recorded with stable IDs.

A revision requires a parent, causal evaluations and an improvement hypothesis. The evaluator must declare the required capability and have a target different from the producer. After the revision, the caller records the previous and the new tests in the same scorecard. A blocking regression ends the Gauntlet with `critical_regression`.

The controller result is `delivered`, `withheld` or `reservations`. This decision does not replace the final quality gate. The terminal event contains `finalQualityGateRequired: true`.

## Independent evaluator

Judging is agentic by policy (`required`). Each round is judged by an evaluator chosen before the first producer, by the same function in all three canaries: `NIRVANA_GAUNTLET_EVALUATOR` when set (`squad:<slug>[:<capabilityId>]`, `judge-x`, `agent-x` when the producer is not agent-x, or `heuristic`); otherwise a squad from the installed registry that declares the `quality.specification_conformance` capability and is independent of the producer; otherwise the engine's `judge-x`, for any producer. The offline quality gate heuristic is not a rung of this ladder: only `NIRVANA_GAUNTLET_EVALUATOR=heuristic` selects it, and that choice records `x_gauntlet_evaluator_heuristic_opt_in`.

```bash
export NIRVANA_GAUNTLET_EVALUATOR=squad:<slug>[:<capabilityId>]   # your own judge; without the variable, judge-x judges
export NIRVANA_GAUNTLET_EVALUATOR=heuristic                       # the only way to judge without an LLM, audited as opt-in
```

A variable that cannot be honored (unreadable value, squad not installed, capability not declared, target equal to the producer, `judge-x` with no persona for the runtime) ends the dispatch with exit 4 before producing. With no variable and no judge available (a runtime without `judge-x.<runtime>.md`, or with its CLI off the PATH), the Gauntlet does not start: `x_gauntlet_evaluator_unavailable`, exit 4 and the Run `rolled_back` with `reason: evaluator_unavailable`, before any producer. Each skipped rung records `x_gauntlet_evaluator_fallback { from, reason }` and the choice records `x_gauntlet_evaluator_selected { evaluator, source, target, evaluation_share, evaluation_floor_usd }`. `nrv doctor` shows on the `gauntlet: evaluator` line who would judge today and why.

The real evaluator runs as a subprocess of `dispatch.ts` with an explicit target (`--squad <slug>`, `--judge-x` or `--agent-x`) and `standard` mode, in `.nirvana/gauntlet/<runId>/evaluations/<revisionId>/`. It reads the candidate without editing it and writes `scorecard.json` into `outputs/`, the empty outputs root it gets from the adapter. The brief and the request stay outside it, so an executor that writes nothing leaves the child Run `failed` (squad, agent-x) or `withheld` (judge-x) at verification, never `completed`. The adapter validates the file against the plan's success contract, fills in identity, real target and observed cost from the audit, and emits `x_gauntlet_evaluation_completed`. A missing, invalid or out-of-contract scorecard becomes `indeterminate`: the Run ends `withheld` with `reason: evaluation_indeterminate`, with no revision and no final gate. A judge-x that blew its quota becomes `indeterminate` with `budget_exhausted`.

The evaluation quota is the larger of 25% of each candidate's share and a floor of USD 1.50, inside the same round reservation; the producer gets the rest. A share that the floor consumes entirely rolls the Run to `rolled_back` with `reason: max_cost` before the producer (`x_gauntlet_budget_insufficient`). That is why the `light` profile costs USD 8 (a USD 4 share: USD 1.50 for the judge, USD 2.50 for the producer). The judge-x identity, the lean prompt, the contract, the schema, the budget math and the policy evidence are in [Gauntlet evaluator contract](gauntlet-evaluator-contract.md).

## Recovery and replay

Plan, candidates, evaluations and projection use the same SQLite database as the Run Kernel. Each domain write includes an event in the outbox inside the same transaction. Repeating the same key returns the persisted state. Repeating an ID with different content fails.

After a crash, the caller reopens the kernel and instantiates the controller with `projectId` and `runId`. `resume` returns round, cost, best score and stop state. External side effects remain the runtime adapter's responsibility and must use the keys recorded in the journal.

`RunKernelCompatibilityFacade.publishPending` projects the canonical events as `x_run_kernel_projection` into the legacy audit. Delivery is at least once. Consumers deduplicate by `event_id`.

## Limitations of the first cutover

- The concrete fan-out lives in `runAgentXGauntlet`: candidates per round, causal revision through `reviseCandidate` and publication of the selected revision. Routes with multiple Squads and the multi-target coordinator do not use this loop yet.
- Selection uses the controller's ranking by revision: no blocking failure, highest weighted score, stable id. There is no arbitration between judges; disagreement about the same revision ends with `judge_disagreement`.
- Holdout is `evaluator_only` metadata passed to the evaluator. Isolating its content depends on the runtime adapter.
- Cost is reserved before the round as an estimate per candidate times `candidateStrategy.count`, with the evaluation share included when the evaluator is real. Observed cost enters the scorecard through the audit; reconciling production with the real charge is still up to the production adapter.
- A candidate scoring zero in `light` stops at `no_progress` in the first round, because that profile's patience is one round.
- Candidates keep immutable references. Physical validation of artifacts stays in the Run Kernel's `ArtifactRef`.
