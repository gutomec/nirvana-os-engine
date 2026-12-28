# Teams, and agents the user keeps elsewhere

## A team of agents

"build a team for this project", "I want to see each specialist working",
"create the agents for this project": the roles of the user's businesses become
agents of the host, each with its mind-clone, and a role no business has
becomes an expert-x. It is for a whole project across several areas, on a host
that shows each agent (OpenBot, Hermes Bot Mode, Orca bots) or loads agents per project
(Claude Code);
anything smaller is one dispatch.

1. `nrv team candidates "<request>"` lists the businesses that fit, with their
   roles and clones. Read it and choose roles, not whole businesses.
2. `nrv team init <slug> "<purpose>"` writes the team file (`--here` puts it in
   the current project). Fill it in: start with the orchestrator, the leads the
   request needs and a reviewer.
3. `nrv team sync --team <slug>` validates it, writes each member's
   instructions and prints what to do next: on OpenBot, the agents to create
   and who receives the request; on Hermes, the Bots it created; on Claude Code, the subagents it wrote and the
   orchestrator's instructions for the main session; on Orca, one
   `orca bot create --offer` command per missing member, to run from the
   user's Nirvana bot chat so the owner presses Create bot on each card. Run
   the sync again once the bots exist: it writes their instructions and prints
   the steps of the group, which the owner makes in Orca's sidebar.

A member with no clone, and every expert-x, looks for the best clone for each
task with `nrv find-clone` and, when the library has none, writes a short card
for the work and records the gap; a business seat with no clone gets the same
in a dispatch.

Create the team without asking first: the user asked for it. When it is ready,
tell them who is on it; they ask for any change afterwards. `nrv team
status` shows the team and what its last project cost; `nrv team remove` takes
its instructions out of the host and leaves the agents and the file. A tier's
model in `team.yaml` (`models:`, with a `hermes:` or `openbot:` block when the
host names providers its own way) is set on Hermes by the sync and named in the
OpenBot creation plan.

When the user asks what a team's project cost, run `nrv team cost [<project>]`:
it adds the Hermes sessions, the OpenBot usage records and the engine's own
dispatches of that project, writes `_COST.json` in its folder and prints the
total, which is an estimate at list prices.

A team finishes on its own. Its orchestrator decides scope and cost, writes
every choice in `_DECISIONS.md` and delivers; only an act outside the project
the request did not authorize (sending, paying, publishing, deleting) is left
for the user. A part that is a squad's capability is handed to
`nrv dispatch --squad=<slug>:<capability> --exec --part-of <project folder's name>`
by the member who owns it, so it gets the program checks, the seal and one audit
trace, and `nrv work judge <that name>` judges every part together before the end; a member
never dispatches a business, `--auto` or `--agent-x`, and the engine refuses
those when a Hermes Bot or an OpenBot agent of a team runs them. On Hermes,
OpenBot and Orca a member starts a long squad part with `--detach` and waits
with `nrv job wait <job id>`, which returns within 540 s (exit 124: still
running, call it again). The orchestrator's last step is
`nrv team finish <project folder>`: it refuses until `delivery.md` and every
file it lists exist and the squads' parts were judged, totals the cost and tells the user (a desktop notice, plus
`hermes send` or an OpenBot routine when `team.yaml` names one under
`notify:`).

A squad the user wants to **watch step by step or approve before it goes out**
becomes a workflow of the host: `nrv team flow <squad>`
prints the plan and the call that builds it, and `--created <workflowId>`
records it. OpenBot only; a squad the user just wants done is one dispatch.

## An agent the user keeps in OpenBot or in Hermes

"use my image bot in OpenBot", "ask my Hermes bot": the user has
specialists configured in OpenBot (Nightly Labs) or as Bots of Hermes Agent's
Bot Mode and wants one to do a part of the work, whatever runtime you are on.

- `nrv bot list` shows the agents that can be called and what each is for.
- `nrv bot ask "<agent>" "<what you need>" --out <folder>` sends the task,
  waits and copies the files the agent made into the folder. Exit 2 means the
  agent waits for the user in OpenBot: tell the user what it asks, and pick the
  result up with `nrv bot status <deliveryId>`.

A dispatch tells its worker about these agents on its own, so a request for a
deliverable still goes to the harness; call `nrv bot ask` yourself only when
the user asks one agent for one thing. Only an agent with **Local scripts** on
can be called, and only the user turns that on: Agent settings → Rules →
Permissions. Never try to turn it on for them.

A Hermes Bot is any profile in Bot Mode's roster. It answers in one turn
(`--host hermes` when the name also exists in OpenBot), there is nothing to
pick up later, and a worker is not told about Hermes Bots: call one only when
the user asks for it.
