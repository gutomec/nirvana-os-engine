# Run Kernel operations

## Scope of this implementation

The `skills/harness/lib/run-kernel/` module implements the canonical foundation described in ADRs 001, 002, 003 and 008. It leaves the current dispatch intact. Adoption happens through an explicit facade, so no legacy caller changes behavior just because the engine was updated.

The kernel contains:

- an append-only journal with a monotonic sequence per Project;
- event identity and idempotency;
- causality confined to the same Project;
- the canonical Run lifecycle;
- projections rebuildable by replay;
- a durable outbox in the same commit as the event;
- a separate transcript, limited to visible messages;
- an immutable `ArtifactRef` with digest, size, media type, producer and published URI;
- an optional facade for the existing JSONL audit and run ledger.
- nested scopes with monotonic authority and idempotent LIFO disposal.

## Storage

Each instance uses an SQLite file chosen by the caller. The initial schema is version `1` and creates the tables `project_sequences`, `run_events`, `run_projections`, `kernel_outbox`, `transcript_messages` and `artifact_refs`. `busy_timeout`, WAL, foreign keys and `synchronous=FULL` are set on open, in that order. `journal_mode = WAL` takes an exclusive lock and returns `SQLITE_BUSY` without consulting the busy handler, so the timeout is the first pragma and the switch to WAL has its own retry until the file's mode reads `wal`, whether this process or another one converted it. Every kernel write transaction (journal, projections, Gauntlet store and multi-target leases) starts with `BEGIN IMMEDIATE`. A deferred transaction that reads before writing gets an immediate `SQLITE_BUSY`, bypassing the busy handler, when another process wrote between the read and the write, and that is exactly what happens between the Glance server and the dispatch child on the same file.

The journal and the outbox must not be deleted on rollback. Disabling the new writer is enough to go back to the legacy readers. The facade keeps the current ledger in its existing format and only adds `x_run_kernel_projection` events to the audit.

## Ledger project scope

There is one ledger file on the machine (`<NIRVANA_HOME>/.nirvana/run-ledger.sqlite`), and that stays. What stopped being global is **visibility**: each row stores the `project_root` it belongs to, and every read and every write in `run-ledger.ts` filters by the root the calling process is serving.

The root is resolved the way the rest of the engine resolves it: `NIRVANA_PROJECT_ROOT` when set, otherwise the nearest ancestor of the cwd that was declared a project (`.nirvana/project.yaml`, written by `nrv init` or `nrv init --adopt`). `.env`, `.git`, `package.json`, `pyproject.toml` and a `.nirvana/` without that file do not make a project. `HOME` and the filesystem root never count as a project, because a stray marker in either would collapse the whole machine into one scope. The path is normalized by the system resolver (`realpathSync.native`), because the same directory has more than one name. On macOS it shows up as `/var/folders/…` and `/private/var/folders/…`; on Windows as an 8.3 short path (`C:\Users\RUNNER~1\…`) and as the long form (`C:\Users\runneradmin\…`), and `mkdtemp` under `%TEMP%` returns the short form on a GitHub runner. JS's `realpathSync` resolves the first alias but not the second; only `.native` resolves both. Comparing the raw strings splits one project into two.

Why the rule exists: a session working in one project ran `nrv run-track list`, saw rows from two other projects (the ledger showed the whole machine) and **closed one of them**. A run from another project, ended by a stranger, recoverable only through `x_audit_correction`. The reasoning that justified the global database held only for the supervisor, and it leaked to every reader.

### What now filters

| Point | Behavior |
|---|---|
| `findNonTerminal`, `countNonTerminal`, `findExpired` | rows of the caller's project; `{ allProjects: true }` is the supervisor's door |
| `findRelatedRuns` | rows of the root **of the queried row itself**, not the caller's. The question is "what else is this project doing", and the supervisor asks it while sweeping other projects |
| `beatAgenticRuns` | beats only in the caller's project, even when a `runId` from outside is named explicitly |
| `nrv run-track list` | only this project's runs |
| `nrv run-track beat` and `close` | refuse a row from another project with exit 4, naming the owning project |
| supervisor sweep and salvage | the candidate list comes from `findNonTerminal`, so it inherits the scope |
| `adoptOrphans` (the `serve` control plane) | counts the orphans of the project the server serves |

`project_id` alone separated nothing: it is the *basename* of a directory, and two projects collide on it easily (`cliente`, `site`, `landing`). The root is what tells them apart.

### Legacy rows

The `project_root` column arrived after the table. The migration is idempotent through `PRAGMA table_info`, and the backfill runs once, on the open that adds the column. Each old row is placed from `meta.project_root`, `meta.project_dir` or `meta.cwd`, anchoring the relative value at `meta.cwd` and walking up from there to the project. On that path `meta.project_root` holds an *outputs* directory, not the root, which is why the value is walked upward, and an outputs directory that was already deleted still names the project it lived under.

What cannot be placed stays `NULL`, which reads as "legacy": invisible to a project, present in `--all-projects` mode and in the history. A wrong project would be worse than an honest "I don't know". A legacy row queried by `findRelatedRuns` keeps the old matching, by id only, so the upgrade never blinds the liveness proof to a run's own children. The tolerance is one-way: a row that knows its project never accepts a rootless sibling.

### The supervisor exception

Recovery does not work with scope: a run whose session died has no one left in its project to sweep it. The supervisor is the only exception, and it now asks for it out loud.

- `--all-projects` sweeps the whole machine. That is how an operator runs `watch` or a manual `sweep` asking for the whole-machine view instead of a single project.
- Without the flag, with a resolvable project, it sweeps only the project it is in. This is the lazy sweep hanging off a user's `nrv`.
- Without the flag and with no project at all, it stays global and says why on stderr. This is `sweep`/`watch` started from a directory with no project marker (`HOME`, `/`, any temporary directory).

None of these triggers an operating system service: the engine itself registers nothing in launchd, systemd or Task Scheduler on any platform. "The session is the supervisor", with three triggers, all inside an already running session: the `maybeSweep()` hanging off every `nrv dispatch`, the same `maybeSweep()` fired again when a dispatch returns (`dispatch.ts`, `process.on("exit")`), and `nrv supervisor watch`, the foreground loop for the unattended case. Queries (`nrv find`, `nrv route`) never trigger the sweep: a recovery opens runtime workers and spends quota, and a question must not start work.

`sweep`, `status` and `watch` accept the flag; `maybeSweep` counts in the same scope the child will sweep, because counting one scope and sweeping another is how a pending run ends up skipped forever.

### What this is not

It is not file access control. Reading and writing outside the project is still allowed when the work calls for it, and nothing here touches `scope-guard` or directory permissions: the fix is about **seeing other projects' runs**.

Glance does not change either. It never read the ledger (its `/api/runs` is derived from the audit in `~/.harness-logs`), and its consumption views (Runs, Cost, Memory, Agents, Activity) already open in project scope by default, with "all" as an explicit user choice.

## Recovery

An event and its outbox row are written in the same transaction. If publishing fails, the row stays pending and a later call to `publishOutbox` retries with the same `eventId`. The consumer has to deduplicate by `eventId`, because a failure after the remote side effect and before the local confirmation can produce a new delivery.

Projections can be discarded and rebuilt with `rebuildProjections`. The canonical snapshot before and after the replay must be identical.

## Compatibility and cutover

`RunKernelCompatibilityFacade` centralizes the dual-write. `createHarnessLegacyAdapter` projects only the transitions the current ledger can represent. Canonical states with no exact equivalent are still kept in the kernel and appear in the audit; the facade does not force an illegal transition into the ledger. The canonical → legacy map is fixed: `prepared` → `dispatched`; `running`, `waiting`, `revising` and `cancelling` → `running`; `verifying` → `verifying`; `completed` and `delivered_with_reservations` → `delivered` (the reservation goes in `meta.canonical_state`); `withheld` → `withheld`; `failed`, `rolled_back` and `cancelled` → `failed`, with the transition's `error`, or else its `reason` and `errors`, in `last_error`. That includes the rollback before the producer of a Gauntlet canary, which opens or adopts the row through the same adapter. `abandoned` is not projected, because the ledger only gets there through `abandon()`.

The recommended cutover is vertical:

1. open the kernel in shadow mode;
2. enable the facade for one flow;
3. compare the canonical projection, ledger and audit;
4. promote one reader at a time;
5. keep the legacy fallback during the parity window.

## Standard mode publication

The `standard` mode of `dispatch.ts` publishes each `--exec` run as a canonical Run through the `standard-publication.ts` module, instead of the facade: the legacy run-ledger is already opened by dispatch itself, and the facade with a legacy adapter would create a second row with no heartbeat. The branches call four operations and nothing else.

1. `openStandardPublication` opens the project's kernel, creates the typed Run (`{kind: "business", slug}`, `{kind: "squad", slug, capabilityId}` or `{kind: "agent-x", slug: "agent-x"}`) or adopts the Run Glance prepared with `--run-id`, writes `runtime.selection_snapshot` with the snapshot frozen by the broker and derives `policySnapshotRef` from that snapshot's digest. An adopted Run keeps the trace and the `policySnapshotRef` it was prepared with, and does not get a second `run.prepared`. Adoption follows the rule in the next section: a Run that is already terminal under the received id is refused, and the publication returns `collided` so dispatch exits with 1 before any producer (the business branch marks the run-ledger row as `failed`).
2. `start` transitions `prepared → running` before the executor.
3. `verify` transitions `running → verifying` before the delivery pipeline.
4. `finish` applies the terminal state from the delivery result: `completed` (exit 0, gate `pass`), `delivered_with_reservations` (exit 0 with `fail-forced` or `fail-accepted`), `withheld` (exit 2 or 3) or `failed` (exit 1 or a runtime error, with `payload.error`). The terminal payload records `exitCode`, `gateOutcome` and `outputsRoot`.

Idempotency keys use the `standard:<runId>:` prefix (`create`, `execution-snapshot`, `running`, `verifying`, `terminal`), so repeating a dispatch on the same Run does not duplicate events. A snapshot with broker errors closes the Run in `rolled_back` with `reason: runtime_incompatible` before the producer, and dispatch exits with 1.

The publication is fail-open. A kernel that does not open or does not accept the transition (disk, permission, an adopted Run in a state that refuses the transition, such as a Run still `running`) produces `x_run_kernel_unavailable` in the legacy audit, with `stage` and `error`, and the publication goes inert: exit codes, artifacts, audit and session file stay identical to the previous flow. Without `--exec`, or with invalid arguments, no Run is created. A route with several Squads publishes under the first one; after a Business canary rollback, the legacy fallback does not publish a second Run, because the kernel already holds the terminal state of that `runId`.

## Adoption rule

A Run is adopted (continued by another process under the same id, through `--run-id`) only while it has not finished. The rule applies to `standard` mode publication and to the Gauntlet cutover (`runAgentXGauntlet`), which read the Run before any write to the kernel. Under an id whose Run is terminal (`completed`, `withheld`, `delivered_with_reservations`, `failed`, `rolled_back`, `cancelled`, `abandoned`), nothing is recreated or transitioned. The `standard` publication warns `run '<id>' is already terminal (<state>); pass a fresh --run-id` and returns `collided`. The cutover throws `RunAlreadyTerminalError` (`lib/run-kernel/lifecycle.ts`) and the three canaries exit with 1; the Business canary never turns that refusal into a rollback to the legacy producer, which would run under the same id. In both cases the legacy audit receives `x_run_id_collision` with `run_id`, `state`, the refused dispatch's `target_kind`, the existing Run's `run_target`, `mode` (`standard` or `gauntlet`) and, in the publication, `kernel_path`.

The rule came from a multi-target plan whose nodes all derived `run_<projectId>` from `--project`: wave 1 completed the Run, wave 2 replayed its events and wave 3 adopted the `completed` Run, produced a candidate and died on `illegal transition completed -> completed`. Each node now receives its own `--run-id` ([multi-target adapters](gauntlet-multi-target-adapters.md)); the refusal covers any other path that repeats an id.

An adopted Run that has not finished yet gets, on adoption by the cutover, the legacy run-ledger row under the same `run_id`. Only `facade.create` used to open it: a Run prepared by Glance reached the cutover with no row, the dual-write threw `legacy run '<id>' is missing` on the first transition and `recordSession` logged `run '<id>' not found` after each producer. The legacy adapter's `openRun` is idempotent over an existing row, so adoption calls it without duplicating anything.

## Liveness proof for agentic runs

The supervisor (`skills/harness/scripts/supervisor.ts`) withholds an agentic row of the legacy ledger for stalling (`meta.path = "agentic"`, no pid, opened by `brief-business`, `brief-squad` or `nrv run-track open`) only when nothing in its trace shows life within the agentic lease window (`AGENTIC_LEASE_SEC`, 1800 s). The check is done by `resolveAgenticLiveness` (`skills/harness/lib/run-ledger.ts`), cheapest first, and the first signal found ends the search:

1. The row's own `heartbeat_at`: an `nrv run-track beat`, or the beat that `updateHandoffPhase` (`skills/_shared/lib/handoff.js`) and `brief-squad` do as a side effect, with no new command. The `x_ledger_lease_renewed` of these beats carries `source` (`handoff_phase_advanced`, `brief-squad`).
2. A child run in the same `project_id` or `trace_id` (the row that `nrv dispatch --exec --project <id>` or `brief-squad --project <id>` opens): in state `dispatched`, `running`, `verifying` or `gated`, with `updated_at` or `heartbeat_at` inside the window (`child_run`); or `delivered` with `terminal_at` inside the window (`child_delivered`). The second case is the grace period for the employee to integrate the delivery: it lasts one window from the delivery, and then the normal rule applies again. Children in `failed` or `stalled` do not count.
3. A hook event of the trace in the daily audit (`tool_invoked`, `artifact_touched`, `bash_completed`), read with `audit.readRecent` at the `HOME` root (where `audit-emit-from-hook.ts` writes) and at the project root when it differs. The event belongs to the run when it carries the same `run_id`, `project_id` or `trace_id`, or when `file_path` or `cwd` falls under the project directory (`dirname` of `meta.brief_path`), which covers the squad folder and the handoffs that the `outputs_root` mtime never sees.
4. File activity under `meta.outputs_root` (the previous rule, now the last one).

With life, the row gets one more lease and the audit receives `x_ledger_grace_extended` with `liveness_source` (`heartbeat`, `child_run`, `child_delivered`, `hook_activity`, `file_activity`), `liveness_at` and, in the child cases, `child_run_id`. With no signal at all, the row is escalated as before, with `last_error` `supervisor: agentic run stopped reporting (no heartbeat, no child run, no hook activity, no file activity)`, and salvage takes it to `withheld` keeping that reason. `x_ledger_state_changed` now carries `last_error` in addition to `error`: a `withheld` row with a supervisor `last_error` was withheld for stalling; without it, it was withheld by the gate (`meta.gate`).

The measurement that motivated the rule (2026-08-26, `~/.nirvana/run-ledger.sqlite`): of 39 business runs withheld since 2026-08-01, 35 had that `last_error`, across 15 businesses and 10 days, with no gate failure. The business delegated to a squad and wrote outside its own `outputs_root`. The `supervisor.stall_threshold_ms` threshold and `AGENTIC_LEASE_SEC` did not change.

## What the heartbeat reports

The heartbeat sidecar (`heartbeatMain` in `skills/harness/lib/run-ledger.ts`, launched detached by `runWithLedgerHeartbeat` in `skills/_shared/lib/host-agent-driver.ts`) already scanned the `--watch` directory on every tick to answer "is there activity?". The scan now returns both answers at once, through `scanDir`: the newest mtime, which decides the lease, and **which** files moved since the previous tick. Each new file becomes an `artifact_touched` with `file_path`, `size_bytes`, `cwd`, `source: "ledger-heartbeat"` and the run row's `trace_id`, which is what Glance reads to say where the run is.

The measurement that motivated this (2026-08-27, trace `70341260-ff80-4c9b-9dd4-6925a36c6b99`): a squad ran for 418 s on Codex writing 113 files, and that day's audit kept sixteen events, eleven of them `x_ledger_lease_renewed`. The disk knew the exact order of the steps; the log said "alive", eleven times.

Three limits come with the rule. The tick interval (15 s by default) is the coalescing window, and inside it there is a cap of 25 events, plus the per-run cap `supervisor.touch_events_max` (500; `0` turns off the reporting without touching the lease). A truncated tick carries `omitted` on its last event instead of silently dropping the difference. The action is always `modify`: an mtime scan sees that a file moved, never that it was born, and claiming `create` from that would be the unsupported claim the signal exists to replace. The noise list (`.git`, `node_modules`, `.nirvana`, `dist`, `build`, editor tempfiles) filters only the **report**: the scan still descends into those directories, because pruning them would change `latestMs` and with it the liveness proof from the previous section.

No new process enters the picture, and that is the point. The sidecar's lifecycle already has four independent exits (the `--done` sentinel, a dead parent pid, a missing run row, a run in a terminal state), so a dispatch that ends normally and one that dies from `SIGKILL` close the observer the same way. `nrv watch-fs` still exists for what does not go through dispatch: a project touched by Cursor, Aider or any agent without hooks.

## Known limits

This foundation does not change Gauntlet, runtime providers or the supervisor; dispatch writes to the kernel only through the `standard` mode publication described above. The outbox offers at-least-once delivery, with a stable identity for deduplication, because exactly-once between SQLite and an external side effect requires cooperation from the consumer. Atomic artifact publication beyond `ArtifactRef` verification is left for its own milestone in the incremental plan.
