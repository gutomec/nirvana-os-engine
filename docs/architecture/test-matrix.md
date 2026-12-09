# Full test matrix

## 1. Run Kernel

| ID | Level | Scenario | Expected result |
|---|---|---|---|
| TK-001 | unit | Legal and illegal transition | Same state machine in every consumer |
| TK-002 | contract | Business, squad and `agent-x` | Own chain accepted; incomplete chain rejected |
| TK-003 | replay | Duplicate event | One effect and one projection |
| TK-004 | replay | Same ID, different payload | Critical conflict |
| TK-005 | crash | Failure before and after commit | Rollback before; compensating terminal after |
| TK-006 | artifact | File swapped after gate | Delivery blocked |
| TK-007 | artifact | Symlink, traversal and Unicode | Correct confinement and digest |
| TK-008 | projection | Full rebuild and snapshot | Same final hash |
| TK-009 | outbox | Crash between DB and publication | Critical event published once |
| TK-010 | scope | Child tries to widen deny | Denied and audited |

## 2. Universal runtime

| ID | Level | Scenario | Expected result |
|---|---|---|---|
| TR-001 | compatibility | Manifest without requirements | Active runtime and historical behavior |
| TR-002 | compatibility | `policy: active`, known runtime | Runs if features are met |
| TR-003 | compatibility | `policy: active`, unknown runtime | Runs through descriptor, with no core edit |
| TR-004 | compatibility | Declared runtimes unavailable | Evaluates the active one when policy allows |
| TR-005 | unit | Required native, advisory candidate | Candidate eliminated |
| TR-006 | integration | Compatible runtime, incompatible model | Explained failure |
| TR-007 | integration | Model switch on the same provider | Policy respected and snapshot frozen |
| TR-008 | security | Unauthorized provider switch | Approval or block |
| TR-009 | conformance | New fixture adapter | Discovery, probe, cancel, tool, handoff and audit |
| TR-010 | chaos | Alias changes after plan | Frozen version or renegotiation |
| TR-011 | offline | Stale catalog | Marked use or blocked decision |
| TR-012 | regression | Full manifest corpus | Parse and routing unchanged |

## 3. Gauntlet Engine

| ID | Level | Scenario | Expected result |
|---|---|---|---|
| TG-001 | contract | Verifiable brief | Complete success contract and plan |
| TG-002 | contract | Critically ambiguous brief | `human_required`, no production |
| TG-003 | policy | Producer tries to be the final judge | Rejected or explicit waiver |
| TG-004 | unit | `max_rounds` reached | Correct stop reason |
| TG-005 | unit | `max_cost` with no balance | No new dispatch |
| TG-006 | unit | Two rounds with no delta | `no_progress` |
| TG-007 | regression | Revision breaks an approved gate | Candidate not selected |
| TG-008 | integration | Parallel candidates | Isolated artifacts and preserved lineage |
| TG-009 | integration | Judge disagreement | Arbitration rule or stop |
| TG-010 | E2E | Light, balanced, exhaustive | Matching limits and DAG |
| TG-011 | E2E | Business → squads → judges | Visible organizational accountability |
| TG-012 | experiment | Direct versus compute-matched | Quality, cost and latency metrics recorded |

## 4. Glance and Projects

| ID | Level | Scenario | Expected result |
|---|---|---|---|
| TL-001 | golden | CLI and web create the same plan | Equivalent manifest and scaffold |
| TL-002 | migration | Adopt a Project with custom files | Nothing overwritten |
| TL-003 | persistence | Restart Glance during chat | Conversation and Run preserved |
| TL-004 | stream | Drop and reconnect | Resumes after last sequence with no gap |
| TL-005 | projection | Chat, timeline, DAG and cost | Same event IDs and totals |
| TL-006 | command | Command retry | One side effect |
| TL-007 | runtime | Steer unsupported | UI explains, does not emulate |
| TL-008 | security | CSRF, Origin, IDOR and traversal | Blocked |
| TL-009 | security | Arbitrary shell from the browser | No such route |
| TL-010 | accessibility | Keyboard, screen reader, 400%, motion | WCAG 2.2 AA |
| TL-011 | recovery | Active Run on restart | Reattach, resume or stalled; no automatic failure |
| TL-012 | Gauntlet UI | Expand round and scorecard | Candidate, critique, revision, cost and stop reason linked |

## 5. Organizational non-regression

- Golden corpus of every `business.yaml`, `squad.yaml`, agent, task and workflow.
- Routing snapshot before and after.
- DNA symlinks preserved.
- No writes to businesses, squads or mind-clones during negotiation.
- HANDOFF and summaries stay readable.
- Base packs stay clean of state, per-user provenance and buyer watermark.
- Install, update and uninstall pass on supported macOS, Linux and Windows.

## 6. Release gates

1. `terminal_state_disagreement_total = 0`.
2. `gate_without_artifact_total = 0`.
3. `legacy_projection_parity_rate = 100%` during the canary window.
4. No open high or critical vulnerability.
5. No routing regression in the corpus.
6. Replay and restore rehearsed.
7. Glance passes WCAG 2.2 AA.
8. Gauntlet shows a finite stop under fault injection.
