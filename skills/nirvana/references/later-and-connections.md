# Work that starts later, and other ways in

## Later, or again and again

Work the user wants started **later, or again and again** ("tomorrow at 8am",
"every Monday at 9am", "every 6 hours") is scheduled, not dispatched:
`nrv schedule add` with when (`--at "2026-12-24 09:00"`, `--in 2h`,
`--every 6h`, `--cron "0 9 * * 1"`, in the computer's local time) and what, as
a dispatch takes it (`--squad <slug>`, `--business <slug>`, `--auto` or
`--agent-x` with `--brief`) or a bot (`--bot <id> --task "<text>"`). Nobody
is there when it runs, so the brief says everything the work needs. Work that
starts when a file lands in a folder ("quando chegar um contrato nesta pasta,
revise") is the same command with `--folder <dir>`, and `--files "*.pdf"` when
only some names count; the files' paths go in the brief, and at most `--daily`
works (20) start in 24 hours. The
computer's own timer starts each occurrence with no app open, as an ordinary
job (`nrv job`); `nrv schedule list`, `show`, `pause`, `resume`, `remove` and
`run <id>` (now, out of turn) manage them.

## Nirvana as an MCP server, and lessons

The engine is also an MCP server, `nrv mcp`, with the same work as tools:
`find`, `dispatch` (returns a job id at once), `job_wait` (at most 45 s; while
it says running, call it again), `job_status`, `job_cancel`, `job_tell` (a change for the work under way), `job_list`,
`revise`, `work_judge` (a work of several dispatches, judged once at the end), `team_cost` and `lessons_list` / `lessons_accept` / `lessons_reject`
(rules found in the user's corrections; only the user accepts one).
When the user asks what there is to learn from their corrections, `nrv lessons
digest` reads them together and proposes the rules that repeat, with one model
call; show them and let the user decide each one. When the user asks to use Nirvana through MCP, or to
make it available in Claude Code, Codex or Hermes, run
`nrv mcp register` (`--dry-run` first shows what it writes): it registers the
server with each of those hosts installed on this machine, backs up what it
edits and leaves the rest alone. OpenBot and Orca get the tools through the
Claude Code or Codex they run. Reference: `_shared/adapters/mcp.md`.

An agent that runs in its maker's cloud (Muse, Grok, ChatGPT, Claude) reaches a
server's Nirvana-OS through a door the user opens there: `nrv cloud open
--address https://…`, then `nrv cloud add <agent> --project <folder>`. Opening
it, letting an agent in and saying yes to its works are the user's: give them
the commands and let them run them, since the key is shown once, to them.
