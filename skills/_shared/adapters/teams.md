# Teams · the library's roles as a host's agents

> A team is a set of agents built from the library: each role comes from an
> employee of an installed business, each persona from a mind-clone, and a role
> no business has is an **expert-x**. It exists for hosts that show each agent
> working (OpenBot, Hermes Bot Mode, Orca bots) or load agents per project (Claude Code). Nothing here runs
> unless someone asks for a team: `nrv dispatch` never reads one.
>
> Code: `_shared/lib/team.ts` (the file and what a member is told),
> `_shared/lib/team-hosts.ts` and `_shared/lib/orca-team.ts` (where it is
> written), `harness/scripts/team.ts` (`nrv team`).

---

## 1. The team file

`.nirvana/team.yaml`, in a project folder or, by slug, under
`~/.nirvana/teams/<slug>/`. The user's main agent writes and edits it; the
engine validates and compiles it.

```yaml
team: studio
display_name: "Studio"
purpose: "Designs and launches a product."
orchestrator: director        # receives the request and runs the project
reviewer: reviewer            # optional; never the orchestrator
members:
  - id: director
    name: "Director"          # the name the host shows; unique in the team
    tier: lead                # lead or member
    role_from: fintech-forge/ff-product-director
    clones: [marty-cagan]
  - id: risk
    name: "Credit Risk"
    reports_to: director
    expert:                   # an expert-x: no employee in the library
      role: "Credit risk for the MVP"
      delivers: "The risk model and the credit policy"
      done_when: "Each rule has its source and a worked example"
models:                       # optional; absent, every member keeps the host's default
  lead:
    provider: claude
    model: claude-opus-5-5
    effort: high
    hermes: { provider: openrouter, model: anthropic/claude-opus-5.5 }   # optional, per host
notify:                       # optional; who `nrv team finish` tells, beyond the desktop notice
  hermes: telegram            # a `hermes send` target (`hermes send --list` shows them)
  openbot: { routine: <routine id>, agent: "Director" }   # agent optional: the orchestrator by default
```

A tier's `provider`, `model` and `effort` are the defaults; a `hermes:` or
`openbot:` block overrides any of them on that host, because each host names
its providers its own way (an engine provider such as `claude` is not a Hermes
provider id). `nrv team sync` applies them: on Hermes it runs
`hermes -p <profile> config set model.default | model.provider |
agent.reasoning_effort` for each key the profile's `config.yaml` does not
already hold, and prints the Bots that changed; on OpenBot it names
`provider`, `model` and `reasoningEffort` in each `create_agent` line of the
plan, for the agent that creates the members. A tier with no settings changes
nothing.

`notify:` names the person's channels for the delivery notice (§4e). A
`hermes:` target is any target `hermes send --to` takes (`telegram`,
`telegram:<chat id>`, `discord:#ops`). An `openbot:` routine is one the person
made on an agent with Local scripts on; the engine starts a run of it and
never creates one. With no `notify:` only the desktop notice is shown.

A file with a problem writes nothing. Every problem is named: an employee or a
clone that is not installed, a name used twice, a reporting line that loops, an
expert-x with a clone, a reviewer that is the orchestrator.

## 2. Who fills a role

In this order: an employee with a clone that fits; the employee without a
clone; an expert-x with a three-line card; or asking the person to create the
clone first, when the role is central. `nrv find-clone` offers only clones that
cover the need. An expert-x gets no persona and no method, so the model works
freely; the lead's review and the reviewer hold the quality.

A member that carries no clone, an expert-x included, finds one per task. Its
instructions tell it to run `nrv find-clone "<the demand>"` before each task and
work in the method of the first clone listed (only clones above the relevance
gate are listed). When none is listed, it writes a minimal card for that work in
its area of the project (`<area>/clones/<slug>.md`: who or which archetype, the
method in a few lines, how it decides, what done means), works as that card and
records the gap with `nrv find-clone "<the demand>" --record-gap --seat
<team>/<member> --card <path>`. The gap goes to
`~/.nirvana/state/clone-gaps.jsonl`; the card never enters the library on its
own. A member with clones in `team.yaml` does not get this rule.

## 3. What every member is told

Its role (the employee file's text and acceptance criteria, or the card), its
clone's files by path, who it answers to and who answers to it, and the rules
below. They come from a 15-agent team that ran a full project on OpenBot on
2026-11-24/25.

| Rule | What happened without it |
|---|---|
| Effort fits the question | A member downloaded gigabytes of public records for one market count |
| Never end a turn waiting on something nobody will wake you for | That download outlived the turn: 35 minutes with nobody working |
| The machine is its owner's: no applications, services or installs unasked | A member opened Docker Desktop on a machine with no room for it |
| The reviewer reviews a list of files, in one pass | The reviewer re-read the project and cost the most without finishing |
| Scope and cost are decided once by the orchestrator, written in `_DECISIONS.md`, and the work goes on | The budget question arrived three times, each with new numbers |
| The orchestrator asks once for a late answer, then goes on | A chain of three waited in silence |

Since 0.18.8 nobody on a team waits for the person in the middle of a
project. Where the work could go two ways, the member chooses the better
result and writes the choice in the project's `_DECISIONS.md` (chosen, set
aside, why), the same convention a dispatched worker follows; the person reads
it after the delivery and asks for the other way. What still waits for the
person is an act outside the project the request did not authorize: sending,
paying, publishing, deleting. It is prepared, not done, and `delivery.md`
lists it.

## 3a. A squad's part goes through the engine

A part of the work that is a capability of an installed squad is handed to the
engine, and the member does not do it again:

```
nrv dispatch --squad=<squad>:<capability id> "<the part>" --exec --part-of <the project folder's name> --outputs-root <project folder>/<area>/<squad>
```

That run is the same as a direct dispatch of the part: the explicit capability
skips the router, the squad's program checks run and their findings go back to
its worker, the files are sealed (`_SEAL.json`) and the whole chain is one audit
trace, named by the project id the command prints. `--part-of` makes it a part of
the project's work, so no judge looks at it alone: once every part has ended, the
orchestrator runs `nrv work judge <the project folder's name> --request-file
<project folder>/brief.md`, which judges all the squads' parts together and sends
each problem to the session that made it. The
member reads `_STATUS.json` in that folder and answers with the folder, the
state and the project id; the orchestrator lists each such part in
`delivery.md`. A correction is `nrv revise <project id>`.

A squad part can take longer than a host lets one command run: Hermes refuses
a foreground command over 600 s (180 s by default) and Codex stops a tool call
at 60 s. Since 0.18.10 a member on Hermes, OpenBot or Orca is told to add
`--detach`, which prints a job id at once and runs the dispatch in the
background, and then to call `nrv job wait <job id>`, which returns within
540 s; exit 124 means it still runs, so the member calls it again. When the
part ends, `nrv job wait` exits as the dispatch did and prints the project id
and the folder. A member whose turn has to end first answers with the job id,
and whoever picks the work up waits on it. The job store is described in
`docs/CLI.md` (`nrv job`). A Claude Code subagent keeps the plain command.

Since 0.19.0 a member whose host has the engine's MCP server (`nrv mcp
register`, `mcp.md`) can do the same with tools: `dispatch` with target
`squad` returns the job id, and `job_wait` returns within 45 s and says
"still running" until the part ends. The server applies the member rules of
§3 exactly as `nrv dispatch` does: a member's `business` and `auto` dispatches
are refused. On Hermes, `nrv mcp register` writes the server into each team
profile with that profile's `HERMES_HOME`, so the server knows the caller.

Each member whose role is an employee is told the capabilities of the squads
its role works with (the employee's `squads_authorized` and `squads_preferred`,
then its business's), and `nrv find` finds others.

Why it used to be forbidden, and what bounds it now. Up to 0.18.7 every member
was told never to call `nrv dispatch`. No commit says why; the code does. A
member runs on its host, outside the engine, with no `NIRVANA_DISPATCH_DEPTH`
and no role, so the engine reads it as the operator and lets it dispatch
anything. A team is built from business seats, so a member dispatching its
business, or `--auto` (which routes to one), runs the whole company again
for one seat's part: the cost of a business run per member, and the case the
role matrix refuses for a dispatched seat ("a seat that convenes another
company is the runaway"). A squad
dispatch has neither: the squad's worker runs with the role `squad`, which
dispatches nothing (`dispatch refused: a squad executes, it never
dispatches`), and with no subagent tool. So `--squad` is the only dispatch a
member makes; `--business`, `--auto` and `--agent-x` stay forbidden.

Since 0.18.9 the engine enforces it where the host tells it who is calling.
`nrv dispatch` run with no engine role checks its caller: a Hermes profile (the
`HERMES_HOME` or session profile Hermes gives every terminal command) whose
`SOUL.md` carries a team's section, or an OpenBot agent whose workspace holds
the current folder and whose `AGENTS.md` carries one, is a member, and a
business, `--auto` or `--agent-x` dispatch is refused with exit 4 before a
folder, a ledger row or a router call exists. The message names the team and
the `--squad=<squad>:<capability id>` command to use instead. A member's
`--squad` runs as before. On OpenBot the identity is the folder, so a member
is told to run `nrv` from its workspace; a member that changes folder first, or
a Claude Code subagent (which has no host marker), is still bound only by its
instructions, and below that by the `solo` worker a business dispatch is,
which opens no team.

Proof: `harness/tests/team-delivery.e2e.test.ts` runs the command a member is
told, from the team's project folder with a host agent's environment and a
fake worker, and checks the program check's correction, the gate, the seal, a
single trace, the squad worker's refused dispatch, and the same worker calls
and cost as the same part dispatched directly.

## 4. Hosts

| Host | Where the team goes | Who creates the agents |
|---|---|---|
| Claude Code | `.claude/agents/<team>-<id>.md`, one subagent per member, loaded when the project opens. The orchestrator is the main session: `.nirvana/team/director.md` | Nobody: the files are the agents |
| OpenBot (Nightly Labs) | One marked section in the `AGENTS.md` of the agent that carries the member's name; the generic Nirvana-OS section is taken out of it | The host's own agent, with `create_agent`: the engine only reads the app's database. `nrv team sync` names the agents to create |
| Hermes Agent (Bot Mode) | One Bot per member: the profile `<team>-<member id>`, a marked section in its `SOUL.md`, its name and role in the roster (`profile.yaml`) | The engine, with `hermes profile create`, as soon as the team is synced |
| Orca | One bot per member: `memory/nirvana-team-<team>.md` in its home and one line in its `MEMORY.md` | The owner, by pressing Create bot on a card the person's own Nirvana bot puts up (§4d) |
| Any other | `<team folder>/.nirvana/team/members/<id>.md`, always written | Whoever points the host at those files |

On OpenBot an agent belongs to one team at a time. A member taken out of the
file, or a removed team, has its section taken out; the agent is never deleted
and goes back to the generic section on the engine's next run.

## 4b. Hermes Agent: a team as Bots

The person asks in their own words ("set this team up as bots in my Hermes",
in whatever language they speak) and their agent runs the commands;
nobody types them. `nrv team sync --host hermes` (the default when the command
is run by a Hermes agent) writes the team into [Hermes Agent](https://github.com/NousResearch/hermes-agent)'s
Bot Mode. Code: `_shared/lib/hermes-bots.ts`, `syncHermes` in `team-hosts.ts`.

- **A Bot is a profile.** Each member is the profile `<team>-<member id>`
  under the Hermes home. Its instructions are a marked section in that
  profile's `SOUL.md`, after whatever is already there. Bot Mode's roster shows
  a profile that carries `ui_meta["hermes-bots"]` in `profile.yaml`: the engine
  sets the title (the member's name) and the description (its role) there and
  keeps every other key.
- **Created at once.** The command runs
  `hermes profile create <id> --no-alias --description "<role>"` for each
  member with no profile, writes the instructions and says which Bots it
  created, for the agent to tell the person. Nobody is asked first: the person
  asked for the team, and asks for any change once it exists.
- **A new Bot works with the person's model and keys.** On a Hermes whose
  create does that for a fresh profile (the `--no-credentials` opt-out is its
  sign) the profile is fresh. On an older one a fresh profile has no provider,
  so it is made with `--clone`, and what the clone copied that belongs to the
  owner is cleaned: `SOUL.md` and `memories/MEMORY.md` are emptied (the
  owner's private notes reached every turn of the Bot until 0.18.9), `USER.md`
  is kept, and a Nirvana audit hook still on the matcher `terminal|file`, which
  never fires on a file write, gets `terminal|write_file|patch`.
- **An existing member is repaired once.** On a sync, a member profile that
  carries the team's section and was never repaired has its `MEMORY.md` copied
  to `~/.nirvana/backups/hermes/<profile>/MEMORY.<stamp>.md` and emptied, and
  its hook matcher fixed. The engine records the profile as clean
  (`~/.nirvana/state/hermes-clean-profiles.json`), so the memory the Bot
  builds for its role afterwards stays; the hook check runs on every sync. A
  profile with no team section is never touched.
- **How members talk.** In a Bot Chat, `message_agent` with the teammate's
  handle; its answer arrives later as a notification. In any other session that
  tool does not exist, so the member runs `hermes -p <handle> -z "<task>"` in
  the project folder and reads the answer.
- **Sending the request.** In Hermes Desktop the person opens the
  orchestrator's Bot Chat. From a terminal:
  `hermes -p <team>-<orchestrator> --in <project folder> -z "<request>"`.

`nrv team status` shows which members are Hermes Bots, and `nrv team remove`
takes the section out of each; a profile is never deleted.

Seen live on 2026-11-25 on macOS with Hermes 0.20.5 (an OpenRouter model): a
three-member team was created in one command, and the orchestrator, asked in
Portuguese for a LinkedIn post, called the writer and the reviewer through
`hermes -p … -z`, each in its own session, and delivered the brief, the post,
the review and the delivery file in 96 s. The profile format and the roster
marker were read in the source of 0.23.4; Bot Mode's roster and `message_agent`
were not run, because that computer has no Hermes Desktop.

Not covered: the canonical Bot Chat is not created by the engine (Hermes
Desktop pins it when the Bot is opened; headless,
`hermes -p <bot> chat -c "Bot Chat" --create-if-missing`), and profiles do not
sandbox anything: every Bot runs as the person's own user.

## 4d. Orca: a team as bots, with the owner

Until 0.18.9 `--host orca` was refused, because Orca creates a bot only when
its owner presses Create bot and a group only in the sidebar. Since 0.18.10
the sync is assisted. Code: `_shared/lib/orca-team.ts`. Read against Orca
1.4.272 (`orca agent-context`, the bundled bot guides) on 2026-11-28.

1. **The first sync prints the cards.** For each member with no bot of that
   name (the `name` in each `bot.json` under Orca's bots folder, which
   `NIRVANA_ORCA_BOTS_DIR` moves; never the folder name, since Orca strips
   accents from it) it prints one ready command:
   `orca bot create --offer --name '<name>' --purpose '…' --watches '…' --does '…' --reports '…'`,
   with no `--agent`: Orca added that flag after 1.4.284 (present in 1.4.295)
   with the default "the agent you run on", so each member bot starts on the
   agent of the person's Nirvana bot and the owner can change it on the card;
   with the fields cut to Orca's limits (purpose 200 characters, watches 300,
   does 500, reports 200) and quoted for the shell the bot runs (POSIX, or
   PowerShell on Windows). The person's Nirvana bot runs them from its chat,
   where the command must run; each puts a card there and creates nothing. The
   owner presses Create bot on each. The engine never runs `orca` itself.
2. **The second sync writes the members.** For each member whose bot now
   exists, `memory/nirvana-team-<team>.md` in that bot's home holds its
   instructions (marked `<!-- nirvana-os:orca-team:v1 <team> -->`, rewritten
   when they change), and its `MEMORY.md` gets one line, in the form Orca keeps
   its lines (`- <day> <fact>`), pointing to it. The line is added once: a line
   that already points to the note is never added again, whatever its date.
   `AGENTS.md`, `CLAUDE.md` and `bot.json` (Orca's) and `SOUL.md` (the
   owner's) are never written. A bot whose home holds another team's note is
   reported, not written.
3. **The group is the owner's.** When every member has its bot, the sync
   prints the steps: New group, pick the members, name it after the team,
   Create, then set the orchestrator as the bot that answers. Members reach
   each other with `orca orchestration send --to bot:<name>` before the group
   exists, and with `@Name` in the group room after.

The cards a sync offered are recorded in the team's own folder
(`.nirvana/team/orca-offers.json`), so `nrv team status` shows each member as
**ready** (its bot carries the note), **card pending** (a card was offered, or
its bot exists and the next sync writes it) or **missing**. `nrv team remove`
deletes the engine's notes and prints, for each bot, the
`orca bot memory forget --fact '…'` its chat runs to drop the line, because Orca
puts back a `MEMORY.md` line taken out any other way. Run by a bot from its
own folder, `nrv team sync` picks Orca without `--host`.

## 4e. The delivery notice: `nrv team finish`

The orchestrator's last step, written in its instructions since 0.18.10, is
`nrv team finish --team <slug> <project folder>`. It refuses, exit 1, when
`delivery.md` is missing, lists no file, or lists a file that does not exist,
and names each missing one, and when the squads' parts of the project were not
judged together yet (§3a); nothing is sent then. Otherwise it runs the cost of
§4c (`_COST.json`, `x_team_cost`) and tells the person:

- a desktop notification, through the same path as a dispatch's finish notice
  (Nirvana's own notice on macOS, where a click opens the folder, `notify-send`
  on Linux, a PowerShell notice on Windows; off when `notify.on_finish` is false);
- `hermes send --to <target>` when `notify.hermes` names one, with the text on
  stdin, so no shell reads it; it needs no model and no running gateway;
- a run of the OpenBot routine `notify.openbot` names, through the Local
  scripts route `POST /v1/agents/<agent>/routines/<routine>/run` with the
  message as its payload, when the app is running and that agent has Local
  scripts on.

With no `notify:` nothing is sent beyond the desktop notice. Each channel's
result is printed and recorded in `x_team_finished`. The paths `delivery.md`
lists are read from backticks, links and bare absolute paths, relative to the
project folder; a command or a project id in backticks is not a file.

## 4c. What a team's project cost: `nrv team cost`

`nrv team cost [<project>]` adds, read only, what one project of the team
cost, and writes it to `_COST.json` in the project folder; `nrv team status`
prints the total of the newest project. With no argument the project is the
newest folder under the team's `output_root`; a name is looked up there, a
path is taken as given.

| Source | Where it is read | What counts |
|---|---|---|
| Hermes | each member profile's `state.db`, table `sessions` | `actual_cost_usd` when the provider reported one, else `estimated_cost_usd`, for each session active during the project. A whole session counts |
| OpenBot | `openbot.db`, table `agent_usage_records`, for the agents that carry the team's section | `estimated_cost_usd` of each record in the window, a USD API-equivalent estimate and not a subscription charge |
| Engine | the audit of the project's root and the global one | `cost_usd` of every event of each dispatch whose outputs folder is inside the project folder |

The window runs from the project folder's creation to `delivery.md` (or now),
with ten minutes on each side for the turn that briefs the project and the
one that delivers it; a member's unrelated chat in that window is counted too.
A row with no price is counted in `unpriced`, never as zero. OpenBot deletes an
agent's usage with the agent, so `_COST.json` keeps every host row it read and
the next count merges them. The schemas were read on 2026-11-28 (Hermes 0.20.5,
OpenBot 0.78.0); a missing table or column is no data, not an error. The engine
writes nothing in either host's database. `x_team_cost` records each count.

## 4a. A squad as a workflow: `nrv team flow`

A squad that declares a workflow (`workflows/<name>.md`, steps with `id`,
`agent` and `requires`) can be drawn as a workflow of OpenBot: a node per step,
the person's approval before the result goes out, and a trigger they can put on
a schedule. Code: `_shared/lib/team-flow.ts`. It is for the squad the person
runs again and again and wants to watch; a squad they just want done is one
`nrv dispatch`, which keeps the engine's gate and audit.

```
nrv team flow <squad> [--workflow <name>]      the plan: steps, and the edit_workflow call that builds it
nrv team flow <squad> --created <workflowId>   record the workflow the agent built
nrv team flow --list                           the workflows recorded for this agent, and which are stale
nrv team flow <squad> --forget                 take them out of the agent's instructions
```

- **The engine plans, the agent builds.** OpenBot's database is the app's own,
  so the engine writes no workflow. It prints the `ops` of one `edit_workflow`
  call: a manual trigger, an `agent` node per step linked as `requires` says,
  an `approval` node after the last steps and an `output` node. The agent that
  ran the command makes the call, in a turn its person started.
- **Each step is told its role.** The node's task names the squad agent's file
  by its full path and what the step receives: the request, or the result of
  the steps it requires. A step runs on the OpenBot agent that carries the
  squad agent's name when there is one, and on the agent that asked otherwise.
- **The agent is told when to run it.** OpenBot does not list workflows in an
  agent's context, so a workflow nobody mentions is never used. `--created`
  writes a marked section in the agent's instruction file
  (`<!-- nirvana-os:flows:v1 -->`) with one line per workflow. The owner's text
  around it is kept.
- **The squad stays the source.** The record keeps a revision of the workflow
  file and its agents' files; `--list` says when the squad changed since, and
  running the plan again gives the new `ops`.

Seen live on 2026-11-25 (OpenBot 0.78.0, an agent on the ChatGPT provider):
asked in Portuguese to "see the squad running as a workflow here", the agent
ran the three commands and built a six-node workflow in 82 s. Its run did the
three steps in about 65 s and stopped at the approval. A step that runs on the
agent that started the run waits in that agent's queue until its turn ends, so
the section tells the agent not to wait for the run in the same turn.

Not covered: a workflow's result does not pass the engine's quality gate (the
approval node is the check), a squad whose workflow has no `steps` cannot be
drawn, and no other host has an adapter for this.

## 5. Known limits

- The engine does not decide the team: `nrv team candidates` is a keyword
  shortlist and the agent chooses the roles.
- Only the parts that are a squad's capability go through the engine's gate
  and audit chain (§3a). The rest of a team's delivery, the work members do in
  their own role, is checked by the lead's review and the reviewer, not by the
  gate; the program checks a business employee declares do not run on it.
  `x_team_synced`, `x_team_removed`, `x_team_cost` and `x_team_finished` are
  the team's own audit events.
- The engine refuses a member's `--business`, `--auto` and `--agent-x` only
  where its host marks it (§3a): a Hermes profile, or an OpenBot agent running
  `nrv` from its workspace. A Claude Code subagent is bound by its
  instructions.
- A team's cost (§4c) is an estimate at list prices from what each host
  records; host costs outside a model turn (tools, media) are not in it.
- On Orca each member costs the owner one click, and the group is made by
  hand (§4d). The card's text and the `MEMORY.md` line were checked against
  fixture bot folders, not a live Orca; Orca reports no cost, so an Orca
  member adds nothing to `nrv team cost`.
- OpenMausBot has no adapter yet: point its bots at the neutral files.
- Measured once, on one project: 15 agents, about 2 h 40 min and about US$ 101
  at list prices for 247 files. The rules of §3 were written after that run and
  have not been measured yet.
