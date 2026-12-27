# Dispatch adapters for multi-target

## Status

`createDispatchMultiTargetAdapters` returns the `standard` and `gauntlet` adapters that `MultiTargetCoordinatorPorts` expects. Each node runs `skills/harness/scripts/dispatch.ts` as a job of its own (`jobSpawn`: `startDetachedJob`, then `waitJob`), so exit codes, artifacts, audit, session files and canaries of the legacy path still hold unchanged, and the node shows in `nrv job list` and in an app that lists jobs. The job outlives the plan's process: its id is noted in `<node dir>/.multi-target-job.json` with the idempotency key, and a resumed plan with the same key waits on that job, or takes its outcome when it ended, instead of starting the node again. The factory is consumed by `nrv multi-target run` ([Multi-target command](gauntlet-multi-target-cli.md)) and by the tests.

## Factory input

- `projectRoot`: the directory where the subprocess runs (`cwd`).
- `projectId`: the plan's trace. Each node runs as `--project <projectId>-<nodeId>` (`partProjectId`), so it is told, revised and stopped alone and its cost is read under its own trace, and as `--part-of <projectId>`, which keeps the nodes one work judged once.
- `nodeOptions`: per node, from the plan node's `payload`: `slug` (who does the node when its id is not the slug, so one business may do several nodes), `runtime`, `model`, `skills`, `skillsMode`, `intake`, `askPerson` and `safe`, passed to the dispatch as its own flags.
- `workspaceRoot`: defaults to `<projectRoot>/outputs/<projectId>` (`planWorkspace`), beside the parts' own runs and the judgment of the whole; a plan an engine before 0.19.50 began keeps `<projectRoot>/.nirvana/outputs/<projectId>` while that folder holds its `manifest.json` and the new one does not, the layout in `references/04-multi-target.md`.
- `plan`: the already compiled `CompiledMultiTargetPlan`; it supplies phases, dependencies and consumers.
- `nodeBriefs`: the sub-brief text per node. A business, squad or agent node without a sub-brief fails without a spawn; the synthesis gets a default text.
- `runtime`, `dispatchScriptPath`, `env`, `spawn` and `budgetUsd` are optional and injectable.

## On-disk layout per node

The node's directory comes from the manifest's `outputs_path` under `workspaceRoot` (`businesses/<slug>/`, `squads/<slug>/`, `agents/<id>/`, `deliverables/<id>/`). Before the spawn, the adapter writes:

- `DISPATCH-INSTRUCTION.md`, following the harness template: the target's identity (in an `agent` node, agent-x in the role named by the node id, which no squad covers), a pointer to `brief-enriched.md`, the deliverable, the absolute path and the account (its worker's final answer, from its `_STATUS.json`) of each delivered upstream, downstream phases and the output path;
- `dispatch-brief.md`, the brief handed to the dispatch through `--brief-file`, with the sub-brief and the pointer to the instruction;
- `outputs/`, the destination of `--outputs-root`.

`support` upstreams, such as the brief, are left out of the upstream list because they deliver no work.

The dispatch's legacy scaffold (agent-prompt, session.json, handoffs) stays where the dispatch has always written it, in `outputs/<projectId>/...` under `projectRoot`. Only the deliverables and the instruction live in the multi-target workspace.

## Explicit target selection

| Target | Command |
| --- | --- |
| `business` | `bun dispatch.ts --business <slug> --brief-file <...> --exec --project <id> --run-id <node Run id> --outputs-root <abs>` |
| `squad` | `bun dispatch.ts --squad <slug> --brief-file <...> --exec --project <id> --run-id <node Run id> --outputs-root <abs>` |
| `agent-x` (`agent` node) and `synthesis` | `bun dispatch.ts --agent-x --brief-file <...> --exec --project <id> --run-id <node Run id> --outputs-root <abs>` |

The two agent-x targets are told apart by brief and directory: the `agent` node gets its own sub-brief, which is required, in `agents/<id>/`; the synthesis gets the default text plus the list of upstream delivery folders, whose accounts are in its instruction, in `deliverables/<id>/`.

`--runtime <rt>` is appended when given. `--max-budget` gets the smaller of the reservation grant (`gauntlet` mode) and `budgetUsd[nodeId]`.

The three flags are mutually exclusive with each other and with `--auto`. `--business` is equivalent to the positional argument; `--squad` fills `resolveDispatchPlan.explicitTarget` and follows the squad-only route; `--agent-x` goes straight into the agent-x branch. None of them consults the router, so a node pays no LLM call to be selected, and the brief handed to the dispatch is the sub-brief with no prefix.

## Run id per node and attempt

Every spawn passes `--run-id run_<projectId>_<nodeId>_a<attempt>` (`nodeRunId`), with each part sanitized the way `canonicalRunIdFor` sanitizes the project id (`[^A-Za-z0-9-]` becomes `-`): `run_smoke-cafe-solar_final-output_a1` on the first execution, `_a2` for the nodes a resume with `--retry-failed` runs again, while delivered nodes do not spawn. This holds for `standard` and `gauntlet`, business, squad, agent-x and synthesis; the `attempt` comes from the coordinator's snapshot, in the same `MultiTargetAdapterInput` that carries the idempotency key.

Without the explicit id, `dispatch.ts` derived `run_<projectId>` from `--project`, which every node of a plan shares. On the first real resume, the wave 1 `standard` node published and completed `run_smoke-cafe-solar`; wave 2 replayed that Run's events and produced `x_run_kernel_unavailable` on the terminal transition; the wave 3 Gauntlet canary adopted the already `completed` Run, produced a USD 2.27 candidate, passed the gate and died on `illegal transition completed -> completed`. Candidates, scorecards and the `.nirvana/gauntlet/<runId>/` directory were also shared through the same id.

The dispatch opens the project's kernel (`<NIRVANA_PROJECT_ROOT || cwd>/.nirvana/run-kernel.sqlite`), the same one that holds the plan's Run (`run_mt_<projectId>`) and that Glance reads; the adapter pins `NIRVANA_PROJECT_ROOT` to the `projectRoot` it runs in, so that is the kernel regardless of the caller's shell. The node's Run does not exist before the spawn: the child creates it under the id it receives, and a Run that is already terminal under that id is refused with `x_run_id_collision` and exit 1 before the producer ([Run Kernel operations](run-kernel-operations.md)). The Gauntlet evaluator adapter does not pass `--run-id`: it runs under its own project id (`<projectId>-evl-<revisionId>`), which already carries the node's Run, so it does not collide.

## Gauntlet mode

`gauntlet` appends `--execution-mode=gauntlet --gauntlet-intensity=<intensity>`. For a `business` target, it injects the slug into `NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST` in the child's environment, merging with the existing value without removing other slugs. The intensity comes from the plan's decision and passes through as is for business, squad and agent-x; with no value, the adapter uses `light`. The dispatch still honors `NIRVANA_BUSINESS_GAUNTLET_KILL_SWITCH`.

## Exit code mapping

| Exit | State | Reason |
| --- | --- | --- |
| 0 | `delivered` | |
| 2 | `withheld` | gate failed after the revision budget |
| 3 | `withheld` | `indeterminate`: nothing was judged |
| other | `failed` | `dispatch exit <n>` with the tail of stderr |

`outputPaths` returns the node's `outputs/` in the same relative format as the manifest.

## Cost source

The reported cost is the sum of `cost_usd` in the `agent_executed` events of the harness audit, read from every daily folder in `harnessLogsDir({ projectRoot })` (or `HARNESS_LOGS_DIR`, when the caller set it). The filter uses `trace_id` equal to `projectId` and the discriminator each legacy path already records: `business_slug` for business, `squad_slug` without `business_slug` for squad and `employee: "agent-x"` for agent-x and synthesis. Since an `agent` node and the synthesis of the same plan are both agent-x under the same trace, the adapter names the node in every child's environment (`NIRVANA_MULTI_TARGET_NODE_ID`), `runAgentX` copies the value as `node_id` into `agent_executed`, and the matcher for an agent-x target only sums events with that node's `node_id`. The `costMatcher` without `nodeId` still sums every agent-x event of the trace; that is the contract of the Gauntlet evaluator adapter, which runs under its own project id.

The child is told where that log lives. Without `HARNESS_LOGS_DIR` in the environment, `dispatch.ts` anchors the audit in the scaffold it creates itself (`<projectRoot>/outputs/<projectId>/.nirvana/logs/harness`, through `harnessLogsDir({ cwd: projDir })`), and not in `<projectRoot>/.nirvana/logs/harness`: in the first smoke with a real LLM, a node delivered for USD 2.15 was recorded by the coordinator as USD 0. The adapter now sets `HARNESS_LOGS_DIR` in the child's environment to the same directory it reads; a value the caller already set is not overwritten. The hermetic tests pinned the variable per fixture, which hid the drift; the fake dispatch now writes the event where the real one does, so the drift is reproduced and the fix is tested.

When no `agent_executed` is found for a node that ran, the result carries `costObserved: false` with `reportedCostUsd: 0`, instead of a silent zero: the cost is unknown, and the coordinator records that in `multi_target.cost_unobserved` and `x_multi_target_cost_unobserved` ([coordinator](gauntlet-multi-target-coordinator.md)). The exported `observeCost` returns `{ costUsd, observed }`; `observedCostUsd` still exists for callers that only carry the number (the Gauntlet evaluator scorecard).

This choice follows what the dispatch already writes: the run-ledger does not keep cost, and the audit is per project and fed by all three paths. Two known limitations: the business Gauntlet canary does not emit `agent_executed`, so its cost shows up as unobserved; and an agent-x event without `node_id` (a child not spawned by the adapters) counts toward no node. The sum covers every attempt of the node in the same trace: a node resumed by `--retry-failed` reports the accumulated spend.

## Resume marker

When a subprocess finishes, the adapter writes `<node dir>/.multi-target-result.json` with `idempotencyKey`, `state`, `exitCode`, `reportedCostUsd`, `costObserved`, `finishedAt` and, when present, `reason`. A new call with the same key returns the recorded result without a spawn, both with `resume: true` and on an accidental repeat. A different key ignores the marker and executes; that is what happens when a failed plan is resumed, since its key carries the attempt. A marker written before the `costObserved` field existed answers `true` when the cost is positive and `false` when it is zero.

Aborts do not write a marker: the execution was interrupted, so a future execution may try again.

## Abort

A `signal` aborted before the spawn returns `failed` with no subprocess. Aborted during execution, the adapter ends the node's job with `nrv job cancel` in a process of its own (the plan's process keeps reaping the node's process meanwhile, which a wait inside it would hold up) and returns `failed` with reason `aborted: <reason>`. The Run Kernel port uses this channel when it loses the lease.

## What a node reads from the nodes before it

`DISPATCH-INSTRUCTION.md` gives each delivered predecessor's account and, under it, every file that predecessor delivered (`deliveredFiles`): full path and size, the deliverables first, at most 40 shown and the rest counted, hidden files left out.

## Limitations

The legacy scaffold and the multi-target workspace are separate trees. No test touches the network, an LLM or a real runtime: the dispatch is replaced by a shared Bun script (`tests/helpers/fake-dispatch.ts`) that records argv, environment and cwd, emits the cost event and exits with the configured code. The adapter does not validate the intensity or confirm that the Gauntlet ran: it passes the plan's decision through and leaves allowlist, kill switch and the controller loop to the dispatch; the exit code decides the node's state, as before.
