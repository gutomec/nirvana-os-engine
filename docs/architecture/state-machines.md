# State machines

## 1. Run

```mermaid
stateDiagram-v2
  [*] --> Prepared
  Prepared --> Running: commit
  Prepared --> RolledBack: prepare failure
  Running --> Waiting: approval or external input
  Waiting --> Running: decision or follow-up
  Running --> Verifying: execution complete
  Verifying --> Revising: gate requests revision
  Revising --> Running: revision dispatched
  Verifying --> Completed: gate passed
  Verifying --> Withheld: gate exhausted
  Verifying --> DeliveredWithReservations: authorized waiver
  Running --> Cancelling: cancel
  Cancelling --> Cancelled
  Running --> Failed
  Waiting --> Failed
```

Terminal states: `rolled_back`, `completed`, `withheld`, `delivered_with_reservations`, `cancelled`, `failed`, `abandoned`. `delivered_with_reservations` never projects `gate_passed`.

## 2. Target chains

| Target | Dispatch | Minimum evidence | Gate | Terminal |
|---|---|---|---|---|
| Business | `dispatch_business` | invocation or child Run | required on delivery | discriminated terminal |
| Squad | `dispatch_squad` | terminal workflow or agent | required on delivery | discriminated terminal |
| `agent-x` | `dispatch_agent_x` | terminal AgentHandle | required on delivery | discriminated terminal |

Business phases are required only when the workflow declares them. A child Run does not automatically satisfy the parent's obligations.

## 3. Artifact revision

```text
declared → staged → hashed → verified → gated → published
                           ↘ rejected
```

A published revision is immutable. A correction creates a new revision. An external publish records origin, destination and digest after publication.

## 4. Gauntlet

```mermaid
stateDiagram-v2
  [*] --> Compiling
  Compiling --> Ready: contract and plan valid
  Compiling --> Blocked: missing decision
  Ready --> Producing
  Producing --> Evaluating
  Evaluating --> Selecting: enough evidence
  Evaluating --> Revising: actionable defects
  Revising --> RegressionTesting
  RegressionTesting --> Evaluating: pass
  RegressionTesting --> Stopped: critical regression
  Selecting --> Completed: success contract met
  Selecting --> Revising: candidate below threshold
  Producing --> Stopped: budget or failure
  Evaluating --> Stopped: no progress or disagreement
```

The controller evaluates stop conditions before each fan-out and after each evaluation. Cost reservation comes before dispatch.

## 5. Project

```text
planned → materializing → active → archived
                  ↘ failed
legacy_discovered → adoption_planned → active
```

Opening a legacy Project does not change state. Adoption requires a preview, a `plan_hash`, revalidation and idempotent execution.

## 6. Conversation and command

Conversation: `active → archived`; a fork creates another Conversation with ancestry. An accepted Message is immutable. A correction is a new Message.

Command: `received → authorized → accepted → executing → succeeded|failed|cancelled`. Repeating an idempotency key with the same payload returns the earlier receipt. A diverging payload returns a conflict.

## 7. Negotiation

```text
discovering → probing → filtering → ranking → planned → executing
                           ↘ incompatible
                                     ↘ awaiting_approval → rejected|planned
```

Every fallback goes back to `filtering`. No fallback skips policy, modality or capability checks.
