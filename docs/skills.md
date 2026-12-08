# Skills on demand

Since 0.19.23 a dispatch can bring [Agent Skills](https://agentskills.io/specification) that are not installed in any
runtime. Claude Code, Codex, Antigravity and the rest stay as you configured them: every tool, MCP server and skill
you installed there is still loaded for each worker, and the skills a run needs come on top.

## How it works

1. **A catalog outside the runtimes.** Skills live in the catalog shared with
   nirvana-atlas. When Atlas is installed (`~/.nirvana-atlas`, or
   `NVA_HOME`), Nirvana reads its catalog in place and `nrv skill add` imports through `nva skill add`, so both
   products see one catalog. Without Atlas, imports go to `~/.nirvana/skills-catalog` in the same shape. Each skill is
   kept byte-identical to its source, pinned by commit or digest, with a sha256 per file and a static triage that runs
   nothing.
2. **A run picks its skills.** See the order below.
3. **The worker reads them by path.** The chosen skills are copied, checked against their digest, to
   `~/.nirvana/state/run-skills/<project>/`, outside the project and outside every runtime's configuration. The
   worker's directive lists each `SKILL.md` and tells it to follow them as if installed. The copies are removed when
   the dispatch ends; the pins stay in `~/.nirvana/state/run-skills/<project>.json` and in the audit
   (`x_run_skills`), and `nrv revise` brings the same skills back.

## Which skills a run brings

In this order of authority:

| Source | How | Notes |
|---|---|---|
| The request | `nrv dispatch … --skill <spec>` (repeatable), the `skills` argument of the MCP `dispatch` tool | Always wins. A name the catalog does not have is looked up on skills.sh by that exact name. |
| The target | `skills:` in `squad.yaml`, in `business.yaml`, or in a seat's front matter (`employees/*.md`) | Catalog ids or sources. A pack can reference third-party skills this way without copying them. |
| The engine | `skills.select`, `skills.source`, `skills.trust` | One answer-only model call over the catalog's cards, only when there is something to pick from. |

A `<spec>` is a catalog id, `owner/repo[/path]` on GitHub, `owner/repo#name`, a GitHub tree URL, a git URL or a local
folder. A skill brought from a source for one run is never kept in the catalog; `nrv skill add` keeps one.

## Settings

| Key | Values | Default |
|---|---|---|
| `skills.select` | `declared` (only listed ones), `fill` (plus up to two for what they leave uncovered), `top:N` (the N best, 1 to 5), `off` (none, except what the request names) | `fill` |
| `skills.source` | `declared` (the engine picks nothing), `catalog`, `registry` (the catalog, then skills.sh) | `catalog` |
| `skills.trust` | `ok` (the engine picks only skills with no triage finding), `review` (findings to look at are accepted) | `ok` |

The profiles set them: `economy` = declared / declared, `balanced` = fill / catalog, `max` = top:3 / registry. For one
run, `--skills=<mode>` overrides `skills.select` and `--no-auto-skills` equals `--skills=declared`.

A quarantined skill (an instruction to ignore other instructions, to hide something from the user, or to send
credentials over the network) is never used until it is released in the catalog. A skill that ships hooks or a plugin
manifest is used for its instructions and files only, and the worker is told so.

## What leaves the machine

Only for skills.sh, and only keywords: the name a request gave, or one to four generic keywords the engine's pick
writes when `skills.source` is `registry`. The request itself never does. Imports clone with git directly, without
`npx skills` and its telemetry.

## Commands

| Command | What it does |
|---|---|
| `nrv skill list [--json]` | The catalog: Atlas's, then Nirvana's own store |
| `nrv skill show <id> [--json]` | Where a skill is, its triage, source and license |
| `nrv skill add <source> [--skill <name>] [--json]` | Keep a skill in the catalog (through Atlas when installed) |
| `nrv skill remove <id> [--json]` | Take it out of the catalog |
| `nrv skill search "<keywords>" [--json]` | The catalog, then skills.sh |
| `nrv dispatch … --skill <spec> [--skills <mode>] [--no-auto-skills]` | A run with these skills |

## For host apps and agents

Everything above is reachable without a terminal.

- **JSON.** Every `nrv skill` subcommand takes `--json` and prints one object: `{ok: true, skills: [...]}` for `list`,
  `{ok: true, skill}` for `show`, `{ok: true, added: {id, version, catalog, triage, findings, path}}` for `add`,
  `{ok: true, removed: {id, catalog}}` for `remove`, `{ok: true, catalog: [...], registry: {query, hits, unreachable}}`
  for `search`, and `{ok: false, error}` on a refusal (exit 1, or 2 for a usage error). A catalog entry has `id`,
  `version`, `digest`, `path`, `what`, `not_for`, `triage` (`ok`, `review`, `quarantined`), `selectable`, `catalog`
  (`atlas`, `nirvana`), `source`, `license` and `needs_runtime`.
- **Settings.** `nrv config get|set|unset skills.select|skills.source|skills.trust --global|--project`, and
  `nrv config explain <key>`.
- **MCP.** The `nirvana` server (`nrv mcp`) has `skill_search` (keywords, `registry: true` to add skills.sh),
  `skill_get` (copies one skill to `~/.nirvana/state/session-skills/<id>/` and returns its path and `SKILL.md`, for a
  session to follow without installing it), and `dispatch` takes `skills` (a list of specs) and `skills_mode`.
- **Audit.** `x_run_skills` in the run's trace: `select`, `source`, `trust`, `skills` (each with `id`, `version`,
  `digest`, `catalog` (`atlas`, `nirvana`, `run`), `source`, `triage`, `chosen_by` (`request`, `declared`, `auto`)),
  `notes` and `cost_usd` of the engine's pick.
