# ADR-001: canonical Run lifecycle

**Status:** proposed
**Requirements:** RK-001, RK-002

## Context

Ledger, audit, validator and delivery can interpret the same trace in different ways. Current validators also force a business shape onto squad and `agent-x`.

## Decision

Adopt a state machine discriminated by `TargetRef`. The Run Kernel is the only transition authority. Ledger, compatible audit, gate and Glance are projections. A Run is prepared and validated before commit; a failure before that point triggers rollback, and a failure after it produces a compensating terminal state.

## Consequences

Business, squad and `agent-x` share the envelope and states but keep their own execution chains. Delivery with reservations is a terminal state distinct from an approved gate. The migration requires dual-write and a trace corpus.

## Rejected alternatives

Keeping the business validator; making the ledger the authority without a journal; accepting any sequence that ends in `delivered`.
