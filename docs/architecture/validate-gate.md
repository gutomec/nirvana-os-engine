# Admission gate: `nrv validate`

Revision date: August 26, 2026, branch `feat/validate-gate-core`.

Every squad, business or mind-clone that enters the library (created by a wizard, installed from a pack, written by hand) goes through a check that admits or rejects it. The command is `nrv validate`, the module is `skills/_shared/lib/verify/`, and this document is the contract: the verb, the exit codes, the JSON, the baselined debt, the `--fix` loop and what does not exist yet.

## The verb changed owners

`nrv validate` used to be a 20-line alias for the machine doctor. It is now the entity gate. The doctor stays in `nrv doctor`, unchanged.

```bash
nrv validate <squad|business|mind-clone> <slug|path> [--fix] [--strict] [--json]
nrv validate <path>                       # the kind comes from the manifest on disk
nrv validate <kind> --all [--fix] [--strict] [--json] [--record [--allow-regression]] [--root <dir>]
nrv validate --pack <content-dir> [<kind>] [--json] [--record]
nrv validate                              # DEPRECATED: runs the doctor, with a warning
```

Kind aliases: `biz` → business, `clone` and `mc` → mind-clone. `nrv verify` is an alias of `nrv validate` in both dispatchers (`bin/nrv` and `skills/harness/scripts/nrv.ts`). `nrv validate-mind-clones` (and `nrv mc-validate`) still exists and delegates to the module, keeping the keys it always printed (`target`, `total`, `ok`, `failed`, `results[].{file, ok, errors, warnings}`) plus `findings`.

`nrv validate` with no arguments at all runs the doctor and prints a deprecation warning on stderr. That holds for one release; after it, the bare form becomes a usage error.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Admitted: no errors outside the baseline, and no warnings under `--strict` |
| 1 | Rejected: at least one error the baseline does not cover |
| 2 | Warnings only, with `--strict` |
| 64 | Usage error, unknown kind or an entity that does not resolve |

64 is `EX_USAGE`. The engine already uses `EXIT.INVALID_ARGS = 4` elsewhere, and `2` was taken by the "needs confirmation" convention; here `2` is the strict verdict, so the usage error moves up to the BSD convention. `--help` prints the table.

## The report

Without `--json`, a table in the style of the `scripts/check-*.ts`: one line per finding with `FAIL`, `WARN`, `DEBT` or `INFO`, the id, the message and the fixer's name when there is one; then the count of criteria that passed and the line `Verdict: ADMITTED` or `REJECTED`.

With `--json`, the schema is `nirvana.verify-report/v1`:

```json
{
  "schema": "nirvana.verify-report/v1",
  "kind": "mind-clone", "slug": "jane-doe", "dir": "…",
  "verdict": "REJECTED",
  "summary": { "errors": 1, "warnings": 3, "debt": 2, "passed": 26 },
  "findings": [{ "id": "…", "severity": "error|warning|info", "autofix": "mechanical|agentic|none",
                 "message": "…", "evidence": "…", "where": "…", "baselined": false, "fixer": "…" }],
  "fixes": [{ "fixer": "…", "finding": "…", "applied": true, "changed_files": ["MANIFEST.yaml"] }],
  "fix_outcome": { "mode": "mechanical", "backup": "…", "rolled_back": false,
                   "before": { "errors": 2, "warnings": 4 }, "after": { "errors": 0, "warnings": 3 } },
  "baseline": { "present": true, "debt": 2 },
  "exit_code": 1, "strict": false, "checked_at": "2026-08-26T…"
}
```

`--all` and `--pack` wrap the entity reports in `nirvana.verify-batch/v1`, with `mode`, `kinds[]`, `entities`, `summary {admitted, rejected, errors, warnings, debt}`, `reports[]` and the same `exit_code`.

Each entity's report is also written to `SQUADS_STATE_DIR/<slug>/verify.json`. It is state, not product, the same decision as `activated.json`: nothing is written inside the entity. Each check writes an audit event `x_verify_squad`, `x_verify_business` or `x_verify_mind_clone` with the verdict and the counts.

## Error, warning and debt

Three severities. An **error** is what a text edit fixes in a minute: the manifest does not parse, a canonical artifact is missing, the contract surface does not exist. A **warning** is what degrades the entity without making it unusable. **Info** never changes the verdict; it exists to say a check could not run. `registry_absent` is the case: with no indexed registry, the self-retrieval axis is skipped instead of rejecting.

A subset of the criteria is `baselineable`: the facts the validation pipeline produces and that no fixer can invent (`validation_verdict_missing`, `source_material_missing`, `fonte_density_low`, `dna_layers_missing`, `routing_block_missing`, `self_retrieval_miss` and, on the business side, `seat_thin`). A baselineable finding the baseline already records counts as **debt**: it shows in the report as `DEBT` and does not reject. Since 2026-08-28 the list has two entries that **are errors**: `audit_event_unprefixed` and `audit_event_unattributed`, in both catalogs. The reason is the order of the plan in `.nirvana/plans/event-contract.md`. This cut makes the event contract violation **visible** and cut 4 renames the events while preserving the payload, so rejecting the 3 squads that already break the rule (two of them inside published packs) before there is anywhere to migrate to would be exactly the failure the baseline prevents. Outside that pair, an error never becomes debt.

The file is `$NIRVANA_HOME/.nirvana/.verify-baseline.json`:

```json
{ "recorded_at": "…", "imported_from": ["…"], "entities": { "mind-clone:jane-doe": ["validation_verdict_missing"] } }
```

Rules, inherited from `scripts/check-entity-admission.ts`:

- `--record` **merges** per entity. Recording from pack A does not erase what only pack B sees; an entity that was swept and is clean has its record removed; an entity that was not in the sweep is left untouched.
- Recording **refuses** to add debt. If a known entity gained an item, or if a new entity brings debt to a baseline that already exists, the command exits 1, names what grew and writes nothing. `--allow-regression` records anyway, deliberately.
- The two legacy baselines, `.admission-baseline.json` and `.seat-sufficiency-baseline.json`, are imported **once**, on the first read where no verify baseline exists, and stay intact on disk. `no_verdict` becomes `validation_verdict_missing`, `no_source` becomes `source_material_missing`, `thin_seat` becomes `seat_thin:employees/<file>` in the business that owns the seat.
- `--baseline <file>` points to another file (CI, test, pack).

**Day one.** A caller in `mode: "hook"` (wizard, install, activation) that finds no baseline at all records the entity's debt instead of rejecting the whole library at once, and audits `x_verify_baseline_recorded` with `reason: "hook_grandfathering"`. The explicit CLI stays honest: with no baseline, the warning counts.

## The `--fix` loop

A port of `skills/squads/scripts/improve-squad.ts:98-134` without the consensus step; there is no LLM call anywhere in the loop:

1. `check` → the findings with `autofix: "mechanical"` and a declared fixer are the targets.
2. Backup with `fs.cpSync` to `$NIRVANA_HOME/.nirvana/verify-backups/<kind>/<slug>.<ts>/`; the five most recent per entity are kept. Never `rsync`: the CI matrix runs Windows, where it does not exist.
3. The fixers run in the module's fixed order (structure, manifest, routing, files), with `surface_regen` last, because any manifest rewrite changes the surface. A business has one step after it: `protocol_bump_2`, which declares `2.0` only when no error remains (§18.4) and does not change the surface, because `protocol` is part of neither the inputs nor the extracted prose.
4. `check` again.
5. **Rollback** (`rm` + `cpSync`, byte for byte) when a fixer threw, when the manifest stopped parsing, or when an error appeared that did not exist before. The reason goes into `fix_outcome.rollback_reason`.
6. The report shows `before` and `after`.

A second `--fix` run is a no-op by construction: every fixer compares before writing and does not write when there is no difference. The fixers edit YAML through the `yaml` library's document API, so comments, key order and the formatting of untouched nodes survive.

Two limits are not negotiable: **no fixer deletes authored content** (a deprecated file is reported, not removed) and **no fixer fabricates a source or citation**. `source_material_missing` and `fonte_density_low` have no mechanical fixer, and never will.

## The mind-clone catalog

The criteria come from the library numbers measured on 2026-08-26 (555 live clones: 54 without a `routing:` block, 58 without a verdict, 22 with a verdict outside the enum, 59 without `dna_layers`, 357 without a single `^[FONTE:`, 6 with fewer than three layers).

| Criterion | Severity | Fixer |
|---|---|---|
| `manifest_parse` | error | — |
| `manifest_schema` | error | — |
| `manifest_name_mismatch` | error | `manifest_name_sync` |
| `artifact_missing:<path>` | error | — |
| `dna_config_parse` | error | — |
| `agent_md_invalid` | error | — |
| `category_numbered` | error | `category_bare` |
| `domains_item_malformed` | error | — |
| `validation_verdict_unknown` | error | — |
| `dna_schema_layers_incomplete` | error | — |
| `surface_missing` | error | `surface_regen` |
| `artifacts_status_wrong` | warning | `artifacts_status_sync` |
| `routing_block_missing`, `one_liner_missing` | warning (debt) | agentic |
| `one_liner_too_long` | warning | — |
| `domains_count`, `domains_negation`, `domains_slash`, `domains_refuses_conflict` | warning | — |
| `serves_missing`, `serves_too_long`, `not_for_missing` | warning | — |
| `delegates_to_present` | warning | `delegates_to_strip` |
| `validation_verdict_missing`, `source_material_missing` | warning (debt) | — |
| `dna_layers_missing`, `dna_layers_below_min`, `dna_layers_count_drift` | warning | `dna_layers_sync` |
| `fonte_density_low` | warning (debt) | — |
| `source_coverage_unsupported` | warning | — |
| `surface_stale` | warning | `surface_regen` |
| `self_retrieval_miss` | warning (debt) | agentic |
| `registry_absent` | info | — |

Four details are worth reading for anyone extending the catalog:

- **Canonical artifacts**: `agent/AGENT.md`, `agent/SOUL.md`, `agent/DNA-CONFIG.yaml`, `dna/dna-schema.md`. An empty file counts as missing. The first two accept the flat fallback (`AGENT.md` at the clone root), the same tolerance as `index-clones.ts`.
- **Category**: the canonical form is the bare one (`marketing`), not the numbered one (`01-marketing`). The persona validator had the rule inverted; here it follows the live library, and `category_bare` strips the prefix.
- **Item count per layer**, in order of precedence: the layer's `### ` headings, otherwise the top-level list items, otherwise the rows of a Markdown table minus the header, otherwise the paragraphs that open in bold. Measured against the library, this cascade matches the authored `dna_layers` far better than any single rule; counting every list line matched 5 of 490 clones.
- **`^[FONTE:` density**: tags per layer item, minimum 0.5. Zero sources is a sign that the clone might need to declare `ARCHETYPE_PERSONA` instead of getting invented citations, and the message says so.

The Zod schema, `MindCloneManifestSchema` (`skills/_shared/validators/validators.ts`), is a reconciled mirror of `skills/_shared/schemas/mind-clone.schema.json`: `category` in bare kebab-case, a `validation_verdict` enum with the three live values the library already uses (`ARCHETYPE_PERSONA`, `EXTRACTED_FROM_PUBLIC_CORPUS`, `PACKAGED_FROM_EXISTING_DOSSIER`), a `routing` block following `MIND_CLONE_ROUTING_CONTRACT.md`, `delegates_to` tolerated. `mind-clone-schema-parity.test.ts` compares the two files key by key and enum by enum.

## Squad catalog

The library's manifests are sound; the workflows are not. Measured on 2026-08-26 over 204 squads: 0 of 5,774 declared components are missing and 705 of 705 `invoke.ref` resolve, but **160 of 1,740 `task:` and 180 of 2,786 `agent:` point to nothing**, 56 steps carry the prompt inline instead of referencing a task, 15 workflows are orphans, and the graph shows up in eight dialects of which only `steps[]` is in the spec. The catalog exists to name that.

**Severity follows the manifest's protocol.** Under `protocol: "6.0"` the workflow rules are errors; under `"5.0"` the same rules are warnings. That is the whole compatibility promise of this cut: the 204 installed squads keep the verdict they already have, and a squad that opted into v6 enters clean. Three rules break from this on purpose. The body ceiling and the orphan workflow are advice under any protocol (they are facts about authoring, not about the contract), and `distribution_artifacts` is always a warning because an installed pack copy legitimately carries `PROVENANCE.json` and `LICENSE.txt`; rejecting for that would stop the buyer from validating their own library. The table declares the v6 severity (the target state); each finding carries the one that actually applies.

| Criterion | Severity | Fixer |
|---|---|---|
| `manifest_parse` | error | — |
| `manifest_schema` | error | — |
| `capabilities_missing` | error | — |
| `capability_outputs_shape` | error | `outputs_shape_repair` |
| `capability_examples_missing` | error | `caps_examples_not_for` |
| `not_for_too_long` | error in 6.0 · warning in 5.0 | agentic |
| `invoke_ref_unresolved` | error | — |
| `invoke_ref_extension` | error (6.0 only) | `invoke_ref_extension` |
| `components_missing` | error | `components_files_stub` |
| `workflow_parse` | error | — |
| `workflow_twin` | by protocol | `twin_merge` |
| `workflow_inline_prose` | by protocol | `workflow_inline_prose_to_body` |
| `workflow_ref_unresolved` | by protocol | `workflow_refs_repair` |
| `workflow_step_id_duplicate` | by protocol | — |
| `workflow_dangling_requires` | by protocol | — |
| `workflow_requires_by_output` | by protocol | `requires_by_output_name` |
| `workflow_cycle` | by protocol | — |
| `workflow_shape_legacy` | by protocol | `workflow_normalize_shape` |
| `workflow_stem_case` | by protocol | — |
| `surface_missing` | error | `surface_regen` |
| `outputs_pollution` | error | — |
| `audit_event_unprefixed` | error (debt) | — |
| `audit_event_unattributed` | error (debt) | — |
| `evaluator_missing` | error in 6.0 · warning in 5.0 | agentic |
| `surface_stale` | warning | `surface_regen` |
| `workflow_event_router` | informational | — |
| `workflow_orphan` | warning | — |
| `workflow_body_too_long` | warning | — |
| `produces_untyped` | warning | — |
| `fidelity_validated_unproven` | warning | — |
| `portability` | warning | — |
| `routing_metadata_incomplete` | warning (debt) | agentic |
| `requires_no_provider` | warning | — |
| `agent_frontmatter_incomplete` | warning | `agents_frontmatter_repair` |
| `task_acceptance_missing` | warning | `tasks_acceptance_criteria` |
| `dependencies_missing` | warning | `dependencies_synth` |
| `readme_missing` | warning | `readme_scaffold` |
| `not_for_dead` | warning (debt) | — |
| `distribution_artifacts` | warning | — |
| `protocol_below_6` | warning | — |

Anyone extending the catalog needs four details:

- **A single reader.** `skills/squads/lib/workflow-reader.ts` is the only derivation of the graph: `readWorkflow` accepts both encodings (YAML v5, Markdown v6 = frontmatter + body), `normalizeWorkflow` maps each dialect onto the canonical form of §28.1, `lintWorkflow` decides severity by protocol. Validator, auditor, fixer and migration all start here so that none of them disagrees about what a squad's graph is.
- **Nothing is lost.** An unknown top-level key goes to `extensions`, an unknown step key goes to `step.meta`. A dialect goes through `normalizeWorkflow` → `renderCanonicalMarkdown` → `normalizeWorkflow` and comes back as the same object, with every field still there. That is also why the second `--fix` run does not touch a byte: the canonical form is a fixed point of normalization.
- **Nothing is invented.** The fixers rename, move and reshape what already exists: an extension stripped from a ref, the prose of `task: |` carried verbatim into `## <step.id>` in the body, a `depends_on` that named an output rewritten to the step that creates it, a singular `output` promoted to `outputs[]`. `workflow_refs_repair` **renames** when exactly one component matches by case or by `_`↔`-` (the `enterprise-dashboard` case) and **never creates a stub**: writing the missing task would be fabricating the squad's method. A fixer also never turns a `.yaml` into a `.md`. Changing the encoding is a migration, with backup and report (`nrv migrate --to 6`), and the fixer says so instead of acting.
- **`event_routes` is not a DAG.** It is a router: no step order comes out of it. The lint emits `workflow_event_router` as **informational**: it counts the routes, explains the empty `steps[]`, and does not enter the verdict or `passed`. It was a warning until 2026-08-27, which gave two correct squads a permanent finding and REJECTED under `--strict`. Guessing the order is still worse than having none, and the migration still refuses the file without `--force`.

`humanize` went out at the same time. It was the contradiction documented in the inventory: the docs said to declare it, the strict schema rejected it, and the fixer **wrote** the field, so `fix-squad --apply` could turn a valid manifest into an invalid one. The six points of audit criterion 9 now measure the contract the judge actually reads (`c9_acceptance`: the share of capabilities with `acceptance[]` or with an invoked task declaring `## Acceptance Criteria`), the total is still 100, and the useful half of the fixer became `outputs_shape_repair`.

## Business catalog

The table in §16.2 of `skills/businesses/BUSINESS_PROTOCOL_V2.md` **is** this catalog: 18 errors and 23 warnings, same ids, same severity, same autofix class, same baselineable mark. `skills/businesses/tests/protocol-v2-spec-parity.test.ts` compares the two sets line by line, in both directions. The spec is the document, the module is the execution, and a criterion on only one side is a red test. That is why the business module declares no `info` criterion: §16.2 only has errors and warnings, so the self-retrieval axis is skipped silently when the business is not in the registry, instead of emitting `registry_absent` as the clone module does.

The numbers that shaped the criteria (61 businesses, 581 seats, 2026-08-26): no manifest and no seat fails Zod, so nothing here is about malformed YAML. 566 seats declare a `self_score_contract` no code reads, 475 a `heartbeat` no scheduler ever ran, 30 manifests and 201 seats an empty `squads_authorized` that the spec read as "all" and the prompt read as "none", 61 an `employee_count` that the registry recomputes; 7 manifests keep `auto_routes` in the wrong file and 38 businesses ship no README.

**Errors**: `manifest_parse`, `manifest_schema` (`manifest_schema_repair`), `protocol_unsupported`, `employees_present`, `employee_frontmatter_invalid` (`employee_frontmatter_repair`, only when the block is missing entirely; rewriting a header a human wrote is authorship), `intake_exactly_one` (`intake_from_chart_root`, only with zero intakes), `org_chart_missing` and `org_chart_inconsistent` (`org_chart_repair`), `antagonist_bp7`, `auto_route_unknown_employee`, `auto_route_in_manifest` (`auto_routes_relocate`), `pinned_clone_unresolved`, `acceptance_invalid` (`acceptance_normalize`), `surface_missing` (`surface_regen`), `dna_symlink_dangling`, `outputs_pollution`, `audit_event_unprefixed` (debt), `audit_event_unattributed` (debt).

**Warnings**: `protocol_v1` (`protocol_bump_2`), `employee_count_authored` (`employee_count_strip`), `deprecated_field:<field>` (the fixer varies per field: `heartbeat_strip`, `acceptance_from_self_score`, `draws_from_to_assigned`, `dna_reference_to_pin` or `deprecated_field_strip`), `deprecated_file:<file>` (reported, never deleted), `squads_authorized_empty` (`squads_authorized_empty_strip`), `squads_ref_unknown`, `acceptance_missing` (agentic), `routing_metadata_incomplete` (agentic), `description_short` (agentic), `auto_route_never_fires`, `auto_route_catch_all` (`catch_all_to_default_employee`), `seat_thin` (debt), `self_retrieval_miss` (debt), `readme_missing` (`readme_business_scaffold`), `readme_thin` (agentic), `memory_missing` (`memory_seed`), `runtime_requirements_default` (`runtime_requirements_business_default`), `type_mind_clone_without_pin`, `type_flag_mismatch` (`type_flag_sync`), `dna_dir_present` (`dna_dir_to_bindings`), `surface_stale` (`surface_regen`), `operation_mode_unsupported`, `legacy_partial`.

The fixers live in `skills/businesses/lib/business-fixers.js` (CJS with a dispatch table, like the squads' `mechanical-fixers.js`), and the audit scorer (`business-audit-criteria.js`) emits the same names in `fixable_diff.kind`, plus `fixable_diff.class` saying who can apply it (`mechanical`, `agentic`, `none`). A `fixable_diff` that named a repair with no applier was the previous defect; now both surfaces call the same table.

Seat frontmatter is edited by `skills/_shared/lib/frontmatter-edit.ts`, which rewrites **only** the `---` block and reassembles the file around the original slice of the body. `business.yaml`, `org-chart.yaml` and `routing.yaml` are rewritten whole through the `yaml` document API: comments and key order survive, except a comment attached to a key the fixer removes, which leaves with it.

Measurement of `nrv validate business --all` over a copy of the installed library (2026-08-26, 61 businesses, 0.8 s without self-retrieval and 4.3 s with it): 53 admitted, 8 rejected, 31 errors (7 `auto_route_in_manifest` and 24 `auto_route_unknown_employee`), 1,262 warnings, 15 businesses with `self_retrieval_miss`. A `--fix` over the same copy applied 578 repairs in 3.2 s, with no rollback, with all 61 still loading through the loader, and the second run changed zero bytes.

## Everything in process

`verifyEntity`, `verifyAll` and `verifyPack` are function calls. No spawn: `business-audit-criteria.js` starts `loader.ts` per business with a 30 s timeout, and `--all` over 555 clones cannot inherit that. The self-retrieval axis uses the shared `runGate` (`skills/_shared/scripts/self-retrieval-gate.ts`) with `reindex: false`, and a BM25 index is cached per registry object so a batch does not rebuild the corpus once per entity. `--no-retrieval` turns the whole axis off.

Glance calls the same module: `GET /api/mind-clones/validate?slug=…` answers for one clone and `GET /api/mind-clones/validate-all` for the library, keeping `ok`, `errors` and `warnings` and adding `findings`. Both routes run without self-retrieval and without writing state.

## The four hooks

An entity enters the system at four moments, and now all four go through the same door: `verifyHook` (`skills/_shared/lib/verify/hooks.ts`).

| Moment | Where | Flag off | Flag on |
|---|---|---|---|
| Creation | `init-squad.ts`, `init-business.ts` | mechanical repair and the verdict printed | a remaining error deletes the scaffold |
| Install | `installer.ts` (on the staging copy), `install-content.ts` (per entity, before the first mirroring) | warns and installs | refuses; nothing is written |
| Activation | `nrv activate` (before installing dependencies) | warns and activates | refuses before touching any dependency |
| Pack build | `check-entity-admission.ts`, `check-seat-sufficiency.ts` | wrappers of `verifyPack`/`verifyAll` with frozen flags, output and exit codes | — |

Three rules keep a hook from breaking a buyer's machine:

1. **Off by default.** `verify.mode` ships as `report` and `verify.enforce_on_install` / `verify.enforce_on_activate` ship as `false`. With the defaults, every hook proceeds; creation shows the author what it found, and install and activation only speak when they refuse, because the buyer has nothing to do with an authoring finding (since 0.19.14). `verify.mode: block` turns all three on at once.
2. **Grandfathering.** In `mode: "hook"`, a machine with no baseline **records** the debt it finds (`x_verify_baseline_recorded`, `reason: hook_grandfathering`) instead of rejecting what was already installed. Only `baselineable` criteria become debt; an error not marked baselineable never does.
3. **Documented escape.** `--skip-validate` on install, `--skip-verify` on activation and creation. A hook also never throws: an internal failure becomes `ran: false` with the reason, and the caller proceeds.

Creation is the only hook that rejects by default, for two reasons: `init-business.ts` already deleted the scaffold when the loader failed, and the hook runs `fix: "mechanical"` **before** judging. A scaffold is authored content minus what the **engine** owns: the components the manifest declares and `.nirvana-surface.json`, which is a hash of files that only exist after the wizard writes. Repairing that is what turns a freshly created squad from REJECTED into ADMITTED; what the fixers cannot repair is a broken scaffold, and a broken scaffold is deleted.

## `--fix=agentic`

`skills/_shared/lib/verify/agentic.ts`. The mechanical fixers repair **shape**; what they cannot write is **meaning**: a description that carries a routing signal, `example_briefs` someone would actually type, a clone's `routing:` block. Those findings are `autofix: "agentic"`.

The loop: mechanical pass first (never ask the model for what a fixer writes for free) → staging copy of the entity → `runHeadless` from `host-agent-driver` with `scope-guard` in the prompt → re-check **on the copy** → accept only if errors did not grow **and** at least one target finding went away → back up the real entity and copy over it. When the target was routing metadata (`one_liner`, `domains`, `serves`, `description`), `self-retrieval-gate` runs after the copy and a rejection restores the backup.

Spending cap in `--budget-usd` (default 3) and clock in `--timeout-min` (default 15). **Nothing runs without `--yes`**: without it the command exits with **exit 2** quoting the cap. Confirmation belongs to the request, not the machine, so the answer is the same everywhere. A ledger row (`openAgenticRun({ targetKind: "verify-fix" })`) and the `x_verify_fix_started` / `x_verify_fix_finished` pair make the spend visible. Off under `--pack` and when there is no runtime on the PATH.

## In Glance

`GET /api/v1/verify/<kind>/<slug>` answers with a `nirvana.verify-report/v1`. It runs in a **child process** with a clock ceiling (`NIRVANA_GLANCE_VERIFY_TIMEOUT_MS`, default 20 s), never on the event loop: the cockpit is a single thread, and a slow entity would freeze every other panel. Ceiling exceeded = `504`; unknown entity = `404`; any method other than GET = `405`. No `--fix`, no `--record`, no self-retrieval.

Repair is a separate action: `POST /api/actions/verify-fix` (`mutating: true`), with a confirmation in the panel before anything leaves the browser. The squad, business and mind-clone panels gained a **Verify** button and, when there is a finding with a mechanical fixer, **Fix (--fix)**.

`nrv doctor` gained a **Protocol** section with the library counts (squads per protocol, businesses on 1.0 and with retired fields). It is **WARN, never FAIL**: CI reads `doctor >= 2` as a broken machine, and a library mid-migration is everyone's normal state during the rollout. Blocking is `nrv validate`'s job.

## What does not exist yet

- **Batch ledger for agentic repair**: `--fix=agentic` runs one entity at a time; `--all --fix=agentic` asks for confirmation on the first and stops.
