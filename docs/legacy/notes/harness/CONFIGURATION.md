# harness skill · Configuration Reference

> Everything that can be configured in this skill, where, and the effect of each variable.
> Last updated: 2026-05-03 (refactor: raised budget + Stage -1 + v4 inferred).

---

## 1. Where the configuration lives

4 sources, in order of precedence (the first one wins):

1. **`ctx` argument** passed to `route(brief, ctx)` (programmatic API)
2. **CLI flags** of the scripts (`--threshold`, `--budget`)
3. **`config.yaml`** local (`~/.nirvana/skills/harness/config.yaml`)
4. **Environment variables** (`~/.env`)
5. **Hardcoded defaults** in `lib/router.js`

`config.yaml` is the canonical place to change global behavior. `~/.env` overrides only a few specific values (budget caps and thresholds; see §3).

---

## 2. `config.yaml`: all fields

Path: `~/.nirvana/skills/harness/config.yaml`. Current state after MAX POWER MODE:

```yaml
budget:
  default_max_cost_usd: 50.0
  default_max_tokens: 1000000
  default_max_handoffs: 100
  default_max_duration_seconds: 7200
  on_budget_exceeded: warn
  auto_invoke_budget_usd: 25.0

baselines:
  squad_capability_usd: 0.30
  business_usd: 0.80
  per_handoff_usd: 0.05

routing:
  match_high_threshold: 0.80
  match_high_lead: 0.15
  match_ambiguous_threshold: 0.60
  match_ambiguous_window: 0.15

audit:
  retention_days: 90
```

### `budget` block

| Field | Current default | Purpose |
|---|---|---|
| `default_max_cost_usd` | `50.0` | Cost cap per invocation. Stage 4 aborts/warns if the estimate exceeds it. **Was 2.0 before MAX POWER.** |
| `default_max_tokens` | `1000000` (1M) | Token cap. **Was 200K.** |
| `default_max_handoffs` | `100` | Cap on handoffs between agents. |
| `default_max_duration_seconds` | `7200` (2h) | Total timeout of the invocation. |
| `on_budget_exceeded` | `warn` | `abort` (stops everything), `warn` (warns but continues), `escalate` (asks for human confirmation). **Was `abort` before; now `warn` so long pipelines do not break.** |
| `auto_invoke_budget_usd` | `25.0` | Cap for automatic invocations (no human confirmation). Above it, escalate. |

### `baselines` block

Estimates used in Stage 4 to predict cost before dispatching:

| Field | Default | Purpose |
|---|---|---|
| `squad_capability_usd` | `0.30` | Average cost of invoking 1 squad capability |
| `business_usd` | `0.80` | Average cost of dispatching 1 brief to 1 business |
| `per_handoff_usd` | `0.05` | Aggregate cost per handoff (adds up in long pipelines) |

### `routing` block

Stage 3 thresholds (HIGH / AMBIGUOUS / NO_MATCH decision):

| Field | Default | Purpose |
|---|---|---|
| `match_high_threshold` | `0.80` | Minimum normalized score for HIGH (top must be ≥ this value) |
| `match_high_lead` | `0.15` | Minimum lead of the top over the second (top - second ≥ this value for HIGH) |
| `match_ambiguous_threshold` | `0.60` | Minimum score to enter the AMBIGUOUS cluster |
| `match_ambiguous_window` | `0.15` | Width of the cluster window (top - second ≤ this value → AMBIGUOUS) |

### `audit` block

| Field | Default | Purpose |
|---|---|---|
| `retention_days` | `90` | How many days of jsonl logs to keep in `${HARNESS_LOGS_DIR}/` |

---

## 3. Environment variables: overrides

Set in `~/.env` and read by `lib/router.js` (they override `config.yaml` when present):

### Budget caps

| Variable | Default in .env | Purpose |
|---|---|---|
| `HARNESS_DEFAULT_MAX_COST_USD` | `50` | Overrides `budget.default_max_cost_usd` |
| `HARNESS_DEFAULT_MAX_TOKENS` | `1000000` | Overrides `budget.default_max_tokens` |
| `HARNESS_DEFAULT_MAX_HANDOFFS` | `100` | Overrides `budget.default_max_handoffs` |
| `HARNESS_DEFAULT_MAX_DURATION_SECONDS` | `7200` | Overrides `budget.default_max_duration_seconds` |
| `HARNESS_ON_BUDGET_EXCEEDED` | `warn` | Overrides `budget.on_budget_exceeded` |
| `HARNESS_AUTO_INVOKE_BUDGET_USD` | `25` | Overrides `budget.auto_invoke_budget_usd` |

### Routing thresholds

> Doc↔code honesty: the current `lib/router.js` **reads no env var** (`grep process.env lib/router.js` = empty). The thresholds come from `DEFAULT_THRESHOLDS` (frozen) and from `STAGE0_KEYWORD_THRESHOLD = 1.0`; the only real override is programmatic, through `opts.thresholds` / `ctx.stage0Threshold`. The env vars below were documented as an intention but **are not wired**. Do not use them expecting an effect.

| Control | Real value (in code) | Real override |
|---|---|---|
| `match_high_threshold` | `0.80` (`DEFAULT_THRESHOLDS`) | `opts.thresholds.match_high_threshold` (programmatic) |
| `match_ambiguous_threshold` | `0.60` (`DEFAULT_THRESHOLDS`) | `opts.thresholds.match_ambiguous_threshold` (programmatic) |
| Stage 0 keyword threshold | `1.0` (`STAGE0_KEYWORD_THRESHOLD`, exact match) | `ctx.stage0Threshold` / `opts.threshold` (programmatic) |
| Stage -1 enabled | `true` | `ctx.disableStageMinus1` (programmatic) |

### Telemetry / paths

| Variable | Default | Purpose |
|---|---|---|
| `HARNESS_TELEMETRY` | `jsonl` | Format: `jsonl` (local file), `otel` (real OTel export, still a stub) |
| `HARNESS_LOGS_DIR` | `~/.harness-logs` | Directory where the audit jsonl is written |

---

## 4. 6-stage pipeline: controls per stage

### Stage -1: meta-intent detection

Detects broad briefs (multi-business, launch, audit) and short-circuits them to `business.project.orchestrate`.

| Control | Where | Purpose |
|---|---|---|
| `HARNESS_STAGE_MINUS_1_ENABLED` (env) | env | Turns it on/off (default ON) |
| `ctx.disableStageMinus1` | programmatic | Turns it off per call |
| `ctx.metaActionVerbsThreshold` | programmatic | Min distinct verbs (default 3) |
| `ctx.metaSeparatorsThreshold` | programmatic | Min separators `,/+/e/and` (default 2) |
| `META_INTENT_KEYWORDS[]` | hardcoded `lib/router.js` | Edit the code to add orchestration keywords (currently 35+ entries, PT-BR + EN) |
| `META_ACTION_VERBS[]` | hardcoded | Edit to add canonical verbs |

### Stage 0: business auto_route short-circuit

Pattern matching against `business.routing.auto_routes[]`.

| Control | Where | Purpose |
|---|---|---|
| `HARNESS_STAGE0_KEYWORD_THRESHOLD` | env (NOT read) | Documented but not wired; the router does not read env. Real value `1.0` (exact match), in code. |
| `ctx.stage0Threshold` / `opts.threshold` | programmatic | Real per-call override (default `1.0`) |
| `PREMIUM_BRIEF_KEYWORDS[]` | hardcoded `lib/router.js` | List of words (awwwards, cinematic, webgl, gsap, ...) that make Stage 0 get **bypassed**, forcing the brief into Stage 2 BM25 where premium squads win |

### Stage 1: intent classify

Verb-set heuristic: WORK / RUN_ORG / BOTH.

| Control | Where | Purpose |
|---|---|---|
| `WORK_VERBS[]` / `RUN_ORG_VERBS[]` | hardcoded `lib/router.js` | Edit to change the classification |
| `ctx.classifier` | programmatic | Plug in an external LLM (receives the brief, returns `{intent, domains, verbs, confidence}`) |
| `ctx.knownDomains[]` | programmatic | Overrides the set of domains accepted for extraction |

### Stage 2: BM25

Searches the registry of squads + businesses + v4 inferred capabilities.

| Control | Where | Purpose |
|---|---|---|
| `score_boost` per capability | squad.yaml manifest | Multiplies the score (default 1.0; premium = 1.2 inferred) |
| `not_for[]` per capability | manifest | Phrases that penalize the match (multiplier 0.4) |
| `DEFAULT_THRESHOLDS.not_for_penalty` | hardcoded | Penalty multiplier (default 0.4) |
| `topK` | programmatic through `ctx` | How many candidates to return (default 10) |

### Stage 3: decision

Signals HIGH/AMBIGUOUS/NO_MATCH using the thresholds from `config.yaml#routing`.

### Stage 4: budget pre-flight

Estimates cost before dispatching. Aborts or warns according to `on_budget_exceeded`.

### Stage 5: invocation plan

Lazy: produces the plan JSON. The adapter (Claude Code, Codex, Antigravity) dispatches through its native primitive.

| Control | Where | Purpose |
|---|---|---|
| `ctx.runtime` | programmatic | `'claude-code' | 'codex' | 'antigravity-cli'`; affects `adapter_hint` in the plan |
| `max_handoff_tokens` | hardcoded `stage5Invoke` | Default 800; maximum size of the handoff_artifact |

---

## 5. CLI scripts: flags

### `find.ts "<brief>" [options]`

Routes 1 brief and shows the top matches.

| Flag | Default | Purpose |
|---|---|---|
| `<brief>` (positional) | required | Free text |
| `--json` | (off) | Full JSON output of the 6 stages |

### `route.ts "<brief>"`

Same as `find.ts --json`.

### `validate.ts`

Validates config.yaml + smoke test of the 6 phases.

### `index.ts`

Currently a no-op: `lib/registry-loader.js` is lazy and reads the registries from fixed paths.

---

## 6. Programmatic API: ctx options

```javascript
const router = require('~/.nirvana/skills/harness/lib/router');

const decision = await router.route(brief, {
  // Registries (default: load from ~/.{businesses,squads}-registry.json)
  registries: { squads, businesses },

  // Thresholds (override config.yaml)
  thresholds: {
    match_high_threshold: 0.85,
    match_high_lead: 0.20,
    match_ambiguous_threshold: 0.65,
    match_ambiguous_window: 0.10,
    not_for_penalty: 0.5,
  },

  // Budget (override config.yaml)
  budget: {
    default_max_cost_usd: 100,
    default_max_tokens: 2000000,
  },

  // Stage controls
  disableStageMinus1: false,
  metaActionVerbsThreshold: 3,
  metaSeparatorsThreshold: 2,
  stage0Threshold: 1.0,            // default (exact match); lower it (e.g. 0.5) for partial matches

  // Stage 1 LLM classifier override
  classifier: async (brief, ctx) => ({
    intent: 'WORK',
    domains: ['marketing'],
    verbs: ['create'],
    confidence: 0.92,
  }),

  // Stage 1 known domains
  knownDomains: ['marketing', 'sales', 'design'],

  // Runtime hint for Stage 5
  runtime: 'claude-code',
});
```

---

## 7. Premium routing: PREMIUM_BRIEF_KEYWORDS

Hardcoded list in `lib/router.js`. When the brief contains any of these words, Stage 0 is **bypassed** (it does not short-circuit) and the brief goes straight to Stage 2 BM25.

Current:
```
EN: awwwards, singularity, cinematic, webgl, gsap, three.js, scroll-driven, parallax, award-winning, award winning, production-ready, premium quality, agency-grade, agency grade, high-fidelity, pixel-perfect
```

Why it exists: without it, Stage 0 (threshold `1.0`, exact match) matches against `business.routing.auto_routes[].pattern` BEFORE BM25 reaches the premium squads (awwwards-singularity-studio etc.). With the list, the premium brief goes to Stage 2, where awwwards wins with `score_boost: 1.2`.

To add words: edit the array in `lib/router.js`.

---

## 8. How to change the configuration

### Raise the budget for a large project

```bash
echo 'HARNESS_DEFAULT_MAX_COST_USD=100' >> ~/.env
echo 'HARNESS_DEFAULT_MAX_TOKENS=2000000' >> ~/.env
source ~/.env
```

OR edit `config.yaml`:

```yaml
budget:
  default_max_cost_usd: 100
  default_max_tokens: 2000000
```

### Force abort instead of warn

```bash
echo 'HARNESS_ON_BUDGET_EXCEEDED=abort' >> ~/.env
```

### Make Stage 3 more conservative (fewer HIGH, more AMBIGUOUS)

```bash
echo 'HARNESS_MATCH_HIGH_THRESHOLD=0.90' >> ~/.env
echo 'HARNESS_MATCH_AMBIGUOUS_THRESHOLD=0.70' >> ~/.env
```

### Turn off Stage -1 (debug)

```bash
echo 'HARNESS_STAGE_MINUS_1_ENABLED=false' >> ~/.env
```

OR through ctx:
```javascript
router.route(brief, { disableStageMinus1: true })
```

### Add a new runtime (cursor, aider)

1. Edit `~/.nirvana/skills/_shared/validators/validators.{ts,py}` and add it to the `Runtime` enum
2. Create `~/.nirvana/skills/_shared/adapters/<runtime>.md`
3. Update `lib/router.js#stage5Invoke` to detect `ctx.runtime === '<id>'`

---

## 9. Defaults and limits

| Limit | Value |
|---|---|
| `topK` (Stage 2 candidates) | 10 |
| `max_handoff_tokens` (Stage 5) | 800 |
| `not_for_penalty` (multiplier) | 0.4 |
| Budget timeout safety | 2× `default_max_duration_seconds` (4h hard limit) |

---

## 10. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Stage 0 always wins (specialists hijacking) | Rare with threshold `1.0` (exact match) | To loosen it, pass `ctx.stage0Threshold` programmatically; the router does not read env vars |
| Stage -1 over-matching | Defaults too permissive | Raise `metaActionVerbsThreshold` to 4 |
| Awwwards not discovered | Brief without premium keywords | Use "cinematic", "awwwards", etc. (PREMIUM_BRIEF_KEYWORDS) |
| Low BM25 score | Short description or weak examples | Pad the description to ≥20 chars; add 2-3 examples close to the user's vocabulary |
| Budget aborts too early | Low cap | Raise `HARNESS_DEFAULT_MAX_COST_USD` |
| `NO_MATCH` on everything | Empty registries | `bash ~/.nirvana/skills/{businesses,squads}/scripts/index-*.sh` |
| Empty audit log | Permissions or wrong path | `mkdir -p $HARNESS_LOGS_DIR && chmod 755 $HARNESS_LOGS_DIR` |

---

## References

- **SKILL.md**: the skill's entry point
- **README.md**: overview + tutorials
- **HARNESS_PROTOCOL_V1.md**: full spec
- **lib/router.js**: implementation of the 6 stages
- **lib/bm25.js**: in-process BM25
- **~/.nirvana/skills/businesses/CONFIGURATION.md**: registry consumed in Stage 0 + Stage 2
- **~/.nirvana/skills/squads/CONFIGURATION.md**: registry consumed in Stage 2
- **${MAESTRO_DIR}/CONFIGURATION.md**: config of the downstream orchestrator
