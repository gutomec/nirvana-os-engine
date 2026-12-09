# Migration and compatibility

## 1. Strategy

The migration uses a facade, shadow mode, dual-read, localized dual-write, comparison and vertical cutover. The current driver will be wrapped, not rewritten. Each phase has a flag and a rollback.

## 2. Preserved entities

### Businesses

`business.yaml`, employees, org chart, routing, memory and DNA do not change. `business_slug` stays in a compatible projection during the migration window.

### Squads

Manifest, capabilities, tasks, workflows and agents are not rewritten. `declared` and `active` keep their semantics. `negotiate` is opt-in. Legacy features are compiled in memory into capabilities.

### Mind-clones

Format and symlinks stay. Injection now produces a reference with digest, origin and locale. Private content does not go into the journal by default.

### Packs

State, descriptors, catalogs and per-user data do not go into base packs. Purity and watermark gates stay mandatory.

## 3. Lifecycle migration

1. Approve schemas and fixtures.
2. Readers accept v1 and v2.
3. The dual-write facade adds IDs, target and ArtifactRef.
4. The journal runs in shadow mode.
5. Projections are compared with ledger, audit, validator and Glance.
6. A divergence blocks cutover and produces a fixture.
7. One projection at a time becomes the main reader.
8. Legacy writing ends only in a major release with a rehearsed rollback.

## 4. Runtime compatibility

| Policy | Semantics during migration |
|---|---|
| `declared` | Keeps the lists and legacy behavior. |
| `active` | Uses the active runtime; the name does not need to be in an allowlist. |
| `negotiate` | Opt-in; uses descriptors, evidence and policy. |

An unknown runtime under `active` can run if the host descriptor satisfies the required features. An unknown runtime under `declared` keeps the legacy verdict. A missing critical capability always fails with an explanation.

## 5. Projects

Existing projects with `.nirvana/` and no manifest show up as legacy. `inspect` is read-only. `adopt` produces a plan, a diff and a `plan_hash`; only then does it write `.nirvana/project.yaml`. The path can change without changing `project_id`.

## 6. Data and recovery

- Migrations are pure, versioned and tested up and down when reversible.
- A backup is valid only after a rehearsed restore.
- Active Runs are reconciled by lease and provider handle.
- Restarting Glance does not change a Run's state.
- Event replay does not repeat side effects; tool calls use idempotency keys.

## 7. Rollback

Every functional commit must declare a flag, storage impact, reader fallback and cleanup. Rollback never deletes the new journal. It disables new writers, restores legacy readers and keeps the data for investigation.
