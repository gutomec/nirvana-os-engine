# Harness Skill — Build Notes

## 2026-08-06 — routing-360 state (current)

The routing-360 overhaul (branch `feat/routing-360`, Phases 0-5) rebuilt the
routing and dispatch surface on top of the v1 build below. Summary of what is
true today:

- **Routing** — agentic mode is the default (registry digest + structured
  contract, `lib/agentic-router.ts`); the fast router (`lib/router.js`) grew
  stages -2/-1.5/0.5/-1/2.5/2.7/3.5, coverage NO_MATCH gates, a Unicode
  tokenizer, per-squad docs, keyword/example_briefs field weights, and a
  business-first tiebreak. Dense/BM25 RRF fusion is retired by measurement;
  the dense arm survives only as the opt-in NO_MATCH fallback slot. Truth:
  `references/01-routing.md`.
- **Eval harness** — `tests/routing-eval.test.ts` runs the golden set on
  every suite run (2026-08-06: n=2,963, top-1 98.1%, negatives NO_MATCH
  73.3%); watermark/regression cases locked in `tests/router*.test.ts`.
- **Cascade in code** — Business → Squad → agent-x resolves deterministically
  (`lib/dispatch-cascade.ts`); squad-only routes actually dispatch
  (`lib/squad-exec.ts`); delivery is fail-closed (`lib/delivery-pipeline.ts`,
  exit codes 0/1/2/3/4).
- **Never-stall** — dispatch run-ledger (`lib/run-ledger.ts`) + supervisor
  (`scripts/supervisor.ts`, `nrv supervisor sweep|status|watch`) recover
  stalled runs; every dispatch triggers a lazy sweep.
- **Audit** — closed enum (96 events) + open `x_` namespace; the event table
  in `references/03-audit.md` is GENERATED (`scripts/gen-audit-events-doc.ts`)
  and test-locked. Parity gates: `scripts/check-audit-parity.ts` and
  `scripts/check-skillmd-command-parity.ts`, both `--strict` in `check:all`.
- **Driver** — one canonical 9-runtime driver
  (`_shared/lib/host-agent-driver.ts`) with file-lock and ledger heartbeat;
  the harness copy re-exports it.
- **English source** — comments and agentic instructions are English, gated
  by `scripts/check-english-source.ts --strict`; PT-BR runtime UX strings and
  user-language data (briefs, trigger phrases, content scaffolds) stay
  localized by design.

Everything below this line is the original 2026-05-02 build log, kept as
history — several file inventories and defaults in it no longer match the
tree (see `HARNESS_PROTOCOL_V1.md`'s banner for the spec-level list).

---

## Historical — v1.0 build (2026-05-02)

> Skill `harness` transitioned from spec-only to operational v1.0.
> Built 2026-05-02 on Node 18+ stdlib + Python 3.9+ stdlib only.

## What was delivered

### `lib/` (pure Node.js, zero deps)

- **`bm25.js`**: classic BM25 (k1=1.5, b=0.75) with snake_case-aware tokenization and max-score normalization. ~178 LOC.
- **`registry-loader.js`**: loads `${SQUADS_REGISTRY_PATH}` and `${BUSINESSES_REGISTRY_PATH}` with a graceful fallback (empty stub + warnings) when they are missing. ~136 LOC.
- **`audit.js`**: append-only JSONL in `${HARNESS_LOGS_DIR}/<date>/audit.jsonl`. Closed enum of events (HP2: fails loudly on unknown event names). Includes `rotate(days)` and `readRecent(n)`. ~141 LOC.
- **`budget.js`**: pre-flight estimator with a config.yaml override. Reads YAML through `python3 yaml.safe_load` when available, with an inline parser as fallback. ~201 LOC.
- **`router.js`**: orchestrates the 5 stages: `stage1IntentClassify` (verb heuristic with an async hook for an LLM), `stage2Match` (BM25 with a `not_for` penalty and an intent filter), `stage3Decide` (3 signals), `stage4BudgetCheck`, `stage5Invoke` (builds a lazy plan, does not invoke). ~436 LOC.
- **`bootstrap.js`**: idempotent first-run helper (`mkdir -p ~/.harness-state`, `${HARNESS_LOGS_DIR}/<date>`). ~44 LOC.

### `scripts/`

- **`index.ts`**: reindexes through the squads/businesses skills; creates stubs when they do not exist. ~122 LOC.
- **`find.ts`**: router dry run; human-readable output or `--json`. ~90 LOC.
- **`route.ts`**: full pipeline + invocation plan. Flags: `--dry-run`, `--verbose`, `--json`, `--budget=USD`. ~148 LOC.
- **`validate.ts`**: self-test (bootstrap, modules, registries, BM25, audit, validators present). ~126 LOC.

### `templates/`

- **`intent-classifier-default.md`**: Stage 1 prompt template (Haiku tier), with placeholders `{{BRIEF}}`, `{{KNOWN_DOMAINS}}`, `{{KNOWN_CAPABILITIES}}` and examples.

### `references/` (PT-BR, aligned with squads/businesses)

- **`01-routing.md`**: the 5 stages in detail, HIGH/AMBIGUOUS/NO_MATCH examples, commands. ~213 LOC.
- **`02-budget.md`**: caps, baselines, per-business override, on_exceeded actions. ~150 LOC.
- **`03-audit.md`**: schema, canonical events, common queries, retention. ~169 LOC.

### `tests/`

- **`smoke.ts`**: end to end: validate.ts + 3 queries through find.ts + presence of the audit log + BM25 normalization sanity. PASS 6/6 today on a fresh run.

### `config.yaml`

Defaults as in HARNESS_PROTOCOL_V1.md §5.1. Overrides commented out.

### `SKILL.md` (updated)

Frontmatter preserved. Added:
- "First invocation (auto-bootstrap)" section.
- "Intent classification" table mapping verb → reference → command.
- "Concrete examples" block with 5 real invocations.

## Tests run

```
$ bun tests/smoke.ts
==> validate.ts
    PASS: validate.ts exit 0
==> find.ts on three synthetic queries
    PASS: find.ts 'transcribe this video into text' returned valid decision JSON
    PASS: find.ts 'manage marketing for client X this quarter' returned valid decision JSON
    PASS: find.ts 'audit security of this codebase' returned valid decision JSON
==> audit log written today
    PASS: audit log ${HARNESS_LOGS_DIR}/2026-05-02/audit.jsonl present with 7 events
==> BM25 normalization sanity
    PASS: BM25 max-score normalization (top == 1.0, all in [0,1])

passed: 6
failed: 0
smoke PASS
```

Idempotence verified: 2 consecutive runs of `index.ts` + `smoke.ts`, both PASS with no state changes.

## Accepted trade-offs

1. **Stage 1 LLM call: heuristic by default.** The implementation accepts an async `ctx.classifier(brief, ctx)`, but the default is free (verb-set match). Adapters that want to use Haiku consume the template in `templates/intent-classifier-default.md`. Decision: zero LLM cost by default; the runtime chooses whether to pay.

2. **Stage 5 does NOT invoke, it only plans.** The harness emits `invocation_plan` JSON; the adapter fires it through the Skill tool / `forkSubagent` / Task tool. Decision: a pure harness with no runtime coupling, so it works the same in claude-code, codex and gemini-cli.

3. **YAML parsing: Python first, inline parser as fallback.** `lib/budget.js` tries `python3 yaml.safe_load`; if that fails, it uses a micro parser that covers flat key/value up to 1 level of nesting (enough for `config.yaml`). Decision: zero `npm install`, while keeping the DX when Python is missing.

4. **Empty registries = NO_MATCH with a warning, not an error.** The skill works on a fresh install before the `squads`/`businesses` skills have indexed. Decision: enables top-down TDD (the router can be tested in isolation).

5. **Per-project audit log delegated to the child skills.** The harness only writes to `${HARNESS_LOGS_DIR}/<date>/audit.jsonl` (session). `${PROJECTS_OUTPUT_DIR}/<project>/audit.jsonl` is the responsibility of the caller (squad/business). Decision: the harness does not need to know the project_id.

6. **Adapters/ intentionally left empty.** The `harness/adapters/` directory exists but does not duplicate the files in `_shared/adapters/`. SKILL.md points to `~/.nirvana/skills/_shared/adapters/{claude-code,codex,gemini-cli}.md` as the canonical source. Decision: REUSE (DRY) over a local copy.

## Suggested next steps (non-blocking)

- **Tier 2 embedding discovery.** When Tier 1 (BM25) often lands on legitimate NO_MATCH results, plug in an optional embedding model. Configured through `routing.tier2_embedding: enabled` in `config.yaml` (already reserved in the schema). Not implemented in this v1.0.
- **Telemetry history → dynamic estimate.** `budget.estimate()` uses static baselines today. Replace them with a moving average of the last N runs per target_id, read from `${HARNESS_LOGS_DIR}/`. Aspirational.
- **Real OTel exporter.** Today the "telemetry" is only `audit.emit` (JSONL). When the adapter has an OTel SDK configured, translate the audit events into `harness.brief`/`harness.intent_classification`/etc. spans as in §9. Aspirational.
- **Isolation guard through FS hooks.** §11 prescribes a Read/Write/Edit wrapper that rejects paths outside the project scope. Today the skill trusts the adapter to apply that guard. Plug an explicit hook into `lib/isolation-guard.js` when it becomes a priority.
- **CLI binary.** Add a `bin/harness` shim that dispatches `harness brief|find|index|...` to the scripts. Today it is only exposed through `bash scripts/*.sh`. Cosmetic; the content is ready.
- **Cross-AI parity test.** Run smoke.ts on the 3 runtimes (claude-code, codex, gemini-cli) and check that the `decision JSON` is identical. The skill is runtime-agnostic by construction; the smoke test only checks claude-code.

## Filesystem observed after the build

```
~/.nirvana/skills/harness/
├── BUILD-NOTES.md                 (this file)
├── HARNESS_PROTOCOL_V1.md         (untouched, source of truth)
├── SKILL.md                       (updated: First Invocation, Intent Table, examples)
├── config.yaml                    (zero-deps YAML defaults)
├── adapters/                      (empty, see _shared/adapters/)
├── lib/
│   ├── audit.js
│   ├── bm25.js
│   ├── bootstrap.js
│   ├── budget.js
│   ├── registry-loader.js
│   └── router.js
├── references/
│   ├── 01-routing.md
│   ├── 02-budget.md
│   └── 03-audit.md
├── schemas/                       (empty, REUSE _shared/schemas/)
├── scripts/
│   ├── find.ts
│   ├── index.ts
│   ├── route.ts
│   └── validate.ts
├── templates/
│   └── intent-classifier-default.md
└── tests/
    └── smoke.ts

~/.harness-state/                  (created by bootstrap)
${HARNESS_LOGS_DIR}/2026-05-02/audit.jsonl   (created by audit.emit)
${SQUADS_REGISTRY_PATH}            (stub, populated when squads indexes)
${BUSINESSES_REGISTRY_PATH}        (stub, populated when businesses indexes)
```

## Numbers

| Metric | Value |
|---|---|
| New LOC (excluding HARNESS_PROTOCOL_V1.md) | ~2650 |
| Files created | 14 (+ SKILL.md update) |
| External dependencies | 0 (Node stdlib + Python stdlib) |
| Smoke test | 6/6 PASS |
| Idempotence | verified (2 runs with no side effects) |
