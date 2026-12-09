# ADR-002: journal, transcript and projections

**Status:** proposed
**Requirements:** RK-003, RK-005, GL-003, GL-004

## Context

The JSONL audit, the ledger and inferred states produce competing truths. A persistent chat needs visible content, while compliance needs a durable lifecycle. Mixing both increases volume and privacy risk.

## Decision

Separate the organizational `RunJournal` from the cognitive `ModelTranscript`. The journal uses typed events, a sequence per Project, causality and an outbox. The transcript stores only visible messages and context, never chain-of-thought. Projections are rebuildable, versioned and idempotent.

## Consequences

Glance, ledger, gate and compatible audit come to share event IDs. SSE resumes by sequence. A rebuild must produce a stable hash. Transcript retention can be shorter than the journal's.

## Rejected alternatives

Using the daily audit as the event store; using the transcript as the single source; persisting UI state as an authority.
