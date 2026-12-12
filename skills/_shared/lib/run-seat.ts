// run-seat.ts — who is on a run's team, and which member the worker works as now.
//
// A business runs as one agent that plays its seats, and a squad as one agent
// that works as its agents (business-solo.ts, squad-exec.ts). Whoever follows
// the run (an app, a bot) saw only "the worker": the member at work was known
// to the worker alone. Three things in the run folder say it:
//
//   _TEAM.json     the roster, written by the engine when the worker starts:
//                  {"members":[{"id","name"}]}
//   _SEAT.json     the member the worker works as now: {"id","name","since"};
//                  absent while it works as none
//   _EVENTS.jsonl  `team.planned`, and `agent.started` / `agent.finished` with
//                  an `employee` actor (run-events.ts)
//
// The worker says it with `nrv seat` (scripts/seat.ts); the tool hook signs each
// activity with the current member (seat). Like the events, nothing here ever
// fails a run: a write that cannot happen is skipped.
import * as fs from "node:fs";
import * as path from "node:path";
import { appendRunEvent } from "./run-events.ts";

export const TEAM_FILE = "_TEAM.json";
export const SEAT_FILE = "_SEAT.json";

/** A slug accepted when the run has no roster to check it against. */
export const SEAT_SLUG = /^[a-z0-9][a-z0-9._-]*$/;

export interface TeamMember { id: string; name: string }
export interface CurrentSeat extends TeamMember { since: string }

/** Slugs the roster does not hold (`known`: its ids), or, with no roster (`known` null), that are no slug at all. */
export interface SeatRefusal { ok: false; unknown: string[]; known: string[] | null }

export function isRunFolder(dir: string | null | undefined): dir is string {
  try { return Boolean(dir) && fs.statSync(dir as string).isDirectory(); } catch { return false; }
}

/** Written whole, then renamed, so a reader never meets half a file. */
function writeJson(file: string, value: unknown): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    return false;
  }
}

function member(entry: any): TeamMember | null {
  const id = typeof entry?.id === "string" ? entry.id.trim() : "";
  if (!id) return null;
  const name = typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : id;
  return { id, name };
}

/**
 * The roster a starting worker brings. A new roster is a new worker: a member
 * an earlier worker left current is finished first, so it never signs the new
 * one's work.
 */
export function writeTeam(runFolder: string, members: TeamMember[]): boolean {
  if (!isRunFolder(runFolder)) return false;
  endSeat(runFolder);
  return writeJson(path.join(runFolder, TEAM_FILE), { members: members.map((m) => ({ id: m.id, name: m.name || m.id })) });
}

/** The run's roster, or null when it has none (or none that parses). */
export function readRoster(runFolder: string): TeamMember[] | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(runFolder, TEAM_FILE), "utf8"));
    if (!Array.isArray(parsed?.members)) return null;
    return parsed.members.map(member).filter((m: TeamMember | null): m is TeamMember => m !== null);
  } catch { return null; }
}

/** The member the worker works as now, or null. Read on every tool call: one small file, never throws. */
export function currentSeat(runFolder: string): CurrentSeat | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(runFolder, SEAT_FILE), "utf8"));
    const m = member(parsed);
    return m ? { ...m, since: typeof parsed.since === "string" ? parsed.since : "" } : null;
  } catch { return null; }
}

/** The members these slugs name: from the roster when there is one, else the slug as its own name. */
export function resolveMembers(runFolder: string, slugs: string[]): { ok: true; members: TeamMember[] } | SeatRefusal {
  const roster = readRoster(runFolder);
  const members: TeamMember[] = [];
  const unknown: string[] = [];
  for (const slug of [...new Set(slugs)]) {
    const found = roster ? roster.find((m) => m.id === slug) : SEAT_SLUG.test(slug) ? { id: slug, name: slug } : undefined;
    if (found) members.push(found);
    else unknown.push(slug);
  }
  return unknown.length ? { ok: false, unknown, known: roster ? roster.map((m) => m.id) : null } : { ok: true, members };
}

const employee = (m: TeamMember) => ({ kind: "employee" as const, id: m.id, name: m.name });

/** The members the worker expects to play for this request, in order. A later plan replaces it. */
export function planTeam(runFolder: string, slugs: string[], workerId: string): { ok: true; members: TeamMember[] } | SeatRefusal {
  const resolved = resolveMembers(runFolder, slugs);
  if (!resolved.ok) return resolved;
  appendRunEvent(runFolder, {
    type: "team.planned",
    actor: { kind: "worker", id: workerId },
    data: { members: resolved.members.map(employee) },
  });
  return resolved;
}

/**
 * The worker now works as this member. The one current before is finished
 * first; the same member again changes nothing.
 */
export function startSeat(runFolder: string, slug: string, now: Date = new Date()):
  { ok: true; member: TeamMember; previous: TeamMember | null; changed: boolean } | SeatRefusal {
  const resolved = resolveMembers(runFolder, [slug]);
  if (!resolved.ok) return resolved;
  const next = resolved.members[0]!;
  const current = currentSeat(runFolder);
  if (current?.id === next.id) return { ok: true, member: next, previous: null, changed: false };
  if (current) appendRunEvent(runFolder, { type: "agent.finished", actor: employee(current), data: { ok: true } }, now);
  appendRunEvent(runFolder, { type: "agent.started", actor: employee(next), data: { seat: true } }, now);
  writeJson(path.join(runFolder, SEAT_FILE), { id: next.id, name: next.name, since: now.toISOString() });
  return { ok: true, member: next, previous: current ? { id: current.id, name: current.name } : null, changed: true };
}

/** The worker no longer works as any member: the current one is finished. Returns it, or null when there was none. */
export function endSeat(runFolder: string | null | undefined, now: Date = new Date()): TeamMember | null {
  if (!isRunFolder(runFolder)) return null;
  const current = currentSeat(runFolder);
  try { fs.rmSync(path.join(runFolder, SEAT_FILE), { force: true }); } catch { /* the next start replaces it */ }
  if (!current) return null;
  appendRunEvent(runFolder, { type: "agent.finished", actor: employee(current), data: { ok: true } }, now);
  return { id: current.id, name: current.name };
}
