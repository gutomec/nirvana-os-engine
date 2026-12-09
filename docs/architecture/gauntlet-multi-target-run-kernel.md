# Run Kernel ports for multi-target

## Status

`createRunKernelMultiTargetPorts` connects the internal coordinator to the existing Run Kernel. The factory receives a `KernelHandle`, the Project and Run identity, the execution owner, actor, correlation and the two injectable adapters. `nrv multi-target run` uses this factory ([Multi-target command](gauntlet-multi-target-cli.md)).

There is no parallel database or ledger. Snapshots and events go into `run_events`, get a sequence from the Project and move on to the canonical outbox. The only additional operational table in the same SQLite database is `kernel_multi_target_leases`, used for exclusion and recovery per node.

## Snapshots and causal journal

Each snapshot uses the idempotent `multi_target.snapshot_saved` event, identified by Run and version. The payload keeps `planDigest`, `reservationDigest`, the current wave, the node projection, the reported cost and the terminal state. `multi_target.snapshots_bound` records the immutable binding before execution.

Node events carry their full projection. The port keeps a causal chain inside the Run: each new event points at the previous one through `causationId`. The Run Kernel provides a monotonic sequence per Project, isolation, idempotent identity and a durable outbox.

On reload, the port delegates to `projectMultiTargetRun` (`multi-target-projection.ts`), the same read Glance uses: the last snapshot plus the later `multi_target.*` events, from a single source. This covers an interruption after `node_delivered`, `node_withheld` or `budget_exceeded` and before the next `snapshot_saved`. A terminal node recovered from the journal does not run again.

Repeating the same operation with the same payload returns the existing event. Reusing the identity with a different payload fails closed.

## Lease per node

The lease key is `(project_id, run_id, node_id)`. Each record contains:

- `owner_id`;
- `expires_at` in Unix milliseconds;
- a monotonic version used in the compare-and-swap.

`claim` runs in a SQLite transaction. An active lease from the same owner is an idempotent success. An active lease from another owner refuses the claim. After expiration, a new explicit claim may switch the owner and increment the version.

`renew` requires the current owner, an unexpired lease and a version that is still current. `release` removes only the lease of the matching owner and version. Successful claims, renewals and releases also go into the causal journal.

When recovering a snapshot with a `running` node, the coordinator calls `canResume`. Only the same owner and a valid deadline authorize `resume: true` with the adapter's same idempotency key. Expiration or a mismatched owner produces `stalled`; there is no automatic takeover.

## Heartbeat and abort

While `standard.run` or `gauntlet.run` is pending, the port calls `renew` every `heartbeatMs`. The default is a third of `leaseDurationMs`; an injected value must be positive and less than the lease duration. The scheduler is injectable too (`schedule`), with `setInterval` and `clearInterval` as the default, so tests drive the beats without real time.

Each adapter receives `signal`, an optional `AbortSignal` in `MultiTargetAdapterInput`. When `renew` returns `false`, through expiration, an owner change or an external release, the port aborts the signal with reason `lease_lost`, records `multi_target.lease_lost` in the causal journal and discards whatever the adapter returns: the node ends `failed` with reason `lease_lost: ...`. Any cost the adapter reported is kept in the projection, because it was actually spent.

When the adapter finishes, the port checks again that the lease still belongs to the same owner and is within its deadline. Without a valid lease at that moment, the result is discarded too. A node is never marked `delivered` without a valid lease at the end.

The timer is always cleared when the promise resolves or rejects, and a beat fired after that is ignored. Renewals stay idempotent per version; the loss event uses the version observed at the moment of the failure.

## Guarantees and limitations

The hermetic proofs cover claim concurrency, isolation between Projects and Runs, a crash between event and snapshot, a crash with a live lease, expiration, a mismatched owner, replay without duplication, heartbeat with a manual scheduler, lease loss during execution and expiration at the end of the adapter.

The lease protects start, execution and resume. Renewal is the port's responsibility, never the adapter's. The abort ends the dispatch adapters' subprocess (see [dispatch adapters](gauntlet-multi-target-adapters.md)); an adapter that ignores the signal keeps running on its own, and its result is still discarded. There is no human recovery policy yet; the public entry point is the `nrv multi-target run` command.
