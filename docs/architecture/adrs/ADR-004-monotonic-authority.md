# ADR-004: scopes and monotonic authority

**Status:** proposed
**Requirements:** RK-002, RK-006, GL-005

## Context

Runs, agents, turns and tool calls acquire processes, files, network access and secrets. Without explicit ownership, crashes leave orphans and children can widen their authority.

## Decision

Adopt nested scopes: Global, Project, Run, Target, Agent, Turn and ToolCall. Each scope has a disposer stack. A child's policy is the intersection with its parent's; `deny` never becomes `allow`. Filesystem, process, network, secrets and host are independent domains.

## Consequences

Prepare and rollback can release resources deterministically. The tool pipeline receives the effective policy. Sandbox emulation must declare its real enforcement per domain.

## Rejected alternatives

Permission by prompt; a global actions flag as the final policy; assuming process isolation covers network and filesystem.
