// work-facts.test.ts — the one sheet of numbers and facts the parts of a work share.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { factsFile, openFacts, readFacts, workFactsDirective } from "../lib/work-facts.ts";
import { workPlanToPlan } from "../lib/work-plan.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "work-facts-")));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));

describe("the sheet", () => {
  test("starts with what the plan settled, a line each, and is never started over", () => {
    const folder = path.join(R, "a", "judgment");
    expect(readFacts(folder)).toBe("");
    openFacts(folder, ["price of the plan:\n US$ 29 a month", "- opening day: 3 March 2027"]);
    fs.appendFileSync(factsFile(folder), "- feed for a year: 560 kg, 1.62 kg a day for 346 days (part b)\n");
    openFacts(folder);
    openFacts(folder, ["opening day: 3 March 2027", "seats: 40"]);
    expect(readFacts(folder).split("\n")).toEqual([
      "- price of the plan: US$ 29 a month",
      "- opening day: 3 March 2027",
      "- feed for a year: 560 kg, 1.62 kg a day for 346 days (part b)",
      "- seats: 40",
    ]);
  });

  test("a part is told where it is, what it says now and that it only adds", () => {
    const folder = path.join(R, "b", "judgment");
    expect(workFactsDirective(folder)).toContain("It is still empty.");
    expect(fs.existsSync(folder)).toBe(false);
    openFacts(folder, ["seats: 40"]);
    const said = workFactsDirective(folder);
    expect(said).toContain(factsFile(folder));
    expect(said).toContain("- seats: 40");
    expect(said).toContain("never change or remove a line");
  });
});

describe("in a plan", () => {
  const plan = (facts: unknown) => workPlanToPlan({ request: "Open my café.", facts, parts: [{ id: "menu", agent: true, brief: "The menu." }] }, () => "");
  test("the facts travel with it", () => expect(plan(["seats: 40"]).plan).toMatchObject({ facts: ["seats: 40"] }));
  test("anything but a list of texts is refused", () => {
    for (const wrong of ["seats: 40", [""], [{ seats: 40 }]]) expect(plan(wrong).issues.map((i) => i.path)).toEqual(["/facts"]);
  });
});
