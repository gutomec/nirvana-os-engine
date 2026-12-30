// glance-log-tail-bounded.test.ts: the log tail is bounded by the day root, not by `date`.
//
// `/api/logs?date=../../` answered with every `*.jsonl` of any folder, and a
// mind-clone's address with `../` in it answered with that folder's files. A
// value from an address decides WHICH entry under a root, never where the root
// is. And the limit decides how much of the day is parsed: the open log view
// asks again every 3 seconds.
//
// Hermetic: a temp log root and library, and beside them files no route may reach.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pinLogDirs } from "./helpers/engine-log-dirs.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { KERNEL_BUDGET_MS } from "./helpers/test-budgets.ts";

const root = makeTempRoot("nrv-glance-logtail-");
const harness = path.join(root, "harness");
const outside = path.join(root, "outside");
const maestro = path.join(root, "maestro");
const previousProjectRoot = process.env.NIRVANA_PROJECT_ROOT;

let instance: any;
let base = "";

const logDirs = pinLogDirs();

beforeAll(async () => {
  process.env.NIRVANA_PROJECT_ROOT = root;
  fs.mkdirSync(path.join(root, ".nirvana"), { recursive: true });
  // The log root exists: without it every answer is "undetermined", whatever the date.
  fs.mkdirSync(harness, { recursive: true });
  logDirs.use({ HARNESS_LOGS_DIR: harness, MAESTRO_LOGS_DIR: maestro });
  const { startServer } = await import("../lib/glance/server.ts");
  instance = await startServer({ port: 0, open: false, idleMin: 60, allowActions: false, theme: "apple" });
  base = `http://127.0.0.1:${instance.port}`;
});

afterEach(() => logDirs.use({ HARNESS_LOGS_DIR: harness, MAESTRO_LOGS_DIR: maestro }));

afterAll(() => {
  try { instance?.close(); } catch {}
  if (previousProjectRoot === undefined) delete process.env.NIRVANA_PROJECT_ROOT;
  else process.env.NIRVANA_PROJECT_ROOT = previousProjectRoot;
  logDirs.restore();
  removeDir(root);
});

function event(seq: number): string {
  return JSON.stringify({ ts: "2026-01-02T00:00:00.000Z", event: "x_probe", seq }) + "\n";
}

describe("the log tail stays inside the log root", () => {
  test("a date that is a path does not reach outside the log root", async () => {
    // A jsonl OUTSIDE the harness root, exactly what `date=../outside`
    // resolved to before the fix.
    const secret = "x_never-a-day";
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "elsewhere.jsonl"), JSON.stringify({ ts: "2026-11-17T00:00:00.000Z", event: secret }) + "\n", "utf8");

    const answer = await fetch(`${base}/api/logs?type=harness&date=../outside`).then(r => r.json()) as any;
    // A malformed date is not a day: no events, and nothing outside the root
    // is named in the answer.
    expect(JSON.stringify(answer)).not.toContain("x_never-a-day");
    expect(answer.total_in_day ?? 0).toBe(0);
  }, KERNEL_BUDGET_MS);

  test("an absolute date is refused the same way", async () => {
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "elsewhere.jsonl"), JSON.stringify({ ts: "2026-11-17T00:00:00.000Z", event: "x_never-a-day" }) + "\n", "utf8");

    const answer = await fetch(`${base}/api/logs?type=harness&date=${encodeURIComponent(outside)}`).then(r => r.json()) as any;
    expect(JSON.stringify(answer)).not.toContain("x_never-a-day");
    expect(answer.total_in_day ?? 0).toBe(0);
  }, KERNEL_BUDGET_MS);

  test("the newest events of the day come in the order they happened, and the day's total is the whole day", async () => {
    const day = path.join(harness, "2026-01-02");
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, "a.jsonl"), [1, 2].map(event).join(""), "utf8");
    fs.writeFileSync(path.join(day, "b.jsonl"), [10, 11, 12].map(event).join(""), "utf8");
    const seqs = async (limit: string) => {
      const answer = await fetch(`${base}/api/logs?type=harness&date=2026-01-02&limit=${limit}`).then(r => r.json()) as any;
      expect(answer.total_in_day).toBe(5);
      return answer.events.map((e: any) => e.seq);
    };
    expect(await seqs("2")).toEqual([11, 12]);
    expect(await seqs("4")).toEqual([2, 10, 11, 12]);
    expect(await seqs("200")).toEqual([1, 2, 10, 11, 12]);
  }, KERNEL_BUDGET_MS);

  test("only what is asked for is parsed", async () => {
    const day = path.join(harness, "2026-01-03");
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, "a.jsonl"), Array.from({ length: 2000 }, (_, i) => event(i)).join(""), "utf8");
    const parse = JSON.parse;
    let parsed = 0;
    JSON.parse = ((text: string, ...rest: any[]) => { if (text.includes("x_probe") && text.length < 200) parsed++; return (parse as any)(text, ...rest); }) as typeof JSON.parse;
    try {
      const { tailLogs } = await import("../lib/glance/data-loader.ts");
      expect(tailLogs({ type: "harness", date: "2026-01-03", limit: 5 }).events).toHaveLength(5);
    } finally { JSON.parse = parse; }
    expect(parsed).toBeGreaterThan(0);
    expect(parsed).toBeLessThanOrEqual(10);
  }, KERNEL_BUDGET_MS);
});

describe("a mind-clone's address stays inside the library", () => {
  test("a category or a name that is a path is not found, and one of the library is", async () => {
    const { paths } = await import("../../_shared/lib/bun-helpers.ts");
    fs.mkdirSync(path.join(outside, "folder"), { recursive: true });
    for (const f of ["note.md", "folder/a.txt"]) fs.writeFileSync(path.join(outside, f), "x_never-in-the-library\n", "utf8");
    const up = path.relative(paths.DNA_LIBRARY, outside).split(path.sep).join("/");
    const at = (...parts: string[]) => fetch(`${base}/api/mind-clones/${parts.map(encodeURIComponent).join("/")}`);
    for (const r of [await at("_root", `${up}/note`), await at("_root", `${up}/folder`), await at(up, "note"), await at(up, "folder", "files", "a.txt")]) {
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain("x_never-in-the-library");
    }
    expect((await fetch(`${base}/api/mind-clones/validate?slug=${encodeURIComponent(`${up}/note`)}`)).status).toBe(400);
  }, KERNEL_BUDGET_MS);
});
