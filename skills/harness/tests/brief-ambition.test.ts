// brief-ambition.test.ts — `nrv brief check` warns on a Done when line that is
// a target with nothing to check it by, and never fails the brief for it.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ambitionWarnings, isUncheckedTarget } from "../lib/brief-ambition.ts";

describe("which lines are targets with no measure", () => {
  test.each([
    "The render is 100x faster",
    "O app fica 10 vezes mais rápido",
    "La página carga 5 veces más rápido",
    "A experiência fica muito melhor",
    "The search is much better",
    "Load time drops drastically",
    "O custo cai significativamente",
    "Mucho mejor que la versión actual",
  ])("%p is warned", (line) => {
    expect(isUncheckedTarget(line)).toBe(true);
  });

  test.each([
    "p95 under 200 ms",
    "the test X passes",
    "The render is 10x faster than the 698 s baseline, measured the same way",
    "Each picture is replaced in under 60 s (median of 3)",
    "Errors drop significantly: under 5% of requests",
    "The schema in `report.schema.json` validates every file",
    "O tempo cai 10 vezes, medido no benchmark de antes",
    "The page has a clear title",
  ])("%p is not", (line) => {
    expect(isUncheckedTarget(line)).toBe(false);
  });

  test("the warning sends the target to Goal and the check to the measurement", () => {
    const [w] = ambitionWarnings([{ description: "100x faster" }, { description: "p95 under 200 ms" }]);
    expect(w).toContain('"100x faster"');
    expect(w).toContain("Goal");
    expect(w).toContain("Done when");
    expect(ambitionWarnings([{ description: "p95 under 200 ms" }])).toEqual([]);
  });
});

const BRIEF = path.resolve(import.meta.dir, "..", "scripts", "brief.ts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-brief-ambition-")));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

function check(doneWhen: string[], extra: string[] = []) {
  const file = path.join(TMP, `brief-${Math.random().toString(36).slice(2)}.md`);
  fs.writeFileSync(file, [
    "## Request (verbatim)", "Make the export faster.", "",
    "## Decisions", "- None.", "",
    "## Your part", "The export.", "",
    "## Inputs", "- None.", "",
    "## Done when", ...doneWhen.map((d) => `- ${d}`), "",
    "## Output", "The export script.", "",
  ].join("\n"));
  return spawnSync(process.execPath, [BRIEF, "check", file, ...extra], { cwd: TMP, encoding: "utf8", env: { ...process.env, NIRVANA_VISUAL_CHECKS: "0" } });
}

describe("nrv brief check", () => {
  test("warns and still passes, exit 0", () => {
    const r = check(["The export is 100x faster (blocking)", "The export still writes every row"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('⚠ Done when: "The export is 100x faster" is a target');
    expect(r.stdout).toContain("brief ok");
  });

  test("--json carries the warnings apart from the problems", () => {
    const r = check(["The export is muito melhor"], ["--json"]);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.ok).toBe(true);
    expect(out.problems).toEqual([]);
    expect(out.warnings).toHaveLength(1);
  });

  test("a measured line says nothing", () => {
    const r = check(["The export of 10k rows takes under 2 s, median of 3 (blocking)"]);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain("⚠");
  });
});
