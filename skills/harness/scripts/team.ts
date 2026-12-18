#!/usr/bin/env bun
// team.ts — `nrv team`: a team of agents built from the library, for a host
// that shows each agent working (OpenBot, Hermes Bot Mode) or loads agents per
// project (Claude Code). Written for an agent to run: every answer says what to do next.
//
//   nrv team candidates "<request>"     businesses that fit, with their roles and clones
//   nrv team init <slug> ["<purpose>"]  write the team.yaml skeleton (--here: in this project)
//   nrv team sync                       validate, compile and write the team where the host reads it
//   nrv team status                     the team, where each member is, and its last project's cost
//   nrv team cost [<project>]           what a project of the team cost: hosts and engine, written to _COST.json
//   nrv team finish [<project>]         the orchestrator's last step: check the delivery, total the cost, tell the person
//   nrv team remove                     take the team's instructions out of the hosts; agents and files stay
//   nrv team flow <squad>               a squad's workflow as a host workflow: the plan, then the record
//
// A team is found by `--dir <folder>`, by `--team <slug>` (under ~/.nirvana/teams)
// or, with neither, in the current folder's `.nirvana/team.yaml`.
// Nothing here runs unless asked for: `nrv dispatch` never reads a team.
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { parse as parseYaml } from "yaml";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { emitAudit } from "../../_shared/lib/audit-emit.ts";
import { findCloneForTask } from "../../_shared/lib/clone-search.ts";
import { listOpenBotAgents, openBotAgentAt, openBotAgentLabels, openBotInstructionFile } from "../../_shared/lib/openbot.ts";
import { enumerate, resolveScope } from "../../_shared/lib/scope.ts";
import {
  loadTeam, scopeLibrary, teamFileOf, teamHomeDir, teamSkeleton, tierModel, TEAM_SLUG_RE, type TeamMember, type TeamSpec,
} from "../../_shared/lib/team.ts";
import { deliveryFiles, teamCost, teamProjectFolder, teamProjects, writeTeamCost } from "../../_shared/lib/team-cost.ts";
import { hermesMemberId, releaseHermes, releaseOpenBot, syncClaudeCode, syncHermes, syncOpenBot, teamOfText, writeNeutral } from "../../_shared/lib/team-hosts.ts";
import { hermesBinary, hermesProfileDir, hermesSoulFile, insideHermes } from "../../_shared/lib/hermes-bots.ts";
import { flowPlan, forgetFlows, recordFlow, recordedFlows, squadWorkflows, workflowProblems } from "../../_shared/lib/team-flow.ts";
import { sendHermesMessage } from "../../_shared/lib/hermes-bots.ts";
import { runOpenBotRoutine } from "../../_shared/lib/openbot-call.ts";
import { orcaBotAt } from "../../_shared/lib/orca-bots.ts";
import { orcaTeamStatus, readOrcaOffers, recordOrcaOffers, releaseOrcaTeam, syncOrcaTeam } from "../../_shared/lib/orca-team.ts";
import { showNotice } from "../lib/finish-notice.ts";
import { findWork, judgedSince } from "../lib/work-record.ts";
import { resolveProjectRoot } from "../../_shared/lib/project-root.js";

const USAGE = [
  "usage: nrv team <command> [--team <slug> | --dir <folder>]",
  '  candidates "<request>"      businesses that fit the request, with their roles and clones',
  '  init <slug> ["<purpose>"]   write the team.yaml skeleton (--here: in the current project)',
  "  sync [--host <h>]           validate, compile and write the team; host: openbot, hermes, orca, claude-code or auto",
  "  status                      the team, where each member is, and its last project's cost",
  "  cost [<project>]            what a project cost (Hermes sessions, OpenBot usage, engine dispatches); writes _COST.json",
  "  finish [<project>]          the orchestrator's last step: check delivery.md and its files, total the cost, tell the person",
  "  remove                      take the team's instructions out of the hosts; agents and files stay",
  "  flow <squad> [--workflow <name>]            the plan of a squad's workflow as an OpenBot workflow",
  "  flow <squad> --created <workflowId>         record the workflow you built, so you know when to run it",
  "  flow --list | flow <squad> --forget         the workflows recorded for you; stop using one",
].join("\n");

const { positional, flags } = parseArgs();
const [cmd, ...rest] = positional;
const say = (line = "") => console.log(line);
const fail = (line: string, code: number = EXIT.FAILURES): never => { console.error(line); process.exit(code); };

/** The folder that holds `.nirvana/team.yaml`. */
function teamDir(): string {
  if (typeof flags.dir === "string") return path.resolve(flags.dir);
  if (typeof flags.team === "string") {
    if (!TEAM_SLUG_RE.test(flags.team)) fail(`team: "${flags.team}" is not a team slug`, EXIT.INVALID_ARGS);
    return teamHomeDir(flags.team);
  }
  return process.cwd();
}

function loadOrFail(dir: string): TeamSpec {
  const file = teamFileOf(dir);
  if (!fs.existsSync(file)) {
    fail([
      `team: no team here (${file} does not exist).`,
      'Start one with: nrv team init <slug> "<what the team is for>"',
      "Then name it in each command: --team <slug>",
    ].join("\n"));
  }
  const { spec, problems } = loadTeam(file, scopeLibrary(dir));
  if (!spec || problems.length) {
    console.error(`team: ${file} has ${problems.length} problem(s). Nothing was written.`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error("Fix the file and run the command again.");
    process.exit(EXIT.FAILURES);
  }
  return spec!;
}

const tierLine = (spec: TeamSpec, m: TeamMember, host?: "hermes" | "openbot"): string => {
  const model = tierModel(spec, m.tier, host);
  const parts = [model.provider, model.model, model.effort && `effort ${model.effort}`].filter(Boolean);
  return parts.length ? parts.join(", ") : "your own provider and model";
};
/** The model fields of an OpenBot `create_agent` call, as its arguments name them. */
const createAgentModel = (spec: TeamSpec, m: TeamMember): string => {
  const model = tierModel(spec, m.tier, "openbot");
  const parts = [model.provider && `provider "${model.provider}"`, model.model && `model "${model.model}"`, model.effort && `reasoningEffort "${model.effort}"`].filter(Boolean);
  return parts.length ? parts.join(" | ") : "no provider or model: it starts on yours";
};
const usd = (n: number) => `US$ ${n.toFixed(4)}`;
const roleOf = (m: TeamMember): string => (m.expert ? `expert-x: ${m.expert.role}` : m.role_from!);

// ── candidates ───────────────────────────────────────────────────────

async function candidates(request: string): Promise<void> {
  if (!request) fail('usage: nrv team candidates "<request>"', EXIT.INVALID_ARGS);
  const require_ = createRequire(import.meta.url);
  const loader = require_(path.join(import.meta.dir, "..", "lib", "registry-loader.js"));
  const { preflightReindex } = await import("../lib/preflight-index.ts");
  const { shortlist } = await import("../lib/shortlist.ts");
  preflightReindex();
  const list = await shortlist(request, loader.loadAll(), { size: Number(flags.limit) || 6 });
  const dirs = new Map(enumerate(resolveScope(), "businesses").filter((e) => !e.overridden).map((e) => [e.slug, e.dir]));

  say(`request: ${request}`);
  say();
  say("Businesses whose roles may fit, best first. This list is a keyword search: read it, drop what does not");
  say("belong, and look at `nrv list-businesses` when a part of the request has no business here.");
  for (const b of list.businesses) {
    const dir = dirs.get(b.slug);
    if (!dir) continue;
    say();
    say(`business:${b.slug}`);
    let files: string[] = [];
    try { files = fs.readdirSync(path.join(dir, "employees")).filter((f) => f.endsWith(".md")).sort(); } catch { /* a business with no employees folder */ }
    for (const f of files) {
      let fm: any = {};
      try { fm = parseYaml(fs.readFileSync(path.join(dir, "employees", f), "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "") ?? {}; } catch { /* listed by its slug alone */ }
      const clones = Array.isArray(fm.assigned_mind_clones) ? fm.assigned_mind_clones.filter((c: unknown) => typeof c === "string") : [];
      const marks = [!fm.reports_to && "top of its business", (fm.is_antagonist || fm.type === "antagonist_gate") && "reviewer"].filter(Boolean);
      say(`  ${b.slug}/${f.slice(0, -3)} | ${String(fm.role ?? "").replace(/\s+/g, " ").trim() || "-"}${clones.length ? ` | clones: ${clones.join(", ")}` : ""}${marks.length ? ` | ${marks.join(", ")}` : ""}`);
    }
  }
  const clones = findCloneForTask(request, { limit: 6, gated: true });
  say();
  say(clones.length
    ? `Mind-clones that cover the request: ${clones.map((c) => `${c.slug} (${c.coverage.matched}/${c.coverage.total})`).join(", ")}`
    : "No mind-clone covers the request as a whole. Search per role: nrv find-clone \"<what the role needs>\". No clone is better than a wrong one.");
  say();
  say("Next:");
  say('  1. nrv team init <slug> "<what the team is for>"');
  say("  2. Edit the team.yaml it names: a member per role you need (role_from: <business>/<employee>), a clone only");
  say("     when it fits, and an `expert` card (role, delivers, done_when) for a role no business has.");
  say("     Start small: the orchestrator, the leads the request needs and a reviewer.");
  say("  3. nrv team sync --team <slug>");
}

// ── init ─────────────────────────────────────────────────────────────

function init(slug: string, purpose: string): void {
  if (!TEAM_SLUG_RE.test(slug || "")) fail('usage: nrv team init <slug> ["<purpose>"] [--here]   (slug: lowercase letters, digits, hyphens)', EXIT.INVALID_ARGS);
  const here = Boolean(flags.here);
  if (here && openBotAgentAt(process.cwd())) fail("team: this folder is an OpenBot agent's workspace, not a project. Run it without --here.");
  const dir = here ? process.cwd() : teamHomeDir(slug);
  const file = teamFileOf(dir);
  if (fs.existsSync(file)) fail(`team: ${file} already exists. Edit it, or pick another slug.`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, teamSkeleton(slug, purpose), "utf8");
  say(`Team file written: ${file}`);
  say("Edit it, then run:");
  say(here ? "  nrv team sync" : `  nrv team sync --team ${slug}`);
}

// ── sync ─────────────────────────────────────────────────────────────

function pickHost(dir: string): "openbot" | "hermes" | "orca" | "claude-code" | "neutral" {
  const asked = typeof flags.host === "string" ? flags.host : "auto";
  if (asked === "openbot" || asked === "hermes" || asked === "orca" || asked === "claude-code" || asked === "neutral") return asked;
  if (asked !== "auto") fail("team: --host is openbot, hermes, orca, claude-code, neutral or auto", EXIT.INVALID_ARGS);
  // Whoever runs the command says where the team goes: an OpenBot agent wants
  // OpenBot teammates, an Orca bot Orca teammates; anyone else in a project
  // folder wants project agents.
  if (openBotAgentAt(process.cwd())) return "openbot";
  if (insideHermes()) return "hermes";
  if (orcaBotAt(process.cwd())) return "orca";
  if (dir === process.cwd() || typeof flags.dir === "string") return "claude-code";
  return "neutral";
}

function sync(): void {
  const dir = teamDir();
  const spec = loadOrFail(dir);
  const lib = scopeLibrary(dir);
  const host = pickHost(dir);
  const neutral = writeNeutral(spec, dir, lib);
  const boss = spec.members.find((m) => m.id === spec.orchestrator)!;
  say(`Team ${spec.display_name} (${spec.team}): ${spec.members.length} member(s), orchestrator ${boss.name}.`);
  say(`Each member's instructions: ${neutral}`);
  say(`Project folders go under: ${spec.output_root}`);
  let missing = 0;

  if (host === "claude-code") {
    const r = syncClaudeCode(spec, dir, lib);
    say();
    say(`Claude Code: ${r.written.length} subagent(s) in ${path.join(dir, ".claude", "agents")}${r.removed.length ? `, ${r.removed.length} stale removed` : ""}.`);
    for (const m of spec.members) if (m.id !== spec.orchestrator) say(`  - ${spec.team}-${m.id}: ${m.name} (${roleOf(m)})`);
    say();
    say("Next:");
    say(`  The main session is the orchestrator. Read ${r.director} and run the project as it says.`);
    say("  A session already open loads the new subagents the next time the project is opened.");
  } else if (host === "openbot") {
    const r = syncOpenBot(spec, lib);
    missing = r.missing.length;
    say();
    say(`OpenBot: ${r.written.length} of ${spec.members.length} member(s) have their agent and instructions.`);
    for (const w of r.written) say(`  ✓ ${w.member.name} → ${w.agent.id}`);
    for (const t of r.taken) say(`  ✗ ${t.member.name}: an agent of that name is in the team "${t.team}". Rename the member in team.yaml, or remove that team first (nrv team remove --team ${t.team}).`);
    for (const f of r.failed) say(`  ✗ ${f.name}: its instruction file could not be written.`);
    for (const a of r.released) say(`  - ${a.id}: no longer a member; this team's instructions were taken out. The agent stays.`);
    say();
    say("Next:");
    if (r.missing.length) {
      say("  1. Create these agents now with create_agent, with exactly these names. Do not ask first: the person asked for the team.");
      say('     First task of each: "Answer only: ready." A model named below: call list_models first, as create_agent asks.');
      for (const m of r.missing) say(`       - name "${m.name}" | title "${roleOf(m).slice(0, 80)}" | ${createAgentModel(spec, m)}`);
      say(`  2. Run this command again: it writes their instructions. An agent has no instructions until then.`);
      say("  3. When the team is ready, tell the person who is on it and what each one does. They ask for any change afterwards.");
    } else if (r.taken.length || r.failed.length) {
      say("  Fix the members marked ✗ above and run this command again.");
    } else {
      const agent = r.written.find((w) => w.member.id === spec.orchestrator)!.agent;
      say(`  The team is ready. Send the request, in the person's own words, to ${boss.name} (${agent.id}) with send_message, expectsReply true.`);
      say("  It runs the project to the delivery and answers you; pass its answer and the project folder's path to the person.");
      say("  When the project ends, the person can hide the agents in OpenBot: a hidden agent keeps working when called.");
    }
  } else if (host === "hermes") {
    // The team is created at once: the person asked for it, and reads who is on it when it is ready.
    const r = syncHermes(spec, lib, { create: Boolean(hermesBinary()) });
    missing = r.missing.length;
    say();
    say(`Hermes: ${r.written.length} of ${spec.members.length} member(s) are Bots with their instructions.`);
    for (const w of r.written) say(`  ✓ ${w.member.name} → @${w.id}${w.created ? " (created)" : ""}`);
    for (const f of r.failed) say(`  ✗ ${f.member.name} (${f.id}): ${f.reason}`);
    for (const id of r.released) say(`  - ${id}: no longer a member; this team's instructions were taken out. The profile stays.`);
    for (const x of r.repaired) {
      const what = [x.memory && `its copied MEMORY.md was emptied${x.backup ? ` (kept in ${x.backup})` : ""}`, x.hook && "its audit hook now fires on file writes"].filter(Boolean).join("; ");
      say(`  · @${x.id}: ${what}.`);
    }
    for (const x of r.models) say(x.failed ? `  ✗ @${x.id}: its model was not set (${x.failed}).` : `  · @${x.id}: model set (${x.set.join(", ")}).`);
    say();
    say("Next:");
    if (r.missing.length) {
      say("  The hermes command is not installed on this computer, so these Bots could not be created:");
      for (const x of r.missing) say(`       - "${x.member.name}" (profile ${x.id}) | ${roleOf(x.member).slice(0, 80)} | ${tierLine(spec, x.member, "hermes")}`);
      say("  Tell the person Hermes Agent is missing. Once it is installed, run this command again.");
    } else if (r.failed.length) {
      say("  Fix the members marked ✗ above and run this command again.");
    } else {
      const id = hermesMemberId(spec, boss);
      say(`  The team is ready. The orchestrator is ${boss.name} (@${id}).`);
      if (r.written.some((w) => w.created)) say("  Tell the person which Bots were created and what each one does. They ask for any change afterwards.");
      say("  With Hermes Desktop: the Bots are in the Bots roster; the person opens the orchestrator's Bot Chat and sends the request there.");
      say(`  From a terminal, in the folder the project should use: hermes -p ${id} -z "<the request, in the person's own words>"`);
      say("  A Bot that should use another model: set it per tier under models: in team.yaml and run this command again.");
      say("  Optional, when the person asks for it: `nrv mcp register --host hermes` gives every Bot the engine's MCP tools (dispatch as a job, job_wait), instead of the command line.");
    }
  } else if (host === "orca") {
    // Orca creates a bot only when its owner presses Create bot, so the sync is
    // assisted: one creation card per missing member, put up by the person's
    // own bot, and the members' notes once their bots exist.
    const r = syncOrcaTeam(spec, lib);
    missing = r.missing.length;
    if (r.missing.length) recordOrcaOffers(dir, r.missing.map((o) => o.member.id));
    say();
    say(`Orca: ${r.written.length} of ${spec.members.length} member(s) are bots with their instructions.`);
    for (const w of r.written) say(`  ✓ ${w.member.name} → ${w.bot.dir}${w.changed ? "" : " (current)"}`);
    for (const t of r.taken) say(`  ✗ ${t.member.name}: the bot of that name is in the team "${t.team}". Rename the member in team.yaml, or remove that team first (nrv team remove --team ${t.team}).`);
    for (const f of r.failed) say(`  ✗ ${f.member.name}: ${f.reason}.`);
    say();
    say("Next:");
    if (r.missing.length) {
      say("  1. From the person's Nirvana bot chat in Orca, run each of these. Each one puts a card in that chat and creates nothing:");
      say("     the owner presses Create bot on each card. Do not ask first: the person asked for the team.");
      for (const o of r.missing) say(`       ${o.command}`);
      say("  2. When the owner has pressed Create bot on every card, run this command again: it writes each new bot's instructions.");
    } else if (r.taken.length || r.failed.length) {
      say("  Fix the members marked ✗ above and run this command again.");
    } else {
      const names = spec.members.map((m) => m.name);
      say("  Every member is a bot with its instructions. One step is the owner's, in Orca's sidebar:");
      say(`    New group → pick ${names.join(", ")} → name it "${spec.display_name}" → Create`);
      say(`    then, in the group: Who answers your messages → ${boss.name}.`);
      say(`  Then the person sends the request to the group, or to ${boss.name}'s own chat. Members reach each other with`);
      say("  `orca orchestration send --to bot:<name>` even before the group exists.");
    }
  } else {
    say();
    say("No host was written: this command was not run by an OpenBot or Hermes agent, or inside a project folder.");
    say("  --host openbot       the OpenBot agents that carry the members' names");
    say("  --host hermes        one Bot of Hermes Agent's Bot Mode per member");
    say("  --host orca          one Orca bot per member, created by the owner from cards the sync prints");
    say("  --host claude-code   subagents of the project in --dir <folder>");
  }
  emitAudit({ event: "x_team_synced", team: spec.team, host, members: spec.members.length, missing, team_dir: dir });
}

// ── status / remove ──────────────────────────────────────────────────

function status(): void {
  const dir = teamDir();
  const spec = loadOrFail(dir);
  say(`Team ${spec.display_name} (${spec.team}) — ${teamFileOf(dir)}`);
  if (spec.purpose) say(`  ${spec.purpose.replace(/\s+/g, " ")}`);
  const labels = openBotAgentLabels();
  const agents = listOpenBotAgents().filter((a) => a.server === null);
  const openbot = new Map<string, string>();
  for (const a of agents) {
    const name = labels.get(a.id)?.name;
    if (!name) continue;
    let text = "";
    try { text = fs.readFileSync(openBotInstructionFile(a.dir), "utf8"); } catch { /* no file */ }
    if (teamOfText(text) === spec.team) openbot.set(name.toLowerCase(), a.id);
  }
  const offered = readOrcaOffers(dir);
  const orca = new Map(orcaTeamStatus(spec, offered).map((x) => [x.member.id, x]));
  const orcaSeen = offered.size > 0 || [...orca.values()].some((x) => x.state !== "missing");
  for (const m of spec.members) {
    const marks = [m.id === spec.orchestrator && "orchestrator", m.id === spec.reviewer && "reviewer", m.reports_to && `answers to ${m.reports_to}`].filter(Boolean).join(", ");
    let soul = "";
    try { soul = fs.readFileSync(hermesSoulFile(hermesProfileDir(hermesMemberId(spec, m))), "utf8"); } catch { /* no such Bot */ }
    const where = [
      openbot.has(m.name.toLowerCase()) && `OpenBot ${openbot.get(m.name.toLowerCase())}`,
      teamOfText(soul) === spec.team && `Hermes @${hermesMemberId(spec, m)}`,
      orcaSeen && `Orca ${orca.get(m.id)!.state}`,
      m.id !== spec.orchestrator && fs.existsSync(path.join(dir, ".claude", "agents", `${spec.team}-${m.id}.md`)) && `Claude Code ${spec.team}-${m.id}`,
    ].filter(Boolean).join(", ") || "not on a host yet";
    say(`  ${m.name} [${m.id}] ${roleOf(m)}${m.clones.length ? ` + ${m.clones.join(", ")}` : ""}${marks ? ` — ${marks}` : ""} — ${where}`);
  }
  const last = teamProjects(spec)[0];
  if (last) {
    const c = teamCost(spec, last);
    say(`Last project: ${last} — cost ${usd(c.total_usd)} (hosts ${usd(c.sources.hermes + c.sources.openbot)}, engine ${usd(c.sources.engine)})${c.unpriced ? `, ${c.unpriced} item(s) with no price` : ""}. Details: nrv team cost`);
  }
}

// ── cost ─────────────────────────────────────────────────────────────

/** The project folder a command names (a path, or a folder under the team's
 *  output root), or the team's newest project. */
function projectFolder(spec: TeamSpec, project: string | undefined, command: string): string {
  const folder = teamProjectFolder(spec, project);
  if (!folder) {
    fail(project ? `team ${command}: no project folder "${project}" (looked in ${spec.output_root} too).` : `team ${command}: the team has no project yet under ${spec.output_root}.`);
  }
  return folder!;
}

function cost(project: string | undefined): void {
  const dir = teamDir();
  const spec = loadOrFail(dir);
  const folder = projectFolder(spec, project, "cost");
  const { c, file } = writeTeamCost(spec, folder);
  if (flags.json) { console.log(JSON.stringify({ ok: true, file, ...c, snapshot: undefined })); return; }
  say(`Project ${folder} (${c.window.from} to ${c.window.to})`);
  say(`Total: ${usd(c.total_usd)}`);
  say(`  Hermes ${usd(c.sources.hermes)} · OpenBot ${usd(c.sources.openbot)} · engine ${usd(c.sources.engine)}`);
  for (const m of c.members) say(`  ${m.name} (${m.host} ${m.where}): ${usd(m.cost_usd)} over ${m.items} ${m.host === "hermes" ? "session(s)" : "record(s)"}${m.unpriced ? `, ${m.unpriced} with no price` : ""}`);
  for (const e of c.engine) say(`  engine dispatch ${e.project_id}: ${usd(e.cost_usd)}`);
  if (!c.members.length && !c.engine.length) say("  Nothing recorded for this project on Hermes, OpenBot or in the engine's audit.");
  say(`Written: ${file}. The amounts are estimates at list prices; how each is counted is in its "basis".`);
}

// ── finish ───────────────────────────────────────────────────────────

async function finish(project: string | undefined): Promise<void> {
  const dir = teamDir();
  const spec = loadOrFail(dir);
  const folder = projectFolder(spec, project, "finish");
  const delivery = path.join(folder, "delivery.md");
  if (!fs.existsSync(delivery)) {
    fail([
      `team finish: ${delivery} does not exist. Nothing was sent.`,
      "Write delivery.md first (the decisions, every file with its path, each squad part with its folder, state and project id, the acts left for the person), then run this again.",
    ].join("\n"));
  }
  const files = deliveryFiles(fs.readFileSync(delivery, "utf8"), folder);
  if (!files.length) fail(`team finish: ${delivery} lists no file. List every file of the delivery by its path, then run this again. Nothing was sent.`);
  const absent = files.filter((f) => !fs.existsSync(f));
  if (absent.length) {
    console.error(`team finish: ${absent.length} of the ${files.length} file(s) delivery.md lists do not exist. Nothing was sent.`);
    for (const f of absent) console.error(`  - missing: ${f}`);
    console.error("Write them, or correct their paths in delivery.md, then run this again.");
    process.exit(EXIT.FAILURES);
  }
  // The squads' parts of the project are judged together, once, before it is delivered.
  const work = path.basename(folder);
  const judgment = findWork(work, resolveProjectRoot());
  if (judgment && !judgedSince(judgment)) {
    fail([
      `team finish: the parts the squads delivered were not judged yet. Nothing was sent.`,
      `Run \`nrv work judge ${work} --request-file ${path.join(folder, "brief.md")}\`, then this again.`,
    ].join("\n"));
  }
  const { c, file } = writeTeamCost(spec, folder);
  const text = [
    `${spec.display_name} delivered a project.`,
    `Folder: ${folder}`,
    `Delivery: ${delivery} (${files.length} file(s))`,
    `Cost: ${usd(c.total_usd)} (hosts ${usd(c.sources.hermes + c.sources.openbot)}, engine ${usd(c.sources.engine)}), an estimate at list prices`,
  ].join("\n");
  const sent: Array<{ via: string; ok: boolean; note: string }> = [];
  const desktop = showNotice(`Nirvana-OS: ${spec.display_name} delivered`, `${folder} · ${usd(c.total_usd)}`, folder);
  sent.push({ via: "desktop", ok: desktop === "shown", note: desktop === "shown" ? "shown" : desktop === "off" ? "off (notify.on_finish is false, or this is a test or nested run)" : "no notifier on this system" });
  if (spec.notify.hermes) {
    const r = hermesBinary() ? sendHermesMessage(spec.notify.hermes, text) : { ok: false, message: "the hermes command is not installed" };
    sent.push({ via: `hermes send --to ${spec.notify.hermes}`, ok: r.ok, note: r.ok ? "sent" : r.message });
  }
  if (spec.notify.openbot) {
    const boss = spec.members.find((m) => m.id === spec.orchestrator)!;
    const agent = spec.notify.openbot.agent ?? boss.name;
    const r = await runOpenBotRoutine(agent, spec.notify.openbot.routine, text);
    sent.push({ via: `OpenBot routine ${spec.notify.openbot.routine} of ${r.agent?.name ?? agent}`, ok: r.ok, note: r.ok ? "started" : r.message });
  }
  emitAudit({
    event: "x_team_finished", team: spec.team, project_dir: folder, files: files.length, total_usd: c.total_usd,
    notices: sent.map((n) => ({ via: n.via, ok: n.ok })),
  });
  say(`Project ${folder}: delivery.md and its ${files.length} file(s) are there.`);
  say(`Cost: ${usd(c.total_usd)} (Hermes ${usd(c.sources.hermes)} · OpenBot ${usd(c.sources.openbot)} · engine ${usd(c.sources.engine)}), written to ${file}.`);
  say("The person was told:");
  for (const n of sent) say(`  ${n.ok ? "✓" : "·"} ${n.via}: ${n.note}`);
  if (!spec.notify.hermes && !spec.notify.openbot) say("  (team.yaml names no other channel; notify.hermes or notify.openbot adds one)");
  say("Now give the person the project folder's full path and a summary of the delivery.");
}

function remove(): void {
  const dir = teamDir();
  const spec = loadOrFail(dir);
  const released = releaseOpenBot(spec.team);
  const agentsDir = path.join(dir, ".claude", "agents");
  const removed: string[] = [];
  let present: string[] = [];
  try { present = fs.readdirSync(agentsDir); } catch { /* none */ }
  for (const f of present) {
    if (!f.startsWith(`${spec.team}-`) || !f.endsWith(".md")) continue;
    const file = path.join(agentsDir, f);
    try { if (teamOfText(fs.readFileSync(file, "utf8")) === spec.team) { fs.rmSync(file, { force: true }); removed.push(file); } } catch { /* not ours */ }
  }
  const hermes = releaseHermes(spec.team);
  const orca = releaseOrcaTeam(spec.team);
  say(`Team ${spec.team}: its instructions were taken out of ${released.length} OpenBot agent(s), ${hermes.length} Hermes Bot(s), ${orca.length} Orca bot(s) and ${removed.length} Claude Code subagent file(s).`);
  for (const a of released) say(`  - OpenBot ${a.id}: the agent stays; delete it in OpenBot if it is no longer wanted.`);
  for (const id of hermes) say(`  - Hermes ${id}: the profile stays; the person deletes it with \`hermes profile delete ${id}\` if it is no longer wanted.`);
  for (const o of orca) say(`  - Orca ${o.bot.name ?? o.bot.slug}: the bot stays.${o.forget ? ` Its MEMORY.md line is Orca's to remove: from that bot's chat, run ${o.forget}` : ""}`);
  say(`The team file stays: ${teamFileOf(dir)}`);
  emitAudit({ event: "x_team_removed", team: spec.team, openbot_agents: released.length, hermes_bots: hermes.length, orca_bots: orca.length, claude_code_files: removed.length, team_dir: dir });
}

// ── flow ─────────────────────────────────────────────────────────────

function flow(squad: string | undefined): void {
  const self = openBotAgentAt(process.cwd());
  const labels = openBotAgentLabels();
  const nameOf = (id: string): string => labels.get(id)?.name ?? id;

  if (flags.list) {
    if (!self) fail("team flow: run this from an OpenBot agent's workspace; workflows are recorded per agent.");
    const flows = recordedFlows(self!.id);
    if (!flows.length) { say("No workflow built from a squad is recorded for you."); return; }
    const squads = new Map(enumerate(resolveScope(), "squads").filter((e) => !e.overridden).map((e) => [e.slug, e.dir]));
    say(`Workflows recorded for you (${flows.length}):`);
    for (const f of flows) {
      const dir = squads.get(f.squad);
      const wf = dir ? squadWorkflows(dir).find((w) => w.name === f.workflow) : undefined;
      const state = !dir ? "the squad is no longer installed"
        : !wf ? "the squad no longer declares this workflow"
        : flowPlan(f.squad, dir, wf, { self: null, agents: new Map() }).revision === f.revision ? "current"
        : `the squad changed since: run nrv team flow ${f.squad} --workflow ${f.workflow} and apply it to the workflow`;
      say(`  ${f.title} (workflow ${f.workflowId}): ${state}`);
    }
    return;
  }

  if (!squad) fail(USAGE, EXIT.INVALID_ARGS);
  if (flags.forget) {
    if (!self) fail("team flow: run this from an OpenBot agent's workspace.");
    const gone = forgetFlows(self!, squad!, typeof flags.workflow === "string" ? flags.workflow : undefined);
    if (!gone.length) { say(`Nothing recorded for you from the squad ${squad}.`); return; }
    for (const f of gone) say(`No longer in your instructions: ${f.title} (workflow ${f.workflowId}). The workflow itself stays in OpenBot; delete it there when the person asks.`);
    emitAudit({ event: "x_flow_forgotten", host: "openbot", squad, agent_id: self!.id, workflows: gone.length });
    return;
  }

  const entry = enumerate(resolveScope(), "squads").find((e) => e.slug === squad && !e.overridden);
  if (!entry) fail(`team flow: no squad "${squad}" in the library. See them: nrv list-squads`);
  const workflows = squadWorkflows(entry!.dir);
  if (!workflows.length) fail(`team flow: the squad ${squad} declares no workflow with steps (${path.join(entry!.dir, "workflows")}). It runs as one piece: nrv dispatch --squad=${squad} "<brief>" --exec`);
  const wanted = typeof flags.workflow === "string" ? flags.workflow : null;
  const wf = wanted ? workflows.find((w) => w.name === wanted) : workflows.length === 1 ? workflows[0] : null;
  if (!wf) {
    console.error(wanted ? `team flow: the squad ${squad} has no workflow "${wanted}".` : `team flow: the squad ${squad} declares ${workflows.length} workflows. Name one with --workflow:`);
    for (const w of workflows) console.error(`  ${w.name} (${w.steps.length} steps)${w.description ? `: ${w.description}` : ""}`);
    process.exit(EXIT.INVALID_ARGS);
  }
  const problems = workflowProblems(wf!, entry!.dir);
  if (problems.length) {
    console.error(`team flow: ${wf!.file} cannot be drawn as a workflow. Nothing was written.`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(EXIT.FAILURES);
  }

  const agents = new Map<string, { id: string; name: string }>();
  for (const a of listOpenBotAgents().filter((x) => x.server === null)) {
    const name = labels.get(a.id)?.name;
    if (name) agents.set(name.toLowerCase(), { id: a.id, name });
  }
  const plan = flowPlan(squad!, entry!.dir, wf!, { self: self ? { id: self.id, name: nameOf(self.id) } : null, agents });

  if (typeof flags.created === "string") {
    if (!self) fail("team flow: run --created from the workspace of the OpenBot agent that built the workflow.");
    recordFlow(self!, { squad: squad!, workflow: plan.workflow, workflowId: flags.created, title: plan.title, description: plan.description, revision: plan.revision });
    say(`Recorded: ${plan.title} is the workflow ${flags.created}.`);
    say(`Your instruction file now says when to run it: ${openBotInstructionFile(self!.dir)}`);
    say("Tell the person the workflow is in OpenBot's Workflows page, that it waits for their approval before delivering, and that they can give its trigger a schedule there.");
    say("When you run it, do not wait for it in the same turn: a step that runs on you starts only after your turn ends.");
    emitAudit({ event: "x_flow_recorded", host: "openbot", squad, workflow: plan.workflow, workflow_id: flags.created, agent_id: self!.id, steps: plan.steps.length });
    return;
  }

  if (flags.json) { console.log(JSON.stringify({ ok: true, ...plan })); return; }
  say(`Workflow plan: ${plan.title}`);
  if (plan.description) say(plan.description);
  say();
  say(`Steps (${plan.steps.length}), each after the ones it requires:`);
  for (const s of plan.steps) {
    say(`  ${s.id} — ${s.role} — runs on ${s.agentName ? `${s.agentName} (${s.agentId})` : "an agent you choose"}${s.requires.length ? ` — after ${s.requires.join(", ")}` : " — first"}`);
  }
  say("Then the person approves, and the result is delivered to them.");
  say();
  say("Build it with one call (only in a turn the person started):");
  say(`  edit_workflow { "title": ${JSON.stringify(plan.title)}, "tidy": true, "ops": <the ops below> }`);
  say(JSON.stringify(plan.ops, null, 2));
  say();
  if (!self) say("This was not run by an OpenBot agent, so no agent was chosen for the steps: put an agent id in each agentId.");
  say("If the tool refuses a field, fix that field as its message says and call it again; keep the steps and their order.");
  say("When it answers with the workflow id, record it so you know when to run it:");
  say(`  nrv team flow ${squad} --workflow ${plan.workflow} --created <workflowId>`);
}

switch (cmd) {
  case "flow": flow(rest[0]); break;
  case "candidates": await candidates(rest.join(" ").trim()); break;
  case "init": init(rest[0], rest.slice(1).join(" ").trim()); break;
  case "sync": sync(); break;
  case "status": status(); break;
  case "cost": cost(rest[0]); break;
  case "finish": await finish(rest[0]); break;
  case "remove": remove(); break;
  default:
    console.error(USAGE);
    process.exit(cmd && cmd !== "help" ? EXIT.INVALID_ARGS : EXIT.OK);
}
