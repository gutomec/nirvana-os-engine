# Nirvana-OS evolution program

**Status:** proposed executable specification
**Language:** English
**Encoding:** UTF-8
**Implementation branch:** `feat/universal-runtime-glance-gauntlet`

This directory is the canonical source for the integrated evolution of the Run Kernel, the universal runtime, the Gauntlet Engine and Glance. The specification keeps businesses, squads and mind-clones as Nirvana's semantic layer. Runtimes, models, providers and tools are replaceable infrastructure and never take on organizational responsibility.

## State conventions

| Label | Meaning |
|---|---|
| **Existing** | Behavior confirmed in the current engine. |
| **Proposed** | Contract approved for incremental implementation. |
| **Deferred** | A valid idea, left out of the first program. |
| **Rejected** | An alternative incompatible with the invariants. |

## Specification map

1. [Integrated view](integrated-architecture.md)
2. [Executable requirements](executable-requirements.md)
3. [Contracts and schemas](contracts-and-schemas.md)
4. [State machines](state-machines.md)
5. [Control plane API](control-plane-api.md)
6. [Migration and compatibility](migration-and-compatibility.md)
7. [Incremental plan](implementation-plan.md)
8. [Test matrix](test-matrix.md)
9. [Traceability matrix](traceability-matrix.md)
10. [Run Kernel operations](run-kernel-operations.md)
11. [Gauntlet canary for agent-x, Squad and Business](agent-x-gauntlet-canary.md)
12. [Gauntlet Engine operations](gauntlet-engine-operations.md)
13. [Gauntlet evaluator contract](gauntlet-evaluator-contract.md)
14. [Multi-target Gauntlet policy](gauntlet-multi-target-policy.md)
15. [Multi-target Gauntlet coordinator](gauntlet-multi-target-coordinator.md)
16. [Run Kernel ports for multi-target](gauntlet-multi-target-run-kernel.md)
17. [Dispatch adapters for multi-target](gauntlet-multi-target-adapters.md)
18. [Multi-target command](gauntlet-multi-target-cli.md)
19. [Canonical timeline in Glance](glance-canonical-timeline.md)
20. [Execution in Glance](glance-execution.md)
21. [Runtime snapshot](runtime-snapshot.md)
22. [Implementation status](implementation-status.md)
23. [Configuration](configuration.md)
24. [Settings in Glance](glance-settings.md)
25. [Maestro sessions](maestro-sessions.md)

26. [The `nrv validate` admission gate](validate-gate.md)
27. [The project directory and how each runtime enters it](project-directory-and-runtimes.md)
28. [Running `nrv serve` with secrets](serve-hardening.md)

## ADRs

- [ADR-001: canonical run lifecycle](adrs/ADR-001-canonical-run-lifecycle.md)
- [ADR-002: journal, transcript and projections](adrs/ADR-002-journal-transcript-projections.md)
- [ADR-003: artifact publication](adrs/ADR-003-artifact-publication.md)
- [ADR-004: authority and scopes](adrs/ADR-004-monotonic-authority.md)
- [ADR-005: universal providers](adrs/ADR-005-runtime-provider-and-model-broker.md)
- [ADR-006: Gauntlet mode](adrs/ADR-006-gauntlet-execution-mode.md)
- [ADR-007: Glance and ProjectService](adrs/ADR-007-glance-project-control-plane.md)
- [ADR-008: migration through a facade](adrs/ADR-008-compatibility-facade.md)
- [ADR-009: Orca as a host (projection and transport)](adrs/ADR-009-orca-host.md)

## Documentation gate

The specification passes when:

- every critical requirement has evidence, a contract and a test;
- current states, proposals and deferred items are explicit;
- business, squad and `agent-x` use the same lifecycle without losing their semantics;
- no migration rewrites businesses, squads or mind-clones;
- Glance, CLI and `nrv serve` converge on the same control plane;
- Gauntlet has a budget, measurable progress, regression checks and a finite stop;
- runtime and model are negotiated through capabilities and policy, with no mandatory allowlist.
