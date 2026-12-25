import { describe, expect, test } from "bun:test";
import { nodeOptionsOf, PLAN_SCHEMA_VERSION, validatePlanFile } from "../scripts/multi-target.ts";

const planWith = (payload: Record<string, unknown>) => ({
  schemaVersion: PLAN_SCHEMA_VERSION,
  brief: "Make a brand and its page.",
  briefs: { "part-brand": "Draw the brand.", "part-page": "Build the page." },
  graph: {
    nodes: [
      { id: "brief-main", type: "brief" },
      { id: "part-brand", type: "company", payload },
      { id: "part-page", type: "company", payload: { slug: "web-studio" } },
    ],
    edges: [
      { id: "brief-brand", source: "brief-main", target: "part-brand", type: "briefs" },
      { id: "page-after-brand", source: "part-page", target: "part-brand", type: "depends_on" },
    ],
  },
});

describe("a plan part's own options", () => {
  test("are read from the node's payload, in the names a plan file uses", () => {
    const { plan, issues } = validatePlanFile(planWith({ slug: "brand-studio", runtime: "codex", model: "gpt-5.5", skills: ["pdf"], skills_mode: "off", intake: { tone: "warm" }, ask_person: true }));
    expect(issues).toEqual([]);
    expect(nodeOptionsOf(plan!)).toEqual({
      "part-brand": { slug: "brand-studio", runtime: "codex", model: "gpt-5.5", skills: ["pdf"], skillsMode: "off", intake: { tone: "warm" }, askPerson: true },
      "part-page": { slug: "web-studio" },
    });
  });

  test("a value a dispatch could not take is refused before anything runs, with where it is", () => {
    const { plan, issues } = validatePlanFile(planWith({ runtime: "Claude Code", ask_person: "yes" }));
    expect(plan).toBeNull();
    expect(issues.map((issue) => issue.path).sort()).toEqual(["/graph/nodes/1/payload/ask_person", "/graph/nodes/1/payload/runtime"]);
  });
});
