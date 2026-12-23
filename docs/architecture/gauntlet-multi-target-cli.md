# Multi-target command

## Status

`nrv multi-target plan|run|status` is the public entry point of the multi-target engine. The command reads a plan declared in a file, compiles the manifest, the Gauntlet policy and the aggregate reservation, and executes the result with `coordinateMultiTargetPlan` over the Run Kernel ports and the per-subprocess dispatch adapters. The implementation is in `skills/harness/scripts/multi-target.ts`; the alias is `nrv mt`.

No existing dispatch route changes. Each node still runs `scripts/dispatch.ts` as a subprocess, with the same exit codes, artifacts, audit and canaries. The prose protocol in `references/04-multi-target.md` remains the default path in interactive runtimes; the command covers headless execution, runtimes whose only delegation primitive is the shell, and resuming after a crash.

## Plan file

Schema `nirvana.multi-target-plan/v1alpha1`, in JSON, by convention at `.nirvana/plans/<trace_id>.json`:

```json
{
  "schemaVersion": "nirvana.multi-target-plan/v1alpha1",
  "projectId": "proj-launch",
  "brief": "# Full brief\n...",
  "briefs": { "business-a": "Deliver part A.", "squad-c": "Build C from A and B." },
  "graph": { "nodes": [], "edges": [] },
  "policy": { "scope": "each-target-and-final", "intensity": "light", "synthesisNodeId": "final-output", "limits": { "maxCostUsd": 10 } },
  "runtime": "claude-code",
  "budgetUsd": { "business-a": 3 }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `schemaVersion` | yes | the literal `nirvana.multi-target-plan/v1alpha1` |
| `projectId` | no | trace id; `--project` wins, and with neither the file name without extension applies |
| `brief` | yes | the content of `brief-enriched.md`, read by every target |
| `briefs` | yes | sub-brief per node; every `company`, `squad` or `agent` node needs one; `deliverable` is optional |
| `graph` | yes | `DependencyGraph` with `company`, `squad`, `agent`, `deliverable` and `brief` nodes |
| `policy` | no | `MultiTargetGauntletPolicy`, passed to the compiler without reinterpretation |
| `runtime` | no | the runtime passed to each subprocess; `--runtime` wins |
| `budgetUsd` | no | per-node ceiling in USD, combined with the reservation grant (the smaller applies) |

Validation is strict (`zod`): an unknown key, a node type outside the list, a missing sub-brief for an executable node, a `briefs` or `budgetUsd` key with no matching node. Cycles, references and invalid policy limits come from the compiler in the same format, and a rejected reservation also invalidates the plan. Each problem is printed as `path: message` and the command ends with exit 4.

### The `agent` node

A role with no specialized squad (the copy for a launch, between the research squad and the design squad) enters the plan as an `agent` node. The `id` is the role's name, a free slug that does not need to exist in any registry. The node is briefed, depends and produces (`briefs`, `depends_on`, `yields`) like a squad; it compiles to `target: "agent/<id>"`, `outputs_path: "agents/<id>/outputs/"` and an `agent-x` type decision; it enters every policy scope, `criticalTargetIds`, `targets` and the aggregate reservation like a squad ([policy](gauntlet-multi-target-policy.md)); and it runs as `dispatch.ts --agent-x` with the node's sub-brief, required as for squads ([adapters](gauntlet-multi-target-adapters.md)). The synthesis is still the `deliverable` node.

```json
{
  "schemaVersion": "nirvana.multi-target-plan/v1alpha1",
  "brief": "# Brief\n\nLaunch the thing; the copy has no squad.\n",
  "briefs": {
    "squad-research": "Research the market.",
    "role-copywriter": "Write the launch copy from the research.",
    "squad-design": "Design the landing page around the copy.",
    "final-output": "Assemble the launch kit."
  },
  "graph": {
    "nodes": [
      { "id": "brief-main", "type": "brief" },
      { "id": "squad-research", "type": "squad" },
      { "id": "role-copywriter", "type": "agent" },
      { "id": "squad-design", "type": "squad" },
      { "id": "final-output", "type": "deliverable" }
    ],
    "edges": [
      { "id": "brief-research", "source": "brief-main", "target": "squad-research", "type": "briefs" },
      { "id": "copy-after-research", "source": "role-copywriter", "target": "squad-research", "type": "depends_on" },
      { "id": "design-after-copy", "source": "squad-design", "target": "role-copywriter", "type": "depends_on" },
      { "id": "final", "source": "squad-design", "target": "final-output", "type": "yields" }
    ]
  },
  "policy": {
    "scope": "each-target-and-final", "intensity": "light", "synthesisNodeId": "final-output", "limits": { "maxCostUsd": 10 },
    "targets": { "squad-research": { "mode": "standard" }, "role-copywriter": { "limits": { "maxCostUsd": 2 } }, "squad-design": { "mode": "standard" } }
  },
  "budgetUsd": { "role-copywriter": 1.5 }
}
```

The waves are `brief-main`, `squad-research`, `role-copywriter`, `squad-design` and `final-output`, one at a time. The `DISPATCH-INSTRUCTION.md` in `agents/role-copywriter/` presents the executor as agent-x in the `role-copywriter` role, points at the `_SUMMARY.md` in `squads/squad-research/outputs/` and names `squad-design` as consumer. This is the plan that `skills/harness/tests/multi-target-cli.test.ts` runs end to end with the fake dispatch.

### Synthesis limits

The synthesis (the `deliverable` node in `synthesisNodeId`) asks the aggregate reservation for `min(ceiling, own limit)`; with no limit of its own it asks for the whole ceiling and leaves the other Gauntlet targets at the floor. `policy.synthesis` declares intensity and limits for the synthesis alone, and `policy.targets[<synthesisNodeId>]` is an alias with the same meaning, without `mode`, because the synthesis's mode belongs to the scope ([policy](gauntlet-multi-target-policy.md)). A plan with a USD 32 ceiling, a squad limited to USD 20 and a synthesis limited to USD 10:

```json
"policy": {
  "scope": "each-target-and-final",
  "intensity": "light",
  "synthesisNodeId": "final-output",
  "limits": { "maxCostUsd": 32 },
  "synthesis": { "limits": { "maxCostUsd": 10 } },
  "targets": {
    "visual-brief": { "mode": "standard" },
    "landing-page-nirvana": { "limits": { "maxCostUsd": 20 } }
  }
}
```

`nrv multi-target plan` prints the allocation: `landing-page-nirvana` in wave 2 with USD 20 requested and granted, `final-output` in wave 3 with USD 10 requested and granted, USD 2 left. Without `synthesis`, the same plan grants USD 31 to the synthesis and USD 1 to the squad.

## Commands

### `plan <file> [--project <id>]`

Compiles and prints waves, per-node decisions, reservation allocations and the digests of the plan and the reservation. Writes `manifest.json` and `brief-enriched.md` to `<projectRoot>/outputs/<projectId>/`, the outputs folder every run of the project uses and emits `x_multi_target_plan_compiled`. Executes nothing. Exit 0, or 4 for an invalid plan or a rejected reservation.

### The plain shape

A file with `parts` and no engine schema (or `schemaVersion: "nirvana.work-plan/v1"`) is converted first by `lib/work-plan.ts`: one `company`, `squad` or `agent` node per part, `briefs` edges from `brief-main` to the parts that wait for nothing, a `depends_on` edge per id under `after`, and the part's options in the node's `payload` (`slug`, `runtime`, `model`, `skills`, `skills_mode`, `intake`, `ask_person`, `safe`). `work` becomes the project id, as a slug. A part's `brief_file` is read from the plan file's folder. A plain brief becomes the part of a six-section brief carrying the whole request; a brief written in a template (three or more `## ` sections, or the slim template's `Goal:` and `Done when:`) goes as written. Every problem is reported at once with its path (`/parts/2/after/0: no part is called nobody`), a circle of parts waiting for each other included, and nothing is written.

### `run <file> [--project <id>] [--runtime <rt>] [--owner <id>] [--retry-failed] [--detach] [--json]`

Does everything `plan` does and then:

1. opens `<projectRoot>/.nirvana/run-kernel.sqlite`, the same kernel Glance reads (`NIRVANA_PROJECT_ROOT`, otherwise the current directory);
2. finds the most recent Run in the plan's chain (`run_mt_<projectId>`, then `run_mt_<projectId>_r2`, `_r3`, while they exist) or creates the first one with `target: { kind: "agent-x", slug: "agent-x" }`, `planId: plan_<runId>` and `policySnapshotRef: snapshot_<plan digest prefix>`, under an idempotency key;
3. transitions `prepared → running` before the first wave;
4. runs the coordinator with `createRunKernelMultiTargetPorts` and `createDispatchMultiTargetAdapters`; each node runs under its own canonical Run, `run_<projectId>_<node>_a<attempt>`, in the same kernel ([adapters](gauntlet-multi-target-adapters.md));
5. transitions `running → verifying → completed|withheld|failed` according to the coordinator's terminal state.

`--owner` identifies the owner of the per-node leases; the default is `hostname:pid`. `--json` prints only `{ projectId, runId, run, projection, exitCode }` to stdout.

`--detach` runs the same command as a job (`startDetachedJob`, command `multi-target run <file> …`, project `<projectId>`) and prints its id at once (`--json`: `{ job_id, project_id, log_file }`); `nrv job wait <id>` waits for it and exits as `run` would. A second `--detach` of the same plan while its job runs is refused with exit 4, naming that job. The plan's job records its own end and the plan's cost, and each node is a job of its own beside it.

`nrv job cancel` on the plan's job (or SIGTERM/SIGINT to `run`) stops the plan and the parts at work, which are cancelled with it (`cancelJobsOfPids`) rather than read as lost. Before it exits (code 130), `run` saves a last snapshot (`stoppedSnapshot`: parts at work `failed`, "stopped with the plan"; parts not started `skipped`, "the plan was cancelled"), moves the Run to `cancelled` (`failed` when it was being judged, which cannot pass through `cancelling`) and writes the account with `state: "cancelled"`. `--retry-failed` goes on from there.

Parts run at most `multi_target.max_parallel` at once (3 by default, `NIRVANA_MULTI_TARGET_MAX_PARALLEL`), and past the first one more starts only while `lib/machine-room.ts` finds room; while it holds, `run` prints why and emits `x_multi_target_held` once per reason. `multi_target.machine_check: false` (`NIRVANA_MULTI_TARGET_MACHINE_CHECK=0`) leaves the computer out of it: only `max_parallel` limits the parts.

A run of the plan may have a cost limit in USD: `--max-cost <usd>`, else the plan's `max_cost_usd` (`maxCostUsd` in the engine's shape), else `multi_target.max_cost_usd` when above 0 (`NIRVANA_MULTI_TARGET_MAX_COST_USD`). Once what the parts of this run reported reaches it, no other part starts, the ones under way finish, and each part is given what is left as its `--max-budget`. The parts that did not start are skipped with the limit as their reason, the plan ends withheld (exit 2), and `_STATUS.json` carries `stop_reason: "cost_limit"` and `cost_limit_usd`. `--retry-failed`, with a higher `--max-cost` when needed, goes on with them; the limit counts each run from zero. A plan started as a job records its limit in the job (`cost_limit_usd`). A part whose cost was not observed counts as zero, so the limit is only as good as what the parts report.

A part that stops on a spent quota exits 75 and leaves `state: "quota_wait"` and `quota_reset_at` in its own `_STATUS.json`. A plan that failed with such a part writes `stop_reason: "quota"` and the latest of those resets as `quota_reset_at` in its `_STATUS.json` (never over a cost limit stop), names the reset as that part's reason and says in `_SUMMARY.md` that it can go on with `--retry-failed` after it. The engine registers no timer: whoever follows the plan (the desktop app, a person, a schedule) goes on at that time. Each part's ledger row carries `meta.plan_node`, and a supervisor sweep leaves a part stopped on a quota to its plan, also after the reset, so it never runs beside the plan's next attempt or against a person who said the plan waits.

The `run` summary shows the reported cost per node; a node that ran without leaving a cost event in the audit shows `cost not observed`, and the footer lists those nodes. Their real cost is unknown, not zero: the Gauntlet budget guard was blind for that node. A `run` that ends `failed` or `withheld` prints the resume command.

#### `--retry-failed`

Reopens a plan whose most recent Run ended `failed`, `withheld` or `cancelled`, once the cause is fixed (an invalid manifest, a runtime off the PATH, a missing credential). Without the flag, behavior is as before: a terminal Run returns the result without executing anything.

What the retry does, in this order:

1. refuses with exit 4 when the plan never ran, when the most recent Run is not terminal (repeat `run` without the flag to resume after a crash), when it is terminal but neither `failed` nor `withheld`, or when the plan or the reservation changed since the Run (the Run's `policySnapshotRef` and the digests recorded in the coordinator snapshot must match the current file; restore the original file or use another `--project`);
2. reads the last coordinator snapshot of the previous Run and derives the retry snapshot (`retryMultiTargetSnapshot`): `delivered` nodes stay as they are, with outputs and markers intact; `failed`, `withheld`, `skipped` and `stalled` go back to `pending`; the plan state goes back to `ready`, `attempt` is incremented and `version` is the previous snapshot's plus one;
3. creates a new canonical Run, `run_mt_<projectId>_r<attempt>`, with `parentRunId` pointing at the previous Run and the same `policySnapshotRef`, freezes its `runtime.selection_snapshot` as in any new Run and transitions `prepared → running`;
4. records `multi_target.plan_retried { previousRunId, resetNodes }` and the retry snapshot in the new Run's journal, and emits `x_multi_target_plan_retried` in the audit;
5. runs the coordinator: it loads the snapshot, skips delivered nodes and runs only those back in `pending`, with idempotency keys that carry the attempt (`multi-target:<digest>:<node>:attempt-<n>`), so the `.multi-target-result.json` marker of the failed attempt never answers for the new one; each re-executed node gets a new canonical Run, `run_<projectId>_<node>_a<n>`, and delivered nodes keep the Run of the attempt in which they were delivered.

Why a new Run, and not the same one: the Run state machine (`lib/run-kernel/lifecycle.ts`) has no transition out of any terminal state; `failed`, `withheld`, `completed`, `rolled_back`, `cancelled` and `abandoned` have an empty transition list, and `assertTransition` refuses `failed → running`. Reopening the same Run would require changing the state machine, and a Run that is sometimes terminal and sometimes not would break Glance, recovery after a restart and every reader that trusts `TERMINAL_RUN_STATES`. The new Run chained by `parentRunId` (a field `RunProjection` already had) preserves history: the previous Run stays `failed` with its journal, and the new one starts from the inherited snapshot. `run` and `status` by plan file always resolve the most recent Run in the chain; `status <runId>` reads a specific Run.

The observed cost of a resumed node sums what the audit has for that trace and target, across every attempt: a node that spent USD 0.25 before failing and USD 0.25 on the retry reports USD 0.50. Nodes delivered in snapshots recorded before the `costObserved` field existed, with zero cost, become `costObserved: false` on the retry: they ran and nothing was found.

An example. The plan `.nirvana/plans/smoke-cafe-solar.json` had the `nirvana-pesquisa-mercado` node delivered and the `high-conversion-copy` node failed because of an invalid squad manifest. With the manifest fixed:

```bash
nrv multi-target run .nirvana/plans/smoke-cafe-solar.json --retry-failed
```

creates `run_mt_smoke-cafe-solar_r2`, keeps `nirvana-pesquisa-mercado` and runs only `high-conversion-copy` and `final-output`.

That retry is what exposed the id collision: `high-conversion-copy` was delivered, and `final-output` (synthesis, Gauntlet `light`) failed with `[run-ledger] recordSession: run 'run_smoke-cafe-solar' not found` followed by `illegal transition completed -> completed`, because all three nodes derived the same `run_smoke-cafe-solar` from `--project` and wave 1 had already completed it. With the id per node and attempt, `nrv multi-target run .nirvana/plans/smoke-cafe-solar.json --retry-failed` creates `run_mt_smoke-cafe-solar_r3`, keeps waves 1 and 2 and runs only `final-output`, under `run_smoke-cafe-solar_final-output_a3`. The CLI test reproduces the chain with the fake dispatch: a `standard` squad in wave 1, the `gauntlet` synthesis in wave 2, two attempts in which the synthesis fails and a third that creates `_r3` and runs a single node.

### `status <file|runId> [--project <id>] [--json]`

Reads the Run and `projectMultiTargetRun` without side effects: Run state, plan state, current wave, cost and each node with its target kind (`business`, `squad`, `agent-x`, `synthesis`, `support`), mode, state, granted and reported cost, reason and blockers. By plan file, the Run shown is the most recent in the chain; a reopened Run prints `reopened from <parentRunId>` and `attempt <n>`. A node whose cost was not observed carries the note `cost not observed`. With a `runId` instead of a file, `--project` is required. With no kernel in the project or no Run, exit 1.

## Exit codes

| Exit | `run` | `plan` | `status` |
| --- | --- | --- | --- |
| 0 | plan `delivered`, Run `completed` | compiled | Run found |
| 1 | plan `failed`, coordinator or kernel error | | kernel or Run missing |
| 2 | plan `withheld` | | |
| 4 | invalid plan, engine off, existing Run with another plan, `--retry-failed` refused (nothing to reopen, Run not terminal or not `failed`/`withheld`/`cancelled`, plan or reservation changed) | invalid plan | invalid plan or `--project` missing |

## Kill switch

`run` executes with no environment variable. `NIRVANA_MULTI_TARGET_KILL_SWITCH=1` (or `true`, `on`) turns the engine off; `NIRVANA_MULTI_TARGET_ENGINE=0` (or `false`, `off`) also turns it off, for those who already set the early-release flag that way, and `NIRVANA_MULTI_TARGET_ENGINE=1` is still accepted with no effect. When off, the command names the variable and the value on stderr, records `x_multi_target_disabled` in the audit and ends with exit 4, without opening the kernel or writing the workspace. `plan` and `status` always work.

| Environment | `run` |
| --- | --- |
| no variable | executes |
| `NIRVANA_MULTI_TARGET_KILL_SWITCH=1`, `true` or `on` | exit 4, even with `NIRVANA_MULTI_TARGET_ENGINE=1` |
| `NIRVANA_MULTI_TARGET_ENGINE=0`, `false` or `off` | exit 4 |
| `NIRVANA_MULTI_TARGET_ENGINE=1` | executes; accepted for compatibility, no effect |

For tests, `NIRVANA_DISPATCH_SCRIPT` points the adapters at another dispatch script; the variable is honored only when set.

## Audit

The command writes to the legacy audit (`lib/audit.js`) with `trace_id` and `project_id` equal to `projectId`:

| Event | When | Payload |
| --- | --- | --- |
| `x_multi_target_disabled` | `run` refused by the kill switch | `plan_file`, `variable`, `value`, exit |
| `x_multi_target_plan_compiled` | `plan` and `run` | digests, waves, node count, workspace |
| `x_multi_target_run_started` | `run` | `run_id`, owner, runtime, `resumed`, `retried_from` (the previous Run on a retry, otherwise `null`) |
| `x_multi_target_plan_retried` | `run --retry-failed` | `run_id`, `previous_run_id`, `reset_nodes`, `attempt`, `snapshot_version` |
| `x_multi_target_node_terminal` | per terminal node | node, wave, target kind (`target_kind`; `null` in snapshots older than the field), mode, state, reported and granted cost, `cost_observed` (`false` when the adapter found no cost event; `null` for support nodes), reason, blockers |
| `x_multi_target_cost_unobserved` | per node that ran without a cost event | node, wave, mode, state, the `logs_dir` the coordinator read |
| `x_multi_target_terminal` | end of `run` | plan state, Run state, total cost, `cost_unobserved_nodes`, reason, exit |
| `x_multi_target_held` | a part held back for want of room | `run_id`, parts running, reason, free memory percent, load per core |
| `x_multi_target_detached` | `run --detach` | `job_id`, `plan_file` |

Each node's subprocesses keep emitting their own legacy chain (`dispatch_business`, `dispatch_squad`, `dispatch_agent_x`, `gate_passed`, `delivered`) in the same log: the adapters pass `HARNESS_LOGS_DIR` to the child pointing at the directory the coordinator reads, so each node's `agent_executed` arrives where the cost is summed ([adapters](gauntlet-multi-target-adapters.md)). A node that finds an already terminal Run under the `--run-id` it received records `x_run_id_collision` and exits with 1 before the producer ([Run Kernel operations](run-kernel-operations.md)). The canonical journal (`multi_target.*`, `run.transitioned`), the plan's Run and each node's Run live in the same kernel and show up in Glance.

## Resume

Repeating `run` with the same plan resumes. The coordinator loads the last snapshot from the kernel and reapplies later events; terminal nodes do not run again, and the adapter's `.multi-target-result.json` marker prevents a second spawn for the same idempotency key. A terminal Run returns the result without executing anything; if it ended `failed` or `withheld`, the command points to `--retry-failed`.

A node runs as a job of its own and goes on when the plan's process dies. A resumed plan with the same idempotency key waits on that job, or takes its outcome when it already ended, and never starts the node a second time. A node that was `running` at the time of the crash is resubmitted only when the lease still belongs to the same owner and is within its deadline (30 s by default, renewed while the adapter runs). So to resume right after a crash, repeat the command with the same `--owner`. An expired lease, or one held by another owner, marks the node `stalled` and the plan `failed`, with no automatic takeover; `--retry-failed` reopens that plan and runs the `stalled` node again, along with whatever depended on it.

A different plan under the same `projectId` is refused with exit 4, because the existing Run points at another `policySnapshotRef`. This applies to the retry too: it only reopens the plan that originated the Run.

## Explicit selection in the dispatch

`dispatch.ts` accepts `--business <slug>`, `--squad <slug>` and `--agent-x`, mutually exclusive with each other and with `--auto`. `--business` is equivalent to the positional argument; `--squad` fills `explicitTarget` in `resolveDispatchPlan` and follows the squad-only route; `--agent-x` goes straight to the agent-x branch. None of them consults the router. The adapters use these flags, so no node pays an LLM call to be selected. Without the flags, the dispatch behaves exactly as before.

## Limitations

- The `manifest.json` written to the workspace is the compiled manifest, with every phase `pending`; the live state is in the kernel and in `status`.
- Glance's `/api/v1/runs/:run/multi-target` endpoint validates `project_id` with a `prj_` or `proj-` prefix; a trace id outside that pattern shows up only through `status`.
- Resuming a running node depends on owner and lease; there is no human recovery and no joint cancellation.
- `--retry-failed` re-executes a `withheld` node with the same sub-brief; it pays again for that node, and the withheld outputs are overwritten by the new execution.
- Interrupting the command does not end the dispatch subprocesses in flight; the lease expires and the next `run` marks the node `stalled`.
- An `agent` node in `gauntlet` mode is judged like any agent-x producer: the evaluator must be independent (`evaluator-registry.ts`), so with no installed squad declaring `quality.specification_conformance` the round falls back to the heuristic, audited in `x_gauntlet_evaluator_fallback`. An independent `judge-x` is a separate cut.
