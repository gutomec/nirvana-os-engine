<div align="center">

<img src="./docs/assets/banner-week1.png" alt="Nirvana-OS: one sentence in, finished work out. Parallel agent workflows converge through quality gates." width="100%">

# Nirvana-OS

**Ready-to-run agentic operations.** One sentence in. Finished work out.

[![GitHub stars](https://img.shields.io/github/stars/gutomec/nirvana-os-engine)](https://github.com/gutomec/nirvana-os-engine/stargazers)
[![version](https://img.shields.io/github/v/release/gutomec/nirvana-os-engine?label=version)](./CHANGELOG.md)
[![CI](https://github.com/gutomec/nirvana-os-engine/actions/workflows/smoke.yml/badge.svg)](https://github.com/gutomec/nirvana-os-engine/actions/workflows/smoke.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![skills.sh](https://skills.sh/b/gutomec/nirvana-os-engine)](https://skills.sh/gutomec/nirvana-os-engine)

**macOS, Linux and WSL**

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
```

**Windows (PowerShell)**

```powershell
irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
```

[Documentation](https://gutomec.github.io/nirvana-os-engine/) · [Packs](https://squads.sh/en/packs) · [Illustrated install](https://gutomec.github.io/nirvana-os-engine/install.html) · [Beta](https://gutomec.github.io/nirvana-os-engine/beta.html) · [Changelog](./CHANGELOG.md)

**Read this in your language:** [English](./README.md) · [Português](./README.pt-BR.md) · [Español](./README.es.md) · [中文](./README.zh.md) · [हिन्दी](./README.hi.md) · [العربية](./README.ar.md)

</div>

---

## You talk to your agent. Your agent runs Nirvana.

You already work with a terminal agent: Claude Code, Codex, Antigravity, Pi, Grok or another. One prompt gets one good answer. Real work takes a researcher, a writer, a reviewer and an operator, with a record of who did what.

Nirvana-OS gives your agent that organization. You ask in plain language, and the agent uses Nirvana to pick the right businesses, squads and mind-clones, dispatch them, check what comes back and show you the receipt. You do not learn a new interface and you do not type commands day to day. The commands further down are the reference your agent uses, and they are there for you when you want them.

## What it is

Nirvana-OS is a Bun-native, runtime-agnostic multi-agent system. It runs on top of the agent you already use and never replaces it. It works with three kinds of content, all of them folders on your machine:

| Pillar | What it is | Where it lives |
|---|---|---|
| **Businesses** | Organizations with an org chart. A dispatched business runs as one agent that plays its seats, uses squads through their cards and channels mind-clones | `~/businesses/` |
| **Squads** | Portable agent teams with agents, tasks and workflows the dispatched agent follows as its method | `~/squads/` |
| **Mind-clones** | Persona DNA in five layers, so an agent thinks and writes with a specific expert's method | `~/businesses/_library/dna/` |

The engine ships with no content. You create businesses, squads and clones by asking your agent, or you install a pack from [squads.sh](https://squads.sh/en/packs).

## Install

This README describes 0.19.75, the current **stable** release, which the one-liner at the top of this page installs. Node is not needed. If [Bun](https://bun.sh) is missing, either installer puts it in your user folder (`~/.bun`) without sudo or admin rights and carries on.

Before you run it:

- **macOS:** nothing to prepare.
- **Windows (PowerShell):** nothing to prepare, and no administrator rights.
- **Linux (Ubuntu):** `sudo apt update && sudo apt install -y curl unzip`.
- **Windows with WSL (Ubuntu):** run `wsl --install` in a PowerShell opened as administrator, reboot, open the Ubuntu app and create your Linux user. Then install `curl` and `unzip` as on Linux and run the `bash` command inside Ubuntu. Your AI agent (Claude Code, Codex, Antigravity) must be installed inside Ubuntu too, and your projects belong in `~`, not under `/mnt/c`, which is slow.

What it changes on your machine:

- the engine in `~/.nirvana/skills`;
- the `nirvana` skill linked into every agent runtime it finds: `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills` (Antigravity), `~/.pi/agent/skills` and `~/.agents/skills` (OpenClaw);
- `nrv` and `nrv-hermes` in `~/.local/bin`, plus one PATH line in your shell profile (the user PATH on Windows);
- audit hooks in Claude Code, Antigravity and Codex;
- the empty content folders `~/squads`, `~/businesses` and `~/businesses/_library/dna`.

Running it again is safe. **Close the terminal and open a new one** so `nrv` is on your PATH, and check with `nrv --version`; it prints `0.19.75`. Then ask your agent: *"Check that Nirvana-OS is installed correctly."* It runs `nrv doctor`. Exit 1 means warnings only; exit 2 lists what failed.

Through `curl | bash` the installer asks no questions. To pick a performance profile at install time, pass it through: replace the final `bash` with `bash -s -- --profile=balanced`. You can also set it later by asking your agent (see [Settings](#settings)).

The step-by-step guide for each system is on the [documentation site](https://gutomec.github.io/nirvana-os-engine/install.html), with a [page for betas](https://gutomec.github.io/nirvana-os-engine/beta.html), and in [INSTALL.md](./INSTALL.md), with the other routes (the `nirvana` skill through skills.sh, installing from a clone).

## Start a project

Open the folder you want to work in, start your agent there, and say: *"Set up this folder as a Nirvana-OS project."* The agent runs `nrv init .`, which writes `.nirvana/project.yaml` and a short note in `AGENTS.md`, which every supported agent reads. Deliverables land in `outputs/` inside the project.

That note keeps your agent working as usual. It uses Nirvana only when your request calls for it:

- you name it ("use Nirvana to…", "via nirvana");
- you name or point to one of your businesses, squads or mind-clones ("my launch company", "the copy squad", "in Hormozi's voice"), including a pack name;
- you ask for the work, or part of it, to run on another runtime ("use Codex to review it").

If you want Nirvana to orchestrate every deliverable in a project, say *"orchestrate everything in this project with Nirvana"*. The agent runs `nrv init . --orchestrators=always`. Open a new session for the change to take hold. A project set up on 0.14 keeps its full contract until you run `nrv init .` again, which switches it to the on-demand note in place (`--orchestrators=always` keeps the full contract) and keeps your own lines.

From then on you talk to your agent in plain language and it uses Nirvana-OS. You do not type commands day to day.

## What to ask your agent

| You say | Your agent runs |
|---|---|
| "What businesses / squads / mind-clones do I have?" | `nrv list-businesses`, `nrv list-squads`, `nrv list-clones` |
| "Use Nirvana to write the launch copy for X." | the harness: picks the business, writes a brief, `nrv dispatch … --exec` |
| "Run this through the copy squad, on Codex." | `nrv dispatch --squad <slug> … --exec --runtime codex` |
| "Stop that run." | `nrv run-track stop <run>` |
| "Change the headline in what you delivered." | `nrv revise <project> "<change>"` |
| "Show me what that run did." | `nrv audit-view <project>` |
| "Install the dependencies of all my squads." | `nrv activate --all` |
| "Update Nirvana-OS." | `nrv update` |
| "Update my Genesis Circle pack." | `nrv update genesis-circle` |
| "Put Nirvana in economy mode." | `nrv config set execution.profile economy --global` |
| "Use the pdf skill in this run." | `nrv dispatch … --exec --skill pdf` |

Bigger requests work the same way:

```text
Use Nirvana-OS to create a company called podcast-empire that produces, publishes,
and monetizes 3 podcasts at once. Each show has its own niche, an AI host, an
editorial calendar, and an independent monetization funnel. Around 7 employees.
```

```text
Use Nirvana-OS to turn the public work of <author> into a complete AI mind-clone.
```

```text
Use Nirvana-OS to produce a launch package: market research, landing-page copy,
and a competitive teardown.
```

The agent orchestrates and never writes the deliverable itself. Each business it picks gets its own brief and its own run, in parallel when the parts are independent.

<div align="center">
  <img src="./docs/assets/nirvana-promo-en-readme.gif" alt="One prose order in, a whole AI conglomerate assembles and delivers" width="100%">
</div>

## Your bots and teams

If you keep agents in a bot host, Nirvana-OS works there too: [OpenBot](https://github.com/nightly-labs/openbot) by Nightly Labs, Bot Mode of [Hermes Agent](https://github.com/NousResearch/hermes-agent), Orca and OpenMausBot. You set nothing up and you type no command: you ask the bot, in your own words. A bot is yours first. It reaches for Nirvana-OS when you name it, name one of your businesses, squads or mind-clones, or ask for a team. Any other request it answers as it always did.

| You say | What happens |
|---|---|
| "Build a team for this project from my businesses." | Your agent picks the roles and sets up one agent per role, each with its mind-clone, then tells you who is on the team. In OpenBot and in Hermes you watch each one work. |
| "Set this team up as bots in my Hermes." | One Bot per member, with its name and role in Hermes's roster. You send the request to the orchestrator and it runs the project with the others. |
| "I want to see this squad running as a workflow here." | In OpenBot, the squad's steps become a workflow that waits for your approval before the result goes out. You can put it on a schedule. |
| "Use my image bot for the pictures of this page." | The agent you are talking to, on any runtime, hands that part to your bot in OpenBot or Hermes and brings the files back. |
| "I want all my bots to always use Nirvana." | Every bot sends each deliverable through Nirvana-OS. "Only when I ask" puts it back. |

One thing stays in your hands. An OpenBot agent answers other agents only after you turn on **Local scripts** for it (Agent settings → Rules → Permissions); no agent can turn that on for you. The team itself is created at once: you see who is on it when it is ready, and ask for any change afterwards.

## Skills on demand

A run can bring [Agent Skills](https://agentskills.io/specification) without installing anything in Claude Code, Codex or any other runtime. Your runtime keeps every tool, MCP server and skill you installed in it, and the skills of the run come on top: they are copied for that run, outside your project, and the worker reads them by path.

A run brings the skills you name (*"use the pdf skill"*, `--skill <id or owner/repo#name>`), the ones its business, seats or squad list under `skills:`, and, under the `balanced` profile, up to two more from the catalog for what those leave uncovered. A name the catalog lacks is looked up on skills.sh. `nrv skill list`, `add`, `search` and `remove` manage the catalog; the full reference, with the settings and what a host app reads, is [docs/skills.md](./docs/skills.md).

## Packs

Packs are curated businesses, squads and mind-clones sold on [squads.sh](https://squads.sh/en/packs).

**[Genesis Circle](https://squads.sh/pt/nirvana-os), the founding bundle, is sold out.** Whoever bought it keeps downloading and updating it. The packs on sale:

[Starter](https://squads.sh/en/packs/starter) · [Marketing & Growth](https://squads.sh/en/packs/marketing-growth) · [Creative Studio](https://squads.sh/en/packs/creative-studio) · [Web Design](https://squads.sh/en/packs/web-design) · [Motion Design Genius](https://squads.sh/en/packs/motion-design-genius) · [Masterpiece](https://squads.sh/en/packs/masterpiece) · [Creators](https://squads.sh/en/packs/creators) · [Publishing & Knowledge](https://squads.sh/en/packs/publishing-knowledge) · [Research & Intelligence](https://squads.sh/en/packs/research-intelligence) · [Engineering & DevOps](https://squads.sh/en/packs/engineering-devops) · [Game Development](https://squads.sh/en/packs/game-development) · [Legal & Compliance](https://squads.sh/en/packs/legal-compliance) · [Accounting & Consulting](https://squads.sh/en/packs/accounting-consulting) · [Commerce & Backoffice](https://squads.sh/en/packs/commerce-backoffice) · [Fintech & Crypto](https://squads.sh/en/packs/fintech-crypto) · [Health Management](https://squads.sh/en/packs/health-management) · [Education](https://squads.sh/en/packs/education) · [Food & Hospitality](https://squads.sh/en/packs/food-hospitality) · [Real Estate & Construction](https://squads.sh/en/packs/realestate-construction)

There is always something new in the store: flash sales come up often, and special packs go on sale for a limited time. The [packs page](https://squads.sh/en/packs) shows what is open today.

1. Buy the pack on squads.sh and download its zip from your dashboard.
2. Unzip the whole archive and open a terminal in the folder that holds `setup.sh`:
   - macOS: double-click the zip, type `cd ` in Terminal, drag the folder onto the window and press Enter;
   - Windows: right-click the zip, choose **Extract All**, open the folder, right-click an empty area and choose **Open in Terminal**;
   - Linux and WSL: `cd ~/Downloads && unzip <file>.zip -d <folder> && cd <folder>`. On WSL, first copy the zip from `/mnt/c/Users/<user>/Downloads` to `~/Downloads`.
3. Run the setup:
   - macOS, Linux and WSL: `bash setup.sh`
   - Windows: `powershell -ExecutionPolicy Bypass -File setup.ps1`

   Setup installs Bun if needed, installs or updates the engine, copies the content into `~/squads`, `~/businesses` and `~/businesses/_library/dna`, rebuilds the indexes and stores the pack's license in `~/.nirvana-license/packs/<pack>/`. It never replaces the engine with an older release, so a beta stays a beta.
4. Talk to your agent: *"Use Nirvana to list what the Genesis Circle pack gave me"*, then ask for work by naming a business, a squad or the pack.

**Activating squads.** A squad's dependencies install on demand the first time it runs, in its own environment under `~/.nirvana/envs/<squad>`. To prepare them all up front, ask your agent: *"Activate all my Nirvana squads."* It runs `nrv activate --all`, which covers Node and Python packages, system programs, API keys and environment variables, MCP servers and models. The agent gets the list of failures with the exact command that fixes each one, and asks your permission before anything that uses `brew`, `sudo` or `winget`, and for any API key. A first run on a big pack takes several minutes.

**Updating a pack.** Ask your agent to update it, or run `nrv update <pack-slug>`, for example `nrv update genesis-circle`. Components you edited are backed up under `~/.nirvana/backups/packs/<pack>/` before the update replaces them. `nrv update <pack> --changes` says what the last update changed, and `--restore <kind>/<component>` takes yours back and keeps it from the next updates. If the update fails with a license error, download the pack again from squads.sh and run its setup once more; that also refreshes the license.

## Updating the engine

Ask your agent to update Nirvana-OS, or run `nrv update`. It backs up `~/.nirvana/skills` first and keeps your settings and content. `nrv update --check` names the release it would install without changing anything.

An update never moves the engine to an older release. A stable engine moves only to a newer stable, so a 0.14 engine moves to 0.19.75. A beta moves to the newest greater release, beta or stable, so a beta becomes the stable release that follows it. After an engine update, `nrv update` also checks every installed pack that has a license and says when one has a newer version.

## Betas

Betas are GitHub prereleases, and the one-liner at the top never installs one. A beta is installed by pinning its tarball: replace `v<version>` below with its tag from the [release list](https://github.com/gutomec/nirvana-os-engine/releases). The tag has a leading `v`; without it the download returns 404.

macOS, Linux and WSL:

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | NIRVANA_ENGINE_URL=https://github.com/gutomec/nirvana-os-engine/releases/download/v<version>/nirvana-os-engine.tar.gz bash
```

Windows (PowerShell), as one line:

```powershell
$env:NIRVANA_ENGINE_URL='https://github.com/gutomec/nirvana-os-engine/releases/download/v<version>/nirvana-os-engine.tar.gz'; irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
```

Then, if the window is still open, run `Remove-Item Env:NIRVANA_ENGINE_URL`: while the variable is set, `nrv update` reinstalls the pinned tarball. The Windows commands use single quotes because a double quote lost in a paste leaves PowerShell waiting on `>>`.

Once on a beta, `nrv update` and every pack setup keep you on the beta channel: newer betas, then the stable release that follows.

**Back to stable.** On Windows, open a new PowerShell and run `Remove-Item Env:NIRVANA_ENGINE_URL`; an error saying it does not exist is fine. Run the plain one-liner from the top of this page. It installs the latest stable over the beta and keeps your content, packs and settings. Check that `nrv --version` no longer shows `beta`, then run `nrv init .` again in each project you used with the beta ([details](./INSTALL.md#back-to-stable-from-a-beta)).

## Settings

Settings change when you ask. *"Put Nirvana in economy mode"*, *"maximum quality"* or *"what is configured?"* are enough; your agent runs `nrv config` and tells you what changed.

A profile moves several settings at once:

| Profile | Effort | Context ceiling per worker | Review | Visual checks by workers |
|---|---|---|---|---|
| `max` | yours | none (runtime default) | every delivery, up to two rounds | on |
| `balanced` | yours | 400k tokens | when a rule asks for it | off |
| `economy` | medium | 200k tokens | only on request | off |

A profile never picks the model; your runtime's own configuration does. Nor does `max` or `balanced` pick the effort: **yours** is the effort of the session that started the work, when the work runs on the same runtime (Claude Code, Codex), and otherwise what your runtime's own configuration says. A setting you change explicitly wins over the profile. `nrv config list` shows every setting, its value and where it came from. The full reference is [docs/configuration.md](./docs/configuration.md). Profiles exist only from 0.15 on.

**Per project.** The orchestrator writes each brief with a brief template. The engine ships four: `slim` (the default: short labelled lines, the user's words kept in a file), `standard` (the six sections), `detailed` (the six plus a suggested structure, the method and one criterion per item) and `karpathy`, after Andrej Karpathy's [post on X](https://x.com/karpathy/status/2105819303471976479) and his [2025 Year in Review](https://karpathy.bearblog.dev/year-in-review-2025/): slim plus a plain-language summary, a diagram and, when it helps, an HTML explainer, at more tokens per delivery. `nrv config set briefing.template detailed --project` picks one for a project, and `nrv brief templates` lists them. To change one or add your own, say `juridico`, run `nrv brief init juridico --from standard --project`: the copy in `.nirvana/brief-templates/` wins over `~/.nirvana/brief-templates/` and over the engine's. `briefing.altitude` still works as a deprecated alias. Rules in free text go in the project's `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`, above the Nirvana block that `nrv init` rewrites; your agent reads them and carries them into the briefs it writes. Asking is enough: *"in this project, use detailed briefs"*, *"add to this project's CLAUDE.md: every deliverable in Brazilian Portuguese"*.

## Why "the work is done" means something here

An orchestrator can announce anything in its final message. Nirvana-OS backs each delivery with things you can open on disk.

- **Audit trail.** Every dispatch, gate verdict and delivery is an append-only event in `~/.harness-logs/<date>/audit.jsonl`. Every `--exec` run also leaves a record in the project's `.nirvana/run-kernel.sqlite`. `nrv audit-view <project>` shows the chain.
- **Checked on disk.** `verify-deliverable` compares what the brief promised with the files that exist, and the quality gate runs rubrics per file type, with correction rounds when it fails. A run whose serious failures survive the corrections is withheld, not delivered.
- **Briefs with criteria.** Each brief carries the user's request verbatim and observable "done when" criteria; the ones marked `(blocking)` decide whether the delivery passes.
- **Spend under your control.** No cost ceiling is set unless you ask for one (*"cap each run at US$ 5"* sets `budget.default_max_cost_usd`).

## Command reference

For agents and power users. `nrv help` lists everything; `nrv <command> --help` gives each command's options. Full reference: [docs/CLI.md](./docs/CLI.md).

| Command | What it does |
|---|---|
| `nrv doctor` | Health check: runtimes, hooks, skills links, dependencies, registries, licenses |
| `nrv init <dir>` | Make a folder a Nirvana project (`--orchestrators=always`, `--scope=project\|merge\|global`) |
| `nrv list-businesses` / `list-squads` / `list-clones` | Browse the three registries |
| `nrv find "<need>"` / `nrv search "<topic>"` | Ranked candidates for a request / keyword search across the libraries |
| `nrv brief template\|templates\|check\|decide\|init` | The brief the orchestrator writes for one business, from a brief template |
| `nrv dispatch <business> --brief-file <file> --exec` | Run a business on a brief; `--squad <slug>[:<capability>]`, `--agent-x` or `--auto` name other targets. Refuses without `--exec` |
| `nrv run-track status\|stop <run>` | Read a run's state, or stop it cleanly |
| `nrv revise <project> "<change>"` | Change a delivery in the same runtime session |
| `nrv audit-view <project>` | The audit chain of a run |
| `nrv activate <squad>\|--all` | Prepare a squad's environment in `~/.nirvana/envs/<squad>` ahead of time |
| `nrv config list\|get\|set\|unset\|explain` | Settings, with `--global` or `--project` |
| `nrv skill list\|show\|add\|release\|remove\|search` | The Agent Skills catalog a run brings skills from |
| `nrv update [--check]` / `nrv update <pack>` | Update the engine / a pack |
| `nrv validate <squad\|business\|clone> <slug> [--fix]` | Admission gate for one entity |
| `nrv team candidates\|init\|sync\|status\|remove\|flow` | A team of agents built from your library, on OpenBot, Hermes Bot Mode or Claude Code |
| `nrv bot list\|ask\|status` | Hand a part of the work to an agent you keep in OpenBot or to a Hermes Bot |
| `nrv browser` / `nrv computer` / `nrv tools status` | Nirvana's web browser and desktop apps for workers (Playwright CLI, Open Computer Use), off until `tools.browser` or `tools.computer` turns them on and installed on first use; it never asks which browser. `nrv computer setup` gives the computer its macOS permissions once |
| `nrv glance` | Web cockpit (`--read-only` to browse only) |
| `nrv uninstall --engine` | Remove the engine and keep your content |

## FAQ

**Do I need to know how to code?** No. You describe outcomes in plain language; your agent runs Nirvana, and the businesses and squads write, check and deliver.

**Does it replace my agent?** No. It runs on top of it. Dispatched work runs on the runtime of your session unless you name another: Claude Code, Codex, Antigravity, Pi, Kimi, Grok, Qwen Code, OpenCode or Muse Code.

**Where does my work live?** On your machine: content in `~/businesses`, `~/squads` and `~/businesses/_library/dna`, deliverables in each project's `outputs/`. There is no Nirvana cloud in the loop.

**What if nothing in my library fits?** The request still runs, on `agent-x`, the generalist. You can also ask your agent to create the business or squad that is missing.

**Windows?** Native, through Bun, with no WSL needed. If you prefer WSL, install everything inside Ubuntu, your agent included.

## Troubleshooting

- **PowerShell shows `>>` and waits.** A quote was left open in the paste. Press Ctrl+C or open a new window, then paste the single line again.
- **macOS prints "Saving session… [Processo concluído]" after you close Terminal.** That is Terminal closing the shell, not an error.
- **The install returns 404.** The tag is missing its leading `v`, or that release does not exist.
- **A pack update fails with a license error.** Download the pack again from squads.sh and run its setup.
- **Anything else.** `nrv doctor` checks the whole install and `nrv install --check` checks the hooks and the PATH. More in [INSTALL.md](./INSTALL.md#troubleshooting).

## License, authorship, and status

Author: **Luiz Gustavo Vieira Rodrigues (gutomec / Prospecteezy)**. No co-authors.

License: MIT. The engine is open source: you may use, change, distribute and sell it, keeping the copyright notice. Releases up to 0.19.18 were published under the Nirvana-OS Sustainable Use License (SUL) v1.0. The packs sold on squads.sh have their own license, and the Nirvana-OS name is covered by [TRADEMARK.md](./TRADEMARK.md). Read [LICENSE](./LICENSE) for the full text.

Status: beta (0.x, currently 0.19.75). The engine works today and installs in minutes. Expect the surface to keep moving until 1.0.
