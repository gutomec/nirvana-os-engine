// schedule-time.ts — when a schedule's work comes due.
//
// A schedule set by the clock says when in one of three ways: once at a moment (`at`), every
// so many minutes, hours, days or weeks from a first moment (`every`), or on a
// calendar written as a five-field cron expression (`cron`). Every time is the
// computer's local time, as cron reads it: a schedule set for 09:00 runs at
// 09:00 wherever the clock says 09:00, across daylight saving changes.
//
// When a clock change removes a time (02:30 on the night the clock jumps from
// 02:00 to 03:00), the work runs at the first moment after the jump. When a
// clock change repeats an hour, the work runs once, the first time.
//
// Nothing here reads a clock or a file: every function takes the moment it
// counts from, so the store, the CLI and the tests count the same way.

import type { FolderWhen } from "./schedule-arrivals.ts";

/** Work cannot come due more often than this: each occurrence is a run that spends tokens. */
export const MIN_GAP_MINUTES = 5;

export type EveryUnit = "minutes" | "hours" | "days" | "weeks";
export interface Every {
  count: number;
  unit: EveryUnit;
}

export type TimeWhen =
  /** Once, at this moment (ISO 8601). */
  | { kind: "at"; at: string }
  /** Every `every`, the first time at `from` (ISO 8601). Days and weeks keep the local time of day. */
  | { kind: "every"; every: Every; from: string }
  /** On the calendar a five-field cron expression gives, in local time. */
  | { kind: "cron"; cron: string };

/** By the clock, or when a file arrives in a folder (schedule-arrivals.ts): that one has no next moment. */
export type When = TimeWhen | FolderWhen;

const UNIT_MINUTES: Record<EveryUnit, number> = { minutes: 1, hours: 60, days: 1440, weeks: 10080 };

// ── cron ────────────────────────────────────────────────────────────────

export interface Cron {
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  /** 0 is Sunday; a 7 in the expression reads as 0. */
  weekdays: number[];
  /** Day of month or weekday written as `*`: then only the other one decides. */
  anyDay: boolean;
  anyWeekday: boolean;
}

const MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, base: 1 },
  { name: "weekday", min: 0, max: 7, names: DAY_NAMES, base: 0 },
] as const;

function cronValue(text: string, field: (typeof FIELDS)[number]): number {
  const named = "names" in field ? field.names.indexOf(text.toLowerCase()) : -1;
  const value = named >= 0 ? named + ("base" in field ? field.base : 0) : /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(value) || value < field.min || value > field.max) {
    throw new Error(`cron: "${text}" is not a ${field.name} (${field.min} to ${field.max})`);
  }
  return value;
}

function cronField(text: string, field: (typeof FIELDS)[number]): number[] {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    if (!range || part.split("/").length > 2) throw new Error(`cron: "${part}" is not a ${field.name}`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron: the step in "${part}" is not a whole number above 0`);
    let low: number;
    let high: number;
    if (range === "*") [low, high] = [field.min, field.name === "weekday" ? 6 : field.max];
    else if (range.includes("-")) {
      const [a, b] = range.split("-");
      [low, high] = [cronValue(a ?? "", field), cronValue(b ?? "", field)];
      if (low > high) throw new Error(`cron: "${range}" runs backwards`);
    } else {
      low = cronValue(range, field);
      // "5/15" is 5, 20, 35, 50: from the value to the end.
      high = stepText === undefined ? low : field.max;
    }
    for (let v = low; v <= high; v += step) values.add(field.name === "weekday" && v === 7 ? 0 : v);
  }
  return [...values].sort((a, b) => a - b);
}

/** Read a cron expression (five fields, or a macro such as `@daily`). Throws with what is wrong. */
export function parseCron(expression: string): Cron {
  const text = MACROS[expression.trim().toLowerCase()] ?? expression.trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron: "${expression}" needs five fields: minute hour day-of-month month weekday`);
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => cronField(part, FIELDS[i]!));
  return { minutes: minutes!, hours: hours!, days: days!, months: months!, weekdays: weekdays!, anyDay: parts[2] === "*", anyWeekday: parts[4] === "*" };
}

/** Day of month and weekday both written: either one is enough, as cron has always read them. */
function dayMatches(cron: Cron, day: Date): boolean {
  const byDay = cron.days.includes(day.getDate());
  const byWeekday = cron.weekdays.includes(day.getDay());
  if (cron.anyDay && cron.anyWeekday) return true;
  if (cron.anyDay) return byWeekday;
  if (cron.anyWeekday) return byDay;
  return byDay || byWeekday;
}

/** The first moment after `after` the calendar names, or null when it names none (February 30). */
export function nextCron(cron: Cron, after: Date): Date | null {
  let day = new Date(after.getFullYear(), after.getMonth(), after.getDate());
  // Eight years reach every leap day a calendar may wait for.
  for (let i = 0; i < 366 * 8; i++) {
    if (cron.months.includes(day.getMonth() + 1) && dayMatches(cron, day)) {
      let best: Date | null = null;
      for (const hour of cron.hours) {
        for (const minute of cron.minutes) {
          // A time the clock skips that night comes out as the moment after the jump.
          const moment = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
          if (moment > after && (!best || moment < best)) best = moment;
        }
      }
      if (best) return best;
    }
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
  }
  return null;
}

// ── every ───────────────────────────────────────────────────────────────

/** Read "30m", "2h", "1d", "2w", or "90 minutes", "1 day". Throws with what is wrong. */
export function parseEvery(text: string): Every {
  const match = /^\s*(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|wk|wks|weeks?)\s*$/i.exec(text);
  if (!match) throw new Error(`every: "${text}" is not a period: write 30m, 2h, 1d or 1w`);
  const count = Number(match[1]);
  const letter = match[2]!.toLowerCase()[0];
  const unit: EveryUnit = letter === "m" ? "minutes" : letter === "h" ? "hours" : letter === "d" ? "days" : "weeks";
  if (count < 1) throw new Error("every: the period is at least 1");
  return { count, unit };
}

/** The first moment after `after` that `from` plus a whole number of periods reaches. */
export function nextEvery(every: Every, from: Date, after: Date): Date {
  if (from > after) return from;
  if (every.unit === "minutes" || every.unit === "hours") {
    const step = every.count * UNIT_MINUTES[every.unit] * 60_000;
    return new Date(from.getTime() + (Math.floor((after.getTime() - from.getTime()) / step) + 1) * step);
  }
  // Days and weeks count on the calendar, so 09:00 stays 09:00 after a clock change.
  const stepDays = every.count * (every.unit === "weeks" ? 7 : 1);
  let k = Math.max(0, Math.floor((after.getTime() - from.getTime()) / (stepDays * 86_400_000)) - 1);
  for (;; k++) {
    const moment = new Date(from.getFullYear(), from.getMonth(), from.getDate() + k * stepDays, from.getHours(), from.getMinutes());
    if (moment > after) return moment;
  }
}

// ── when ────────────────────────────────────────────────────────────────

/** The next moment the work comes due after `after`, or null when it never will again. */
export function nextOccurrence(when: When, after: Date): Date | null {
  switch (when.kind) {
    case "at": {
      const at = new Date(when.at);
      return at > after ? at : null;
    }
    case "every":
      return nextEvery(when.every, new Date(when.from), after);
    case "cron":
      return nextCron(parseCron(when.cron), after);
    case "folder":
      return null;
  }
}

/** The next `count` moments after `after`. */
export function upcoming(when: When, after: Date, count: number): Date[] {
  const moments: Date[] = [];
  let from = after;
  while (moments.length < count) {
    const next = nextOccurrence(when, from);
    if (!next) break;
    moments.push(next);
    from = next;
  }
  return moments;
}

/**
 * Check a `when` before it is kept: well formed, coming due at least once after `now`, and never twice within
 * MIN_GAP_MINUTES. Returns it with its moments normalized to ISO; throws with what is wrong.
 */
export function checkWhen(when: TimeWhen, now: Date): TimeWhen {
  let checked: TimeWhen;
  if (when?.kind === "at") {
    const at = new Date(when.at);
    if (Number.isNaN(at.getTime())) throw new Error(`at: "${when.at}" is not a moment`);
    if (at <= now) throw new Error(`at: ${formatLocal(at)} has already passed`);
    checked = { kind: "at", at: at.toISOString() };
  } else if (when?.kind === "every") {
    const count = Number(when.every?.count);
    const unit = when.every?.unit;
    if (!Number.isInteger(count) || count < 1 || !(unit in UNIT_MINUTES)) throw new Error("every: the period is a whole number of minutes, hours, days or weeks");
    if (count * UNIT_MINUTES[unit] < MIN_GAP_MINUTES) throw new Error(`every: the shortest period is ${MIN_GAP_MINUTES} minutes`);
    const from = new Date(when.from);
    if (Number.isNaN(from.getTime())) throw new Error(`every: "${when.from}" is not a moment to start from`);
    checked = { kind: "every", every: { count, unit }, from: from.toISOString() };
  } else if (when?.kind === "cron") {
    parseCron(String(when.cron ?? ""));
    const moments = upcoming(when, now, 50);
    if (!moments.length) throw new Error(`cron: "${when.cron}" names no day that comes`);
    for (let i = 1; i < moments.length; i++) {
      if (moments[i]!.getTime() - moments[i - 1]!.getTime() < MIN_GAP_MINUTES * 60_000) {
        throw new Error(`cron: "${when.cron}" comes due more often than every ${MIN_GAP_MINUTES} minutes`);
      }
    }
    checked = { kind: "cron", cron: when.cron.trim().replace(/\s+/g, " ") };
  } else {
    throw new Error("when: say it with at, every, cron or folder");
  }
  return checked;
}

// ── reading and saying moments ──────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A local moment as "Thu 2026-12-24 09:00": the same on every system, whatever its language. */
export function formatLocal(moment: Date): string {
  return `${WEEKDAYS[moment.getDay()]!.slice(0, 3)} ${moment.getFullYear()}-${pad(moment.getMonth() + 1)}-${pad(moment.getDate())} ${pad(moment.getHours())}:${pad(moment.getMinutes())}`;
}

/**
 * Read a moment the way a person types it: "2026-12-24 09:00" or "2026-12-24T09:00" in local time, an ISO moment
 * with its offset, or "09:00" for the next time the clock reads it. Throws with what is wrong.
 */
export function parseMoment(text: string, now: Date): Date {
  const value = text.trim();
  const time = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (time) {
    const [hour, minute] = [Number(time[1]), Number(time[2])];
    if (hour > 23 || minute > 59) throw new Error(`"${text}" is not a time of day`);
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute);
    return today > now ? today : new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, minute);
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(value);
  if (local) {
    const [y, mo, d, h, mi] = local.slice(1).map(Number) as [number, number, number, number, number];
    const moment = new Date(y, mo - 1, d, h, mi);
    if (moment.getMonth() !== mo - 1 || moment.getDate() !== d || h > 23 || mi > 59) throw new Error(`"${text}" is not a date and time`);
    return moment;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    const moment = new Date(value);
    if (!Number.isNaN(moment.getTime())) return moment;
  }
  throw new Error(`"${text}" is not a moment: write 2026-12-24 09:00, or 09:00 for the next time the clock reads it`);
}

/** "30 minutes", "1 hour", "2 weeks". */
function period(every: Every): string {
  const word = every.unit.slice(0, -1);
  return every.count === 1 ? word : `${every.count} ${every.unit}`;
}

function list(words: string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** When the work comes due, in a few English words, for the CLI. Apps say it in their own language from `when`. */
export function describeWhen(when: When): string {
  if (when.kind === "folder") return `when a file${when.files ? ` like ${when.files}` : ""} arrives in ${when.folder}`;
  if (when.kind === "at") return `once, on ${formatLocal(new Date(when.at))}`;
  if (when.kind === "every") {
    const from = new Date(when.from);
    const clock = `${pad(from.getHours())}:${pad(from.getMinutes())}`;
    if (when.every.unit === "days" && when.every.count === 1) return `every day at ${clock}`;
    if (when.every.unit === "weeks" && when.every.count === 1) return `every ${WEEKDAYS[from.getDay()]} at ${clock}`;
    return `every ${period(when.every)}, from ${formatLocal(from)}`;
  }
  const parts = when.cron.split(" ");
  const cron = (() => {
    try { return parseCron(when.cron); } catch { return null; }
  })();
  if (!cron || parts.length !== 5) return `on the calendar "${when.cron}"`;
  const [minute, hour, day, month, weekday] = parts as [string, string, string, string, string];
  const single = (field: string) => /^\d+$/.test(field);
  const clock = single(minute) && single(hour) ? `${pad(Number(hour))}:${pad(Number(minute))}` : null;
  const step = /^\*\/(\d+)$/.exec(minute);
  if (step && hour === "*" && day === "*" && month === "*" && weekday === "*") return `every ${step[1]} minutes`;
  if (single(minute) && hour === "*" && day === "*" && month === "*" && weekday === "*") return `every hour at :${pad(Number(minute))}`;
  if (clock && month === "*") {
    if (day === "*" && weekday === "*") return `every day at ${clock}`;
    if (day === "*" && weekday === "1-5") return `on weekdays at ${clock}`;
    if (day === "*") return `every ${list(cron.weekdays.map(d => WEEKDAYS[d]!))} at ${clock}`;
    if (weekday === "*" && single(day)) return `on day ${Number(day)} of every month at ${clock}`;
  }
  return `on the calendar "${when.cron}"`;
}
