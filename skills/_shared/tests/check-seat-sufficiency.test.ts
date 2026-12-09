/**
 * The seat ratchet: a seat enters sufficient, or not at all.
 *
 * Debt pattern shared with the fence ceiling and the admission gate — and the
 * same test discipline: every case plants the defect and demands exit 1,
 * against fixture roots and a fixture baseline so the machine's library and
 * state are never read or written.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnBudgetMs } from "../../harness/tests/helpers/test-budgets.ts";

const GATE = join(import.meta.dir, "..", "scripts", "check-seat-sufficiency.ts");
const ROOTS: string[] = [];
afterAll(() => { for (const r of ROOTS) try { rmSync(r, { recursive: true, force: true }); } catch {} });

const SUFFICIENT_BODY = [
  "## Identity", "I make the final quality cut.",
  "## Rules",
  "1. I never approve without seeing the primary source of the data cited in the text.",
  "2. I always check the denominator before accepting the percentage.",
  "3. I reject a mean with no deviation when the distribution is skewed.",
  "4. I require a written definition of done before starting the shift.",
  "5. I refuse scope that changes after the price is agreed with the client.",
].join("\n");
const THIN_BODY = "# Specialist\nDo the work of the area.";

function library(seats: Array<[string, string, string]>): string {
  const root = mkdtempSync(join(tmpdir(), "seats-"));
  ROOTS.push(root);
  for (const [biz, emp, body] of seats) {
    const dir = join(root, biz, "employees");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, biz, "business.yaml"), `name: ${biz}\ndescription: a business for the fixture\n`, "utf8");
    writeFileSync(join(dir, emp), `---\nname: ${emp.replace(/\.md$/, "")}\n---\n${body}\n`, "utf8");
  }
  return root;
}

function run(root: string, opts: { baseline?: string[]; args?: string[] } = {}) {
  const bl = join(root, "baseline.json");
  if (opts.baseline) writeFileSync(bl, JSON.stringify({ recorded_at: "test", thin_seats: opts.baseline }), "utf8");
  const r = spawnSync(process.execPath, [GATE, "--businesses", root, "--baseline", bl, ...(opts.args ?? [])], { encoding: "utf8" });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("the ratchet refuses new thinness and tolerates recorded debt", () => {
  test("a thin seat the baseline never saw fails --strict", () => {
    const root = library([["alpha-co", "good.md", SUFFICIENT_BODY], ["alpha-co", "weak.md", THIN_BODY]]);
    const r = run(root, { baseline: [], args: ["--strict"] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NEW thinness");
    expect(r.out).toContain("alpha-co/weak.md");
  }, spawnBudgetMs(2));

  test("the same thin seat, baselined, passes — recorded debt", () => {
    const root = library([["alpha-co", "weak.md", THIN_BODY]]);
    const r = run(root, { baseline: ["alpha-co/weak.md"], args: ["--strict"] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("No seat is new thinness");
  }, spawnBudgetMs(2));

  test("an enriched seat shows the debt shrinking", () => {
    const root = library([["alpha-co", "fixed.md", SUFFICIENT_BODY]]);
    const r = run(root, { baseline: ["alpha-co/fixed.md"], args: ["--strict"] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 enriched");
  }, spawnBudgetMs(2));

  test("--record refuses to add debt without --allow-regression", () => {
    const root = library([["alpha-co", "weak.md", THIN_BODY]]);
    const r = run(root, { baseline: [], args: ["--record"] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("NEW debt");
  }, spawnBudgetMs(2));

  test("no baseline at all refuses under --strict rather than approving", () => {
    const root = library([["alpha-co", "good.md", SUFFICIENT_BODY]]);
    const r = run(root, { args: ["--strict"] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("No debt baseline recorded");
  }, spawnBudgetMs(2));

  test("a fully sufficient library with a baseline passes clean", () => {
    const root = library([["alpha-co", "good.md", SUFFICIENT_BODY]]);
    const r = run(root, { baseline: [], args: ["--strict"] });
    expect(r.code).toBe(0);
  }, spawnBudgetMs(2));
});
