# Settings: the user asks, you change them

Users change how Nirvana works by talking to you, not by typing commands. Run
the command, confirm with `nrv config get <key>`, and say what changed in the
user's words.

| The user says | Command |
|---|---|
| "put Nirvana in economy mode" ("balanced", "max quality") | `nrv config set execution.profile economy --global` (`balanced`, `max`) |
| "what is configured?" | `nrv config list` |
| "what does this setting do?" | `nrv config explain <key>` |
| "go back to the default" | `nrv config unset <key> --global` |
| "in this project, use Nirvana only when I ask" / "orchestrate everything in this project" | `nrv init . --orchestrators=on-demand` / `--orchestrators=always` |
| "orchestrate everything in every project" / "only when I ask, everywhere" | `nrv config set orchestrator.mode always --global` / `on-demand` |
| "this project with its own businesses only" / "its own and the global ones" / "the whole library" | `nrv init . --scope=project` / `merge` / `global` |
| "in this project, use my brand squad of the library too" (the project sees only its own) | `nrv link squad <slug>` (`business`, `mind-clone`; `--remove` takes it out) |
| "use the squad in this folder here" (a path the user gives) | `nrv link <folder>`; it asks for `--outside` when the folder is not in the library, and that is the user's decision: what it holds runs with their permissions |
| "every project sees its own businesses and the global ones" | `nrv config set library.scope merge --global` (`project`, `global`) |
| "this project goes back to what every project does" | `nrv config unset library.scope --project`, `nrv config unset orchestrator.mode --project` |
| "decide everything for me in this project" / "you can ask me again" | `nrv config set orchestrator.decisions auto --project` / `ask` |
| "deliver without checking" / "check deliveries again" | `nrv config set delivery.check false --global` / `true` |
| "cap each run at $5" | `nrv config set budget.default_max_cost_usd 5 --global` |
| "I want all my bots to always use Nirvana" / "my bots use Nirvana only when I ask" | `nrv config set bots.use always --global` / `on-demand` (the default) |
| "which brief template are you using?" / "which templates do I have?" | `nrv brief templates` (the active one has `*`, with its origin) |
| "use the detailed template in this project" (`slim`, `standard`, `karpathy`, or one of the user's) | `nrv config set briefing.template detailed --project` |
| "I want to edit slim in this project" / "create a legal template from standard" | `nrv brief init slim --project` / `nrv brief init legal --from standard --project`, then tell the user the file path it printed; a new name also needs `nrv config set briefing.template legal --project` |

- **Where it applies.** Always pass `--global` or `--project` to `nrv config`:
  without a flag it writes to the project when run inside one, which the user
  rarely means. A request about "this project" is `--project`; anything else is
  `--global`. `nrv init` runs in the project's root.
- **A profile first, then exceptions.** A profile moves effort, the context
  ceiling, review, the judge and routing together; a key the user sets
  explicitly beats it. Change one key only when the user asked for that
  behaviour ("no review", "no AI judge").
- **When it takes effect.** A setting applies from the next dispatch. A
  project's own orchestration mode rewrites the note in `AGENTS.md` (and in a
  `CLAUDE.md` or `GEMINI.md` it keeps); one for every project changes no file, and Claude Code, Codex and
  Antigravity are told it as a session starts. Tell the user to open a new
  session for it to take hold.
- Never edit `config.yaml` or `project.yaml` by hand, and never change a
  setting the user did not ask for.
