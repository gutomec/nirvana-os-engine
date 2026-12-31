# Your configuration, and what survives an update

You normally change settings by asking your agent ("what is configured?",
"cap each run at US$ 5"); it runs `nrv config` for you. This page explains
where those settings live.

Nirvana-OS reads settings from five places. Four of them belong to the engine,
a project or your shell. **One belongs to you and is never replaced:**

```
~/.nirvana/config.yaml
```

Everything the engine ships — including its own `skills/harness/config.yaml` —
is overwritten on every `nrv update`. A setting you put there is gone the next
time you update, and nothing tells you it left. The file above is the layer
that stays.

## The five layers

Strongest first. The first one that has a value wins.

| | Layer | Where | Survives `nrv update`? |
|---|---|---|---|
| 1 | Environment variable | your shell, a CI runner | n/a — it is set per run |
| 2 | Project | `<project>/.nirvana/config.yaml` | yes; it travels with the repository |
| 3 | **You** | `~/.nirvana/config.yaml` | **yes** |
| 4 | Engine | `skills/harness/config.yaml` | **no — replaced every update** |
| 5 | Schema default | in the code | n/a |

`NIRVANA_HOME` moves layer 3 with it, so a machine that relocates the Nirvana
home keeps its own settings there.

A variable always wins. That is deliberate: scripts, CI and the processes the
engine spawns need a way to pin a value that no file can override. `nrv config`
refuses to write a key a variable is currently pinning, and says which variable.

## What to do

You rarely need to open the file. The command writes it, validates the value
and keeps your comments:

```sh
nrv config list                                 # every key: effective value, where it came from, default
nrv config explain quality_gate.max_revisions   # what the key does, its scopes, its variable
nrv config set quality_gate.max_revisions 3 --global
nrv config unset quality_gate.max_revisions --global
```

Two keys deserve a word, because the obvious thing to set is the thing not to
set. `execution.model` and `execution.effort` are empty by design: a dispatch
names no model and no effort, so each CLI uses whatever its own configuration
says. With no effort set, a worker that runs on the same runtime as the session
that started it takes that session's effort: Claude Code hands it to its
commands as `CLAUDE_EFFORT`, and Codex records it on each turn of the session.
Pinning them here overrides that for every run on this machine, including
runtimes where the value means nothing. Set them when you have a reason, not as
setup. Since 0.19.36 only the `economy` profile sets an effort (`medium`).

Two keys turn on Nirvana's own tools for every worker, since 0.19.38:
`tools.browser` (the web browser, `nrv browser`) and `tools.computer` (the
desktop apps, `nrv computer`). Both are `false`: a worker uses the browser and
computer use of the runtime it runs on. `NIRVANA_TOOLS_BROWSER=1` and
`NIRVANA_TOOLS_COMPUTER=1` turn them on for one run, as a host app does for the
work started where the person turned them on. Each tool installs itself on its
first use. Which browser a run uses is never asked: see `nrv browser status`.

On a computer with no Google Chrome there is no browser to turn on. Workers are
told there, whatever `tools.browser` says, that `nrv browser read <url>` gives a
public page as text and saves a public PDF in the project, by its path; it does
not click, fill or sign in.

`delivery.check` (`true`) is the one switch for everything that checks a
delivery before it reaches you: the second review, the verification, the
quality gate with its judge, and the corrections they ask for. With it off,
what the worker returned goes out as it is and the run says it was not checked;
only the value of a secret this machine holds still withholds it. Like every
key here it holds in all projects (`--global`) or in one (`--project`), and the
project's own value wins.

`library.scope` (`global`, `project` or `merge`) is which library a project
sees, and `orchestrator.mode` (`on-demand` or `always`) is when the agents in
it use Nirvana. Since 0.19.40 both can be chosen for every project
(`--global`). A project's own choice wins over that one, as everywhere, and is
kept in its `.nirvana/project.yaml`, where `nrv init --scope` and
`nrv init --orchestrators` also write it. A project that never chose follows
every project's, the ones made before 0.19.40 included.

Since 0.19.41 a change of `orchestrator.mode` reaches the agents on its own.
Claude Code, Codex and Antigravity are told the mode in force when a session
starts, where the project's `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` was written
for the other one; a session already open keeps the one it started with, except
in Antigravity. A project's own choice also rewrites the engine's note in those
three files, in place and with your lines kept, for every other runtime that
reads them. A choice for every project changes no file: for another runtime,
run `nrv init .` in the project.

Inside a project, `set` and `unset` default to `--project`; outside one, to
`--global`. `--global` is always explicit about which file it means.

The file is born with a header that repeats this, so whoever opens it later —
you, a teammate, a support conversation — does not have to find this page
first. An existing file is never re-headed and never reformatted: writes are
line-by-line and your comments stay.

## When something looks wrong

```sh
nrv doctor
```

Its `CONFIG` section names your file, says whether it has anything in it, and
what to run. An empty or absent file is not a fault — it means every setting is
still at its default, which is the normal state of a fresh install.

To see *why* a value is what it is rather than where it should go:

```sh
nrv config list
```

The `origin` column distinguishes a variable in your shell from the project
file, your file, the engine file and the schema default. Most surprises are a
variable somebody exported, and that column is where they become visible.

## What is not here

Credentials never live in a config file. The keys of the services your squads
use are kept with `nrv keys set <NAME>`, which asks for the value and stores it
in `~/.nirvana/keys.json`, readable by you alone; `--project` keeps one for a
single project.

No command reads a `.env`. What an older version kept there moves once to its
new place, and the file stays as it was; see
`docs/architecture/configuration.md` for the table.

---

- Every key, its variable, default and scope: [`docs/architecture/configuration.md`](architecture/configuration.md)
- The commands themselves: [`docs/CLI.md`](CLI.md)
