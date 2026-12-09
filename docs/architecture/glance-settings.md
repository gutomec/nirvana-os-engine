# Settings in Glance

Revision date: August 26, 2026, branch `feat/glance-settings-panel`.

The Glance "Settings" panel turns the engine on and off and tunes it from the interface, on top of the settings core described in [Settings](configuration.md). Everything `nrv config` does has an API and a screen: the same resolution, the same files, the same audit event. This document is the panel's contract: what it shows, how it writes, when a change applies and what stays read-only.

## One tab, two sources

The gear in the header opens a modal with two families of tabs, labeled on the tab bar itself:

- **Engine**: the keys of `skills/_shared/lib/settings-schema.ts`, grouped by section in schema order. It is the main section and the only one that edits `.nirvana/config.yaml`.
- **Environment (.env)**: the section that already existed, with its previous behavior, for what has no key in the schema: secrets (API keys, OAuth token), library scope (`NIRVANA_SCOPE`, includes and excludes), paths, verbosity, the legacy host defaults and `LLM_CASCADE`, plus the runtime rules (`USE_*`, `NOT_USE_*`).

There is no second place for the same thing. The variables that became schema keys (`NIRVANA_MODEL`, `NIRVANA_ROUTING_MODE`, `NIRVANA_DNA_INJECTION`, `NIRVANA_STALL_THRESHOLD_MS`) left the `.env` list; a line with one of them that still exists in a `.env` keeps applying, because the variable wins, and it shows up in the Engine section as a pinned key.

## What the panel shows, group by group

| Group | Keys |
|---|---|
| Multi-target | `multi_target.enabled` |
| Gauntlet | `gauntlet.default_mode`, `default_intensity`, `evaluator`, `business_allowlist`, `business_kill_switch`, `auto_allowed` |
| Execution | `execution.default_runtime`, `model`, `dna_injection`, `headless_skip_permissions` |
| Briefing | `briefing.template`, `briefing.altitude` |
| Glance | `glance.execution`, `maestro_max_budget_usd` |
| Runtime | `runtime.provider_catalog_dir`, `allow_stale_catalog` |
| Routing | `routing.mode`, `dense`, `on_router_failure` |
| Supervisor | `supervisor.progress_ping_sec`, `stall_threshold_ms`, `touch_events_max` |
| Updates | `updates.check` |
| Budget | `budget.default_max_cost_usd`, `default_max_tokens`, `default_max_handoffs`, `default_max_duration_seconds`, `on_budget_exceeded`, `auto_invoke_budget_usd` |
| Cost baselines | `baselines.squad_capability_usd`, `business_usd`, `per_handoff_usd` |
| Quality gate | `quality_gate.judge_enabled`, `max_revisions`, `escalate_after`, `rubric_fallback`, `default_judge_model` |

The groups come from the schema, not from a list in the panel: a new section shows up on its own, under its own name when the panel has no label for it.

Each key has a control by type: a switch that says `on` or `off` for booleans, a select with the schema's options for enums, a number field for numbers and a text field for strings and lists (the schema validates the shape; `gauntlet.business_allowlist` is a string of comma-separated slugs). Next to the control: the schema's description in English, the expected value, the default, the legacy variable, the effective value and the source in words (`project`, `global`, `engine`, `default` or `variable NIRVANA_X=value`) with the file path when the source is a file. A select per control picks the write scope, `project` or `global`, only among the scopes the key accepts (`updates.check` offers only `global`). Save writes that key; "Remove from file" takes it out of the chosen scope's file, and the next layer takes over. A refusal shows up under the control, with the schema's message; a write shows what changed and, when the value in force still comes from another layer, says which.

Accessibility: every control has a `label`, the switch is `role="switch"` with `aria-checked` and text, the active tab carries `aria-current`, errors are `role="alert"`, focus is visible and no information depends on color alone.

## Rules

The panel's logic is in `skills/harness/lib/glance/views/settings-panel.js`, a pure ES module that `bun test` imports directly and that the page exposes as `window.NirvanaSettingsPanel` through an adapter in `index.html`, the same pattern as `run-event-labels.js`. The module groups, maps control and value, builds the requests and reads the responses; it does not validate values, because the server validates against the schema and the message it returns is the one the user reads.

The API is the one in [Settings](control-plane-api.md#42-settings): `GET /api/v1/settings`, `PUT /api/v1/settings/<key>` and `DELETE /api/v1/settings/<key>?scope=`. Each write carries its own `Idempotency-Key`; the same key with the same body returns the same response without writing again. A write that changes a file records `x_settings_changed` with `actor: "glance"` in the project's audit, the same event `nrv config set` records.

The project layer is the root the server serves (`NIRVANA_PROJECT_ROOT` or the directory where `nrv glance` started). The global file is `~/.nirvana/config.yaml` (`NIRVANA_HOME` replaces the `~`). The panel prints both paths at the top of the section.

## When a change applies

The Glance execution runner resolves the settings at every spawn and pins the effective values in the child's environment as the legacy variables (`settingsEnvForChild`), and the core invalidates the file cache on every write. So a change made in the panel applies to the next dispatch from Glance, without restarting the server: `gauntlet.evaluator: judge-x` reaches the next child as `NIRVANA_GAUNTLET_EVALUATOR=judge-x`, `multi_target.enabled: false` as `NIRVANA_MULTI_TARGET_KILL_SWITCH=1`. The `glance-settings-api.test.ts` test proves it with the fake child: a Message before the change, the write through the API, a Message after, and the environment each child recorded.

The server reads two keys at its own startup, so they apply at the next `nrv glance`, not at the next dispatch: `glance.execution` (it decides whether the runner starts) and, by its nature, `updates.check` (the release check runs on the next `nrv` command). The panel writes both normally; what changes is the moment of the effect.

## What stays read-only, and why

**Key pinned by a variable.** When the source of the effective value is a variable (`source: env`), the control is disabled, with the "read-only" badge and the explanation: pinned by `NIRVANA_X=value` in the server's environment. The variable may come from the shell that started Glance or from the project's `.env`, which Bun loads. Writing to the file would be useless, because the variable would win, and the API refuses with `409` saying which one. The way out is to remove the variable, restart Glance and edit.

**`--read-only` mode.** Every control is disabled and the API answers `403` to any write; reading continues.

**`engine` source.** The value that comes from `skills/harness/config.yaml` is editable like any other, but the panel never writes to that file: the write goes to the project or to the global file, which survive `nrv update`. The `engine` source only tells where the current value comes from.

**Secrets.** They do not exist in the schema (`secret: false` on every key), so the Engine section never shows or writes a secret; they stay in the `.env` section, masked, as before.

**An unreadable file.** Malformed YAML or a value of the wrong type in `.nirvana/config.yaml` makes the whole section show the error naming the file and the key, and the API answers `409` until the file is fixed by hand; `nrv config list` gives the same error. Nothing is written over a file the resolver refuses.

## Tests

| File | What it proves |
|---|---|
| `skills/harness/tests/glance-settings-api.test.ts` | the routes: schema, effective value, source and `locked` on `GET`; `Idempotency-Key`, `Origin` and `--read-only`; unknown key, invalid value, refused scope; key pinned by a variable; set → get → unset in project and global with the audit of each write; idempotent replay; unreadable file; and the effect on the next fake child without a restart |
| `skills/harness/tests/glance-settings-panel.test.ts` | the pure module: groups and labels from the real schema, control by type, `locked` state, value mapping, requests, notices and refusal messages |
| `glance-control-plane.test.ts`, `glance-agent-x-canary-e2e.test.ts` | regression of the security of the existing routes and of execution through a child process |
