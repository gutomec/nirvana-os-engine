# ADR-006: Gauntlet execution mode

**Status:** proposed
**Requirements:** GT-001 to GT-007

## Context

The engine already has dispatch, gate, revision and a loop guard. It lacks an up-front plan that separates producers and evaluators, preserves candidates, measures progress, tests for regression and ends under a finite policy.

## Decision

Add `execution.mode: gauntlet` as an optional Run Kernel strategy. After the brief, a compiler creates a success contract, candidate strategy, gauntlets, selection policy, budget and stop policy. Producers do not approve their own candidate. Revisions receive specific defects and evidence. The final quality gate stays mandatory.

## Consequences

Businesses keep accountability; squads produce and evaluate through capabilities; mind-clones help with method and rubric. Light, balanced and exhaustive are limit profiles. Auto respects policy and states its reason. Candidates and scorecards increase storage and cost.

## Rejected alternatives

A "keep going until perfect" prompt; universal fan-out; a majority of judges as proof; textual difference as progress; replacing tests with LLM critique.
