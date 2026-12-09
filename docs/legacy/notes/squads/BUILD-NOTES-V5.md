# Squad Protocol Engine: v4 → v5 build notes

## Summary

The `squads` skill was upgraded from "operational v4" to "operational,
capabilities-aware v5", keeping full compatibility with the existing v4
ecosystem (~133 squads).

No new external dependencies. Everything runs on a fresh install with
`node>=18` and `python3>=3.8` (validators centralized in
`~/.nirvana/skills/_shared/validators/`).

---

## What changed

| Area | v4 | v5 |
|------|----|----|
| Default manifest | `protocol: "4.0"` | `protocol: "5.0"` |
| Discovery | `find ${SQUADS_DIR} -name squad.yaml` | Registry + BM25 + capabilities |
| Capability declaration | (does not exist) | `capabilities[]` required |
| Routing | manual or keyword | 3 signals (HIGH/AMBIGUOUS/NO_MATCH) |
| Humanization | implicit | P11 + `humanize: true/false` per capability |
| Telemetry | optional | `telemetry_otel` in `features_optional` |

### New files

- `templates/squad.yaml.tmpl`: default v5 template (replaces the v4 one).
- `templates/squad-v4.yaml.tmpl`: v4 template kept for legacy.
- `templates/capability-block.tmpl`: reusable capability snippet.
- `lib/registry.js`: indexer + scan/build/write/rebuild.
- `lib/capability-validator.js`: structural, pydantic-backed validator.
- `references/12-v5-capabilities.md`: operational guide to capabilities.
- `references/13-v5-registry.md`: registry guide + troubleshooting.
- `references/15-creation-wizard.md`: 4-round creation flow.
- `scripts/init-squad.ts`: deterministic scaffold.
- `scripts/index-squads.ts`: bash wrapper for the registry.
- `scripts/list-squads.ts`: formatted registry table.
- `tests/smoke-v5.ts`: E2E smoke test.
- `BUILD-NOTES-V5.md`: this file.

### Updated files

- `scripts/validate-squad.ts`: v5/v4 branch based on `protocol:`.
- `references/02-creation.md`: generates v5 by default.

### Preserved files (unchanged)

- `SKILL.md`: was already on v5 (earlier update).
- `lib/output-resolver.js`, `lib/adapter-loader.js`, etc.
- Adapters in `adapters/` (being progressively replaced by the
  centralized ones in `_shared/adapters/`).
- `references/01-discovery.md`, `03-validation.md`, ..., `11-adapters-guide.md`.

---

## Breaking changes

**None.** The intent was explicit: zero breaking changes.

- v4 squads (`protocol: "4.0"`) still validate, list and run.
- The registry indexes v4 squads (with `capabilities: []`), but they do not
  show up in a search by capability_id (expected).
- `validate-squad.ts` detects `protocol:` automatically and uses the
  matching branch.
- The default template changed from v4 to v5, but users who need
  v4 still have `templates/squad-v4.yaml.tmpl` at hand.

---

## Upgrade path for existing v4 squads

Suggested manual command (the implementation is left for the next wave):

```bash
*squad migrate <name> --to v5
```

Steps the migrator must run:

1. Read `${SQUADS_DIR}/<name>/squad.yaml`.
2. Bump `protocol: "5.0"`.
3. Infer 1 initial capability from `description` + `tags`.
   Suggest an id in the form `<primary-tag>.<name>.run` as a placeholder.
4. Generate `examples[]` from `description` (LLM-assisted).
5. Move or symlink to `${SQUADS_DIR}/<name>/`.
6. Run `validate-squad.ts` on the new path.
7. Idempotent: running it again duplicates nothing.

The migration is **opt-in**. We did not touch the 133 existing v4 squads
during this build; the user decides when to migrate each one.

---

## How the fresh-install system works

On a new machine with `claude-code` (or `codex`, or `gemini-cli`),
with no pre-existing dotfiles:

1. SKILL.md is discovered through the default path.
2. The first invocation creates `${SQUADS_DIR}/` (idempotent mkdir).
3. An initial empty registry in `${SQUADS_REGISTRY_PATH}` (structure only).
4. Validators use `~/.nirvana/skills/_shared/validators/validators.py`
   through `python3 -c "import importlib.util; ..."` (no package
   install needed). Pydantic already ships with typical Python installs via brew /
   pyenv. If it is missing, the structural fallback still works.
5. YAML parser bundled in `~/.nirvana/skills/squads/node_modules/yaml`.

Zero `npm install`. Zero `pip install`. Zero internet at runtime.

---

## Known limits

1. **`humanize: true/false` is only documented**, not yet enforced
   by the wrapper. P11 stays as a capability contract; the runtime
   decides whether to apply it. When the harness humanization pipeline is
   turned on, the squads do not need to change.
2. **BM25 is "lite"** inside the smoke test (TF-IDF + score_boost). The
   production harness can swap it for Lunr.js / FlexSearch without changing
   the shape of the registry.
3. **The v4→v5 migrator is not implemented**, only documented.
4. **`scripts/activate-squad.ts` was not touched**; it stays on v4. The
   registry rebuild is the only "activation" step needed in v5.
5. **Adapters in `~/.nirvana/skills/_shared/adapters/` (canonical v5 layer)** (claude-code,
   codex, gemini-cli, cursor, antigravity) still exist. SKILL.md
   already points to `_shared/adapters/` as the source of truth. The
   local adapters can be deleted in a future wave.

---

## Tests

```bash
bun ~/.nirvana/skills/squads/tests/smoke-v5.ts
```

Expected output (all PASS):

```
==== Squad v5 Smoke Test ====
[PASS] T1: pilot v5 squad.yaml exists
[PASS] T2: validate-squad.ts PASS on pilot
[PASS] T3: registry rebuilt and contains sales-funnel-masters
[PASS] T4: capability-validator.js validateAll PASS
[PASS] T5: BM25 search 'criar funil de vendas' → marketing.funnel.create
==== Result: 5 passed, 0 failed ====
```

Current status: **5/5 PASS** on the pilot `${SQUADS_DIR}/sales-funnel-masters`
(7 declared capabilities, 21 agents, 42 tasks, 6 workflows).

---

## Quick verification commands

```bash
# List every squad in the registry
bun ~/.nirvana/skills/squads/scripts/list-squads.ts

# v5 squads only
bun ~/.nirvana/skills/squads/scripts/list-squads.ts --proto 5.0

# Validate a squad
bun ~/.nirvana/skills/squads/scripts/validate-squad.ts ${SQUADS_DIR}/<name>

# Force a registry rebuild
bun ~/.nirvana/skills/squads/scripts/index-squads.ts

# E2E smoke test
bun ~/.nirvana/skills/squads/tests/smoke-v5.ts
```
