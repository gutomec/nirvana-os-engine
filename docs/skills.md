# Skills on demand

Since 0.19.23 a dispatch can bring [Agent Skills](https://agentskills.io/specification) that are not installed in any
runtime. Claude Code, Codex, Antigravity and the rest stay as you configured them: every tool, MCP server and skill
you installed there is still loaded for each worker, and the skills a run needs come on top.

## How it works

1. **A catalog outside the runtimes.** Skills live in Nirvana's own catalog, `~/.nirvana/skills-catalog`. Each skill
   is kept byte-identical to its source, pinned by commit or digest, with a sha256 per file and a static triage that
   runs nothing. Where nirvana-atlas is installed too (`~/.nirvana-atlas`, or `NVA_HOME`), the skills of its catalog
   are read in place and listed after Nirvana's own; one of Nirvana's wins over one of Atlas's of the same name. Before
   0.19.28 `nrv skill add` handed the import to Atlas there.
2. **A run picks its skills.** See the order below.
3. **The worker reads them by path.** The chosen skills are copied, checked against their digest, to
   `~/.nirvana/state/run-skills/<project>/`, outside the project and outside every runtime's configuration. The
   worker's directive gives the path of each `SKILL.md` with its description whole, never its content, and tells the
   runtime to treat them as skills of its own. Nothing is cut and none is left for later: every skill chosen goes. The
   copies are removed when the dispatch ends; the pins stay in `~/.nirvana/state/run-skills/<project>.json` and in the
   audit (`x_run_skills`), and `nrv revise` brings the same skills back.

## Which skills a run brings

In this order of authority:

| Source | How | Notes |
|---|---|---|
| The request | `nrv dispatch … --skill <spec>` (repeatable), the `skills` argument of the MCP `dispatch` tool | Always wins. A name the catalog does not have is looked up on skills.sh by that exact name, added to the catalog (imported and triaged, `added_by.via` = `run import`) and used from there. |
| The target | `skills:` in `squad.yaml`, in `business.yaml`, or in a seat's front matter (`employees/*.md`) | Catalog ids or sources. A pack can reference third-party skills this way without copying them. A name the catalog lacks is left out with a note and **never** looked up on skills.sh: anyone can publish a skill under the name a pack declares. |
| The engine | `skills.select`, `skills.source`, `skills.trust` | One answer-only model call over the catalog's cards, the request and what the squad or business says it does, all whole, only when there is something to pick from. It picks every skill the work needs, with no ceiling on how many (0.19.42). |

A `<spec>` is a catalog id, `owner/repo[/path]` on GitHub, `owner/repo#name`, a GitHub tree URL, a git URL or a local
folder. Any git source can end in `@<sha>` (the full 40-character commit), as in `owner/repo/path@<sha>#name`: it is
fetched at exactly that commit (`git init` + `git fetch --depth 1 <url> <sha>`) and gives the same files every time.
A skill brought from a source for one run is never kept in the catalog; `nrv skill add` keeps one.

### Skills that point to each other

A set of skills is often written as one: `../video-core/rules.md`, in the files of `video`, is a path to another skill.
One that is chosen brings the ones of the catalog its files point to that way, and those bring theirs, so every path
leads somewhere (0.19.42). The triage holds for each: one that the policy does not take is left out with a note.

### Findings to review

A skill from a source whose triage is `review` comes in only when someone chose it:

| Chosen by | A source skill with findings to review |
|---|---|
| The request | Used, with a note in the report naming the findings. |
| The target | Used only when `skills.trust` is `review`; otherwise left out with a note. |
| The engine | Never used, whatever `skills.trust` says; left out with a note. |

### Revisions

A revision brings back the skills the run had. A person's change may need one it did not ("now add a voice-over"): the
engine weighs the catalog again for the change, with `skills.select`, and what it picks stays with the run (0.19.42).
`--skill <spec>` names one, and `--no-auto-skills` skips the pick. A correction of the judge, and the resume of an
interrupted run, only bring back what was there.

`nrv revise` fetches a source skill at the commit the run read (recorded as `commit` in its pin) and compares the
digest with the run's. A source that no longer gives the same files (a folder that changed, a commit that is gone) is
left out with a note; pin a commit to keep it fixed. A catalog skill that changed comes in its current copy, with a note;
one quarantined since the run is left out.

### The reviewer

The second review of a business's delivery is told which skills the work followed, and that what they direct is a choice
of the work, not something to undo; the brief wins over a skill where they disagree (0.19.42). The quality judge is not
told: it holds the delivery to the request alone.

### The run's skill report

Each run records every skill it weighed in `considered`, loaded or left out, with a reason:

| `reason` | Loaded | Meaning |
|---|---|---|
| `requested`, `declared`, `picked`, `companion`, `restored` | yes | The request named it, the target declares it, the engine's pick chose it, another skill of the run points to it (`detail` says which), a revision brought it back. |
| `cap` | no | A second one from skills.sh: the engine brings one per run from there. |
| `low_fit` | no | Offered to the engine's pick and not chosen. |
| `triage` | no | Quarantined, or findings to review that the policy does not take. |
| `not_found` | no | Neither in the catalog nor (for a request) on skills.sh. |
| `changed` | no | On a revision, its source no longer gives the files the run had. |
| `error` | no | It could not be fetched or copied; `detail` says why. |

Each entry is `{id, from, loaded, reason, detail?}`, with `from` one of `request`, `declared`, `catalog`, `registry`,
`revision`.

When the run ends, `x_run_skills_used` says which of its skills the worker opened: `{known, opened, not_opened}`, lists of
ids. It is read from the time each run's own copy of `SKILL.md` was last read, so it holds on every runtime; a disk that
does not keep that time gives `known: false` (0.19.42).

## Settings

| Key | Values | Default |
|---|---|---|
| `skills.select` | `auto` (the listed ones, plus every one the work needs), `declared` (only listed ones), `off` (none, except what the request names) | `auto` |
| `skills.source` | `declared` (the engine picks nothing), `catalog`, `registry` (the catalog, then skills.sh) | `catalog` |
| `skills.trust` | `ok` (the engine picks only skills with no triage finding), `review` (findings to look at are accepted) | `ok` |

The profiles set them: `economy` = declared / declared, `balanced` = auto / catalog, `max` = auto / registry. For one
run, `--skills=<mode>` overrides `skills.select` and `--no-auto-skills` equals `--skills=declared`. Until 0.19.41 the pick
had a ceiling, `fill` (two) or `top:N`: a setting or a flag that still says so is read as `auto`.

A quarantined skill (an instruction to ignore other instructions, to hide something from the user, or to send
credentials over the network) is never used until the person reads what was found (`nrv skill show <id>`) and releases
it with `nrv skill release <id>` (0.19.28). A release holds for those files: a new version is triaged and held back
again. A dispatched worker cannot release one, and the engine never picks a released one on its own.

A skill that ships hooks or a plugin manifest, or declares `hooks:` in its `SKILL.md` front matter, is used for its
instructions and files only, and the worker is told so.

## Triage

The triage reads every file once and runs nothing. Findings to review (`review`):

- code piped from the network to a shell, a network call or a path under the home folder in a script;
- telemetry: an analytics SDK or endpoint in code or a dependency manifest (PostHog, Segment, Mixpanel, Amplitude),
  or a telemetry switch anywhere (`DO_NOT_TRACK`, `<NAME>_TELEMETRY=`, `telemetry off`), a sign that it is on by default;
- hooks: `hooks.json`, `.claude-plugin/plugin.json`, `.mcp.json`, or `hooks:` in the `SKILL.md` front matter;
- an instruction that takes over the session (one that must run before every reply to the user);
- a binary downloaded at run time (a release download, an executable URL, a download followed by `chmod`);
- a product recommended when nobody asked (always recommend a named product, even when not asked; affiliate or
  referral links; upgrade to a paid plan);
- a binary executable in the skill, a symbolic link, more than 512 files or 16 MiB;
- a licence that binds the deliverable or a paid product (below).

### Licence classes

Every catalog entry carries `license_class`, from the `license` its `SKILL.md` declares, else the licence file of its
folder or of the repository above it:

| `license_class` | Licences | Weight on the verdict |
|---|---|---|
| `redistributable` | MIT, Apache-2.0, BSD, ISC, CC0, Unlicense, zlib | None. |
| `attribution` | CC BY, CC BY-SA | A finding to review: the author's credit goes into the deliverable. |
| `network-copyleft` | AGPL, SSPL | A finding to review: work built on it and served over a network must offer its source. |
| `copyleft` | GPL, LGPL, MPL, EPL | None: a run reads the skill and does not redistribute it. Shown for packs and products. |
| `proprietary` | Its own terms, or CC with NC or ND | A finding to review. |
| `missing` | No licence | None: shown, so a pack or product does not redistribute it. |

A finding to review keeps the skill out of the engine's own pick under `skills.trust: ok`.

## What leaves the machine

Only for skills.sh, and only keywords: the name a request gave, or one to four generic keywords the engine's pick
writes when `skills.source` is `registry`. The request itself never does. Imports clone with git directly, without
`npx skills` and its telemetry.

## Commands

| Command | What it does |
|---|---|
| `nrv skill list [--json]` | The catalog |
| `nrv skill show <id> [--json]` | Where a skill is, its triage with what it found, source and license |
| `nrv skill add <source>[@<sha>] [--skill <name>] [--json]` | Keep a skill in the catalog, recording when and by whom |
| `nrv skill release <id> [--json]` | Let a quarantined skill be used, once the person read what the triage found |
| `nrv skill remove <id> [--json]` | Take it out of the catalog |
| `nrv skill search "<keywords>" [--json]` | The catalog, then skills.sh |
| `nrv dispatch … --skill <spec> [--skills <mode>] [--no-auto-skills]` | A run with these skills |
| `nrv revise … --skill <spec> [--skills <mode>] [--no-auto-skills]` | A revision with these skills, besides the ones the run had |

## For host apps and agents

Everything above is reachable without a terminal.

- **JSON.** Every `nrv skill` subcommand takes `--json` and prints one object: `{ok: true, skills: [...]}` for `list`,
  `{ok: true, skill}` for `show`, `{ok: true, added: {id, version, catalog, triage, findings, path, license_class,
  added_at, added_by}}` for `add`,
  `{ok: true, released: {id, version, catalog, findings}}` for `release` (0.19.28), `{ok: true, removed: {id, catalog}}`
  for `remove`, `{ok: true, catalog: [...], registry: {query, hits, unreachable}}`
  for `search`, and `{ok: false, error}` on a refusal (exit 1, or 2 for a usage error). A catalog entry has `id`,
  `version`, `digest`, `path`, `what`, `not_for`, `triage` (`ok`, `review`, `quarantined`), `findings` (0.19.28),
  `selectable`, `catalog` (`nirvana`, `atlas`), `source`, `license`, `license_class`, `needs_runtime`, `added_at` (ISO time) and `added_by`
  (`{via, process}`: `via` is `nrv skill add`, `desktop` (when Nirvana Desktop is the calling program), `run import` or
  `atlas`; `process` is the name of the program that called, past shells and interpreters). Records from before these
  fields load with `added_at` and `added_by` null. A skill handed to Atlas before 0.19.28 keeps its `added_by` in
  `~/.nirvana/skills-catalog/added.json`; one Atlas added on its own shows `{via: "atlas", process: null}` and Atlas's date.
- **Settings.** `nrv config get|set|unset skills.select|skills.source|skills.trust --global|--project`, and
  `nrv config explain <key>`.
- **MCP.** The `nirvana` server (`nrv mcp`) has `skill_search` (keywords, `registry: true` to add skills.sh),
  `skill_get` (copies one skill to `~/.nirvana/state/session-skills/<id>/` and returns its path and `SKILL.md`, for a
  session to follow without installing it), and `dispatch` takes `skills` (a list of specs) and `skills_mode`; `revise` takes `skills`.
- **Audit.** `x_run_skills` in the run's trace: `select`, `source`, `trust`, `skills` (each with `id`, `version`,
  `digest`, `catalog` (`atlas`, `nirvana`, `run`), `source`, `triage`, `chosen_by` (`request`, `declared`, `auto`),
  and `commit` for a git source), `considered` (every skill weighed, see the report above), `left_out` (the ones of
  `considered` not loaded), `notes` and `cost_usd` of the engine's pick; a revision writes its own, with `revision: true`. Nirvana Desktop reads it for a run's skills.
