# Gauntlet evaluator contract

## Role

The Gauntlet produces candidates, asks for revisions and selects one revision by evidence. The evaluator is who supplies the evidence. Judging is agentic by policy (`required`): a real executor, an installed squad or the engine's `judge-x`, receives an evaluation brief, reads the candidate and returns a scorecard. The offline heuristic (the fraction of evaluable files that pass the quality gate, signed by a nominal target, `harness-quality-gate`, that is never installed) survives only as an explicit exception: `NIRVANA_GAUNTLET_EVALUATOR=heuristic`. With no agentic evaluator available, the Gauntlet does not start. The [evidence](#evidence-heuristic-versus-agentic-judge) behind the policy is further down.

Three properties are non-negotiable. The evaluator is independent of the producer: `targetsAreIndependent` (`evaluator-registry.ts`) refuses the same target before anything runs, and the controller refuses it again when recording the scorecard. The evaluator neither produces nor edits: the candidate directory is read-only and the only permitted output is `scorecard.json`. And there is never an implicit pass: a missing, invalid or out-of-contract scorecard becomes `indeterminate`, with every dimension failed and the reason attached as evidence.

## What the evaluator receives

Each evaluation of a candidate revision happens in an isolated directory, `.nirvana/gauntlet/<runId>/evaluations/<revisionId>/`, created by the adapter (`skills/harness/lib/gauntlet/evaluator-adapter.ts`). Before dispatching, the adapter writes two files there and creates the `outputs/` subdirectory, empty. That subdirectory is the only path handed to the executor as outputs root: the adapter's two files stay outside it and never count as executor artifacts.

| File | Content |
|---|---|
| `evaluation-brief.md` | The evaluation brief, in English like every brief the engine hands to an executor: identification of the Run, the candidate and the revision; the rule against producing or editing; the read-only path of the candidate; the note that shell and command execution are available to OBSERVE the candidate (run its tests, measure real behavior, use a browser when the environment has one), never to create, change or produce anything in it, and that a claim about behavior is not evidence until the evaluator itself runs or sees what it claims; the original brief; the success contract as a table (id, capability, blocking, minimum score, description); the scorecard path; the JSON format with its rules; the scope guard; and, when the plan marks holdout `evaluator_only`, the instruction not to share criteria with the producer. |
| `evaluation-request.json` | The same request in machine-readable form (`nirvana.gauntlet-evaluation-request/v1alpha1`): `projectId`, `runId`, `candidateId`, `revisionId`, `revision`, `round`, `holdout`, `candidateRoot`, `scorecardPath`, `briefDigest`, `requirements[]` (the plan's `SuccessRequirement` entries) and `gauntletIds[]`. |

The executor is dispatched by a `dispatch.ts` subprocess with an explicit target, never by the router:

```
bun dispatch.ts --squad <slug> | --judge-x | --agent-x --brief-file <dir>/evaluation-brief.md --exec \
  --project <projectId>-evl-<revisionId> --outputs-root <dir>/outputs --execution-mode=standard --max-revisions 0 \
  [--runtime <rt>] --max-budget <evaluation quota>
```

The mode is always `standard`: an evaluation does not open another Gauntlet, even with `NIRVANA_EXECUTION_MODE=gauntlet` in the environment. The project id is unique per revision (`<projectId>-evl-<revisionId>`), so the evaluator never resumes the producer's session or scaffold, and the cost observed in the audit belongs to that evaluation alone. The child's `--max-budget` is the evaluation quota computed in [Budget](#budget).

## What the evaluator writes

Exactly one file, `scorecard.json`, at its `output_path`: `<dir>/outputs/scorecard.json`, the absolute path given in the brief and in the request. Schema `nirvana.gauntlet-scorecard/v1alpha1`, validated with zod in strict mode (`evaluation-contract.ts`): unknown keys are rejected.

```json
{
  "schemaVersion": "nirvana.gauntlet-scorecard/v1alpha1",
  "verdict": "pass | revise | reject | indeterminate",
  "dimensions": [
    { "id": "<requirement id>", "score": 0.0, "confidence": 0.0, "blocking": true, "passed": false, "evidenceRefs": ["<verifiable reference>"] }
  ],
  "revisionRequests": [ { "requirementId": "<requirement id>", "evidenceRefs": ["<what is missing or wrong>"] } ],
  "regressions": ["<requirement id>"]
}
```

| Field | Rule |
|---|---|
| `schemaVersion` | Optional; when present, it must be the value above. |
| `verdict` | `pass` only with every dimension passed; a verdict other than `pass` requires at least one failed dimension. |
| `dimensions[]` | One per contract requirement, with `id` identical to the declared one; none extra, none missing, none repeated. `score` and `confidence` in `[0, 1]`. `blocking` equal to the contract. `passed` can be `true` only with `score` greater than or equal to the requirement's minimum score. |
| `revisionRequests[]` | Requirements to revise, always from the contract, with evidence. This is what the cutover hands to the producer in the "Defects to fix" section of the next revision. |
| `regressions[]` | Requirements that got worse than in the previous revision, when the evaluator has that information; otherwise `[]`. |
| `evidenceRefs[]` | Paths or verifiable references inside the candidate. |

## Validation and `indeterminate`

The adapter reads the file after the subprocess ends and applies validation. Any of these conditions produces an `indeterminate` scorecard: missing file, invalid JSON, schema violated, a dimension outside the contract, a requirement with no dimension, `blocking` different from the contract, a pass below the minimum score, a verdict inconsistent with the dimensions, `revisionRequests` or `regressions` naming requirements that do not exist, a subprocess timeout or an abort. The `indeterminate` scorecard has one dimension per requirement, all with `score: 0`, `confidence: 1`, `passed: false`, `blocking` as in the contract and `evidenceRefs: ["indeterminate: <reason>"]`. `revisionRequests` stays empty, because there is no causal defect to fix: the candidate was not judged.

The cutover (`agent-x-cutover.ts`) treats the `indeterminate` verdict as a stop: no revision is requested from the producer and the final gate does not run. The Run ends `withheld` with `reason: evaluation_indeterminate`, even when the controller stopped on its own (`no_progress` in `light`, for example). In `balanced` and `exhaustive`, where patience would allow a revision, the Gauntlet stops with `execution_failure` and the `evaluation_indeterminate` reservation. The decision is made from the persisted scorecards, so a resume after a crash reaches the same stop.

## Identity filled in by the adapter

The file carries no identity; the adapter fills in the `EvaluationScorecard` that the controller records:

| Field | Value |
|---|---|
| `evaluationId` | `evl_<revisionId>` |
| `candidateId`, `revisionId` | Those of the evaluated candidate. |
| `gauntletId` | The ids of the plan's gauntlets, joined by commas (`brief-conformance` in the default compiled plan). |
| `rubricVersion` | `gauntlet-evaluator/v1` |
| `evaluator` | The real target that executed (`squad:<slug>:<capabilityId>`, `agent-x:judge-x` or `agent-x:agent-x`), never the heuristic's nominal one. |
| `costUsd` | Sum of `agent_executed.cost_usd` in the harness audit for the evaluation's project id and the target discriminator (`squad_slug` for a squad, `employee: "judge-x"` for judge-x, `employee: "agent-x"` for agent-x), the same source the multi-target adapters use. With no record, zero. |
| `createdAt` | The moment of the evaluation. |

Each evaluation also emits `x_gauntlet_evaluation_completed` in the audit, with the Run's `trace_id`, `candidate_id`, `revision_id`, `evaluator`, `evaluation_project_id`, `evaluation_dir`, `verdict`, `cost_usd`, `exit_code` and, when indeterminate, `reason` (plus `reason_code: budget_exhausted` when the judge's quota ran out before the scorecard).

## judge-x, the engine's judge

`judge-x` is the evaluator every installation has with no variable, no squad and no install step (`skills/harness/lib/gauntlet/judge-x.ts`). It runs through the same headless driver and the same persona mechanism as `agent-x`, but it is a different identity.

**Identity.** The judge's `TargetRef` is `{ kind: "agent-x", slug: "judge-x" }`. The type (`run-kernel/types.ts`) used to fix `slug: "agent-x"`; the alternative was a new `kind`. The decision was to extend the slug, because independence between producer and evaluator is compared by `kind` and `slug` (`targetsAreIndependent`, `evaluator-registry.ts`): with its own slug the judge is independent of the agent-x producer, of every squad and of every business, and the kernel, Glance and the validators, which read only `kind`, keep accepting the value unchanged. A new `kind` would have touched every `kind` union in the engine (cascade, delivery pipeline, plan compiler, Glance server, execution runner, canary queue) for nothing. The judge is never a producer: `--judge-x` does not enter the cascade, does not open a nested Gauntlet and does not go through the content delivery gate.

**Persona.** Seven files, one per runtime, `skills/_shared/agents/judge-x.<runtime>.md` (claude-code, codex, antigravity, grok, kimi, pi, muse-code; the Muse Code one arrived in 0.19.17), with the same structure as the agent-x personas and covered by the `check-scope-guard` gate. The persona is short and closed: it reads the evaluation brief, the contract and the candidate; it may run the candidate's own tests and use a browser when the environment has one (to observe real behavior, never to produce or edit); it writes a single `scorecard.json` at `output_path`, with evidence by file, excerpt or observed run, a conservative score, `indeterminate` when it cannot judge, and the scope guard. No squad recruiting, no `nrv`, no rollover. Resolution is strict: the runtime's `judge-x.<flavor>.md`, never another runtime's persona; a runtime with no persona (`qwen-code`, `opencode`) has no judge.

**Lean prompt.** The judge's prompt is the persona plus the evaluation brief, with the dispatch block (trace, `output_path`, `scorecard_path`) and the scope guard. No autonomous directive, no squad catalog, no runtime rules, no routing. Measured on the evaluation brief from the 2026-08-26 smoke (Café Solar, an evaluation brief of 3,012 characters), with tokens approximated as characters/4:

| First turn assembled by the engine | Characters | Approximate tokens |
|---|---|---|
| `agent-x` as evaluator: persona (6,099) + dispatch block + brief + `AUTONOMOUS_DIRECTIVE` (5,875) | ~15,500 | ~3,900 |
| `judge-x`: persona (~3,600) + dispatch block + brief | ~7,000 | ~1,750 |

What surrounds the brief drops from ~12,500 to ~4,000 characters (a third); the whole turn drops by half. The ~55 thousand tokens observed in the smoke's child include what Claude Code itself loads (system prompt, tools, the project's and the user's `CLAUDE.md`, skill index), equal for both and outside what the engine assembles. The `judge-x.test.ts` test pins both ratios.

**Execution.** The adapter dispatches `dispatch.ts --judge-x --brief-file <dir>/evaluation-brief.md --exec --project <projectId>-evl-<revisionId> --outputs-root <dir>/outputs --execution-mode=standard --max-revisions 0 --max-budget <quota>`. The child reads `evaluation-request.json` next to the outputs root (without it, exit 4: the judge does not accept a free-form brief), runs the persona through the driver with `--max-budget-usd` equal to the quota, and validates its own `scorecard.json` against the request's requirements. The child's canonical Run (target `agent-x:judge-x`) ends `completed` only if the scorecard exists and validates; otherwise `withheld`, with `verify_failed` and the reason. A quota overrun (`claude` returns the `error_max_budget_usd` subtype) becomes `budget_exhausted` in the child's stderr, in `agent_exec_failed` and in the `indeterminate` scorecard the adapter builds, never an anonymous "error verdict". The child's audit records `x_dispatch_judge_x` (runtime, persona, prompt size, quota) and `agent_executed { employee: "judge-x" }`.

## Target selection

The function shared by the three canaries (`gauntletEvaluatorFor` in `dispatch.ts`, on top of `evaluator-selection.ts`) decides the evaluator before any producer, in this order:

1. `NIRVANA_GAUNTLET_EVALUATOR`, when set, is honored or refused, never reinterpreted. Accepted forms: `squad:<slug>[:<capabilityId>]`, `judge-x`, `agent-x` and `heuristic`. A squad must be in the installed registry (`.squads-registry.json`, maintained by `nrv index`); with no explicit capability, it uses `quality.specification_conformance` when the squad declares it, otherwise the first declared capability. `agent-x` is accepted only when the producer is not agent-x. An unreadable value, a squad not installed, a capability not declared, a target not independent of the producer or `judge-x` with no persona for the runtime end the dispatch with exit 4 and the explanation, before the producer.
2. Without the variable, the installed registry is scanned for squads that declare exactly the `quality.specification_conformance` capability and are independent of the producer. The rule is the exact id, not a domain: the library's `qa` domain squads (`data-quality-guardian`, `code-review`, `automated-code-review-squad`) judge datasets, TypeScript code or PRs, not an arbitrary deliverable against its brief. Anyone who wants their own judge creates a squad with that capability in their own library, and selection prefers it over judge-x. Among those that qualify, the winner is **ranked** (Squad Protocol v6 §30), not the first in alphabetical order:

   | Key | Order | Source |
   |---|---|---|
   | `fidelity.status` | `validated` > `experimental` > `drifted`; `retired` does not compete | `capabilities[].fidelity.status`, `experimental` when absent |
   | `evaluator.max_cost_usd` | ascending; no `evaluator` block ranks behind those that declare one | `capabilities[].evaluator.max_cost_usd` |
   | slug | alphabetical | squad name |

   A library that declares nothing from v6 has only the third key, so the answer stays the alphabetical one from before. The chosen row travels in the selection (`ranking`) and is what `nrv doctor` prints as the reason. The winner's `max_cost_usd` also caps the evaluation's spending: the subprocess's `--max-budget` is the **smaller** of the plan's share and the declared ceiling.
3. Otherwise, `judge-x`, for any producer: agent-x, squad or business.
4. Otherwise, nothing. With no judge persona for the runtime, or with its CLI off the PATH, the selection is `unavailable`: the dispatch records `x_gauntlet_evaluator_unavailable`, explains, ends with exit 4 before any producer and transitions the Run (created there, or adopted through `--run-id`) to `rolled_back` with `reason: evaluator_unavailable`, the same design as `runtime_incompatible`.

The offline heuristic is never a rung: only `NIRVANA_GAUNTLET_EVALUATOR=heuristic` selects it, and that choice records `x_gauntlet_evaluator_heuristic_opt_in`. Each skipped rung emits `x_gauntlet_evaluator_fallback { from, reason }` (`unset`, `registry_no_match`, `judge_unavailable` with `detail`); the final choice emits `x_gauntlet_evaluator_selected { evaluator, source, target, producer, evaluation_share, evaluation_floor_usd }`, with `source` in `env`, `registry` or `default`. `nrv doctor` shows, on the `gauntlet: evaluator` line, what this same selection would choose today and why, without running anything.

## Budget

`gauntletRoundBudget(plan, maxBudgetUsd, evaluationShare)` divides the plan's ceiling by rounds and candidates: a candidate's share is `maxCostUsd / (candidates × rounds)`, and `--max-budget` can only lower it. With a real evaluator, the share is split between producer and evaluation: the evaluation gets the larger of 25% of the share (`GAUNTLET_EVALUATION_SHARE`) and the absolute floor `GAUNTLET_EVALUATION_FLOOR_USD = USD 1.50`, and the producer gets the rest. The evaluation quota is the evaluator subprocess's `--max-budget`; the rest is the producer's. The round reservation that `beginRound` records is still share times number of candidates, capped at the plan's ceiling, so the evaluation is already inside it and the ceiling still holds.

The floor comes from measurement: a judgment from the evaluation brief cost USD 0.74 to 0.93 over three turns, and the agent-x evaluator in the first smoke died at USD 0.82 on its first turn under the USD 0.625 that 25% of the `light` share (USD 5 / 2 rounds = USD 2.50) allowed. That is why the `light` profile went from USD 5 to USD 8: a USD 4 share per candidate, USD 1.50 for the judge and USD 2.50 for the producer (the smoke's candidate cost USD 1.65). The math per profile, without `--max-budget`:

| Profile | Ceiling | Candidates × rounds | Share | Judge | Producer |
|---|---|---|---|---|---|
| `light` | USD 8 | 1 × 2 | USD 4.00 | USD 1.50 (floor) | USD 2.50 |
| `balanced` | USD 25 | 3 × 4 | USD 2.08 | USD 1.50 (floor) | USD 0.58 |
| `exhaustive` | USD 100 | 5 × 6 | USD 3.33 | USD 1.50 (floor) | USD 1.83 |

When the share cannot fit both producer and the judge's floor (the producer's remainder is zero or negative, for example `light` with `--max-budget 1.5`), the Gauntlet does not start: `x_gauntlet_budget_insufficient` with the math, the Run `rolled_back` with `reason: max_cost` before any producer and exit 1, instead of overrunning mid-round. With the heuristic, the evaluation share is zero and nothing changes.

## Evidence: heuristic versus agentic judge

Experiment from 2026-08-26, same brief (Café Solar), four candidates, evaluation from the contract brief through `claude -p` (3 turns, USD 0.74 to 0.93, 39 to 64 s each) against the offline heuristic (`quality-gate.ts --offline` per file):

| Candidate | Truth | Heuristic | Agentic judge |
|---|---|---|---|
| A, real, on brief | good | 2/2 | `pass` 0.92 |
| B, on brief, incomplete, in English | revise | 0/2 | `revise` 0.25, three defects by line |
| C, a poem | reject | 0/2 | `reject` 0.05 |
| D, structured copy for another product | reject | 1/2 (`copy.md` passed) | `revise` 0.15, "an entirely different product" |

The heuristic cannot tell B from C and passes D's main file; the judge got all four right with verifiable evidence. That is the justification for the `required` policy.

## Timeout and abort

The cutover is synchronous, so the subprocess runs with `spawnSync`. The default timeout of an evaluation is the plan's `budget.maxDurationSeconds`; the dispatch's `--timeout` overrides it. The timeout kills the child and the evaluation becomes `indeterminate` with the reason. An `AbortSignal` is observed at the boundaries a synchronous caller can see: already aborted before the spawn, nothing runs; aborted during, the result is discarded as `indeterminate`.

## Smoke with a real evaluator

With no variable, judge-x judges; `--max-budget 4` leaves the `light` share at USD 4 (USD 1.50 for the judge, USD 2.50 for the producer). Squad producer:

```bash
unset NIRVANA_GAUNTLET_EVALUATOR
nrv dispatch --squad <producer-squad> --brief-file brief.md --exec --project smoke-judge-squad \
  --execution-mode=gauntlet --gauntlet-intensity=light --runtime claude-code --max-budget 4
```

Agent-x producer, judged by judge-x (agent-x does not evaluate agent-x; judge-x is a different identity):

```bash
unset NIRVANA_GAUNTLET_EVALUATOR
nrv dispatch --agent-x --brief-file brief.md --exec --project smoke-judge-agent-x \
  --execution-mode=gauntlet --gauntlet-intensity=light --runtime claude-code --max-budget 4
```

For a Business, add `NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST=<slug>` and use `nrv dispatch <slug> ...`; for your own judge, `NIRVANA_GAUNTLET_EVALUATOR=squad:<slug>[:<capabilityId>]` with the squad installed and indexed. The proof lives in three places: `outputs/<project>/.nirvana/gauntlet/run_<project>/evaluations/<revisionId>/` (brief and request; the scorecard in `outputs/`), the Run's kernel (`gauntlet.evaluation_recorded` with the real `evaluator` and the observed `costUsd`) and the audit (`x_gauntlet_evaluator_selected`, `x_dispatch_judge_x` in the `<project>-evl-<revisionId>` project, `x_gauntlet_evaluation_completed`). In the tests, `NIRVANA_DISPATCH_SCRIPT` points the adapter at a fake dispatch that writes the scorecard (`tests/helpers/fake-dispatch.ts`, knobs `FAKE_DISPATCH_SCORECARD` and `FAKE_DISPATCH_SCORECARD_FOR`), and the real `dispatch.ts --judge-x` runs on top of a fake `claude` (`judge-x-dispatch.e2e.test.ts`, `gauntlet-evaluator-dispatch.e2e.test.ts`).

## Limits

- One scorecard per evaluation covers every contract requirement; there is no scorecard per gauntlet and no arbitration among several evaluators.
- Observed cost depends on the `agent_executed` that each dispatch path records; an evaluator whose path does not record the event shows up with zero cost.
- Candidate isolation is by instruction and by a separate directory, not by a read-only file system.
- `GAUNTLET_EVALUATION_SHARE` and `GAUNTLET_EVALUATION_FLOOR_USD` are constants; the `estimated_cost_usd` a squad declares does not enter the estimate yet. `evaluator.max_cost_usd` does: it caps the evaluation's `--max-budget`, never raises it.
- The `error_max_budget_usd` subtype belongs to `claude`; the other runtimes have no spending ceiling in the CLI (`runHeadless` warns), so a judge overrun shows up as a missing scorecard, without the `budget_exhausted` name.
- The engine does not materialize an evaluator squad in `~/squads`: the registries start empty by design and `~/squads` is the user's layer. judge-x covers every machine; your own judge is a squad in the user's library with `quality.specification_conformance`.
