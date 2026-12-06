// schedule-store.test.ts — 0.19.12: schedules kept next to the jobs they start.
//
// The store is a temp SQLite file and the work a schedule starts is a stand-in
// launcher that records the call and makes a job row, so these tests are about
// the bookkeeping: what is due, who gets it, what is skipped and what is kept.
// The CLI test (harness/tests/schedule-cli.e2e.test.ts) starts real dispatches.
import { afterAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJob, finishJob, getJob, openJobStore } from "../lib/job-store.ts";
import {
  anyActive, checkAction, claimSchedule, createSchedule, dueSchedules, FIRES_KEPT, getSchedule, listFires, listSchedules, nameOf,
  prepareSchedules, recordFire, removeSchedule, setEnabled, updateSchedule, type Schedule,
} from "../lib/schedule-store.ts";
import { dispatchArgs, fireSchedule, tick, type Launch } from "../../harness/lib/schedule-fire.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-schedules-"));
const opened: Database[] = [];
// Every store is closed first: Windows does not delete a database file still open.
afterAll(() => {
  for (const db of opened) db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
let n = 0;
const freshDb = () => {
  const db = openJobStore(path.join(root, `jobs-${++n}.sqlite`));
  opened.push(db);
  return prepareSchedules(db);
};

const DISPATCH = { kind: "dispatch" as const, target: { kind: "squad" as const, slug: "ledger" }, brief: "Close the month and state its total.", runtime: "claude-code" };
const NOW = new Date("2026-12-04T13:00:00.000Z");
const at = (iso: string) => new Date(iso);

/** A launcher that starts nothing: it makes a running job row and remembers who asked. */
function standIn(db: ReturnType<typeof freshDb>) {
  const calls: string[] = [];
  const launch: Launch = (schedule) => {
    calls.push(schedule.id);
    return { ok: true, job: createJob(db, { command: ["dispatch"], cwd: schedule.cwd, now: new Date(NOW.getTime() + calls.length * 1000) }).id };
  };
  return { calls, launch };
}

describe("keeping a schedule", () => {
  test("checks what it starts and names it after the brief", () => {
    expect(() => checkAction({ ...DISPATCH, brief: "Do it." })).toThrow("at least a sentence");
    expect(() => checkAction({ ...DISPATCH, target: { kind: "squad", slug: "../etc" } })).toThrow("is not a squad slug");
    expect(() => checkAction({ ...DISPATCH, max_budget_usd: -2 })).toThrow("above 0");
    expect(() => checkAction({ kind: "bot", bot: "", task: "Read the news." })).toThrow("say which bot");
    expect(() => checkAction({ kind: "nothing" } as never)).toThrow("a dispatch or a bot's call");
    expect(checkAction({ ...DISPATCH, safe: false, intake: { tone: " formal ", empty: " " } })).toEqual({ ...DISPATCH, intake: { tone: "formal" } });
    expect(nameOf({ kind: "bot", bot: "ana", task: "\n  Read the news of the day.\nThen more." })).toBe("Read the news of the day.");
  });

  test("keeps a model with the runtime it belongs to, and passes both when it fires", () => {
    expect(() => checkAction({ ...DISPATCH, runtime: null, model: "opus" })).toThrow("say which runtime runs it");
    expect(() => checkAction({ ...DISPATCH, runtime: "claude-code", model: "opus; rm -rf ~" })).toThrow("is not a model id");
    const kept = checkAction({ ...DISPATCH, runtime: "codex", model: " auto/best-free " });
    expect(kept).toEqual({ ...DISPATCH, runtime: "codex", model: "auto/best-free" });
    const args = dispatchArgs(kept as Extract<typeof kept, { kind: "dispatch" }>, "/tmp/brief.md");
    expect(args).toContain("--runtime=codex");
    expect(args).toContain("--model=auto/best-free");
    expect(dispatchArgs({ ...DISPATCH, runtime: "codex" } as never, "/tmp/brief.md").some(arg => arg.startsWith("--model"))).toBe(false);
  });

  test("starts with its first moment, and lists the active ones first, the soonest first", () => {
    const db = freshDb();
    const daily = createSchedule(db, { when: { kind: "cron", cron: "0 9 * * *" }, action: DISPATCH, cwd: root, now: NOW });
    expect(daily.status).toBe("active");
    expect(daily.name).toBe("Close the month and state its total.");
    expect(new Date(daily.next_at!) > NOW).toBe(true);
    const soon = createSchedule(db, { name: "Soon", when: { kind: "at", at: "2026-12-04T13:30:00Z" }, action: DISPATCH, cwd: root, now: NOW });
    expect(soon.next_at).toBe("2026-12-04T13:30:00.000Z");
    // Every N starts at its first moment, even when that is now.
    const every = createSchedule(db, { when: { kind: "every", every: { count: 2, unit: "hours" }, from: NOW.toISOString() }, action: DISPATCH, cwd: root, now: NOW });
    expect(every.next_at).toBe(NOW.toISOString());
    setEnabled(db, daily.id, false, NOW);
    expect(listSchedules(db).map(s => s.id)).toEqual([every.id, soon.id, daily.id]);
    expect(() => createSchedule(db, { when: { kind: "at", at: "2026-12-01T00:00:00Z" }, action: DISPATCH, cwd: root, now: NOW })).toThrow("already passed");
  });

  test("a change of when counts from now; pausing keeps it, resuming skips what came due meanwhile", () => {
    const db = freshDb();
    const s = createSchedule(db, { when: { kind: "every", every: { count: 1, unit: "hours" }, from: "2026-12-04T14:00:00Z" }, action: DISPATCH, cwd: root, now: NOW });
    const renamed = updateSchedule(db, s.id, { name: "Hourly close", now: NOW });
    expect(renamed.name).toBe("Hourly close");
    expect(renamed.next_at).toBe(s.next_at);
    const moved = updateSchedule(db, s.id, { when: { kind: "cron", cron: "0 18 * * *" }, now: NOW });
    expect(new Date(moved.next_at!).getHours()).toBe(18);
    const paused = setEnabled(db, s.id, false, NOW);
    expect(paused.status).toBe("paused");
    expect(dueSchedules(db, at("2026-12-30T00:00:00Z"))).toEqual([]);
    expect(anyActive(db)).toBe(false);
    const later = at("2026-12-10T19:00:00Z");
    const resumed = setEnabled(db, s.id, true, later);
    expect(new Date(resumed.next_at!) > later).toBe(true);
    expect(anyActive(db)).toBe(true);
    expect(() => updateSchedule(db, "sch-nope", { name: "x" })).toThrow('no schedule "sch-nope"');
  });
});

describe("coming due", () => {
  test("two ticks at once: the first to claim an occurrence gets it", () => {
    const db = freshDb();
    const s = createSchedule(db, { when: { kind: "cron", cron: "0 * * * *" }, action: DISPATCH, cwd: root, now: NOW });
    const due = at(s.next_at!);
    const [seen] = dueSchedules(db, due);
    expect(claimSchedule(db, seen!, due)).toBe(true);
    expect(claimSchedule(db, seen!, due)).toBe(false);
    expect(new Date(getSchedule(db, s.id)!.next_at!).getTime() - due.getTime()).toBe(3_600_000);
  });

  test("missed while the computer was off, it runs once, late, and counts on from now", () => {
    const db = freshDb();
    const { calls, launch } = standIn(db);
    const s = createSchedule(db, { when: { kind: "cron", cron: "0 * * * *" }, action: DISPATCH, cwd: root, now: NOW });
    const wake = at("2026-12-05T02:20:00Z");
    const fired = tick(db, { now: wake, launch });
    expect(calls).toEqual([s.id]);
    expect(fired[0]!.fire).toMatchObject({ outcome: "started", due_at: s.next_at, fired_at: wake.toISOString() });
    expect(getJob(db, fired[0]!.fire.job_id!)!.schedule_id).toBe(s.id);
    expect(getSchedule(db, s.id)!.next_at).toBe("2026-12-05T03:00:00.000Z");
    expect(tick(db, { now: wake, launch })).toEqual([]);
  });

  test("an occurrence that comes while the last is still running is skipped and recorded", () => {
    const db = freshDb();
    const { calls, launch } = standIn(db);
    const s = createSchedule(db, { when: { kind: "every", every: { count: 10, unit: "minutes" }, from: NOW.toISOString() }, action: DISPATCH, cwd: root, now: NOW });
    const first = tick(db, { now: NOW, launch })[0]!.fire;
    // Still running (no pid: nothing to find gone) ten minutes later.
    const second = tick(db, { now: at("2026-12-04T13:10:00Z"), launch })[0]!.fire;
    expect(second.outcome).toBe("skipped");
    expect(second.detail).toContain(`job ${first.job_id}`);
    finishJob(db, first.job_id!, { exit_code: 0 });
    const third = tick(db, { now: at("2026-12-04T13:20:00Z"), launch })[0]!.fire;
    expect(third.outcome).toBe("started");
    expect(calls).toEqual([s.id, s.id]);
    expect(listFires(db, s.id).map(f => f.outcome)).toEqual(["started", "skipped", "started"]);
  });

  test("what cannot start is recorded with the reason, and a one-time schedule is done once it ran", () => {
    const db = freshDb();
    const s = createSchedule(db, { when: { kind: "at", at: "2026-12-04T14:00:00Z" }, action: DISPATCH, cwd: root, now: NOW });
    const refused: Launch = () => ({ ok: false, error: 'squad "ledger" is not installed' });
    const fire = tick(db, { now: at("2026-12-04T14:00:30Z"), launch: refused })[0]!.fire;
    expect(fire).toMatchObject({ outcome: "failed", job_id: null, detail: 'squad "ledger" is not installed' });
    const done = getSchedule(db, s.id)!;
    expect(done.status).toBe("done");
    expect(done.next_at).toBeNull();
    expect(anyActive(db)).toBe(false);
  });

  test("started out of turn, it keeps its next moment; removing it takes its history", () => {
    const db = freshDb();
    const { launch } = standIn(db);
    const s = createSchedule(db, { when: { kind: "cron", cron: "0 9 * * *" }, action: DISPATCH, cwd: root, now: NOW });
    const fire = fireSchedule(db, s, { due: null, now: NOW, launch });
    expect(fire).toMatchObject({ outcome: "started", due_at: null });
    expect(getSchedule(db, s.id)!.next_at).toBe(s.next_at);
    expect(removeSchedule(db, s.id)).toBe(true);
    expect(listFires(db, s.id)).toEqual([]);
    expect(removeSchedule(db, s.id)).toBe(false);
  });

  test("keeps the last fires of each schedule", () => {
    const db = freshDb();
    const s: Schedule = createSchedule(db, { when: { kind: "cron", cron: "0 9 * * *" }, action: DISPATCH, cwd: root, now: NOW });
    for (let i = 0; i < FIRES_KEPT + 5; i++) recordFire(db, { schedule_id: s.id, due_at: null, fired_at: NOW.toISOString(), outcome: "failed", job_id: null, detail: String(i) });
    const fires = listFires(db, s.id, FIRES_KEPT + 50);
    expect(fires.length).toBe(FIRES_KEPT);
    expect(fires[0]!.detail).toBe(String(FIRES_KEPT + 4));
  });
});
