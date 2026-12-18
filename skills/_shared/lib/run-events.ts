// run-events.ts — what a run is doing, in order, for someone to follow while it runs.
//
// One file per run, `_EVENTS.jsonl` in the run's folder (the folder a worker
// gets as NIRVANA_RUN_WORKSPACE): one JSON object per line, appended by every
// process of the run (the dispatch, the worker's tool hooks, `nrv ask`,
// `nrv seat`, the person answering through `nrv job answer`). A line is
// written with one append, so lines from several processes never interleave;
// readers take the file in line order and skip a line they cannot parse (a
// write cut short).
//
// The audit log stays the record of the engine; this file is the run's own
// account of itself, small and stable, for an app, a bot or `nrv job events`.
// Writing it never fails a run.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

export const RUN_EVENTS_FILE = "_EVENTS.jsonl";
export const RUN_EVENTS_VERSION = 1;

export type RunEventType =
  | "run.started"
  | "team.planned"
  | "phase.started"
  | "phase.finished"
  | "agent.started"
  | "agent.finished"
  | "activity"
  | "gate.verdict"
  | "question.asked"
  | "question.answered"
  | "message.sent"
  | "message.read"
  | "note"
  | "run.finished";

/** The phases a run goes through. Not every run has every one. */
export type RunPhase = "brief" | "work" | "review" | "verify" | "gate" | "revision" | "delivery";

/**
 * Who an event is about: the engine, the business or squad at work, an
 * employee or agent, the person. An `employee` is a member of the business or
 * squad at work: a business seat or a squad agent, by its slug, as the worker
 * names it with `nrv seat` (run-seat.ts).
 */
export interface RunActor {
  kind: "engine" | "business" | "squad" | "employee" | "agent" | "worker" | "reviewer" | "judge" | "person" | "bot";
  id: string;
  name?: string;
}

export interface RunEvent {
  v: number;
  id: string;
  ts: string;
  type: RunEventType;
  /** The run: its project id, the run folder's name. */
  run: string;
  /** The `nrv job` id, when the run is a job. */
  job?: string;
  actor?: RunActor;
  data?: Record<string, unknown>;
}

const MAX_TEXT = 400;

/** Long strings are cut, so a line stays small and one append writes it whole. */
function trimmed(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT - 1)}…` : value;
  if (depth > 3 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => trimmed(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = trimmed(item, depth + 1);
  return out;
}

export function runEventsFile(runFolder: string): string {
  return path.join(runFolder, RUN_EVENTS_FILE);
}

/** Appends one event to the run's file. Returns it, or null when the folder is gone or unwritable. */
export function appendRunEvent(
  runFolder: string,
  event: { type: RunEventType; job?: string | null; actor?: RunActor; data?: Record<string, unknown> },
  now: Date = new Date(),
): RunEvent | null {
  try {
    if (!runFolder || !fs.statSync(runFolder).isDirectory()) return null;
    const line: RunEvent = {
      v: RUN_EVENTS_VERSION,
      id: `ev-${now.getTime().toString(36)}-${randomBytes(3).toString("hex")}`,
      ts: now.toISOString(),
      type: event.type,
      run: path.basename(path.resolve(runFolder)),
      ...(event.job ? { job: event.job } : {}),
      ...(event.actor ? { actor: trimmed(event.actor) as RunActor } : {}),
      ...(event.data ? { data: trimmed(event.data) as Record<string, unknown> } : {}),
    };
    fs.appendFileSync(runEventsFile(runFolder), `${JSON.stringify(line)}\n`, "utf8");
    return line;
  } catch {
    return null;
  }
}

/**
 * The events from byte `offset` on, and where the next read starts. A last
 * line without its newline is still being written: it is left for the next read.
 */
export function readRunEvents(runFolder: string, offset = 0): { events: RunEvent[]; offset: number } {
  let text: string;
  try {
    const fd = fs.openSync(runEventsFile(runFolder), "r");
    try {
      const size = fs.fstatSync(fd).size;
      if (offset >= size) return { events: [], offset: Math.min(offset, size) };
      const buffer = Buffer.alloc(size - offset);
      fs.readSync(fd, buffer, 0, buffer.length, offset);
      text = buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { events: [], offset };
  }
  const end = text.lastIndexOf("\n");
  if (end < 0) return { events: [], offset };
  const events: RunEvent[] = [];
  for (const line of text.slice(0, end).split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as RunEvent;
      if (parsed && typeof parsed.type === "string") events.push(parsed);
    } catch {
      // a line cut short by a crash; the next ones are still good
    }
  }
  return { events, offset: offset + Buffer.byteLength(text.slice(0, end + 1), "utf8") };
}

/**
 * The run events an audit event stands for, so the dispatch writes both from
 * one call. Events not named here stay in the audit only.
 */
export function runEventsFromAudit(event: string, payload: Record<string, any>): Array<{ type: RunEventType; actor?: RunActor; data?: Record<string, unknown> }> {
  const business = typeof payload.business_slug === "string" ? payload.business_slug : undefined;
  switch (event) {
    case "x_business_solo_started":
      return [{ type: "agent.started", actor: { kind: "business", id: business ?? "business" }, data: { runtime: payload.runtime } }];
    case "agent_executed":
      return [{ type: "agent.finished", actor: actorOf(payload), data: { ok: true, duration_ms: payload.duration_ms, cost_usd: payload.cost_usd } }];
    case "agent_exec_failed":
      return [{ type: "agent.finished", actor: actorOf(payload), data: { ok: false, error: payload.error ?? payload.reason } }];
    case "x_seat_credited":
      return [{ type: "note", actor: { kind: "employee", id: String(payload.employee) }, data: { kind: "seat_played", files: Array.isArray(payload.files) ? payload.files.map(String) : [] } }];
    case "x_solo_review_decided":
      return payload.review
        ? [{ type: "phase.started", actor: { kind: "reviewer", id: "reviewer" }, data: { phase: "review", reason: payload.reason } }]
        : [{ type: "phase.finished", data: { phase: "review", outcome: "skipped", reason: payload.reason } }];
    case "x_review_skipped":
      return [{ type: "phase.finished", data: { phase: "review", outcome: "skipped", reason: payload.reason } }];
    case "verify_passed":
      return [{ type: "phase.finished", data: { phase: "verify", ok: true, files: payload.files } }];
    case "verify_failed":
      return [{ type: "phase.finished", data: { phase: "verify", ok: false, reason: payload.reason } }];
    case "x_delivery_unchecked":
      return ["verify", "gate"].map((phase) => ({ type: "phase.finished" as const, data: { phase, outcome: "skipped", reason: payload.reason } }));
    case "x_part_ready":
      return [{ type: "phase.finished", data: { phase: "gate", outcome: "skipped", reason: `part of ${payload.part_of}, judged with the whole`, part_of: payload.part_of } }];
    case "revision_auto":
      return [{ type: "phase.finished", data: { phase: "revision", round: payload.attempt, ok: payload.ok } }];
    case "gate_passed":
      return [{ type: "gate.verdict", data: { passed: true, revisions: payload.revisions, files: payload.files, mode: payload.mode } }];
    case "gate_failed":
      return [{ type: "gate.verdict", data: { passed: false, revisions: payload.revisions, files: payload.files, serious: payload.serious, failed_rubrics: payload.failed_rubrics } }];
    case "delivered":
      return [{ type: "phase.finished", data: { phase: "delivery", outcome: payload.reservations ? "delivered_with_reservations" : "delivered", files: payload.files } }];
    case "x_delivery_withheld":
      return [{ type: "phase.finished", data: { phase: "delivery", outcome: "withheld", reason: payload.reason } }];
    case "x_delivery_stopped":
      return [{ type: "phase.finished", data: { phase: "delivery", outcome: "stopped", reason: payload.reason, step: payload.step } }];
    case "x_intake_default":
      return [{ type: "note", data: { kind: "intake_default", question: payload.name, answer: payload.value } }];
    default:
      return [];
  }
}

function actorOf(payload: Record<string, any>): RunActor {
  const squad = payload.squad_slug ?? payload.squad_name;
  if (typeof squad === "string" && squad) return { kind: "squad", id: squad };
  if (typeof payload.employee === "string" && payload.employee) return { kind: "agent", id: payload.employee };
  if (typeof payload.business_slug === "string" && payload.business_slug) return { kind: "business", id: payload.business_slug };
  return { kind: "worker", id: String(payload.agent_or_employee ?? payload.label ?? "worker") };
}
