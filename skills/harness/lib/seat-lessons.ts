// seat-lessons.ts — the owner's corrections, kept as lessons for the seat that made the mistake.
//
// A revision (owner-revisions.ts) changes what the owner wants for ONE run;
// the next run of the same seat used to repeat the mistake. When a revised run
// closes, the engine proposes one lesson per revision item for each seat that
// worked on the run: a rule in neutral words, its level (this case, the class
// of work, or all work), why (or "inferred"), the date, and the condition that
// invalidates it. A proposal does nothing until the owner accepts it
// (`nrv lessons accept`, or the `lessons_accept` MCP tool); the run never waits.
//
// Accepted lessons live ONLY in a local per-user layer:
//   ~/.nirvana/state/seat-lessons/<business-or-squad>/<seat>.md
// (NIRVANA_SEAT_LESSONS_DIR moves it). They are never written into the library
// (~/businesses, ~/squads) or a pack source: seat files ship, the owner's
// corrections do not. `_all` is the seat for the whole entity: a squad, or a
// business run that named no seats.
//
// The drafts are deterministic: no model call. The rule drops the request's
// framing (courtesy, first person, quotation marks) and keeps its content; the
// owner may rewrite it when accepting.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { nirvanaHome } from "../../_shared/lib/deps-home.ts";
import { readRevisions, WENT_BACK } from "./owner-revisions.ts";

export type LessonLevel = "case" | "class" | "all";
export type LessonStatus = "pending" | "accepted" | "rejected";
export const LESSON_LEVELS: LessonLevel[] = ["case", "class", "all"];
/** The seat that stands for the whole business or squad. */
export const WHOLE_ENTITY_SEAT = "_all";
/** How many lessons per seat, and how long a rule, the prompt carries. */
export const MAX_LESSONS_PER_SEAT = 8;
export const MAX_RULE_CHARS = 300;
const MAX_SECTION_CHARS = 6000;

export interface SeatLesson {
  id: string;
  status: LessonStatus;
  entity_kind: "business" | "squad";
  entity: string;
  seat: string;
  rule: string;
  level: LessonLevel;
  why: string;
  date: string;
  invalidated_when: string;
  trace_id: string;
  /** Which revision of the run (1-based) and which item inside it the draft came from. */
  revision: number;
  item: number;
  decided_at?: string;
}

const SLUG_RE = /^(?:_all|[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const ID_RE = /^L-[0-9a-f]{10}$/;
export const isLessonId = (id: string) => ID_RE.test(id);

/** `~/.nirvana/state/seat-lessons`, or NIRVANA_SEAT_LESSONS_DIR. */
export function seatLessonsRoot(): string {
  return process.env.NIRVANA_SEAT_LESSONS_DIR || path.join(nirvanaHome(), "state", "seat-lessons");
}

/** The library roots a lesson must never be written under. */
export function libraryRoots(): string[] {
  const home = process.env.NIRVANA_HOME || os.homedir();
  return [
    process.env.BUSINESSES_DIR || path.join(home, "businesses"),
    process.env.SQUADS_DIR || path.join(home, "squads"),
    process.env.NIRVANA_PACKS_DIR || path.join(home, "nirvana-packs"),
  ].map((p) => path.resolve(p));
}

function inside(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(norm(parent), norm(path.resolve(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The root, refused when it sits in the library or a pack source. */
function safeRoot(): string {
  const root = path.resolve(seatLessonsRoot());
  for (const lib of libraryRoots()) {
    if (inside(root, lib)) throw new Error(`seat lessons root ${root} is inside the library (${lib}); lessons stay in the local state layer`);
  }
  return root;
}

const proposalsDir = (root = safeRoot()) => path.join(root, "_proposals");
const proposalFile = (id: string, root = safeRoot()) => path.join(proposalsDir(root), `${id}.json`);

/** `<root>/<entity>/<seat>.md`: the file a seat's accepted lessons live in. */
export function seatLessonsFile(entity: string, seat: string, root = safeRoot()): string {
  if (!SLUG_RE.test(entity) || !SLUG_RE.test(seat)) throw new Error(`not a slug: ${entity}/${seat}`);
  return path.join(root, entity, `${seat}.md`);
}

// ── drafting ─────────────────────────────────────────────────────────

// The framing of a request, never part of the rule: courtesy and "I want".
// English, Portuguese and Spanish forms: lessons are written in the user's language.
// i18n-user-facing: PT/ES framing data matched against user input
const LEAD = new RegExp(
  "^(?:" + [
    "please", "pls", "kindly", "ok(?:ay)?", "now", "also", "and",
    "(?:can|could|would|will) you(?: please)?", "i(?:'d| would)? (?:like|want|need)(?: you)?(?: to)?", "i(?:'m| am) asking (?:you )?to", "let'?s",
    "por favor", "favor", "agora", "tamb[eé]m", "e", "ok",
    "(?:voc[eê] )?(?:pode|poderia|podia)s?", "(?:eu )?(?:quero|queria|gostaria|preciso)(?: que)?(?: voc[eê])?",
    "quiero(?: que)?", "necesito(?: que)?", "puedes", "podr[ií]as", "me gustar[ií]a(?: que)?",
  ].join("|") + ")\\b[\\s,:;-]*",
  "i",
);
// i18n-user-facing: EN/PT/ES connective data matched against user input
const WHY_RE = /\s*(?:,\s*)?\b(?:because|since|so that|as it|porque|pois|j[aá] que|para que|uma vez que|ya que|puesto que)\b\s*/i;
const ALL_RE = /\b(?:always|never|every|everywhere|any|sempre|nunca|jamais|qualquer|todos|todas|siempre|cada)\b/i;
const CASE_RE = /\b(?:this|that|these|those|here|esse|essa|este|esta|isso|isto|aqui|nesse|nessa|neste|nesta|desse|dessa|deste|desta|ese|aqu[ií])\b|\b[\w-]+\.[a-z0-9]{2,4}\b|\bslide \d+|\bp[aá]gina \d+|\bpage \d+/i;

function stripFraming(text: string): string {
  let t = text.replace(/[“”«»"„]/g, "").replace(/(^|\s)'([^']+)'(?=\s|[.,;:!?]|$)/g, "$1$2").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 6; i++) {
    const next = t.replace(LEAD, "").trim();
    if (next === t) break;
    t = next;
  }
  // First person becomes the owner: the rule is about the work, not a quote.
  t = t.replace(/\bI(?:'m| am)\b/g, "the owner is").replace(/\bI\b/g, "the owner").replace(/\b(?:my|mine)\b/gi, "the owner's");
  t = t.replace(/[!?]+$/, "").replace(/\s*[.;:,]+$/, "").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : "";
}

function cap(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n - 1).trimEnd()}…`;
}

/** One revision split into items: a bulleted or numbered list gives one item per entry. */
export function revisionItems(revision: string): string[] {
  const lines = revision.split(/\r?\n/);
  const bullets = lines.filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(l));
  if (bullets.length >= 2) return bullets.map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim()).filter(Boolean);
  const one = revision.trim();
  return one ? [one] : [];
}

/** A neutral draft of one revision item: the rule, its level, why and when it stops holding. */
export function draftLesson(item: string, traceId: string): Pick<SeatLesson, "rule" | "level" | "why" | "invalidated_when"> | null {
  const flat = item.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  const m = WHY_RE.exec(flat);
  const head = m ? flat.slice(0, m.index) : flat;
  const reason = m ? flat.slice(m.index + m[0].length) : "";
  const rule = stripFraming(head);
  if (rule.length < 3) return null;
  const level: LessonLevel = ALL_RE.test(flat) ? "all" : CASE_RE.test(flat) ? "case" : "class";
  const invalidated_when = level === "case"
    ? `the work is not a continuation of run ${traceId}`
    : level === "class"
      ? "a brief asks for the opposite, or the seat's kind of work changes"
      : "a brief asks for the opposite";
  return { rule: cap(rule, MAX_RULE_CHARS), level, why: reason ? cap(stripFraming(reason), MAX_RULE_CHARS) || "inferred" : "inferred", invalidated_when };
}

function lessonId(traceId: string, revision: number, item: number, entity: string, seat: string): string {
  return `L-${createHash("sha256").update([traceId, revision, item, entity, seat].join("\0")).digest("hex").slice(0, 10)}`;
}

// ── storage ──────────────────────────────────────────────────────────

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

export function readLesson(id: string, root = safeRoot()): SeatLesson | null {
  if (!isLessonId(id)) return null;
  try { return JSON.parse(fs.readFileSync(proposalFile(id, root), "utf8")) as SeatLesson; } catch { return null; }
}

/** Every lesson on record, newest first; `status` narrows it. */
export function listLessons(opts: { status?: LessonStatus; entity?: string } = {}, root = safeRoot()): SeatLesson[] {
  let files: string[] = [];
  try { files = fs.readdirSync(proposalsDir(root)).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out: SeatLesson[] = [];
  for (const f of files) {
    try {
      const l = JSON.parse(fs.readFileSync(path.join(proposalsDir(root), f), "utf8")) as SeatLesson;
      if (opts.status && l.status !== opts.status) continue;
      if (opts.entity && l.entity !== opts.entity) continue;
      out.push(l);
    } catch { /* a file cut short */ }
  }
  return out.sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id));
}

/**
 * Proposes the lessons of a run that had revisions: one per revision item for
 * each seat that worked (none known: the whole entity). A draft already on
 * record (pending, accepted or rejected) is not proposed again. Returns the
 * new proposals.
 */
export function proposeLessons(o: {
  runDir: string; traceId: string; entityKind: "business" | "squad"; entity: string;
  seats: string[] | null; now?: Date;
}, root = safeRoot()): SeatLesson[] {
  if (!SLUG_RE.test(o.entity)) return [];
  const revisions = readRevisions(o.runDir);
  if (!revisions.length) return [];
  const named = [...new Set(o.seats ?? [])].filter((s) => SLUG_RE.test(s));
  const seats = named.length ? named : [WHOLE_ENTITY_SEAT];
  const date = (o.now ?? new Date()).toISOString().slice(0, 10);
  const made: SeatLesson[] = [];
  revisions.forEach((rev, r) => {
    if (rev.startsWith(WENT_BACK)) return;
    revisionItems(rev).forEach((item, i) => {
      const draft = draftLesson(item, o.traceId);
      if (!draft) return;
      for (const seat of seats) {
        const id = lessonId(o.traceId, r + 1, i + 1, o.entity, seat);
        if (fs.existsSync(proposalFile(id, root))) continue;
        const lesson: SeatLesson = { id, status: "pending", entity_kind: o.entityKind, entity: o.entity, seat, ...draft, date, trace_id: o.traceId, revision: r + 1, item: i + 1 };
        writeJson(proposalFile(id, root), lesson);
        made.push(lesson);
      }
    });
  });
  return made;
}

/** The markdown of one seat's accepted lessons, rebuilt from the records. */
function renderSeatFile(entity: string, seat: string, lessons: SeatLesson[]): string {
  const who = seat === WHOLE_ENTITY_SEAT ? `all of ${entity}` : `seat ${seat} of ${entity}`;
  const blocks = lessons.map((l) => [
    `## ${l.id}`, "",
    `- Rule: ${l.rule}`, `- Level: ${l.level}`, `- Why: ${l.why}`, `- Date: ${l.date}`, `- Invalidated when: ${l.invalidated_when}`, "",
  ].join("\n"));
  return [`# Lessons for ${who}`, "", "Accepted by the owner after a revised run. Local to this computer: never copied into the library or a pack.", "", ...blocks].join("\n");
}

function rebuildSeatFile(entity: string, seat: string, root: string): void {
  const file = seatLessonsFile(entity, seat, root);
  const accepted = listLessons({ status: "accepted", entity }, root).filter((l) => l.seat === seat)
    .sort((a, b) => (a.date + a.id).localeCompare(b.date + b.id));
  if (!accepted.length) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderSeatFile(entity, seat, accepted), "utf8");
}

export type LessonEdit = Partial<Pick<SeatLesson, "rule" | "level" | "why" | "invalidated_when">>;

/** Accepts a proposal (with the owner's edits): from now on it reaches the seat's prompt. */
export function acceptLesson(id: string, edit: LessonEdit = {}, root = safeRoot()): SeatLesson {
  const l = readLesson(id, root);
  if (!l) throw new Error(`no lesson ${id}`);
  if (edit.level && !LESSON_LEVELS.includes(edit.level)) throw new Error(`level is case, class or all (got ${edit.level})`);
  const clean = (s: string | undefined) => (s && s.trim() ? cap(s.replace(/\s+/g, " ").trim(), MAX_RULE_CHARS) : undefined);
  const next: SeatLesson = {
    ...l, status: "accepted", decided_at: new Date().toISOString(),
    rule: clean(edit.rule) ?? l.rule, level: edit.level ?? l.level, why: clean(edit.why) ?? l.why, invalidated_when: clean(edit.invalidated_when) ?? l.invalidated_when,
  };
  writeJson(proposalFile(id, root), next);
  rebuildSeatFile(l.entity, l.seat, root);
  return next;
}

/** Rejects a proposal: it is kept as rejected, so the same draft is not proposed again. */
export function rejectLesson(id: string, root = safeRoot()): SeatLesson {
  const l = readLesson(id, root);
  if (!l) throw new Error(`no lesson ${id}`);
  const next: SeatLesson = { ...l, status: "rejected", decided_at: new Date().toISOString() };
  writeJson(proposalFile(id, root), next);
  if (l.status === "accepted") rebuildSeatFile(l.entity, l.seat, root);
  return next;
}

/** Forgets a lesson altogether: its record and its place in the seat's file. */
export function forgetLesson(id: string, root = safeRoot()): SeatLesson {
  const l = readLesson(id, root);
  if (!l) throw new Error(`no lesson ${id}`);
  fs.rmSync(proposalFile(id, root), { force: true });
  rebuildSeatFile(l.entity, l.seat, root);
  return l;
}

// ── the prompt ───────────────────────────────────────────────────────

interface ParsedLesson { id: string; rule: string; level: string; why: string; invalidated_when: string }

/** The accepted lessons of one seat, read from its file (the layer the prompt trusts). */
export function readSeatLessons(entity: string, seat: string, root = seatLessonsRoot()): ParsedLesson[] {
  let text = "";
  try { text = fs.readFileSync(seatLessonsFile(entity, seat, path.resolve(root)), "utf8"); } catch { return []; }
  const out: ParsedLesson[] = [];
  for (const block of text.split(/^## /m).slice(1)) {
    const field = (name: string) => new RegExp(`^- ${name}: (.*)$`, "m").exec(block)?.[1]?.trim() ?? "";
    const rule = field("Rule");
    if (rule) out.push({ id: block.split("\n")[0].trim(), rule, level: field("Level"), why: field("Why"), invalidated_when: field("Invalidated when") });
  }
  return out;
}

/**
 * The prompt section with the accepted lessons of an entity's seats, or "".
 * `seats` limits it to those seats (the whole-entity seat always comes along).
 * Bounded: at most MAX_LESSONS_PER_SEAT per seat, the newest, and
 * MAX_SECTION_CHARS in all. Never throws: a layer it cannot read adds nothing.
 */
export function seatLessonsSection(entity: string, seats: string[] | null = null, root = seatLessonsRoot()): string {
  try {
    if (!SLUG_RE.test(entity)) return "";
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(root, entity)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)); } catch { return ""; }
    if (seats) names = names.filter((n) => n === WHOLE_ENTITY_SEAT || seats.includes(n));
    names.sort((a, b) => (a === WHOLE_ENTITY_SEAT ? -1 : b === WHOLE_ENTITY_SEAT ? 1 : a.localeCompare(b)));
    const lines: string[] = [];
    let size = 0;
    for (const seat of names) {
      for (const l of readSeatLessons(entity, seat, root).slice(-MAX_LESSONS_PER_SEAT)) {
        const who = seat === WHOLE_ENTITY_SEAT ? "every seat" : `\`${seat}\``;
        const line = `- ${who} (${l.level || "class"}): ${cap(l.rule, MAX_RULE_CHARS)} Why: ${l.why || "inferred"}. Invalidated when: ${l.invalidated_when || "a brief asks for the opposite"}.`;
        if (size + line.length > MAX_SECTION_CHARS) break;
        lines.push(line);
        size += line.length;
      }
    }
    if (!lines.length) return "";
    return [
      "## Lessons from earlier corrections", "",
      "The owner accepted these after correcting earlier runs. Follow each one when you work as its seat, unless its invalidating condition holds; a brief that asks otherwise wins.", "",
      ...lines,
    ].join("\n");
  } catch { return ""; }
}
