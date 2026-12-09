# Canonical timeline in Glance

## Status

The chat timeline consumes the canonical stream `GET /api/v1/projects/:prj/stream` and the journal `GET /api/v1/projects/:prj/events`. Before this cut, the renderer knew only the legacy audit format (`ev.event`), and every Run Kernel event fell into a generic icon with no title.

The label map now lives in `skills/harness/lib/glance/views/run-event-labels.js`, a pure ES module with no dependencies. `bun test` imports the file directly. The page loads the same file through a `<script type="module">` in `index.html`, which exposes the exports as `window.NirvanaRunEventLabels`, because `glance.js` is a classic script and only delegates. There is no copy of the map.

## Label resolution

`runEventView(ev)` resolves by `ev.type` when present. Without `type`, it uses the legacy map by `ev.event`, kept unchanged. `delivery.<legacy_event>` events, written by the compatibility facade with the legacy fields inside `payload`, are unwrapped and resolved by the old map.

An unknown canonical type produces the type itself as the title. An event with neither `type` nor `event` produces `event`. The title is never undefined.

## Type map

| Type | Title | Subtitle | Tone |
|---|---|---|---|
| `run.prepared` | Run prepared → target slug | kind and capability | neutral |
| `x_run_route_resolved` | Target resolved → target slug | kind, capability, origin and reason of the route | active |
| `run.transitioned` | Run + destination state | `from → to` | ok, active or fail by state |
| `runtime.selection_snapshot` | Runtime: id | provider and model | neutral |
| `gauntlet.plan_compiled` | Gauntlet plan + intensity | initial state and stop reason | neutral |
| `gauntlet.candidate_created` | Candidate id created | revision, producer and artifacts | active |
| `gauntlet.candidate_revised` | Candidate id revised | revision, producer and artifacts | active |
| `gauntlet.evaluation_recorded` | Evaluation: verdict | gauntletId, evaluator and cost | by verdict |
| `gauntlet.round_started` | Round n started | reserved cost | active |
| `gauntlet.round_evaluated` | Round n evaluated | score, improvement, regressions and blocking failure | ok or fail |
| `gauntlet.revision_requested` | Revision requested | number of requests | active |
| `gauntlet.regression_started` | Regression started | empty | active |
| `gauntlet.stopped` | Gauntlet stopped: decision | reason, reservations and final gate pending | by decision |
| `canary.recovery_enqueued` | Recovery enqueued | reason | active |
| `canary.recovery_skipped` | Recovery skipped | reason | neutral |
| `canary.recovery_reattached` | Recovery reattached to the process | pid and attempt | active |
| `canary.recovery_redispatched` | Recovery redispatched | pid, attempt and reason | active |
| `glance.child_started` | Child process started | pid and attempt | active |
| `glance.child_exited` | Child process exited | pid, attempt and exit code | ok, fail or neutral by code |
| `glance.child_killed` | Child process killed | pid, attempt and signal | fail |
| `multi_target.snapshots_bound` | Multi-target plan bound | abbreviated digests | neutral |
| `multi_target.snapshot_saved` | Snapshot vN saved | state and wave | neutral, hidden by default |
| `multi_target.node_started` | Node id started | wave, mode and granted cost | active |
| `multi_target.node_delivered` | Node id delivered | wave and reported cost | ok |
| `multi_target.node_withheld` | Node id withheld | wave and reason | fail |
| `multi_target.node_failed` | Node id failed | wave and reason | fail |
| `multi_target.node_skipped` | Node id skipped | wave and blockers | fail |
| `multi_target.node_stalled` | Node id stalled | wave and reason | fail |
| `multi_target.support_completed` | Support node id completed | wave | ok |
| `multi_target.budget_exceeded` | Node id exceeded the budget | wave and reason | fail |
| `multi_target.lease_claimed` | Lease of id claimed | owner and version | neutral |
| `multi_target.lease_renewed` | Lease of id renewed | owner and version | neutral, hidden by default |
| `multi_target.lease_released` | Lease of id released | owner and version | neutral |
| `multi_target.lease_lost` | Lease of id lost | owner, version and reason | fail |
| `multi_target.plan_terminal` | Multi-target plan + state | reason | by state |

Run states, Gauntlet decisions and stop reasons, verdicts and plan states appear in the titles as readable English labels. The header and panel badges show the raw state identifier, like the rest of the UI. The `glance-run-event-labels.test.ts` test fails when the module covers a set different from this list.

## Collapsing frequent events

`multi_target.snapshot_saved` and `multi_target.lease_renewed` arrive in high volume and do not change how the Run reads. `runTimeline(events, showInfra)` returns the visible rows and the count of hidden ones. By default these two types stay out of the list and the timeline footer shows the button "Show N infrastructure events". The click toggles `chatInfraVisible` and the list then shows everything, in sequence order.

Hiding behind a toggle was chosen over a grouped count because snapshots interleave with node events in every wave; grouping only neighbors would leave a snapshot row every two or three steps. The events stay in `chatRunEvents` and in the journal; nothing is discarded.

## Canonical Run summary

`summarizeRunEvents(events)` feeds the live header and keeps the legacy fields. For canonical events:

- `state` comes from the last `run.transitioned` (`payload.to`).
- `business`, `squad` or `lastAgent` come from `run.prepared` (`payload.target`), and from `x_run_route_resolved` when the queue routed the Message after preparing the Run.
- `runtime` and `model` come from `runtime.selection_snapshot`.
- `decision` and `stopReason` come from `gauntlet.stopped`.
- `artifacts` sums the `artifactRefs` of created or revised candidates.
- `cost` uses the reported cost per node when there are `multi_target.*` events with `payload.node`, counting the last value of each `nodeId`. With no node events, it sums the reserved cost in `gauntlet.round_started`. The controller emits that value as `costReservedUsd`; the module also accepts `expectedCostUsd`.

The header shows the state as a badge and the Gauntlet decision with its reason. When the stream ends, the timeline and the multi-target projection are kept on the message, so the Run surface does not disappear when `streaming` turns false.

## Multi-target endpoint

`GET /api/v1/runs/:run/multi-target?project_id=` follows the pattern of `GET /api/v1/runs/:run/gauntlet`:

- `400` when `project_id` is neither `prj_*` nor `proj-*`;
- `404` when the Run does not exist in the kernel;
- `200` with `{ "projection": null }` when the Run never saved a coordinator snapshot;
- `200` with `{ "projection": MultiTargetCoordinatorSnapshot }` in every other case.

The reconstruction is in `skills/harness/lib/gauntlet/multi-target-projection.ts`, function `projectMultiTargetRun(kernel, projectId, runId)`, exported by the gauntlet's `index.ts`. It reads the Run's last `multi_target.snapshot_saved` and reapplies the later `multi_target.*` events that carry `payload.node` or the `multi_target.plan_terminal`, recomputing `reportedCostUsd`. This is the same reapplication the Run Kernel ports do on reload, so a crash between a node's terminal event and the next snapshot shows up in Glance with the node already delivered. The read creates no tables and writes nothing to the journal.

## Panel

The panel appears inside the Run surface only when the projection exists. During the stream, `subscribeCanonicalRun` reads the endpoint again on every snapshot, node event or terminal event; lease events do not trigger a read. The header carries the plan state, current wave, total reported cost and terminal reason. The table uses column and row headers, and each node's state appears as text inside the badge, without depending on color. Columns: wave, node, mode, state, granted cost, reported cost, reason and blockers.

## Limitations

- The panel lives on the chat surface, where canonical Runs are shown. The Runs tab is still derived from the legacy audit and does not read the kernel.
- Reasons and blockers are coordinator texts, in English.
- The projection walks every event of the Project on each read. The Run Kernel ports already delegate to `projectMultiTargetRun`; an index per Run is left for a future cut.
- The module adapter runs after `Alpine.start()`. If the file does not load, `runEventView` degrades to the type itself as the title, with no duplicated map.
