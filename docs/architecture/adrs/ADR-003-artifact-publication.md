# ADR-003: artifact identity and publication

**Status:** proposed
**Requirements:** RK-004

## Context

Current verification depends on `business_slug`, and paths can diverge between staging, the outputs root and the destination the user asked for.

## Decision

Every Run produces a neutral Artifact Manifest. Each revision holds identity, digest, bytes, media type, classification, producer, staging URI and published URI. Publication is stage, flush, hash, validate, atomic publish and journal. The gate references immutable revisions.

## Consequences

Business, squad and `agent-x` use the same verifier. Corrections create a new revision. External paths require policy and an explicit publish. Symlinks and TOCTOU are part of the threat model.

## Rejected alternatives

Verification per business; trusting a path without a digest; overwriting an approved artifact during a revision.
