# ADR-005: RuntimeProvider and Model Broker

**Status:** proposed
**Requirements:** RT-001 to RT-006

## Context

Known runtimes appear in unions, aliases and divergent schemas. Runtime and model are coupled, even though they have different capabilities, providers and update cycles.

## Decision

The primary contract is `RuntimeProvider`, which prepares and resumes an `AgentHandle`. Runtime and model descriptors are separate. `active` uses the current host with no mandatory allowlist. `negotiate` is opt-in and filters capabilities, enforcement, trust, policy and constraints. Catalogs and aliases belong to plugins or snapshots, not to the core.

## Consequences

A new runtime can enter without a core change once it passes conformance. Switching provider is a sensitive decision. Descriptors grant no authorization. The current driver will be wrapped during the migration.

## Rejected alternatives

A central allowlist; the product name as proof; MCP as the universal runtime; a global model leaderboard.
