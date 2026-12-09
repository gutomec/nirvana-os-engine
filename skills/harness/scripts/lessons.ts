#!/usr/bin/env bun
// lessons.ts — `nrv lessons`: the lessons proposed from the owner's revisions, per seat.
//
//   nrv lessons list [--status pending|accepted|rejected|all] [--entity <slug>] [--json]
//   nrv lessons accept <id> [--rule "<text>"] [--level case|class|all] [--why "<text>"] [--invalidated-when "<text>"] [--json]
//   nrv lessons reject <id> [--json]
//   nrv lessons forget <id> [--json]
//
// A revised run proposes them when it closes; an accepted one reaches its
// seat's prompt from the next run on. The rules and the storage are in
// harness/lib/seat-lessons.ts; this file only reads argv and prints. The same
// list, accept and reject are the `lessons_*` tools of `nrv mcp`.
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import {
  acceptLesson, forgetLesson, isLessonId, LESSON_LEVELS, listLessons, rejectLesson, seatLessonsFile, seatLessonsRoot,
  type LessonEdit, type LessonLevel, type LessonStatus, type SeatLesson,
} from "../lib/seat-lessons.ts";

const USAGE = [
  "usage: nrv lessons <command>",
  "  list [--status pending|accepted|rejected|all] [--entity <slug>] [--json]   pending by default, newest first",
  "  accept <id> [--rule \"<text>\"] [--level case|class|all] [--why \"<text>\"] [--invalidated-when \"<text>\"]",
  "                                    the lesson reaches its seat's prompt from the next run; the flags rewrite it",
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

function describe(l: SeatLesson): string {
  return [
    `${l.id}  [${l.status}]  ${l.entity_kind} ${l.entity} · seat ${l.seat} · ${l.date} · run ${l.trace_id} (revision ${l.revision})`,
    `  Rule: ${l.rule}`,
    `  Level: ${l.level} · Why: ${l.why}`,
    `  Invalidated when: ${l.invalidated_when}`,
  ].join("\n");
}

if (!cmd || cmd === "help" || flags.help) { console.log(USAGE); process.exit(cmd ? EXIT.OK : EXIT.INVALID_ARGS); }

if (cmd === "list") {
  const status = str("status") ?? "pending";
  if (!["pending", "accepted", "rejected", "all"].includes(status)) fail(`--status is pending, accepted, rejected or all (got "${status}")`, EXIT.INVALID_ARGS);
  const lessons = listLessons({ ...(status === "all" ? {} : { status: status as LessonStatus }), ...(str("entity") ? { entity: str("entity") } : {}) });
  if (json) { console.log(JSON.stringify({ lessons })); process.exit(EXIT.OK); }
  if (!lessons.length) { console.log(`No ${status === "all" ? "" : `${status} `}lesson.`); process.exit(EXIT.OK); }
  console.log(lessons.map(describe).join("\n\n"));
  if (status === "pending") console.log(`\nAccept one with: nrv lessons accept <id>  (or reject it: nrv lessons reject <id>)`);
  process.exit(EXIT.OK);
}

if (cmd === "accept" || cmd === "reject" || cmd === "forget") {
  if (!id || !isLessonId(id)) fail(`${cmd}: name the lesson by its id, like L-0a1b2c3d4e (nrv lessons list shows them)`, EXIT.INVALID_ARGS);
  const level = str("level");
  if (level && !LESSON_LEVELS.includes(level as LessonLevel)) fail(`--level is case, class or all (got "${level}")`, EXIT.INVALID_ARGS);
  let lesson!: SeatLesson;
  try {
    if (cmd === "accept") {
      const edit: LessonEdit = { rule: str("rule"), why: str("why"), invalidated_when: str("invalidated-when"), ...(level ? { level: level as LessonLevel } : {}) };
      lesson = acceptLesson(id, edit);
    } else lesson = cmd === "reject" ? rejectLesson(id) : forgetLesson(id);
  } catch (e) { fail(`${cmd}: ${(e as Error).message}`); }
  const file = seatLessonsFile(lesson.entity, lesson.seat);
  if (json) { console.log(JSON.stringify({ ok: true, action: cmd, lesson, file })); process.exit(EXIT.OK); }
  console.log(describe(lesson));
  console.log(cmd === "accept" ? `Accepted: the next run of ${lesson.entity} carries it (${file}).` : cmd === "reject" ? "Rejected." : "Forgotten.");
  process.exit(EXIT.OK);
}

fail(USAGE, EXIT.INVALID_ARGS);
