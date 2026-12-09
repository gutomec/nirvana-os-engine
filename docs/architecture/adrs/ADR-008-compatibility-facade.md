# ADR-008: compatibility facade and vertical cutover

**Status:** proposed
**Requirements:** RT-006, GL-001

## Context

A horizontal rewrite of driver, ledger, audit, Glance, projects and delivery would be hard to roll back and would threaten existing entities.

## Decision

Introduce a facade between callers and legacy services. New contracts enter in shadow mode. Dual-write stays localized in the facade. New readers prefer projections and keep a fallback. Cutover happens one projection and one vertical flow at a time, always after parity on the corpus.

## Consequences

Businesses, squads and mind-clones are not rewritten. Legacy fields remain in projections for a defined window. Each phase has a documented flag, comparison, migration and rollback.

## Rejected alternatives

Big bang; automatic migration of manifests; dual-write scattered across callers; removing aliases before the corpus reaches parity.
