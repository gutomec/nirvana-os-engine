# `nrv` — CLI reference

Nobody needs to type these day to day. You talk to the agent you already use (Claude Code, Codex, Antigravity, Pi…) in plain language, and the agent runs `nrv`: *"what squads do I have?"*, *"use Nirvana to write the launch copy"*, *"update Nirvana"*. This page is the reference underneath, for agents and for anyone who wants the direct commands.

Run `nrv help` for the live reference, and `nrv <subcommand> --help` for any command's full options.

```bash
nrv <subcommand> [args]
```

---

## First run

| Command | What it does |
|---|---|
| `nrv install --bootstrap` | Wire the audit hooks into Claude Code, Antigravity and Codex (the installer already does it; idempotent). `nrv setup` is the same repair. |
| `nrv install --check` | Report the hook and PATH wiring; exit 0 if ready, 1 if it needs setup. |
| `nrv install --repair-path` | Windows: list temporary `nrv-*` entries left on the user PATH (nothing written); `--apply` removes exactly those. |
| `nrv doctor` | Full system diagnostic: binaries and runtimes, skills links, hooks, dependencies, registries, pack licenses, and the `config` section with every setting's effective value and origin. Exit 0 healthy, 1 warnings only, 2 a `FAIL` line. |
| `nrv doctor --judge [--runtime=<name>,…] [--if-changed] [--json]` | One short call to the quality judge on each installed runtime, in parallel (about 30 s): in a temporary folder outside any repository, a page that contradicts a one-line brief must be failed by that runtime's own judge. The result is kept in `~/.nirvana/judge-check.json` and plain `nrv doctor` shows it without spending anything. `--if-changed` checks only the runtimes never checked or checked on another engine or runtime version; `nrv update` runs it that way in a terminal. Exit 0 every judge answered, 1 one did not. |

## Configure

| Command | What it does |
|---|---|
| `nrv config list [--json]` | Every operational setting (multi-target, Gauntlet, runtime, routing, supervisor, updates, budget, quality gate) with its effective value, where it comes from (a variable, the project file, the global file, the engine file, the default) and its default. |
| `nrv config get <key>` / `nrv config explain <key>` | The effective value; `explain` adds the description, the default, the allowed scopes and the legacy variable. |
| `nrv config set <key> <value> [--global\|--project]` / `nrv config unset <key> [...]` | Writes `<project>/.nirvana/config.yaml` (the default inside a project) or `~/.nirvana/config.yaml` (kept across `nrv update`), one line at a time, comments preserved. Refuses a value the schema rejects, a scope the key does not accept, and a key pinned by a variable in this shell, each with the reason; every write audits `x_settings_changed`. |

Precedence, always: environment variable > `<project>/.nirvana/config.yaml` > `~/.nirvana/config.yaml` > the engine's `skills/harness/config.yaml` > the default. What survives an update, and what to do when a value is not what you expect, is in [`docs/configuration.md`](configuration.md); the full key table, the variables that stay environment-only and the reasons are in [`docs/architecture/configuration.md`](architecture/configuration.md).

## Talk to it / run work

| Command | What it does |
|---|---|
| `nrv auto "<brief>"` | **Autopilot.** The router picks the best company for your brief, executes it headless, verifies, and runs the quality gate. (= `run --auto`.) |
| `nrv run <business> "<brief>"` | Autopilot against a company you name: dispatch + execute + verify + gate. |
| `nrv dispatch <business> "<brief>"` | Scaffold a run (brief + DNA injection + audit) without auto-executing. |
| `nrv dispatch --business <slug> \| --squad <slug>[:<capabilityId>] \| --agent-x "<brief>" [--exec]` | Name the target yourself; the three flags are mutually exclusive with each other and with `--auto`, and none of them consults the router. `--squad` takes an optional capability id: without one the dispatch resolves the squad's capability from the brief. `--exec` runs it, otherwise it only scaffolds. `--continue-from <project>` (with the same business, squad or agent-x that project ran) has the worker continue that project's session with this new brief; with no session to continue it starts fresh with that delivery as input. Exit 76 means the worker stalled (no activity for `execution.stall_timeout_min`, or none within `execution.stall_no_start_min`) and was ended; `_STATUS.json` says why and what next. (`--judge-x` is the engine's Gauntlet judge, spawned by the evaluator adapter on an evaluation brief; it is not a producer.) |
| `nrv exec [--runtime=<rt>] [--work] [--session=<id>] [--detach] "<prompt>"` | Another runtime as itself: no persona, no outputs folder, no quality gate, and the prompt is never written to the audit (only its size). Without `--work` it answers; with it the runtime works in the current folder (writes files, runs commands) with a dispatch's autonomy, which `execution.headless_skip_permissions` still governs. Every run prints its session id on stderr (`session_id` with `--json`), and `--session=<id>` from the same folder continues it; a session the runtime no longer has is reported as lost. `--detach` starts it as a job and prints the job id; `nrv job wait <id>` hands back the answer, and the prompt waits in a file only the user can read until the job reads and deletes it. Only the operator's own session may run it: a dispatched role is refused. Default timeout 300 s, 1800 s with `--work`. |
| `nrv muse-app "<request>" [--out <folder>] [--timeout <s>] [--detach] [--json]` | The Muse app, only when the person asks for it. It opens muse.ai in their browser with the request and the folder in the message box (`?prompt=`), tells them to press Send and approve Muse saving the file and anything else it asks, then waits for a new file in the folder (default the current one) and prints its path. The Muse app must be open: it carries the file from Meta's cloud to this computer. It never presses Send or approves anything; a dispatched role is refused; the audit records the size of the request, never the request. Default timeout 900 s. `--detach` starts it as a job; `nrv job wait <id>` hands back the files. Links straight into the Muse app do not fill its box (15.1), so the browser is the way in. |
| `nrv dispatch … --exec --detach` | Check the input as any dispatch does, then start the run in the background and print its job id at once, alone on stdout; the run's output goes to `~/.nirvana/state/jobs/<id>.log`. For a caller whose host stops a command early (Hermes at 600 s, Codex at 60 s). Every dispatch, detached or not, is recorded in the job store `~/.nirvana/state/jobs.sqlite` (`NIRVANA_JOB_DB` moves it): job id, project id, command, pid, status, start and end, exit code, outputs folder and the engine's cost once it ends. |
| `nrv job status <id> [--json]` / `nrv job list [--status <s>] [--limit <n>] [--json]` | Where a job is: running, finished (with the delivery state and the dispatch's exit code), cancelled, or lost (its process ended without recording how). |
| `nrv job wait <id> [--timeout <s>] [--json]` | Block until the job ends or the timeout passes (default 540 s, at most 570 s). Exits as the dispatch did (0 delivered, 1 failed, 2 withheld, 3 indeterminate, 75 quota, 76 stalled), 124 while it still runs (call it again), 130 when it was cancelled, 4 for an unknown id. |
| `nrv ask-person "<question>" --default "<pick>" [--option "<choice>"]... [--why "<why>"] [--kind approval] [--wait <s>]` / `nrv ask-person --wait-for <id>` | A worker in a run started with `--ask-person` hands one decision to the person and prints the answer; exit 75 means no answer yet. Unanswered by `orchestrator.question_timeout_min`, the worker's default stands. An approval (`--kind approval`: a gate, an action that leaves the machine, a paid service's spend; also any question whose `--default` would approve) never passes by silence: its default is `Refuse`, at the deadline and wherever nobody can answer. `nrv job questions <id> --json` shows it with `"kind": "approval"`. |
| `nrv seat plan <slug> [<slug>...]` / `nrv seat <slug>` / `nrv seat done` | A worker says who of its business or squad works now (since 0.19.29). `plan` names the seats or agents it expects to play for this request, in order (a later plan replaces it); `<slug>` starts working as one, finishing the one before; `done` finishes the current one. Each goes to the run's `_EVENTS.jsonl` (`team.planned`, `agent.started` and `agent.finished` with an `employee` actor), and every tool call after it carries the member as `seat`. The run's roster is `_TEAM.json`, written when the worker starts; a slug outside it exits 2 and names the known ones. Outside a run nothing is recorded and it exits 0. |
| `nrv job tell <id> "<change>" [--brief-file <f>] [--via <app>] [--json]` | Tell the work under way something it must take into account now, instead of revising it after it ends (or the text in `NIRVANA_MESSAGE`). Kept in the run folder's `_MESSAGES/`; the worker reads it at its next step, in the session it is working in: Claude Code after its current tool call (a hook in the worker's own settings file), Codex after its next command or file change (the engine's trusted `post codex` hook), Antigravity before its next model call (its PreInvocation hook). Another runtime does not read it before the end, and the command says so. `--brief-file` is the brief rewritten whole: the gate judges by it, followed by the messages sent since; without it, the messages follow the brief the gate reads. At most 20 messages a run, 8000 characters each. |
| `nrv job cancel <id>` | End the job's process and everything it started (`taskkill /T` on Windows), and close its run in the ledger as `nrv run-track stop` does. Files already written stay. |
| `nrv mcp` | The engine as an MCP server on stdio, for any agent host to start (since 0.19.0). Speaks revision 2026-07-28 (`server/discover`, the version in each request) and 2025-11-25 (`initialize`). Tools: `find`, `dispatch` (returns a job id at once; the work runs as a detached job and outlives the server; `skills` and `skills_mode` give the run Agent Skills), `skill_search`, `skill_get` (an Agent Skill for the calling session, copied and read by path, never installed), `job_status`, `job_wait` (at most 45 s, with progress; "still running" means call it again), `job_cancel`, `job_tell` (a change for the work under way, read at its next step), `job_list`, `revise`, `team_cost`, `lessons_list`, `lessons_accept`, `lessons_reject` (only the person decides: a bot's accept or reject is refused). A team member's business and auto dispatches are refused as on the command line. Logs go to stderr. Reference: [`skills/_shared/adapters/mcp.md`](../skills/_shared/adapters/mcp.md). |
| `nrv mcp register [--host claude\|codex\|hermes\|all] [--dry-run] [--json]` | Write the server where each installed host reads its MCP servers: Claude Code through `claude mcp add --scope user nirvana`, Codex as `[mcp_servers.nirvana]` in `~/.codex/config.toml` (`tool_timeout_sec = 120`), Hermes as `mcp_servers.nirvana` in the default profile and in each Nirvana team profile (`timeout: 120`). Idempotent, backs up every file it edits, skips a host that is not installed. Install never runs it. OpenBot and Orca run Claude Code or Codex, which read those configs. |
| `nrv hosts [list] [--json]` | The personal agents the person already talks to (Hermes Agent, OpenClaw): which are on this computer and which have Nirvana. It also prints the block any other agent that speaks MCP takes (since 0.19.28). |
| `nrv hosts add <hermes\|openclaw>` / `nrv hosts remove <hermes\|openclaw>` | Give one the Nirvana skill and tools, or take them out again, in that agent's own settings, with a copy of each file kept first. Hermes: `skills.external_dirs` and `mcp_servers.nirvana` in `~/.hermes/config.yaml`; taken out, the audit hooks the installer may have wired go too. OpenClaw: its own `openclaw mcp add` and the shared skills folder; taken out, the skill is turned off in OpenClaw only. Whoever can write to that agent can then ask this computer for work. |
| `nrv dispatch … --exec --skill <spec> [--skills=<mode>] [--no-auto-skills]` | A run with Agent Skills that are not installed in its runtime (since 0.19.23). `<spec>`: a catalog id, `owner/repo[/path]`, `owner/repo#name`, a git URL or a folder; repeatable. The run also brings the skills its target lists under `skills:` and the engine's own pick (`skills.select`, `skills.source`, `skills.trust`). The worker reads each `SKILL.md` by path; its runtime keeps the person's own tools, MCP servers and skills. Reference: [skills.md](./skills.md). |
| `nrv skill list\|show <id>\|add <source> [--skill <name>]\|release <id>\|remove <id>\|search "<keywords>" [--json]` | The Agent Skills catalog, in `~/.nirvana/skills-catalog`: imports pinned by commit or digest, with a static triage that runs nothing. `search` sends only its keywords to skills.sh. |
| `nrv revise <project> "<change>"` | Apply a change while keeping the same runtime session; with none to continue, a fresh session seeded with the brief, the delivery and the gate findings. |
| `nrv revise --last [<business\|squad>] "<change>"` | The same, on the newest run (of that worker). |
| `nrv lessons list [--status pending\|accepted\|rejected\|all] [--entity <slug>] [--json]` | The lessons a revised run proposed when it closed: one per revision item for each seat that worked (participation.json; none named: `_all`, the whole business or squad). Each has a rule in neutral words (the request's framing dropped, never the owner's sentence as written), a level (`case`, `class`, `all`), why (or `inferred`), the date and the condition that invalidates it. Drafted without a model call. A pending lesson does nothing and no run waits for it. |
| `nrv lessons accept <id> [--rule "<text>"] [--level case\|class\|all] [--why "<text>"] [--invalidated-when "<text>"]` / `reject <id>` / `forget <id>` | Accept (optionally rewording it): from the next run the lesson is in the prompt of its business's or squad's worker, at most 8 per seat. Reject keeps it out and the same draft is not proposed again; forget removes it. Accepted lessons live only in `~/.nirvana/state/seat-lessons/<business-or-squad>/<seat>.md` (`NIRVANA_SEAT_LESSONS_DIR` moves it, never into the library: a root under `~/businesses`, `~/squads` or `~/nirvana-packs` is refused). Same as the `lessons_*` MCP tools. |
| `nrv launch <name> --pillars=brand,marketing,gtm` | Scaffold a multi-pillar 360° launch (default: all 11 pillars). |
| `nrv ask <clone> "<question>"` | Talk directly to a single specialist (mind-clone), DNA injected. |
| `nrv multi-target plan\|run\|status <plan.json>` | Multi-target engine by plan file (alias `nrv mt`): `plan` compiles the waves, `run` executes them over the Run Kernel (`nrv config set multi_target.enabled false` or `NIRVANA_MULTI_TARGET_KILL_SWITCH=1` turns it off), `status` reads the projection. |

Useful flags on `run` / `auto`: `--single` / `--team` (how many seats of the business run the brief — by default a director reads the brief against the org chart and decides, answering "one seat" when one is enough; `--single` skips that call, `--team` asks for a chain of 3 to 6), `--zip` / `--pdf` (bundle deliverables), `--runtime=claude-code|codex|antigravity-cli|kimi-cli|grok-cli|pi`, `--max-budget=<usd>`, `--timeout=<min>`, `--mode=agentic|cards` (routing mode), `--execution-mode=standard|gauntlet|auto` (default `standard`), `--gauntlet-intensity=light|balanced|exhaustive` (a Business target needs `NIRVANA_BUSINESS_GAUNTLET_ALLOWLIST=<slug>`), `--run-id=<runId>` (adopt a Run already prepared in the project's kernel, the way Glance does).

## Briefs

The orchestrator writes one brief per business with a **brief template**. The engine ships four: `slim` (the default: labelled lines, the user's words by path), `standard` (the six sections: Request verbatim, Decisions, Your part, Inputs, Done when, Output), `detailed` (the six plus Suggested structure and Method, one criterion per item) and `karpathy` (slim plus an explain-back: a plain-language summary, a diagram and, when it helps, an HTML explainer; it costs more tokens per delivery). `briefing.template` picks one; a name resolves to `<project>/.nirvana/brief-templates/<name>.md`, then `~/.nirvana/brief-templates/<name>.md` (under `NIRVANA_HOME` when set), then the engine's.

| Command | What it does |
|---|---|
| `nrv brief template [--template <name>] [--for <name>] [--full]` | Prints the active template's skeleton on stdout, and on stderr its name, origin (project, global, engine), path and what chose it. `--for <name>` puts `.nirvana/briefs/<name>.request.md` on the Request line; `--full` prints the whole file. An unknown name fails and lists the available ones. |
| `nrv brief templates [--json]` | Every template name, its origin and what it overrides; `*` marks the active one. |
| `nrv brief request <name> [--text "<words>"]` | Writes the user's words, verbatim, to `.nirvana/briefs/<name>.request.md` (stdin without `--text`) and prints the path. |
| `nrv brief check <file> [--template <name>] [--json]` | Checks the labels the template requires (at least Request and Done when), that a slim Request names a file, the Session line, and what the settings forbid. A brief in the other format is checked against the engine's template of that format. Exit 1 on a problem. |
| `nrv brief decide <file> "<decision>"` | Appends a decision to Decisions while the run works, in either format. |
| `nrv intake <business\|squad>[:<capability>] [--kind squad\|business] [--format=json]` | The questions a target declares for its user: each capability input with `ask`, or each `intake:` entry of a business, with its options and default. The orchestrator asks only those the request does not answer and passes the answers as `nrv dispatch --intake <name>=<value>` (repeatable), which writes them into the brief under `## Intake`; a required question left unanswered gets its default (`x_intake_default`). Read-only, exit `0`; `4` for an unknown target. |
| `nrv media [--format=json]` | What this machine can make besides text, detected offline: image, video and speech providers from API key names (never values), MCP servers configured for the runtimes and programs on PATH, plus the media tools (ffmpeg, Playwright browsers, whisper, ...). A squad or business that declares `media:` (or names image, video or speech in a capability's `tools_required` or its `dependencies.yaml`) gets the same as a `## Media available` section in its worker's brief. |
| `nrv brief init <name> [--from <name>] (--project\|--global) [--force]` | Copies a template where you can edit it: the engine's same-name one, or `--from` another. Refuses to overwrite without `--force`. |

A brief's `Session: continue <project>` line is the same as `nrv dispatch --continue-from <project>`. Each dispatch copies the template and the user's words into its run folder (`brief-template.md`, `request.md`) and records both with their sha256 in `x_brief_template`. `briefing.altitude` is a legacy alias read only while `briefing.template` is unset: `outcome` selects `standard`, `guided` selects `standard` with a suggested structure, `prescriptive` selects `detailed`.

## See it happen

| Command | What it does |
|---|---|
| `nrv glance [--read-only]` | Open the **Glance** web cockpit: live runs, the capability graph, and the audit trail of everything your organization is doing. In an adopted project, a chat Message runs a child `dispatch.ts` with a live timeline, cancel, and recovery after a restart; `--read-only` disables execution and every write endpoint (`NIRVANA_GLANCE_EXECUTION=0` keeps the cockpit up without spawning). The gear opens the "Settings" panel: every `nrv config` key with its own control, saved per key into the project or the global file and holding from the next Message; the `.env` section stays for secrets, library scope and `LLM_CASCADE`. |
| `nrv tui [--once\|--json]` | Terminal cockpit: live audit, active projects, registries. |
| `nrv watch [project]` | Tail audit events live in the terminal. |
| `nrv audit-view <project>` | Rich chronological view of a project's audit chain. |

## Discover

| Command | What it does |
|---|---|
| `nrv route "<brief>"` | Route a brief and show the decision (HIGH / AMBIGUOUS / NO_MATCH). |
| `nrv find "<query>"` | Dry-run capability discovery. |
| `nrv search "<query>" [--kind=business\|squad\|mind-clone]` | Keyword + BM25 search across your libraries. |
| `nrv list-businesses` / `nrv list-squads` / `nrv list-clones` | List what's in your libraries (`--format=table\|json`). |
| `nrv inspect-clone <slug> [--commands\|--dna]` | Inspect a single specialist. |

## Projects

| Command | What it does |
|---|---|
| `nrv init <dir>` | Create a new Nirvana project: `.nirvana/project.yaml`, a `.env` with the library scope, and the contract in `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`. `--orchestrators=always` (the default when run by an agent or a script) makes Nirvana the orchestrator of every concrete deliverable; `--orchestrators=on-demand` writes a short note and Nirvana acts only when asked by name. `--copy` (portable delivery), `--scope=project\|merge`. `--blueprint <slug>[@<x.y.z>]` (since 0.19.30) makes the project from a blueprint of the library, below. |
| `nrv resume <project>` | Resume an incomplete project from its audit log. |
| `nrv export <project> [--format=zip\|tgz]` | Bundle a project's outputs to share. |
| `nrv clean <project> [--hard]` | Remove a project scaffold (trash by default). |

A project is where a run's audit, briefs and deliverables live, for every runtime — including OpenClaw, whose agent must have the project as its workspace. How each one enters it: [docs/architecture/project-directory-and-runtimes.md](architecture/project-directory-and-runtimes.md).

## Blueprints

A blueprint is the plant a kind of project is born from: the rules its agents follow, the method, the scripts and the folders of one kind of work, with versions that reach the projects already born from it (since 0.19.30). The library is global, at `<NIRVANA_HOME or home>/blueprints/<slug>/`.

| Command | What it does |
|---|---|
| `nrv blueprint new <slug> [--from <project>]` | A blueprint in the library. With no project, a skeleton; with `--from`, a proposal read from the project: folders named like method, scripts, templates or tests become `owned`, the other top-level files and folders `seed`, folders named like clients, data or leads `data` (made empty, never copied), and `outputs/` and caches `exclude`. Links, the engine's files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.nirvana/`, `.env.example`), `.claude/settings.local.json`, the `*.blueprint-new` files an update left beside changed files and any file carrying a secret or personal data stay out and are named (`validate` warns about a `*.blueprint-new` a blueprint holds). The project's own lines of `AGENTS.md` become the rules. Read `blueprint.yaml` before the first release. |
| `nrv blueprint validate <slug\|folder> [--run]` | The admission gate, below. `--run` also creates a project in a temporary folder and runs the blueprint's check there, which must exit 0. |
| `nrv blueprint install <folder\|zip> [--force]` | The static gate, then into the library. It copies only: nothing of the blueprint runs. A slug already there needs `--force`, which keeps the list of its projects. |
| `nrv blueprint list` / `show <slug>` | The blueprints with their newest version and how many projects use each. `show` adds the folder of its working copy in the library (`folder` in `--json`), where it is edited before a release, what it requires, its files by class, the scripts and executables it brings, the runtime configuration it brings (first, marked `!`), its versions and its projects. Projects whose folder is gone leave the list. |
| `nrv blueprint release <slug> --version <x.y.z> --notes "<what changed>"` | Close a version: semver, greater than the last; the gate must pass. `--notes -` reads the notes from standard input instead (UTF-8, trimmed, at most 8 KiB, never empty), the way for a host to pass free text that a command line would not carry intact. It writes the version into `blueprint.yaml` and the notes into `CHANGELOG.md`, and keeps `releases/<x.y.z>.zip` with the hashes of its owned files in `versions.json`. |
| `nrv blueprint export <slug> [--out <file>]` / `remove <slug>` | A zip with every release, which `install` accepts in another library. `remove` takes it out of the library; projects born from it keep working, and `check` still runs from what their `project.yaml` recorded. |
| `nrv init <folder> --blueprint <slug>[@<x.y.z>]` | A project born from the newest (or that) release, in a new or empty folder. The requirements are checked first; a missing program, engine version or library entry stops it before anything is created, and each is named. It copies the owned and seed files, makes the data folders empty, records the slug, the version and the owned files' hashes in `.nirvana/project.yaml`, puts the rules after the engine's block in `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, and registers the project. |
| `nrv blueprint status <project>` | The blueprint and version it was born from, the owned files changed since, and whether a newer version exists. |
| `nrv blueprint update <project> [--to <x.y.z>] [--dry-run]` | Bring the project to the newest (or that) version. An owned file nobody changed is replaced; a changed one stays, with `<file>.blueprint-new` beside it; an owned file the new version drops goes only if unchanged; an owned file the new version did not change is left alone and not listed. A data folder new in the version is made empty (one the person removed stays removed). Seed files and existing data are never touched. The rules block and `project.yaml` are updated, and what changes is first copied to `.nirvana/blueprint-backups/<date>/`. `--dry-run` lists the actions and changes nothing. |
| `nrv blueprint check <project>` | Run the blueprint's check in the project. It runs only when asked. On Windows a program that is a `.cmd` or `.bat` launcher starts the program the launcher names when it can be read (npm, pnpm, yarn); any other batch file is refused, since it starts only through cmd.exe. |

Every subcommand takes `--json`. Exit 0 done, 1 refused or failed, 4 wrong arguments.

**The manifest.** `blueprint.yaml` holds `schema_version: nirvana.blueprint/v1`, `slug`, `name`, `description`, `version`, `requires` (`nirvana_os` range, `programs` on PATH, `runtimes` `any` or a list, `library` with `businesses`, `squads` and `mind-clones`), `files` with four classes, `agents` (the rules file, `AGENTS.blueprint.md` by default) and `check`. `owned` files belong to the blueprint and follow its versions; `seed` files are copied once and are the project's from then on; `data` folders are made empty and never carry files; `exclude` never enters. An entry ending in `/` is a folder; an `exclude` glob without `**` matches from the blueprint's root. The check is one program with its arguments, run without a shell, so `&&`, pipes and redirects are plain words.

**The gate.** `validate`, `install` and `release` refuse a blueprint whose manifest is invalid; whose paths leave its folder (`..`, absolute paths, links pointing outside); that carries a secrets file (`.env`, keys, credentials), a secret found by the engine's scanner, or personal data (an e-mail address outside the example domains, a CPF with valid check digits); that carries files in `data`, in `exclude` or under `.nirvana/`; or whose rules file is missing, over 32 KiB (every runtime reads it on every turn) or carries a `nirvana-os` marker. Every release kept in `releases/` passes the same gate. Runtime configuration (`.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`, `.codex/`, `.gemini/`, `.vscode/tasks.json`) is a warning, listed by `validate`, shown first by `show` and present in `--json` as `runtime_config`: a runtime that opens such a project may run code from it on its own.

**Projects come from releases.** The files a project receives, at birth and in every update, come from the release zip, never from the working copy in the library, and the hashes it records are those of the files as they landed. The working copy may differ from every release (edits not released yet, a pack's own copy) without reaching a project.

**In a pack.** A paid pack carries blueprints in `starter-pack/blueprints/<slug>/`, listed under `blueprints` in `PACK-MANIFEST.json`. The pack's setup and `nrv update <pack>` install them into the library like its squads, businesses and mind-clones: each one entering passes the gate above first (a refusal stops the whole install), nothing of it runs, a copy you changed is backed up before an update replaces it, `--keep-blueprints` leaves what is on disk, and the library's `projects.json` stays, so the projects born from a blueprint keep updating from it.

**The rules block.** The engine's block and the blueprint's share the instruction files, and each side replaces only its own:

```markdown
<!-- nirvana-os:blueprint:v1 -->
<!-- blueprint <slug> <x.y.z>: the rules of the blueprint this project was born from; nrv blueprint update replaces this block -->
...the rules...
<!-- /nirvana-os:blueprint -->
```

## Libraries & distribution

| Command | What it does |
|---|---|
| `nrv install <source> [--dry-run\|--force\|--scope=project]` | Install a business / squad / mind-clone from a dir, tarball, http or git URL (auto-detects type). A paid pack installs with its own `setup.sh` / `setup.ps1`. |
| `nrv installed [--all] [--kind=...]` | List active installations. |
| `nrv uninstall <name>` / `--engine` / `--hooks` | Remove an installed asset; the engine (keeps `~/squads`, `~/businesses`, licenses and logs); or only the audit hooks. |
| `nrv pack create <dir>` / `inspect` / `publish` | Bundle and share assets (`.tgz` + sha256). |
| `nrv index` | Re-index squads + businesses after manual edits. |
| `nrv activate <slug>\|--all [--dry-run] [--confirm-heavy] [--only-declared] [--json] [--fix-with-agent[=<runtime>]]` | Install what a squad's `dependencies.yaml` declares. Node and Python packages go into the squad's own environment, `~/.nirvana/envs/<slug>/` (sub-apps under `subapps/<dir>/`, Python in `.venv`), with versions as declared. The squad folder only gets a best-effort `node_modules` link to the environment (never over a real folder, excluded through `.git/info/exclude`, not `.gitignore`); workers resolve packages through `NODE_PATH`, a Node ESM hook and an `npx` shim on `PATH`. Installs only when the declared specs changed, so an active squad costs milliseconds. A dispatch prepares the same environment on demand, so activation is optional for packages. `--all` walks the library one squad at a time. After a failure the output depends on who runs it: an agent session (detected by the same session markers routing uses) or a script gets a block between `=== nrv activate: issues for the agent ===` and its end marker, one entry per issue with the squad, the dependency, the useful error lines, the fix command, the `nrv activate <slug>` re-check and whether the fix needs the user's permission; `--json` prints the same data on stdout. Neither prompts, and the exit code is non-zero when something failed. A person at a terminal (stdin and stdout on a TTY, no agent marker) gets a summary and the offer to let an installed runtime fix the failures headless, scoped to them, after which those squads are checked again. `--fix-with-agent[=<runtime>]` runs that fix without asking, in any context (no value: the session's runtime, else the first installed). |
| `nrv deps [status] [--json]` | The squad environments (count and apparent size), the legacy shared store `~/.nirvana/node_modules` and venv when present (squads no longer install there), the pinned tool caches, and any dependency tree found outside them. `nrv deps install <pkg>` / `link <dir>` keep working on the shared store for engine and manual use. |

## Teams & bots

Asked for in plain words: *"build a team for this project from my businesses"*, *"set this team up as bots in my Hermes"*, *"use my image bot for the pictures"*. The agent runs these.

| Command | What it does |
|---|---|
| `nrv team candidates "<request>"` | The businesses whose roles fit a request, with their employees and mind-clones. The agent reads the list and chooses the roles. |
| `nrv team init <slug> ["<purpose>"] [--here]` | Write the team file, `.nirvana/team.yaml`, under `~/.nirvana/teams/<slug>` or in the current project. |
| `nrv team sync [--team <slug>\|--dir <folder>] [--host openbot\|hermes\|orca\|claude-code]` | Validate the team and write each member where the host reads it. On OpenBot it names the agents for the host's own agent to create. On Hermes it creates the Bots that are missing. On Claude Code it writes one subagent per member. On Orca (since 0.18.10) the first sync prints one `orca bot create --offer` command per missing member, for the person's Nirvana bot to run from its chat so the owner presses Create bot on each card; the next sync writes each new bot's `memory/nirvana-team-<team>.md` and one `MEMORY.md` line, and prints the steps of the group, which the owner makes by hand (`teams.md` §4d). Each member is told to hand a part that is a squad's capability to `nrv dispatch --squad=<slug>:<capability> --exec`, so that part gets the gate, the program checks, the seal and one audit trace, and to decide and record in `_DECISIONS.md` instead of waiting for the person. Since 0.18.9 the engine refuses `nrv dispatch --business`, `--auto` and `--agent-x` when the caller is a team member: a Hermes profile whose `SOUL.md` carries the team's section, or an OpenBot agent whose workspace does. A member hands squad parts with `--squad=<squad>:<capability>`. On Hermes the sync also empties the `MEMORY.md` a cloned profile copied from its owner (keeping a backup the first time) and brings a stale audit hook matcher to the current one, and it sets a tier's model with `hermes -p <profile> config set`. On OpenBot it names the tier's provider, model and reasoning effort in each `create_agent` line. |
| `nrv team status` / `nrv team remove` | Where each member is (an Orca member is ready, card pending or missing), and the cost of the team's last project; take the team's instructions out of the hosts. Agents, profiles and bots are never deleted. |
| `nrv team finish [<project>]` | The orchestrator's last step. Refuses, naming what is missing, unless `delivery.md` and every file it lists exist. Then writes `_COST.json` as `nrv team cost` does and tells the person: a desktop notification, `hermes send` when `team.yaml` names `notify.hermes`, and a run of an OpenBot routine when it names `notify.openbot` and that agent has Local scripts on. With no `notify:` only the desktop notice is shown (`teams.md` §4e). |
| `nrv team cost [<project>] [--json]` | What a project of the team cost, read only from each source: every member profile's Hermes `state.db` sessions, the team's OpenBot `agent_usage_records`, and the engine's dispatches whose outputs are inside the project folder. Writes `_COST.json` there (per member, per source, total, how each is counted, and a snapshot of the host rows, since OpenBot deletes an agent's usage with the agent). With no project, the newest folder under the team's output root. |
| `nrv team flow <squad> [--workflow <name>]` / `--created <workflowId>` / `--list` / `--forget` | A squad's workflow as an OpenBot workflow: the plan the agent builds, and the record that tells it when to run it. |
| `nrv bot list [--host nirvana\|openbot\|hermes]` | The agents that can be handed work: the person's own bots, OpenBot agents with Local scripts on, and the Bots of the Hermes roster. |
| `nrv bot create "<name>" --runtime <claude-code\|codex> [--description "..."] [--model <id>] [--id <id>]` | A bot of the person's own, in `BOTS_DIR` (default `~/bots`): `bot.yaml` and a `SOUL.md` to change. Its turns run with the engine's MCP server, and the work it starts waits for the person's approval. `NIRVANA_BOT_SPEC` (JSON) can carry the name and description instead of the command line. |
| `nrv bot show <id>` | One of the person's bots with its instructions (`SOUL.md`), and whether they are the ones Nirvana wrote. |
| `nrv bot edit <id> [--name "..."] [--description "..."] [--runtime <claude-code\|codex>] [--model <id>\|--no-model] [--instructions <file>\|--default-instructions]` | Change a bot: its name (its id stays), what it does, its runtime, its model and its instructions. Instructions Nirvana wrote follow a new name or description; the person's own stay. `NIRVANA_BOT_CHANGES` (JSON, `soul` for the instructions) carries the same. A bot with connectors stays on claude-code. |
| `nrv bot remove <id>` | Remove one of the person's bots; the files its calls made stay. |
| `nrv bot connectors <id> [--set]` | The person's connectors the bot may use, and the MCP servers its runtime offers, each with whether it is signed in. `--set` gives it the list in `NIRVANA_BOT_CONNECTORS` (JSON: `[{name, url?, access: ask\|allowed}]`); `ask` sends each use to the person for approval. claude-code bots only, for now. |
| `nrv bot ask "<agent>" "<task>" [--out <dir>] [--timeout <90s\|10m\|2h>] [--host <h>] [--detach]` | Send the task, wait for the answer and bring the files into the folder. The person's own bots are called first. `--detach` makes the call a background job that `nrv job` follows (events, questions, approvals); `NIRVANA_BOT_TASK` can carry the task. Exit 2: an OpenBot agent waits for its person. A Hermes Bot's turn is run with `--usage-file` where the installed Hermes takes it, and its cost is printed and recorded in `x_bot_called`. A Hermes turn stopped at `--timeout` prints the `hermes -p <bot> --resume <session> -z` command that continues it on Hermes 0.21.2 and newer. |
| `nrv bot status <deliveryId>` | Pick up an OpenBot call that waited for its person or ran out of time. |
| `nrv service list [--json]` | The outside services the app that started the work lends this run, in the person's order: a voice, an image, a video, a search. The app sets `NIRVANA_HOST_SERVICES_URL` and `NIRVANA_HOST_SERVICES_KEY` for the run; outside such a run nothing is lent. |
| `nrv service find ["<what you need>"] [--service <id>]` | The tools that fit, with their arguments, as the host reads them from each service's own tool server. With no words: what is lent. |
| `nrv service call <service> <tool> [--args '<JSON>' \| --args-file <file> \| --stdin] [--out <dir>] [--wait <s>]` | Use one tool and bring the files it made into the folder (default `services/` in the run folder). The host decides what needs the person's OK: the command then asks them as an approval of the run and waits in steps. Exit 0 done, 1 failed or the host cannot be asked, 3 refused, 4 wrong arguments, 75 no answer yet (run the same command again). |

Hosts and their limits: [`skills/_shared/adapters/teams.md`](../skills/_shared/adapters/teams.md), [`openbot.md`](../skills/_shared/adapters/openbot.md), [`hermes.md`](../skills/_shared/adapters/hermes.md), [`orca.md`](../skills/_shared/adapters/orca.md).

## Health & self-improvement

| Command | What it does |
|---|---|
| `nrv validate <kind> <slug\|path> [--fix] [--strict] [--json]` | Admission gate for one squad, business or mind-clone (`nrv verify` is an alias). |
| `nrv validate <kind> --all [--record [--allow-regression]]` | Verify every installed entity of a kind; `--record` writes the debt baseline. |
| `nrv validate --pack <content-dir> [--json]` | Verify a pack's content before it ships. |
| `nrv evidence <squad\|business\|clone> <slug> [--json]` / `--all [--kind <k>]` | What is proven about an entity, each kind of proof on its own: structure, delivered, changed since, dependencies, on a host. Each answers verified, failed, stale, not measured or does not apply; not measured is never a pass. Read-only, exit `0`. |
| `nrv performance [<business\|squad> <slug>] [--days N] [--json]` | How each business and squad has been doing: runs, outcomes, share that passed the gate with no correction, mean corrections, median time, cost, and the finding that recurs. An unknown value prints as unknown, never as zero. A finding that recurs is told to that entity's next worker up front. |
| `nrv seal check <project>` / `--dir <outputs folder>` | Whether a delivery is still what the gate approved: the files edited, removed or added since, and the inputs it was built from that changed. Exit 0 intact, 1 moved or unsealed. |
| `nrv validate-chain <project> [--strict\|--all]` | Audit-chain integrity check. |
| `nrv migrate <slug\|path> --to 6 [--apply] [--all] [--map-refs]` | Convert a squad to Squad Protocol 6.0: canonical workflow documents, extension-less refs, acceptance from `success_indicators` (`nrv migrate-squad` is an alias). |
| `nrv migrate <slug\|path> --rollback <ts>` | Undo a conversion from its backup, while the squad has not changed since. |
| `nrv baseline [--days=N] [--save]` | Snapshot system KPIs from the audit log. |
| `nrv improver run [--days=N]` | Meta-Nirvana: mine the audit log and propose improvements. |
| `nrv update [--check [--json]]` | Update the engine. A release install moves along its channel and never to an older or equal version: a stable engine to the newest greater stable, a prerelease to the newest greater release, prerelease or stable. `--check` names the release it would install. `NIRVANA_ENGINE_URL` / `NIRVANA_ENGINE_TARBALL` pin the source. A git checkout at `~/nirvana-os` is pulled instead (`--branch=`, `--force`, `--skip-pull`). Before installing, backs up the deployed skills under `~/.nirvana/skills-backup-<stamp>/`; on Windows, directory links are preserved as junctions, and linked dependency stores are not copied into the backup. Afterwards it checks every installed pack that has a license. `--check --json` answers on one line of JSON for a host app: `engine` (`installed`, `latest`, `newer`, `path` `release` or `git`, `whats_new` per language from the release notes, `error`) and `packs` (each with `slug`, `installed`, `latest`, `newer`, `license`, `error`); it exits 0 even when the release list is out of reach. |
| `nrv update <pack> [--keep-clones\|--keep-squads\|--keep-businesses\|--keep-blueprints] [--check [--json]]` | Update an installed pack with its own license (`~/.nirvana-license/packs/<pack>/`, then the single `~/.nirvana-license/PROVENANCE.json`). A component you changed since the pack installed it is backed up under `~/.nirvana/backups/packs/<pack>/<stamp>/` before the overlay replaces it; `--keep-<kind>` leaves what is on disk as it is (new components still arrive). On a license error, download the pack again and run its setup. |
| `nrv license [status\|check\|install [<path>]\|activate] [--pack <slug>]` | Show a pack's provenance, install a `PROVENANCE.json`, activate a machine. |

> `nrv validate` exits `0` admitted · `1` an error the debt baseline does not cover · `2` only warnings, under `--strict` · `64` usage error or unknown entity. The system doctor moved to `nrv doctor`; `nrv validate` with no arguments still runs it, with a deprecation notice, for one release. Kind aliases: `biz`, `clone`, `mc`. Full contract: [docs/architecture/validate-gate.md](architecture/validate-gate.md).
>
> `nrv migrate` is dry run by default: it prints the report and writes nothing until `--apply`, and every applied run leaves a timestamped backup that `--rollback <ts>` restores. `--all` walks the whole squad library. Full contract: [SQUAD_PROTOCOL_V6.md](../skills/squads/SQUAD_PROTOCOL_V6.md) §35.

---

## A few real invocations

```bash
nrv doctor                                              # health check first
nrv auto "build a landing page for a logistics SaaS"          # autopilot, router picks the company
nrv run brand-creative-studio "Manifesto for a SaaS called Atlas"
nrv launch atlas --pillars=brand,marketing,gtm
nrv ask rory-sutherland "Critique this headline: ..."
nrv glance                                              # watch your organization work
nrv init ~/Projects/cliente-x --copy
```

> Every run writes a `trace_id` into an append-only audit log. Replay or verify any project with `nrv validate-chain <project> --strict`.
