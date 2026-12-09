# Integrated architecture

## 1. Central decision

The program will be built in four layers. The Run Kernel comes first. Universal runtime, Gauntlet Engine and Glance are consumers of the kernel. The existing semantic organization stays above them.

```text
Project and brief
  → Coordinating business
    → Responsible employee
      → Squad and capability
        → Workflow, task and agent
          → mind-clone and criteria
            → Run Kernel
              → runtime, model, tools and artifacts
```

This order preserves what sets Nirvana apart: who answers, why they were chosen and which method they apply remain decisions of businesses, squads and mind-clones. The broker decides how to execute a capability that has already been selected. It does not redo domain routing.

## 2. Confirmed current state

| Area | Existing state | Observed limit |
|---|---|---|
| Cascade | Business → Squad → `agent-x` | Validators still assume a business chain. |
| Squads | Portable capabilities, agents, tasks and workflows | Compatibility knows `declared` and `active` only as a binary. |
| Businesses | Coordination, employees, DNA and memory | Delivery events carry a business shape even for other targets. |
| Mind-clones | Method and knowledge independent of the model | Effective provenance in the prompt is still insufficient. |
| Runtimes | Driver with known adapters | Identity and aliases are hardcoded in different places. |
| Ledger and audit | SQLite, JSONL, supervisor and salvage | State machines can disagree. |
| Quality gate | Gate, revision and delivery with reservations | The terminal state does not unambiguously distinguish approval from waiver. |
| Glance | Catalogs, runs, DAG, agents, costs and actions | Runs and states are inferred; jobs and chat are ephemeral. |
| `nrv init` | Safe, marked and idempotent scaffold | Logic is coupled to the script. |

## 3. Proposed architecture

```mermaid
flowchart TB
  SEM[Businesses, squads and mind-clones] --> COMP[Execution compiler]
  COMP --> K[Run Kernel]
  K --> J[(Run journal + outbox)]
  K --> T[(Model transcript)]
  K --> A[(Artifact store)]
  K --> P[Runtime providers]
  P --> H[Agent handles]
  K --> G[Gauntlet controller]
  K --> PROJ[Projections]
  PROJ --> CLI[CLI]
  PROJ --> WEB[Glance]
  PROJ --> SERVE[nrv serve]
  P --> RB[Runtime broker]
  RB --> MB[Model broker]
  RB --> TB[Tool pipeline]
```

### 3.1 Run Kernel

It is the lifecycle authority. It records commands, validates transitions, publishes events through the outbox, controls scopes, creates handles, versions artifacts and feeds projections. Ledger, audit, gates and Glance stop competing as sources of truth.

### 3.2 Universal runtime

The active runtime remains the safe fallback. The `active` policy does not require enumerated products. The future `negotiate` policy filters candidates by capabilities, enforcement, trust, policy, model, provider, tools and budget. An unknown runtime can execute when a provider or bridge proves sufficient conformance.

### 3.3 Gauntlet Engine

It is an execution mode compiled after the brief. It produces a success contract, a candidate strategy, the applicable gauntlets, a budget, selection criteria and stop conditions. Producer and evaluator are separate roles. The mode never replaces the final quality gate.

### 3.4 Glance

It is the cockpit for Project, Conversation and Run. It creates projects through the same `ProjectService` that `nrv init` uses, keeps a persistent chat, and shows timeline, DAG, lineage, agents, costs, approvals and artifacts from the same projections.

## 4. Boundaries and invariants

1. A broker MUST NOT replace the semantic choice of business or squad.
2. A mind-clone IS NOT a runtime, model, provider or, by definition, independent evidence.
3. Every Run has a stable `target`, `project_id`, `trace_id`, `run_id` and `plan_id`.
4. Every critical event has identity, sequence, causality and durable publication.
5. Every published artifact has digest, revision, producer and lineage.
6. A child scope's authority can only decrease.
7. A material provider or model switch requires policy and, when applicable, approval.
8. Gauntlet ends on success, ceiling, lack of progress, regression, a block or an authorized decision.
9. Glance never writes projected state directly.
10. CLI, Glance and `nrv serve` call the same application services.

## 5. Deferred items

- public adapter marketplace;
- provider HMR during a Run;
- Code Mode with side effects outside a strong sandbox;
- contextual bandits and automatic exploration;
- federated benchmark brokers in production;
- microservices, Kafka and CRDTs;
- simultaneous multi-user collaboration;
- mass migration of existing manifests.

## 6. Rejected items

- a central allowlist as the definition of compatibility;
- Glance as a source of truth;
- the cognitive transcript as the organizational journal;
- persisted or displayed chain-of-thought;
- shell output as the final API of `nrv init`;
- the same agent approving its own delivery alone in Gauntlet;
- a "until it is perfect" loop without a ceiling and a minimum delta;
- silent provider switching;
- a horizontal rewrite of the engine.
