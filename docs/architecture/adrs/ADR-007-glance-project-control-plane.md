# ADR-007: Glance as the Projects control plane

**Status:** proposed
**Requirements:** GL-001 to GL-007

## Context

Glance already observes and drives the engine, but Projects are discovered heuristically, chat and jobs are ephemeral, and `nrv serve` keeps a different operational model.

## Decision

Glance, CLI and `nrv serve` call the same application services. `nrv init` remains a public contract and delegates to `ProjectService`. A Project gets a stable ID and a `.nirvana/project.yaml` manifest. Conversation and Message are persistent. Chat, timeline, DAG, lineage, costs and gates are projections of the linked journal and transcript.

## Consequences

Glance stops being a source or a heuristic parser. Commands are typed and idempotent. The UI represents business, squad and mind-clone before runtime and model. WCAG 2.2 AA is a gate.

## Rejected alternatives

A Glance-only project; `localStorage` as history; running shell from the browser; interpreting the stdout of `nrv init` as a permanent API.
