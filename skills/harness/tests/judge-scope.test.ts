// judge-scope.test.ts — the judge charges what was asked and what is broken,
// never a format.
//
// The rubrics used to score a form of their own: a hook in the first three
// seconds, captions and a call to action were 45 of the 100 points of a video,
// and doing what the brief asked was 20. With a threshold of 70, work faithful
// to the request was sent back until it looked like every other delivery, and
// raw logs were failed for having no header (seen in real runs, 2026-12).
// Runs with: bun test skills/harness/tests
import { describe, expect, test } from "bun:test";
import { getRubric, type RubricMeta } from "../lib/rubric-selector.ts";
import { __internal__ } from "../lib/judge.ts";

const JUDGE_RUBRICS = ["prose_longform", "prose_shortform", "video", "image", "design", "code", "data_research", "juridical"];

/** Every criterion a judge rubric may score: the request, and what can be wrong or broken. A new one is
 *  added here on purpose, after asking whether it is about the form of the work. */
const ALLOWED = new Set([
  "brief_fidelity",
  "factual_precision", "complete_and_coherent", "correct_content", "it_works", "no_artifacts", "readable", "anyone_can_use_it",
  "correctness_static", "security_smells",
  "source_grounding", "no_fabrication", "calibration",
  "citation_verifiability", "legal_correctness",
]);

const criteriaOf = (rubric: RubricMeta) =>
  [...rubric.body.matchAll(/^\d+\. \*\*(\w+)\*\* \(weight (\d+)\)/gm)].map((m) => ({ name: m[1], weight: Number(m[2]) }));

describe("the criteria of the delivery's judge", () => {
  test.each(JUDGE_RUBRICS)("%s scores the request and what is broken, never a form", (name) => {
    const criteria = criteriaOf(getRubric(name)!);
    expect(criteria.length).toBeGreaterThan(1);
    expect(criteria.filter((c) => !ALLOWED.has(c.name))).toEqual([]);
    expect(criteria.reduce((sum, c) => sum + c.weight, 0)).toBe(100);
  });

  test.each(JUDGE_RUBRICS)("%s gives no criterion more weight than the request, outside a hard gate's tie", (name) => {
    const criteria = criteriaOf(getRubric(name)!);
    const fidelity = criteria.find((c) => c.name === "brief_fidelity")!;
    expect(Math.max(...criteria.map((c) => c.weight))).toBe(fidelity.weight);
  });
});

describe("the judge is told the form is the person's", () => {
  test("one file or a batch", () => {
    const video = getRubric("video")!;
    for (const persona of [__internal__.buildPersona(video), __internal__.buildBatchPersona([video])]) {
      expect(persona).toContain("The form is not yours to judge.");
      expect(persona).toContain("quote in the item the words that ask");
      expect(persona).toContain("A matter of taste is");
      expect(persona).not.toContain("what would make it better");
      expect(persona.indexOf("The form is not yours to judge.")).toBeLessThan(persona.indexOf("Rubric\n"));
    }
  });
});
