// team-cost.ts — what one project of a team cost, summed from where each part
// of it is recorded. Read only: the hosts own their databases, and the engine
// opens them read-only and never writes them.
//
//   hermes   each member profile's `state.db`, table `sessions`: a session's
//            `actual_cost_usd` when the provider reported one, else its
//            `estimated_cost_usd`, for the sessions active during the project.
//   openbot  `openbot.db`, table `agent_usage_records`: `estimated_cost_usd` of
//            the records of the team's agents during the project. OpenBot
//            deletes an agent's records with the agent, so every record read
//            is kept in `_COST.json` and merged into the next count.
//   engine   the audit: `cost_usd` of every event of the dispatches whose
//            outputs folder is inside the project folder (the squad parts the
//            members handed to `nrv dispatch`).
//
// The schemas were read with `.schema` on 2026-11-28 (Hermes 0.20.5, OpenBot
// 0.78.0). A table or a column that is missing counts as no data, never as an
// error: the hosts change their schemas between releases.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { parseAuditLine } from "./cloudevents.js";
import { harnessLogsDir } from "./log-paths.ts";
import { emitAudit } from "./audit-emit.ts";
import { hermesMemberId } from "./team-hosts.ts";
import { hermesProfileDir } from "./hermes-bots.ts";
import { listOpenBotAgents, openBotAgentLabels, openBotDbFile, openBotInstructionFile } from "./openbot.ts";
import type { TeamSpec } from "./team.ts";

export const COST_FILE = "_COST.json";

/** Margin around the project's window: a turn that briefs the project starts
 *  before its folder exists, and the delivery turn ends after `delivery.md`. */
const WINDOW_MARGIN_MS = 10 * 60_000;

export const COST_BASIS = [
  "Hermes: per session, actual_cost_usd when the provider reported one, else estimated_cost_usd, for every session of a member profile that was active during the project; a whole session counts, also the part outside the project.",
  "OpenBot: estimated_cost_usd of each usage record, a USD API-equivalent estimate and not a subscription charge; a record with no price is counted in `unpriced`, not as zero.",
  "Engine: cost_usd the runtimes reported for each dispatch whose outputs folder is inside the project folder.",
  "Window: from the project folder's creation to delivery.md (or now), with ten minutes on each side. A member's unrelated chat in that window is counted too.",
];

export interface HermesSessionRow { profile: string; session_id: string; started_at: string | null; model: string | null; cost_usd: number | null; cost_status: string | null }
export interface OpenBotRecordRow { member?: string; agent_id: string; record_id: string; occurred_at: string; model: string | null; cost_usd: number | null; rate_basis: string | null }

export interface TeamCost {
  team: string;
  project: string;
  window: { from: string; to: string };
  total_usd: number;
  sources: { hermes: number; openbot: number; engine: number };
  members: Array<{ id: string; name: string; host: "hermes" | "openbot"; where: string; cost_usd: number; items: number; unpriced: number }>;
  engine: Array<{ project_id: string; cost_usd: number }>;
  unpriced: number;
  basis: string[];
  snapshot: { hermes_sessions: HermesSessionRow[]; openbot_records: OpenBotRecordRow[] };
  generated_at: string;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Seconds, milliseconds or an ISO string, as epoch milliseconds; NaN when none. */
function toMs(v: unknown): number {
  if (typeof v === "number") return v > 1e12 ? v : v * 1000;
  if (typeof v === "string" && v.trim()) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return toMs(Number(v));
    return Date.parse(v);
  }
  return NaN;
}

function columns(db: Database, table: string): Set<string> {
  try { return new Set((db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)); }
  catch { return new Set(); }
}

function openReadOnly(file: string): Database | null {
  if (!fs.existsSync(file)) return null;
  try { return new Database(file, { readonly: true }); } catch { return null; }
}

/** The project's window: the folder's creation (or brief.md's, whichever is
 *  first) to delivery.md's last write, or now. */
export function projectWindow(projectDir: string, now = Date.now()): { from: number; to: number } {
  const born = (p: string): number => {
    try { const st = fs.statSync(p); return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs; } catch { return NaN; }
  };
  const starts = [born(projectDir), born(path.join(projectDir, "brief.md"))].filter((n) => Number.isFinite(n));
  let to = now;
  try { to = fs.statSync(path.join(projectDir, "delivery.md")).mtimeMs; } catch { /* not delivered yet */ }
  return { from: starts.length ? Math.min(...starts) : now, to };
}

/** The sessions of one Hermes profile that were active in the window. */
export function hermesSessions(profile: string, dir: string, from: number, to: number): HermesSessionRow[] {
  const db = openReadOnly(path.join(dir, "state.db"));
  if (!db) return [];
  try {
    const have = columns(db, "sessions");
    if (!have.has("id") || !have.has("started_at")) return [];
    const pick = ["id", "started_at", ...["ended_at", "last_activity_at", "model", "estimated_cost_usd", "actual_cost_usd", "cost_status"].filter((c) => have.has(c))];
    const rows = db.query(`SELECT ${pick.join(", ")} FROM sessions`).all() as Array<Record<string, unknown>>;
    const out: HermesSessionRow[] = [];
    for (const r of rows) {
      const start = toMs(r.started_at);
      const end = [toMs(r.ended_at), toMs(r.last_activity_at)].find((n) => Number.isFinite(n)) ?? Date.now();
      if (!Number.isFinite(start) || start > to || end < from) continue;
      const actual = typeof r.actual_cost_usd === "number" ? r.actual_cost_usd : null;
      const estimated = typeof r.estimated_cost_usd === "number" ? r.estimated_cost_usd : null;
      out.push({
        profile, session_id: String(r.id), started_at: new Date(start).toISOString(),
        model: typeof r.model === "string" ? r.model : null,
        cost_usd: actual ?? estimated,
        cost_status: actual !== null ? "actual" : typeof r.cost_status === "string" ? r.cost_status : estimated !== null ? "estimated" : null,
      });
    }
    return out;
  } catch { return []; }
  finally { db.close(); }
}

/** The usage records of these OpenBot agents in the window. */
export function openBotRecords(agentIds: string[], from: number, to: number, dbFile = openBotDbFile()): OpenBotRecordRow[] {
  if (!agentIds.length) return [];
  const db = openReadOnly(dbFile);
  if (!db) return [];
  try {
    const have = columns(db, "agent_usage_records");
    if (!have.has("agent_id") || !have.has("occurred_at")) return [];
    const pick = ["agent_id", "occurred_at", ...["record_id", "model", "estimated_cost_usd", "rate_basis"].filter((c) => have.has(c))];
    const rows = db.query(`SELECT ${pick.join(", ")} FROM agent_usage_records WHERE agent_id IN (${agentIds.map(() => "?").join(", ")})`).all(...agentIds) as Array<Record<string, unknown>>;
    const out: OpenBotRecordRow[] = [];
    for (const [i, r] of rows.entries()) {
      const at = toMs(r.occurred_at);
      if (!Number.isFinite(at) || at < from || at > to) continue;
      out.push({
        agent_id: String(r.agent_id), record_id: r.record_id != null ? String(r.record_id) : `row-${i}`,
        occurred_at: new Date(at).toISOString(), model: typeof r.model === "string" ? r.model : null,
        cost_usd: typeof r.estimated_cost_usd === "number" ? r.estimated_cost_usd : null,
        rate_basis: typeof r.rate_basis === "string" ? r.rate_basis : null,
      });
    }
    return out;
  } catch { return []; }
  finally { db.close(); }
}

const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
};

/** The engine's cost of each dispatch whose outputs folder is inside the project. */
export function engineCost(projectDir: string, from: number, to: number): Array<{ project_id: string; cost_usd: number }> {
  const roots = new Set<string>();
  for (const opts of [{ cwd: projectDir }, {}]) {
    try { const d = harnessLogsDir(opts); roots.add(fs.existsSync(d) ? fs.realpathSync(d) : d); } catch { /* no log root */ }
  }
  const days = new Set<string>();
  for (let t = from - 86_400_000; t <= to + 86_400_000; t += 86_400_000) days.add(new Date(t).toISOString().slice(0, 10));
  const seen = new Set<string>();
  const events: Array<Record<string, any>> = [];
  for (const root of roots) {
    for (const day of days) {
      let text = "";
      try { text = fs.readFileSync(path.join(root, day, "audit.jsonl"), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        if (!line.trim() || seen.has(line)) continue;
        seen.add(line);
        try { events.push(parseAuditLine(line) as Record<string, any>); } catch { /* an unreadable line carries no cost */ }
      }
    }
  }
  const traces = new Set<string>();
  for (const e of events) {
    const out = typeof e.outputs_dir === "string" ? e.outputs_dir : typeof e.outputs_root === "string" ? e.outputs_root : null;
    if (out && typeof e.trace_id === "string" && inside(out, projectDir)) traces.add(e.trace_id);
  }
  const cost = new Map<string, number>();
  for (const e of events) {
    if (typeof e.trace_id !== "string" || !traces.has(e.trace_id) || typeof e.cost_usd !== "number") continue;
    cost.set(e.trace_id, (cost.get(e.trace_id) ?? 0) + e.cost_usd);
  }
  return [...traces].sort().map((id) => ({ project_id: id, cost_usd: round(cost.get(id) ?? 0) }));
}

/** The OpenBot agents that carry this team's section, by member id. */
function teamOpenBotAgents(spec: TeamSpec): Map<string, string> {
  const labels = openBotAgentLabels();
  const out = new Map<string, string>();
  for (const a of listOpenBotAgents().filter((x) => x.server === null)) {
    const name = labels.get(a.id)?.name?.toLowerCase();
    const m = name ? spec.members.find((x) => x.name.toLowerCase() === name) : undefined;
    if (!m) continue;
    try { if (fs.readFileSync(openBotInstructionFile(a.dir), "utf8").includes(`<!-- nirvana-os:team:v1 ${spec.team} -->`)) out.set(m.id, a.id); } catch { /* no file */ }
  }
  return out;
}

function readPrevious(projectDir: string): TeamCost["snapshot"] {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(projectDir, COST_FILE), "utf8"));
    return {
      hermes_sessions: Array.isArray(doc?.snapshot?.hermes_sessions) ? doc.snapshot.hermes_sessions : [],
      openbot_records: Array.isArray(doc?.snapshot?.openbot_records) ? doc.snapshot.openbot_records : [],
    };
  } catch { return { hermes_sessions: [], openbot_records: [] }; }
}

/** What one project of the team cost. Writes nothing. */
export function teamCost(spec: TeamSpec, projectDir: string, now = Date.now()): TeamCost {
  const win = projectWindow(projectDir, now);
  const from = win.from - WINDOW_MARGIN_MS;
  const to = win.to + WINDOW_MARGIN_MS;
  const previous = readPrevious(projectDir);

  const sessions = new Map<string, HermesSessionRow>();
  for (const r of previous.hermes_sessions) sessions.set(`${r.profile}/${r.session_id}`, r);
  for (const m of spec.members) {
    const id = hermesMemberId(spec, m);
    for (const r of hermesSessions(id, hermesProfileDir(id), from, to)) sessions.set(`${r.profile}/${r.session_id}`, r);
  }
  const agents = teamOpenBotAgents(spec);
  const records = new Map<string, OpenBotRecordRow>();
  for (const r of previous.openbot_records) records.set(`${r.agent_id}/${r.record_id}`, r);
  const memberOf = new Map([...agents].map(([member, agent]) => [agent, member]));
  for (const r of openBotRecords([...agents.values()], from, to)) records.set(`${r.agent_id}/${r.record_id}`, { member: memberOf.get(r.agent_id), ...r });

  const members: TeamCost["members"] = [];
  let unpriced = 0;
  for (const m of spec.members) {
    const profile = hermesMemberId(spec, m);
    const own = [...sessions.values()].filter((r) => r.profile === profile);
    if (own.length) {
      const blank = own.filter((r) => r.cost_usd === null).length;
      unpriced += blank;
      members.push({ id: m.id, name: m.name, host: "hermes", where: `@${profile}`, cost_usd: round(own.reduce((s, r) => s + (r.cost_usd ?? 0), 0)), items: own.length, unpriced: blank });
    }
    // By member, so an agent deleted since the last count keeps its records.
    const recs = [...records.values()].filter((r) => r.member === m.id);
    if (recs.length) {
      const blank = recs.filter((r) => r.cost_usd === null).length;
      unpriced += blank;
      members.push({ id: m.id, name: m.name, host: "openbot", where: agents.get(m.id) ?? recs[0].agent_id, cost_usd: round(recs.reduce((s, r) => s + (r.cost_usd ?? 0), 0)), items: recs.length, unpriced: blank });
    }
  }
  const engine = engineCost(projectDir, from, to);
  const hermes = round([...sessions.values()].reduce((s, r) => s + (r.cost_usd ?? 0), 0));
  const openbot = round([...records.values()].reduce((s, r) => s + (r.cost_usd ?? 0), 0));
  const eng = round(engine.reduce((s, e) => s + e.cost_usd, 0));
  return {
    team: spec.team, project: projectDir,
    window: { from: new Date(win.from).toISOString(), to: new Date(win.to).toISOString() },
    total_usd: round(hermes + openbot + eng), sources: { hermes, openbot, engine: eng },
    members, engine, unpriced, basis: COST_BASIS,
    snapshot: { hermes_sessions: [...sessions.values()], openbot_records: [...records.values()] },
    generated_at: new Date(now).toISOString(),
  };
}

/** The team's projects under its output root, newest first. */
export function teamProjects(spec: TeamSpec): string[] {
  let names: fs.Dirent[] = [];
  try { names = fs.readdirSync(spec.output_root, { withFileTypes: true }); } catch { return []; }
  return names.filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => path.join(spec.output_root, e.name))
    .map((p) => ({ p, t: (() => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } })() }))
    .sort((a, b) => b.t - a.t).map((x) => x.p);
}

/** The project folder a command names (a path, or a folder under the team's
 *  output root), or the team's newest project; null when there is none. */
export function teamProjectFolder(spec: TeamSpec, project?: string | null): string | null {
  let folder = project ? path.resolve(project) : teamProjects(spec)[0];
  if (project && !fs.existsSync(folder) && fs.existsSync(path.join(spec.output_root, project))) folder = path.join(spec.output_root, project);
  if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return null;
  return folder;
}

/** Count the project's cost, write `_COST.json` and record it in the audit
 *  (`nrv team cost`, `nrv team finish` and the `team_cost` tool of `nrv mcp`). */
export function writeTeamCost(spec: TeamSpec, folder: string): { c: TeamCost; file: string } {
  const c: TeamCost = teamCost(spec, folder);
  const file = path.join(folder, COST_FILE);
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n", "utf8");
  emitAudit({ event: "x_team_cost", team: spec.team, project_dir: folder, total_usd: c.total_usd, hermes_usd: c.sources.hermes, openbot_usd: c.sources.openbot, engine_usd: c.sources.engine, unpriced: c.unpriced });
  return { c, file };
}

/** The files a project's `delivery.md` names: paths in backticks, link
 *  targets and bare absolute paths, resolved against the project folder. A
 *  command, a project id or a placeholder in backticks is not a file. Used by
 *  `nrv team finish`, which refuses while one of them is missing. */
export function deliveryFiles(text: string, projectDir: string): string[] {
  const found = new Set<string>();
  const add = (raw: string) => {
    const p = raw.trim().replace(/[.,;:)]+$/, "");
    if (!p || /\s|[<>*?"|]/.test(p) || /^[a-z][a-z0-9+.-]*:\/\//i.test(p) || /^(nrv|orca|hermes)\b/.test(p)) return;
    if (!/[\\/]/.test(p) && !/\.[A-Za-z0-9]{1,8}$/.test(p)) return;
    const abs = p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(2))
      : path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : path.join(projectDir, p);
    const norm = path.normalize(abs);
    found.add(norm.length > path.parse(norm).root.length ? norm.replace(/[\\/]+$/, "") : norm);
  };
  for (const m of text.matchAll(/`([^`\n]+)`/g)) add(m[1]);
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) add(m[1]);
  const bare = text.replace(/`[^`\n]*`/g, " ").replace(/\]\([^)]*\)/g, "]");
  for (const m of bare.matchAll(/(?:^|[\s(])((?:\/|~\/|[A-Za-z]:\\)[^\s`'"<>|]+)/g)) add(m[1]);
  return [...found].sort();
}
