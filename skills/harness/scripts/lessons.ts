#!/usr/bin/env bun
// lessons.ts — `nrv lessons`: the lessons proposed from the owner's revisions, per seat.
//
//   nrv lessons digest [--runtime <name>] [--json]
//   nrv lessons list [--status pending|accepted|rejected|all] [--entity <slug>] [--corrections] [--json]
//   nrv lessons accept <id> [--rule "<text>"] [--level case|class|all] [--why "<text>"] [--invalidated-when "<text>"] [--json]
//   nrv lessons reject <id> [--json]
//   nrv lessons forget <id> [--json]
//
// A revised run keeps its corrections when it closes. A digest reads them
// together, with one model call, and proposes the rules that repeat; an accepted
// one reaches the prompt from the next run on. The rules and the storage are in
// harness/lib/lesson-digest.ts and seat-lessons.ts; this file only reads argv and
// prints. The same list, accept and reject are the `lessons_*` tools of `nrv mcp`.
import * as fs from "node:fs";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import {
  acceptLesson, entitiesOf, EVERY_ENTITY, forgetLesson, isLesson, isLessonId, LESSON_LEVELS, listLessons, readLesson, rejectLesson, seatLessonsFile, seatLessonsRoot,
  type LessonEdit, type LessonLevel, type LessonStatus, type SeatLesson,
} from "../lib/seat-lessons.ts";
import { corrections, correctionsState, digestLessons } from "../lib/lesson-digest.ts";

const USAGE = [
  "usage: nrv lessons <command>",
  "  digest [--runtime <name>] [--json]",
  "                                    reads your corrections together and proposes the rules that repeat; spends one model call",
  "  list [--status pending|accepted|rejected|all] [--entity <slug>] [--json]   the lessons to decide on, newest first",
  "  list --corrections                every correction not yet part of a lesson, as each run left it",
  "  accept <id> [--rule \"<text>\"] [--level case|class|all] [--why \"<text>\"] [--invalidated-when \"<text>\"]",
  "                                    the lesson reaches its seat's prompt from the next run; the flags rewrite it; --rule-stdin reads it from stdin",
  "  reject <id>                       keep it out; the same draft is not proposed again",
  "  forget <id>                       remove a lesson, accepted or not",
  "",
  `Lessons live only on this computer, under ${seatLessonsRoot()}; never in the library or a pack.`,
].join("\n");

const { positional, flags } = parseArgs();
const [cmd, id] = positional;
const json = Boolean(flags.json);
const fail = (line: string, code: number = EXIT.FAILURES): never => { console.error(line); process.exit(code); };
const str = (k: string): string | undefined => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);

const whose = (l: SeatLesson) => (l.entity === EVERY_ENTITY ? "every business and squad" : l.entities ? l.entities.join(", ") : `${l.entity_kind} ${l.entity}`);
const sourcesOf = (l: SeatLesson) => {
  // One line per correction, though each has a draft per seat.
  const seen = new Map<string, { rule: string; date: string; trace_id: string }>();
  for (const draft of (l.sources ?? []).map((id) => readLesson(id))) if (draft) seen.set([draft.trace_id, draft.revision, draft.item].join(), { rule: draft.rule, date: draft.date, trace_id: draft.trace_id });
  return [...seen.values()];
};

function describe(l: SeatLesson): string {
  return [
    l.sources
      ? `${l.id}  [${l.status}]  ${whose(l)} · ${l.date} · from ${sourcesOf(l).length} correction(s) in ${l.works} work(s)`
      : `${l.id}  [${l.status}]  ${whose(l)} · seat ${l.seat} · ${l.date} · run ${l.trace_id} (revision ${l.revision})`,
    `  Rule: ${l.rule}`,
    `  Level: ${l.level} · Why: ${l.why}`,
    `  Invalidated when: ${l.invalidated_when}`,
  ].join("\n");
}

if (!cmd || cmd === "help" || flags.help) { console.log(USAGE); process.exit(cmd ? EXIT.OK : EXIT.INVALID_ARGS); }

if (cmd === "list") {
  const status = str("status") ?? "pending";
  if (!["pending", "accepted", "rejected", "all"].includes(status)) fail(`--status is pending, accepted, rejected or all (got "${status}")`, EXIT.INVALID_ARGS);
  const entity = str("entity");
  if (flags.corrections) {
    const left = corrections().filter((c) => !entity || c.entity === entity);
    if (json) { console.log(JSON.stringify({ corrections: left })); process.exit(EXIT.OK); }
    console.log(left.length ? left.map((c) => `${c.date}  ${c.entity_kind} ${c.entity} · run ${c.trace_id}\n  ${c.text}\n  ${c.ids[0]}${c.ids.length > 1 ? ` and ${c.ids.length - 1} more seat(s)` : ""}`).join("\n\n") : "No correction.");
    process.exit(EXIT.OK);
  }
  // A draft nobody read yet is a correction, not a lesson; one accepted or refused by hand is.
  const lessons = listLessons({ ...(status === "all" ? {} : { status: status as LessonStatus }), ...(entity ? { entity } : {}) }).filter(isLesson);
  const left = correctionsState();
  if (json) { console.log(JSON.stringify({ lessons: lessons.map((l) => ({ ...l, ...(l.sources ? { from: sourcesOf(l) } : {}) })), corrections: left })); process.exit(EXIT.OK); }
  console.log(lessons.length ? lessons.map(describe).join("\n\n") : `No ${status === "all" ? "" : `${status} `}lesson.`);
  if (left.fresh) console.log(`\n${left.fresh} correction(s) not read yet, of ${left.count} in ${left.works} work(s). Look for lessons in them with: nrv lessons digest  (one model call)`);
  if (!lessons.length) process.exit(EXIT.OK);
  if (status === "pending") console.log(`\nAccept one with: nrv lessons accept <id>  (or reject it: nrv lessons reject <id>)`);
  process.exit(EXIT.OK);
}

if (cmd === "digest") {
  // Nothing a work in progress decides: it spends a call and proposes to the person.
  if (Number(process.env.NIRVANA_DISPATCH_DEPTH ?? 0) > 0) fail("digest: a running work does not look for lessons; the person does");
  // The same name the engine's one-shot calls read: an installed program it names is the one asked.
  if (str("runtime")) process.env.NIRVANA_AGENT_RUNTIME = str("runtime");
  try {
    const { lessons, read, left_out, dropped, runtime } = await digestLessons();
    if (json) { console.log(JSON.stringify({ ok: true, lessons, read, left_out, dropped, runtime })); process.exit(EXIT.OK); }
    if (lessons.length) console.log(`${lessons.map(describe).join("\n\n")}\n`);
    console.log(`${read} correction(s) read${left_out ? ` (${left_out} older ones left for being too many for one call)` : ""}: ${lessons.length} lesson(s) to decide on.`);
    if (!runtime) console.log("Nothing repeats across works yet, so no model was called.");
    if (lessons.length) console.log("Accept one with: nrv lessons accept <id>  (or refuse it: nrv lessons reject <id>)");
    process.exit(EXIT.OK);
  } catch (e) {
    const error = `digest: ${(e as Error).message}`;
    if (json) console.log(JSON.stringify({ ok: false, error }));
    fail(error);
  }
}

if (cmd === "accept" || cmd === "reject" || cmd === "forget") {
  if (!id || !isLessonId(id)) fail(`${cmd}: name the lesson by its id, like L-0a1b2c3d4e (nrv lessons list shows them)`, EXIT.INVALID_ARGS);
  const level = str("level");
  if (level && !LESSON_LEVELS.includes(level as LessonLevel)) fail(`--level is case, class or all (got "${level}")`, EXIT.INVALID_ARGS);
  let lesson!: SeatLesson;
  try {
    if (cmd === "accept") {
      // From stdin, a rule with quotes or symbols passes through no shell.
      const rule = flags["rule-stdin"] ? fs.readFileSync(0, "utf8") : str("rule");
      const edit: LessonEdit = { rule, why: str("why"), invalidated_when: str("invalidated-when"), ...(level ? { level: level as LessonLevel } : {}) };
      lesson = acceptLesson(id, edit);
    } else lesson = cmd === "reject" ? rejectLesson(id) : forgetLesson(id);
  } catch (e) { fail(`${cmd}: ${(e as Error).message}`); }
  const file = entitiesOf(lesson).map((entity) => seatLessonsFile(entity, lesson.seat)).join(", ");
  if (json) { console.log(JSON.stringify({ ok: true, action: cmd, lesson, file })); process.exit(EXIT.OK); }
  console.log(describe(lesson));
  console.log(cmd === "accept" ? `Accepted: the next run of ${whose(lesson)} carries it (${file}).` : cmd === "reject" ? "Rejected." : "Forgotten.");
  process.exit(EXIT.OK);
}

fail(USAGE, EXIT.INVALID_ARGS);
