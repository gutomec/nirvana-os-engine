# Proposed contracts and schemas

The examples use international English names. The future normative source should generate types, JSON Schema, the event catalog and documentation.

## 1. Identities

| Entity | Prefix | Stability |
|---|---|---|
| Project | `prj_` | Permanent |
| Conversation | `cnv_` | Permanent |
| Run | `run_` | One attempt |
| Event | `evt_` | Immutable |
| Artifact | `art_` | Logical identity |
| Artifact revision | `arv_` | Immutable content |
| Candidate | `can_` | One alternative |
| Evaluation | `evl_` | One versioned verdict |

## 2. Run and target

```ts
type TargetRef =
  | { kind: "business"; slug: string }
  | { kind: "squad"; slug: string; capabilityId: string }
  | { kind: "agent-x"; slug: "agent-x" };

interface RunEnvelope {
  schemaVersion: "nirvana.run/v1alpha1";
  projectId: string;
  conversationId?: string;
  runId: string;
  traceId: string;
  parentRunId?: string;
  planId: string;
  target: TargetRef;
  route?: { source: "explicit" | "router" | "fallback"; rationale: string };
  state: RunState;
  policySnapshotRef: string;
  createdAt: string;
  version: number;
}
```

The `business_slug` and `squad_name` aliases remain only in the compatibility projections during the migration.

## 3. Event envelope

```ts
interface RunEvent<T extends string, P> {
  schemaVersion: "nirvana.event/v1alpha1";
  eventId: string;
  projectId: string;
  runId: string;
  traceId: string;
  sequence: number;
  type: T;
  occurredAt: string;
  recordedAt: string;
  actor: { kind: string; id: string };
  correlationId: string;
  causationId?: string;
  idempotencyKey?: string;
  payload: P;
}
```

`sequence` is monotonic per Project. Causal order does not depend on the clock. An unknown `x_*` extension may be preserved, but it does not satisfy a normative invariant without being registered.

## 4. Artifact

```yaml
schema_version: nirvana.artifact-manifest/v1alpha1
project_id: prj_example
run_id: run_example
revision: 2
artifacts:
  - artifact_id: art_report
    revision_id: arv_report_002
    role: deliverable
    media_type: text/markdown
    bytes: 84449
    sha256: "0123456789abcdef"
    staging_uri: file:///workspace/.nirvana/staging/report.md
    published_uri: file:///workspace/report.md
    classification: internal
    producer:
      target_kind: squad
      target_slug: tessera-executable-specs
      capability_id: software.executable_specification.compile
```

Publication follows stage, flush, hash, validate, atomic publish and journal. A symlink is not followed outside the authorized workspace.

## 5. Runtime and model descriptors

```yaml
schema_version: nirvana.runtime-descriptor/v1alpha1
runtime:
  id: vendor.runtime
  instance_id: rti_example
  version: 1.0.0
  kind: interactive_agent_runtime
capabilities:
  filesystem.read:
    support: native
    enforcement: strong
    evidence: [{ source: verified_adapter, confidence: 1.0 }]
  agent.steer:
    support: unavailable
models:
  current: provider/model-version
security:
  domains:
    filesystem: strong
    process: best_effort
    network: none
```

```yaml
schema_version: nirvana.model-descriptor/v1alpha1
canonical_id: provider/family/2026-08-20
provider_model_id: family-2026-08-20
modalities: { input: [text, image], output: [text] }
capabilities:
  tool_calling: { support: native }
  structured_output: { support: native, enforcement: strong }
limits: { context_tokens: 200000, output_tokens: 32000 }
economics:
  currency: USD
  observed_at: 2026-08-25T00:00:00Z
```

## 6. Negotiation result

```json
{
  "schema_version": "nirvana.negotiation-result/v1alpha1",
  "status": "compatible_with_degradation",
  "selected": { "runtime": "vendor.runtime@1.0.0", "provider": "provider", "model": "provider/model-version" },
  "degradations": [{ "capability": "agent.steer", "impact": "Steering unavailable" }],
  "rejected": [{ "candidate": "other/runtime", "reason": "filesystem.read missing" }],
  "evidence_snapshot": "sha256:example",
  "requires_approval": false
}
```

## 7. Gauntlet plan and scorecard

```yaml
schema_version: nirvana.gauntlet-plan/v1alpha1
mode: balanced
success_contract_ref: success-contract.yaml
candidate_strategy:
  count: 3
  diversity: { approach: required, model: preferred, runtime: preferred }
gauntlets:
  - id: specification
    capability: quality.specification_conformance
    blocking: true
  - id: factual
    capability: research.claim_verification
    blocking: true
selection:
  method: evidence_weighted
  independent_judge: required
stop:
  max_rounds: 4
  max_cost_usd: 25
  max_duration_seconds: 7200
  minimum_score: 0.92
  minimum_delta: 0.03
  no_progress_patience: 2
  require_regression_pass: true
```

```ts
interface EvaluationScorecard {
  evaluationId: string;
  candidateId: string;
  rubricVersion: string;
  verdict: "pass" | "revise" | "reject" | "indeterminate";
  dimensions: Array<{ id: string; score: number; confidence: number; blocking: boolean; evidenceRefs: string[] }>;
  regressions: string[];
  revisionRequests: Array<{ requirementId: string; evidenceRefs: string[] }>;
  evaluator: TargetRef;
}
```

## 8. Project and conversation

```json
{
  "schema_version": "nirvana.project/v1alpha1",
  "project_id": "prj_example",
  "display_name": "Example project",
  "created_at": "2026-08-25T00:00:00Z",
  "lifecycle": "active",
  "workspace": { "workspace_id": "wsp_example", "relative_root": ".", "kind": "local" },
  "scope": "merge",
  "orchestration_mode": "always"
}
```

A Conversation stores visible messages and references to Runs. A provider session ID is a technical handle and does not replace a Conversation.

## 9. Schema compatibility

- Readers ignore unknown fields and preserve extensions when they reserialize.
- Upcasters are pure, deterministic and versioned.
- The two previous versions remain readable.
- Breaking changes require a major version, a migrator and a rollback.
- Descriptors and snapshots are immutable during a Run.

## 10. Contract surface (`.nirvana-surface.json`)

Generated by `skills/_shared/lib/surface.ts` and compared by `surface-diff.ts`. It is the set of stable identifiers a consumer binds to (capability id, invocation ref, task, workflow and agent name, employee slug) plus the hash of each one's body. It is deterministic: no generation date, sorted keys, and the file is excluded from its own measurement.

- `schema: 3`. Keys use a literal `/`, never `path.join`, so they are identical on Windows.
- A workflow is keyed by its stem, not its file name: `workflow:workflows/<stem>`, with a lowercase stem, for `.md`, `.yaml` and `.yml`. The encoding is not part of the contract: an invoker does not bind to the extension.
- A capability binds to a workflow without the extension: `workflow:workflows/<ref without .md|.yaml|.yml>`. Tasks and agents keep their usual keys (`task:tasks/x.md`, `agent:agents/y.md`).
- Stem collision (`x.md` + `x.yaml`): a single entry; the `.md` wins the hash and the others go into `collision: ["x.yaml"]`. The flag is metadata for the v6 lint to refuse; it does not enter `surface_hash`.
- `readSurface` normalizes a schema ≤ 2 file to the schema 3 key shape (`normalizeSurface`) without changing the schema number. So `diffSurfaces` still re-establishes the baseline when the schemas differ (zero changes) and, under the same schema, a `.yaml → .md` rename with an identical graph is `content_changed` (patch), never `removed + added + rebound`.
- The 2 → 3 bump happens once in the v6 program. A pack republication with only regenerated surfaces is invisible to the diff, and from then on the migration of content to Markdown shows up as a patch.
