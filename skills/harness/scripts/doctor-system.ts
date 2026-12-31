#!/usr/bin/env bun
// doctor-system.ts — full system diagnostic for Nirvana-OS.
//
// Reports on every layer of the stack so the user can pinpoint what's broken.
// Reuses the existing capability-doctor (which audits produces/example_briefs)
// but adds the runtime/binary/auth checks the user actually needs on day 1.
//
// Sections:
//   1. Binaries (bun, node, codex, claude-code, git, python3)
//   2. Skills (harness, businesses, squads in ~/.nirvana/skills/)
//   3. Registries (squads-registry, businesses-registry timestamps)
//   4. Hooks (PreToolUse, PostToolUse wired in settings.json)
//   5. Audit (today's audit.jsonl event counts)
//   6. Libraries (businesses/, squads/, mind-clones in _library/dna/)
//   7. Recent dispatches (active projects in .nirvana/outputs/)
//   8. Patches applied (key fixes from CORRECTION-REPORT)
//
// Exit codes:
//   0 = all green
//   1 = some warnings
//   2 = critical failures

import { jevDoctorLine } from "../../_shared/lib/typesafe-client.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execSync, spawnSync } from "node:child_process";
import { paths as nrvPaths } from "../../_shared/lib/bun-helpers.ts";
import { resolveScope, enumerate } from "../../_shared/lib/scope.ts";
import { cloneRegistryPath, globalCloneRegistryPath } from "../../_shared/lib/clone-resolver.ts";
import { RUNTIME_TARGETS, RUNTIME_SKILL_DIRS, PROJECT_CONTRACT_FILES, RUNTIME_ENTRIES, SKILLS as SKILL_NAMES } from "../../_shared/lib/runtime-dirs.ts";
import { classifyRuntimeEntry, foreignProvider } from "../../_shared/lib/runtime-install.ts";
import { inheritedEffort, listRuntimes, whichSync } from "../../_shared/lib/host-agent-driver.ts";
import { detectCurrentHost, resolveRunRuntime } from "../lib/runtime-rules.ts";
import { resolvePinnedEffort, resolveSystemModel } from "../../_shared/lib/system-model.ts";
import { classifySkillsLitter } from "../lib/skills-litter.ts";
import { readRecord as readJudgeRecord } from "../lib/judge-check.ts";
import { runtimeReport, runtimeReportNote, type RuntimeReport } from "../lib/runtime-report.ts";
import { AGENT_TOOLS, toolEntry, toolVersion } from "../../_shared/lib/agent-tools.ts";
import { openclawAgentsOnProjects } from "../../_shared/lib/openclaw.ts";
import { detectOrca, orcaHostActive, orcaReport, resolveOrcaExecutable } from "../../_shared/lib/orca.ts";
import { botUsesNirvana, orcaAutoSetup } from "../../_shared/lib/orca-bots.ts";
import { openMausBotAutoSetup, openMausBotUsesNirvana } from "../../_shared/lib/openmausbot.ts";
import { openBotAgentLabels, openBotAutoSetup, openBotInstructionFile } from "../../_shared/lib/openbot.ts";
import { openBotReachable, openBotSpecialists } from "../../_shared/lib/openbot-call.ts";
import { teamOfText } from "../../_shared/lib/team-hosts.ts";
import { codexConfigPath, codexHookTrustEntries, codexHooksPath } from "../../_shared/lib/codex-hooks.ts";
import { expandEnv, findTempNrvEntries, readUserPath, tempRoots } from "../../_shared/lib/windows-user-path.ts";
import { parseAuditLine } from "../../_shared/lib/cloudevents.js";
import { GENESIS_EDITION, genesisProvenancePath, legacyProvenancePath, packProvenancePath } from "../../_shared/lib/license-store.ts";
import { resolveProjectRoot, undeclaredProjectState } from "../../_shared/lib/project-root.js";
import { resolveActiveTemplate, templateProblems } from "../lib/brief-templates.ts";
import {
  describeSettingSource, discoverProjectRoot, engineConfigPath, globalConfigPath, projectConfigPath, resolveAllSettings, resolveSetting,
} from "../../_shared/lib/settings.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const ANSI = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m",
  cyan: "\x1b[36m", lime: "\x1b[38;5;154m", magenta: "\x1b[35m",
};
const noColor = process.argv.includes("--no-color") || !process.stdout.isTTY;
const json = process.argv.includes("--json");
/** `--all`: every line, the hundred that pass included. Without it they are one line, a count by section. */
const all = process.argv.includes("--all") || process.argv.includes("--verbose") || process.argv.includes("-v");
/** `--brief`: without that line too. */
const brief = process.argv.includes("--brief") && !all;

function c(color: keyof typeof ANSI, s: string): string {
  return noColor ? s : `${ANSI[color]}${s}${ANSI.reset}`;
}

type Check = { name: string; status: "PASS" | "WARN" | "FAIL"; note: string };
const checks: Check[] = [];
function add(name: string, status: "PASS" | "WARN" | "FAIL", note: string) {
  checks.push({ name, status, note });
}

// NIRVANA_HOME first, like every other part of the engine (bun-helpers,
// paths.js, update-check). The doctor alone read os.homedir() directly, so with
// NIRVANA_HOME set it diagnosed a DIFFERENT home than the one the engine was
// actually using — silently, and it reported everything as fine. On Windows the
// gap is wider still: os.homedir() there follows USERPROFILE, so HOME alone
// relocates nothing.
const HOME = process.env.NIRVANA_HOME || os.homedir();
const SKILLS = process.env.NIRVANA_SKILLS_DIR || (fs.existsSync(path.join(HOME, ".nirvana", "skills")) ? path.join(HOME, ".nirvana", "skills") : path.join(HOME, ".claude", "skills"));

// SECTION 1: BINARIES
//
// `which` is not a Windows program — `where.exe` is, and Git for Windows keeps
// its `which` in `\\Git\\usr\\bin`, which is not on the Windows PATH. So on a real
// Windows desktop this probe returned null for everything: `bun` reported "not
// found in PATH" while the doctor was running under Bun, `git` failed beside it,
// all nine agent runtimes warned, and `runtimesOnPath === 0` produced the
// critical "nothing can dispatch" verdict on a correct install. CI never caught
// it because the Windows job runs under Git Bash, where `which` exists.
//
// `whichSync` is the resolver every other caller in the engine already uses:
// `where` on win32, `command -v` elsewhere, plus a manual PATH scan that knows
// about `.cmd` shims. The doctor was the one place that had its own copy.
function which(bin: string): string | null {
  // Bun reads the PATH itself, shims included: the resolver, which starts a program, is asked only about what that did not find.
  try { return Bun.which(bin) ?? whichSync(bin); } catch { return null; }
}

const bins = [
  { name: "bun", required: true },
  // node + python3 are optional: the toolchain runs on Bun alone. They are only
  // used by a few legacy/optional helpers, so their absence is not a failure.
  { name: "node", required: false },
  { name: "python3", required: false },
  { name: "git", required: true },
  // Agent runtimes are NOT listed here — they come from the driver's own
  // roster below. This array used to carry 3 of the 9 (codex, claude, gemini),
  // so the other six never appeared in the report even when installed.
];

for (const b of bins) {
  const p = which(b.name);
  if (p) {
    let version = "";
    try {
      const r = spawnSync(b.name, ["--version"], { windowsHide: true, encoding: "utf8" });
      version = (r.stdout || r.stderr || "").split("\n")[0].slice(0, 50);
    } catch {}
    add(`binary: ${b.name}`, "PASS", `${p} ${version ? `(${version})` : ""}`);
  } else {
    add(`binary: ${b.name}`, b.required ? "FAIL" : "WARN", "not found in PATH");
  }
}

// The disk the outputs are written on. Nearly full, a run ends midway with an error that says anything but that, and
// macOS, short of memory, has nowhere to put it.
try {
  const disk = fs.statfsSync(HOME);
  const free = Number(process.env.NRV_DOCTOR_FREE_BYTES) || disk.bavail * disk.bsize;
  const gb = (free / 1e9).toFixed(1);
  add("disk: free space", free < 1e9 ? "FAIL" : free < 5e9 ? "WARN" : "PASS",
    free < 5e9 ? `${gb} GB left: work may stop midway. \`nrv tidy --dry-run\` shows what of Nirvana's can go; empty the trash and what you no longer use` : `${gb} GB left`);
} catch { /* a disk that cannot be asked says nothing */ }

// SECTION 1a: AGENT RUNTIMES — one line per adapter the dispatch engine
// supports, from the driver's roster (never a local copy). Each is individually
// optional, and one the person never installed is a choice, not a problem: the
// ones not on PATH share a single line, and a dispatch that names one says so
// then. What is NOT optional is having at least one — with zero runtimes no
// dispatch can run, which is a FAIL on the summary line.
// Each installed runtime's line also says its version and what a dispatch
// started now passes it: the model and the effort, or that it takes none
// (runtime-report.ts). The version probes run side by side, 5 s at most.
let runtimesOnPath = 0;
const runtimesMissing: string[] = [];
const runtimesInstalled: Array<{ name: string; cli: string; path: string }> = [];
for (const rt of listRuntimes()) {
  const p = which(rt.cli);
  if (p) {
    runtimesOnPath++;
    runtimesInstalled.push({ name: rt.name, cli: rt.cli, path: p });
  } else {
    runtimesMissing.push(`${rt.name} ('${rt.cli}')`);
  }
}
// Orca is asked at the same time (SECTION 1a-orca reads the answer).
const [runtimeRows, orca]: [RuntimeReport[], Awaited<ReturnType<typeof orcaReport>> | null] =
  await Promise.all([runtimeReport(runtimesInstalled), which(resolveOrcaExecutable()) ? orcaReport() : null]);
for (const row of runtimeRows) add(`runtime: ${row.name}`, "PASS", runtimeReportNote(row));
if (runtimesMissing.length) add("runtime: not installed", "PASS", `${runtimesMissing.join(", ")}; install one to dispatch to it`);
// Zero runtimes on a USER machine is critical — nothing can dispatch. On a
// headless CI runner it is the expected state of the world: the smoke job
// installs the engine on a bare image precisely to prove the install works
// before any runtime exists. Same fact, different severity per context —
// shipping this as unconditional FAIL turned every CI run red on all three
// platforms within the hour.
const headlessCI = process.env.CI === "true";
add(
  "runtime: dispatch",
  runtimesOnPath > 0 ? "PASS" : headlessCI ? "WARN" : "FAIL",
  runtimesOnPath > 0
    ? `${runtimesOnPath}/${listRuntimes().length} agent runtime(s) on PATH`
    : `no agent runtime on PATH — dispatch cannot run; install one (claude, codex, agy, …)${headlessCI ? " (CI environment: reported as warning)" : ""}`,
);

// SECTION 1a-bis: WHICH ONE WILL RUN — the roster above says what EXISTS; this
// says what a dispatch started right now would actually use. The rule is that
// the work runs where the user is working, and it stopped being observable
// exactly when it stopped being true: on a client machine the routing was
// correct and one caller carried a vendor literal, so every business director
// ran on a Claude Code session that user never opened. Nothing in the report
// would have shown it.
{
  const choice = resolveRunRuntime({ projectRoot: process.cwd() });
  const how = {
    app: `${choice.policy?.app ?? "the host app"}'s settings`,
    host: "the session you are in",
    env: "execution.default_runtime",
    "path-scan": "first installed (no session marker, no setting)",
    fallback: "nothing installed",
  }[choice.defaultFrom];
  const green = choice.installed.length ? choice.installed.join(", ") : "none";
  add(
    "runtime: session",
    choice.defaultFrom === "fallback" ? "WARN" : "PASS",
    `dispatch defaults to ${choice.runtime} — ${how}. Green here: ${green}.`
    + (choice.policy
      ? ` ${choice.policy.app}'s settings decide the runtime (${choice.policy.mode}${choice.policy.rules.length ? `, ${choice.policy.rules.length} rule(s)` : ""}; ${choice.policy.file}): the .env USE_* rules and execution.default_runtime are not read. --runtime or the brief still name another.`
      : " Name another with --runtime, a USE_* rule or the brief; one that is not green is refused, never substituted."),
  );
}

// SECTION 1a-quater: WHAT THE DISPATCH SPECIFIES — which should be nothing.
// Owner doctrine: a dispatch names no model and no effort unless the user did,
// so each CLI runs on what its own configuration says. Visible here because the
// opposite failed silently: a vendor variable in the environment was being
// turned into `--model opus` for all nine runtimes, including the ones that
// have no such model.
{
  const pinnedModel = resolveSystemModel() ?? null;
  const pinnedEffort = resolvePinnedEffort();
  const parts: string[] = [];
  parts.push(pinnedModel ? `model ${pinnedModel} (pinned in execution.model)` : "no model");
  const caller = detectCurrentHost();
  const inherited = !pinnedEffort && caller ? inheritedEffort(caller) : null;
  parts.push(pinnedEffort ? `effort ${pinnedEffort} (pinned in execution.effort)`
    : inherited ? `no effort, except ${inherited} on ${caller}, the effort of the ${caller} session this runs in` : "no effort");
  const pinned = pinnedModel || pinnedEffort;
  add(
    "runtime: model & effort",
    "PASS",
    `a dispatch specifies: ${parts.join(", ")}.`
    + (pinned
      ? " Clear the pin to let each CLI use its own default."
      : " Each CLI uses what its own configuration says, which is the intended default.")
    + " With no effort set, a worker on the runtime of the session that started it takes that session's effort (Claude Code, Codex)."
    + " Effort reaches claude (--effort), codex (model_reasoning_effort), muse (--reasoning-effort) and agy (--effort, when the installed agy lists it); each runtime's line says what it gets.",
  );
}

// SECTION 1a-quinquies: THE QUALITY JUDGE — the last `nrv doctor --judge` of
// each runtime, read here and never run: a check spends one model call per
// runtime (harness/lib/judge-check.ts). On Codex the judge gave no verdict for
// weeks and nothing said so; a failed check is a warning until it passes again.
{
  const last = Object.values(readJudgeRecord());
  if (!last.length) {
    add("judge: last check", "PASS", "never checked here. `nrv doctor --judge` makes one short call to the quality judge on each runtime (about 30 s, in parallel) to know it answers.");
  }
  for (const check of last) {
    const when = `${check.at.slice(0, 10)}, engine ${check.engine_version}${check.runtime_version ? `, ${check.runtime_version}` : ""}`;
    if (check.ok) add(`judge: ${check.runtime}`, "PASS", `answers (${when})`);
    else if (check.status === "quota") add(`judge: ${check.runtime}`, "PASS", `out of quota at the last check (${when}); not a fault`);
    else add(`judge: ${check.runtime}`, "WARN", `${check.status.replace(/_/g, " ")}: ${check.reason} (${when}). A run whose judge is here is decided by offline rules that do not read the brief; \`nrv doctor --judge\` checks again.`);
  }
}

// SECTION 1a-sexies: NIRVANA'S BROWSER AND COMPUTER USE (_shared/lib/agent-tools.ts),
// off unless tools.browser or tools.computer turns them on, or the desktop app does
// for work started from a conversation. Missing is fine: each installs itself on
// its first use. Which browser a run uses is `nrv browser status`; it is not probed
// here, where nothing may connect.
for (const kind of ["browser", "computer"] as const) {
  const tool = AGENT_TOOLS[kind];
  const version = toolVersion(kind);
  if (!version) add(`tools: ${kind}`, "PASS", `${tool.pkg} not installed; it installs itself on its first use (\`nrv tools install ${kind}\` does it now).`);
  else if (version !== tool.version) add(`tools: ${kind}`, "WARN", `${tool.pkg} ${version}, pinned ${tool.version}: \`nrv tools install ${kind}\`.`);
  else add(`tools: ${kind}`, "PASS", `${tool.pkg} ${version}, through \`nrv ${kind}\``);
}
if (process.platform === "darwin" && toolEntry("computer")) {
  const done = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, toolEntry("computer")!, "doctor", "--json"], { encoding: "utf8", timeout: 15_000 });
  let state: { allGranted?: boolean; missingPermissions?: string[] } | null = null;
  try { state = JSON.parse(done.stdout); } catch { /* no answer */ }
  if (state) add("tools: computer permissions", state.allGranted ? "PASS" : "WARN",
    state.allGranted ? "Accessibility and Screen Recording given to Open Computer Use" : `missing ${state.missingPermissions?.join(" and ")}: \`nrv computer setup\` opens the window where they are given, once.`);
}

// SECTION 1a-ter: CLAWS ON PROJECTS — OpenClaw works in an agent's workspace,
// not in cwd, so the only way a Nirvana project meets an OpenClaw agent is to
// BE that agent's workspace. This line says which agents are bound that way.
// Informational: a machine with no binding is not degraded.
if (which("openclaw")) {
  const bound = openclawAgentsOnProjects();
  add("openclaw: agents on projects", "PASS",
    bound.length
      ? bound.map((a) => `${a.id} → ${a.workspace!.replace(HOME, "~")}`).join(", ")
      : "none bound — `openclaw agents add <name> --workspace <project> --non-interactive` makes a project the agent's home");
}

// SECTION 1a-orca: THE ORCA HOST — Orca is a host, not a runtime: it manages
// workspaces and the terminals the agents run in. Inside one of its terminals
// the engine projects every run onto the workspace card and runs headless
// dispatches as worker terminals (ADR-009). Informational: a machine without
// Orca is not degraded, and one with Orca closed is told how to open it.
{
  const exe = resolveOrcaExecutable();
  if (orca) {
    const status = orca.status;
    const here = detectOrca();
    const session = here ? `; this terminal: ${here.worktreeId ? `worktree ${here.worktreeId.split("::").pop()}` : "an Orca pane"}` : "";
    if (!status.running) {
      add("orca: host", "PASS", `${exe} on PATH; app not running (start it with: ${exe} open)${session}`);
    } else {
      const hooks = orca.hooks;
      const hookText = hooks ? (hooks.installed.length ? `hooks on ${hooks.installed.join(", ")}` : "no agent hooks installed") : "hooks: unknown";
      const orch = status.orchestration ? "orchestration available" : "orchestration not advertised (Settings → Experimental)";
      const mode = orcaHostActive() ? "host active" : "host inactive here (auto = inside an Orca terminal)";
      add("orca: host", "PASS", `app ${status.appVersion ?? "?"}; ${hookText}; ${orch}; ${mode}${session}`);
    }
  }
  // The bots. The doctor repairs what it can instead of printing a command: a
  // bot without the Nirvana note gets it here. One whose owner took the line
  // out of MEMORY.md is reported as such and left alone.
  const bots = orcaAutoSetup().bots;
  if (bots.length) {
    const text = bots.map(({ bot, outcome }) => {
      const state = outcome === "written" ? "prepared now"
        : outcome === "refreshed" ? "note refreshed"
        : outcome === "skipped" ? "not prepared (no MEMORY.md, or memory/nirvana-os.md is not the engine's)"
        : botUsesNirvana(bot) ? "uses Nirvana-OS" : "note turned off by its owner";
      return `${bot.name ?? bot.slug} (${bot.agent ?? "agent ?"}): ${state}`;
    }).join("; ");
    add("orca: bots", "PASS", text);
  }
  // The plugin. Orca asks its owner before a plugin that runs code is
  // installed, so the engine cannot add it alone: the line tells the agent
  // reading it what to offer and the one command that does it.
  if (orca?.status.running) {
    const dir = path.join(import.meta.dir, "..", "..", "_shared", "orca-plugin");
    const listed = orca.plugins;
    const mine = listed.ok ? (listed.result?.plugins ?? []).find((p) => /(^|\.)nirvana-os$/.test(p.pluginKey ?? "")) : undefined;
    if (mine) add("orca: plugin", "PASS", `installed (${mine.pluginKey})${mine.enabled === false ? ", disabled in Orca" : ""}`);
    else if (listed.ok && fs.existsSync(path.join(dir, "orca-plugin.json"))) {
      add("orca: plugin", "PASS", `not installed. It makes every new Orca workspace a Nirvana project and shows the runs in Orca. Offer it to the user; with their yes, run \`${exe} plugin install "${dir}" --json\` and follow the approval it prints`);
    }
  }
}

// SECTION 1a-openmausbot: OPENMAUSBOT'S BOTS — another host where a person
// keeps bots of their own. As with Orca's, the doctor prepares each one here
// instead of printing a command. No line on a machine without OpenMausBot.
{
  const bots = openMausBotAutoSetup().bots;
  if (bots.length) {
    const text = bots.map(({ bot, outcome }) => {
      const state = outcome === "written" ? "prepared now"
        : outcome === "refreshed" ? "note refreshed"
        : outcome === "memory-off" ? "not prepared (its owner switched its memory off)"
        : outcome === "skipped" ? "not prepared (its folder cannot be written, or memory/nirvana-os.md is not the engine's)"
        : openMausBotUsesNirvana(bot) ? "uses Nirvana-OS" : "note turned off by its owner";
      return `${bot.name ?? bot.id} (${bot.engine ?? "engine ?"}): ${state}`;
    }).join("; ");
    add("openmausbot: bots", "PASS", text);
  }
}

// SECTION 1a-openbot: OPENBOT'S AGENTS (Nightly Labs) — the same for the
// agents under ~/OpenBot. Names come from the app's database, read only; an
// agent the database does not name shows by its id. No line without OpenBot.
{
  const agents = openBotAutoSetup().agents;
  if (agents.length) {
    const labels = openBotAgentLabels();
    const text = agents.map(({ agent, outcome }) => {
      // A team member carries its team's instructions in place of the generic section.
      let team: string | null = null;
      try { team = teamOfText(fs.readFileSync(openBotInstructionFile(agent.dir), "utf8")); } catch { /* no instruction file */ }
      const state = team ? `member of the team ${team}`
        : outcome === "written" ? "prepared now"
        : outcome === "refreshed" ? "section refreshed"
        : outcome === "turned-off" ? "section removed by its owner"
        : outcome === "skipped" ? "not prepared (its instruction file cannot be written)"
        : "uses Nirvana-OS";
      const label = labels.get(agent.id);
      const who = `${label?.name ?? agent.id}${label?.provider ? ` (${label.provider})` : ""}${agent.server ? ` on server ${agent.server}` : ""}`;
      return `${who}: ${state}`;
    }).join("; ");
    add("openbot: agents", "PASS", text);
    // The agents the person opened to local scripts: a worker can hand them a
    // part of the work (`nrv bot ask`). No line when none is open.
    const callable = openBotSpecialists();
    if (callable.length) {
      add("openbot: callable", "PASS", `${callable.map((a) => a.name).join(", ")}${openBotReachable() ? "" : " (OpenBot is closed now)"}`);
    }
  }
}

// SECTION 1a-quater: CODEX AUDIT HOOKS — present is not enough; Codex skips a
// hook nobody trusted, silently, so `codex exec` would audit nothing while the
// file looked wired. `nrv setup` writes both; this line checks both.
if (which("codex")) {
  const ours = (token: string) => codexHookTrustEntries(codexHooksPath(), codexConfigPath(), token);
  const audit = ours("audit-emit-from-hook.ts");
  const context = ours("gemini-session-start.ts");
  const entries = [...audit, ...context];
  const untrusted = entries.filter((e) => !e.trusted);
  if (audit.length === 0) add("codex: audit hooks", "WARN", `not wired in ${codexHooksPath().replace(HOME, "~")} — run: nrv setup`);
  else if (untrusted.length) add("codex: audit hooks", "WARN", `${untrusted.length}/${entries.length} present but not trusted — a headless run skips them; run: nrv setup`);
  else if (context.length === 0) add("codex: audit hooks", "WARN", "the session hook is missing, so Codex may not follow when to use Nirvana (orchestrator.mode) — run: nrv setup");
  else add("codex: audit hooks", "PASS", `${entries.length} hook(s) wired and trusted (PreToolUse/PostToolUse: Bash|apply_patch; SessionStart)`);
}

// SECTION 1a-quinquies: ANTIGRAVITY CONTEXT HOOK — agy reads named hooks from
// ~/.gemini/config/hooks.json, and `nrv setup` puts Nirvana's PreInvocation
// there as `nirvana-os`. ~/.antigravity/settings.json, where the hooks used to
// be written, is not read by agy: entries of ours left there are named so
// `nrv setup` can take them out.
{
  const agyHome = path.join(HOME, ".gemini", "config");
  const hooksFile = path.join(agyHome, "hooks.json");
  const oldFile = path.join(HOME, ".antigravity", "settings.json");
  if (which("agy") || fs.existsSync(agyHome)) {
    let ours: any = null;
    let error = "";
    try { if (fs.existsSync(hooksFile)) ours = JSON.parse(fs.readFileSync(hooksFile, "utf8"))?.["nirvana-os"] ?? null; }
    catch (e: any) { error = e.message; }
    const wired = Array.isArray(ours?.PreInvocation)
      && ours.PreInvocation.some((h: any) => typeof h?.command === "string" && h.command.includes("gemini-session-start.ts") && h.command.includes("--agy"));
    if (error) add("antigravity: context hook", "WARN", `${hooksFile.replace(HOME, "~")} is not valid JSON (${error}); nrv setup leaves it alone`);
    else if (wired) add("antigravity: context hook", "PASS", `named hook nirvana-os (PreInvocation) in ${hooksFile.replace(HOME, "~")}`);
    else add("antigravity: context hook", "WARN", `not wired in ${hooksFile.replace(HOME, "~")}, so an agy session is not told Nirvana is here — run: nrv setup`);
  }
  try {
    if (fs.existsSync(oldFile)) {
      const hooks = JSON.stringify(JSON.parse(fs.readFileSync(oldFile, "utf8"))?.hooks ?? {});
      if (hooks.includes("audit-emit-from-hook.ts") || hooks.includes("gemini-session-start.ts")) {
        add("antigravity: old hook location", "WARN", `Nirvana hooks left in ${oldFile.replace(HOME, "~")}, which agy does not read — run: nrv setup (it removes them)`);
      }
    }
  } catch { /* the user's file; not ours to judge */ }
}

// SECTION 1a-bis-judge: GAUNTLET EVALUATOR — which evaluator a Gauntlet started
// today would get, by the same selection the three canaries use
// (lib/gauntlet/evaluator-selection.ts), without running anything. The
// judgement is agentic by policy: an installed squad declaring
// quality.specification_conformance, else the engine's judge-x on a runtime
// that has a persona and is on PATH. The offline heuristic only by explicit
// opt-in, and no agentic evaluator at all means the Gauntlet will not start.
try {
  const { CONFORMANCE_CAPABILITY, describeRanking, loadInstalledSquads, selectGauntletEvaluator } = await import("../lib/gauntlet/evaluator-selection.ts");
  const { resolveJudgeXPromptPath } = await import("../lib/gauntlet/judge-x.ts");
  const agentsDir = path.join(SKILLS, "_shared", "agents");
  const judgeRuntimes = listRuntimes().filter((rt) => which(rt.cli) && resolveJudgeXPromptPath(rt.name, agentsDir)).map((rt) => rt.name);
  const judge = judgeRuntimes.length
    ? { available: true as const }
    : { available: false as const, reason: runtimesOnPath > 0 ? `no judge-x persona in ${agentsDir.replace(HOME, "~")} for a runtime on PATH` : "no agent runtime on PATH" };
  // The gauntlet.evaluator setting: the variable, else the project or global config.
  const evaluatorSetting = resolveSetting("gauntlet.evaluator");
  const envValue = evaluatorSetting.value || undefined;
  const chosenBy = evaluatorSetting.source === "env"
    ? `${evaluatorSetting.variable}=${evaluatorSetting.raw}`
    : `gauntlet.evaluator=${evaluatorSetting.value} (${describeSettingSource(evaluatorSetting).replace(HOME, "~")})`;
  // Any producer that is not a squad sees every installed squad as independent; the doctor asks as a business would.
  const selection = selectGauntletEvaluator({ envValue, producer: { kind: "business", slug: "doctor" }, installed: loadInstalledSquads(), judge });
  if (selection.kind === "heuristic") {
    add("gauntlet: evaluator", "WARN", `offline heuristic by explicit opt-in (${chosenBy}) — rounds are scored by the quality gate, not judged; unset it to judge with ${judgeRuntimes.length ? "judge-x" : "an agentic evaluator"}`);
  } else if (selection.kind === "unavailable") {
    // A warning, not a failure: standard dispatches run without a judge; only a Gauntlet refuses to start.
    add("gauntlet: evaluator", "WARN",
      `none — a Gauntlet will not start (${selection.reason}); install a squad declaring ${CONFORMANCE_CAPABILITY} and run nrv index, or a runtime with a judge-x persona (nrv update refreshes the engine's personas)`);
  } else if (selection.target.kind === "squad") {
    // The registry rung ranks (Squad Protocol v6 §30) — print WHY this squad won, not just that it did.
    const why = selection.source === "env" ? chosenBy
      : selection.ranking ? `registry, declares ${CONFORMANCE_CAPABILITY}; ${describeRanking(selection.ranking)}`
      : `registry, declares ${CONFORMANCE_CAPABILITY}`;
    add("gauntlet: evaluator", "PASS", `squad:${selection.target.slug}:${selection.target.capabilityId} (${why})`);
  } else {
    add("gauntlet: evaluator", "PASS", `${selection.target.slug} (${selection.source === "env" ? chosenBy : "engine default: no installed squad declares " + CONFORMANCE_CAPABILITY}; runtimes with a persona on PATH: ${judgeRuntimes.join(", ")})`);
  }
} catch (e) {
  add("gauntlet: evaluator", "WARN", `cannot be selected: ${(e as Error).message}`);
}

// SECTION 1a-ter: RUNTIME SKILL LINKAGE — a runtime on PATH whose skills dir
// lacks the engine link is the "installed everything, typed a brief, nothing
// dispatched" failure (owner report, 2026-08-21: OpenClaw fresh from npm has
// no ~/.agents until first run; the old dir-exists proxy skipped the link in
// silence). The installer now creates the dir; this check catches installs
// done before the fix, or dirs removed since.
// A runtime dir holds ONE engine entry, the `nirvana` door (harness, squads,
// businesses and _shared are engine-internal and reached by absolute path). It
// may come from another installer (skills.sh puts a real dir in ~/.agents/skills
// and relative links elsewhere), which is fine and is named as such.
for (const t of RUNTIME_TARGETS) {
  if (!which(t.bin)) continue; // runtime absent — nothing to link
  for (const s of RUNTIME_ENTRIES) {
    const label = s === RUNTIME_ENTRIES[0] ? `skills link: ${t.name}` : `skills link: ${t.name} (${s})`;
    const link = path.join(t.skillsDir, s);
    // Codex reads ~/.agents/skills too, and there the door is installed once (scripts/install.ts).
    const shared = path.join(os.homedir(), ".agents", "skills");
    if (t.name === "codex" && !fs.existsSync(link) && fs.existsSync(path.join(shared, s, "SKILL.md"))) {
      add(label, "PASS", `${shared}, which Codex reads`);
      continue;
    }
    if (!fs.existsSync(link)) {
      add(label, "WARN", `'${t.bin}' on PATH but ${t.skillsDir} has no ${s} entry — re-run: bun scripts/install.ts`);
      continue;
    }
    add(label, "PASS", foreignProvider(link, s, SKILLS)
      ? `${t.skillsDir} — '${s}' provided by another installer (skills.sh), kept`
      : t.skillsDir);
  }
}

// SECTION 1a-quater: nrv ON PATH — the installer writes ~/.local/bin/nrv and
// persists the PATH line for NEW shells only. The shell that ran the install
// (an agent's Bash tool, typically) still cannot find `nrv`, and an agent
// then declares the install broken thirty seconds after it succeeded.
{
  const localNrv = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "nrv.cmd" : "nrv");
  const onPath = which("nrv");
  if (onPath) {
    add("env: nrv on PATH", "PASS", onPath);
  } else if (fs.existsSync(localNrv)) {
    add("env: nrv on PATH", "WARN",
      `${localNrv} exists but 'nrv' is not on this shell's PATH — for this session: export PATH="$HOME/.local/bin:$PATH" (new shells already have it)`);
  }
}

// SECTION 1a-sexies: DEPENDENCY HOME — everything the engine installs belongs
// in ~/.nirvana, and until this check existed nothing noticed when it didn't.
// Two failure modes, both silent: the shared store missing its own libraries
// (bare `require('yaml')` then throws at runtime, in whichever script gets
// there first), and dependency trees installed OUTSIDE the store, which is how
// one squad activation cost 276 MB in ~/squads and another 276 MB in the pack
// source. Cheap: a readdir on the store and a bounded walk of the content roots.
try {
  const DEPS = await import("../../_shared/lib/deps-home.ts");
  const store = DEPS.depsStore();
  if (!fs.existsSync(store)) {
    add("deps: store", "FAIL", `${store} missing — run: bun scripts/install.ts`);
  } else {
    const core = ["yaml", "zod", "marked"].filter((m) => !fs.existsSync(path.join(store, m)));
    if (core.length) {
      add("deps: store", "FAIL", `${store} is missing ${core.join(", ")} — bare require() will throw at runtime; re-run: bun scripts/install.ts`);
    } else {
      add("deps: store", "PASS", `${store} (yaml, zod, marked resolve)`);
    }
  }

  const strays = DEPS.findStrays(DEPS.defaultScanRoots());
  if (strays.length === 0) {
    add("deps: scatter", "PASS", "no dependency tree installed outside the store");
  } else {
    const total = strays.reduce((a, s) => a + s.bytes, 0);
    const worst = strays.slice(0, 3).map((s) => `${s.dir.replace(HOME, "~")} (${DEPS.human(s.bytes)})`).join(", ");
    add("deps: scatter", "WARN",
      `${strays.length} tree(s) outside ${store.replace(HOME, "~")} · ${DEPS.human(total)} duplicated — ${worst}${strays.length > 3 ? ", …" : ""}; fold in with: nrv deps adopt --apply`);
  }
} catch (e) {
  add("deps: store", "WARN", `could not be checked: ${(e as Error).message.slice(0, 80)}`);
}

// SECTION 1a-quinquies: SQUAD DEPENDENCIES — a squad that calls ffmpeg,
// epubcheck or a Python library fails MID-RUN when the tool is absent: the
// dispatch is spent, the gate withholds, and the error reads as a broken
// squad rather than a missing package. Activation is advisory by design
// (nothing blocks a dispatch), so the cheap warning belongs here, before
// the expensive run. Checks the DECLARED check commands of squads that
// have a dependencies.yaml, capped so doctor stays fast.
try {
  const scope = resolveScope();
  const squadEntries = enumerate(scope, "squads").filter((e) => !e.overridden);
  const withDeps = squadEntries.filter((e) => fs.existsSync(path.join(e.dir, "dependencies.yaml")));
  if (withDeps.length) {
    // Collect the distinct system-tool checks across the library: the same
    // ffmpeg serves twenty squads, so probe each binary ONCE.
    const toolToSquads = new Map<string, string[]>();
    for (const e of withDeps) {
      let raw = "";
      try { raw = fs.readFileSync(path.join(e.dir, "dependencies.yaml"), "utf8"); } catch { continue; }
      // Deliberately a light scan, not a YAML parse: `check: "<cmd>"` lines
      // under system deps are the contract, and doctor must stay cheap.
      for (const m of raw.matchAll(/^\s*check:\s*"([^"]+)"/gm)) {
        const bin = m[1].trim().replace(/^command -v\s+/, "").split(/\s+/)[0];
        if (!bin || bin.startsWith("$")) continue;
        toolToSquads.set(bin, [...(toolToSquads.get(bin) ?? []), e.slug]);
      }
    }
    const missing: { bin: string; squads: string[] }[] = [];
    for (const [bin, slugs] of toolToSquads) {
      if (!which(bin)) missing.push({ bin, squads: [...new Set(slugs)] });
    }
    if (missing.length === 0) {
      add("squad deps", "PASS", `${withDeps.length} squad(s) declare dependencies; every declared tool is on PATH`);
    } else {
      const worst = missing.sort((a, b) => b.squads.length - a.squads.length).slice(0, 3);
      const detail = worst.map((m) => `${m.bin} (${m.squads.length} squad${m.squads.length > 1 ? "s" : ""})`).join(", ");
      // A tool only some squads use matters when one of them runs: dispatching that squad warns before the
      // run (squad-preflight.ts), and activating it installs what can be installed. Here it is information,
      // not a fault of this machine.
      add("squad deps", "PASS",
        `${missing.length} tool(s) that only some squads use are not on this machine — ${detail}${missing.length > 3 ? ", …" : ""}; \`nrv activate <squad>\` installs what a squad needs before you use it`);
    }
  }
} catch { /* no library, or an unreadable one — not a doctor failure */ }

// SECTION 1a-quater: nul GHOST FILES (Windows) — a `>nul` redirect interpreted
// outside cmd.exe (PowerShell, Bun shell) materializes a literal file named
// `nul`; OneDrive then persists it as an undeletable, syncing ghost. Detection
// MUST be by directory listing: existsSync("nul") hits the DEVICE and answers
// true in every directory. Wrappers are fixed (`where /q`, gated by
// cmd-wrappers.test.ts); this finds machines already bitten.
if (process.platform === "win32") {
  for (const dir of [process.cwd(), os.homedir()]) {
    try {
      if (fs.readdirSync(dir).some((e) => e.toLowerCase() === "nul")) {
        add("nul ghost file", "WARN",
          `literal 'nul' file in ${dir} — remove with: del "\\\\?\\${dir}\\nul"`);
      }
    } catch { /* unreadable dir — skip */ }
  }
}

// SECTION 1a-quinquies-bis: STRAY LAUNCHD AGENTS (macOS) — the engine's only
// LaunchAgent is the schedule timer (sh.squads.nirvana-os.schedule, present
// while a schedule is active; `nrv schedule system status`), which this pattern
// does not match. `nrv supervisor install` was removed (see the top-of-file
// note in supervisor.ts — "the session IS the supervisor"). A sh.nirvana.* or
// com.nirvana.* label still loaded under launchctl, or its plist still sitting
// in ~/Library/LaunchAgents, is residue from a previous engine version, or a
// job someone made by hand under that prefix. This only REPORTS: deleting
// someone else's registration is worse than leaving it, so there is no
// fixer here, automated or otherwise — verify each label by hand before
// touching it.
if (process.platform === "darwin") {
  const NIRVANA_LABEL = /^(sh|com)\.nirvana\./;
  let loaded: string[] = [];
  try {
    const r = spawnSync("launchctl", ["list"], { windowsHide: true, encoding: "utf8", timeout: 10_000 });
    if (r.status === 0) {
      loaded = (r.stdout || "").split("\n")
        .map((l) => l.trim().split(/\s+/).pop() || "")
        .filter((label) => NIRVANA_LABEL.test(label));
    }
  } catch { /* launchctl not on PATH — best-effort */ }

  const agentsDir = path.join(HOME, "Library", "LaunchAgents");
  let files: string[] = [];
  try { files = fs.readdirSync(agentsDir).filter((f) => NIRVANA_LABEL.test(f)); } catch { /* dir absent — fine */ }

  if (loaded.length === 0 && files.length === 0) {
    add("launchd: stray agents", "PASS",
      "no sh.nirvana.*/com.nirvana.* LaunchAgent loaded or on disk — the engine's own is only the schedule timer, sh.squads.nirvana-os.schedule");
  } else {
    const loadedNote = loaded.length ? `${loaded.length} loaded (${loaded.join(", ")})` : "none loaded";
    const filesNote = files.length
      ? `${files.length} file(s) in ~/Library/LaunchAgents (${files.slice(0, 6).join(", ")}${files.length > 6 ? ", …" : ""})`
      : "none on disk";
    add("launchd: stray agents", "WARN",
      `${loadedNote}; ${filesNote} — not the engine's (its only agent is the schedule timer, sh.squads.nirvana-os.schedule): residue from an older engine, or a job made by hand. `
      + "Verify each label first (it may not even be ours); remove by hand with: "
      + "launchctl bootout gui/$(id -u)/<label>, then rm the plist.");
  }
}

// SECTION 1a-bis: CLAUDE CODE AUTH — a persistent CLAUDE_CODE_OAUTH_TOKEN export
// in a shell startup file (the pattern our own docs used to recommend) makes the
// *interactive* Claude Code session authenticate as a setup-token. That profile
// omits `subscriptionType`, so the model picker cannot confirm the plan and walls
// plan-included models behind "requires usage credits". Restarting never clears
// it, because the startup file re-exports on every new session. Nirvana never
// required it: detectHost() probes PATH and the spawned CLI uses its own login.
//
// We scan startup files instead of process.env because Bun merges .env files into
// process.env, and a project-scoped .env is exactly the pattern we recommend —
// probing the env would flag the correct setup as broken.
//
// Only *exported* vars count: a bare `VAR=x` in an rc stays shell-local and
// never reaches the spawned CLI. Covers zsh (honouring ZDOTDIR), bash/sh/ksh,
// fish, nushell and PowerShell, since the harmful pattern is shell-agnostic.
if (which("claude")) {
  const zdot = process.env.ZDOTDIR || HOME;
  const startupFiles = [
    ...[".zshrc", ".zshenv", ".zprofile", ".zlogin"].map(f => path.join(zdot, f)),
    ...[".bashrc", ".bash_profile", ".bash_login", ".profile", ".kshrc"].map(f => path.join(HOME, f)),
    path.join(HOME, ".config/fish/config.fish"),
    path.join(HOME, ".config/nushell/env.nu"),
    path.join(HOME, ".config/nushell/config.nu"),
    // PowerShell profiles. "Documents" is frequently redirected to OneDrive on
    // Windows, so both roots have to be probed.
    ...["Documents", "OneDrive/Documents"].flatMap(d =>
      ["PowerShell", "WindowsPowerShell"].map(p =>
        path.join(HOME, d, p, "Microsoft.PowerShell_profile.ps1"))),
  ];
  // sh/bash/zsh/ksh: `export X=`, `declare -x X=`, `typeset -x X=`
  const POSIX = /^\s*(?:export|declare\s+-\S*x\S*|typeset\s+-\S*x\S*)\s+CLAUDE_CODE_OAUTH_TOKEN\s*=/;
  // fish: `set -gx X v` — the flag block must actually export (`-x` / `--export`)
  const FISH = /^\s*set\s+((?:-{1,2}[\w-]+\s+)+)CLAUDE_CODE_OAUTH_TOKEN\b/;
  // nushell `$env.X = ...` and PowerShell `$env:X = ...`
  const ENVOBJ = /^\s*\$env[.:]CLAUDE_CODE_OAUTH_TOKEN\s*=/;
  const exportsToken = (line: string): boolean => {
    if (POSIX.test(line) || ENVOBJ.test(line)) return true;
    const m = FISH.exec(line);
    return !!m && /(^|\s)-{1,2}\w*(x|export)/.test(m[1]);
  };
  const offenders = startupFiles.filter(f => {
    try { return fs.readFileSync(f, "utf8").split(/\r?\n/).some(exportsToken); }
    catch { return false; }
  }).map(f => f.replace(HOME, "~"));
  // Windows persists user env in the registry (`setx`,
  // [Environment]::SetEnvironmentVariable), not in any startup file — scanning
  // files alone would miss the most common Windows case entirely.
  if (process.platform === "win32") {
    const hives: [string, string][] = [
      ["HKCU", "Environment"],
      ["HKLM", "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"],
    ];
    for (const [hive, key] of hives) {
      try {
        const r = spawnSync("reg", ["query", `${hive}\\${key}`, "/v", "CLAUDE_CODE_OAUTH_TOKEN"], { windowsHide: true, encoding: "utf8" });
        if (r.status === 0 && /CLAUDE_CODE_OAUTH_TOKEN/i.test(r.stdout || "")) {
          offenders.push(`${hive}\\${key} (registry)`);
        }
      } catch {}
    }
  }
  if (offenders.length) {
    add("auth: claude-code", "WARN",
      `CLAUDE_CODE_OAUTH_TOKEN is exported in ${offenders.join(", ")} — the interactive model picker `
      + "hides plan-included models behind \"requires usage credits\". Remove the export, run /login, and "
      + "give the token to the one command that needs it if a headless runner does.");
  } else {
    add("auth: claude-code", "PASS", "no persistent CLAUDE_CODE_OAUTH_TOKEN export (shell startup files / Windows registry)");
  }
}

// SECTION 1b: ENVIRONMENT — functional probes of the spots that already broke
// in production on Windows (GNU tar treating C: as a remote host, symlinks
// without privilege, Bun throwing EEXIST). Each probe EXERCISES the behavior
// instead of guessing by platform; runs the same on macOS/Linux/Windows.
{
  const envTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-doctor-env-"));
  const relFrom = (base: string, p: string) => {
    const r = path.relative(base, p);
    return (r === "" ? "." : r.includes(":") ? p : r).split(path.sep).join("/");
  };

  // tar: present? which flavor? (Git Bash's GNU tar vs Win10+/macOS bsdtar)
  const tarVer = spawnSync("tar", ["--version"], { windowsHide: true, encoding: "utf8" });
  if (tarVer.status !== 0) {
    add("env: tar", "FAIL", "tar not found — nrv update/install cannot extract archives");
  } else {
    const first = (tarVer.stdout || "").split("\n")[0];
    const flavor = /GNU tar/i.test(first) ? "GNU tar" : /bsdtar|libarchive/i.test(first) ? "bsdtar" : first.slice(0, 40);
    add("env: tar", "PASS", flavor);

    // tar roundtrip: create and extract an archive with the SAME technique the
    // engine uses (cwd + relative paths). Catches regressions of the
    // "C: read as a remote host" bug.
    try {
      const src = path.join(envTmp, "src"); const out = path.join(envTmp, "out");
      fs.mkdirSync(src, { recursive: true }); fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(src, "probe.txt"), "ok");
      const tgz = path.join(envTmp, "probe.tar.gz");
      const cr = spawnSync("tar", ["-czf", relFrom(src, tgz), "probe.txt"], { windowsHide: true, encoding: "utf8", cwd: src });
      const ex = cr.status === 0
        ? spawnSync("tar", ["-xzf", relFrom(path.dirname(tgz), tgz), "-C", relFrom(path.dirname(tgz), out)], { windowsHide: true, encoding: "utf8", cwd: path.dirname(tgz) })
        : cr;
      if (ex.status === 0 && fs.existsSync(path.join(out, "probe.txt"))) {
        add("env: tar roundtrip", "PASS", "create+extract with relative paths works");
      } else {
        add("env: tar roundtrip", "FAIL", (ex.stderr || "extract produced no file").split("\n")[0].slice(0, 70));
      }
    } catch (e) {
      add("env: tar roundtrip", "FAIL", (e as Error).message.slice(0, 70));
    }
  }

  // directory links: junction on Windows (no Developer Mode), symlink on POSIX.
  try {
    const linkTarget = path.join(envTmp, "link-target"); fs.mkdirSync(linkTarget, { recursive: true });
    const linkPath = path.join(envTmp, "link-probe");
    fs.symlinkSync(linkTarget, linkPath, process.platform === "win32" ? "junction" : "dir");
    add("env: dir links", "PASS", process.platform === "win32" ? "junction ok (no admin needed)" : "symlink ok");
  } catch (e) {
    add("env: dir links", "WARN", `cannot link dirs (${(e as NodeJS.ErrnoException).code}) — installs fall back to copy`);
  }

  // repeated mkdir: Bun on Windows can throw EEXIST even with recursive:true.
  // The engine tolerates it, but the probe flags the runtime bug on this machine.
  try {
    const dup = path.join(envTmp, "dup-probe");
    fs.mkdirSync(dup, { recursive: true });
    fs.mkdirSync(dup, { recursive: true });
    add("env: mkdir recursive", "PASS", "repeat mkdir is silent (as on POSIX)");
  } catch (e) {
    add("env: mkdir recursive", "WARN", `runtime throws ${(e as NodeJS.ErrnoException).code} on existing dir — engine tolerates it`);
  }

  try { fs.rmSync(envTmp, { recursive: true, force: true }); } catch { /* tmp */ }

  // user PATH (Windows): engines up to 0.8.0 persisted %USERPROFILE%\.local\bin
  // to HKCU\Environment\Path even when USERPROFILE was a test's temporary HOME,
  // and deleting that HOME never removed the entry (issue #87: 22 of them on
  // one machine). The value is read as stored, so an unexpanded
  // %LOCALAPPDATA%\Temp\nrv-* entry is found too. Only reported here;
  // `nrv install --repair-path --apply` removes exactly these.
  if (process.platform === "win32") {
    const reg = readUserPath();
    if (!reg) {
      add("env: user PATH", "WARN", "could not read HKCU\\Environment\\Path (no such value, or PowerShell unavailable) — temporary nrv entries not checked");
    } else {
      const stale = findTempNrvEntries(reg.value, tempRoots());
      if (stale.length === 0) {
        add("env: user PATH", "PASS", "no temporary nrv entries in HKCU\\Environment\\Path");
      } else {
        const exists = (e: string) => fs.existsSync(expandEnv(e));
        const missing = stale.filter((e) => !exists(e)).length;
        const shown = stale.slice(0, 3).map((e) => `${e}${exists(e) ? "" : " (missing)"}`);
        add("env: user PATH", "WARN",
          `${stale.length} temporary nrv entr${stale.length === 1 ? "y" : "ies"} in HKCU\\Environment\\Path, ${missing} pointing at `
          + `directories that no longer exist: ${shown.join("; ")}${stale.length > shown.length ? `; … ${stale.length - shown.length} more` : ""}`
          + " — review with `nrv install --repair-path`, remove with `nrv install --repair-path --apply`");
      }
    }
  }
}

// SECTION 2: SKILLS
const requiredSkills = ["harness", "businesses", "squads", "_shared", "nirvana"];
for (const s of requiredSkills) {
  const p = path.join(SKILLS, s);
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
    const skillMd = path.join(p, "SKILL.md");
    add(`skill: ${s}`, "PASS", fs.existsSync(skillMd) ? "with SKILL.md" : "(no SKILL.md)");
  } else {
    add(`skill: ${s}`, "FAIL", `missing ${p}`);
  }
}

// A runtime that honors BOTH the cross-runtime convention dir (~/.agents/skills)
// and its own (~/.codex/skills, …) loads the same SKILL.md twice and logs
// "Skill conflict detected" for every skill — seen live on the Gemini CLI. Nothing
// breaks (both paths resolve to the same file) but the noise reads like a real
// problem, so name it precisely. Compared by realpath so a dir reachable under
// two names is not mistaken for two dirs.
const agentsSkillsDir = path.join(HOME, ".agents", "skills");
if (fs.existsSync(agentsSkillsDir)) {
  let agentsReal = "";
  try { agentsReal = fs.realpathSync(agentsSkillsDir); } catch { /* unreadable — skip */ }
  const otherDirs = RUNTIME_SKILL_DIRS.filter(d => {
    try { return fs.existsSync(d) && fs.realpathSync(d) !== agentsReal; } catch { return false; }
  });
  const doubled = new Map<string, string[]>();
  for (const s of requiredSkills) {
    // Our own per-skill link into ~/.agents/skills (OpenClaw is a wired runtime)
    // and the skills.sh layout (canonical dir there, relative links elsewhere)
    // both reach one file through two names by design. The conflict this check
    // was built for is the whole directory symlinked to another runtime's tree
    // (runtime-dirs.ts), which leaves entries that are neither.
    const entry = path.join(agentsSkillsDir, s);
    if (classifyRuntimeEntry(entry, [SKILLS]) === "ours" || foreignProvider(entry, s, SKILLS)) continue;
    let target = "";
    try { target = fs.realpathSync(entry); } catch { continue; }
    const also = otherDirs.filter(d => {
      try { return fs.realpathSync(path.join(d, s)) === target; } catch { return false; }
    });
    if (also.length) doubled.set(s, also);
  }
  if (doubled.size) {
    const dirs = [...new Set([...doubled.values()].flat())].map(d => d.replace(HOME, "~")).join(", ");
    add("skills: duplicate exposure", "WARN",
      `${doubled.size} skill(s) reachable through ~/.agents/skills AND ${dirs} — same file, but runtimes reading both log "Skill conflict detected". ~/.agents/skills is not created by this engine; remove it if nothing else needs it.`);
  } else {
    add("skills: duplicate exposure", "PASS", "no skill reachable through two directories");
  }
}

// Dependencies inside a skills root. Codex's skill scanner follows symlinks,
// prunes only hidden directories and stops after 20,000 entries per root — a
// `node_modules` link inside a skill (what installs before 0.13.2 wrote) sends
// it through the whole dependency store on every run, with a "traversal limit"
// error and shortened skill descriptions as the visible symptoms. The installer
// now links deps BESIDE each skills dir; this catches the old layout and any
// tree a hand install left behind.
{
  const inside: string[] = [];
  // A runtime root is scanned as a whole, so nothing may sit at its top level
  // either. The canonical tree is reached only through per-skill links, so its
  // own root-level link (~/.nirvana/skills/node_modules) is the intended home.
  const candidates = [
    ...RUNTIME_SKILL_DIRS.flatMap(root => [path.join(root, "node_modules"), ...SKILL_NAMES.map(s => path.join(root, s, "node_modules"))]),
    ...SKILL_NAMES.map(s => path.join(SKILLS, s, "node_modules")),
  ];
  for (const c of candidates) {
    try { fs.lstatSync(c); inside.push(c.replace(HOME, "~")); } catch { /* absent — the goal */ }
  }
  if (inside.length) {
    add("skills: deps inside a skills root", "WARN",
      `${inside.length} node_modules under a skills directory (${inside.slice(0, 4).join(", ")}${inside.length > 4 ? ", …" : ""}) — Codex's skill scanner walks into it and hits its entry limit. \`nrv update\` rewrites the layout; a real directory (not a link) is yours to remove.`);
  } else {
    add("skills: deps inside a skills root", "PASS", "no node_modules under any skills directory");
  }
}

// Backup litter. Two shapes, two harms. A conventional copy INSIDE a runtime
// skills dir gets scanned like a skill, so a stale pre-migration copy loads
// next to the real one (seen live: squads.pre-nirvana.*.bak under
// ~/.antigravity/skills). And skills-backup-* piling up beside ~/.nirvana/skills
// are full copies of the tree nothing will ever read — `nrv update` keeps
// exactly one (the latest) and prunes the rest, so more than one here means
// that prune is not running.
{
  // Two claims with two confidences; classifySkillsLitter carries the reasoning
  // and the case that forced it (issue #251).
  const { copies, unsure } = classifySkillsLitter(RUNTIME_SKILL_DIRS, HOME);
  const litter = copies;
  let staleBackups: string[] = [];
  try {
    staleBackups = fs.readdirSync(path.dirname(SKILLS))
      .filter((e) => e.startsWith("skills-backup-")).sort();
  } catch { /* parent unreadable — fine */ }
  const extra = staleBackups.length > 1 ? staleBackups.slice(0, -1) : [];
  if (litter.length || extra.length || unsure.length) {
    const parts: string[] = [];
    if (litter.length) parts.push(`${litter.length} stale cop${litter.length === 1 ? "y" : "ies"} inside skills dirs (${litter.join(", ")}) — loaded as if they were skills. Safe to delete`);
    if (extra.length) parts.push(`${extra.length} old skills-backup-* beside ~/.nirvana/skills — nrv update keeps only the latest. Safe to delete`);
    if (unsure.length) parts.push(`${unsure.length} director${unsure.length === 1 ? "y" : "ies"} named like a backup with no SKILL.md (${unsure.join(", ")}) — the runtime scans them as skills and they are not. Check before removing`);
    add("skills: backup litter", "WARN", parts.join("; ") + ".");
  } else {
    add("skills: backup litter", "PASS", "no *.bak inside skills dirs, at most one skills-backup");
  }
}

// Project contract. `nrv init` writes AGENTS.md (and a CLAUDE.md or GEMINI.md
// the project keeps) into a project root; whichever one the runtime reads carries the invocation contract
// "before touching the project, regardless of skill activation". A working
// directory with none of them still orchestrates — the skill carries the
// protocol, and since 2026-08-13 the dispatch instruction carries the build and
// writing rules — but nothing tells the runtime that Nirvana is here when a
// request asks for it. That is a real degradation and it should be visible, not
// inferred. Checked only when the cwd looks like a working project, so running
// the doctor from a home directory is not scolded.
{
  const cwd = process.cwd();
  const looksLikeProject = [".git", "package.json", "outputs", ".nirvana"].some((m) => fs.existsSync(path.join(cwd, m)));
  const found = PROJECT_CONTRACT_FILES.filter((f) => fs.existsSync(path.join(cwd, f)));
  if (!looksLikeProject) {
    add("project: contract", "PASS", "cwd is not a project — nothing to check");
  } else if (found.length) {
    add("project: contract", "PASS", `${found.join(", ")} present`);
  } else {
    add("project: contract", "WARN",
      `no ${PROJECT_CONTRACT_FILES.join(" / ")} in ${cwd.replace(HOME, "~")} — the runtime is not told Nirvana is here, so a request that names it or asks for a business, squad or mind-clone may not reach it. Fix: nrv init .`);
  }
}

// Declared project. A project is a folder with `.nirvana/project.yaml`; a
// folder whose `.nirvana/` holds outputs, logs, a kernel or registries but no
// project.yaml was a project under the old marker rule and is not one now, so
// its runs, settings and registries resolve globally until it is adopted.
{
  const cwd = process.cwd();
  const declared = resolveProjectRoot({ cwd });
  const undeclared = declared ? null : undeclaredProjectState(cwd);
  if (declared) {
    add("project: declared", "PASS", declared.replace(HOME, "~"));
  } else if (undeclared) {
    add("project: declared", "WARN",
      `${undeclared.dir.replace(HOME, "~")} holds Nirvana state (${undeclared.state.join(", ")}) but no .nirvana/project.yaml, so it is not a project and its work resolves globally. If it is one: nrv init --adopt ${undeclared.dir.replace(HOME, "~")} (writes only that file). If not, its .nirvana/ is leftover.`);
  } else {
    add("project: declared", "PASS", "no project here — runs use the global store");
  }
}

// Brief template: the one the orchestrator writes with here, and where it
// comes from (project, global or the engine). An unknown name fails every
// `nrv brief template`, and a deprecated briefing.altitude is named.
{
  try {
    const active = resolveActiveTemplate({ cwd: process.cwd() });
    if (!active.template) add("brief: template", "FAIL", active.note ?? `no template named ${active.name}`);
    else {
      const problems = templateProblems(active.template);
      const where = `${active.template.origin} ${active.template.path.replace(HOME, "~")}`;
      add("brief: template", problems.length || active.note ? "WARN" : "PASS",
        [`${active.name} (${where}; ${active.source})`, active.note, ...problems].filter(Boolean).join(" · "));
    }
  } catch (e) {
    add("brief: template", "WARN", `could not be resolved: ${(e as Error).message.slice(0, 80)}`);
  }
}

// SECTION 3: REGISTRIES — same path resolution as the indexer (scope-aware via
// bun-helpers). The fixed path $HOME/.squads-registry.json was the LEGACY spot
// from before the ~/.nirvana migration: the doctor said "missing" right after a
// successful `nrv index`, because each one looked at a different place.
const squadsReg = nrvPaths.SQUADS_REGISTRY_PATH;
const bizReg = nrvPaths.BUSINESSES_REGISTRY_PATH;
// Mind-clones registry — same path resolution as _shared/scripts/index-clones.ts
// (project scope → <projectRoot>/.nirvana/, global → ~/.nirvana/). Before
// routing-360 Phase 2.5 the doctor never checked it, so it could sit stale for
// days while squads/businesses were flagged.
const clonesReg = (() => {
  try {
    return cloneRegistryPath();
  } catch {
    return globalCloneRegistryPath();
  }
})();
for (const [reg, label] of [[squadsReg, "squads"], [bizReg, "businesses"], [clonesReg, "mind-clones"]] as const) {
  if (fs.existsSync(reg)) {
    const stat = fs.statSync(reg);
    const ageHours = (Date.now() - stat.mtimeMs) / 3600_000;
    const sizeKB = Math.round(stat.size / 1024);
    if (ageHours > 24) {
      add(`registry: ${label}`, "WARN", `${sizeKB}KB, ${Math.round(ageHours)}h stale — run \`nrv index\``);
    } else {
      add(`registry: ${label}`, "PASS", `${sizeKB}KB, ${Math.round(ageHours)}h old`);
    }
  } else {
    add(`registry: ${label}`, "FAIL", "missing — run `nrv index`");
  }
}

// SECTION 3b: WHAT INSTALLED SQUADS DECLARE OF THE HOST — credentials and MCP
// servers live in dependencies.yaml and belong to the runtime and the operator,
// not to the engine. The check used to run only inside `nrv activate`; here it
// runs over every installed squad and names what to set or configure. Never a
// failure, and not a warning either: a library holds hundreds of squads, a
// person uses a few, and a key one of the others needs is no fault of this
// machine. A dispatch of that squad warns before it runs (squad-exec.ts). The
// warning stays for a server a squad marks required.
try {
  const { squadPreflight } = await import("../../_shared/lib/squad-preflight.ts");
  const reg = fs.existsSync(squadsReg) ? JSON.parse(fs.readFileSync(squadsReg, "utf8")) : null;
  const entries: Array<[string, any]> = reg?.squads ? Object.entries(reg.squads) : [];
  let declared = 0, credWarn = 0, mcpWarn = 0, mcpDeclared = 0;
  const lines: Array<[string, string]> = [];
  const keys: string[] = [], optionalServers: string[] = [];
  for (const [slug, e] of entries) {
    const dir = typeof e?.manifest_path === "string" ? path.dirname(e.manifest_path) : (typeof e?.dir === "string" ? e.dir : null);
    if (!dir) continue;
    const pre = squadPreflight(dir);
    if (!pre.declared) continue;
    declared++;
    mcpDeclared += pre.mcps.length;
    if (pre.missingRequired.length) { credWarn++; keys.push(`${slug} (${pre.missingRequired.map((v) => v.name).join(", ")})`); }
    for (const m of pre.mcpsNotConfigured) {
      if (!m.required) { optionalServers.push(`${slug} (${m.name})`); continue; }
      mcpWarn++;
      lines.push([`mcp: ${slug}`, `requires '${m.name}'${m.purpose ? ` (${m.purpose})` : ""}; no host config names it — configure it in the runtime that runs the squad (~/.claude.json, ~/.codex/config.toml or .mcp.json)`]);
    }
  }
  if (keys.length) add("credentials: squad keys", "PASS", `${keys.length} squad(s) need a key not set here, only when you use them: ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", …" : ""}`);
  if (optionalServers.length) add("mcp: optional servers", "PASS", `${optionalServers.length} squad(s) can use an MCP server not configured here and run without it: ${optionalServers.slice(0, 6).join(", ")}${optionalServers.length > 6 ? ", …" : ""}`);
  const CAP = 20;
  for (const [name, note] of lines.slice(0, CAP)) add(name, "WARN", note);
  if (lines.length > CAP) add("squads: host declarations", "WARN", `${lines.length - CAP} more squad(s) missing a required MCP server — run \`nrv activate <slug> --dry-run\` per squad`);
  if (credWarn === 0) add("credentials: required env vars", "PASS", `${declared} squad(s) declare host dependencies; every required variable is set`);
  if (mcpDeclared > 0 && mcpWarn === 0 && !optionalServers.length) add("mcp: declared servers", "PASS", `${mcpDeclared} declared MCP server(s), all named in a host configuration`);
} catch (e: any) {
  add("squads: host declarations", "WARN", `could not read dependencies: ${e.message}`);
}

// SECTION 4: HOOKS
try {
  const settingsPath = path.join(HOME, ".claude/settings.json");
  if (fs.existsSync(settingsPath)) {
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const pre = settings?.hooks?.PreToolUse || [];
    const post = settings?.hooks?.PostToolUse || [];
    const preNirvana = pre.filter((h: any) => JSON.stringify(h).includes("audit-emit-from-hook")).length;
    const postNirvana = post.filter((h: any) => JSON.stringify(h).includes("audit-emit-from-hook")).length;
    add("hooks: PreToolUse", preNirvana > 0 ? "PASS" : "WARN", `${preNirvana} nirvana hooks of ${pre.length} total`);
    add("hooks: PostToolUse", postNirvana > 0 ? "PASS" : "WARN", `${postNirvana} nirvana hooks of ${post.length} total`);
  } else {
    add("hooks: settings.json", "WARN", "claude-code settings.json not found");
  }
} catch (e: any) {
  add("hooks: settings.json", "FAIL", `parse error: ${e.message}`);
}

// A dispatched project leaves a dir with ANY of these markers: businesses/
// (business dispatch), squads/ (squad dispatch), HANDOFF.json, deliverables/
// or brief.md. We count by project name (dedup across roots). OS-safe: separate
// segments in path.join (Windows).
const OUTPUT_ROOTS = [
  path.join(process.cwd(), "outputs"),
  path.join(process.cwd(), ".nirvana", "outputs"),
  path.join(HOME, ".nirvana", "outputs"),
];
const DISPATCH_MARKERS = ["businesses", "squads", "HANDOFF.json", "deliverables", "brief.md"];
function countDispatchProjects(): number {
  const seen = new Set<string>();
  for (const root of OUTPUT_ROOTS) {
    if (!fs.existsSync(root)) continue;
    for (const p of fs.readdirSync(root)) {
      const projPath = path.join(root, p);
      try { if (!fs.statSync(projPath).isDirectory()) continue; } catch { continue; }
      if (DISPATCH_MARKERS.some(m => fs.existsSync(path.join(projPath, m)))) seen.add(p);
    }
  }
  return seen.size;
}
const dispatchProjects = countDispatchProjects();

// SECTION 5: AUDIT
// Report REAL activity — never mislead. Previously it only looked at TODAY in the
// cwd scope and, if empty, guessed "no dispatches yet?" (false when the dispatch was
// on another day, in another folder, or the agent — e.g. Codex — never ran `nrv audit emit`).
const today = new Date().toISOString().slice(0, 10);
const { harnessLogsDir } = require(path.join(SKILLS, "_shared/lib/log-paths.ts"));
// Possible scopes: project (cwd) + global (~/.harness-logs).
const auditRoots = Array.from(new Set<string>([harnessLogsDir(), path.join(HOME, ".harness-logs")]));
let auditDates: string[] = [];
let todayLines: string[] = [];
for (const root of auditRoots) {
  if (!fs.existsSync(root)) continue;
  for (const d of fs.readdirSync(root)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && fs.existsSync(path.join(root, d, "audit.jsonl"))) auditDates.push(d);
  }
  const todayFile = path.join(root, today, "audit.jsonl");
  if (fs.existsSync(todayFile)) {
    const l = fs.readFileSync(todayFile, "utf8").split("\n").filter(x => x.trim());
    if (l.length) todayLines = l;
  }
}
auditDates = Array.from(new Set(auditDates)).sort();
if (todayLines.length) {
  const counts: Record<string, number> = {};
  // Unreadable lines were counted in the total and missing from the breakdown,
  // so the check said "N events, all good" over a partly corrupt log. A health
  // report must not smooth over data it could not read.
  let unreadable = 0;
  for (const l of todayLines) {
    try { const e = parseAuditLine(l); counts[e.event] = (counts[e.event] || 0) + 1; }
    catch { unreadable++; }
  }
  const summary = Object.entries(counts).map(([k, v]) => `${k}:${v}`).slice(0, 6).join(" ");
  const readable = todayLines.length - unreadable;
  if (unreadable) {
    add("audit: today", "WARN", `${readable} readable event(s) today · ${unreadable} UNREADABLE line(s) in the log · ${summary}`);
  } else {
    add("audit: today", "PASS", `${todayLines.length} events today · ${summary}`);
  }
} else if (auditDates.length) {
  add("audit: recent", "PASS", `no events today; last activity ${auditDates[auditDates.length - 1]} (${auditDates.length} day(s) logged)`);
} else if (dispatchProjects > 0) {
  add("audit: log", "WARN", `${dispatchProjects} dispatch output(s) found but NO audit events — the running agent isn't emitting 'nrv audit emit' (scripted 'nrv dispatch' writes them automatically; see SKILL.md)`);
} else {
  add("audit: log", "WARN", "no audit log and no dispatch outputs — nothing dispatched yet");
}

// SECTION 6: LIBRARIES
const homeBiz = path.join(HOME, "businesses");
const homeSquads = path.join(HOME, "squads");
const dnaLib = path.join(HOME, "businesses/_library/dna");
if (fs.existsSync(homeBiz)) {
  const dirs = fs.readdirSync(homeBiz).filter(d => fs.statSync(path.join(homeBiz, d)).isDirectory() && !d.startsWith("_"));
  add("library: businesses", "PASS", `${dirs.length} businesses in ~/businesses/`);
} else {
  add("library: businesses", "WARN", "~/businesses/ not created yet");
}
if (fs.existsSync(homeSquads)) {
  const dirs = fs.readdirSync(homeSquads).filter(d => fs.statSync(path.join(homeSquads, d)).isDirectory());
  add("library: squads", "PASS", `${dirs.length} squads in ~/squads/`);
} else {
  add("library: squads", "WARN", "~/squads/ not created yet");
}
if (fs.existsSync(dnaLib)) {
  // Flat layout: dna/<slug>/MANIFEST.yaml — count clone dirs that hold a manifest.
  const cloneCount = fs.readdirSync(dnaLib).filter(d => {
    const p = path.join(dnaLib, d);
    return fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, "MANIFEST.yaml"));
  }).length;
  add("library: mind-clones", "PASS", `${cloneCount} clones in _library/dna/`);
} else {
  add("library: mind-clones", "WARN", "no mind-clone library — run with --starter");
}

// SECTION 6.2: PROTOCOL
//
// What the library DECLARES, counted, so a rollout is visible before it is
// enforced: how many squads are still on v5 while the engine reads v6, and how
// many businesses still carry fields v2 retired. Never a FAIL — this is a
// migration dashboard, and CI treats a doctor exit >= 2 as a broken machine.
// Blocking is `nrv validate`'s job, behind its own flags.
{
  const RETIRED_SEAT_FIELDS = /^(heartbeat|self_score_contract|draws_from|dna_reference|budget_monthly_usd|mentions|escalation_triggers|disclosure_template|default_tools|project_tool_overrides):/m;
  const declared = (file: string): string | null => {
    // The whole manifest: five library squads declare `protocol:` after a
    // 4 KB description, and a window that short counted them as unset.
    try { return /^protocol:\s*["']?([\d.]+)/m.exec(fs.readFileSync(file, "utf8"))?.[1] ?? null; }
    catch { return null; }
  };
  const dirsOf = (root: string): string[] => {
    try { return fs.readdirSync(root).filter((d) => !d.startsWith("_") && !d.startsWith(".")); } catch { return []; }
  };

  if (fs.existsSync(homeSquads)) {
    const byProtocol = new Map<string, number>();
    for (const slug of dirsOf(homeSquads)) {
      const manifest = path.join(homeSquads, slug, "squad.yaml");
      if (!fs.existsSync(manifest)) continue;
      const v = declared(manifest) ?? "unset";
      byProtocol.set(v, (byProtocol.get(v) ?? 0) + 1);
    }
    const total = [...byProtocol.values()].reduce((a, b) => a + b, 0);
    const spread = [...byProtocol.entries()].sort((a, b) => b[1] - a[1]).map(([v, n]) => `${n}×${v}`).join(" · ");
    const belowSix = total - (byProtocol.get("6.0") ?? 0);
    add("protocol: squads", belowSix > 0 ? "WARN" : "PASS",
      belowSix > 0
        ? `${spread} — ${belowSix} below 6.0; migrate one with \`nrv migrate <slug> --to 6\``
        : `${total} squads, all on 6.0`);
  }

  if (fs.existsSync(homeBiz)) {
    let v1 = 0, withRetired = 0, total = 0;
    for (const slug of dirsOf(homeBiz)) {
      const manifest = path.join(homeBiz, slug, "business.yaml");
      if (!fs.existsSync(manifest)) continue;
      total++;
      if ((declared(manifest) ?? "1.0") !== "2.0") v1++;
      const empDir = path.join(homeBiz, slug, "employees");
      let hit = false;
      try {
        for (const f of fs.readdirSync(empDir)) {
          if (!f.endsWith(".md")) continue;
          if (RETIRED_SEAT_FIELDS.test(fs.readFileSync(path.join(empDir, f), "utf8").slice(0, 4096))) { hit = true; break; }
        }
      } catch { /* no employees/ is a different check's problem */ }
      if (hit) withRetired++;
    }
    add("protocol: businesses", v1 > 0 || withRetired > 0 ? "WARN" : "PASS",
      v1 > 0 || withRetired > 0
        ? `${v1} of ${total} still on protocol 1.0 · ${withRetired} carry fields v2 retired — \`nrv validate business <slug> --fix\``
        : `${total} businesses on protocol 2.0, no retired fields`);
  }
}

// SECTION 6.5: PAID INSTALL
//
// The doctor had nothing here. On a machine where a paid pack installed its
// content but never installed its license, every check above passed and the
// last line read "All systems nominal" — while `nrv update <slug>` was already
// broken and would stay broken until the buyer wrote to support days later.
// These are the things a buyer would notice were missing, if anything told them.
const licStore = legacyProvenancePath(HOME);
const packsDir = path.join(HOME, ".nirvana", "packs");
const installedPacks = fs.existsSync(packsDir)
  ? fs.readdirSync(packsDir).filter((f) => f.endsWith(".json"))
  : [];

if (installedPacks.length === 0) {
  add("paid: pack", "PASS", "no paid pack installed (free engine)");
} else {
  const names = installedPacks.map((f) => f.replace(/\.json$/, ""));
  add("paid: pack", "PASS", `${names.join(", ")}`);

  // Each pack is updated with its own license (~/.nirvana-license/packs/<slug>/),
  // then the Genesis Circle copy (its key unlocks every pack), then the single
  // legacy file (an install from before the per-pack copies).
  const genesisCopy = genesisProvenancePath(HOME);
  const genesisHint = ` If you own Genesis Circle, run its setup again from the pack folder: bash setup.sh (macOS, Linux, WSL) or powershell -ExecutionPolicy Bypass -File setup.ps1 (Windows).`;
  for (const slug of names) {
    const own = packProvenancePath(slug, HOME);
    const file = own && fs.existsSync(own) ? own : fs.existsSync(genesisCopy) ? genesisCopy : licStore;
    const label = names.length > 1 ? `paid: license ${slug}` : "paid: license";
    if (!fs.existsSync(file)) {
      add(label, "FAIL",
        `pack installed but no license at ${licStore.replace(HOME, "~")} — ` +
        `"nrv update ${slug}" cannot work. Fix: nrv license install.${genesisHint}`);
      continue;
    }
    try {
      const prov = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!prov.license_key) {
        add(label, "FAIL", "PROVENANCE.json has no license_key — that copy has no provenance");
      } else if (file === licStore && prov.edition && prov.edition !== slug && prov.edition !== GENESIS_EDITION) {
        add(label, "WARN", `the only license here is for '${prov.edition}', so "nrv update ${slug}" will be refused. Fix: nrv license install <the ${slug} pack folder>.${genesisHint}`);
      } else if (!prov.signature) {
        add(label, "WARN", `${prov.license_key} — unsigned (offline use is fine; support cannot verify it)`);
      } else {
        add(label, "PASS", `${prov.license_key}${prov.edition ? ` (${prov.edition})` : ""}`);
      }
    } catch (e) {
      add(label, "FAIL", `cannot read ${file.replace(HOME, "~")}: ${(e as Error).message}`);
    }
  }

  // The overlay is only real if the components it recorded are on disk. A
  // manifest that lists content nobody can find is the expensive failure: the
  // install LOOKS complete.
  for (const f of installedPacks) {
    const slug = f.replace(/\.json$/, "");
    try {
      const man = JSON.parse(fs.readFileSync(path.join(packsDir, f), "utf8"));
      const kinds: Array<[string, string]> = [
        ["squads", homeSquads], ["businesses", homeBiz], ["mind-clones", dnaLib],
      ];
      const missing: string[] = [];
      let total = 0;
      for (const [kind, dir] of kinds) {
        for (const slugName of Object.keys(man[kind] ?? {})) {
          total++;
          if (!fs.existsSync(path.join(dir, slugName))) missing.push(`${kind}/${slugName}`);
        }
      }
      if (total === 0) add(`paid: content ${slug}`, "WARN", "manifest records no components");
      else if (missing.length) {
        add(`paid: content ${slug}`, "FAIL",
          `${missing.length} of ${total} missing from the library (${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ", …" : ""}) — re-run: nrv update ${slug}`);
      } else add(`paid: content ${slug}`, "PASS", `${total} components present`);
    } catch (e) {
      add(`paid: content ${slug}`, "FAIL", `unreadable manifest: ${(e as Error).message}`);
    }
  }
}

// The cross-language alias groups, at the path the router actually reads. Its
// absence is a silent routing downgrade: a brief in one language against an
// entity declared in another stops getting its coverage lift, and nothing says
// so at dispatch time.
try {
  const aliasPath = (nrvPaths as Record<string, string>).KEYWORD_ALIASES_PATH;
  if (!aliasPath) add("routing: aliases", "WARN", "this engine predates KEYWORD_ALIASES_PATH");
  else if (!fs.existsSync(aliasPath)) {
    add("routing: aliases", "WARN",
      `${aliasPath.replace(HOME, "~")} missing — cross-language routing runs without alias lift. Fix: nrv index`);
  } else {
    const groups = JSON.parse(fs.readFileSync(aliasPath, "utf8"));
    const n = Array.isArray(groups) ? groups.length : 0;
    if (n === 0) add("routing: aliases", "WARN", "no alias groups — a corpus in one language emits none");
    else add("routing: aliases", "PASS", `${n} cross-language group(s)`);
  }
} catch (e) {
  add("routing: aliases", "WARN", `cannot read alias groups: ${(e as Error).message}`);
}

// TypeSafe's Jev, the optional first step of --auto (lib/jev-router.ts):
// informative only. Without a key it is off and nothing changes; with one,
// the request text goes to TypeSafe unless routing.jev is off.
try {
  add("routing: jev", "PASS", jevDoctorLine());
} catch (e) {
  add("routing: jev", "WARN", `cannot read the jev state: ${(e as Error).message}`);
}

// Invocation keys nothing reads. `triggers:` and `trigger_threshold:` name a
// command (`*full-tutoring`, `*wiki`) and how many must match before a workflow
// fires — a convention from before the agentic router, and one NO version of
// the protocol ever defined: v4 does not, v5 mentions it zero times, and v6
// mentions it once, in the line that preserves it verbatim in `extensions`.
// No code reads either key. Routing is decided by produces, keywords and
// example_briefs, weighed by a maestro comparing candidates.
//
// So this reports and stops. There is no fixer, and there will not be one:
// those commands are text the author wrote, the normalizer keeps them on
// purpose, and deleting an author's content to clear a diagnostic line is the
// opposite of what the fixers do. The goal is for dead surface to stop being
// INVISIBLE, not to stop existing. WARN, never FAIL — same contract as the
// Protocol section above.
if (fs.existsSync(homeSquads)) {
  try {
    const { listWorkflowFiles, normalizeWorkflow, readWorkflow } = await import("../../squads/lib/workflow-reader.ts");
    const VESTIGIAL = ["triggers", "trigger_threshold"] as const;
    const perKey = new Map<string, number>(VESTIGIAL.map((k) => [k, 0]));
    let files = 0, squads = 0, workflows = 0;
    for (const slug of fs.readdirSync(homeSquads)) {
      if (slug.startsWith(".")) continue;
      let hit = false;
      for (const file of listWorkflowFiles(path.join(homeSquads, slug))) {
        workflows++;
        // The word is looked for before the file is parsed: most of a library of hundreds never says it.
        if (!/\btrigger(s|_threshold)\b/.test(fs.readFileSync(file.path, "utf8"))) continue;
        const { doc } = readWorkflow(file.path);
        if (!doc) continue;
        const ext = normalizeWorkflow(doc, { stem: file.stem }).canonical.extensions;
        const found = VESTIGIAL.filter((k) => ext[k] !== undefined);
        if (!found.length) continue;
        files++; hit = true;
        for (const k of found) perKey.set(k, (perKey.get(k) ?? 0) + 1);
      }
      if (hit) squads++;
    }
    const spread = VESTIGIAL.filter((k) => (perKey.get(k) ?? 0) > 0).map((k) => `${perKey.get(k)}× \`${k}\``).join(" · ");
    if (files === 0) {
      add("routing: vestigial triggers", "PASS", `${workflows} workflow(s) read, none declares an invocation key the router ignores`);
    } else {
      add("routing: vestigial triggers", "WARN",
        `${files} of ${workflows} workflow(s) in ${squads} squad(s) declare ${spread} — decorative. `
        + `No protocol version defines those keys and no code reads them; routing goes by produces, keywords and example_briefs. `
        + `They are preserved verbatim in \`extensions\` and no fixer removes them: this line exists so the dead surface is visible, not so it gets deleted.`);
    }
  } catch (e) {
    add("routing: vestigial triggers", "WARN", `could not read the workflow library: ${(e as Error).message}`);
  }
}

// Corpus language, because it decides how good the BM25 shortlist can be.
//
// The routers read the digest or the cards and reason, so they route a brief in
// any language against an entity declared in any other. The shortlist (`nrv
// find`, the clone search) is BM25: it matches tokens, and a brief and an
// entity in different languages share none. Measured on 20 held-out paraphrase
// pairs, cross-language parity of the keyword match was 25%.
//
// So this is a progress bar, not an error. A mixed corpus is not broken — it is
// partway to one language, and this says how far.
try {
  const { corpusMix } = await import("../../_shared/lib/corpus-language.ts");
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const mix = corpusMix(req(path.join(SKILLS, "harness", "lib", "registry-loader.js")).loadAll());
  if (!mix) add("corpus: language", "PASS", "no content library — nothing to weigh");
  else if (mix.minorityPct < 10) {
    add("corpus: language", "PASS", `${mix.enPct}% English / ${mix.ptPct}% Portuguese — the keyword shortlists match in either language`);
  } else {
    add("corpus: language", "PASS",
      `${mix.enPct}% English / ${mix.ptPct}% Portuguese · ${mix.queue.length} entities still to translate. `
      + `The routers read, so the language does not decide who executes; the keyword shortlists (nrv find, `
      + `the clone search) match by token, so a request in one language can miss entities declared in the other.`);
  }
} catch (e) {
  add("corpus: language", "WARN", `could not weigh the corpus: ${(e as Error).message}`);
}

// SECTION 7: RECENT DISPATCHES
// Count dispatched projects by REAL marker (business OR squad OR HANDOFF/brief),
// not just `businesses/` — previously a squad dispatch (the starter pack is
// squad-heavy) counted zero and the label lied "HANDOFF.json".
add("recent: dispatched projects", dispatchProjects > 0 ? "PASS" : "WARN",
    dispatchProjects > 0
      ? `${dispatchProjects} dispatch project dir(s) in outputs/ (cwd or ~/.nirvana/outputs)`
      : "no dispatch project dirs in outputs/ (cwd or ~/.nirvana/outputs)");

// SECTION 8: KEY PATCHES APPLIED
const keyFiles: [string, string][] = [
  [path.join(SKILLS, "_shared/lib/handoff.js"), "F1: updateHandoffPhase"],
  [path.join(SKILLS, "businesses/scripts/verify-deliverable.ts"), "F2: verify-deliverable"],
  [path.join(SKILLS, "businesses/lib/loader-cli.py"), "F4: loader-cli wrapper"],
  [path.join(SKILLS, "harness/scripts/quality-gate.ts"), "F9: quality-gate driver"],
  [path.join(SKILLS, "harness/scripts/validate-chain.ts"), "F3 enforcer: validate-chain"],
];
for (const [file, label] of keyFiles) {
  add(`patch: ${label}`, fs.existsSync(file) ? "PASS" : "FAIL", fs.existsSync(file) ? "applied" : `missing ${file}`);
}

// SECTION 9: CONFIG — the effective value and origin of every operational
// setting (_shared/lib/settings-schema.ts), by the same resolution every reader
// uses (env > project > global > engine default > default): one line per key,
// no secrets (the schema holds none). A config file the resolver cannot read is
// a FAIL here, because every reader refuses it the same way.
try {
  const projectRoot = discoverProjectRoot();
  const files: Array<[string, string | null]> = [
    ["project", projectRoot ? projectConfigPath(projectRoot) : null],
    ["global", globalConfigPath()],
    ["engine", engineConfigPath()],
  ];
  const settings = resolveAllSettings(); // refuses a broken file before any line is added
  // Naming the files was not enough: a buyer asked which layer survives an
  // update, because the engine's own config.yaml is replaced on every one and
  // the layer that does survive was documented in an architecture page the
  // product never pointed to. So the line says which is which, and an absent
  // global file says what writes it rather than reading as a fault.
  add("config: files", "PASS", files
    .map(([label, file]) => {
      if (!file) return `${label} (none)`;
      const shown = file.replace(HOME, "~");
      const here = fs.existsSync(file);
      if (label === "global") return `global ${shown}${here ? "" : " (absent)"} — survives nrv update; written by \`nrv config set <key> <value> --global\``;
      if (label === "engine") return `engine ${shown}${here ? "" : " (absent)"} — replaced on every update, never set anything here`;
      return `${label} ${shown}${here ? "" : " (absent)"}`;
    })
    .join(" · "));
  for (const setting of settings) {
    add(`config: ${setting.key}`, "PASS", `${JSON.stringify(setting.value)} (${describeSettingSource(setting).replace(HOME, "~")})`);
  }
} catch (e) {
  add("config: files", "FAIL", `${(e as Error).message} — fix the file; every reader refuses it the same way (nrv config list shows the same error)`);
}

// OUTPUT
/** How many of the lines to fix the closing block repeats. */
const FIX_FIRST_SHOWN = 6;
const passCount = checks.filter(c => c.status === "PASS").length;
const warnCount = checks.filter(c => c.status === "WARN").length;
const failCount = checks.filter(c => c.status === "FAIL").length;
const total = checks.length;

if (json) {
  console.log(JSON.stringify({
    summary: { total, pass: passCount, warn: warnCount, fail: failCount },
    checks,
    runtimes: runtimeRows,
  }, null, 2));
  process.exit(failCount > 0 ? 2 : (warnCount > 0 ? 1 : 0));
}

console.log("");
console.log(c("bold", "  Nirvana-OS Doctor"));
// Whether work can be done here, before anything else: it is what the person came to know.
const programs = runtimeRows.map((row) => row.name);
const programsNamed = programs.length > 4 ? `${programs.slice(0, 3).join(", ")} and ${programs.length - 3} more` : programs.join(", ").replace(/, ([^,]+)$/, " and $1");
console.log(failCount > 0
  ? c("red", `  ✗ Not ready to work: ${failCount} thing${failCount === 1 ? "" : "s"} to fix first`)
  : programs.length ? c("green", `  ✓ Ready to work, on ${programsNamed}`) : c("yellow", "  ⚠ Installed, with no AI program here to do the work"));
console.log(c("dim", `  ${total} checks · ${passCount} pass · ${warnCount} warn · ${failCount} fail`));
console.log("");

let lastCategory = "";
for (const ck of all ? checks : []) {
  const category = ck.name.split(":")[0];
  if (category !== lastCategory) {
    if (lastCategory) console.log("");
    console.log(c("magenta", "  " + category.toUpperCase()));
    lastCategory = category;
  }
  const note = ck.note.replaceAll(HOME, "~");
  const icon = ck.status === "PASS" ? c("green", "✓") : ck.status === "WARN" ? c("yellow", "⚠") : c("red", "✗");
  const detail = ck.name.split(":").slice(1).join(":").trim();
  console.log(`    ${icon} ${c("bold", detail.padEnd(28))} ${c("dim", note)}`);
}

if (all) console.log("");
// The few that need a hand, failures first, each with what to do. After the whole report (`--all`) they come
// again, the first of them, right above the verdict.
const toFix = [...checks.filter((ck) => ck.status === "FAIL"), ...checks.filter((ck) => ck.status === "WARN")];
if (toFix.length) {
  console.log(c("bold", failCount > 0 ? "  FIX FIRST" : "  TO LOOK AT"));
  for (const ck of toFix.slice(0, all ? FIX_FIRST_SHOWN : toFix.length)) {
    console.log(`    ${ck.status === "FAIL" ? c("red", "✗") : c("yellow", "⚠")} ${c("bold", ck.name)}  ${ck.note.replaceAll(HOME, "~")}`);
  }
  const shownToFix = all ? FIX_FIRST_SHOWN : toFix.length;
  if (toFix.length > shownToFix) console.log(c("dim", `    and ${toFix.length - shownToFix} more above`));
  console.log("");
}
if (!all && !brief) {
  const fine = new Map<string, number>();
  for (const ck of checks) if (ck.status === "PASS") fine.set(ck.name.split(":")[0]!, (fine.get(ck.name.split(":")[0]!) ?? 0) + 1);
  console.log(c("bold", "  FINE"));
  let line = "   ";
  for (const [section, count] of fine) {
    const piece = ` ${section} ${count} ·`;
    if (line.length + piece.length > 98) { console.log(c("dim", line)); line = "   "; }
    line += piece;
  }
  console.log(c("dim", line.replace(/ ·$/, "")));
  console.log(c("dim", "    nrv doctor --all shows every line"));
  console.log("");
}
if (failCount > 0) {
  console.log(c("red", `  ✗ ${failCount} critical failure${failCount === 1 ? "" : "s"}. Fix before dispatching anything.`));
  process.exit(2);
} else if (warnCount > 0) {
  console.log(c("yellow", `  ⚠ ${warnCount} thing${warnCount === 1 ? "" : "s"} to look at. None of them stops the work.`));
  process.exit(1);
} else {
  console.log(c("green", "  ✓ Everything is in order."));
  process.exit(0);
}
