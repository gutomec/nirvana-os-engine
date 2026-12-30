# Adapter · MCP server (`nrv mcp`)

> One integration for every agent host. The engine is an MCP server on stdio:
> a host starts `nrv mcp`, lists its tools and calls them. Claude Code, Codex
> and Hermes Agent load it directly; OpenBot and Orca reach it through the
> agent CLIs they run. The command line stays first-class, and every tool does
> what a `nrv` command does. Since engine 0.19.0. Code:
> `skills/harness/lib/mcp-server.ts` (protocol and tools),
> `skills/harness/lib/mcp-register.ts` (host configs),
> `skills/harness/scripts/mcp.ts` (the command).

---

## 1. Protocol

| Field | Value |
|---|---|
| Transport | stdio: JSON-RPC 2.0, one message per line. A trailing `\r` is ignored, so a Windows client's CRLF lines work. Batches are refused (-32600). |
| Revisions | `2026-07-28` (modern) and `2025-11-25` (legacy), in the same process. |
| Modern | No handshake. Each request carries `_meta["io.modelcontextprotocol/protocolVersion"]`. `server/discover` answers `supportedVersions: ["2026-07-28", "2025-11-25"]`, the capabilities and `instructions`. A version the server does not know gets `-32022` with `data: { supported, requested }`. Results carry `resultType: "complete"` and the server's identity in `_meta`; `tools/list` carries `ttlMs` and `cacheScope`. |
| Legacy | `initialize` answers `protocolVersion: "2025-11-25"` whatever was asked (the client decides whether it can go on), with `capabilities.tools`, `serverInfo` and `instructions`. `notifications/initialized` and `ping` are accepted. |
| Progress | A `tools/call` whose `_meta.progressToken` is set gets `notifications/progress` while `job_wait` waits: one at once, then every 5 s, `progress` strictly increasing, with a `message`. |
| Cancellation | `notifications/cancelled { requestId }` stops a call in flight; it gets no answer. A job is ended with `job_cancel`, not by cancelling a call. |
| Logs | stderr only. While the server runs every console method writes to stderr, so stdout carries the protocol and nothing else. |
| Dependencies | None. The protocol is written in the engine; `@modelcontextprotocol/sdk` is not used, so nothing is installed anywhere. |

## 2. No daemon, and no tool longer than 45 s

The process a host starts holds no work. Claude Code stops a stdio server when
it exits, Hermes recycles one on idle and lifetime limits, and Codex stops a
tool call after 60 s (`tool_timeout_sec`). So `dispatch` and `revise` start the
work as a **detached job** of the job store (`_shared/lib/job-store.ts`,
`harness/lib/job-launch.ts`), the same code path as
`nrv dispatch --exec --detach`: a row first, then bun on the engine's own
script, detached and with `windowsHide`, its output in
`~/.nirvana/state/jobs/<id>.log`. The child adopts the row through
`NIRVANA_JOB_ID` and records how it ended. The server can be killed at any
moment and the job goes on.

For three seconds after starting a job the tool watches it. A run that ends in
that window (a squad that is not installed, a refusal, a bad input) comes back
as a tool error with the last lines of its output, instead of a job id that
only fails later.

`job_wait` blocks at most 45 s (default 40) and then answers "still running".
That answer is not an error: the agent calls `job_wait` again with the same
`job_id`. No tool blocks longer.

## 3. Tools

| Tool | Does | Same as |
|---|---|---|
| `find` | The shortlist of businesses and squads (with capability ids) that fit a request. Read only. | `nrv find "<request>"` |
| `dispatch` | `target` squad (`slug` = `<squad>:<capability id>` or `<squad>`), business (`slug` = the business) or auto (no slug); `request` verbatim; optional `outputs_root`; optional `skills` (Agent Skills for the run: catalog ids or sources) and `skills_mode` (`auto`, `declared`, `off`); optional `part_of`, the name of the larger work it is one part of, and `look` (`text`, `visual`, `full`), how the judge checks it. Returns the `job_id` at once. A request that starts with `-` goes in a brief file next to the job's log, unchanged. | `nrv dispatch … --exec --detach` |
| `skill_search` | Agent Skills in the person's catalog that match `keywords`; `registry: true` adds skills.sh (only the keywords leave the machine). Installs nothing. | `nrv skill search "<keywords>"` |
| `skill_get` | Copies one skill (`id`: catalog id or source), checked against its digest, to `~/.nirvana/state/session-skills/<id>/` and returns its path and its `SKILL.md`, so the calling session follows it without installing it. Refuses a quarantined skill. | `nrv skill show <id>` |
| `job_status` | Where a job is, without waiting. | `nrv job status <id>` |
| `job_wait` | Wait up to `timeout_s` (0 to 45); progress while it waits. | `nrv job wait <id>` |
| `job_cancel` | End the job's process tree (`taskkill /T` on Windows) and close its run in the ledger. | `nrv job cancel <id>` |
| `job_tell` | Tell a running job, a revision included, a change (`message`, and `brief` rewritten whole when what is delivered or its Done when changes). The worker reads it at its next step, in its own session, on Claude Code, Codex and Antigravity; the answer says whether it reaches the work before the end. The gate judges by the brief as it stands. | `nrv job tell <id> "<change>" [--brief-file <f>]` |
| `job_list` | The newest jobs (`limit`, `status`). | `nrv job list` |
| `revise` | `project` and `change`, and `seat` when the change is about what one member of the run did; a revision as a background job. | `nrv revise <project> "<change>"` |
| `work_judge` | Judge every part of a `work` together, once, when the last has ended (`request` verbatim, `look`, `drop`); each problem goes to the session that made it. A background job. | `nrv work judge <work> --request-file <f> --detach` |
| `team_cost` | A team's project cost (`team` slug or `dir`, optional `project`); writes `_COST.json`. | `nrv team cost` |
| `lessons_list` | The rules found in the person's corrections (`status`: pending by default, accepted, rejected, all; optional `entity`). Also how many corrections no `nrv lessons digest` has read. Read only. | `nrv lessons list --json` |
| `lessons_accept` | Accept one (`id`), optionally rewording `rule`, `level`, `why`, `invalidated_when`; from the next run it is in its seat's prompt. Refused for a bot: only the person decides. | `nrv lessons accept <id>` |
| `lessons_reject` | Reject one (`id`); the same draft is not proposed again. Refused for a bot. | `nrv lessons reject <id>` |

Each tool has a JSON Schema input and annotations (`readOnlyHint` on `find`,
`job_status`, `job_wait`, `job_list` and `lessons_list`, `destructiveHint` on `job_cancel` and `lessons_reject`). A
call with a wrong input, an unknown job id or a refusal returns `isError: true`
with text that says what to do next. An unknown tool name is a protocol error
(-32602). The structured result of a job tool carries `job_id`, `status`,
`state`, `exit_code`, `project`, `outputs_dir`, `status_file`, `cost_usd`,
`elapsed_s`, `log_file` and the command.

## 4. The member rules

The check that a caller may dispatch a target is one function,
`_shared/lib/dispatch-caller.ts`, used by `nrv dispatch` and by the `dispatch`
tool: the role matrix (a squad never dispatches), the team member (a Hermes
profile whose `SOUL.md` carries a team's section, or an OpenBot workspace whose
instruction file does, `team-hosts.ts`), and the depth ceiling. A member's
`business` and `auto` dispatches are refused with the same text as on the
command line; a squad dispatch is not. The server reads the member from its own
environment and folder, so a Hermes team profile's entry carries
`HERMES_HOME` (§5).

## 5. `nrv mcp register`

```
nrv mcp register [--host claude|codex|hermes|muse|all] [--dry-run] [--json]
```

Runs only when called: install never calls it, and the person's agent runs it
when the person asks. It writes the server where each installed host reads it,
in that host's documented way. The server is written as absolute bun and the
absolute `harness/scripts/mcp.ts` of the installed engine, so a host started
without the shell's PATH still finds it and Windows needs no `.cmd` launcher.

| Host | Installed when | What is written |
|---|---|---|
| Claude Code | `claude` on PATH (`NIRVANA_CLAUDE_BIN` names another) | `claude mcp add --scope user nirvana -- <bun> <mcp.ts>`; an older entry is removed first with `claude mcp remove --scope user nirvana`. The engine reads `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`) to know whether it is already there, and backs it up before the CLI writes it. |
| Codex | `codex` on PATH, or a Codex home (`CODEX_HOME`, else `~/.codex`; `NIRVANA_CODEX_BIN` overrides the probe) | `[mcp_servers.nirvana]` in `config.toml` with `command`, `args` and `tool_timeout_sec = 120`. An earlier `nirvana` table and its subtables are replaced; every other line stays, comments included. The edit is parsed back and refused if anything but that entry changed (an inline-table definition is left for the person). |
| Hermes Agent | `hermes` on PATH (`NIRVANA_HERMES_BIN`) | `mcp_servers.nirvana` with `command`, `args` and `timeout: 120` in the default profile's `config.yaml` and in each Nirvana team profile's (`profiles/<id>/config.yaml` where `SOUL.md` carries a team's section). A team profile's entry adds `env: { HERMES_HOME: <profile folder> }`. Comments are kept. Hermes picks the change up with `/reload mcp` (`/reload-mcp` before v0.23.6, which retired that name). |
| Muse Code | `muse` on PATH (`NIRVANA_MUSE_BIN` names another) | `muse mcp add nirvana --user -- <bun> <mcp.ts>`, which writes `mcpServers.nirvana` in `$XDG_CONFIG_HOME/muse/settings.json` (else `~/.config/muse/settings.json`); `muse mcp add` refuses a name that exists, so an older entry is removed first with `muse mcp remove nirvana --user`. The engine reads that file to know whether the entry is already there, and backs it up before the CLI writes it. Muse gives a tool 300 s by default, so no timeout is written. A new Muse session loads it. |

An entry that already matches is left alone, so a second run reports
`unchanged` and takes no backup. Every file edited is backed up first
(`<file>.nirvana-backup.<nonce>`, the newest three kept). A host that is not
installed is reported `skipped` and nothing of it is created. `--dry-run` says
what it would write and writes nothing.

## 6. OpenBot and Orca

Neither is configured by the engine. An OpenBot agent and an agent in an Orca
terminal are Claude Code or Codex (or another agent CLI), and they load MCP
servers from their own config: after `nrv mcp register`, they have the tools
too. The member rules apply to an OpenBot member when the server's folder is
inside the agent's workspace, which is where the agent CLI starts.

## 7. Not in this release

No HTTP transport, no Tasks extension, no per-bot tokens and no A2A. The job
tools carry long work on every host today.

## 8. Needs a live check

- Claude Code: the user-scope entry loads, `job_wait` progress resets its idle timer, and a 10-minute dispatch completes across several `job_wait` calls.
- Codex: a 10-minute dispatch with `tool_timeout_sec = 120`; whether Codex shows `notifications/progress`.
- Hermes: whether a stdio server gets the profile's environment; the `HERMES_HOME` in a team profile's entry is the fallback that makes the member rules apply either way.
- OpenBot and Orca: that the agent CLIs they start read the user configs above, and the folder an OpenBot agent starts the server in.

## Changelog

| Version | Date | Change |
|---|---|---|
| 1.0.0 | 2026-11-28 | Engine 0.19.0: `nrv mcp` (stdio, revisions 2026-07-28 and 2025-11-25, eight tools, work as detached jobs, no daemon) and `nrv mcp register` for Claude Code, Codex and Hermes. |
