# Gauntlet canary for agent-x, Squad and Business

## Enabled scope

The vertical Gauntlet cutover runs when all of these conditions hold:

- `--exec` is active;
- the resolved mode is `gauntlet`, requested explicitly;
- the actual routing ended in `agent-x`, in exactly one Squad, or in a Business listed in `NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST`, with no kill switch and outside team mode.

All three intensities are part of the cutover. `light` produces one candidate per round, `balanced` produces three and `exhaustive` produces five, always within the round, cost and duration limits of the compiled plan. Routes with two or more Squads stay on the previous flow, because they require explicit isolation and composition between outputs. `standard` mode remains the default and does not change.

## Cutover flow

The `runAgentXGauntlet` helper opens the Run Kernel through the compatibility facade, compiles the plan for the requested intensity and walks the controller until a finite stop. Each round `r` reserves cost, produces `can_1..can_N` in `.nirvana/gauntlet/<run>/candidates/can_<n>/rev_<r>` and records a verified, immutable `ArtifactRef` for each file. The independent evaluator receives `candidateId`, `revisionId`, the round and the plan's `holdout` metadata, and evaluates every revision in the round.

When the controller asks for a revision, the cutover calls `reviseCandidate` for each candidate with defects: failed dimensions, `revisionRequests`, the ids of the causal evaluations and the path of the previous revision. The new revision starts as a copy of the previous one and is recorded as a child `CandidateRevision`, with `parentRevisionId`, `causalEvaluationIds` and a hypothesis. A candidate without defects in the previous round is carried forward without a new producer. The next round re-evaluates every revision; the controller compares each lineage with itself to detect regression and ranks revisions by evidence: no blocking failure, highest weighted score, stable id.

The stop always belongs to the controller: `success`, `max_rounds`, `max_cost`, `max_duration`, `no_progress`, `critical_regression`, `judge_disagreement` or `execution_failure`. Only the revision named in `selectedRevisionId` is published to `outputsRoot` and goes through the existing `runDelivery`, which remains the mandatory quality gate. Any other stop ends the Run in `withheld` with the reason in the transition payload. In every one of these exits, and also when the Gauntlet never starts (evaluator unavailable, exit 4; `max_cost` before the producer, exit 1), the legacy run-ledger row under the same `run_id` ends consistent with the Run ([canonical → legacy map](run-kernel-operations.md#compatibility-and-cutover)). The `brief-squad`/`brief-business` that `dispatch.ts` runs to build the project does not open its own agentic row (`NIRVANA_DISPATCH_TRACKS_RUN=1`), so no row outlives the process as `running`.

In `dispatch.ts`, the three call sites reuse the same producer for the initial candidate and for every revision: the same execution function and the same runtime, with the original brief plus the "Defects to fix" section written next to the candidate's revisions. The Business rebuilds the employee prompt per candidate, so each revision writes to its own directory. The cost reserved per round is the per-candidate estimate multiplied by `candidateStrategy.count`, without exceeding the plan ceiling; the estimate divides the ceiling by the number of rounds and candidates, and `--max-budget` can only lower it. With a real evaluator, evaluation takes 25% of that share or the USD 1.50 floor, whichever is larger; the producer gets the rest, and a share the floor consumes entirely rolls the Run to `max_cost` before the producer.

The three call sites also share the choice of evaluator, made before the first producer and recorded in the audit (`x_gauntlet_evaluator_selected`, `x_gauntlet_evaluator_fallback`): `NIRVANA_GAUNTLET_EVALUATOR`, otherwise an installed squad that declares `quality.specification_conformance`, otherwise the engine's `judge-x`, for any producer. Without an available judge the Gauntlet does not start (`x_gauntlet_evaluator_unavailable`, exit 4, Run `rolled_back` as `evaluator_unavailable`); the offline quality gate heuristic only comes in through `NIRVANA_GAUNTLET_EVALUATOR=heuristic`. The real evaluator runs as a `dispatch.ts` subprocess in `.nirvana/gauntlet/<run>/evaluations/<revisionId>/` and returns a `scorecard.json` validated against the plan's contract; that scorecard's `revisionRequests` are what the "Defects to fix" section hands to the producer. Details in [Gauntlet evaluator contract](gauntlet-evaluator-contract.md).

Glance exposes `GET /api/v1/runs/{run_id}/gauntlet?project_id={project_id}`. The server must open the same Project root that contains `.nirvana/run-kernel.sqlite`.

## Resumption

`runAgentXGauntlet` is idempotent per round, candidate and revision. After a crash at any point, running the helper again continues from the first incomplete unit: rounds already started are not reopened, persisted revisions call neither the producer nor `reviseCandidate`, and persisted scorecards do not call the evaluator. A Run that is already terminal under the same id is neither resumed nor replayed: it is refused before any producer ([adoption rule](run-kernel-operations.md)). A round's evaluation is written in a single transaction with the next decision, so a crash between the two leaves the Gauntlet in `producing` and the re-evaluation is repeated with the same key.

## Vertical slice of the chat

In an adopted Project, `POST /api/v1/conversations/{conversation_id}/messages` persists the Message, prepares a canonical Run and writes the `message.run_id` link. The only execution allowed in this slice is `agent-x` with `policySnapshotRef: gauntlet-light-canary`. The same `Idempotency-Key` returns the same Message and the same Run.

A local queue serializes the canary and receives an explicit adapter. The adapter declares whether the `agent-x.gauntlet.light` capability exists, executes the candidate, provides an independent evaluator and calls the final gate. Without a compatible adapter, the Run ends in `rolled_back` with `reason: capability_unavailable`; there is no silent fallback to another runtime, target or intensity. The adapter does not provide `reviseCandidate`: a Gauntlet that reaches `revising` ends `withheld` with reason `revision_unavailable`.

The `POST /api/v1/runs/{run_id}:cancel` endpoint cancels Runs still in the queue before any side effect. Cancellation during execution is cooperative through the adapter's `AbortSignal`. The UI follows the same `.nirvana/run-kernel.sqlite` over SSE and stops starting the legacy action runner when it receives a canonical Run. Projects that are not adopted stay on the legacy chat.

## Limits

- Routes with multiple Squads and the multi-target coordinator do not use this loop yet.
- No installed squad declares `quality.specification_conformance` today, so without `NIRVANA_GAUNTLET_EVALUATOR` the evaluator is the engine's `judge-x` for all three producers, on the dispatch's runtime; a runtime without the judge persona (`qwen-code`, `opencode`) does not open a Gauntlet. An `indeterminate` evaluation (scorecard missing, invalid, outside the contract, or the judge's quota exhausted) ends the Run `withheld` with no revision and no final gate. In the heuristic, available only by explicit opt-in, the score is the fraction of evaluable files that passed, and a candidate scoring zero in `light` stops at `no_progress` in the first round, because the profile's patience is one round.
- Holdout is `evaluator_only` metadata passed to the evaluator. There is no physical isolation of the content.
- Publication uses temporary files and a per-file rename. It is resumable and does not overwrite identical files, but it does not yet offer an atomic commit of the whole directory.
- An interruption between the candidate's files and the revision record repeats that revision's producer. An interruption during the final gate may repeat the gate, which must stay idempotent through artifacts and event identity.
- In a Business, rollback to the legacy executor only happens before the first producer of the current process; a resumption that fails before any producer still falls under this rule.
- The in-memory queue is not a second source of truth. On restart, Glance looks for this canary's `prepared` Runs that have a `conversationId` and a Message linked to the same `runId`. Those Runs receive `canary.recovery_enqueued` and return to the queue through the injected adapter.
- Recovery is conservative. Running, cancelled and terminal Runs are not resumed. A `running` Run can only run again once a later milestone proves a recoverable provider lease.
- The claim happens through the atomic `prepared → running` transition. Two restarts may discover the same Run, but only one reaches the side effect. The recovery event uses idempotency by `runId`.
- Glance does not choose runtime or model in this canary. A missing adapter is treated as an unavailable capability.
