// steps-left-out.test.ts — a squad's step that was not done is in the account
// the person reads, with its reason, or said to have none.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { silentSteps, STEPS_HEADING, STEPS_RULE, withStepsLeftOut } from "../lib/steps-left-out.ts";

const R = fs.mkdtempSync(path.join(os.tmpdir(), "steps-"));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));
fs.mkdirSync(path.join(R, "out", "docs"), { recursive: true });
fs.writeFileSync(path.join(R, "out", "docs", "Plan.md"), "x");
fs.mkdirSync(path.join(R, "out", "node_modules"), { recursive: true });
fs.writeFileSync(path.join(R, "out", "node_modules", "review.md"), "x");
const roots = [path.join(R, "out"), path.join(R, "gone")];
const step = (id: string, ...creates: string[]) => ({ id, creates });

describe("steps left out", () => {
  test("silent is a step whose files are nowhere and that the account does not name", () => {
    const steps = [step("plan", "docs/plan.md"), step("review", "review.md"), step("brand", "brand-guide"), step("cards", "{slug}-card.md"), step("shots", "*.png"), step("think"), step("score", "score.json", "notes")];
    // A slug, a pattern and a step that promises no file say nothing of what is missing.
    expect(silentSteps(steps, "Done.", roots)).toEqual(["review"]);
    expect(silentSteps(steps, `Done.\n\n${STEPS_HEADING}\n\n- review: one page needs no second reader.`, roots)).toEqual([]);
    // Named elsewhere in the account is not a reason.
    expect(silentSteps(steps, "I did the review of the plan.", roots)).toEqual(["review"]);
  });

  test("the account is left as it is when nothing is silent, and gains the lines when something is", () => {
    const review = [step("review", "review.md"), step("audit", "audit.md")];
    expect(withStepsLeftOut("Done.", [step("plan", "plan.md")], roots)).toEqual({ account: "Done.", silent: [] });
    const none = withStepsLeftOut("Done.", review, roots);
    expect(none.silent).toEqual(["review", "audit"]);
    expect(none.account).toBe(`Done.\n\n${STEPS_HEADING}\n\n- \`review\`: no reason given; none of the files it makes is here.\n- \`audit\`: no reason given; none of the files it makes is here.`);
    // It joins the worker's own section, before whatever comes after it.
    const some = withStepsLeftOut(`Done.\n\n${STEPS_HEADING}\n\n- review: too small.\n\n## Going live\n\nOpen it.`, review, roots);
    expect(some.account).toBe(`Done.\n\n${STEPS_HEADING}\n\n- review: too small.\n- \`audit\`: no reason given; none of the files it makes is here.\n\n## Going live\n\nOpen it.`);
  });

  test("the rule names the section the engine reads", () => {
    expect(STEPS_RULE).toContain(STEPS_HEADING);
  });
});
