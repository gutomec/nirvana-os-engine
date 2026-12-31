# Install, first use, update, remove

## Install

```bash
command -v nrv || test -x "$HOME/.local/bin/nrv"
```

Found: go to section 2. Not found: install it, then come back.

**What the install changes.** Bun in user space (`~/.bun`) if it is missing; the
engine in `~/.nirvana`; the `nrv` launcher in `~/.local/bin` plus one PATH line
in the user's shell rc; audit hooks in the agent runtimes it finds
(`~/.claude/settings.json`, `~/.gemini/config/hooks.json` for Antigravity,
`~/.codex/hooks.json`); the
`nirvana` skill linked into their skills folders; the empty content
roots `~/squads`, `~/businesses`, `~/businesses/_library/dna`. Network once, no
project code touched, no sudo, idempotent, reversible with `nrv uninstall --engine`.

**Ask before you install.** Say the paragraph above in a sentence or two and wait
for a yes. In a runtime with no way to ask, print that list, proceed, and report
exactly what changed. `scripts/bootstrap.sh --dry-run` prints the same list and
touches nothing.

Run the bootstrap from this skill's own directory, passing `--yes` only after the
go-ahead:

```bash
bash "${CLAUDE_SKILL_DIR}/scripts/bootstrap.sh" --yes                                        # macOS / Linux
powershell -ExecutionPolicy Bypass -File "${CLAUDE_SKILL_DIR}\scripts\bootstrap.ps1" -Yes     # Windows
```

Claude Code substitutes `${CLAUDE_SKILL_DIR}`. Codex and the OpenAI Agents API
print the skill's path next to its name. Anywhere else, the directory is one of
`./.claude/skills/nirvana`, `./.agents/skills/nirvana`, `~/.agents/skills/nirvana`,
`~/.codex/skills/nirvana`, or your agent's own user-level skills directory: use the
first that holds `scripts/bootstrap.sh`.

Then verify and carry on with the user's original request:

```bash
~/.local/bin/nrv doctor
```

`~/.local/bin` is on the PATH of new shells, not of the one you are in: call
`~/.local/bin/nrv` explicitly for the rest of this session. `nrv doctor` exit 1
means warnings and the install is fine; exit 2 means read the `FAIL` lines, and
`registry: … missing` is fixed by `nrv index`. Never re-run the installer because
doctor exited non-zero.

If the bootstrap cannot run (no network, no write access, a locked-down sandbox),
say exactly that and stop. A Nirvana answer with no engine behind it is fiction.

## What a fresh install looks like

The engine ships **no content**. On a new machine the registries are empty and
`nrv list-businesses`, `nrv list-squads` and `nrv list-clones` print `total: 0`.
That is correct output, not a broken install. Say so and offer the three ways
forward:

- **Dispatch anyway.** With an empty library the harness still executes: the
  cascade falls back to `agent-x`, the autonomous generalist. Nothing stalls.
- **Create from prose.** A brief like "create a digital marketing business" or
  "create a mind-clone of <author>" routes to the business, squad and mind-clone
  creation pipelines, which are engine work and write into the content roots.
- **Install packs.** Curated businesses, squads and mind-clones come from
  squads.sh and land in those same roots.

A folder becomes a Nirvana project with `nrv init .`, run in its root when the
user asks to set one up ("set this folder up as a Nirvana project"). It
writes `.nirvana/project.yaml` and the on-demand note in `AGENTS.md`, which
every runtime reads (and in a `CLAUDE.md` or `GEMINI.md` the folder already
has). Nothing runs it on its own: a dispatch outside a
project still works and delivers under `~/.nirvana/outputs`.

## Where the content lives

Defaults: `~/squads`, `~/businesses`, `~/businesses/_library/dna`. To relocate
them, run `nrv config set library.squads_dir <folder>`, `library.businesses_dir`
or `library.mind_clones_dir`, with `--global` or, for one project, `--project`.
No `.env` is read. The keys of the services the squads use are kept with
`nrv keys set <NAME>`, which asks the user for the value and never shows it.
Whether a project sees the global library, its own `.nirvana/` one, or both is
its scope (`global`, `project`, `merge`): its own, in `.nirvana/project.yaml`,
set with `nrv init --scope=<mode>`, or else the one for every project
(`nrv config set library.scope <mode> --global`).

## Update and remove

| Goal | Command |
|---|---|
| Update the engine (and the `nirvana` skill it links) | `nrv update`; `nrv update --check` names the release first |
| Update an installed pack | `nrv update <pack>` |
| Update this skill when skills.sh installed it | `npx skills update` |
| Remove the engine, keep the content | `nrv uninstall --engine` |
| Remove only this skill, when skills.sh installed it | `npx skills remove nirvana` |

An engine update never installs an older or equal release: a stable engine
moves to the newest greater stable, a beta to the newest greater release, beta
or stable. The download is checked against the checksum the release publishes,
and nothing is installed when they differ. When `nrv update <pack>` fails with a license error, tell the user to
download the pack again from squads.sh and run its setup (`bash setup.sh`, or
`powershell -ExecutionPolicy Bypass -File setup.ps1` on Windows).
