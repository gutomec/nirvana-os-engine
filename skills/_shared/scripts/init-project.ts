#!/usr/bin/env bun
/**
 * init-project.ts — Materialize a Nirvana project skeleton in <target_dir>.
 *
 * Creates:
 *   <target>/.nirvana/project.yaml (identity, scope, orchestration mode)
 *   <target>/.env.example (environment reference; no .env is created)
 *   <target>/.gitignore
 *   <target>/AGENTS.md (universal agent contract; also in CLAUDE.md or GEMINI.md
 *     when the project already has one)
 *   <target>/.agents/skills/        (canonical, source-of-truth)
 *   <target>/.claude/skills        → symlink → ../.agents/skills
 *   <target>/.continue/skills      → symlink → ../.agents/skills
 *   <target>/.windsurf/skills      → symlink → ../.agents/skills
 *   <target>/.goose/skills         → symlink → ../.agents/skills
 *   <target>/.kilocode/skills      → symlink → ../.agents/skills
 *   <target>/.roo/skills           → symlink → ../.agents/skills
 *   <target>/.openhands/skills     → symlink → ../.agents/skills
 *   <target>/.qwen/skills          → symlink → ../.agents/skills
 *   <target>/.aider-desk/skills    → symlink → ../.agents/skills
 *   <target>/.nirvana/{squads,businesses,mind-clones}/
 *
 * Universal agents (Antigravity, Codex, Cursor, Copilot, OpenCode, Cline,
 * Replit, Warp, Amp, Deep Agents, Firebender, Dexto, Kimi CLI)
 * already read from .agents/skills directly — no symlink needed.
 *
 * Usage:
 *   bun init-project.ts <target_dir>
 *   bun init-project.ts <target_dir> --scope=project
 *   bun init-project.ts <target_dir> --link    (re-link skill symlinks only)
 *   bun init-project.ts <target_dir> --copy    (copy files instead of symlink)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { parseArgs, EXIT, log, paths } from "../lib/bun-helpers.ts";
import { ProjectService, type Project } from "../../harness/lib/control-plane/project-service.ts";
import { globalStoreDir, isInvalidProjectRoot } from "../lib/project-root.js";
import { openclawAgentFor, openclawBindCommand } from "../lib/openclaw.ts";
import { detectOrca, orcaHostActive, orcaRegisterProject, orcaSetWorkspace, orcaStatus, resolveOrcaExecutable } from "../lib/orca.ts";
import { ensureOrcaSetupScript, ensureOrcaWorkspace, orcaAutoSetup, orcaBotAt, BOT_TOPIC_FILE } from "../lib/orca-bots.ts";
import { openMausBotAt, openMausBotAutoSetup, OMB_TOPIC_FILE } from "../lib/openmausbot.ts";
import { openBotAgentAt, openBotAutoSetup, openBotInstructionFile } from "../lib/openbot.ts";
import { resolveSetting } from "../lib/settings.ts";
import { ensureClaudeDenyRules } from "../lib/claude-deny-rules.ts";
import { writeProjectContract, type OrchestrationMode } from "../lib/project-contract.ts";
import { contractFilesIn } from "../lib/runtime-dirs.ts";
import { applyBlueprint, prepareBlueprintInit, type BlueprintSource } from "../lib/blueprint.ts";

const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));

const TEMPLATE_DIR = path.join(SKILLS_ROOT, "_shared", "templates", "project-skeleton");

// skills.sh truth table: agents that need their own dir (will symlink to .agents/skills)
const PER_AGENT_SYMLINKS: Array<{ name: string; rel: string }> = [
  { name: "claude-code",   rel: ".claude/skills" },
  { name: "continue",      rel: ".continue/skills" },
  { name: "windsurf",      rel: ".windsurf/skills" },
  { name: "goose",         rel: ".goose/skills" },
  { name: "kilo",          rel: ".kilocode/skills" },
  { name: "roo",           rel: ".roo/skills" },
  { name: "openhands",     rel: ".openhands/skills" },
  { name: "qwen",          rel: ".qwen/skills" },
  { name: "aider-desk",    rel: ".aider-desk/skills" },
  { name: "kiro",          rel: ".kiro/skills" },
  { name: "junie",         rel: ".junie/skills" },
  { name: "augment",       rel: ".augment/skills" },
  { name: "trae",          rel: ".trae/skills" },
  { name: "rovodev",       rel: ".rovodev/skills" },
  { name: "zencoder",      rel: ".zencoder/skills" },
  { name: "neovate",       rel: ".neovate/skills" },
  { name: "pochi",         rel: ".pochi/skills" },
  { name: "mux",           rel: ".mux/skills" },
  { name: "kode",          rel: ".kode/skills" },
  { name: "qoder",         rel: ".qoder/skills" },
  { name: "codestudio",    rel: ".codestudio/skills" },
  { name: "codebuddy",     rel: ".codebuddy/skills" },
  { name: "codemaker",     rel: ".codemaker/skills" },
  { name: "command-code",  rel: ".commandcode/skills" },
  { name: "devin",         rel: ".devin/skills" },
  { name: "droid",         rel: ".factory/skills" },
  { name: "iflow-cli",     rel: ".iflow/skills" },
  { name: "mcpjam",        rel: ".mcpjam/skills" },
  { name: "openhands",     rel: ".openhands/skills" },
  { name: "mistral-vibe",  rel: ".vibe/skills" },
  { name: "tabnine-cli",   rel: ".tabnine/agent/skills" },
  { name: "cortex",        rel: ".cortex/skills" },
  { name: "crush",         rel: ".crush/skills" },
  { name: "pi",            rel: ".pi/skills" },
  { name: "bob",           rel: ".bob/skills" },
  { name: "adal",          rel: ".adal/skills" },
  { name: "codearts-agent", rel: ".codeartsdoer/skills" },
  // Hermes discovers `<git root>/.hermes/skills` and `.agents/skills` only for a
  // project its owner listed in `skills.trusted_project_dirs` (0.20.5, 0.23.4);
  // otherwise HOME-global + external_dirs only. This dir is created for
  // portability/`--copy` deliveries; the `nrv-hermes` wrapper points Hermes at it
  // (or at .agents/skills) per session, trusted or not. See bin/nrv-hermes.
  { name: "hermes",        rel: ".hermes/skills" },
];

// Universal agents: read directly from .agents/skills, no symlink needed
const UNIVERSAL_AGENTS = [
  "antigravity", "codex", "cursor", "github-copilot", "opencode",
  "cline", "replit", "warp", "amp", "deepagents",
  "firebender", "dexto", "kimi-cli", "universal",
];

function ensureDir(p: string) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

function copyFile(src: string, dst: string, overwrite = false) {
  if (!fs.existsSync(src)) {
    log.warn(`template missing, skipped: ${src}`);
    return false;
  }
  if (!overwrite && fs.existsSync(dst)) {
    log.warn(`exists, kept: ${dst}`);
    return false;
  }
  ensureDir(path.dirname(dst));
  fs.copyFileSync(src, dst);
  log.ok(`wrote ${dst}`);
  return true;
}

const LEGACY_SCOPE_LINE = /^NIRVANA_SCOPE=\s*["']?(global|project|merge)["']?\s*$/m;

/** The NIRVANA_SCOPE a project's .env declares (the pre-manifest home of the scope), or null. */
function readLegacyEnvScope(target: string): "global" | "project" | "merge" | null {
  try { return (LEGACY_SCOPE_LINE.exec(fs.readFileSync(path.join(target, ".env"), "utf8"))?.[1] ?? null) as "global" | "project" | "merge" | null; }
  catch { return null; }
}

/** A scope the .env really chose: the default there came with the file. */
const chosenInEnv = (scope: ReturnType<typeof readLegacyEnvScope>) => (scope === "global" ? null : scope);

/** Like readLegacyEnvScope, and removes the line: the manifest holds the scope from now on. */
function takeLegacyEnvScope(target: string): "global" | "project" | "merge" | null {
  const value = readLegacyEnvScope(target);
  if (!value) return null;
  const envPath = path.join(target, ".env");
  fs.writeFileSync(envPath, fs.readFileSync(envPath, "utf8").replace(/^NIRVANA_SCOPE=.*\n?/m, ""), "utf8");
  return value;
}

/**
 * Copies a tree WITHOUT following symlinks.
 *
 * lstatSync (not statSync): the skills tree has a `node_modules` symlink
 * inside EACH skill pointing at ~/.nirvana/node_modules. Following them,
 * the copy materialized hundreds of MB per skill and entered infinite recursion
 * on the `node_modules/.bin/*` cycles (ELOOP / stack overflow), leaving the
 * project half done. `node_modules` is left out at ANY depth
 * (not just the top): the embedded tree wires itself with `bun install` on first
 * use. The remaining symlinks are recreated as symlinks, never expanded.
 */
function copyTree(src: string, dst: string) {
  ensureDir(dst);
  for (const name of fs.readdirSync(src)) {
    if (name === "node_modules") continue;
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(s);
      try { fs.symlinkSync(target, d); }
      catch (e: any) { if (e?.code !== "EEXIST") throw e; }
    } else if (st.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

function makeSymlink(linkPath: string, targetRel: string) {
  ensureDir(path.dirname(linkPath));
  if (fs.existsSync(linkPath) || fs.lstatSync(linkPath, { throwIfNoEntry: false } as any)) {
    try {
      const cur = fs.readlinkSync(linkPath);
      if (cur === targetRel) { log.info(`symlink ok: ${linkPath} → ${targetRel}`); return; }
    } catch {}
    fs.rmSync(linkPath, { recursive: true, force: true });
  }
  try {
    // Windows: junction (asks for no Developer Mode/admin), but requires an ABSOLUTE target.
    if (process.platform === "win32") {
      fs.symlinkSync(path.resolve(path.dirname(linkPath), targetRel), linkPath, "junction");
    } else {
      fs.symlinkSync(targetRel, linkPath, "dir");
    }
    log.ok(`symlink: ${linkPath} → ${targetRel}`);
  } catch (e: any) {
    log.warn(`symlink failed (${e.code}); falling back to copy: ${linkPath}`);
    const abs = path.resolve(path.dirname(linkPath), targetRel);
    if (fs.existsSync(abs)) copyTree(abs, linkPath);
  }
}

function relSymlinkTarget(linkAbs: string, canonicalAbs: string): string {
  return path.relative(path.dirname(linkAbs), canonicalAbs);
}

function printHelp() {
  console.log(`init-project — scaffold a new Nirvana project

USAGE
  bun init-project.ts <target_dir>                    create project at <target_dir>
  bun init-project.ts <target_dir> --scope=project    scope in .nirvana/project.yaml: only the project's entities
  bun init-project.ts <target_dir> --scope=merge      scope in .nirvana/project.yaml: project entities over the global ones
  bun init-project.ts <target_dir> --orchestrators=on-demand  default: agents work as usual and use Nirvana only
                                   when the request names it, asks for a business, squad or
                                   mind-clone, or asks for another runtime
  bun init-project.ts <target_dir> --orchestrators=always     Nirvana is the default orchestrator for every artifact
                                   Without --scope or --orchestrators the project follows what you
                                   chose for every project: nrv config set library.scope <mode> --global,
                                   nrv config set orchestrator.mode <mode> --global
  bun init-project.ts <target_dir> --with-skills      symlink .agents/skills → ~/.nirvana/skills
  bun init-project.ts <target_dir> --copy             embed a snapshot of all skills (portable)
  bun init-project.ts <target_dir> --link             re-run skill linking (no-op without --with-skills)
  bun init-project.ts [target_dir] --adopt            make an existing folder a project: writes ONLY
                                   .nirvana/project.yaml (default: the current directory; idempotent)
  bun init-project.ts <target_dir> --force            overwrite existing files
  bun init-project.ts <target_dir> --blueprint <slug>[@<version>]
                                   a new project born from a blueprint of the library
                                   (nrv blueprint list): its requirements are checked
                                   first, then its files are copied; nothing of it runs
  bun init-project.ts -h | --help                     this message

CREATES (default — minimal)
  <target>/.nirvana/project.yaml identity, scope (global | project | merge), orchestration mode
  <target>/.env.example          environment reference: copy into .env only what you need
  <target>/.gitignore            sensible defaults
  <target>/README.md             quickstart pointer
  <target>/AGENTS.md             universal agent contract, read by every runtime
                                 (an existing CLAUDE.md or GEMINI.md gets the same note;
                                 Claude Code reads a CLAUDE.md in place of AGENTS.md)
  <target>/.nirvana/             squads/ businesses/ mind-clones/

  Note: by default the project does NOT create .agents/skills/ or per-agent
  symlinks. Every modern agent runtime (Cursor, Codex, OpenCode,
  Cline, Warp, …) reads from your HOME (~/.agents/skills which links to
  ~/.nirvana/skills), so duplicating in the project would only trigger
  "skill conflict" warnings.

ADDITIONALLY CREATED with --with-skills (HOME-linked, dev-friendly)
  <target>/.agents/skills        symlink → ~/.nirvana/skills
  <target>/.claude/skills        symlink → ../.agents/skills (40+ agent runtimes)
  …                              every per-agent dir under <target>/

ADDITIONALLY CREATED with --copy (portable, recipient-friendly)
  <target>/.agents/skills/       full snapshot of ~/.nirvana/skills (committable)
  <target>/.claude/skills        symlink → ../.agents/skills
  …                              every per-agent dir copied locally

NEXT STEPS (after init)
  cd <target>
  nrv config list                                       # settings and where they come from
  nrv index                                             # if scope=project, index the local entities
  nrv glance                                            # see your project in the cockpit

WHEN TO USE EACH MODE
  default        → developing on your own machine; HOME has ~/.nirvana/skills
  --with-skills  → multiple users on the same machine sharing the same HOME
                   skills (rare); makes the project explicit about what it
                   reads. Equivalent functionally to default for a single user.
  --copy         → delivering the project to a client / another machine that
                   may NOT have ~/.nirvana/skills. Snapshot is self-contained
                   and survives moves; trade-off: ~100 MB extra disk per project
                   and manual re-sync to pick up upstream skill updates.

EXAMPLES
  bun init-project.ts ~/projects/foguero                  # default, your own dev box
  bun init-project.ts ~/projects/foguero --scope=project  # isolated squads/businesses
  bun init-project.ts ~/projects/cliente-x --copy         # portable delivery
`);
}

async function main() {
  const { positional, flags } = parseArgs();

  if (flags.h || flags.help) {
    printHelp();
    process.exit(EXIT.OK);
  }

  // --blueprint <slug>[@<version>]: the project is born from a blueprint of
  // the library. It makes a NEW project, so it never goes with --adopt or --link.
  const blueprintSpec = flags.blueprint;
  if (blueprintSpec !== undefined && (typeof blueprintSpec !== "string" || !blueprintSpec.trim())) {
    log.fail("--blueprint needs <slug>[@<version>] (nrv blueprint list shows them)");
    process.exit(EXIT.INVALID_ARGS);
  }
  if (blueprintSpec !== undefined && (flags.adopt || flags.link)) {
    log.fail("--blueprint creates a new project: it does not go with --adopt or --link");
    process.exit(EXIT.INVALID_ARGS);
  }

  // --adopt: a folder that already holds Nirvana work (outputs, logs, a ledger)
  // but was never declared a project. A project is exactly a folder with
  // `.nirvana/project.yaml`, so adoption writes that file and nothing else.
  if (flags.adopt) {
    const dir = path.resolve(positional[0] || process.cwd());
    if (isInvalidProjectRoot(dir)) {
      log.fail(`${dir} cannot be a project (your home, the filesystem root, a shared temp root and the engine's own store never are)`);
      process.exit(EXIT.INVALID_ARGS);
    }
    const projectService = new ProjectService();
    // The manifest outranks a legacy .env scope, so the one in force is carried
    // into it; the .env itself stays untouched, as adoption promises.
    const legacyScope = chosenInEnv(readLegacyEnvScope(dir));
    const plan = projectService.planAdoption({ projectRoot: dir, ...(legacyScope ? { scope: legacyScope } : {}) });
    const project = projectService.adopt({ projectRoot: dir, ...(legacyScope ? { scope: legacyScope } : {}) }, plan.plan_hash);
    log.ok(plan.creates.length
      ? `adopted: wrote ${plan.manifest_path} (${project.project_id}); nothing else was created or changed`
      : `already a Nirvana project: ${plan.manifest_path} (${project.project_id})`);
    process.exit(EXIT.OK);
  }

  if (!positional[0]) {
    console.error("error: <target_dir> is required");
    console.error("hint:  bun init-project.ts --help");
    process.exit(EXIT.INVALID_ARGS);
  }

  const target = path.resolve(positional[0]);
  // An Orca bot's folder is not a project: Orca owns its AGENTS.md and CLAUDE.md
  // ("edits to them are replaced"), and they are the bot. The bot already
  // reaches Nirvana through its memory note, which the engine keeps.
  const botHere = orcaBotAt(target);
  if (botHere) {
    orcaAutoSetup();
    log.fail(`${target} is the home of the Orca bot '${botHere.name ?? botHere.slug}', not a project: nothing was written.`);
    log.info(`The bot already uses Nirvana-OS (memory/${BOT_TOPIC_FILE} in its folder). Dispatch from here as it is: nrv dispatch --auto --exec "<brief>"`);
    process.exit(EXIT.INVALID_ARGS);
  }
  // The same for an OpenMausBot bot's private folders: its memory and its
  // conversations' files, not a project.
  const mausBotHere = openMausBotAt(target);
  if (mausBotHere) {
    openMausBotAutoSetup();
    log.fail(`${target} is a private folder of the OpenMausBot bot '${mausBotHere.name ?? mausBotHere.id}', not a project: nothing was written.`);
    log.info(`The bot already uses Nirvana-OS (memory/${OMB_TOPIC_FILE} in its folder). Dispatch from here as it is: nrv dispatch --auto --exec "<brief>"`);
    process.exit(EXIT.INVALID_ARGS);
  }
  // And an OpenBot agent's workspace: OpenBot owns it, and its instruction file
  // already carries the engine's section.
  const openBotHere = openBotAgentAt(target);
  if (openBotHere) {
    openBotAutoSetup();
    log.fail(`${target} is the workspace of the OpenBot agent ${openBotHere.id}, not a project: nothing was written.`);
    log.info(`The agent already uses Nirvana-OS (a section in ${path.basename(openBotInstructionFile(openBotHere.dir))}). Dispatch from here as it is: nrv dispatch --auto --exec "<brief>"`);
    process.exit(EXIT.INVALID_ARGS);
  }
  const linkOnly = !!flags.link;
  const useCopy = !!flags.copy;
  // Skills materialization is opt-in. By default we do NOT create
  // `<project>/.agents/skills` because every modern agent runtime (Cursor,
  // Codex, etc.) already reads from `~/.agents/skills` (which we link
  // to ~/.nirvana/skills globally). Creating both would cause "skill conflict"
  // warnings — the project would shadow the home library with the same files.
  // Use `--with-skills` (or `--copy`) when you need a portable client delivery
  // that doesn't depend on $HOME.
  const withSkills = !!flags["with-skills"] || useCopy;
  const scope = (flags["scope"] as string) || null;
  const force = !!flags.force;
  const askedMode = (flags["orchestrators"] as string) || null;
  if (askedMode && askedMode !== "always" && askedMode !== "on-demand") {
    log.fail(`--orchestrators must be "always" or "on-demand" (got "${askedMode}")`);
    process.exit(EXIT.INVALID_ARGS);
  }

  if (!fs.existsSync(TEMPLATE_DIR)) {
    log.fail(`Template not found: ${TEMPLATE_DIR}`);
    process.exit(EXIT.FAILURES);
  }

  // A blueprint is checked before anything is created: its release, what it
  // requires (programs on PATH, the engine's version, the library's teams) and
  // a new or empty folder. A miss stops here and names what is missing.
  let blueprint: BlueprintSource | null = null;
  if (typeof blueprintSpec === "string") {
    const prepared = prepareBlueprintInit(blueprintSpec.trim(), target);
    if (!prepared.ok) {
      log.fail(`nothing was created: the blueprint ${blueprintSpec.trim()} cannot start a project at ${target}`);
      for (const p of prepared.problems) log.fail(`  ${p}`);
      process.exit(EXIT.FAILURES);
    }
    blueprint = prepared.source;
  }

  // Each new file is for --verbose: whoever made a project reads that it is ready and what comes next.
  // A change to a file that was already there is always said.
  const say = { ok: log.ok, info: log.info };
  if (!flags.verbose) {
    log.info = () => {};
    log.ok = (msg) => { if (/^(appended|refreshed) /.test(msg)) say.ok(msg); };
  }
  let sees = "";

  log.info(`Initializing Nirvana project at: ${target}`);
  ensureDir(target);
  // The project's own choices: what this command asks for, else what was
  // chosen in it before. With none, it follows every project's.
  let existing: Project | undefined;
  try { existing = new ProjectService().inspect(target).project; } catch { /* another format: refused below, where it is written */ }
  const ownMode = (askedMode ?? (existing?.chosen?.includes("orchestration_mode") ? existing.orchestration_mode : null) ?? null) as "always" | "on-demand" | null;
  const everyMode = resolveSetting("orchestrator.mode", { projectRoot: null }).value;
  const orchestrators = ownMode ?? everyMode;

  if (!linkOnly) {
    copyFile(path.join(TEMPLATE_DIR, ".env.example"), path.join(target, ".env.example"), true);
    copyFile(path.join(TEMPLATE_DIR, ".gitignore"), path.join(target, ".gitignore"), force);
    copyFile(path.join(TEMPLATE_DIR, "README.md"), path.join(target, "README.md"), force);

    // Universal agent contract — materialize as AGENTS.md, which every
    // supported runtime reads (Claude Code since 2.1.277, where no CLAUDE.md
    // is), and in a CLAUDE.md or GEMINI.md the project already keeps. Forces
    // every agent runtime to read the Nirvana invocation contract before
    // touching the project, regardless of skill activation.
    //
    // Two phases per target file:
    //   1. If the file doesn't exist, copy the base template (universal agent
    //      contract: Nirvana protocol, behavioral guidelines, etc.).
    //   2. Always append the writing-contract snippet ONLY if its marker isn't
    //      already present (idempotent). Pre-existing user rules are preserved.
    // How Nirvana behaves in THIS project (--orchestrators, else the project's
    // own choice, else orchestrator.mode, the one for every project). Re-running
    // init switches a project to the mode it is given. A project that got
    // "always" from the old default, which nobody chose there (`ownMode`),
    // follows the one for every project again.
    writeProjectContract(target, orchestrators as OrchestrationMode);

    // Claude Code deny rules for the project's dotenv files: `deny` applies
    // before the folder is trusted, to Read and to the shell alike. A layer,
    // not the guarantee: file ownership and the child-env allowlist are.
    ensureClaudeDenyRules(target);
  }

  // Canonical source-of-truth dir — OPT-IN ONLY.
  //
  // Default behavior (no --with-skills, no --copy): we do NOT create
  // `<project>/.agents/skills`. Every modern agent runtime (Cursor,
  // Codex, OpenCode, Cline, Warp, Antigravity, …) already reads from
  // `~/.agents/skills` (which links to ~/.nirvana/skills globally), so the
  // project would only duplicate the same paths and trigger "skill conflict"
  // warnings.
  //
  // With --with-skills: `.agents/skills/` becomes a symlink to ~/.nirvana/skills
  // (useful when the project will be opened from a path that doesn't share
  // $HOME with the original user).
  //
  // With --copy: snapshot of ~/.nirvana/skills is copied into `.agents/skills/`.
  // Use this for portable client deliveries that should not depend on $HOME.
  //
  // With --link (re-link): only re-runs the symlink/copy step. Skipped entirely
  // if neither --with-skills nor --copy is set.
  const canonical = path.join(target, ".agents", "skills");
  const HOME_SKILLS = SKILLS_ROOT;
  if (!withSkills) {
    log.info(`skipping .agents/skills (default — agents read from ~/.agents/skills globally; pass --with-skills to materialize locally)`);
  } else if (!fs.existsSync(HOME_SKILLS)) {
    log.warn(`global skills dir not found: ${HOME_SKILLS} — creating empty .agents/skills/`);
    ensureDir(path.dirname(canonical));
    ensureDir(canonical);
  } else if (useCopy) {
    ensureDir(path.dirname(canonical));
    if (fs.existsSync(canonical) && force) fs.rmSync(canonical, { recursive: true, force: true });
    if (!fs.existsSync(canonical)) {
      ensureDir(canonical);
      for (const e of fs.readdirSync(HOME_SKILLS)) {
        if (e === "node_modules" || e.startsWith(".")) continue;
        const src = path.join(HOME_SKILLS, e);
        const dst = path.join(canonical, e);
        try {
          const st = fs.lstatSync(src);
          if (st.isDirectory()) copyTree(src, dst);
          else fs.copyFileSync(src, dst);
        } catch (err: any) {
          // Fail-closed: swallowing here left a half-done project exiting 0.
          log.fail(`failed to copy ${src}: ${err.message}`);
          process.exit(EXIT.FAILURES);
        }
      }
      say.ok(`copied skills snapshot: ${HOME_SKILLS} → ${canonical}`);
    } else {
      log.info(`skills dir exists; --force to overwrite: ${canonical}`);
    }
  } else {
    // Default: symlink `.agents/skills` → ~/.nirvana/skills
    // The parent (<target>/.agents) does NOT come from the skeleton — without
    // creating it, symlinkSync fails with ENOENT and needlessly drops to the
    // copy fallback (the real trigger of the broken init with --with-skills).
    ensureDir(path.dirname(canonical));
    let needCreate = true;
    if (fs.existsSync(canonical) || fs.lstatSync(canonical, { throwIfNoEntry: false } as any)) {
      try {
        const cur = fs.readlinkSync(canonical);
        if (path.resolve(path.dirname(canonical), cur) === HOME_SKILLS) {
          needCreate = false;
          log.info(`skills symlink ok: ${canonical} → ${HOME_SKILLS}`);
        }
      } catch {
        // Not a symlink. If empty dir, replace; otherwise warn and keep.
        try {
          const entries = fs.readdirSync(canonical);
          if (entries.length === 0) {
            fs.rmdirSync(canonical);
          } else if (force) {
            fs.rmSync(canonical, { recursive: true, force: true });
          } else {
            log.warn(`existing skills dir is not a symlink and not empty; pass --force to replace: ${canonical}`);
            needCreate = false;
          }
        } catch {}
      }
    }
    if (needCreate) {
      try {
        // Junction on Windows: needs no Developer Mode/admin (target is already absolute).
        fs.symlinkSync(HOME_SKILLS, canonical, process.platform === "win32" ? "junction" : "dir");
        log.ok(`skills symlink: ${canonical} → ${HOME_SKILLS}`);
      } catch (e: any) {
        log.warn(`symlink failed (${e.code}); falling back to copy`);
        ensureDir(canonical);
        for (const e of fs.readdirSync(HOME_SKILLS)) {
          if (e === "node_modules" || e.startsWith(".")) continue;
          const src = path.join(HOME_SKILLS, e);
          const dst = path.join(canonical, e);
          const st = fs.lstatSync(src);
          if (st.isDirectory()) copyTree(src, dst);
          else fs.copyFileSync(src, dst);
        }
      }
    }
  }

  // .nirvana subtree
  for (const sub of ["squads", "businesses", "mind-clones"]) {
    ensureDir(path.join(target, ".nirvana", sub));
  }
  copyFile(path.join(TEMPLATE_DIR, ".nirvana", "README.md"), path.join(target, ".nirvana", "README.md"), force);
  if (!linkOnly) {
    const projectService = new ProjectService();
    // A project created before the manifest kept its scope in .env. The value
    // in force moves into the manifest (an explicit --scope wins) and the line
    // leaves the .env, so the scope lives in one place.
    const legacyScope = takeLegacyEnvScope(target);
    const wanted = (scope || chosenInEnv(legacyScope)) as "global" | "project" | "merge" | null;
    let project = projectService.create({
      projectRoot: target,
      ...(wanted ? { scope: wanted } : {}),
      ...(ownMode ? { orchestrationMode: ownMode } : {}),
    });
    if (wanted && !(project.scope === wanted && project.chosen?.includes("scope"))) project = projectService.setScope(target, wanted);
    const was = project.orchestration_mode ?? orchestrators;
    if (ownMode && !(was === ownMode && project.chosen?.includes("orchestration_mode"))) project = projectService.setOrchestrationMode(target, ownMode);
    // "always" left by the old default, with nobody's choice behind it.
    else if (!ownMode && project.orchestration_mode === "always") project = projectService.setOrchestrationMode(target, null);
    if (was !== orchestrators) {
      say.ok(`orchestration: ${was} → ${orchestrators}` + (orchestrators === "on-demand"
        ? " (agents work as usual and use Nirvana only when the request asks for it; --orchestrators=always restores the old default)"
        : " (Nirvana is the default orchestrator here)"));
    }
    if (legacyScope) say.ok(`moved NIRVANA_SCOPE=${legacyScope} from .env into .nirvana/project.yaml`);
    sees = `scope ${project.scope ?? `${resolveSetting("library.scope", { projectRoot: null }).value}, as every project`}`;
    log.ok(`project manifest: ${path.join(target, ".nirvana", "project.yaml")} (${project.project_id}, ${sees})`);
  }

  // Per-agent symlinks (or copies) — only when withSkills is on.
  // Otherwise we'd create dozens of symlinks pointing to a non-existent
  // `.agents/skills` and waste filesystem entries while triggering
  // skill-conflict warnings for any agent that also reads from $HOME.
  if (withSkills) {
    const seen = new Set<string>();
    for (const a of PER_AGENT_SYMLINKS) {
      if (seen.has(a.rel)) continue;
      seen.add(a.rel);
      const link = path.join(target, a.rel);
      if (useCopy) {
        ensureDir(link);
        copyTree(canonical, link);
        log.ok(`copied: ${link}`);
      } else {
        makeSymlink(link, relSymlinkTarget(link, canonical));
      }
    }
  }

  // The blueprint's files, rules, origin and registration, once the usual init is done.
  if (blueprint) {
    let failure: string | null = null;
    try {
      const n = applyBlueprint(target, blueprint, { register: true });
      say.ok(`blueprint ${blueprint.manifest.slug} ${blueprint.version}: ${n.owned} file(s) of its own and ${n.seed} seed file(s) copied, ${n.data} data folder(s) made empty, its rules added to ${contractFilesIn(target).join(", ")}`);
      say.info(`Nothing of the blueprint ran. Its check runs only when asked: nrv blueprint check ${target}`);
    } catch (e) {
      failure = (e as Error).message;
    } finally {
      blueprint.cleanup();
    }
    if (failure) {
      log.fail(`the blueprint could not be applied: ${failure}`);
      process.exit(EXIT.FAILURES);
    }
  }

  if (withSkills) {
    say.ok(`done. universal agents (${UNIVERSAL_AGENTS.length}) read .agents/skills directly:`);
    log.info(`  ${UNIVERSAL_AGENTS.join(", ")}`);
  } else {
    log.ok(`done. project relies on the user's $HOME skills (~/.nirvana/skills).`);
    log.info(`Pass --with-skills (or --copy) to embed a local copy when the project may be opened from another HOME (deliveries, CI, recipients without ~/.nirvana/skills).`);
  }
  say.ok(`Your project is ready: ${target}`);
  say.info(`Next: open your AI program in this folder and ask, or run here: nrv dispatch --auto --exec "<what you want done>"`);
  if (sees) say.info(`Library: ${sees} (change it with nrv init --scope=<global|project|merge>). Settings: nrv config list. Every file written: --verbose.`);
  // Verify hooks are installed in the user's agent settings.
  try {
    const result = require("node:child_process").spawnSync("bun", [path.join(SKILLS_ROOT, "_shared", "scripts", "install.ts"), "--check"], { windowsHide: true, encoding: "utf8" });
    if (result.status !== 0) {
      log.warn(`Audit hooks are NOT yet wired into your agents. Run: nrv setup`);
      log.info(`(this configures Claude Code and Codex to emit audit events automatically, and Antigravity to load the Nirvana context)`);
    } else {
      log.ok(`Audit hooks active across installed agents — runs auto-track in 'nrv glance'.`);
    }
  } catch { /* check is best-effort */ }
  // The claws. Claude, Codex, Antigravity and Hermes work where they are started, so
  // "open it here" is the whole recipe. OpenClaw works in an agent's workspace,
  // and the way this directory becomes that agent's home is one command — said
  // here, once, because nothing in OpenClaw will ever say it.
  try {
    if (binOnPath("openclaw")) {
      const bound = openclawAgentFor(target);
      if (bound) {
        say.ok(`OpenClaw: agent '${bound.id}' already has this project as its workspace.`);
      } else {
        say.info(`OpenClaw: to make this project an agent's workspace: ${openclawBindCommand(target, path.basename(target))}`);
        log.info(`  AGENTS.md becomes its instructions, and every nrv call logs here. OpenClaw then scaffolds SOUL.md, IDENTITY.md, USER.md and memory/ in the project; memory/ is git-ignored.`);
      }
    }
    if (binOnPath("hermes")) {
      log.info(`Hermes: nrv-hermes from this directory (or hermes chat --in ${target}) — AGENTS.md is injected from cwd and the audit hooks already log here.`);
    }
    // Orca is a host: a project it knows is a workspace with a card that the
    // ledger keeps current. When Orca is on this machine the engine does the
    // whole setup itself: the project carries a setup script, so every worktree
    // Orca creates for it starts as a Nirvana project, and the project is
    // registered as a workspace whenever the app can answer. `host.orca: off`
    // turns all of it off. No command is left for the user to type.
    const orcaExe = resolveOrcaExecutable();
    const orcaHere = detectOrca();
    let orcaOff = false;
    try { orcaOff = resolveSetting("host.orca").value === "off"; } catch { /* default: not off */ }
    if (!orcaOff && (orcaHere || binOnPath(orcaExe))) {
      const resolvedTarget = fs.realpathSync(target);
      if (ensureOrcaSetupScript(resolvedTarget) === "written") log.ok("Orca: wrote orca.yaml — every worktree Orca creates for this project starts as a Nirvana project.");
      if (orcaHere && orcaHostActive() && orcaHere.worktreeId && orcaHere.worktreeId.split("::").pop() === resolvedTarget) {
        orcaSetWorkspace({ comment: "nirvana project · ready", status: "todo" });
        say.ok("Orca: this directory is the current Orca workspace; its card now follows the ledger.");
      } else {
        let displayName: string | null = null;
        const outcome = ensureOrcaWorkspace(resolvedTarget, {
          running: () => Boolean(orcaHere) || orcaStatus(3_000).running,
          register: (dir) => { const reg = orcaRegisterProject(dir); displayName = reg.displayName; return reg; },
          storeDir: globalStoreDir(),
        });
        if (outcome === "registered") say.ok(`Orca: registered as workspace '${displayName ?? path.basename(target)}' — every run shows on its card.`);
        else if (outcome !== "known") log.info("Orca: the app did not answer, so the workspace was not registered yet; the first dispatch from this project with Orca open registers it.");
      }
      const prepared = orcaAutoSetup().bots.filter((b) => b.outcome === "written");
      if (prepared.length) say.ok(`Orca: ${prepared.length} bot(s) now know how to use Nirvana-OS (${prepared.map((b) => b.bot.name ?? b.bot.slug).join(", ")}).`);
    }
    const mausBots = openMausBotAutoSetup().bots.filter((b) => b.outcome === "written");
    if (mausBots.length) say.ok(`OpenMausBot: ${mausBots.length} bot(s) now know how to use Nirvana-OS (${mausBots.map((b) => b.bot.name ?? b.bot.id).join(", ")}).`);
    const openBotAgents = openBotAutoSetup().agents.filter((a) => a.outcome === "written");
    if (openBotAgents.length) say.ok(`OpenBot: ${openBotAgents.length} agent(s) now know how to use Nirvana-OS.`);
  } catch { /* hints are best-effort */ }
  process.exit(EXIT.OK);
}

/** `where` on Windows, `which` elsewhere: is the CLI on PATH? */
function binOnPath(bin: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  try { return require("node:child_process").spawnSync(probe, [bin], { windowsHide: true, stdio: "ignore" }).status === 0; } catch { return false; }
}

await main();
