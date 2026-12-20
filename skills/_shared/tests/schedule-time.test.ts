// schedule-time.test.ts — 0.19.12: when a schedule's work comes due.
//
// Every time is local, as cron reads it, so the tests set the time zone they
// count in: São Paulo (no clock changes), New York and London (clocks change
// in March and in October or November). Nothing here reads the real clock.
import { afterEach, describe, expect, test } from "bun:test";
import {
  checkWhen, describeWhen, formatLocal, MIN_GAP_MINUTES, nextCron, nextEvery, nextOccurrence, parseCron, parseEvery, parseMoment, upcoming,
} from "../lib/schedule-time.ts";

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});
const inZone = (tz: string) => {
  process.env.TZ = tz;
};
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const stamp = (moment: Date | null) => (moment ? formatLocal(moment) : null);

describe("cron", () => {
  test("reads values, ranges, steps, lists, names and macros", () => {
    const cron = parseCron("0,30 9-17/4 1,15 jan-mar MON-fri");
    expect(cron.minutes).toEqual([0, 30]);
    expect(cron.hours).toEqual([9, 13, 17]);
    expect(cron.days).toEqual([1, 15]);
    expect(cron.months).toEqual([1, 2, 3]);
    expect(cron.weekdays).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("5/20 * * * *").minutes).toEqual([5, 25, 45]);
    expect(parseCron("0 0 * * 7").weekdays).toEqual([0]);
    expect(parseCron("@daily")).toEqual(parseCron("0 0 * * *"));
    expect(parseCron("@weekly").weekdays).toEqual([0]);
  });

  test("says what is wrong with an expression", () => {
    expect(() => parseCron("0 9 * *")).toThrow("five fields");
    expect(() => parseCron("60 9 * * *")).toThrow('"60" is not a minute');
    expect(() => parseCron("0 9 * * funday")).toThrow("is not a weekday");
    expect(() => parseCron("0 17-9 * * *")).toThrow("runs backwards");
    expect(() => parseCron("*/0 * * * *")).toThrow("whole number above 0");
  });

  test("comes due on the next matching minute, day, weekday and month", () => {
    inZone("America/Sao_Paulo");
    // Friday 2026-12-04 10:15.
    const now = local(2026, 12, 4, 10, 15);
    expect(stamp(nextCron(parseCron("0 9 * * *"), now))).toBe("Sat 2026-12-05 09:00");
    expect(stamp(nextCron(parseCron("30 10 * * *"), now))).toBe("Fri 2026-12-04 10:30");
    expect(stamp(nextCron(parseCron("0 9 * * 1-5"), now))).toBe("Mon 2026-12-07 09:00");
    expect(stamp(nextCron(parseCron("0 8 1 * *"), now))).toBe("Fri 2027-01-01 08:00");
    // The 31st skips the months without one.
    expect(upcoming({ kind: "cron", cron: "0 12 31 * *" }, now, 3).map(stamp)).toEqual(["Thu 2026-12-31 12:00", "Sun 2027-01-31 12:00", "Wed 2027-03-31 12:00"]);
    // Day of month and weekday both written: either one is enough.
    expect(upcoming({ kind: "cron", cron: "0 9 13 * 5" }, now, 3).map(stamp)).toEqual(["Fri 2026-12-11 09:00", "Sun 2026-12-13 09:00", "Fri 2026-12-18 09:00"]);
    // A leap day waits for its year.
    expect(stamp(nextCron(parseCron("0 0 29 2 *"), now))).toBe("Tue 2028-02-29 00:00");
    expect(nextCron(parseCron("0 9 30 2 *"), now)).toBeNull();
  });

  test("a time the clock skips runs right after the jump, and a repeated hour runs once", () => {
    inZone("America/New_York");
    // 2027-03-14: 02:00 becomes 03:00.
    expect(stamp(nextCron(parseCron("30 2 * * *"), local(2027, 3, 13, 12)))).toBe("Sun 2027-03-14 03:30");
    const skipped = nextCron(parseCron("30 2 * * *"), local(2027, 3, 14, 0, 0))!;
    expect(skipped.getHours()).toBe(3);
    expect(skipped.getMinutes()).toBe(30);
    expect(skipped.toISOString()).toBe("2027-03-14T07:30:00.000Z");
    // The next day it is 02:30 again.
    expect(stamp(nextCron(parseCron("30 2 * * *"), skipped))).toBe("Mon 2027-03-15 02:30");
    // 2027-11-07: 01:00 to 02:00 happens twice; 01:30 runs the first time only.
    const first = nextCron(parseCron("30 1 * * *"), local(2027, 11, 7, 0, 0))!;
    expect(first.toISOString()).toBe("2027-11-07T05:30:00.000Z");
    expect(nextCron(parseCron("30 1 * * *"), first)!.toISOString()).toBe("2027-11-08T06:30:00.000Z");
  });
});

describe("every", () => {
  test("reads a period", () => {
    expect(parseEvery("30m")).toEqual({ count: 30, unit: "minutes" });
    expect(parseEvery("2 hours")).toEqual({ count: 2, unit: "hours" });
    expect(parseEvery("1d")).toEqual({ count: 1, unit: "days" });
    expect(parseEvery("2w")).toEqual({ count: 2, unit: "weeks" });
    expect(() => parseEvery("soon")).toThrow("is not a period");
  });

  test("counts from its first moment, and a day keeps its time of day across a clock change", () => {
    inZone("Europe/London");
    const from = local(2027, 3, 26, 9, 0);
    expect(stamp(nextEvery({ count: 1, unit: "days" }, from, local(2027, 3, 25)))).toBe("Fri 2027-03-26 09:00");
    // 2027-03-28 the clocks go forward: still 09:00, 23 hours after the day before.
    expect(upcoming({ kind: "every", every: { count: 1, unit: "days" }, from: from.toISOString() }, from, 3).map(stamp))
      .toEqual(["Sat 2027-03-27 09:00", "Sun 2027-03-28 09:00", "Mon 2027-03-29 09:00"]);
    // Hours are hours, whatever the clock does.
    const hourly = upcoming({ kind: "every", every: { count: 6, unit: "hours" }, from: local(2027, 3, 27, 22).toISOString() }, local(2027, 3, 27, 22), 2);
    expect(hourly.map(d => d.toISOString())).toEqual(["2027-03-28T04:00:00.000Z", "2027-03-28T10:00:00.000Z"]);
    expect(stamp(nextEvery({ count: 2, unit: "weeks" }, local(2027, 1, 4, 8), local(2027, 1, 20)))).toBe("Mon 2027-02-01 08:00");
  });
});

describe("checking a when", () => {
  const now = new Date("2026-12-04T13:00:00.000Z");

  test("a moment in the future, a period of at least five minutes, a calendar that comes and not too often", () => {
    expect(checkWhen({ kind: "at", at: "2026-12-24T12:00:00Z" }, now)).toEqual({ kind: "at", at: "2026-12-24T12:00:00.000Z" });
    expect(() => checkWhen({ kind: "at", at: "2026-12-01T12:00:00Z" }, now)).toThrow("has already passed");
    expect(() => checkWhen({ kind: "at", at: "tomorrow" }, now)).toThrow("is not a moment");
    expect(() => checkWhen({ kind: "every", every: { count: 4, unit: "minutes" }, from: now.toISOString() }, now)).toThrow(`shortest period is ${MIN_GAP_MINUTES} minutes`);
    expect(checkWhen({ kind: "every", every: { count: 5, unit: "minutes" }, from: now.toISOString() }, now).kind).toBe("every");
    expect(() => checkWhen({ kind: "cron", cron: "* * * * *" }, now)).toThrow("more often than every 5 minutes");
    expect(() => checkWhen({ kind: "cron", cron: "0,2 9 * * *" }, now)).toThrow("more often than every 5 minutes");
    expect(checkWhen({ kind: "cron", cron: " */5   * * * * " }, now)).toEqual({ kind: "cron", cron: "*/5 * * * *" });
    expect(() => checkWhen({ kind: "cron", cron: "0 0 31 2 *" }, now)).toThrow("names no day that comes");
    expect(() => checkWhen({ kind: "nope" } as never, now)).toThrow("at, every, cron or folder");
  });

  test("a one-time moment never comes again once it passed", () => {
    expect(nextOccurrence({ kind: "at", at: "2026-12-24T12:00:00Z" }, now)?.toISOString()).toBe("2026-12-24T12:00:00.000Z");
    expect(nextOccurrence({ kind: "at", at: "2026-12-24T12:00:00Z" }, new Date("2026-12-24T12:00:00Z"))).toBeNull();
  });
});

describe("moments as a person types them", () => {
  test("a date and time in local time, an ISO moment, or a time of day", () => {
    inZone("America/Sao_Paulo");
    const now = local(2026, 12, 4, 10, 15);
    expect(stamp(parseMoment("2026-12-24 09:00", now))).toBe("Thu 2026-12-24 09:00");
    expect(stamp(parseMoment("2026-12-24T09:00", now))).toBe("Thu 2026-12-24 09:00");
    expect(parseMoment("2026-12-24T12:00:00Z", now).toISOString()).toBe("2026-12-24T12:00:00.000Z");
    expect(stamp(parseMoment("11:00", now))).toBe("Fri 2026-12-04 11:00");
    expect(stamp(parseMoment("09:00", now))).toBe("Sat 2026-12-05 09:00");
    expect(() => parseMoment("2026-02-30 09:00", now)).toThrow("is not a date and time");
    expect(() => parseMoment("25:00", now)).toThrow("is not a time of day");
    expect(() => parseMoment("next week", now)).toThrow("is not a moment");
  });
});

describe("saying when", () => {
  test("the common calendars in words, anything else as written", () => {
    inZone("America/Sao_Paulo");
    expect(describeWhen({ kind: "cron", cron: "0 9 * * *" })).toBe("every day at 09:00");
    expect(describeWhen({ kind: "cron", cron: "30 8 * * 1-5" })).toBe("on weekdays at 08:30");
    expect(describeWhen({ kind: "cron", cron: "0 9 * * 1,3" })).toBe("every Monday and Wednesday at 09:00");
    expect(describeWhen({ kind: "cron", cron: "0 10 5 * *" })).toBe("on day 5 of every month at 10:00");
    expect(describeWhen({ kind: "cron", cron: "*/15 * * * *" })).toBe("every 15 minutes");
    expect(describeWhen({ kind: "cron", cron: "20 * * * *" })).toBe("every hour at :20");
    expect(describeWhen({ kind: "cron", cron: "0 9 1 1 *" })).toBe('on the calendar "0 9 1 1 *"');
    expect(describeWhen({ kind: "every", every: { count: 1, unit: "days" }, from: local(2026, 12, 5, 7, 30).toISOString() })).toBe("every day at 07:30");
    expect(describeWhen({ kind: "every", every: { count: 1, unit: "weeks" }, from: local(2026, 12, 7, 9).toISOString() })).toBe("every Monday at 09:00");
    expect(describeWhen({ kind: "every", every: { count: 2, unit: "hours" }, from: local(2026, 12, 5, 7).toISOString() })).toBe("every 2 hours, from Sat 2026-12-05 07:00");
    expect(describeWhen({ kind: "at", at: local(2026, 12, 24, 9).toISOString() })).toBe("once, on Thu 2026-12-24 09:00");
  });
});
