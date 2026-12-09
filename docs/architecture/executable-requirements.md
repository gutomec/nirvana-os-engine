# Executable requirements

The IDs are stable. "Critical" means the program cannot move to cutover without the scenario passing.

State tags: `[implemented]` when a repository test or script covers the whole scenario; `[partial]` when the proof covers part of the scenario, with the gap named; `[proposed]` when there is no proof. Test paths without a prefix live in `skills/harness/tests/`.

## 1. Run Kernel

### RK-001, single lifecycle [critical, partial]

**Given** a business, squad or `agent-x` Run, **when** its events are rebuilt, **then** ledger, validator, audit and Glance must produce the same state and target.

Proof: `run-kernel.test.ts` ("rejects invalid and terminal transitions", "rebuild produces the same deterministic projection snapshot", "opens and updates the existing ledger while preserving its schema and audit projection"); `dispatch-standard-kernel.e2e.test.ts` (`agent-x` and Squad Runs in the kernel with the legacy audit alongside); `glance-agent-x-canary-e2e.test.ts` (Glance reads the same kernel). Gap: no test compares, for the same `standard` mode Run, the legacy run-ledger state with the kernel's.

### RK-002, transactional publication [critical, partial]

**Given** a prepared provider, **when** validation fails before commit, **then** no partial Run or Agent may be published and every resource must be discarded.

Proof: `run-kernel.test.ts` ("recovers a pending event after a simulated publisher failure": event and outbox in the same transaction); `gauntlet-controller.test.ts` ("keeps a round evaluation atomic so an interrupted decision replays from producing"); `run-kernel-multi-target-ports.test.ts` ("persisted plan or reservation divergence fails closed"). Gap: discarding a partial Run or Agent when a provider's validation fails before commit.

### RK-003, event identity [critical, implemented]

Every normative event must have `event_id`, `run_id`, `sequence`, `correlation_id`, and `causation_id` when there is a cause. Replaying the same event is idempotent; the same ID with a different payload is a conflict.

Proof: `run-kernel.test.ts` ("assigns monotonic project sequence and preserves causal links", "replays duplicate identities once and rejects divergent payloads", "retries run creation and transition commands by idempotency key").

### RK-004, verifiable artifact [critical, partial]

Every delivered artifact must have an immutable revision, digest, size, media type, producer and published location. A change after the gate must be detected.

Proof: `run-kernel.test.ts` ("verifies immutable artifact metadata and detects later changes", "rejects artifacts outside the authorized workspace"); `agent-x-gauntlet-cutover.test.ts` (the evaluator receives one ArtifactRef per candidate file). Gap: `standard` mode deliverables do not get an ArtifactRef.

### RK-005, outbox [critical, partial]

Dispatch, approval, cost, tool side effect, artifact, gate and terminal must be persisted atomically with an outbox. Telemetry cannot replace normative proof.

Proof: `run-kernel.test.ts` ("recovers a pending event after a simulated publisher failure"); `gauntlet-store.test.ts` (plan, revisions and scorecards in the canonical journal). Gap: dispatch, approval, cost, tool side effects and gate on the legacy path remain in the JSONL audit, outside the outbox.

### RK-006, authority [critical, implemented]

A child scope may restrict permissions and never widen a parent's denial. The test must cover filesystem, process, network, secrets and host.

Proof: `run-kernel.test.ts` ("child authority can restrict but never widen a parent denial", with `filesystem`, `process`, `network`, `secrets` and `host`).

## 2. Runtime and models

### RT-001, universal active runtime [critical, implemented]

A manifest with `runtime_requirements.policy: active` must run on the active runtime without requiring its name in `minimum` or `compatible`, as long as the host provides the required features.

Proof: `skills/squads/tests/active-runtime-policy.test.ts` ("active policy permits omitting minimum for squads and businesses", "active policy uses a registered adapter and degrades optional features", "active policy accepts an explicit bridge and rejects missing required features", "active policy fails without adapter or bridge and honors incompatible").

### RT-002, fallback to the active runtime [critical, implemented]

When no declared runtime is available and the policy allows fallback, the system must evaluate the active runtime. A missing required capability ends with an explained incompatibility, never with a silent switch.

Proof: `skills/squads/tests/runtime-broker.test.ts` ("uses the active runtime as universal fallback through the compatibility facade"); `runtime-snapshot-after-catalog-update.e2e.test.ts` ("a missing required feature or model rolls the Run back before the producer with the broker's explanation"); `standard-publication.test.ts` ("broker errors in the frozen snapshot end the Run rolled_back before any producer (RT-002)").

### RT-003, capability negotiation [critical, proposed]

`policy: negotiate` must filter by capability, enforcement, evidence, authorization and constraints before ranking candidates. A required requirement cannot become a weight that something else compensates for.

Proof: none. `policy: negotiate` appears in neither the implementation nor the tests.

### RT-004, model independence [critical, implemented]

Runtime and model must have separate descriptors. A compatible runtime with an incompatible model must be rejected for that task.

Proof: `skills/squads/tests/runtime-broker.test.ts` ("fails honestly when a compatible runtime has no compatible model", "selects the model by required image capability and modality"); `runtime-snapshot-after-catalog-update.e2e.test.ts` (model rejected with the reason in `rejected` and the Run ended before the producer).

### RT-005, explainable selection [partial]

Every automatic selection must freeze an evidence snapshot and record selected, rejected, degradations, forecast cost and the policy applied.

Proof: `runtime-snapshot-after-catalog-update.e2e.test.ts` (snapshot frozen per Run with `evidence`, `policy`, `rejected`, `warnings` and `errors`; `degradations` is included when the broker reports them). Gap: forecast cost is not in the snapshot.

### RT-006, legacy compatibility [critical, partial]

Every existing manifest must keep its parse, routing and compatibility result under `declared` and `active` without a rewrite.

Proof: `skills/squads/tests/active-runtime-policy.test.ts` ("legacy manifests default to declared and still require minimum", "declared policy rejects an undeclared active runtime"); `skills/squads/tests/runtime-broker.test.ts` ("preserves declared policy behavior for legacy manifests", "accepts provider catalog updates without changing a squad manifest"); `scripts/check-organizational-non-regression.ts` (no writes to installed entities during the suites). Gap: a sweep of the full manifest corpus under `declared` and `active`.

## 3. Gauntlet Engine

### GT-001, compilation after the brief [critical, implemented]

When `execution.mode` is `gauntlet`, the system must compile `success_contract`, candidate strategy, gauntlets, selection policy, budget and stop policy before producing candidates.

Proof: `gauntlet-compiler.test.ts` ("compiles %s into explicit finite limits": candidate strategy, `stop.maxRounds`, holdout and independent judge; "is deterministic and blocks ambiguous critical briefs": `successContract.humanRequired`); `agent-x-gauntlet-cutover.test.ts` ("splits the plan budget across rounds and candidates without exceeding the plan ceiling", "persists plan and candidate before an independent evaluation, then runs the final gate").

### GT-002, separate roles [critical, partial]

The producer cannot issue the final verdict on its own candidate. Every exception needs an explicit, auditable waiver.

Proof: `gauntlet-compiler.test.ts` ("selects by capability without hardcoded squads and rejects self-evaluation"); `gauntlet-controller.test.ts` ("delivers only after an independent hard gate passes": self-evaluation throws); `agent-x-gauntlet-cutover.test.ts` ("rejects a producer evaluating its own candidate and records a post-start failure"). Gap: there is no explicit, auditable waiver; the rule admits no exception.

### GT-003, measurable progress [critical, implemented]

A new round may start only when there is budget and an improvement hypothesis tied to an observed defect. The delta must use stable metrics, tests or evidence, not textual difference.

Proof: `gauntlet-controller.test.ts` ("does not dispatch a round without budget", "stops after stable metrics show no progress"); `gauntlet-revision-loop.e2e.test.ts` ("revises the candidate from its evaluated defects and reaches the final gate": hypothesis and `causalEvaluationIds` tied to the observed defect).

### GT-004, regression [critical, implemented]

After a revision, tests that failed and tests that previously passed must run again. A critical regression prevents selection.

Proof: `gauntlet-controller.test.ts` ("blocks selection when a revision regresses a previously passed hard gate", "does not read a sibling's pass as a regression of another candidate"); `gauntlet-revision-loop.e2e.test.ts` ("withholds a revision that regresses a passed blocking dimension without running the final gate").

### GT-005, finite stop [critical, partial]

The controller must stop on `success`, `max_rounds`, `max_cost`, `max_duration`, `no_progress`, `critical_regression`, `judge_disagreement`, `human_required` or `execution_failure`.

Proof: `gauntlet-controller.test.ts` (`success`, `max_cost`, `no_progress`, `critical_regression`, `max_rounds`); `gauntlet-revision-loop.e2e.test.ts` (`max_rounds`, `no_progress`, `critical_regression`, `execution_failure`); `gauntlet-compiler.test.ts` (`humanRequired` at compilation). Gap: `max_duration` and `judge_disagreement` have no test.

### GT-006, intensity [implemented]

`light`, `balanced` and `exhaustive` must compile to explicit limits. `auto` only suggests or selects within the Project policy.

Proof: `gauntlet-compiler.test.ts` ("compiles %s into explicit finite limits" for `light`, `balanced` and `exhaustive`; "keeps standard as the default and makes auto policy explicit"); `gauntlet-revision-loop.e2e.test.ts` ("balanced produces three isolated candidates, evaluates all and publishes only the selected one", "exhaustive produces five isolated candidates and selects through the controller").

### GT-007, organizational preservation [critical, partial]

A business keeps accountability and budget; squads execute capabilities; mind-clones inform method and rubrics. Candidate, judge and revision must preserve this lineage.

Proof: `business-gauntlet-glance-proof.e2e.test.ts` (candidate with a Business producer and a scorecard with a distinct evaluator); `gauntlet-revision-loop.e2e.test.ts` ("a typed Business crosses the revision loop, the real offline gate and the post-gate", "a typed %s producer crosses the revision loop to completed"); `multi-target-coordinator.test.ts` ("runs parallel Businesses, then Squad and explicit synthesis with typed modes and upstream paths"). Gap: mind-clones informing the evaluator's method and rubrics have no test; the production evaluator is the harness's offline gate.

## 4. Glance and Projects

### GL-001, parity with `nrv init` [critical, partial]

CLI and Glance must produce a semantically equivalent manifest and scaffold when given the same plan. User files cannot be overwritten.

Proof: `project-control-plane.test.ts` ("plans without writes and adopts only with the current plan hash": user file preserved); `init-existing-project.test.ts` ("code and other files are never touched", "running it twice changes nothing — markers make it idempotent"). Gap: a golden test comparing the `nrv init` scaffold with Glance's for the same plan.

### GL-002, Project identity [critical, implemented]

A Project must have a stable ID independent of its path and a `.nirvana/project.yaml` manifest. Opening a legacy Project cannot migrate it implicitly.

Proof: `project-control-plane.test.ts` ("keeps identity stable when the workspace moves", "plans without writes and adopts only with the current plan hash"); `glance-control-plane.test.ts` ("legacy discovery is read-only and adoption is explicit").

### GL-003, persistent chat [critical, implemented]

Conversation and Message must survive a restart. `localStorage` may keep preferences and drafts, never the canonical history.

Proof: `project-control-plane.test.ts` ("persists isolated conversations and ordered messages across restart"); `glance-control-plane.test.ts` ("persists conversation messages and keeps entities separate").

### GL-004, rebuildable timeline [critical, partial]

Chat, timeline, DAG, swimlane, costs, gates and lineage must use the same event IDs and sequence. Reconnection must continue from a cursor without gaps.

Proof: `glance-control-plane.test.ts` ("returns journal events in sequence and resumes SSE after cursor"); `glance-agent-x-canary-e2e.test.ts` (contiguous sequence and resumption through `Last-Event-ID`); `business-gauntlet-glance-proof.e2e.test.ts` (timeline with the same kernel `sequence` values and causality through `causationId`); `glance-multi-target-projection.test.ts`; `glance-run-event-labels.test.ts` (cost and decision read from canonical events). Gap: DAG, swimlane and lineage do not exist as views; the Runs tab derives from the legacy audit.

### GL-005, typed commands [critical, implemented]

The browser sends typed commands. It cannot send arbitrary shell. Writes require an idempotency key; updates require an expected version.

Proof: `glance-control-plane.test.ts` ("requires idempotency and rejects foreign origins and traversal": a write without `Idempotency-Key` answers 400, a foreign Origin answers 403, `/api/actions/chat-shell` answers 404 and `tool.execute.shell` is `false`); `project-control-plane.test.ts` (adoption requires the current `plan_hash`).

### GL-006, accessibility [critical, proposed]

The Project cockpit must pass WCAG 2.2 AA, keyboard use, reflow at 400%, reduced motion and text alternatives for DAG and charts.

Proof: none. There is no test for keyboard, reflow, reduced motion or text alternatives.

### GL-007, Run actions [partial]

Follow-up, steer, cancel, retry, revise, fork and approval each have their own semantics. A missing capability must show as unsupported, without silent emulation.

Proof: `glance-agent-x-canary-e2e.test.ts` ("queued run can be cancelled without invoking the adapter", "cancel during execution kills the child and settles cancelled", "missing capability records an honest terminal run"). Gap: follow-up, steer, retry, revise, fork and approval.

## 5. Global acceptance criterion

The program can go into production when `RK-001` to `RK-006`, `RT-001` to `RT-004` and `RT-006`, `GT-001` to `GT-005` and `GT-007`, and `GL-001` to `GL-006` pass on the legacy corpus and the new suites.

State at this revision: of these requirements, RK-003, RK-006, RT-001, RT-002, RT-004, GT-001, GT-003, GT-004, GL-002, GL-003 and GL-005 are `[implemented]`; RK-001, RK-002, RK-004, RK-005, RT-006, GT-002, GT-005, GT-007, GL-001 and GL-004 are `[partial]`; RT-003 and GL-006 are `[proposed]`. The criterion is not met.
