# Incremental branch and commit plan

## 1. Execution rules

Each workstream starts from the integration branch `feat/universal-runtime-glance-gauntlet`. No commit mixes schema, storage, UI and migration without need. Each branch passes its own tests and the legacy corpus before merge. Commits and code identifiers are in English.

## 2. Sequence

### Milestone 0, specification

**Branch:** `feat/universal-runtime-glance-gauntlet`
**Commit:** `docs: define universal runtime glance and gauntlet program`

Outputs: this package, ADRs, requirements, contracts, states and test matrix. No code.

### Milestone 1, Run Kernel foundation

**Branch:** `feat/run-kernel-foundation`

Planned commits:

1. `test: add canonical run lifecycle fixtures`
2. `feat: add versioned run and event schemas`
3. `feat: add artifact manifest and generic verifier`
4. `feat: add run journal outbox and projections`
5. `feat: add execution scopes and transactional publication`
6. `refactor: wrap legacy driver with runtime provider`

Gate: business, squad and `agent-x` corpus; deterministic replay; crash recovery; zero orphan resources.

### Milestone 2, universal runtime

**Branch:** `feat/universal-runtime-negotiation`

Planned commits:

1. `test: add runtime conformance fixtures`
2. `feat: add runtime and model descriptors`
3. `feat: add provider registry and active runtime fallback`
4. `feat: add capability negotiator in shadow mode`
5. `feat: add selection explanations and policy approvals`
6. `feat: enable opt-in negotiated runtime policy`

Gate: legacy manifests unchanged; a fixture runtime enters without editing the core; selection by snapshot is reproducible.

### Milestone 3, Gauntlet Engine

**Branch:** `feat/gauntlet-execution-engine`

Planned commits:

1. `test: add gauntlet plan and stop policy fixtures`
2. `feat: compile briefs into gauntlet plans`
3. `feat: add candidate and evaluation stores`
4. `feat: add bounded revision and regression controller`
5. `feat: add independent evaluator selection`
6. `feat: add light balanced and exhaustive modes`

Gate: finite stop, cost reservation, no-progress, regression, producer/evaluator separation and organizational lineage.

### Milestone 4, ProjectService and API

**Branch:** `feat/project-control-plane`

Planned commits:

1. `test: capture nrv init golden fixtures`
2. `refactor: extract project planner and materializer`
3. `feat: add project identity and legacy adoption`
4. `feat: add conversation and command services`
5. `feat: unify cli glance and serve application APIs`

Gate: scaffold parity, adoption without overwriting, history and commands survive a restart.

### Milestone 5, Glance cockpit

**Branch:** `feat/glance-project-cockpit`

Planned commits:

1. `feat: add project and conversation navigation`
2. `feat: add persistent operational chat`
3. `feat: add replayable run timeline and lineage`
4. `feat: add gauntlet candidate and scorecard views`
5. `feat: add typed approvals and run controls`
6. `test: add accessibility and browser security gates`

Gate: WCAG 2.2 AA, reconnection by cursor, no arbitrary shell, views share event IDs.

### Milestone 6, integration and canary

**Branch:** `feat/universal-runtime-glance-gauntlet`

Planned commits:

1. `test: add end-to-end migration and recovery matrix`
2. `chore: enable shadow projections in canary mode`
3. `docs: publish operations rollback and recovery runbooks`

Gate: 100% parity, zero critical security findings, rehearsed rollback, observable metrics and SLOs.

## 3. Forbidden order

Do not start the Model Broker, persistent UI or Gauntlet fan-out before event identity, ArtifactRef and a single lifecycle exist. Doing so would create new decisions on top of a trail that is still inconsistent.
