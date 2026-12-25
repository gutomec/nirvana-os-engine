import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isWorkPlan, workPlanToPlan } from "../lib/work-plan.ts";
import { loadPlanFile, nodeOptionsOf, resolveProjectId } from "../scripts/multi-target.ts";
import { removeDir } from "./helpers/temp-dirs.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeDir(root); });

const noFiles = (file: string): string => { throw new Error(`no file ${file}`); };

const cafe = {
  work: "Café launch",
  request: "Launch my café: a brand, a landing page that uses it, and a review of both.",
  runtime: "claude-code",
  parts: [
    { id: "brand", business: "brandcraft", brief: "Draw the brand: logo, colors, type." },
    { id: "page", squad: "web-squad:landing", brief: "Build the landing page with the brand.", after: ["brand"], runtime: "codex", model: "gpt-5.5" },
    { id: "review", agent: "a senior editor", brief: "Review the brand and the page together.", after: ["brand", "page"] },
  ],
};

describe("a work plan in the plain shape", () => {
  test("is recognized by its parts, and the engine's own plan is not", () => {
    expect(isWorkPlan(cafe)).toBeTrue();
    expect(isWorkPlan({ schemaVersion: "nirvana.multi-target-plan/v1alpha1", graph: {} })).toBeFalse();
    expect(isWorkPlan([])).toBeFalse();
  });

  test("becomes the engine's plan: one node per part, briefs from the request, waits as depends_on, options in the payload", () => {
    const { plan, issues } = workPlanToPlan(cafe, noFiles);
    expect(issues).toEqual([]);
    expect(plan!.projectId).toBe("cafe-launch");
    expect(plan!.runtime).toBe("claude-code");
    expect(plan!.graph.nodes.map((node) => [node.id, node.type])).toEqual([["brief-main", "brief"], ["brand", "company"], ["page", "squad"], ["review", "agent"]]);
    expect(plan!.graph.edges.map((edge) => [edge.source, edge.type, edge.target])).toEqual([
      ["brief-main", "briefs", "brand"], ["page", "depends_on", "brand"], ["review", "depends_on", "brand"], ["review", "depends_on", "page"],
    ]);
    expect(nodeOptionsOf(plan!)).toEqual({ brand: { slug: "brandcraft" }, page: { slug: "web-squad:landing", runtime: "codex", model: "gpt-5.5" } });
    const pageBrief = plan!.briefs.page;
    expect(pageBrief).toStartWith("## Request (verbatim)\nLaunch my café");
    expect(pageBrief).toContain("## Your part\nBuild the landing page with the brand.");
    expect(pageBrief).toContain("- What brand delivered");
    expect(pageBrief).toContain("- review, agent-x as a senior editor: Review the brand and the page together. (it reads what you deliver)");
    expect(plan!.briefs.review).toContain("Your role: a senior editor.");
  });

  test("a brief with sections of its own goes as written", () => {
    const written = "## Request\nThe café.\n\n## Your part\nThe brand.\n\n## Done when\n- A logo. (blocking)\n";
    const { plan } = workPlanToPlan({ request: "The café.", parts: [{ id: "brand", business: "brandcraft", brief: written }] }, noFiles);
    expect(plan!.briefs.brand).toBe(written);
    const slim = "Goal: the café's brand, for its first customers.\nRequest: /p/.nirvana/requests/request-1.md\nDecisions:\n- None.\nInputs: none\nDeliver: logo.svg\nDone when:\n- A logo. (blocking)\nSession: new\n";
    expect(workPlanToPlan({ request: "The café.", parts: [{ id: "brand", business: "brandcraft", brief: slim }] }, noFiles).plan!.briefs.brand).toBe(slim);
  });

  test("every problem is reported at once, each where it is", () => {
    const { plan, issues } = workPlanToPlan({
      request: " ",
      colour: "blue",
      parts: [
        { id: "ab", business: "brandcraft", brief: "x" },
        { id: "page", business: "a", squad: "b", brief: "x", brief_file: "y.md" },
        { id: "page", agent: true, brief: "x", after: ["page", "nobody"] },
        { id: "copy", squad: "copy squad", brief: "x", colour: "red" },
      ],
    }, noFiles);
    expect(plan).toBeNull();
    expect(issues).toEqual(expect.arrayContaining([
      { path: "/request", message: expect.stringContaining("required") },
      { path: "/colour", message: expect.stringContaining("not a field") },
      { path: "/parts/0/id", message: expect.stringContaining("3 to 40") },
      { path: "/parts/1", message: expect.stringContaining("exactly one of business, squad or agent") },
      { path: "/parts/1", message: expect.stringContaining("brief or in brief_file") },
      { path: "/parts/2/id", message: "another part is already called page" },
      { path: "/parts/2/after/0", message: "a part cannot wait for itself" },
      { path: "/parts/2/after/1", message: "no part is called nobody" },
      { path: "/parts/3/squad", message: expect.stringContaining("squad slug") },
      { path: "/parts/3/colour", message: "not a field of a part" },
    ]));
  });

  test("parts waiting for each other in a circle are refused, with the circle named", () => {
    const { issues } = workPlanToPlan({
      request: "r",
      parts: [
        { id: "one", business: "a1", brief: "x", after: ["three"] },
        { id: "two", business: "a2", brief: "x", after: ["one"] },
        { id: "three", business: "a3", brief: "x", after: ["two"] },
      ],
    }, noFiles);
    expect(issues).toEqual([{ path: "/parts", message: expect.stringContaining("one → three → two → one") }]);
  });

  test("a file plan reads brief_file beside it and runs through the same loader, named after its work", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nirvana-work-plan-")));
    roots.push(root);
    fs.mkdirSync(path.join(root, "briefs"));
    fs.writeFileSync(path.join(root, "briefs", "brand.md"), "Draw the brand from the file.\n");
    const file = path.join(root, "plan.json");
    fs.writeFileSync(file, JSON.stringify({ work: "cafe", request: "The café.", parts: [{ id: "brand", business: "brandcraft", brief_file: "briefs/brand.md" }, { id: "missing", business: "x1", brief_file: "briefs/none.md" }] }));
    expect(loadPlanFile(file).issues).toEqual([{ path: "/parts/1/brief_file", message: expect.stringContaining("cannot read it") }]);
    fs.writeFileSync(file, JSON.stringify({ work: "cafe", request: "The café.", parts: [{ id: "brand", business: "brandcraft", brief_file: "briefs/brand.md" }] }));
    const { loaded, issues } = loadPlanFile(file);
    expect(issues).toEqual([]);
    expect(loaded!.file.briefs.brand).toContain("Draw the brand from the file.");
    expect(resolveProjectId(file, loaded!.file, undefined)).toBe("cafe");
  });
});
