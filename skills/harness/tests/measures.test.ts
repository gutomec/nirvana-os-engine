// measures.test.ts — `_MEASURES.json`, the contract a host app reads.
//
// A run that measures writes the values; the engine checks each entry and
// works out the factor, truncated so a gain is never stated above what was
// measured. The checked list goes to `_STATUS.json` (`measures`,
// `measures_invalid`) at the end of the run and of each revision; the
// delivery-pipeline suite runs that end to end.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  factorText, findMeasuresFile, measureFactor, measureLine, measureProblem, measuresDirective, measureStatusFields, readMeasures,
} from "../lib/measures.ts";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { MEASURES_HISTORY_MAX, writeDeliveryStatus } from "../lib/delivery-pipeline.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
function folder(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-measures-")));
  roots.push(d);
  return d;
}
const good = { name: "replace one picture", unit: "s", better: "lower", method: "same input, median of 3", before: 698.02, after: 49.78, gain_from: "work" };

describe("the factor", () => {
  test("lower is better: before over after; higher is better: after over before", () => {
    expect(measureFactor({ better: "lower", before: 698.02, after: 49.78 })).toBe(14);
    expect(measureFactor({ better: "higher", before: 23, after: 67 })).toBe(2.91);
  });

  test("truncated, never rounded up: one decimal from 10, two below", () => {
    expect(measureFactor({ better: "lower", before: 14.98, after: 1 })).toBe(14.9);
    expect(measureFactor({ better: "lower", before: 2.999, after: 1 })).toBe(2.99);
    expect(measureFactor({ better: "lower", before: 3, after: 1 })).toBe(3);
    expect(measureFactor({ better: "lower", before: 42.487, after: 0.135 })).toBe(314.7);
    expect(factorText(14)).toBe("14.0x");
    expect(factorText(2.5)).toBe("2.50x");
  });

  test("a worse result says so", () => {
    const m = { ...good, before: 10, after: 12, factor: measureFactor({ better: "lower", before: 10, after: 12 }) } as never;
    expect(measureLine(m)).toBe("replace one picture: 10 s → 12 s, worse, 0.83x (work)");
  });
});

describe("each entry is checked", () => {
  test.each([
    [{ ...good, name: " " }, "name must be a non-empty string"],
    [{ ...good, unit: 3 }, "unit must be a non-empty string"],
    [{ ...good, better: "up" }, 'better must be "lower" or "higher"'],
    [{ ...good, before: 0 }, "before must be a number above 0"],
    [{ ...good, after: "49" }, "after must be a number above 0"],
    [{ ...good, after: Number.POSITIVE_INFINITY }, "after must be a number above 0"],
    [{ ...good, gain_from: "luck" }, 'gain_from must be "work" or "reuse"'],
    [[1, 2], "not an object"],
  ])("%p is refused", (entry, reason) => {
    expect(measureProblem(entry)).toBe(reason);
  });

  test("a valid entry passes", () => { expect(measureProblem(good)).toBeNull(); });
});

describe("the file", () => {
  test("none: no keys at all", () => {
    const d = folder();
    expect(readMeasures(d)).toBeNull();
    expect(measureStatusFields(d)).toEqual({});
  });

  test("valid and invalid entries go apart, each invalid one with its index", () => {
    const d = folder();
    fs.writeFileSync(path.join(d, "_MEASURES.json"), JSON.stringify({ measures: [good, { ...good, gain_from: "cache" }, { ...good, name: "layout check", before: 103.91, after: 7.88, gain_from: "reuse" }] }));
    const fields = measureStatusFields(d);
    expect(fields.measures!.map((m) => [m.name, m.factor, m.gain_from])).toEqual([["replace one picture", 14, "work"], ["layout check", 13.1, "reuse"]]);
    expect(fields.measures_invalid).toEqual([{ index: 1, reason: 'gain_from must be "work" or "reuse"' }]);
  });

  test("a file that is not JSON, or has no list, is said so", () => {
    const d = folder();
    fs.writeFileSync(path.join(d, "_MEASURES.json"), "{ not json");
    expect(measureStatusFields(d).measures_invalid![0].reason).toStartWith("not valid JSON");
    fs.writeFileSync(path.join(d, "_MEASURES.json"), JSON.stringify({ items: [] }));
    expect(measureStatusFields(d)).toEqual({ measures: [], measures_invalid: [{ index: -1, reason: "no measures array" }] });
  });

  test("found in a folder below the outputs root, never inside node_modules", () => {
    const d = folder();
    fs.mkdirSync(path.join(d, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(d, "node_modules", "x", "_MEASURES.json"), "{}");
    expect(findMeasuresFile(d)).toBeNull();
    fs.mkdirSync(path.join(d, "app", "report"), { recursive: true });
    fs.writeFileSync(path.join(d, "app", "report", "_MEASURES.json"), JSON.stringify({ measures: [good] }));
    const found = findMeasuresFile(d)!;
    expect([path.basename(found), path.basename(path.dirname(found))]).toEqual(["_MEASURES.json", "report"]);
  });

  test("it is run state, never a deliverable the gate judges", () => {
    expect(isRunStateFile(path.join("out", "_MEASURES.json"))).toBe(true);
  });
});

describe("what the worker is told", () => {
  test("only when the brief asks for a measured result", () => {
    for (const brief of ["Make the render 10x faster", "Meta: 100 vezes mais rápido", "measure the baseline first", "Deixe a página mais rápida", "medir o tempo de carga"]) {
      expect(measuresDirective(brief), brief).toContain("_MEASURES.json");
    }
    for (const brief of ["Write a landing page for a dentist", "Fix the typo in the README"]) expect(measuresDirective(brief), brief).toBe("");
  });

  test("a revision of a run that keeps measures is told, whatever its words", () => {
    const d = folder();
    expect(measuresDirective("change the title", d)).toBe("");
    fs.writeFileSync(path.join(d, "_MEASURES.json"), JSON.stringify({ measures: [good] }));
    expect(measuresDirective("change the title", d)).toContain("gain_from");
  });
});

describe("the measures of each end", () => {
  const end = { state: "delivered" as const, gate: "pass" as const, serious: [], reservations: null, exit_code: 0 };
  const measured = (factor: number) => [{ ...good, before: 100, after: 100 / factor, factor }] as never;
  const read = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "_STATUS.json"), "utf8"));
  test("the delivery and each revision keep what they measured, in order, through a write that measured nothing", () => {
    const dir = folder();
    writeDeliveryStatus(dir, { ...end, measures: measured(2) });
    writeDeliveryStatus(dir, { ...end, state: "failed", exit_code: 1 });
    writeDeliveryStatus(dir, { ...end, changed_files: ["page.html"], measures: measured(3.5) });
    const status = read(dir);
    expect(status.measures[0].factor).toBe(3.5);
    expect(status.measures_history.map((e: { revision: boolean; measures: { factor: number }[] }) => [e.revision, e.measures[0]!.factor])).toEqual([[false, 2], [true, 3.5]]);
    expect(typeof status.measures_history[0].at).toBe("string");
  });
  test("a run that never measured has no history; a long one keeps its newest ends", () => {
    const dir = folder();
    writeDeliveryStatus(dir, end);
    expect(read(dir).measures_history).toBeUndefined();
    for (let i = 1; i <= MEASURES_HISTORY_MAX + 3; i++) writeDeliveryStatus(dir, { ...end, changed_files: [], measures: measured(i) });
    const history = read(dir).measures_history;
    expect(history).toHaveLength(MEASURES_HISTORY_MAX);
    expect(history.at(-1).measures[0].factor).toBe(MEASURES_HISTORY_MAX + 3);
  });
});
