# Teams · the library's roles as a host's agents

> A team is a set of agents built from the library: each role comes from an
> employee of an installed business, each persona from a mind-clone, and a role
> no business has is an **expert-x**. It exists for hosts that show each agent
> working (OpenBot, Hermes Bot Mode) or load agents per project (Claude Code). Nothing here runs
> unless someone asks for a team: `nrv dispatch` never reads one.
>
> Code: `_shared/lib/team.ts` (the file and what a member is told),
> `_shared/lib/team-hosts.ts` (where it is written), `harness/scripts/team.ts`
> (`nrv team`).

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
models:                       # optional; printed for whoever creates the agents
  lead: { provider: claude, model: claude-opus-5-5, effort: high }
```

A file with a problem writes nothing. Every problem is named: an employee or a
clone that is not installed, a name used twice, a reporting line that loops, an
expert-x with a clone, a reviewer that is the orchestrator.

## 2. Who fills a role

In this order: an employee with a clone that fits; the employee without a
clone; an expert-x with a three-line card; or asking the person to create the
clone first, when the role is central. `nrv find-clone` offers only clones that
cover the need. An expert-x gets no persona and no method, so the model works
freely; the lead's review and the reviewer hold the quality.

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
nrv dispatch --squad=<squad>:<capability id> "<the part>" --exec --outputs-root <project folder>/<area>/<squad>
```

That run is the same as a direct dispatch of the part: the explicit capability
skips the router, the squad's program checks run and their findings go back to
its worker, the gate decides, the files are sealed (`_SEAL.json`) and the
whole chain is one audit trace, named by the project id the command prints. The
member reads `_STATUS.json` in that folder and answers with the folder, the
state and the project id; the orchestrator lists each such part in
`delivery.md`. A correction is `nrv revise <project id>`.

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
member makes; `--business`, `--auto` and `--agent-x` stay forbidden by its
instructions. The engine cannot enforce that for a host agent, because the
host starts it without the engine's role. A member that broke it would still
be bounded below: a dispatched business is one `solo` worker that opens
nothing.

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
| Any other | `<team folder>/.nirvana/team/members/<id>.md`, always written | Whoever points the host at those files |
| Orca | Nothing: `--host orca` is refused with the reasons below | Nobody |

**Orca has no team host.** Checked on 2026-11-28 against Orca 1.4.272 (its
CLI's `--help` and `agent-context`) and orca.dev/docs/bots. Three things are
missing, and a host built without them would be a fake:

- **Creating a bot.** `orca bot create` requires `--offer`: it puts a card in
  a bot's chat, and the bot exists only when the owner presses Create bot. The
  docs show creation in the sidebar only. A team must be created at once, so
  that is a person in the middle of the run.
- **Creating a group.** No command and no documented API. A group is made in
  the sidebar ("New bot or group"); the docs give its membership rules and say
  members talk by being mentioned in the group room, nothing a program can call.
- **Writing a member's instructions.** Orca rewrites `AGENTS.md`, `CLAUDE.md`
  and `bot.json`; `SOUL.md` changes only when the owner asks, past the first
  line `--purpose` sets. The engine writes only the bot's memory note
  (`orca.md` §7).

What stays: every Orca bot knows Nirvana-OS through that note and can run a
dispatch, the Nirvana plugin shows the runs, and in an Orca workspace
`--host claude-code` gives the agent there the members as subagents. When Orca
ships a bot and group command that needs no click, the host follows the
Hermes one: a bot per member, its instructions in a file Orca keeps, and the
group.

On OpenBot an agent belongs to one team at a time. A member taken out of the
file, or a removed team, has its section taken out; the agent is never deleted
and goes back to the generic section on the engine's next run.

## 4b. Hermes Agent: a team as Bots

The person asks in their own words ("set this team up as bots in my Hermes",
"monte esse time como bots no meu Hermes") and their agent runs the commands;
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
  so it is made with `--clone` and the copied `SOUL.md` is emptied.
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
`hermes -p <bot> chat -c "Bot Chat" --create-if-missing`), the tier's model is
printed and not set, and profiles do not sandbox anything: every Bot runs as
the person's own user.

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
  `x_team_synced` and `x_team_removed` are the team's own audit events.
- The rule that a member dispatches only squads is in its instructions; a host
  agent carries no engine role, so the engine cannot refuse a member's
  `--business` the way it refuses a squad's.
- OpenMausBot has no adapter yet: point its bots at the neutral files.
- Measured once, on one project: 15 agents, about 2 h 40 min and about US$ 101
  at list prices for 247 files. The rules of §3 were written after that run and
  have not been measured yet.
