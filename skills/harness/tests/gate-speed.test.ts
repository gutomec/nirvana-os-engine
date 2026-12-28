// gate-speed.test.ts — the judge holds a finished delivery for as little as it can.
//
// On 2026-12-17 a delivery of 115 files waited 51 minutes for the judge: the 89
// screenshots of its own checks were opened one session after another, and all
// 115 were judged again after a single correction. Three rules follow: sessions run side by side, a file the judge passed and nobody changed
// keeps its verdict, and files of checks and evidence are not judged.
// A fake gate stands in for quality-gate.ts. Runs with: bun test skills/harness/tests
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { JUDGE_PARALLEL_SESSIONS, runDelivery, runGateOnce, type ApprovedFiles, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { isSupportingFile } from "../../_shared/lib/deliverable-noise.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-speed-")));
const LOG = path.join(R, "calls.jsonl");
const FAKE_GATE = path.join(R, "fake-gate.ts");

// Records each call with its start and end, waits a little, and fails a file whose text says "wrong".
fs.writeFileSync(FAKE_GATE, `
import * as fs from "node:fs";
const argv = Bun.argv.slice(2);
const files = argv.filter((a) => !a.startsWith("--"));
const start = Date.now();
await Bun.sleep(300);
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ files, flags: argv.filter((a) => a.startsWith("--")), start, end: Date.now() }) + "\\n");
const judged = argv.includes("--with-revisions");
const verdict = (f) => fs.readFileSync(f, "utf8").includes("wrong")
  ? { status: "FAIL", mode: "judge", critique: [{ severity: "high", issue: "the date is wrong" }], results: [{ name: "prose_shortform", passed: false, score: 0.2, reasoning: "wrong", fix_list: ["fix the date"] }] }
  : { status: "PASS", mode: judged ? "judge" : "heuristic", results: [] };
if (argv.includes("--batch")) {
  console.log(JSON.stringify({ mode: "batch", unjudged: [], verdicts: Object.fromEntries(files.map((f) => [f, verdict(f)])) }));
  process.exit(0);
}
const v = verdict(files[0]);
console.log(JSON.stringify(v));
process.exit(v.status === "PASS" ? 0 : 1);
`, "utf8");

const STANDIN_BIN = path.join(R, "bin");
writeFakeCli(STANDIN_BIN, "claude", "process.exit(0);");

afterEach(() => { fs.rmSync(LOG, { force: true }); });
afterAll(() => { fs.rmSync(R, { recursive: true, force: true }); });

type Call = { files: string[]; flags: string[]; start: number; end: number };
const calls = (): Call[] => fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const judgedFiles = (): string[] => calls().filter((c) => c.flags.includes("--with-revisions")).flatMap((c) => c.files.map((f) => path.basename(f))).sort();

function write(dir: string, files: Record<string, string | Buffer>): string[] {
  return Object.entries(files).map(([rel, body]) => {
    const f = path.join(R, dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    return f;
  });
}
const picture = (seed: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(4_000, seed)]);

describe("judge sessions run side by side", () => {
  test("never more than JUDGE_PARALLEL_SESSIONS at once, and every verdict reaches its own file", () => {
    const pictures = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${String(i).padStart(2, "0")}.png`, picture(i)]));
    const files = write("parallel", { ...pictures, "p07.png": Buffer.concat([picture(7), Buffer.from("wrong")]) });
    const run = runGateOnce(files, { gateScript: FAKE_GATE, offline: false });
    const seen = calls();
    expect(seen).toHaveLength(5);
    const together = seen.map((c) => seen.filter((o) => o.start < c.end && o.end > c.start).length);
    expect(Math.max(...together)).toBeGreaterThan(1);
    expect(Math.max(...together)).toBeLessThanOrEqual(JUDGE_PARALLEL_SESSIONS);
    expect(run.fails.map((f) => path.basename(f.file))).toEqual(["p07.png"]);
    expect(Object.keys(run.modes)).toHaveLength(25);
  }, spawnBudgetMs(6));
});

describe("automatic checks run side by side", () => {
  test("with no judge, never more than JUDGE_PARALLEL_SESSIONS at once, and every verdict reaches its own file", () => {
    const files = write("unjudged", Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`page-${i}.html`, i === 6 ? "<p>wrong</p>" : `<p>Right ${i}</p>`])));
    const run = runGateOnce(files, { gateScript: FAKE_GATE, offline: true });
    const seen = calls();
    expect(seen).toHaveLength(10);
    expect(seen.every((c) => c.flags.includes("--offline"))).toBe(true);
    const together = seen.map((c) => seen.filter((o) => o.start < c.end && o.end > c.start).length);
    expect(Math.max(...together)).toBeGreaterThan(1);
    expect(Math.max(...together)).toBeLessThanOrEqual(JUDGE_PARALLEL_SESSIONS);
    expect(run.fails.map((f) => path.basename(f.file))).toEqual(["page-6.html"]);
    expect(Object.keys(run.modes)).toEqual(files);
  }, spawnBudgetMs(10));
});

describe("a file the judge passed and nobody changed is not judged again", () => {
  test("the second round judges only what changed, and an HTML page", () => {
    const files = write("again", { "a.md": "# A\n\nRight.", "b.md": "# B\n\nwrong", "page.html": "<p>Right</p>" });
    const approved: ApprovedFiles = new Map();
    const opts = { gateScript: FAKE_GATE, offline: false, approved };
    expect(runGateOnce(files, opts).pass).toBe(false);
    fs.rmSync(LOG);
    fs.writeFileSync(files[1], "# B\n\nFixed.");
    const second = runGateOnce(files, opts);
    expect(judgedFiles()).toEqual(["b.md", "page.html"]);
    expect(second.pass).toBe(true);
    expect(second.modes[files[0]]).toBe("judge");
  }, spawnBudgetMs(6));

  test("a file that failed is judged again even when the correction left it as it was", () => {
    const files = write("stuck", { "a.md": "wrong" });
    const opts = { gateScript: FAKE_GATE, offline: false, approved: new Map() as ApprovedFiles };
    runGateOnce(files, opts);
    expect(runGateOnce(files, opts).pass).toBe(false);
    expect(calls()).toHaveLength(2);
  }, spawnBudgetMs(6));
});

describe("files of checks and evidence are not judged", () => {
  test("by folder, unless the brief names the file", () => {
    expect(isSupportingFile("businesses/x/deliverables/qa/shots/home.jpg")).toBe(true);
    expect(isSupportingFile("deliverables/Evidências/backup.txt")).toBe(true);
    expect(isSupportingFile("qa\\home.jpg")).toBe(true);
    expect(isSupportingFile("deliverables/site/index.html")).toBe(false);
    expect(isSupportingFile("deliverables/qa.md")).toBe(false);
    expect(isSupportingFile("deliverables/evidence/backup.txt", new Set(["backup.txt"]))).toBe(false);
  });

  function deliver(dir: string, brief: string): void {
    const base = loadHarnessConfig(path.join(R, "no-config.yaml"));
    const root = path.join(R, dir);
    const args: DeliveryArgs = {
      brief, outputsRoot: root, pid: `proj-${dir}`, slug: null, targetKind: "squad", runtime: "claude-code",
      projectDir: root, projectRoot: R, workingDir: R, maxRevisions: 0,
      config: { ...base, quality_gate: { ...base.quality_gate, judge_enabled: "true" } },
      audit: () => {}, gateScript: FAKE_GATE, log: () => {}, warn: () => {},
      runHeadlessImpl: (() => { throw new Error("no revision in this test"); }) as any,
    };
    // The judge counts as available when its runtime is on PATH: a stand-in, so no machine needs the real one.
    const savedPath = process.env.PATH;
    process.env.PATH = `${STANDIN_BIN}${path.delimiter}${savedPath}`;
    try { runDelivery(args); } finally { process.env.PATH = savedPath; }
  }
  const body = "Enough text to count as a deliverable. ".repeat(10);

  test("a delivery with its checks beside it: the page is judged, the checks get the automatic checks", () => {
    write("site", { "deliverables/page.md": `# Page\n\n${body}`, "deliverables/qa/home.png": picture(1), "deliverables/qa/log.txt": body });
    deliver("site", "Write the page.");
    expect(judgedFiles()).toEqual(["page.md"]);
    const support = calls().filter((c) => c.files.some((f) => path.basename(path.dirname(f)) === "qa"));
    expect(support.map((c) => c.flags.find((f) => f.startsWith("--rubrics="))).sort()).toEqual(["--rubrics=brief-fidelity", "--rubrics=secret-leak"]);
  }, spawnBudgetMs(6));

  test("evidence delivered alone is the delivery, and the judge reads it", () => {
    write("proof", { "evidence/backup.txt": body });
    deliver("proof", "Back the database up and hand over the proof.");
    expect(judgedFiles()).toEqual(["backup.txt"]);
  }, spawnBudgetMs(6));
});
