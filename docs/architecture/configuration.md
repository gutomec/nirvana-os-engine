# Configuration

Revision date: August 26, 2026, branch `feat/settings-core`.

This document is the contract for the engine's configuration core: where each operational switch lives, which source wins over which, how `nrv config` reads and writes, what spawners pin in child processes, what `nrv doctor` shows, which variables stay outside the schema and why, and the API the Glance settings panel will consume in the next cut.

## Layers and precedence

There is one resolution, in `skills/_shared/lib/settings.ts`, with the same order in every reader:

| Order | Layer | Where it lives | Who writes it |
|---|---|---|---|
| 1 | environment variable | the shell, the env a spawner builds for a child | the user, CI, a spawner pinning the effective value in the child |
| 2 | project | `<project>/.nirvana/config.yaml` | `nrv config set --project` (the default inside a project) |
| 3 | user global | `~/.nirvana/config.yaml` (`NIRVANA_HOME` replaces `~`) | `nrv config set --global`, `nrv embeddings enable` |
| 4 | engine default | `skills/harness/config.yaml` (installed at `~/.nirvana/skills/harness/config.yaml`) | the engine; every `nrv update` overwrites it |
| 5 | schema default | `skills/_shared/lib/settings-schema.ts` | the code |

The variable always wins: it is the compatibility contract for scripts, CI and spawners. The engine file is only layer 4. It is no longer where the user persists choices, because an update erases it. The global file is new in this cut and survives `nrv update`. The project file is the same `.nirvana/config.yaml` that holds the project `locale`; keys the schema does not know are ignored, so `locale` stays where it was.

Project discovery: `NIRVANA_PROJECT_ROOT`, otherwise the nearest ancestor of the current directory that has a `.nirvana/`. `~` never counts as a project, even though it has `.nirvana/`: that is the global store, and reading it as a project would make the global file override itself.

Files are read with the `yaml` package, with a per-process cache (path, mtime and size) invalidated on every write. Malformed YAML, a section that is not a mapping, a value of the wrong type in a file, or a variable of the wrong type are errors that name the file (or the variable) and the key. No reader falls back to a silent default: a choice the user wrote and the engine ignored is exactly the defect this core exists to end. A key written in a scope it does not accept (`updates.check` in a project file) is skipped in that layer.

## The `nrv config` command

```
nrv config list [--json]                          every key: effective value, source, default
nrv config get <key> [--json]                     the effective value (the whole resolution with --json)
nrv config set <key> <value> [--global|--project]
nrv config unset <key> [--global|--project]
nrv config explain <key> [--json]                 description, type, default, scopes, variable, effective value
```

`set` and `unset` write to the project when they run inside one (a `.nirvana/` directory in the cwd or an ancestor, or `NIRVANA_PROJECT_ROOT`) and to the global file outside one. The write edits one line at a time, `section:` and `  key:`, preserving the rest of the file including comments, and it is atomic (temporary file and rename). Strings are double-quoted, so `off`, `no` and `1.0` never turn into something else in a YAML 1.1 reader.

Refusals, each with its reason and exit 4: a value the schema rejects (`routing.mode: invalid value "turbo"; expected agentic | cards | fast`), a scope the key does not accept, a key pinned by a variable in the current shell (the written value would only apply without the variable; the command names it), and `--project` outside a project. A file the resolution cannot read exits 1 with the path. The write does not validate the value it replaces, so a file holding an invalid value can be repaired with `nrv config set` itself.

Every `set` and `unset` that changes a file writes `x_settings_changed { key, scope, path, from, to }` to the audit, through the same `lib/audit.js` as the rest of the engine. A value that is already equal is neither written nor audited.

## Table: key, variable, default, scope

Generated from the schema. `nrv config explain <key>` shows the description of each one.

| Key | Variable (legacy) | Default | Scopes | Values |
|---|---|---|---|---|
| `multi_target.enabled` | `NIRVANA_MULTI_TARGET_KILL_SWITCH` (also `NIRVANA_MULTI_TARGET_ENGINE`) | `true` | global, project | true / false |
| `gauntlet.default_mode` | `NIRVANA_EXECUTION_MODE` | `standard` | global, project | standard / gauntlet / auto |
| `gauntlet.default_intensity` | `NIRVANA_GAUNTLET_INTENSITY` | `balanced` | global, project | light / balanced / exhaustive |
| `gauntlet.evaluator` | `NIRVANA_GAUNTLET_EVALUATOR` | `""` | global, project | squad:<slug>[:<capability>] / judge-x / agent-x / heuristic / empty |
| `gauntlet.business_allowlist` | `NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST` | `""` | global, project | comma-separated slugs (or empty) |
| `gauntlet.business_kill_switch` | `NIRVANA_BUSINESS_GAUNTLET_KILL_SWITCH` | `false` | global, project | true / false |
| `gauntlet.auto_allowed` | `NIRVANA_ALLOW_AUTO_GAUNTLET` | `false` | global, project | true / false |
| `gauntlet.requirements_source` | `NIRVANA_GAUNTLET_REQUIREMENTS_SOURCE` | `brief` | global, project | brief / capability |
| `delivery.produces_to_rubric` | `NIRVANA_PRODUCES_TO_RUBRIC` | `true` | global, project | true / false |
| `execution.default_runtime` | `NIRVANA_DEFAULT_RUNTIME` | `""` | global, project | runtime name (claude-code, codex, antigravity-cli, ...) or empty |
| `execution.model` | `NIRVANA_MODEL` | `""` | global, project | model id or alias (opus, sonnet, haiku, fable, ...) or empty |
| `execution.dna_injection` | `NIRVANA_DNA_INJECTION` | `reference` | global, project | reference / fragments / full |
| `briefing.template` | `NIRVANA_BRIEF_TEMPLATE` | `""` (= `slim`) | global, project | name of a brief template: slim / standard / detailed / karpathy, or one of your own (see "Brief templates" below) |
| `briefing.altitude` | `NIRVANA_BRIEF_ALTITUDE` | `outcome` | global, project | deprecated, use `briefing.template`; read only when `briefing.template` is empty: outcome = standard, guided = standard with suggested structure, prescriptive = detailed |
| `execution.headless_skip_permissions` | `NIRVANA_HEADLESS_SKIP_PERMISSIONS` | `true` | global, project | true / false |
| `approvals.mode` | `NIRVANA_APPROVALS` | `ask` | global, project | ask / skip. `ask`: work a bot starts (`dispatch`, `revise`), and each use of a connector it only uses on request, wait for the person's answer. `skip`: they start right away, recorded in the call's events, and the apps that read the key also stop asking. A connector the bot was not given stays refused |
| `execution.child_env` | `NIRVANA_CHILD_ENV` | `inherit` | global, project | inherit / declared (`nrv serve` uses `declared` unless `NIRVANA_SERVE_CHILD_ENV=inherit`) |
| `execution.max_dispatch_depth` | `NIRVANA_MAX_DISPATCH_DEPTH` | `4` | global, project | integer >= 0; 0 = unlimited. The chain of agents dispatching agents. In the terminal: business (1), seat (2), squad used by the seat (3). In Glance the maestro is itself a child and everything goes down one level, hence 4 |
| `execution.runtime_calls` | `NIRVANA_RUNTIME_CALLS` | `10` | global, project | integer >= 0; 0 = none. How many times a business, or a squad dispatched on its own, may ask another runtime for a piece of its work when the brief has no `Runtime calls` line. Corrections and revisions use the same balance |
| `execution.runtime_calls_max` | `NIRVANA_RUNTIME_CALLS_MAX` | `40` | global, project | integer >= 0. The most a brief may declare; a brief that asks for more stops before the work starts |
| `execution.runtime_calls_parallel` | `NIRVANA_RUNTIME_CALLS_PARALLEL` | `3` | global, project | integer >= 1. Calls of one work running at the same time |
| `execution.runtime_call_timeout_min` | `NIRVANA_RUNTIME_CALL_TIMEOUT_MIN` | `10` | global, project | number > 0 (minutes, fractions allowed). Each call ends at this time |
| `execution.business_mode` | `NIRVANA_BUSINESS_MODE` | `chain` | global, project | chain / session. How a business runs when the request carries neither `--team` nor `--single`: `chain` is the director plus one session per role, in series; `session` is a single session with the roles as runtime subagents |
| `glance.execution` | `NIRVANA_GLANCE_EXECUTION` | `true` | global, project | true / false |
| `glance.maestro_max_budget_usd` | none | `5` | global, project | number >= 0 (USD); 0 = no ceiling |
| `runtime.provider_catalog_dir` | `NIRVANA_PROVIDER_CATALOG_DIR` | `""` | global, project | list of paths separated by the system delimiter, or empty |
| `runtime.allow_stale_catalog` | `NIRVANA_ALLOW_STALE_CATALOG` | `false` | global, project | true / false |
| `routing.mode` | `NIRVANA_ROUTING_MODE` | `agentic` | global, project | agentic / cards / fast. `cards` makes a single call, without tools, over `.routing-cards.md` (one line per business and per squad, written by `nrv index` next to the digest) and carries the router's done criteria into the brief |
| `routing.dense` | `NIRVANA_ROUTER_DENSE` (`1` = fallback, `0` = off) | `off` | global, project | off / fallback |
| `routing.on_router_failure` | none | `agent-x-only` | global, project | cascade / agent-x-only / fail |
| `routing.timeout_ms` | `NIRVANA_ROUTING_TIMEOUT_MS` | `300000` (5 min) | global, project | integer > 0 (ms) |
| `routing.digest_token_budget` | none | `0` (no ceiling) | global, project | integer >= 0 (tokens); 0 = no ceiling |
| `host.orca` | `NIRVANA_ORCA_HOST` | `auto` | global, project | auto (only inside an Orca terminal) / on / off |
| `execution.orca_workers` | `NIRVANA_ORCA_WORKERS` (also accepts `1` / `0`) | `off` | global, project | off / on. `off`: workers run as the invisible headless child, even inside an Orca terminal. `on`: each dispatch becomes a worker terminal in Orca. Replaces `host.orca_workers` (default `true`), retired in 0.15 |
| `execution.stall_timeout_min` | `NIRVANA_STALL_TIMEOUT_MIN` | `90` | global, project | number >= 0 (minutes, fractions allowed); 0 = off. Minutes of total silence (no worker output, no file write in the run folder, no tool activity recorded by the hooks, no live child run) before the dispatch ends the worker and exits with 76. A stall detector, not a spend or time ceiling |
| `execution.stall_no_start_min` | `NIRVANA_STALL_NO_START_MIN` | `45` | global, project | number >= 0 (minutes, fractions allowed); 0 = off. Minutes without any sign of life since the start before the dispatch ends the worker and exits with 76. A stall detector, not a spend or time ceiling |
| `supervisor.progress_ping_sec` | `NIRVANA_PROGRESS_PING_SEC` | `1800` | global, project | integer >= 0 (seconds) |
| `supervisor.stall_threshold_ms` | `NIRVANA_STALL_THRESHOLD_MS` | `300000` | global, project | integer > 0 (milliseconds) |
| `supervisor.touch_events_max` | `NIRVANA_TOUCH_EVENTS_MAX` | `500` | global, project | integer >= 0 (events); 0 = do not report files |
| `updates.check` | `NIRVANA_NO_UPDATE_CHECK` (opt-out: `1` = do not check) | `true` | global | true / false |
| `updates.tidy` | `NIRVANA_TIDY_AFTER_UPDATE` | `true` | global | true / false. After an engine update, `nrv tidy` with 30 days: the engine's backups, trash, old skills copies, search cache and browser files, the newest copy of each kept |
| `budget.default_max_cost_usd` | none | `0` | global, project | number >= 0 (USD); 0 = unlimited |
| `budget.default_max_tokens` | none | `0` | global, project | integer >= 0 |
| `budget.default_max_handoffs` | none | `0` | global, project | integer >= 0 |
| `budget.default_max_duration_seconds` | none | `0` | global, project | integer >= 0 (seconds) |
| `budget.on_budget_exceeded` | none | `warn` | global, project | abort / warn / escalate |
| `budget.auto_invoke_budget_usd` | none | `0` | global, project | number >= 0 (USD) |
| `baselines.squad_capability_usd` | none | `0.3` | global, project | number >= 0 (USD) |
| `baselines.business_usd` | none | `0.8` | global, project | number >= 0 (USD) |
| `baselines.per_handoff_usd` | none | `0.05` | global, project | number >= 0 (USD) |
| `quality_gate.judge_enabled` | `NIRVANA_JUDGE_ENABLED` | `reports` | global, project | reports / visual / true / false |
| `quality_gate.max_revisions` | none | `2` | global, project | integer >= 0 |
| `quality_gate.escalate_after` | none | `2` | global, project | integer >= 0 |
| `quality_gate.rubric_fallback` | none | `prose_shortform` | global, project | rubric name |
| `quality_gate.default_judge_model` | none | `inherit` | global, project | model id or inherit |

Legacy variable forms, kept for compatibility: `NIRVANA_MULTI_TARGET_KILL_SWITCH=1|true|on` turns multi-target off, and so does `NIRVANA_MULTI_TARGET_ENGINE=0|false|off` (at `1` the old flag is accepted and does nothing). `NIRVANA_HEADLESS_SKIP_PERMISSIONS` and `NIRVANA_GLANCE_EXECUTION` only turn off with `0|false|off|no`; any other text keeps the default on. `NIRVANA_NO_UPDATE_CHECK=1|true|yes` turns the check off. An empty variable is the same as an absent one. For every other key the variable carries the value in the key's format, and text of the wrong type is an error naming the variable.

`updates.check` and `updates.tidy` are the only global-only keys: the release check and the engine's own copies belong to the machine, not the project. The bash `bin/nrv`, which decides before any Bun code whether to print the release notice, still reads only the variable and `CI`. With `updates.check: false` in the global file, the Bun refresher writes a cache without a notice, and bash prints nothing and does not relaunch it.

Turning off the LLM judge: `nrv config set quality_gate.judge_enabled false` (or `off`) turns it off for the machine or the project, `NIRVANA_JUDGE_ENABLED=false` turns it off in the environment, and `nrv dispatch ... --no-judge` turns it off for a single run. With the judge off, the offline heuristic gate keeps running and the run still records a verdict.

The judge acts once, on the finished work. `reports` reads its text, `visual` looks at its pages, pictures and documents, `true` does both; `--look text|visual|full`, on a dispatch or on `nrv work judge`, chooses for one work and wins over the setting and over `delivery.check`. A work done in several dispatches gives each of them `--part-of <work>`: a part gets the automatic checks and no judge, and `nrv work judge <work>` judges all of them together when the last has ended.

## Brief templates

The brief the orchestrator writes for each business follows a template, a markdown file with the instruction and the skeleton. `briefing.template` picks the name, and the name is looked up in this order; the first file that exists wins:

```
<project>/.nirvana/brief-templates/<name>.md
<NIRVANA_HOME|~>/.nirvana/brief-templates/<name>.md
skills/harness/references/brief-templates/<name>.md   (engine: slim, standard, detailed, karpathy)
```

This lets you swap `slim` in a single project or create a new template, for example `juridico`, for all of them. `nrv brief init <name> --project|--global [--from <other>]` copies a template as a starting point and does not overwrite without `--force`; `nrv brief templates` lists the names and where they come from. The file's frontmatter states the format (`labels` or `sections`) and the labels the engine needs (`required`, at least Request and Done when). `nrv brief check` refuses a brief without them, and a name that exists in none of the three folders is an error in `nrv brief template` and `nrv brief check`, with the list of available names.

`briefing.altitude` became an alias. It is read only when `briefing.template` is empty, and then `outcome` picks `standard`, `guided` picks `standard` with the suggested structure and `prescriptive` picks `detailed`, with a deprecation note in `nrv brief template` and `nrv doctor`. The default altitude is not passed into child process environments, so a child does not read it as a written value. Each dispatch copies the template and the user's words into the run folder (`brief-template.md`, `request.md`) and records name, source, path and sha256 in `x_brief_template`.

## Migrated readers

Each schema switch has exactly one read path, `resolveSetting` or `resolveAllSettings`:

| Key | Reader |
|---|---|
| `multi_target.enabled` | `harness/scripts/multi-target.ts` (`engineGate`) |
| `gauntlet.default_mode`, `default_intensity`, `auto_allowed` | `harness/lib/gauntlet/execution-options.ts` |
| `gauntlet.evaluator` | `harness/scripts/dispatch.ts`, `harness/scripts/doctor-system.ts` |
| `gauntlet.business_allowlist`, `business_kill_switch` | `harness/scripts/dispatch.ts` (business canary), `multi-target-dispatch-adapters.ts` (allowlist merge) |
| `gauntlet.requirements_source` | `harness/scripts/dispatch.ts` (the three canaries, via `lib/gauntlet/success-requirements.ts`) |
| `delivery.produces_to_rubric` | `harness/scripts/dispatch.ts` (`deliveryArgs`) |
| `execution.default_runtime` | `harness/scripts/dispatch.ts`, `control-plane/execution-runner.ts` |
| `execution.model` | `_shared/lib/system-model.ts` |
| `execution.dna_injection` | `harness/lib/dispatch.ts`, `harness/lib/squad-exec.ts`, `businesses/lib/employee-prompt.ts` |
| `execution.headless_skip_permissions` | `_shared/lib/host-agent-driver.ts` |
| `approvals.mode` | `harness/lib/bot-turn.ts` (`approvalsSkipped`), which passes the resolved value to the bot's MCP server; `harness/lib/mcp-server.ts` uses the same reader |
| `execution.business_mode` | `harness/scripts/dispatch.ts` |
| `glance.execution` | `harness/scripts/glance.ts` |
| `runtime.provider_catalog_dir`, `allow_stale_catalog` | `harness/lib/runtime-snapshot.ts` |
| `routing.mode` | `_shared/lib/routing-mode.ts`; `cards` mode runs in `harness/lib/cards-router.ts` |
| `routing.timeout_ms` | `harness/lib/agentic-router.ts`, `harness/lib/cards-router.ts`, `harness/scripts/dispatch.ts` |
| `routing.dense`, `on_router_failure`, `quality_gate.*` | `harness/lib/harness-config.ts` (`loadHarnessConfig`, `denseRoutingMode`, `setRoutingDense`) and, through it, `router.js`, `dispatch.ts`, `revise.ts`, `supervisor.ts`, `embeddings.ts` |
| `supervisor.progress_ping_sec`, `stall_threshold_ms` | `harness/scripts/supervisor.ts`; the threshold is also the default heartbeat `stallBudgetMs` in `host-agent-driver.ts` |
| `supervisor.touch_events_max` | `_shared/lib/host-agent-driver.ts`, which passes the ceiling to the sidecar as `--touch-max` |
| `updates.check` | `harness/scripts/update-check.ts` |
| `updates.tidy` | `harness/scripts/tidy.ts` (`--after-update`, run by `update.ts`) |
| `budget.*`, `baselines.*` | `harness/lib/budget.js` |

`harness-config.ts` is an adapter over the same resolution, not a second path: `loadHarnessConfig()` returns the `routing` / `quality_gate` shape consumers already read, `denseRoutingMode()` is the effective `routing.dense`, and `setRoutingDense()` writes to the global file (given an explicit path, it edits that file, which is the test hook). The test `settings-readers.test.ts` scans `skills/**/{lib,scripts}` and fails if any file goes back to reading a schema variable directly from the environment. The documented exception is the Node-only fallback in `_shared/lib/host-agent-driver.js`, which under Bun delegates to the TypeScript driver in its first lines.

With nothing configured, no behavior changes: the schema defaults are the values each reader had in code, the multi-target engine stays on by default, and the engine's `config.yaml` still applies as layer 4.

## Spawners

A child that only reads variables would not see the project file or the global one. So each spawner pins, in the child's env, the effective value of every key that has a variable, in the format that variable speaks (`settingsEnvForChild`): `routing.dense: fallback` becomes `NIRVANA_ROUTER_DENSE=1`, `multi_target.enabled: false` becomes `NIRVANA_MULTI_TARGET_KILL_SWITCH=1`, `updates.check: false` becomes `NIRVANA_NO_UPDATE_CHECK=1`. An empty string and `updates.check: true` get no variable, because nothing changes for the child. A child that resolves on its own finds the variable first and agrees with its parent; a variable already present in the parent's env wins and is pinned as is.

| Spawner | Child |
|---|---|
| `harness/lib/control-plane/execution-runner.ts` | the `dispatch.ts` of a Glance Message |
| `harness/lib/gauntlet/multi-target-dispatch-adapters.ts` | the `dispatch.ts` of each plan node; a gauntlet node's allowlist is merged over the effective allowlist, not just the shell's |
| `harness/lib/gauntlet/evaluator-adapter.ts` | the `dispatch.ts` of a Gauntlet's evaluator |
| `harness/scripts/dispatch.ts` (`prepScriptEnv`) | `brief-business.ts`, `brief-squad.ts` and `employee-prompt.ts` |

Every agent the engine starts (the headless child of `host-agent-driver.ts`, the worker in an Orca terminal, the maestro turn, a Hermes Bot) receives `DO_NOT_TRACK=1` (`child-env.ts`, `doNotTrack`): a third-party tool that joins a run and honors the convention stops sending telemetry. A value the person already set in their own environment, including `DO_NOT_TRACK=0`, is kept, in `declared` mode too. There is no configuration key: whoever wants the telemetry exports `DO_NOT_TRACK=0`. A known side effect: some of these tools also stop checking for updates.

## Model gateway

A host that runs a model gateway on this computer (Nirvana Desktop runs OmniRoute) tells the engine through a file, `<NIRVANA_HOME|~>/.nirvana/gateway.json`, while the gateway runs, and deletes it when the gateway stops:

```json
{ "url": "http://127.0.0.1:20128", "key": "sk-…", "pid": 4242,
  "models": { "claude-code": "auto/best-free", "codex": "auto/best-free" } }
```

`NIRVANA_GATEWAY_URL`, `NIRVANA_GATEWAY_KEY` and `NIRVANA_GATEWAY_MODELS` (JSON) say the same for one process and win over the file. This is not a schema key: the file is born and dies with the gateway process, and a `pid` that has already exited makes the engine ignore it, so no run waits on an address nobody answers.

A run's model (`nrv dispatch --model`, in `NIRVANA_RUN_MODELS`) goes through the gateway instead of the model the file gives for that runtime.

`_shared/lib/gateway.ts` applies the gateway in `driverSpawnSync` and in both `callHostAgent` calls, so it holds for every runner. Only a model call is routed (`claude -p`, `codex exec`), and only for the runtimes that `models` names. claude receives `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and the model in `--model` and in the model variables, without `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or the cloud switches. codex receives the gateway as the `nirvana_gateway` provider, in `-c` before the subcommand, with the key in `NIRVANA_GATEWAY_KEY`. The gateway model replaces any other, `execution.model` included: it is the model the person chose for that runtime.

## Each runtime's model

The model a spawn passes comes from `resolveSystemModel(runtime)`, in `_shared/lib/system-model.ts`, from most to least specific:

1. the run's own: `nrv dispatch --model=<id>`, which requires `--runtime=<name>` and applies only to that runtime. Dispatch puts it in `NIRVANA_RUN_MODELS` (`{ "<runtime>": "<model>" }`) for the run's processes, `session.json` keeps it in `run_models` for `nrv revise`, and a schedule's action keeps it in `model`;
2. what a host stores for the runtime: `<NIRVANA_HOME|~>/.nirvana/runtime-models.json`, `{ "models": { "<runtime>": "<model>" } }`. Nirvana Desktop writes this file for the runtimes the person marked as the best in the ranking;
3. the `execution.model` pin, which applies to every runtime.

With none of them, nothing is passed and the runtime uses its own default (the doctrine in `system-model.ts`). A model id accepts letters, digits and `. _ - : / @`, to fit `provider/model` and `auto/best-free`. `NIRVANA_HOST_DIR` changes the folder of `gateway.json` and `runtime-models.json`; tests point it at a folder of their own, so no host on this computer reaches them.

## `nrv doctor`

The doctor's `config` section has a `config: files` line with the three files (project, global, engine) and whether they exist, and one line per key, `config: <key>`, with the effective value and its source (`env NIRVANA_X=...`, `project <file>`, `global <file>`, `engine <file>`, `default`). There are no secrets in the schema, so no value is masked. The `brief: template` line shows the active template, the file and its source (project, global or engine), and warns when it comes from a deprecated `briefing.altitude` or when the name does not exist. A file the resolution refuses shows `config: files` as FAIL with the same message every reader would give; `nrv config list` shows the same error.

## What stays in the environment only, and why

Variables the schema does not absorb, grouped by reason:

**Process identity and paths.** Each process receives them from whoever starts it; writing them to a file would make one project point at another's directories. `NIRVANA_HOME`, `NIRVANA_SKILLS_DIR`, `NIRVANA_DEPS_DIR`, `NIRVANA_PROJECT_ROOT`, `NIRVANA_PROJECT_SQUADS_DIR`, `NIRVANA_PROJECT_BUSINESSES_DIR`, `NIRVANA_PROJECT_MIND_CLONES_DIR`, `NIRVANA_PROJECT_SKILLS`, `NIRVANA_OUTPUTS_DIR`, `NIRVANA_STATE_DIR`, `NIRVANA_STATE_DB`, `NIRVANA_RUN_LEDGER_DB`, `NIRVANA_COOLDOWN_FILE`, `NIRVANA_SPEND_FILE`, `NIRVANA_PACKS_DIR`, `NIRVANA_SERVE_DIR`, `NIRVANA_SERVE_SESSIONS_ROOT`, `HARNESS_LOGS_DIR`, `MAESTRO_LOGS_DIR`, `SQUADS_DIR`, `BUSINESSES_DIR`, `BUSINESSES_LIBRARY`, `DNA_LIBRARY`, `MAESTRO_DIR`, `NIRVANA_HOST_DIR`, `BUSINESSES_REGISTRY_PATH`, `SQUADS_REGISTRY_PATH`, `ROUTING_DIGEST_PATH`, `KEYWORD_ALIASES_PATH`.

**Run identity.** They change on every dispatch and are what the parent writes into the child. `NIRVANA_TRACE_ID`, `NIRVANA_PROJECT_ID`, `NIRVANA_BUSINESS_SLUG`, `NIRVANA_MULTI_TARGET_NODE_ID`, `NIRVANA_DISPATCH_TRACKS_RUN`, `NIRVANA_DISPATCH_SCRIPT`, `NIRVANA_RESOLVED_SQUAD_PATH`, `NIRVANA_BRIEF_VERIFIABLE`, `NIRVANA_BRIEF_RISK` (they describe a brief, not a preference), `NIRVANA_RUN_MODELS`, `NIRVANA_RUNTIME`, `NIRVANA_AGENT_RUNTIME`, `NIRVANA_HOST_RUNTIME`, `NRV_IN_SWEEP`.

**Library scope and locale.** The scope has its own contract in `.nirvana/project.yaml`, `library.scope`, `--scope` and `_shared/lib/scope.ts`; the project `locale` lives in the same `.nirvana/config.yaml`. `NIRVANA_SCOPE`, `NIRVANA_SCOPE_QUIET`, `NIRVANA_LOCALE`.

**Secrets and license.** They never go into a file that `nrv config list` prints and the doctor shows. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `GEMINI_API_KEY`, the panel's other API keys, `CLAUDE_CODE_OAUTH_TOKEN`, `NIRVANA_PROVENANCE`, `NIRVANA_ARTIFACTS_KEY`. The keys of services live in `~/.nirvana/keys.json` (`nrv keys`), readable by the user alone; the rest is for the shell.

**Endpoints and distribution.** Only whoever builds, publishes or tests the engine changes them. `NIRVANA_DEV`, `NIRVANA_ENGINE_REPO`, `NIRVANA_ENGINE_URL` (an official release; another address, and `NIRVANA_ENGINE_REPO`, only with `NIRVANA_DEV=1`), `NIRVANA_ENGINE_TARBALL`, `NIRVANA_RELEASE_API`, `NIRVANA_CHANGELOG_URL`, `NIRVANA_ACTIVATE_URL`, `NIRVANA_VALIDATE_URL`, `NIRVANA_PACK_UPDATE_URL`, `NIRVANA_ARTIFACTS_URL`, `NIRVANA_STOREFRONT_URL`, `NIRVANA_PRODUCTS_FILE`, `NIRVANA_BUN`, `NIRVANA_SERVE_BUN`, `NIRVANA_SERVE_DISPATCH_BIN`.

**Diagnostics, router tuning and test seams.** Knobs for whoever measures or debugs the engine, not operating preferences. `NIRVANA_VERBOSE`, `NIRVANA_AUDIT_STRICT`, `NIRVANA_AUDIT_PREFIXES`, `NIRVANA_LIMITS_DEBUG`, `NIRVANA_CORPUS_SKIPPED`, `NIRVANA_NO_DESKTOP_NOTIFY`, `NIRVANA_UPDATE_CHECK_ASSUME_TTY`, `NIRVANA_SKIP_PATH_PERSIST`, `NIRVANA_SERVE_ALLOW_ROOT`, `NIRVANA_EMBEDDER`, `NIRVANA_EMBEDDER_MODEL`, `NIRVANA_ROUTER_FUSION`, `NIRVANA_ROUTER_INTENT_FILTER`, `NIRVANA_TOKENIZER_STEM`, `NIRVANA_BODY_DOC_MIN_OVERLAP`, `NIRVANA_BODY_DOC_MAX`, `NIRVANA_RULE_MIN_SCORE`, `NIRVANA_PRICING_USD`, `NIRVANA_MAX_GATE_RETRIES`, `NIRVANA_GATE_EXHAUSTED`, `NIRVANA_VOICE_FIDELITY_THRESHOLD`, `NIRVANA_VOICE_FIDELITY_FLOOR`, `NIRVANA_CONTEXT_ROLL_AT`, `NIRVANA_CONTEXT_WINDOW`.

## Where a setting is never read from

No engine command reads a `.env` or a `bunfig.toml` of the folder it runs in: every start of an engine program goes through `_shared/lib/engine-bun.js` (`scripts/check-engine-bun.ts` holds it), and `_shared/boot/boot.ts` puts in the environment what the user configured. A folder's files belong to the project, and what the engine does is configured by the user.

| What | Where | Command |
|---|---|---|
| where the library is, which entries a project sees | `library.*` | `nrv config set library.squads_dir <folder> --global` or `--project` |
| which runtime takes over a run that cannot go on | `execution.fallbacks` (`LLM_CASCADE`) | `nrv config set execution.fallbacks "claude-code,codex" --global` |
| which runtime does which work | `runtime_rules.use_<runtime>`, `runtime_rules.not_use_<runtime>` | `nrv config set runtime_rules.use_codex "for images" --global` |
| the keys of the services the squads use | `~/.nirvana/keys.json` | `nrv keys set <NAME>` |

Until 0.19.78 those came from the project's `.env.local` and `.env` and from `~/.nirvana/.env`, `~/.claude/.env` and `~/.env`. The first command run after the update takes them to the places above, once: what the destination already holds wins, the `.env` is not changed, and one line says what moved and what did not. A key moves only when an installed squad declares it; the rest of a project's `.env` is the project's own.

## Through Glance

The Glance "Settings" panel is an adapter over this core, with no precedence logic of its own. `GET /api/v1/settings` returns the schema with each key's effective value, source and `locked`. `PUT /api/v1/settings/<key>` with `{ value, scope }` and `DELETE /api/v1/settings/<key>?scope=` write through `setSetting` and `unsetSetting`, with the authorization every Glance write has (`--read-only` refuses, local `Origin`, `Idempotency-Key`) and the same `x_settings_changed` as the CLI, with `actor: "glance"`. The project layer is the root the server serves, the same one the runner pins in children, so a write applies to the next dispatch from Glance without a restart. A key pinned by a variable in the server's environment shows as read-only and the write is refused with `409`. The panel, the rules and what stays read-only are in [Settings in Glance](glance-settings.md); routes and codes are in [Control plane API](control-plane-api.md#42-settings).

The keys section of the same panel (`harness/lib/glance/config-schema.ts`) lists the services it knows and writes through `_shared/lib/keys.ts`; the rules go through `runtime_rules`. Everything else comes from `skills/_shared/lib/settings.ts`:

```ts
import {
  SETTINGS_SCHEMA, settingInfo,                 // the schema (settings-schema.ts), without the zod types
  resolveAllSettings, resolveSetting,           // reading
  setSetting, unsetSetting, defaultWriteScope,  // writing
  settingsEnvForChild, SettingsError,
} from "../../_shared/lib/settings.ts";

type SettingSource = "env" | "project" | "global" | "engine-default" | "default";
interface ResolvedSetting { key: string; value: string | number | boolean; source: SettingSource; path?: string; variable?: string; raw?: string }
interface ResolveOptions { env?: Record<string, string | undefined>; projectRoot?: string | null; globalPath?: string | null; enginePath?: string | null; cwd?: string }
interface ChangeOptions extends ResolveOptions { scope: "global" | "project"; ignoreEnv?: boolean; audit?: (event: string, payload: Record<string, unknown>) => void }
interface SettingChange { key: string; scope: "global" | "project"; path: string; from: string | number | boolean | null; to: string | number | boolean | null; changed: boolean }

resolveAllSettings(opts?: ResolveOptions): ResolvedSetting[]        // schema order, one read of the layers
resolveSetting(key: string, opts?: ResolveOptions): ResolvedSetting
setSetting(key: string, input: unknown, opts: ChangeOptions): SettingChange   // validates; refuses (SettingsError) an invalid value, a wrong scope, a key pinned by a variable
unsetSetting(key: string, opts: ChangeOptions): SettingChange
defaultWriteScope(opts?: ResolveOptions): { scope: "global" | "project"; projectRoot: string | null }
settingInfo(spec): { key, kind, default, scopes, description, expects, options, env, envAliases, secret: false }
```

`nrv config list --json` returns `settingInfo(spec)` and `ResolvedSetting` merged by key; the Glance `GET` returns the two sides separately (`schema` and `values`), the same information. A write from the panel passes the same `audit` (`lib/audit.js` `emit`) the CLI passes, so `x_settings_changed` is the record for both. `SettingsError.code` distinguishes the refusals, and the API maps them to HTTP codes: `unknown_key` 404; `invalid_value`, `scope` and `no_project` 400; `pinned_by_env`, `invalid_file` and `invalid_env` 409.

## Tests

| File | What it proves |
|---|---|
| `skills/_shared/tests/settings-schema.test.ts` | well-formed keys, a valid default per type, one variable per key, refusals with the schema's message, round trip of each legacy variable |
| `skills/_shared/tests/settings.test.ts` | the four sources and precedence, a project without a file, project discovery, invalid YAML and invalid values as clear errors, writes that preserve comments, `setSetting` refusals, audit, cache, `settingsEnvForChild` |
| `skills/harness/tests/harness-config.test.ts` | the adapter over the same resolution and `setRoutingDense` on the global file |
| `skills/harness/tests/settings-readers.test.ts` | each reader with variable, project and global, and the guard against direct reads |
| `skills/harness/tests/settings-spawners.test.ts` | the four spawners pinning the effective value in the child (the fake dispatch reads the variables) |
| `skills/harness/tests/config-command.test.ts` | `nrv config` end to end, refusals and audit |
| `skills/harness/tests/doctor-config.test.ts` | the doctor's `config` section and the FAIL of a refused file |
| `skills/harness/tests/glance-settings-api.test.ts`, `glance-settings-panel.test.ts` | the Glance `settings` routes, the effect on the next child without a restart, and the panel module (see [Settings in Glance](glance-settings.md)) |
