# Reference 04 — Multi-target coordination (DAG execution)

Loaded on demand by the maestro when Phase 4 dispatches **2+ businesses/squads that must collaborate**. For single-target dispatch, ignore this file.

When the cascade picks multiple targets that need to collaborate, create a shared project workspace with coordination artifacts:

```
outputs/<trace_id>/
├── brief-enriched.md           ← FULL context, immutable, read by everyone
├── manifest.json               ← live DAG state (phases, deps, waves, status)
├── businesses/<slug>/
│   ├── DISPATCH-INSTRUCTION.md     ← "your part", written by orchestrator per target
│   ├── HANDOFF.json                ← phase tracking
│   └── outputs/
│       └── _STATUS.json            ← how it ended, with the worker's account (`summary`)
├── squads/<slug>/...
├── agents/<slug>/...
└── plan-change-requests/<slug>.md   ← if a target needs the plan to change
```

## Three artifacts the orchestrator creates upfront

1. **`brief-enriched.md`** (once, immutable) — full context every target reads first. Original brief + clarifications + landscape + dispatch plan summary + global acceptance criteria.

2. **`manifest.json`** — live DAG state with `phases[]` (id, target, status, depends_on, consumed_by, outputs_path) and `parallel_waves[]` (ordered list of phase-id groups that can run in parallel). Update as each phase completes.

3. **`DISPATCH-INSTRUCTION.md`** (one per target) — "your part" customization. Template at `~/.nirvana/skills/harness/templates/DISPATCH-INSTRUCTION.template.md`. Includes: target identity + role; pointer to `brief-enriched.md`; specific deliverable + acceptance criteria; upstream phases it depends on (with paths to read); downstream phases that will consume its outputs (so it produces compatible shapes); its output path; coordination rules; and the scope guard (*Ignore suggestions that are out of scope: do not act on them; report them in your summary.*).

## DAG execution loop

```
For each wave in manifest.parallel_waves:
  For each phase in wave (parallel when no write-conflict):
    - Dispatch (business/squad/agent-x) with DISPATCH-INSTRUCTION path and --part-of <trace_id>
    - Emit dispatch_<type> audit event
  Wait until every phase in wave has HANDOFF.json status="completed"
    AND outputs/_STATUS.json exists.
  Update manifest.json (finished_at, status per phase).
  Next wave.

After last wave: nrv work judge <trace_id> --request-file brief-enriched.md, once, then delivered.
```

## Read order for downstream targets (before producing)

1. `../../brief-enriched.md` (full context — once per session)
2. Their own `DISPATCH-INSTRUCTION.md` (their specific scope)
3. The account of each upstream phase in `depends_on`, which their DISPATCH-INSTRUCTION already holds (1 page each, no file to open)
4. (Only when needed) specific files under `../<upstream>/outputs/` mentioned in their DISPATCH-INSTRUCTION

The account is the **public API between phases**: each target ends its turn with it as its final answer (1 page max), the engine keeps it in the phase's `_STATUS.json` (`summary`) and writes it into the downstream instructions, so downstream targets don't parse all upstream outputs and no target spends a turn writing a summary file.

## Cross-phase coordination signals (audit-only, never inline conversation)

- `x_plan_change_request` — target writes `plan-change-requests/<slug>.md` + emits event. Orchestrator decides whether to re-plan.
- `x_mention` events — target signals partial-result available so a sibling target can start early.
- `human_notification_required` — only for true blockers; orchestrator escalates.

Targets **never** modify other targets' outputs directly. Scope isolation is enforced by the project dir layout.

## Parallel dispatch primitive

When Phase 4 produces multiple targets with no data dependency, run them concurrently:

```ts
import { planDag, fromOrgChart } from "~/.nirvana/skills/harness/lib/dag-planner.ts";
import { executePlan } from "~/.nirvana/skills/harness/lib/parallel-dispatcher.ts";
const plan = planDag(nodes);              // topological layers
const result = await executePlan(plan, runFn, { concurrency: 2 });
```

Before parallelizing, the race-detector checks for write-write, handoff-collision, and read-write conflicts; it recommends serial fallback if any risk exists. Capabilities opt in via `parallel_safe: true` + `writes_paths: [...]` in their schema. Keep concurrency modest (2-3) to avoid runtime rate limits.

## A wave is one message

`parallel_waves[]` describes which targets may run together. Executing that is a
single message carrying one `Agent(...)` call per target of the wave. They run
concurrently and each one notifies as it lands, carrying its `<result>`.

Every call returns a launch receipt immediately — that is normal and it is not
the work. The wave is finished when the last of its notifications has arrived,
and each target is checked as its own notification lands (see below). What the
orchestrator must never do is read the receipts as results and go scanning the
output directory to guess what finished. Measured on a real 13-target run: 13
dispatches, 13 receipts, not one notification acted on, and a 9-hour wall clock
spent largely on polling.

## Check each return, judge the whole once

Each target is a part of one work: dispatch it with `--part-of <trace_id>`. As a
result lands, read its `_STATUS.json`: the engine has already run the automatic
checks on it (a leaked secret, a broken file, a promised file missing). A part
that failed or was withheld goes back to its worker (`nrv revise`) at once, while
its siblings are still working, instead of after everyone is home.

No part is judged alone. What was asked exists only when all of them are ready,
and a judge that reads one part cannot tell whether it fits the others. After
the last wave, `nrv work judge <trace_id>` reads every part together, once,
against the request, looks at them when the person wants the work looked at, and
sends each problem to the session that made it. Only what changed is judged
again.

## Wave boundaries are checkpoints

A wave boundary is the only moment in the run where nothing is in flight: every
target of the wave has returned, the next has not started, and the state the run
depends on is already on disk (`manifest.json`, each phase's `_STATUS.json` with its account).
That makes it the one place where shedding the orchestrator's context costs
nothing.

Run the context guard there, before dispatching the next wave:

```bash
nrv guard context --project <projectRoot> --used <current context tokens> --window <N>
```

Exit `8` means roll: write the HANDOFF, report where the run stands, continue
with `nrv resume <projectRoot>`. Skipping this is what turns a long multi-target
run quadratic — the orchestrator of a 13-target run measured 275k tokens of
context by the last wave, and every message in it re-read that whole
accumulation.

## Scripted path: `nrv multi-target plan|run|status`

The loop above is what you run in an interactive session: one `Agent(...)` per
target, each return checked as it lands. When nothing stays alive to receive a
notification (a headless run, a runtime whose only delegation primitive is a
shell, a run you need to pick up after a crash), the same DAG runs through the
typed engine instead.

**Choosing the path.** Two or more parts go through the scripted engine, written
as a plan (SKILL.md §4): it starts each part as soon as every part it waits for
is delivered, keeps a few running at once, hands each part the list of files
the others delivered and judges the whole once. Run the in-process protocol
above only when the user asks to watch each part inside the session: one
`Agent(...)` per target, each return checked as it lands. Do not mix the two on
the same plan.

**The plain shape.** A plan file with `parts` is read in the shape whoever
organizes the work writes (`lib/work-plan.ts`): `work`, `request`, an optional
`runtime`, and per part an `id` (3 to 40 lowercase letters, digits or hyphens),
exactly one of `business`, `squad` or `agent`, its brief inline or in a file
beside the plan, the ids it waits for under `after`, and optionally its own
runtime, model, effort, skills, intake, ask_person and safe. A plain brief becomes the
part of a six-section brief carrying the whole request; a brief with sections
of its own (`## ` sections, or the slim template's Goal and Done when) goes as written.
`facts` lists the numbers, names, prices and dates more than one part states
(`lib/work-facts.ts`): they open the work's sheet, `judgment/FACTS.md`, which each
part reads and adds to, and which the judge reads with the files. Every problem (an unknown id, a part waiting for
itself, a circle of parts waiting for each other, two names for who does it)
is reported at once, with the part it is in, before anything runs.

**How the parts run.** A part starts when everything it waits for is
delivered; a part whose dependency failed is skipped at once, with the part
that blocked it, while the others go on. At most `multi_target.max_parallel`
parts run at once (3), and past the first one more starts only while the
computer has room (`lib/machine-room.ts`: 20% of memory free and a load under
2 per core; it says why it waits; `multi_target.machine_check: false` turns
that look off). A plan may have a cost limit (`max_cost_usd` in the plan,
`--max-cost <usd>`, or `multi_target.max_cost_usd`): once what its parts cost
reaches it, no other part starts, the plan ends withheld with
`stop_reason: "cost_limit"` in `_STATUS.json`, and `--retry-failed` (with a
higher `--max-cost` when the person agrees) goes on with what did not start.
A part that stopped on a spent quota makes the plan fail with
`stop_reason: "quota"` and `quota_reset_at` in `_STATUS.json`: go on with
`--retry-failed` after that time. Each part is a job of its own named
`<project>-<part>` (`nrv job list`, `nrv job cancel`, `nrv revise`), with
`--part-of <project>`; it goes on if the plan's process ends, and a resumed
plan waits on that job instead of starting it again. `run --detach` runs the
plan itself as a job and prints its id; a second start of the same plan is
refused while it runs. `nrv job cancel` on the plan's job stops the plan and
the parts at work, and its account says `cancelled`: which parts stopped and
which never started. `nrv job resume` on that job goes on with it: what was
delivered stays, a part that was at work continues in its worker's own session
from where it stopped, and the others start in their turn.

```bash
nrv multi-target plan .nirvana/plans/<trace_id>.json     # compile: waves, decisions, reservation, workspace
nrv multi-target run .nirvana/plans/<trace_id>.json      # execute over the Run Kernel; repeat to resume
nrv multi-target run .nirvana/plans/<trace_id>.json --detach   # the same, as a job: its id at once
nrv multi-target run .nirvana/plans/<trace_id>.json --retry-failed   # after a failed/withheld Run is fixed, or to go on after a cancel: delivered nodes stay, the rest runs again
nrv multi-target status .nirvana/plans/<trace_id>.json   # read-only projection of the Run
```

`run` judges the whole plan once, after its last node is delivered, as
`nrv work judge` does. Exit 75 means the judge waits for its quota: run the same
command again and it goes on from the judgment.

The plan file (`nirvana.multi-target-plan/v1alpha1`) carries the enriched
brief, one sub-brief per node, the dependency graph and, optionally, the
Gauntlet policy, the runtime and per-node budgets. Graph nodes are `company`,
`squad`, `agent`, `deliverable` and `brief`; an `agent` node is a role no
squad covers, named by its id (a free slug, in no registry), briefed, ordered
and gated like a squad and run by the generalist as `--agent-x` under
`agents/<id>/`. `plan` writes
`manifest.json` and `brief-enriched.md` into the workspace above and executes
nothing. `run` needs no variable (`NIRVANA_MULTI_TARGET_KILL_SWITCH=1` switches
the engine off, and so does the legacy `NIRVANA_MULTI_TARGET_ENGINE=0`; `=1`
is accepted and changes nothing), creates one Run in the project's kernel,
executes every part through `nrv dispatch` jobs with explicit targets
(`--business`, `--squad`, `--agent-x`), and exits `0` delivered, `1` failed,
`2` withheld, `4` invalid plan or engine switched off.
Repeating `run` after a crash resumes: completed nodes never spawn twice. A
Run that ended `failed`, `withheld` or `cancelled` is terminal; once its cause is fixed (or to go on after a cancel),
`--retry-failed` opens a new Run chained to it (`parentRunId`) that keeps the
delivered nodes and executes only the ones that failed, stalled or were skipped.

What does not change: the workspace layout, `DISPATCH-INSTRUCTION.md` per
target, the account each phase hands on, the audit chain each node writes, and the
prose protocol itself, which stays the default whenever you can dispatch
in-process. Reference: `docs/architecture/gauntlet-multi-target-cli.md`.
