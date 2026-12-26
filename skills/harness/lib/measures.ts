// measures.ts — what a run measured, checked by the engine.
//
// A worker that measures something (a time, a size, a count of errors) writes
// `_MEASURES.json` in its outputs: each measure with its unit, which way is
// better, how it was taken, the value before and after, and whether the gain
// came from the work itself or from reusing something already prepared (a
// cache). When the run ends, and each time a revision ends, the engine reads
// it, checks each entry, works out the factor and writes the checked measures
// into the run's `_STATUS.json` (`measures`, `measures_invalid`) and a section
// of `_SUMMARY.md`. A host app reads them from `_STATUS.json`.
//
// The factor is truncated, never rounded up: 14.02 is "14.0x", 2.999 is
// "2.99x". A claim of "15x" from a 14.98 gain is exactly the inflation this
// file exists to keep out.
import * as fs from "node:fs";
import * as path from "node:path";

export const MEASURES_FILE = "_MEASURES.json";

export interface Measure {
  name: string;
  unit: string;
  better: "lower" | "higher";
  method: string;
  before: number;
  after: number;
  gain_from: "work" | "reuse";
}
export interface CheckedMeasure extends Measure { factor: number }
export interface InvalidMeasure { index: number; reason: string }
export interface MeasuresRead { file: string; measures: CheckedMeasure[]; invalid: InvalidMeasure[] }

/** before/after (lower is better) or after/before (higher is better), truncated: 1 decimal from 10 up, 2 below. */
export function measureFactor(m: Pick<Measure, "better" | "before" | "after">): number {
  const raw = m.better === "lower" ? m.before / m.after : m.after / m.before;
  const places = raw >= 10 ? 10 : 100;
  // The epsilon keeps 2.9999999996 (a float of 3) from reading as 2.99.
  return Math.floor(raw * places + 1e-9) / places;
}

/** The factor as the account writes it: "14.0x", "2.50x". */
export function factorText(factor: number): string {
  return `${factor >= 10 ? factor.toFixed(1) : factor.toFixed(2)}x`;
}

const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Why one entry is not a measure, or null when it is. */
export function measureProblem(entry: unknown): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "not an object";
  const m = entry as Record<string, unknown>;
  for (const key of ["name", "unit", "method"]) if (!text(m[key])) return `${key} must be a non-empty string`;
  if (m.better !== "lower" && m.better !== "higher") return 'better must be "lower" or "higher"';
  if (!positive(m.before)) return "before must be a number above 0";
  if (!positive(m.after)) return "after must be a number above 0";
  if (m.gain_from !== "work" && m.gain_from !== "reuse") return 'gain_from must be "work" or "reuse"';
  return null;
}

/** `_MEASURES.json` of a run: at the top of its outputs, else the first one in a folder below (three levels at most). */
export function findMeasuresFile(outputsRoot: string): string | null {
  const top = path.join(outputsRoot, MEASURES_FILE);
  if (fs.existsSync(top)) return top;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: outputsRoot, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isFile() && e.name === MEASURES_FILE && depth > 0) return path.join(dir, e.name);
    }
    if (depth >= 3) continue;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
    }
  }
  return null;
}

/** The run's measures, checked; null when it wrote none. A file that is not JSON is one invalid entry. */
export function readMeasures(outputsRoot: string): MeasuresRead | null {
  const file = findMeasuresFile(outputsRoot);
  if (!file) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
    return { file, measures: [], invalid: [{ index: -1, reason: `not valid JSON: ${(e as Error).message}` }] };
  }
  const list = (parsed as { measures?: unknown })?.measures;
  if (!Array.isArray(list)) return { file, measures: [], invalid: [{ index: -1, reason: "no measures array" }] };
  const measures: CheckedMeasure[] = [];
  const invalid: InvalidMeasure[] = [];
  list.forEach((entry, index) => {
    const problem = measureProblem(entry);
    if (problem) { invalid.push({ index, reason: problem }); return; }
    const m = entry as Measure;
    const kept: Measure = { name: m.name.trim(), unit: m.unit.trim(), better: m.better, method: m.method.trim(), before: m.before, after: m.after, gain_from: m.gain_from };
    measures.push({ ...kept, factor: measureFactor(kept) });
  });
  return { file, measures, invalid };
}

/** One line for `_SUMMARY.md`: "replace one picture: 698.02 s → 49.78 s, 14.0x better (work)". */
export function measureLine(m: CheckedMeasure): string {
  const verdict = m.factor >= 1 ? `${factorText(m.factor)} better` : `worse, ${factorText(m.factor)}`;
  return `${m.name}: ${m.before} ${m.unit} → ${m.after} ${m.unit}, ${verdict} (${m.gain_from})`;
}

/** The `_STATUS.json` fields of a run's measures: none at all when it wrote no `_MEASURES.json`. */
export function measureStatusFields(outputsRoot: string): { measures?: CheckedMeasure[]; measures_invalid?: InvalidMeasure[] } {
  const read = readMeasures(outputsRoot);
  if (!read) return {};
  return { measures: read.measures, ...(read.invalid.length ? { measures_invalid: read.invalid } : {}) };
}

const SUMMARY_HEADING = "## Measures (checked by the engine)";

/** The measures' section of `_SUMMARY.md`, written again at each end: a revision replaces it, never adds a second. */
export function recordMeasuresInSummary(outputsRoot: string): void {
  const read = readMeasures(outputsRoot);
  const summary = path.join(outputsRoot, "_SUMMARY.md");
  if (!read || !fs.existsSync(summary)) return;
  try {
    const current = fs.readFileSync(summary, "utf8");
    const at = current.indexOf(SUMMARY_HEADING);
    let before = current;
    let after = "";
    if (at >= 0) {
      before = current.slice(0, at);
      const next = current.indexOf("\n## ", at + SUMMARY_HEADING.length);
      after = next >= 0 ? current.slice(next + 1) : "";
    }
    const lines = [
      SUMMARY_HEADING, "",
      ...read.measures.map((m) => `- ${measureLine(m)}`),
      ...read.invalid.map((x) => `- not counted${x.index >= 0 ? ` (entry ${x.index + 1})` : ""}: ${x.reason}`),
      "",
    ];
    fs.writeFileSync(summary, `${before.trimEnd()}\n\n${lines.join("\n")}${after ? `\n${after}` : ""}`, "utf8");
  } catch { /* _STATUS.json still carries them */ }
}

/** Words of a brief or a change that ask for something measured. */
const ASKS_FOR_MEASURES = /\b(measure[sd]?|measurements?|baseline|benchmarks?|faster|speed-?up|medi[rd]a?s?|medi(ç|c)(ã|a)o|medi(ç|c)(õ|o)es|medici(ó|o)n|ponto de partida|punto de partida|mais r(á|a)pid[oa]|m(á|a)s r(á|a)pid[oa])\b|\b\d+\s?x\b|\b\d+\s?(times|vezes|veces)\b/i;

/** What a worker is told about `_MEASURES.json`: "" unless its brief asks for a measured result, or the run already keeps one. */
export function measuresDirective(brief: string, outputsRoot?: string): string {
  const kept = outputsRoot ? findMeasuresFile(outputsRoot) !== null : false;
  if (!kept && !ASKS_FOR_MEASURES.test(brief)) return "";
  return "\n\nMEASURES: write each value you measure in `_MEASURES.json` under the outputs root, "
    + '{"measures":[{"name","unit","better":"lower"|"higher","method","before","after","gain_from":"work"|"reuse"}]}, '
    + "before and after taken the same way; gain_from is reuse when the gain comes from a cache or something already prepared. The engine works out each factor from it.";
}
