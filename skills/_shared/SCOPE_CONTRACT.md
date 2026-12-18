# Nirvana Scope Contract

> Canonical reference for a project's scope — the mechanism that decides which squads, businesses, and mind-clones a project sees, and where its registries / state / logs land.

## TL;DR

The scope is the setting `library.scope`. One for every project, in the global
config, and one of a project's own, which wins and is kept in the `scope` field
of `<project>/.nirvana/project.yaml`:

```sh
nrv config set library.scope merge --global    # every project without its own
nrv config set library.scope project --project # this project (or nrv init --scope=project)
nrv config unset library.scope --project       # this project follows every project's again
```

```
global   # only ~/squads/* and ~/businesses/*  (default)
project  # only <project>/.nirvana/*           (full isolation)
merge    # both, project overrides global by slug
```

Resolution, highest first: `--scope=<mode>` > `NIRVANA_SCOPE` in the
environment > the project's own choice, in its manifest > a `NIRVANA_SCOPE`
line in a legacy project's `.env` (read only when the manifest has none;
`nrv init` moves it into the manifest) > `library.scope` in the global config >
`global`. One resolver for every reader: `resolveScopeMode` in
`lib/project-root.js`.

Every manifest written before 0.19.40 holds `scope: global` whether or not
anyone asked for it, so that value alone is not a choice: the project follows
every project's. It is a choice when the manifest's `chosen` list names
`scope`, which is what the commands above and `nrv init --scope` write.

## What scope controls

| Concern | Source-of-truth file | Honors scope? |
|---|---|---|
| Which squads are visible | `enumerate(scope, "squads")` | yes |
| Which businesses are visible | `enumerate(scope, "businesses")` | yes |
| Which mind-clones are visible | `enumerate(scope, "mind-clones")` | yes |
| Where the squads registry persists | `paths.SQUADS_REGISTRY_PATH` | yes |
| Where the businesses registry persists | `paths.BUSINESSES_REGISTRY_PATH` | yes |
| Where activator state persists | `paths.SQUADS_STATE_DIR` | yes |
| Where harness logs land | `paths.HARNESS_LOGS_DIR` | yes |
| Where maestro logs land | `paths.MAESTRO_LOGS_DIR` | yes |
| Where outputs go | `paths.PROJECTS_OUTPUT_DIR` | yes |
| Where framework code lives (`~/.nirvana/skills/`) | `paths.CLAUDE_SKILLS_DIR` | no — always global |
| Where node_modules / Python deps live | system | no |

## Path resolution per mode

```
                    mode=global              mode=project                          mode=merge
SQUADS_DIR          ~/squads                 ~/squads                              ~/squads
                                             (read; not enumerated)                (read; project overlay)
SQUADS_REGISTRY     ~/.squads-registry.json  <project>/.nirvana/.squads-registry.  ~/.squads-registry.json
                                             json
SQUADS_STATE_DIR    ~/.nirvana/squads-state  <project>/.nirvana/state/squads       see below
HARNESS_LOGS_DIR    ~/.harness-logs          <project>/.nirvana/logs/harness       <project>/.nirvana/logs/harness (*)
MAESTRO_LOGS_DIR    ~/.maestro-logs          <project>/.nirvana/logs/maestro       <project>/.nirvana/logs/maestro (*)
```

(*) Logs, registries and state are anchored to `<project>/.nirvana/` whenever a
project root is detected, in EVERY mode (`paths.js`): the mode decides which
assets are visible, not where a run persists. `NIRVANA_HOME` is the fallback
only when no project root exists.

### Merge mode subtlety: state writes

In merge mode the registry is global (read-only consumer for project), but when a *project-scoped* squad is activated, `activate-squad.ts` injects `NIRVANA_STATE_DIR=<project>/.nirvana/state/squads` into the activator subprocess. Result: each project keeps its own activation state for its own squads, while consuming globals read-only. No cross-project state collision.

## Override rule

In merge mode, when the same slug exists in both, the project copy wins. Detection is by **directory basename (slug)**, not by `name:` field in `squad.yaml`. Inspection:

```bash
bun ~/.nirvana/skills/_shared/lib/scope.ts --explain
```

shows each slug, its source (`project` / `global`), and whether it was overridden.

## Project root detection

`scope.ts` and `paths.js` walk up from `cwd`, stopping at the first ancestor containing one of: `.env`, `.nirvana`, `.git`, `package.json`, `pyproject.toml`. That ancestor becomes `projectRoot`. If none is found, mode silently degrades to `global`.

Override with `NIRVANA_PROJECT_ROOT=/abs/path` (env or shell export).

## Backward compatibility guarantees

- A repo without `.nirvana/project.yaml` behaves exactly like before: `global`,
  unless a legacy `.env` names another scope.
- A manifest without a valid `scope` — follows `library.scope`, `global` by default.
- A user in `~` (no project root) — same: `global`, registries in `~/`.
- Existing tools (`paths.js`, `paths.sh`, `bun-helpers.ts.paths`) keep their public API. Only the resolution branches; the keys are unchanged.

## What scope does NOT touch

These intentionally remain global (project-isolation should not break framework integrity):

- `~/.nirvana/skills/` — the framework code itself. A project does not get to fork the orchestration logic.
- Pydantic validators — schema is universal.

## CLI overrides

Highest priority wins:

```bash
# CLI flag (overrides everything)
bun list-squads.ts --scope=project

# Process env (overrides the manifest)
NIRVANA_SCOPE=project bun list-squads.ts

# The project's own setting
nrv init . --scope=project
```

## Verification

```bash
# Inspect resolved scope
bun ~/.nirvana/skills/_shared/lib/scope.ts --explain

# Inspect resolved paths
node -e "const p=require('~/.nirvana/skills/_shared/lib/paths.js'.replace('~',process.env.HOME)); console.log(p)"

# Smoke matrix (3 modes × isolation proof)
bun ~/.nirvana/skills/_shared/tests/scope-isolation-smoke.ts
```

## Implementation references

| Concern | File |
|---|---|
| Mode detection + project root walk | `_shared/lib/scope.ts`, `_shared/lib/paths.js#detectScope` |
| Path resolution | `_shared/lib/paths.js#resolvePaths` |
| Bun-side helpers | `_shared/lib/bun-helpers.ts#paths` |
| Slug enumeration with override | `_shared/lib/scope.ts#enumerate` |
| Squad activator integration | `squads/lib/activator.js` (reads `NIRVANA_RESOLVED_SQUAD_PATH`, `NIRVANA_STATE_DIR`) |
| Squad registry roots | `squads/lib/registry.js#_computeDefaultRoots` |
| Business registry roots | `businesses/lib/registry.py#_resolve_default_registry_path` |
| Project skeleton template | `_shared/templates/project-skeleton/` |
| Bootstrap CLI | `_shared/scripts/init-project.ts` |

## Failure modes and what they mean

| Symptom | Likely cause | Fix |
|---|---|---|
| `[scope] NIRVANA_SCOPE=project but no project root found` | Running outside any tracked project | `cd` into a project, or `NIRVANA_PROJECT_ROOT=…` |
| Registry shows global squads in `scope=project` | Stale registry from before scope-aware refactor | Delete `<project>/.nirvana/.squads-registry.json` and re-run `index-squads` |
| Activate-squad finds nothing in `scope=project` | Squad not authored under `.nirvana/squads/` | `mkdir .nirvana/squads/<slug>` and add `squad.yaml` |
| State written to `~/.nirvana/squads-state/` despite `scope=project` | Bypassed `activate-squad.ts` and called `activator.js` directly | Always go through `activate-squad.{ts,sh,cmd}` |
