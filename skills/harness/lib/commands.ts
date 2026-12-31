// commands.ts — the SINGLE SOURCE OF TRUTH for the nrv command surface.
//
// Every subcommand is declared once here. Three consumers read this table so
// they can never silently diverge again:
//   1. bin/nrv (bash dispatcher)        — verified against this table
//   2. skills/harness/scripts/nrv.ts    — verified against this table (Windows)
//   3. the help text                    — GENERATED from this table (renderHelp)
//
// scripts/check-cli-parity.ts gates that (1) and (2) declare exactly the names
// here and that every non-custom target file exists. Adding/renaming a command
// is a one-line edit here; the parity check forces the dispatchers to follow.

import { closestWords } from "../../_shared/lib/closest.ts";

export type Visibility = "user" | "dev";
export interface Command {
  name: string;            // canonical subcommand
  aliases?: string[];      // alternate names accepted by the dispatcher
  target?: string;         // script path relative to the skills root (omit for custom dispatch)
  custom?: boolean;        // dispatch has hand-written logic (overloading, sub-cases) — not a plain exec
  category: string;        // grouping key (see CATEGORY_ORDER)
  summary: string;         // one-line help
  visibility: Visibility;  // user = listed in main help; dev = listed under ADVANCED
  args?: string;           // optional arg hint shown in help
}

export const CATEGORY_ORDER = [
  "first-run", "install", "core", "dispatch", "distribution", "qol", "project", "libraries", "license", "dev",
] as const;

export const CATEGORY_TITLE: Record<string, string> = {
  "first-run": "FIRST RUN",
  install: "INSTALL & LIFECYCLE",
  core: "CORE",
  dispatch: "DISPATCH & EXECUTE",
  distribution: "DISTRIBUTION",
  qol: "QUALITY OF LIFE",
  project: "PROJECT",
  libraries: "LIBRARIES",
  license: "LICENSE",
  dev: "ADVANCED / DEV (not needed day to day)",
};

// Meta entries (version/help) exist in the dispatchers but are not listed as
// commands in the help body. The parity check knows to expect them.
export const META_NAMES = new Set(["version", "help"]);

export const COMMANDS: Command[] = [
  // meta (custom; not listed in help body)
  { name: "version", aliases: ["--version", "-v", "-V"], custom: true, category: "first-run", summary: "Print version + edition", visibility: "user" },
  { name: "help", aliases: ["--help", "-h"], custom: true, category: "first-run", summary: "Show this help", visibility: "user" },

  // install & lifecycle
  { name: "install", custom: true, category: "install", args: "<source> | --bootstrap | --check | --repair-path", summary: "Install an asset (squad/business/clone/pack); --bootstrap wires audit hooks; --repair-path cleans the Windows user PATH", visibility: "user" },
  { name: "setup", target: "_shared/scripts/install.ts", category: "install", summary: "Install or repair audit hooks across supported agents", visibility: "user" },
  { name: "uninstall", custom: true, category: "install", args: "<name> | --engine | --hooks", summary: "Remove an asset, the engine (keeps content), or just the hooks", visibility: "user" },
  { name: "installed", aliases: ["list-installed"], target: "_shared/scripts/list-installed.ts", category: "install", summary: "List active installations", visibility: "user" },
  { name: "update", aliases: ["self-update", "upgrade"], target: "harness/scripts/update.ts", category: "install", args: "[<pack-slug>] [--check [--json]] | <pack-slug> --changes | --restore <kind>/<component>", summary: "Update the engine on its release channel (a git checkout at ~/nirvana-os pulls instead), or a pack", visibility: "user" },
  { name: "update-check", target: "harness/scripts/update-check.ts", category: "install", args: "[--status|--refresh|--print]", summary: "Whether a newer engine release exists (cached; NIRVANA_NO_UPDATE_CHECK=1 disables)", visibility: "user" },

  // core
  { name: "glance", target: "harness/scripts/glance.ts", category: "core", args: "[--allow-actions]", summary: "Open the Glance web cockpit", visibility: "user" },
  { name: "tui", aliases: ["cockpit-tui"], target: "harness/scripts/tui.ts", category: "core", summary: "Terminal cockpit (live audit + projects + registries)", visibility: "user" },
  { name: "doctor", aliases: ["capability-doctor"], custom: true, category: "core", args: "[--system|--capability] [--all|--brief]", summary: "Whether work can be done here, and what needs a hand (--all: every check)", visibility: "user" },
  { name: "status", target: "harness/scripts/status.ts", category: "core", args: "[--json]", summary: "What waits for you, what is working, what ended lately and what is scheduled, each with the command that goes on with it", visibility: "user" },
  { name: "route", target: "harness/scripts/route.ts", category: "dev", args: '"<brief>"', summary: "Keyword-router diagnostic: what it would match, never what runs", visibility: "dev" },
  { name: "runtime-pick", target: "harness/scripts/runtime-pick.ts", category: "dispatch", args: '"<brief>" | --brief-file <path> [--host <runtime>] [--json]', summary: "The runtime a dispatch of this brief would run on, and why, without running it: a host app's settings, the brief, the rules and the session", visibility: "dev" },
  { name: "decide", target: "harness/scripts/decide.ts", category: "qol", args: 'status | --state "<text>" --questions \'<json>\' [--provider <p>]', summary: "Ask a decision model (Jev, Gemini Decision, OpenAI Decisions, local JEV-27B) closed questions; status shows what is configured", visibility: "user" },
  { name: "scaffold", target: "_shared/scripts/scaffold.ts", category: "libraries", args: 'squad|business <slug> --description "<what it delivers>" [--template <type>] [--project | --global] [--json]', summary: "A new squad or business the admission gate accepts, to fill in (a mind-clone is made from sources, not scaffolded)", visibility: "user" },
  { name: "link", target: "_shared/scripts/link.ts", category: "libraries", args: "[<squad|business|mind-clone> <slug>...] [--alone] [--remove] [--list] [--json]", summary: "Use items of the computer's library in a project that sees only its own, by links: one copy, so updates reach the project; a business brings the mind-clones and squads it works with", visibility: "user" },
  { name: "schema", target: "_shared/scripts/schema.ts", category: "libraries", args: "<squad|business|mind-clone|capability|workflow|dna|pack> [--path]", summary: "The JSON Schema of a manifest, for an editor or an app to check against", visibility: "dev" },
  { name: "validate", aliases: ["verify"], target: "_shared/scripts/verify.ts", category: "core", args: "<squad|business|mind-clone> <slug|path> [--fix] [--strict] [--json] | <kind> --all [--record] | --pack <dir>", summary: "Admission gate: verify an entity, --fix it, record debt (exit 0/1/2/64; bare = deprecated doctor alias)", visibility: "user" },
  { name: "evidence", target: "harness/scripts/evidence.ts", category: "core", args: "<squad|business|clone> <slug> [--json] | --all [--kind <k>] [--json]", summary: "What is proven about an entity, each on its own: structure, delivered, changed since, dependencies, on a host. Not measured is never a pass", visibility: "user" },
  { name: "index", target: "harness/scripts/index.ts", category: "core", summary: "Re-index squads + businesses", visibility: "user" },
  { name: "config", target: "harness/scripts/config.ts", category: "core", args: "list [<words>] [--changed]|get|set|unset|explain [<key> [<value>]] [--global|--project]", summary: "Operational settings: effective value + origin per key; set/unset write the project or the global config.yaml", visibility: "user" },
  { name: "deps", target: "_shared/scripts/deps.ts", category: "core", args: "[status|scan|adopt|link|install|env] [--apply] [--json]", summary: "Dependencies under ~/.nirvana: the per-squad environments, the shared store, the tool caches, and what escaped them", visibility: "user" },
  { name: "env", target: "_shared/scripts/env.ts", category: "core", args: "names [<file>] | set <file> <NAME[=value]>... [--replace]", summary: "A project's environment files: create one, add names, see which are empty; a value is never printed", visibility: "user" },
  { name: "keys", target: "_shared/scripts/keys.ts", category: "core", args: "list | set <NAME> | unset <NAME>  [--project | --decisions]", summary: "The keys of the services your squads use, kept on this computer for you alone; a value is typed, never shown", visibility: "user" },

  // dispatch & execute
  { name: "dispatch", target: "harness/scripts/dispatch.ts", category: "dispatch", args: '<business> | --squad <slug>[:<capability>] | --agent-x | --auto  "<brief>" --exec [--detach] [--part-of <work>] [--look text|visual|full] [--intake <name>=<value>] [--skill <spec>]... [--skills <mode>]', summary: "Run a business, a squad or the generalist: execute, verify, gate, deliver. Refuses without --exec; --scaffold-only only prepares; --mode <m> routes --auto; --detach runs it in the background as a job; --intake answers a declared question", visibility: "user" },
  { name: "run", aliases: ["autopilot"], custom: true, category: "dispatch", args: '<business> "<brief>" [--zip --pdf --html]', summary: "Autopilot: dispatch + execute + verify + gate", visibility: "user" },
  { name: "auto", custom: true, category: "dispatch", args: '"<brief>" [--zip --pdf --html]', summary: "Autopilot with auto-selected business (= run --auto)", visibility: "user" },
  { name: "audit-where", target: "harness/scripts/audit-where.ts", category: "observability", args: "[--project <dir>] [--trace <id>]", summary: "Which audit files a run wrote, and why those", visibility: "user" },
  { name: "audit-tail", target: "harness/scripts/audit-tail.ts", category: "observability", args: "[--follow] [--trace <id>] [--only orchestration|hooks|all]", summary: "Follow a run's audit, normalized, from now on", visibility: "user" },
  { name: "brief", target: "harness/scripts/brief.ts", category: "dispatch", args: 'template | templates | request <name> | check <file> | decide <file> "<decision>" | init <name>', summary: "The brief the orchestrator writes for one business, from a brief template", visibility: "user" },
  { name: "cards", target: "harness/scripts/cards.ts", category: "dispatch", args: "squad <slug>", summary: "The work card of an installed squad: what a business reads to use it", visibility: "user" },
  { name: "intake", target: "harness/scripts/intake.ts", category: "dispatch", args: "<business|squad>[:<capability>] [--format=json]", summary: "The questions a squad or business declares for its user (ask, options, default): the orchestrator asks the ones the request does not answer", visibility: "user" },
  { name: "media", target: "harness/scripts/media.ts", category: "dispatch", args: "[--format=json]", summary: "Image, video and speech providers and media tools this machine has, detected offline (key names, MCP servers, programs on PATH)", visibility: "user" },
  { name: "models", target: "harness/scripts/models.ts", category: "dispatch", args: "[<runtime>] [--all] [--format=json]", summary: "The models of each runtime here, best placed first: what each reads and writes, its places in the public rankings, and what the runtime makes. Answers at once, from a file kept ready", visibility: "user" },
  { name: "look", target: "harness/scripts/look.ts", category: "dispatch", args: "<page.html|video|sound|http://localhost:...>...", summary: "Pictures of a page you made, whole, on a computer and a phone, or of the scenes of a video, and what a program measures on it or on a sound. No model is called", visibility: "user" },
  { name: "revise", target: "harness/scripts/revise.ts", category: "dispatch", args: '<project>|--last [<target>] "<change>" [--seat <member>] [--model <id>] [--skill <spec>]', summary: "Apply a change keeping the same runtime session (a fresh seeded one when none can continue)", visibility: "user" },
  { name: "versions", aliases: ["version-history"], target: "harness/scripts/versions.ts", category: "dispatch", args: "<project> [restore <n>] [--worker <slug>] [--json]", summary: "The delivery as it was before each correction: what each one changed, and going back to a version", visibility: "user" },
  { name: "work", target: "harness/scripts/work.ts", category: "dispatch", args: "judge <work> [--look text|visual|full] [--request-file <f>] [--drop <part>] [--detach] | status <work> [--json]", summary: "A work done in several dispatches (--part-of <work>): judged once, whole, when every part is ready; each problem goes back to the session that made it", visibility: "user" },
  { name: "ask", target: "harness/scripts/ask.ts", category: "dispatch", args: '<clone> "<question>" [--answer]', summary: "Ask one mind-clone: --answer has it answer here, without it the prompt goes to a file", visibility: "user" },
  { name: "ask-person", target: "harness/scripts/ask-person.ts", category: "dispatch", args: '"<question>" --default "<answer>" [--option "<choice>"]... | --wait-for <id>', summary: "Inside a run someone follows: hand one decision to the person and wait for the answer (the default after orchestrator.question_timeout_min)", visibility: "dev" },
  { name: "seat", target: "harness/scripts/seat.ts", category: "dispatch", args: "plan <slug> [<slug>...] | <slug> | done", summary: "Inside a run: the worker says which seat of its business or agent of its squad it works as now, for whoever follows the run", visibility: "dev" },
  { name: "exec", target: "harness/scripts/exec.ts", category: "dispatch", args: '[--runtime=<rt>] [--work] [--session=<id>] [--piece=<name>] [--detach] "<prompt>" | --calls [<project>] [--json]', summary: "The runtime as itself: one prompt, its answer, no persona and no gate; --work lets it make files here. Inside a running business or squad, a piece of its work, within the work's quota; --calls lists them", visibility: "user" },
  { name: "muse-app", target: "harness/scripts/muse-app.ts", category: "dispatch", args: '"<request>" [--out <folder>] [--timeout <s>] [--detach]', summary: "Only when the person asks for the Muse app: opens the request on muse.ai for them to send and approve, then waits for the file it saves here", visibility: "user" },
  { name: "build-catalog", target: "harness/scripts/build-catalog.ts", category: "dev", args: "[--stdout]", summary: "Rebuild the survey catalog (slug + full description)", visibility: "dev" },
  { name: "eval-recall", target: "harness/scripts/eval-recall.ts", category: "observability", args: "[--corpus <f>] [--exclude-named] [--misses]", summary: "Does the shortlist contain the entity that actually delivered?", visibility: "user" },
  { name: "mine-briefs", target: "harness/scripts/mine-real-briefs.ts", category: "observability", args: "[--write] [--all] [--out <file>]", summary: "Build a routing eval corpus from dispatches that already ran", visibility: "user" },
  { name: "launch", target: "harness/scripts/launch.ts", category: "dispatch", args: "<name> [--pillars=...]", summary: "Scaffold a multi-pillar 360 launch", visibility: "user" },
  { name: "clean", aliases: ["clean-project", "purge"], target: "harness/scripts/clean-project.ts", category: "dispatch", args: "<project> [--hard] [--force] [--dry-run]", summary: "Remove a project scaffold (trash by default) and close its open runs", visibility: "user" },
  { name: "tidy", target: "harness/scripts/tidy.ts", category: "qol", args: "[--dry-run] [--days <n>] [--format=json]", summary: "Remove the engine's own backups, trash, old skills copies and search cache older than 30 days, keeping the newest of each; never deliverables, models, logs or the library", visibility: "user" },
  { name: "job", aliases: ["jobs"], target: "harness/scripts/job.ts", category: "dispatch", args: "status <id> | wait <id> [--timeout <s>] | cancel <id> | list | tell <id> \"<change>\" [--brief-file <f>]", summary: "The dispatches of this computer by job id: `nrv dispatch … --detach` starts one, `wait` returns within 540 s (exit 124: still running), `tell` gives the work under way a change it reads at its next step", visibility: "user" },
  { name: "skill", aliases: ["skills"], target: "harness/scripts/skill.ts", category: "dispatch", args: 'list | show <id> | add <source> [--skill <name>] | release <id> | remove <id> | search "<keywords>"', summary: "The Agent Skills catalog: skills a dispatch brings on demand and its worker reads by path, never installed in a runtime", visibility: "user" },
  { name: "schedule", aliases: ["schedules"], target: "harness/scripts/schedule.ts", category: "dispatch", args: 'add --at|--in|--every|--cron <when> --squad|--business|--auto|--bot <who> --brief|--task "<text>" | list | show | edit | pause | resume | remove | run <id>', summary: "Work that starts at a set time or again and again (local time), with no app open: the computer's own timer runs `nrv schedule tick` every minute", visibility: "user" },
  { name: "mcp", target: "harness/scripts/mcp.ts", category: "dispatch", args: "[register [--host claude|codex|hermes|muse|all] [--dry-run]]", summary: "The engine as an MCP server on stdio for any agent host (find, dispatch as a job, job_wait, job_tell, revise, lessons, team_cost); register writes it into the hosts installed here", visibility: "user" },
  { name: "cloud", target: "harness/scripts/cloud.ts", category: "dispatch", args: "open --address <https://…> | add <muse|grok|chatgpt|claude|other> --project <folder> [--daily <n>] [--ask] | set | key | remove | status | check | pending | approve | refuse | log | close", summary: "A door for agents that run in the cloud (Muse, Grok, ChatGPT, Claude) to hand work to the Nirvana-OS of this server: an HTTPS address of yours, a key per agent, only the projects you name", visibility: "user" },
  { name: "hosts", aliases: ["host"], target: "harness/scripts/hosts.ts", category: "libraries", args: "[list | add <hermes|openclaw> | remove <hermes|openclaw>]", summary: "Nirvana in the personal agents on this computer (Hermes Agent, OpenClaw): which have it, add it to one, take it out again", visibility: "user" },
  { name: "run-track", target: "harness/scripts/run-track.ts", category: "dispatch", args: "open|beat|close|stop|list|status|wait ...", summary: "Ledger door for agent-orchestrated runs — so nothing is ever forgotten", visibility: "user" },
  { name: "multi-target", aliases: ["mt"], target: "harness/scripts/multi-target.ts", category: "dispatch", args: "plan|run|status <plan.json>", summary: "Multi-target engine by plan file: plan compiles the waves, run executes them over the Run Kernel (opt-in), status reads the projection", visibility: "user" },
  { name: "supervisor", target: "harness/scripts/supervisor.ts", category: "dispatch", args: "sweep|status [--follow]|watch", summary: "Dispatch-ledger supervisor: what's running and what it's doing, resume/re-dispatch stalled runs (never-stall)", visibility: "user" },

  // distribution
  { name: "pack", target: "harness/scripts/pack.ts", category: "distribution", args: "create|inspect|publish", summary: "Bundle / inspect / publish an asset pack", visibility: "dev" },

  // quality of life
  { name: "audit-view", aliases: ["audit"], target: "harness/scripts/audit-view.ts", category: "qol", args: "<project>", summary: "Chronological viewer of a project's audit chain", visibility: "user" },
  { name: "seal", target: "harness/scripts/seal.ts", category: "qol", args: "check <project> | check --dir <outputs folder>", summary: "Is a delivery still what the gate approved? Compares the files with the hashes sealed at delivery", visibility: "user" },
  { name: "performance", aliases: ["perf"], target: "harness/scripts/performance.ts", category: "qol", args: "[<business|squad> <slug>] [--days N] [--json]", summary: "How each business and squad has been doing: outcomes, first-pass gate rate, corrections, time, cost and the findings that keep failing", visibility: "user" },
  { name: "search", target: "harness/scripts/search.ts", category: "qol", args: '"<query>"', summary: "Search your libraries for candidates to read", visibility: "user" },
  { name: "find", target: "harness/scripts/find.ts", category: "qol", args: '"<request>"', summary: "Shortlist the businesses and squads (with capability ids) that fit a request, no model call; you read them and decide", visibility: "user" },
  { name: "export", target: "harness/scripts/export.ts", category: "qol", args: "<project>", summary: "Bundle a project's outputs (.zip/.tgz)", visibility: "user" },

  // project
  { name: "init", aliases: ["init-project"], target: "_shared/scripts/init-project.ts", category: "project", args: "<dir> [--copy|--scope=project] [--blueprint <slug>[@<version>]] [--verbose]", summary: "Create a new Nirvana project; --blueprint makes it from a blueprint of the library", visibility: "user" },
  { name: "resume", aliases: ["resume-project"], target: "_shared/scripts/resume-project.ts", category: "project", args: "<project>", summary: "Resume an incomplete project", visibility: "user" },

  // libraries
  { name: "list-squads", aliases: ["squads-list"], target: "squads/scripts/list-squads.ts", category: "libraries", summary: "List squads in your library", visibility: "user" },
  { name: "list-businesses", aliases: ["businesses-list"], target: "businesses/scripts/list-businesses.ts", category: "libraries", summary: "List businesses in your library", visibility: "user" },
  { name: "list-clones", aliases: ["clones-list", "list-mind-clones", "mind-clones"], target: "_shared/scripts/list-clones.ts", category: "libraries", summary: "List mind-clones in your DNA library", visibility: "user" },
  { name: "inspect-clone", aliases: ["clone-inspect", "inspect-mind-clone"], target: "_shared/scripts/inspect-clone.ts", category: "libraries", args: "<slug>", summary: "Inspect a single mind-clone", visibility: "user" },
  { name: "find-clone", aliases: ["clone-find", "find-mind-clone"], target: "_shared/scripts/find-clone.ts", category: "libraries", args: '"<query>"', summary: "Find a mind-clone by query", visibility: "user" },
  { name: "team", aliases: ["teams"], target: "harness/scripts/team.ts", category: "libraries", args: 'candidates "<request>" | init <slug> | sync [--host <h>] | status | cost [<project>] | finish [<project>] | remove | flow <squad>  [--team <slug> | --dir <folder>]', summary: "A team of agents built from the library, for a host that shows each one working (OpenBot, Hermes Bot Mode, Orca bots) or loads agents per project (Claude Code)", visibility: "user" },
  { name: "bot", aliases: ["bots"], target: "harness/scripts/bot.ts", category: "libraries", args: 'list | ask "<agent>" "<task>" [--out <dir>] [--host <h>] | status <deliveryId>', summary: "Hand a part of the work to an agent the person keeps in OpenBot, or to a Bot of Hermes Agent", visibility: "user" },
  { name: "blueprint", aliases: ["blueprints"], target: "harness/scripts/blueprint.ts", category: "libraries", args: "new|validate|install|list|show|release|export|remove <slug> ... | status|update|check <project>", summary: "Blueprints, the plants projects are born from (nrv init --blueprint): rules for agents, method, scripts and folders of one kind of work, with versions that reach the projects already born", visibility: "user" },
  { name: "service", aliases: ["services"], target: "harness/scripts/service.ts", category: "libraries", args: 'list | find ["<what you need>"] [--service <id>] | call <service> <tool> [--args \'<JSON>\'] [--out <dir>]', summary: "Use an outside service the app that started the work lends this run: a voice, an image, a video, a search", visibility: "user" },
  { name: "browser", custom: true, category: "libraries", args: "connect | status | <playwright-cli command> [args]", summary: "The web browser every worker has, through Playwright CLI: the Chrome the person has open when it lets programs in, else a Chrome profile kept for Nirvana-OS", visibility: "user" },
  { name: "computer", custom: true, category: "libraries", args: "setup | status | call <tool> [--args '<JSON>'] | <open-computer-use command> [args]", summary: "The person's desktop apps for a worker, through Open Computer Use: see a window, click, type, press keys, scroll", visibility: "user" },
  { name: "tools", custom: true, category: "libraries", args: "status | install [--json]", summary: "Install the browser and computer tools at the versions this engine pins, or show which are ready", visibility: "user" },

  // license
  { name: "license", aliases: ["verify-license", "whoami"], target: "_shared/scripts/license.ts", category: "license", args: "[status|check|install [<path>]|activate] [--pack <slug>]", summary: "Show your copy's provenance, install a PROVENANCE.json, activate (offline-safe)", visibility: "user" },

  // advanced / dev
  { name: "install-content", target: "_shared/scripts/install-content.ts", category: "dev", args: "<dir> --slug <slug>", summary: "Overlay a content pack onto the engine (used by a pack's setup.ts)", visibility: "dev" },
  { name: "use-businesses", aliases: ["business", "businesses"], target: "harness/scripts/route.ts", category: "dev", summary: "Route forcing business-first preference", visibility: "dev" },
  { name: "use-squads", aliases: ["squad", "squads"], target: "harness/scripts/route.ts", category: "dev", summary: "Route forcing squad-first preference", visibility: "dev" },
  { name: "watch", aliases: ["tail"], target: "harness/scripts/watch.ts", category: "dev", summary: "Tail audit events live in the terminal", visibility: "dev" },
  { name: "watch-fs", aliases: ["fswatch"], target: "harness/scripts/watch-fs.ts", category: "dev", summary: "Filesystem-evidence audit daemon (defense-in-depth)", visibility: "dev" },
  { name: "baseline", target: "harness/scripts/baseline.ts", category: "dev", summary: "Snapshot system KPIs from the audit log", visibility: "dev" },
  { name: "improver", target: "harness/scripts/improver.ts", category: "dev", summary: "Meta-Nirvana: mine the audit log, propose improvements", visibility: "dev" },
  { name: "embeddings", aliases: ["embedder"], target: "harness/scripts/embeddings.ts", category: "dev", args: "<status|enable|disable|reindex>", summary: "Optional neural dense arm for the router (NO_MATCH fallback, suggestion-only)", visibility: "dev" },
  { name: "gate", custom: true, category: "dev", summary: "Quality gate (voice-fidelity)", visibility: "dev" },
  { name: "guard", target: "harness/scripts/guard.ts", category: "dev", args: "tick|status --project <dir> [--action <sig>]", summary: "Loop-guard tick — circuit breaker for the maestro loop; status reads it without recording", visibility: "dev" },
  { name: "fix-squad", aliases: ["doctor-squad"], target: "squads/scripts/fix-squad.ts", category: "libraries", args: "<slug|path> [--apply]", summary: "Diagnose and auto-fix a squad", visibility: "user" },
  { name: "migrate", aliases: ["migrate-squad"], target: "squads/scripts/migrate-squad.ts", category: "libraries", args: "<slug|path> --to 6 [--apply] [--all] [--map-refs] [--rollback <ts>]", summary: "Convert a squad to Squad Protocol 6.0: canonical workflow documents, extension-less refs, acceptance from success_indicators (dry-run by default; backup, report, rollback)", visibility: "user" },
  { name: "changes", aliases: ["surface"], target: "_shared/scripts/nirvana-changes.ts", category: "libraries", args: "<gen|diff|show|pending|ack> ...", summary: "Artifact contract surface (gen/diff/pending/ack)", visibility: "user" },
  { name: "memory", aliases: ["mem"], target: "harness/scripts/memory.ts", category: "qol", args: "<add|list|supersede|gc> ...", summary: "Temporal cross-session memory (supersede-never-delete); `gc` runs TTL eviction + dedup", visibility: "user" },
  { name: "lessons", aliases: ["lesson"], target: "harness/scripts/lessons.ts", category: "qol", args: "digest | list [--status <s>] [--corrections] | accept <id> [--rule \"<text>\"] | reject <id> | forget <id>", summary: "The rules that repeat in your corrections: digest looks for them with one model call, an accepted one goes with the next works; kept only on this computer", visibility: "user" },
  { name: "activate", aliases: ["activate-squad", "squad-activate"], target: "harness/scripts/activate.ts", category: "libraries", args: "<slug>|--all [--dry-run] [--confirm-heavy] [--only-declared]", summary: "Install what a squad's dependencies.yaml declares (--all walks the library)", visibility: "user" },
  { name: "serve", aliases: ["api", "server"], target: "harness/scripts/serve.ts", category: "dev", args: "[start|keygen|keys] [--port N] [--host H] [--max-concurrent N]", summary: "HTTP API: sessions, briefs, runs, artifacts (local by default)", visibility: "user" },
  { name: "graph", aliases: ["entity-graph"], target: "harness/scripts/graph.ts", category: "dev", args: "<closure|order|check> [--business <slug>] [--pack <dir>] [--strict] [--json]", summary: "Typed dependency graph: entity closure for a business, install order, integrity check", visibility: "dev" },
  { name: "validate-chain", aliases: ["chain-validate", "chain"], target: "harness/scripts/validate-chain.ts", category: "dev", args: "<project> [--strict|--all]", summary: "Audit-chain integrity check", visibility: "dev" },
  { name: "validate-trace", aliases: ["trace-validate"], target: "harness/scripts/validate-trace.ts", category: "dev", summary: "Validate a single audit trace", visibility: "dev" },
  { name: "validate-mind-clones", aliases: ["mc-validate"], target: "_shared/scripts/validate-mind-clones.ts", category: "dev", summary: "Audit the mind-clone library (alias of validate mind-clone --all; legacy JSON keys kept)", visibility: "dev" },
  { name: "pack-manifest", aliases: ["gen-pack-manifest"], target: "_shared/scripts/gen-pack-manifest.ts", category: "dev", summary: "Generate a pack manifest", visibility: "dev" },
  { name: "validate-starter", aliases: ["starter-validate"], custom: true, category: "dev", summary: "Dev-only: validate a starter/content pack (needs the packs repo)", visibility: "dev" },
];

/** What `nrv` alone prints: the few commands a person starts with, and where the rest are. */
export interface LibraryCounts { businesses: number; squads: number; mindClones: number }

/** The line under the title: what the library holds, or that it is empty and the work still runs. */
export function libraryLine(counts: LibraryCounts): string {
  if (!counts.businesses && !counts.squads && !counts.mindClones)
    return "Your library is empty: work still runs, on the generalist (agent-x); packs from squads.sh fill it.";
  const of = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return `Your library: ${of(counts.businesses, "business", "businesses")} · ${of(counts.squads, "squad", "squads")} · ${of(counts.mindClones, "mind-clone", "mind-clones")}`;
}

export function renderStart(counts?: LibraryCounts | null): string {
  return [
    "nrv — Nirvana-OS",
    ...(counts ? [libraryLine(counts)] : []),
    "",
    "START HERE",
    "  nrv doctor                     Check that everything is set up",
    "  nrv list-businesses            The companies you have (list-squads, list-clones for squads and mind-clones)",
    "  nrv list-squads video          Only the ones whose name or description has the words (--short: only the names)",
    '  nrv find "<what you need>"     Who in your library fits a request',
    '  nrv dispatch --auto "<request>" --exec   Have the work done, start to finish',
    "  nrv status                     What is running, what waits for you, what ended lately",
    "  nrv glance                     The cockpit, in your browser",
    "  nrv config list                How Nirvana is set up",
    "",
    "Every command: nrv help  ·  one command's options: nrv <command> --help",
  ].join("\n");
}

/** The commands a mistyped name most likely meant: one or two letters off, or a name it starts. Best first. */
export function suggestCommands(typed: string, limit = 4): string[] {
  const word = typed.trim().toLowerCase();
  if (!word || word.startsWith("-")) return [];
  const names = COMMANDS.filter((c) => c.visibility === "user").flatMap((c) => [c.name, ...(c.aliases ?? []).filter((a) => !a.startsWith("-"))]);
  return closestWords(word, names, limit);
}

/** Render the full `nrv` help text from the table. The one help source. */
export function renderHelp(): string {
  const lines: string[] = [];
  lines.push("nrv — Nirvana harness master command", "", "USAGE", "  nrv <subcommand> [args]", "");
  const pad = (s: string) => (s.length >= 30 ? s + " " : s.padEnd(30));
  for (const cat of CATEGORY_ORDER) {
    const cmds = COMMANDS.filter((c) => c.category === cat && c.visibility !== "dev" || (cat === "dev" && c.visibility === "dev"));
    // dev category: list compactly; others: full lines
    const inCat = COMMANDS.filter((c) => c.category === cat && !META_NAMES.has(c.name) && (cat === "dev" ? true : c.visibility === "user"));
    if (inCat.length === 0) continue;
    lines.push(CATEGORY_TITLE[cat] || cat.toUpperCase());
    if (cat === "dev") {
      const names = inCat.map((c) => c.name).join(" · ");
      lines.push("  " + names, "  These still work; run `nrv <cmd> --help` for details.");
    } else {
      for (const c of inCat) {
        const left = `  ${c.name}${c.args ? " " + c.args : ""}`;
        lines.push(`${pad(left)} ${c.summary}`);
      }
    }
    lines.push("");
  }
  lines.push("For each subcommand, pass --help to see its full options.");
  return lines.join("\n");
}
