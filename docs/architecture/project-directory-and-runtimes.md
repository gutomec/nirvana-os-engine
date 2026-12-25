# The project directory, and how each runtime enters it

**Status:** current · **Date:** 2026-09-05 · **Language:** English (engine documentation)

A Nirvana project is a directory `nrv init` wrote. Everything a run produces
lives under it, and every agent runtime reaches it the same way: by working
**inside** it. This page states the rule once, then the recipe per runtime,
including the two whose home is not the current directory.

## 1. The rule

`log-paths.js` resolves where audit goes, in this order:

1. `HARNESS_LOGS_DIR` (explicit override, honoured everywhere)
2. `<project>/.nirvana/logs/harness/` when the process runs inside a project
3. `NIRVANA_TEST_LOGS_HOME` (test isolation only)
4. `~/.harness-logs/` when nothing above applies

"Inside a project" is decided by `project-root.js`: walk up from the process
**cwd** until a directory holds `.nirvana/project.yaml`, stopping at `$HOME`
(`~/.nirvana` is the engine's install, never a project). `nrv init` writes that
file; `nrv init --adopt` writes only that file for a folder that already holds
work. `.git`, `.env`, `package.json`, `pyproject.toml` and a bare `.nirvana/` do
not make a project: every repository has one of them, and reading them as a
project sent run outputs to the root of unrelated repositories.
`NIRVANA_PROJECT_ROOT` names the root explicitly when cwd cannot. With no project
in reach, run outputs go to `<NIRVANA_HOME|HOME>/.nirvana/outputs/` and logs to
`~/.harness-logs/`.

So the invariant a runtime has to satisfy is small: its shell and file tools run
with cwd inside the project, or the variable is set. Then `nrv` commands the
agent issues log under `.nirvana/logs/harness/`, deliverables land under
`outputs/`, briefs under `.nirvana/briefs/`, and `HANDOFF.json` sits at the
root. `nrv audit where` prints the resolved root and the reason.

## 2. What `nrv init` writes

`AGENTS.md`, which every runtime reads (Claude Code since 2.1.277 when the
folder has no `CLAUDE.md`; agy beside `GEMINI.md`), with the same contract in a
`CLAUDE.md` or `GEMINI.md` the project already keeps — plus `.nirvana/` (briefs, businesses,
squads, mind-clones, `project.yaml`), `.env`, `.env.example`, `.gitignore`,
`README.md`. Per-project skills are opt-in (`--with-skills`); by default the
project relies on the machine's `~/.nirvana/skills`.

## 3. Per runtime

| Runtime | Enter the project | Contract read from | Extra roots | Audit source |
|---|---|---|---|---|
| Claude Code | `cd <project> && claude` | `CLAUDE.md` in cwd, or `AGENTS.md` when there is none | `--add-dir` | hooks (`PreToolUse`/`PostToolUse`) + `nrv audit emit` |
| Codex | `cd <project> && codex`, or `codex exec -C <project>` | `AGENTS.md` in cwd (native) | `--add-dir` | hooks (`PreToolUse`/`PostToolUse` on `Bash\|apply_patch`, trusted by `nrv setup`) + `nrv audit emit` |
| Antigravity | `cd <project> && agy` | `AGENTS.md` / `GEMINI.md`, walking up from cwd | `--add-dir` | PreInvocation context hook + `nrv audit emit` |
| Hermes | `nrv-hermes`, or `hermes chat --in <project>` | `AGENTS.md` injected from cwd | n/a (works in cwd) | shell hooks (`pre/post_tool_call`) + fs-watch |
| OpenClaw | the project **is** the agent's workspace (below) | `AGENTS.md` in the workspace | n/a (workspace is the root) | `nrv audit emit` + fs-watch (tool hooks: see §4.3) |

The scripted path (`nrv dispatch --exec`, `nrv team step`) passes the project
dir, the outputs root and the business or squad dir to the child runtime through
the flag in the third column (`RUNTIME_DIR_GRANT_FLAG` in the driver). Runtimes
without a flag (grok, pi, kimi, opencode, muse) get a warning on the result.

A dispatched worker does not start in the project root. It starts in its own
run folder (`outputs/<run id>/`), with the project granted beside it through the
same flag, so the runs next to it are not one `ls ../` away
(`skills/_shared/lib/run-workspace.ts`). No folder is denied: the directive
says the runs beside it are not its input unless the brief points to them, and
a worker may reach any folder its brief needs. On Claude Code a per-run
`--settings` file carries only the project's own `.claude/settings.json` deny
rules (the `.env` rules `nrv init` writes), which Claude Code loads from the cwd
only, re-anchored at the project root. A dispatch the worker starts itself (a seat's
`nrv dispatch --squad`) is part of its run: the worker carries
`NIRVANA_RUN_WORKSPACE`, and the nested scaffold goes to
`<run folder>/dispatches/<id>`, where the later seats can read it.

## 4. OpenClaw: the project is the agent's home

OpenClaw inverts the model. An agent works in its **workspace**: `AGENTS.md`,
`SOUL.md` and `IDENTITY.md` are read from there at every session start (and
scaffolded if missing), relative paths resolve there, and skills are found under
`<workspace>/skills`, `<workspace>/.agents/skills`, then the personal
`~/.agents/skills` (where the installer links the engine), then managed and
bundled ones. The current directory of the person typing plays no part.

### 4.1 The recommended binding

```
nrv init my-project
openclaw agents add my-project --workspace ~/my-project --non-interactive
```

One dedicated agent per project. Its operating instructions are the `AGENTS.md`
`nrv init` wrote, its tools run with cwd in the project, and every `nrv` call it
makes logs in the project. `nrv init` prints this command when `openclaw` is on
PATH; `nrv doctor` lists the agents bound this way.

Measured on 2026-09-05, gateway mode, a fresh `nrv init` project: the agent
summarised the contract correctly ("invoke the harness skill, dispatch through
Business → Squad → agent-x, pass the gate and the audit trail"), `pwd` returned
the project, and `nrv audit emit x_openclaw_probe` landed in
`<project>/.nirvana/logs/harness/<date>/audit.jsonl` with provenance `engine`;
the global log received nothing. The run used OpenClaw's Codex harness for an
OpenAI model (`agentHarnessId: codex`), which is how OpenClaw executes OpenAI
agents.

What OpenClaw adds to the project root on first run: `SOUL.md`, `IDENTITY.md`,
`USER.md`, `BOOTSTRAP.md` (removed after onboarding) and `memory/` with one file
per day. `memory/` is git-ignored by the skeleton; the persona files are
versionable and yours to edit.

Running it: `openclaw agent --agent my-project -m "…"` through the Gateway, or
`--local` when no Gateway holds the state directory (`--local` needs exclusive
ownership of it, and refuses while the service runs). The JSON envelope carries
`result.payloads[].text`, `result.meta.agentMeta.usage` and `costUsd`.

### 4.2 The other binding, and why it is second

`agents.entries.<id>.cwd` points tool execution at a directory other than the
workspace. Logs would land in the project, but the project's `AGENTS.md` would
not be the agent's instructions (bootstrap files come from the workspace), and
the docs state that sandboxed runs reject an alternate cwd. Use it only when the
agent must keep a shared persona across many projects.

### 4.3 Audit inside OpenClaw

OpenClaw's plugin SDK declares `before_tool_call` / `after_tool_call` hooks and
its docs say embedded and CLI runners dispatch them. Its own issue tracker
records them registering and not firing across several releases (#5513, #5943,
#7297, #60209). The engine therefore does not wire an OpenClaw tool hook yet;
audit inside an OpenClaw agent comes from the contract (`nrv audit emit`, which
the probe above exercised) and from `nrv watch-fs <project>` as filesystem
evidence. Wiring a plugin hook is a future cut, gated on a run where the hook is
observed firing.

## 4a. Which Codex

The adapter is audited against Codex 0.153. The flags it uses arrived over the
summer of 2026 (`--output-schema` 0.132, `--ephemeral` 0.134, `--approve-for-me`
0.147 on 2026-08-07; hooks from 0.129). A client on an older Codex is not left
with a dead dispatch: when Codex answers `unexpected argument '<flag>'`, the
adapter drops that flag, records a warning on the result, and runs with what
that version has — `--approve-for-me` falls back to `-s workspace-write`, which
is the pre-0.147 restricted path and stalls on the first approval. Codex 0.147
or newer gets the full set; `codex update` is the fix.

## 4b. Codex hooks are installed already trusted

Codex runs a hook only after the user reviews it, and an unreviewed hook is
skipped in silence: `codex exec` prints nothing and the hook never fires
(measured: zero payloads without trust, five with it). The trust record is a
hash of the normalized hook definition under `[hooks.state."<file>:<event>:<group>:<handler>"]`
in `config.toml`, and it is reproducible — `_shared/lib/codex-hooks.ts`
computes it the way `codex-rs` does (canonical JSON of the identity, SHA-256),
verified against a hash Codex itself had recorded. `nrv setup` therefore
writes both the hooks and their trust, `--check` reports a hook that lost it,
`--uninstall` removes both, and `nrv doctor` shows `codex: audit hooks`.

The payload Codex sends is the shape the Claude bridge already reads
(`tool_name` `Bash` / `apply_patch`, `tool_input`, `tool_response`, `session_id`,
`cwd`). `apply_patch` names its files in the patch text
(`*** Add|Update|Delete File: <path>`); the bridge emits one `artifact_touched`
per file. Hook events are stamped like every other engine write, so they read as
`engine` in Glance and `nrv audit where`.

## 4c. Orca: a host, not a runtime

Orca manages workspaces and the terminals agents run in; the runtime inside
one of its terminals is still Claude Code, Codex, Antigravity or another CLI, so
the rule of §1 holds unchanged: the agent works in the project directory.
What Orca adds, the engine uses only when it detects the host
(`TERM_PROGRAM=Orca`, `ORCA_TERMINAL_HANDLE`, `ORCA_WORKTREE_ID`) and never
otherwise — `host.orca` (`auto` | `on` | `off`) overrides detection.

Inside an Orca terminal: every audit event carries an `orca` block naming the
workspace and pane; `nrv init` registers the new project as a workspace;
each ledger transition updates the workspace card (comment and board column);
desktop notifications land on the card; `nrv glance` opens in Orca's embedded
browser. Workers stay headless children by default, inside Orca too; with
`execution.orca_workers: on` and Orca's orchestration enabled, every headless
dispatch runs as a worker terminal titled `<business>/<employee> · claude` (or
`squad <slug>`, `agent-x`), the engine waiting for its `worker_done` before
verifying and gating as always, and falling back to the headless child when
the agent stops on a trust, permission or plan dialog.
Children the engine spawns lose Orca's pane variables, so a `claude -p` is not
reported as the coordinator pane's agent. The whole contract, the fallbacks
and the measured behaviour are in `skills/_shared/adapters/orca.md` and
`adrs/ADR-009-orca-host.md`.

## 5. Hermes

Hermes works in cwd and injects `AGENTS.md` from it (what `--ignore-rules`
switches off). `nrv-hermes`, installed with the engine, finds the project root by
walking up, exports `NIRVANA_PROJECT_SKILLS` for the `${NIRVANA_PROJECT_SKILLS}`
entry the installer added to `~/.hermes/config.yaml:skills.external_dirs`, and
runs `nrv watch-fs` beside the session. The `pre_tool_call` / `post_tool_call`
shell hooks the installer wires carry `cwd` in their payload, so their events
resolve to the project's log. Hermes reads no project-local `.hermes/`; only
`~/.hermes/`. `hermes project create` + `add-folder` groups sessions in the
desktop app and gives kanban tasks a worktree; it does not move the logs.
Unseen hooks ask for consent once (`--accept-hooks`, `HERMES_ACCEPT_HOOKS=1` or
`hooks_auto_accept: true` for headless use).

## 6. Sources

OpenClaw: [agent workspace](https://docs.openclaw.ai/concepts/agent-workspace) ·
[config — agents](https://docs.openclaw.ai/gateway/config-agents) ·
[`openclaw agent`](https://docs.openclaw.ai/cli/agent) ·
[plugin hooks](https://docs.openclaw.ai/plugins/hooks). Hermes:
[event hooks](https://hermes-agent.nousresearch.com/docs/user-guide/features/hooks).
Codex: [non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode).
