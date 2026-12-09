# Runtime snapshot

## State

Every Run of the three Gauntlet canaries (`agent-x`, single Squad and allowlisted Business) and every Run of the multi-target command freezes the runtime, provider and model decision before the first producer. The decision comes from the universal broker (`RuntimeProviderCatalog`, `RuntimeBroker` and `ModelBroker`, in `skills/_shared/lib`) through `freezeExecutionSnapshot`, in `skills/harness/lib/runtime-snapshot.ts`. The result goes into the journal as a `runtime.selection_snapshot` event, and the canonical digest of that structure is the Run's `policySnapshotRef`.

The journal is append-only. Updating the catalog later changes only the following Runs: the old Run keeps returning the same `policySnapshotRef` and the same payload, through the kernel and through Glance, even after the server restarts. That closes the criterion "Runtime and model snapshot stays queryable even after the catalog is updated".

## Catalog sources

Descriptors are `*.json`, `*.yaml` or `*.yml` files in the `nirvana.runtime-provider/v1alpha1` format (example in `skills/squads/tests/fixtures/runtime-providers/`). The lookup follows this order, and a missing directory is skipped without error:

1. `NIRVANA_PROVIDER_CATALOG_DIR`, a list separated by `:` (`;` on Windows). When set, it replaces the default sources.
2. `~/.nirvana/providers`, the user catalog.
3. `<projectRoot>/.nirvana/providers`, the project catalog. The root is `NIRVANA_PROJECT_ROOT` or the current directory, the same one Glance and multi-target use.

No network read happens. With no catalog installed, nothing changes from the previous behavior.

## Snapshot shape

Keys are in canonical order (`canonicalJson`), with no `undefined`, so two freezes over the same catalog produce the same digest.

With no descriptor for the runtime, the snapshot is the previous literal plus the reason:

```json
{
  "model": { "resolved": false, "selection": "runtime-default" },
  "provider": { "resolved": false, "selection": "runtime-provider" },
  "reason": "no provider descriptor for runtime",
  "runtime": { "id": "codex", "source": "flag" }
}
```

With a descriptor and a compatible broker:

```json
{
  "catalog": { "dirs": ["/home/user/.nirvana/providers"], "observedAt": "2026-08-24T00:00:00Z", "stale": false },
  "evidence": { "providerId": "fixture-provider", "observedAt": "2026-08-24T00:00:00Z", "modelIds": ["fixture-provider/text-model/1"] },
  "model": { "id": "fixture-provider/text-model/1", "resolved": true },
  "policy": { "allowStale": false, "featuresRequired": [], "modelRequirements": {} },
  "provider": { "id": "fixture-provider", "resolved": true },
  "runtime": { "id": "codex", "resolved": true, "source": "flag", "version": "1.2.0" }
}
```

`runtime.source` records where the runtime choice came from: `flag`, `brief`, `rule` or `default` in dispatch; `flag`, `plan` or `default` in multi-target. `evidence` is the broker's `evidenceSnapshot`. `policy` holds the applied requirements (RT-005). `warnings`, `degradations`, `rejected` and `errors` appear only when they exist.

## Stale catalog

`catalog.observed_at` and `catalog.max_age_seconds` define the descriptor's validity. Once expired, the snapshot stays unresolved (`runtime.resolved: false`, `provider.id` known, `model.selection: "runtime-default"`), with `catalog.stale: true` and a warning in `warnings`. Execution continues with that mark (TR-011); there is no error.

`NIRVANA_ALLOW_STALE_CATALOG=1` (or `allowStale: true` in the call) accepts the expired catalog: the broker resolves provider and model and keeps the warning in the snapshot.

## Incompatibility

When the broker rejects the combination (a required feature missing from the runtime, or no model that meets the requirements), the snapshot carries `errors` and `rejected`. The cutover writes the `runtime.selection_snapshot` event, compiles the plan and closes the Run in `prepared → rolled_back` with `reason: runtime_incompatible` and the same `errors` in the transition payload. No producer is called, no candidate is created and the legacy executor does not step in (RT-002): dispatch prints the reasons, writes `x_runtime_incompatible` to the legacy audit and exits with code 1. In a Business, that exit does not count as a rollback to the previous executor.

Multi-target does the same on the coordinator Run before any wave: journal event, `x_runtime_incompatible` in the audit, `rolled_back` and exit 1.

Today the canaries do not pass `featuresRequired` or `modelRequirements`: the requirements do not come from the manifests yet. In production, incompatibility happens when the runtime descriptor exists and the provider offers no model at all.

## Querying in Glance

- `GET /api/v1/runs/{run_id}?project_id={project_id}` returns the Run with `policySnapshotRef`.
- `GET /api/v1/projects/{project_id}/events` lists the journal; the Run's `runtime.selection_snapshot` event carries `payload.ref` (equal to `policySnapshotRef`) and `payload.snapshot`.
- The chat timeline labels the event as `Runtime: <id>`, with provider and model in the subtitle.

The hermetic proof is in `skills/harness/tests/runtime-snapshot-after-catalog-update.e2e.test.ts`: two Runs with different catalogs, reading through the kernel and through Glance after a restart, a stale catalog with and without permission, a missing required feature, no catalog at all, and the multi-target coordinator Run.

## Limits

- Feature and model requirements are not read from squad or business manifests in the canaries; the call accepts `requirements`, but dispatch does not fill them yet.
- The snapshot freezes the decision, not the execution: when the model does not resolve, the runtime is still free to pick its own internal default.
- A resumed Run never refreezes; the original snapshot stays even if the catalog changed between the crash and the resume.
