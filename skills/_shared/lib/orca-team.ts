// orca-team.ts — a team whose members are Orca bots, set up with the owner.
//
// Orca creates a bot only when its owner presses Create bot, and a bot group
// only in the sidebar. What the engine can do is documented: a bot already in
// Orca puts a creation card in its own chat with
// `orca bot create --offer --name … --purpose …` (agent-context, 1.4.272), and
// a bot's facts from outside belong in `memory/<topic>.md` with one line in
// MEMORY.md, as orca-bots.ts already does for the Nirvana note.
//
// So the sync is assisted, in two passes:
//   1. for each member with no bot of that name, one ready `--offer` command,
//      for the person's Nirvana bot to run from its chat; the owner presses
//      Create bot on each card;
//   2. for each member whose bot now exists, `memory/nirvana-team-<team>.md`
//      with its instructions and one line in its MEMORY.md, once; then the
//      steps of the group, which the owner makes by hand.
//
// Never written: AGENTS.md, CLAUDE.md and bot.json (Orca's) and SOUL.md (the
// owner's). A bot is matched by the name in its bot.json, never by its folder:
// Orca strips accents from folder names (1.4.273). The bots folder is
// `orcaBotsRoot()`, which NIRVANA_ORCA_BOTS_DIR moves.
import * as fs from "node:fs";
import * as path from "node:path";
import { listOrcaBots, withMemoryLine, type OrcaBot } from "./orca-bots.ts";
import { compileMember, type TeamLibrary, type TeamMember, type TeamSpec } from "./team.ts";

/** The field limits of a creation card (Orca's bot proposal seed). */
export const ORCA_OFFER_LIMITS = { purpose: 200, watches: 300, does: 500, reports: 200 } as const;

const TOPIC_MARKER_RE = /<!-- nirvana-os:orca-team:v\d+ ([a-z0-9-]+) -->/;
const topicMarker = (team: string) => `<!-- nirvana-os:orca-team:v1 ${team} -->`;

export const orcaTeamTopicFile = (team: string): string => `nirvana-team-${team}.md`;
const pointer = (team: string): string => `memory/${orcaTeamTopicFile(team)}`;

const key = (name: string): string => name.normalize("NFC").trim().toLocaleLowerCase();
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
/** A field cut to its limit at a word, never past it. */
export function fitField(text: string, max: number): string {
  const t = oneLine(text);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** One argument for the shell a bot runs commands in: PowerShell on Windows,
 *  a POSIX shell elsewhere. Single quotes in both, so `$` and backticks stay text. */
export function shellArg(a: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `'${a.replace(/'/g, "''")}'` : `'${a.replace(/'/g, `'\\''`)}'`;
}

export interface OrcaOffer { member: TeamMember; argv: string[]; command: string }

/** The creation card a member needs, as the command a bot runs from its chat. */
export function orcaOffer(spec: TeamSpec, m: TeamMember, platform: NodeJS.Platform = process.platform): OrcaOffer {
  const lead = spec.members.find((x) => x.id === m.reports_to);
  const boss = spec.members.find((x) => x.id === spec.orchestrator)!;
  const role = m.expert ? m.expert.role : `the role ${m.role_from}`;
  const does = m.expert
    ? `${m.expert.delivers}. Done when: ${m.expert.done_when}.`
    : `Works as ${m.role_from} in ${spec.display_name}.`;
  const fields = {
    purpose: fitField(`${m.name} of ${spec.display_name}: ${role}.`, ORCA_OFFER_LIMITS.purpose),
    watches: fitField(m.id === spec.orchestrator
      ? `Requests for ${spec.display_name}, and the answers of its members.`
      : `Tasks from ${(lead ?? boss).name}, in its chat or the team's group room.`, ORCA_OFFER_LIMITS.watches),
    does: fitField(`${does} Its full instructions come from Nirvana-OS, in ${pointer(spec.team)}.`, ORCA_OFFER_LIMITS.does),
    reports: fitField(m.id === spec.orchestrator ? "Here, to the person, with the project folder." : `Here, to ${(lead ?? boss).name}.`, ORCA_OFFER_LIMITS.reports),
  };
  const argv = ["orca", "bot", "create", "--offer", "--name", m.name, "--purpose", fields.purpose, "--watches", fields.watches, "--does", fields.does, "--reports", fields.reports];
  return { member: m, argv, command: argv.map((a, i) => (i < 4 || a.startsWith("--") ? a : shellArg(a, platform))).join(" ") };
}

export interface OrcaTeamSync {
  /** Members whose bot exists and now carries the team note. */
  written: Array<{ member: TeamMember; bot: OrcaBot; changed: boolean }>;
  /** Members with no bot of that name: one creation card each. */
  missing: OrcaOffer[];
  /** Members whose name belongs to a bot that carries another team's note. */
  taken: Array<{ member: TeamMember; bot: OrcaBot; team: string }>;
  /** Members whose bot could not be written, with why. */
  failed: Array<{ member: TeamMember; bot: OrcaBot; reason: string }>;
}

/** The team whose note a bot carries, or null. */
function teamNoteOf(bot: OrcaBot, team?: string): string | null {
  let names: string[] = [];
  try { names = fs.readdirSync(path.join(bot.dir, "memory")); } catch { return null; }
  for (const f of names.sort()) {
    if (!/^nirvana-team-[a-z0-9-]+\.md$/.test(f)) continue;
    try {
      const found = TOPIC_MARKER_RE.exec(fs.readFileSync(path.join(bot.dir, "memory", f), "utf8"))?.[1] ?? null;
      if (found && (!team || found !== team)) return found;
    } catch { /* unreadable: not ours */ }
  }
  return null;
}

/** The bots of this computer by the name in their bot.json. */
function botsByName(home?: string): Map<string, OrcaBot> {
  const out = new Map<string, OrcaBot>();
  for (const b of listOrcaBots(home)) if (b.name && !out.has(key(b.name))) out.set(key(b.name), b);
  return out;
}

function memberNote(spec: TeamSpec, m: TeamMember, lib: TeamLibrary): string {
  const ref = (x: TeamMember) => `**${x.name}** (\`bot:${x.name}\`)`;
  return [
    topicMarker(spec.team),
    "<!-- The Nirvana-OS engine wrote this note and rewrites it on `nrv team sync --host orca`. -->",
    compileMember(spec, m, { host: "orca", lib, ref }).trimEnd(),
    "",
  ].join("\n");
}

/** The owner's calendar day, as Orca dates a MEMORY.md line. */
const today = (now: Date): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

/** The MEMORY.md line, in the form Orca keeps its lines: `- <day> <fact>`. */
export function orcaTeamMemoryLine(spec: TeamSpec, m: TeamMember, now: Date = new Date()): string {
  return `- ${today(now)} You are ${m.name} in the team ${spec.display_name}; how you work in it is in ${pointer(spec.team)}.`;
}

/** Write each member's note into the bot that carries its name, and the
 *  creation card of each member with no bot. Idempotent. */
export function syncOrcaTeam(spec: TeamSpec, lib: TeamLibrary, opts: { home?: string; now?: Date; platform?: NodeJS.Platform } = {}): OrcaTeamSync {
  const out: OrcaTeamSync = { written: [], missing: [], taken: [], failed: [] };
  const bots = botsByName(opts.home);
  for (const m of spec.members) {
    const bot = bots.get(key(m.name));
    if (!bot) { out.missing.push(orcaOffer(spec, m, opts.platform)); continue; }
    const other = teamNoteOf(bot, spec.team);
    if (other) { out.taken.push({ member: m, bot, team: other }); continue; }
    const memoryFile = path.join(bot.dir, "MEMORY.md");
    if (!fs.existsSync(memoryFile)) { out.failed.push({ member: m, bot, reason: "the bot has no MEMORY.md yet; open its chat once in Orca, then run this again" }); continue; }
    try {
      let changed = false;
      const topic = path.join(bot.dir, "memory", orcaTeamTopicFile(spec.team));
      const wanted = memberNote(spec, m, lib);
      let current = "";
      try { current = fs.readFileSync(topic, "utf8"); } catch { /* first sync */ }
      if (current && !TOPIC_MARKER_RE.test(current)) { out.failed.push({ member: m, bot, reason: `${topic} is not the engine's note` }); continue; }
      if (current !== wanted) { fs.mkdirSync(path.dirname(topic), { recursive: true }); fs.writeFileSync(topic, wanted, "utf8"); changed = true; }
      // The line is added once. Whatever its date or wording now, a line that
      // points at the note is the one: Orca keeps MEMORY.md's lines itself.
      const memory = fs.readFileSync(memoryFile, "utf8");
      if (!memory.includes(pointer(spec.team))) { fs.writeFileSync(memoryFile, withMemoryLine(memory, orcaTeamMemoryLine(spec, m, opts.now)), "utf8"); changed = true; }
      out.written.push({ member: m, bot, changed });
    } catch (e: any) { out.failed.push({ member: m, bot, reason: e?.message ?? "its files could not be written" }); }
  }
  return out;
}

export type OrcaMemberState = "ready" | "card pending" | "missing";

/** Where each member is on Orca: its bot carries the note (ready), a card was
 *  offered or its bot exists without the note yet (card pending), or neither. */
export function orcaTeamStatus(spec: TeamSpec, offered: Set<string>, home?: string): Array<{ member: TeamMember; state: OrcaMemberState; bot: OrcaBot | null }> {
  const bots = botsByName(home);
  return spec.members.map((m) => {
    const bot = bots.get(key(m.name)) ?? null;
    if (bot) {
      let note = "";
      try { note = fs.readFileSync(path.join(bot.dir, "memory", orcaTeamTopicFile(spec.team)), "utf8"); } catch { /* not written yet */ }
      let memory = "";
      try { memory = fs.readFileSync(path.join(bot.dir, "MEMORY.md"), "utf8"); } catch { /* none */ }
      if (TOPIC_MARKER_RE.exec(note)?.[1] === spec.team && memory.includes(pointer(spec.team))) return { member: m, state: "ready", bot };
      return { member: m, state: "card pending", bot };
    }
    return { member: m, state: offered.has(m.id) ? "card pending" : "missing", bot: null };
  });
}

/** Take the team's note out of every bot that carries it. The MEMORY.md line
 *  is Orca's to remove (a line taken out by hand is put back), so each one is
 *  returned for the bot to forget with `orca bot memory forget`. */
export function releaseOrcaTeam(team: string, home?: string): Array<{ bot: OrcaBot; forget: string | null }> {
  const out: Array<{ bot: OrcaBot; forget: string | null }> = [];
  for (const bot of listOrcaBots(home)) {
    const topic = path.join(bot.dir, "memory", orcaTeamTopicFile(team));
    let text = "";
    try { text = fs.readFileSync(topic, "utf8"); } catch { continue; }
    if (TOPIC_MARKER_RE.exec(text)?.[1] !== team) continue;
    try { fs.rmSync(topic, { force: true }); } catch { continue; }
    let line: string | null = null;
    try { line = fs.readFileSync(path.join(bot.dir, "MEMORY.md"), "utf8").split(/\r?\n/).find((l) => l.includes(pointer(team))) ?? null; } catch { /* none */ }
    const fact = line ? line.replace(/^\s*[-*]\s+(\d{4}-\d{2}-\d{2}:?\s+)?/, "").trim() : null;
    out.push({ bot, forget: fact ? `orca bot memory forget --fact ${shellArg(fact)}` : null });
  }
  return out;
}

// ── the cards the sync offered ───────────────────────────────────────

/** Recorded in the team's own folder, so `nrv team status` can say which cards wait for the owner. */
export function orcaOffersFile(teamDir: string): string {
  return path.join(teamDir, ".nirvana", "team", "orca-offers.json");
}

export function readOrcaOffers(teamDir: string): Set<string> {
  try {
    const doc = JSON.parse(fs.readFileSync(orcaOffersFile(teamDir), "utf8"));
    return new Set(Object.keys(doc?.offered ?? {}));
  } catch { return new Set(); }
}

export function recordOrcaOffers(teamDir: string, ids: string[], now: Date = new Date()): void {
  const file = orcaOffersFile(teamDir);
  let offered: Record<string, string> = {};
  try { offered = JSON.parse(fs.readFileSync(file, "utf8"))?.offered ?? {}; } catch { /* first one */ }
  for (const id of ids) if (!offered[id]) offered[id] = now.toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ offered }, null, 2) + "\n", "utf8");
}
