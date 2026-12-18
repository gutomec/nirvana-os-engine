// gate-media-batch.test.ts — the media files of a round share judge sessions,
// a few at a time, a byte-identical copy is not judged twice, and the run's
// log says how far the gate is.
//
// With judge_enabled `true` a book with 38 illustrations opened about forty
// judge sessions one after the other, hours of a run that only said "working",
// and a folder of CMYK copies would have doubled it. A fake gate stands in for
// quality-gate.ts here: the unit is which files go to which call.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { byteIdenticalCopies, planJudgeBatches, runDelivery, runGateOnce, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { JUDGE_BATCH_MEDIA_FILES } from "../lib/judge.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-media-batch-")));
const LOG = path.join(R, "gate-calls.jsonl");
const FAKE_GATE = path.join(R, "fake-gate.ts");

// Records each call (its files, whether it was a batch, the run's runtime it
// was handed) and passes every file, except one named `bad-*` which fails.
fs.writeFileSync(FAKE_GATE, `
import * as fs from "node:fs";
const argv = Bun.argv.slice(2);
const files = argv.filter((a) => !a.startsWith("--"));
const batch = argv.includes("--batch");
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ files, batch, runtime: process.env.NIRVANA_RUNTIME ?? null }) + "\\n");
const verdict = (f) => f.split(/[\\\\/]/).pop().startsWith("bad-")
  ? { status: "FAIL", mode: "judge", results: [{ name: "image", passed: false, score: 0.2, reasoning: "off brief", fix_list: ["redraw it"] }] }
  : { status: "PASS", mode: "judge", results: [] };
if (batch) {
  console.log(JSON.stringify({ mode: "batch", unjudged: [], verdicts: Object.fromEntries(files.map((f) => [f, verdict(f)])) }));
  process.exit(0);
}
const v = verdict(files[0]);
console.log(JSON.stringify(v));
process.exit(v.status === "PASS" ? 0 : 1);
`, "utf8");

afterEach(() => { fs.rmSync(LOG, { force: true }); });
afterAll(() => { fs.rmSync(R, { recursive: true, force: true }); });

const calls = (): Array<{ files: string[]; batch: boolean; runtime: string | null }> =>
  fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

/** A folder of `count` distinct images (an image larger than the text batch
 *  limit, as every real one is), plus the named copies of the first ones. */
function images(name: string, count: number, copies: Record<string, number> = {}): { dir: string; files: string[] } {
  const dir = path.join(R, name);
  fs.mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  for (let i = 1; i <= count; i++) {
    const f = path.join(dir, `plate-${String(i).padStart(2, "0")}.png`);
    fs.writeFileSync(f, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40_000, i)]));
    files.push(f);
  }
  for (const [copy, of] of Object.entries(copies)) {
    const f = path.join(dir, copy);
    fs.copyFileSync(files[of - 1], f);
    files.push(f);
  }
  return { dir, files };
}

describe("planJudgeBatches — media files", () => {
  test("media files share a session in groups of at most JUDGE_BATCH_MEDIA_FILES, whatever their size", () => {
    expect(JUDGE_BATCH_MEDIA_FILES).toBeGreaterThanOrEqual(4);
    expect(JUDGE_BATCH_MEDIA_FILES).toBeLessThanOrEqual(6);
    const { files } = images("plan-12", 12);
    const batches = planJudgeBatches(files);
    expect(batches.map((b) => b.length)).toEqual([5, 5, 2]);
    expect(batches.flat()).toEqual(files);
  });

  test("text files keep their own batches beside the media groups; a lone media file keeps its call", () => {
    const { dir, files } = images("plan-mixed", 6);
    const notes = ["a.md", "b.md"].map((n) => { const f = path.join(dir, n); fs.writeFileSync(f, "# Notes\n\nText.\n"); return f; });
    const batches = planJudgeBatches([...notes, ...files]);
    expect(batches).toEqual([notes, files.slice(0, 5)]);
  });
});

describe("byteIdenticalCopies", () => {
  test("a copy maps to the first file with its bytes; an HTML page and another extension never do", () => {
    const { dir, files } = images("copies", 3, { "plate-01-cmyk.png": 1 });
    const html = ["a.html", "b.html"].map((n) => { const f = path.join(dir, n); fs.writeFileSync(f, "<p>same</p>"); return f; });
    const jpg = path.join(dir, "plate-02.jpg");
    fs.copyFileSync(files[1], jpg);
    const copies = byteIdenticalCopies([...files, ...html, jpg, files[0]]);
    expect([...copies]).toEqual([[path.join(dir, "plate-01-cmyk.png"), files[0]]]);
  });
});

describe("runGateOnce — media in sessions of a few, copies once, progress told", () => {
  test("twelve images and two copies: three judge sessions, no call for the copies, and file X of Y", () => {
    const { files } = images("round", 12, { "copy-of-03.png": 3, "copy-of-07.png": 7 });
    const lines: string[] = [];
    const run = runGateOnce(files, { gateScript: FAKE_GATE, offline: false, progress: (l) => lines.push(l) });
    expect(run.pass).toBe(true);
    const seen = calls();
    expect(seen.every((c) => c.batch)).toBe(true);
    // The sessions run side by side, so they may be logged in any order.
    seen.sort((x, y) => x.files[0].localeCompare(y.files[0]));
    expect(seen.map((c) => c.files.length)).toEqual([5, 5, 2]);
    expect(seen.flatMap((c) => c.files)).toEqual(files.slice(0, 12));
    // Every file has its verdict, the copies included.
    expect(Object.keys(run.modes).sort()).toEqual([...files].sort());
    expect(lines).toEqual([
      `gate: judging files 1-5 of 14 in one session (${files.slice(0, 5).map((f) => path.basename(f)).join(", ")})`,
      `gate: judging files 6-10 of 14 in one session (${files.slice(5, 10).map((f) => path.basename(f)).join(", ")})`,
      `gate: judging files 11-12 of 14 in one session (plate-11.png, plate-12.png)`,
      `gate: file 13 of 14 (copy-of-03.png) has the same bytes as plate-03.png; its verdict is reused`,
      `gate: file 14 of 14 (copy-of-07.png) has the same bytes as plate-07.png; its verdict is reused`,
    ]);
  }, spawnBudgetMs(3));

  test("a copy of a failing file fails with it, under its own name", () => {
    const dir = path.join(R, "bad-copy");
    fs.mkdirSync(dir, { recursive: true });
    const bad = path.join(dir, "bad-cover.png");
    const copy = path.join(dir, "cover-cmyk.png");
    fs.writeFileSync(bad, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40_000, 9)]));
    fs.copyFileSync(bad, copy);
    const lines: string[] = [];
    const run = runGateOnce([bad, copy], { gateScript: FAKE_GATE, offline: false, progress: (l) => lines.push(l) });
    expect(run.pass).toBe(false);
    expect(run.fails.map((f) => path.basename(f.file))).toEqual(["bad-cover.png", "cover-cmyk.png"]);
    expect(calls()).toHaveLength(1);
    expect(lines).toEqual([
      "gate: judging file 1 of 2 (bad-cover.png)",
      "gate: file 2 of 2 (cover-cmyk.png) has the same bytes as bad-cover.png; its verdict is reused",
    ]);
  }, spawnBudgetMs(2));

  test("files the judge does not take are not counted and say nothing", () => {
    const { files } = images("offline", 3);
    const lines: string[] = [];
    runGateOnce(files, { gateScript: FAKE_GATE, offline: true, progress: (l) => lines.push(l) });
    expect(lines).toEqual([]);
    expect(calls().map((c) => c.batch)).toEqual([false, false, false]);
  }, spawnBudgetMs(3));
});

describe("runDelivery — the gate is told the run's runtime and logs its progress", () => {
  test("the gate child gets NIRVANA_RUNTIME, and the log says which files are being judged", () => {
    const { dir } = images("delivery", 6);
    const base = loadHarnessConfig(path.join(R, "no-config.yaml"));
    const logged: string[] = [];
    const args: DeliveryArgs = {
      brief: "Illustrate the book.", outputsRoot: dir, pid: "proj-media", slug: null, targetKind: "squad",
      runtime: "antigravity-cli", projectDir: dir, projectRoot: R, workingDir: R, maxRevisions: 0,
      config: { ...base, quality_gate: { ...base.quality_gate, judge_enabled: "true" } },
      audit: () => {}, gateScript: FAKE_GATE, log: (l) => logged.push(l), warn: () => {},
      runHeadlessImpl: (() => { throw new Error("no correction in this test"); }) as any,
    };
    // The judge counts as available when a runtime is on PATH: a stand-in agy.
    const bin = path.join(R, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const agy = path.join(bin, process.platform === "win32" ? "agy.cmd" : "agy");
    fs.writeFileSync(agy, process.platform === "win32" ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    try { runDelivery(args); } finally { process.env.PATH = savedPath; }
    const seen = calls();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c.runtime === "antigravity-cli")).toBe(true);
    expect(seen.filter((c) => c.batch).map((c) => c.files.length)).toEqual([5]);
    // Named by their path in the delivery, in the order the gate takes them.
    expect(logged.filter((l) => /^ {2}gate: judging files 1-5 of 6 in one session \((plate-\d\d\.png, ){4}plate-\d\d\.png\)$/.test(l))).toHaveLength(1);
    expect(logged.filter((l) => /^ {2}gate: judging file 6 of 6 \(plate-\d\d\.png\)$/.test(l))).toHaveLength(1);
  }, spawnBudgetMs(4));
});
