/**
 * The seat-sufficiency measure: sections + decision content, never line count.
 *
 * Calibrated 2026-08-19 against all 574 employees in the authoring library:
 * 488 rich files → 0 thin, 86 short files → 28 thin, every short-side verdict
 * verified by reading. The fixtures below are SYNTHETIC reproductions of the
 * four calibration anchors' SHAPES (the real files are paid library content
 * and never enter this repo):
 *
 *   dense-short   — few lines, real method (numbered reject-criteria)
 *   role-label    — two lines naming a role, zero method
 *   noun-checklist— many numbered lines, all bare deliverable nouns
 *   prose-method  — deep sections, method in paragraphs, few markers
 *
 * The naive bar this replaces flagged all four shapes the same way when short.
 */
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);
const { seatSufficiency, sufficiencyOfFile, stripFrontmatter } = require_("../lib/seat-sufficiency.js");

const DENSE_SHORT = `
## Identity
Quality antagonist. I knock down weak deliverables before the client sees them.

## What I look for
1. A capability claimed with no evidence to back it in the final report.
2. A number too round to have been measured: 90% with no stated denominator.
3. A conclusion the document's own body contradicts two sections earlier.
4. A recommendation with no owner, no deadline and no verifiable definition of done.
5. A chart whose axis does not start at zero, with no explicit warning to the reader.

## How I operate
I never approve on the first read. I always demand the primary source.
`;

const ROLE_LABEL = `
# Traffic Specialist
Create the detailed traffic plan with targeting and budget.
`;

const NOUN_CHECKLIST = `
# Strategy Director
Owns the strategic plan.
1. Positioning
2. Persona
3. Funnel
4. Channels
5. Budget
6. Schedule
7. Metrics
8. Risks
9. Competition
10. Roadmap
11. Stakeholders
12. Reports
`;

const PROSE_METHOD = `
## Identity
${"I analyse false alarms by separating the pattern from the noise with my own method. ".repeat(6)}

## How I decide
${"The first question is whether the signal repeats under the same boundary conditions. ".repeat(6)}

## What I deliver
${"A report any engineer can reproduce without talking to me, with the full trail. ".repeat(6)}

## Limits
${"I do not extend the report to domains where we did not calibrate the sensor ourselves. ".repeat(6)}

## Stance
${"I write for the operator on duty, in the shift's language, with no committee jargon. ".repeat(6)}
`;

describe("the four calibration shapes", () => {
  test("dense-short passes — method in few lines is sufficiency, not thinness", () => {
    const r = seatSufficiency(DENSE_SHORT);
    expect(r.verdict).toBe("sufficient");
    expect(r.signals.headings).toBeGreaterThanOrEqual(2);
    expect(r.signals.decisionLines).toBeGreaterThanOrEqual(5);
  });

  test("a two-line role label is thin", () => {
    expect(seatSufficiency(ROLE_LABEL).verdict).toBe("thin");
  });

  test("a noun checklist is thin — twelve numbered nouns carry no decisions", () => {
    // The 30-char substance floor is what separates "1. Positioning" from
    // "1. A capability claimed with no evidence…".
    const r = seatSufficiency(NOUN_CHECKLIST);
    expect(r.verdict).toBe("thin");
    expect(r.signals.decisionLines).toBe(0);
  });

  test("prose-method passes via the deep-sections branch", () => {
    const r = seatSufficiency(PROSE_METHOD);
    expect(r.verdict).toBe("sufficient");
    expect(r.signals.headings).toBeGreaterThanOrEqual(4);
    expect(r.signals.bodyChars).toBeGreaterThanOrEqual(1500);
  });
});

describe("the decision-line detectors", () => {
  test("a Portuguese decimal comma counts as a threshold — rich files write 'F1 0,63'", () => {
    const r = seatSufficiency("## Método\n## Critério\nAceito o modelo quando o F1 passa de 0,63 no conjunto de validação.\nRejeito abaixo disso.\nSempre com denominador.\nNunca sem baseline.\nMeço 2 vezes antes de reportar.");
    expect(r.verdict).toBe("sufficient");
  });

  test("table data rows count; separator rows do not", () => {
    const body = "## Matrix\n## Use\n| signal | action |\n|---|---|\n| drop > 20% | pause campaign |\n| CPA above the ceiling | swap creative |\n| ROAS < 1.2 | escalate to CEO |\n| fatigue 3 days | rotate |\n| pixel error | open ticket |";
    const r = seatSufficiency(body);
    expect(r.verdict).toBe("sufficient");
  });

  test("a giant code dump cannot buy sufficiency alone — capped at 5 lines per block", () => {
    const dump = "```\n" + Array.from({ length: 40 }, (_, i) => `line${i} = ${i}`).join("\n") + "\n```";
    const r = seatSufficiency(dump);
    expect(r.signals.decisionLines).toBe(5);
    expect(r.verdict).toBe("thin");
  });

  test("bold-line pseudo-headings count as structure", () => {
    const body = "**Identity**\nI make the final cut.\n**Rules**\n1. I never approve without seeing the primary source of the cited data.\n2. I always check the denominator before the reported percentage.\n3. I reject a mean with no deviation when the distribution is skewed.\n4. I require a written definition of done before starting.\n5. I refuse scope that changes after the price is agreed.";
    expect(seatSufficiency(body).verdict).toBe("sufficient");
  });
});

describe("frontmatter handling", () => {
  test("sufficiencyOfFile strips frontmatter before judging", () => {
    const file = `---\nname: x\nrole: y\n---\n${ROLE_LABEL}`;
    expect(sufficiencyOfFile(file).verdict).toBe("thin");
    expect(stripFrontmatter(file)).not.toContain("name: x");
  });

  test("a file with no frontmatter is judged whole", () => {
    expect(sufficiencyOfFile(DENSE_SHORT).verdict).toBe("sufficient");
  });
});
