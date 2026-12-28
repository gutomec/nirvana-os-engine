# While the work runs

What `SKILL.md` says in a line, in full. Read it when a run asks something, has
to be told something, stops or goes quiet, or needs another runtime.

## Decisions, questions and changes

A decision the user makes now reaches the worker without stopping it; the
worker re-reads its brief at every phase:

```bash
nrv brief decide .nirvana/briefs/<business>.md "<the decision>"
```

A question or an open decision a run raises (mid-run, or in `_STATUS.json` and
its account) is yours to answer, not the user's: answer it from the request
and the conversation. Only when you cannot, ask the user in plain text, or
under `orchestrator.decisions: auto` decide and report it. Pass
the answer on with `nrv brief decide` while the run is live, `nrv revise` (§7)
after it ended.

A run started with `--ask-person` may hand a decision to the person itself
(`nrv ask-person`, under `orchestrator.decisions: ask`): the job then reads
`waiting_on_person`. Pass the flag only when you keep following the job.
`nrv job questions <id>` lists what it asks; answer from the request and the
conversation when you can, otherwise ask the user, then
`nrv job answer <id> <question-id> "<answer>"`. Unanswered, the worker's
default stands after `orchestrator.question_timeout_min`; a question with
`"kind": "approval"` (a gate, an outward action, a paid spend) is refused
instead, since silence never approves. `nrv job events <id>`
tells what the run is doing: its phases, who is at work, the gate's verdict.

`nrv brief decide` is only for a question the worker asked while it runs. Once
the run is past that point, or has ended, a change goes through `nrv revise` (§7).

When the user remembers something the work under way needs, do not wait for the
end to revise it: `nrv job tell <id> "<the change>"` (or the text in
`NIRVANA_MESSAGE`). The worker reads it at its next step, in the session it is
working in: Claude Code after its current tool call, Codex after its next command
or file change, Antigravity before its next model call; on another runtime it
does not reach the work before the end, and the command says so. A revision under
way takes messages the same way. When the change
alters what is delivered or what it must prove, also pass the brief rewritten
whole with `--brief-file <file>`: the gate judges by it, followed by the messages
sent since. Without a new brief the messages still follow the brief the gate reads.

When the user asks to stop a run, stop it with `nrv run-track stop <run-id|project>`:
it ends the dispatcher and the worker and closes the run. Never `kill` its
processes: the run stays open, and the supervisor resumes it once its lease
expires.

A run that stopped reporting (its lease expired, no `_STATUS.json`) is read
with `nrv run-track status <run-id>`; nothing recovers it until a sweep runs.
`nrv supervisor sweep` resumes it, or judges and delivers what it left on
disk: it spends, so ask the user first. Its history and audit stay as they
are; there is no reset.

## Waiting

**Wait on the dispatch itself, or on `nrv run-track wait <run>`.** Both always
end: 0, 75 (quota), 76 (stalled) or a failure. On 76 the worker showed no sign
of life for too long and was ended: run `nrv run-track status <run>` once, then
`nrv revise <project> "<what to do>"` (it resumes the session), or tell the user.

**Background process or subagent.** Both run the same `nrv dispatch`; they
differ in who waits. A background process is the default: long runs, several
at once, on a runtime that notifies when a background process ends. Use a
subagent, when your runtime has them, if the runtime does not notify on
background processes, the user asked to watch the run, or you must act on the
result within this same turn (a dependent business goes next). The subagent's
whole job: run the dispatch, wait on it (`nrv run-track wait <run>`), read
`_STATUS.json` with the worker's account (`summary`), and return the report of §6. It never does
the work itself and never edits the delivery.

## Another runtime inside the work

**Calls to another runtime inside the work.** Count the pieces and leave room
for second tries. Without the `Runtime calls` line a work gets 10; 40 is the
most. Only `codex` and `claude-code` can be called by a worker: make a part that
needs another runtime yourself first (`nrv exec --runtime=<rt> --work`) and pass
its files under Inputs. Afterwards, `nrv exec --calls <project>` lists what came
from where.

## A second opinion on who does it

When two finalists still fit after reading them, a decision model can give a
second opinion in under a second, for a fraction of a cent:

```bash
nrv decide --state-file <brief.md> --questions '{"executor":{"type":"choice","instructions":"Which of these should execute this brief?","options":{"<slug-a>":"<what it builds>","<slug-b>":"<what it builds>"}}}'
```

It is a signal, never the pick. When it disagrees with you, re-read the
difference between the two before deciding. Skip it when `nrv decide status`
shows only `subscription` (slow and uncalibrated), and never ask it anything
that depends on arithmetic or dates. Reference: `../_shared/DECISION_MODELS.md`.

## When a squad's environment does not activate

**Dependencies install to `~/.nirvana`.** Never `bun install`, `npm install`
or `pip install` inside a project, squad or business. Each squad has its own
environment, `~/.nirvana/envs/<squad>`, which its dispatch prepares;
`nrv activate <squad>` prepares it ahead of time, and `nrv deps install <pkg>`
covers a package outside any squad. When activation fails it prints a block between
`=== nrv activate: issues for the agent ===` markers (`--json` for data):
run each `fix`, asking the user first where it says `permission`, then its
`then` line. Never edit the squad folder to make it pass.
