import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { openingLines, type Opening } from "../lib/opening-lines.ts";

const home = path.resolve("/home/ana");
const base: Opening = { project: path.join(home, "shop"), outputs: path.join(home, "shop", "outputs"), profile: "balanced", effort: "high", inheritedFrom: "claude-code", rounds: 2, extraRounds: 1, visualChecks: true };

describe("what a dispatch says before it spends anything", () => {
  test("an agent reads every setting by its name", () => {
    const [where, how] = openingLines(base, "agent", home);
    expect(where).toBe(`  project: ${base.project} · outputs under ${base.outputs}`);
    expect(how).toBe("  profile: balanced · effort: high on claude-code, the calling session's; the runtime's own elsewhere · gate corrections: 2 (+1 for serious findings) · visual checks: on");
    expect(openingLines({ ...base, effort: null, inheritedFrom: null, rounds: 0, visualChecks: false }, "agent", home)[1]).toBe("  profile: balanced · effort: the runtime's own · gate corrections: 0 · visual checks: off");
  });

  test("a person reads where the files go and how often the work may go back, with no setting's name", () => {
    const lines = openingLines(base, "person", home);
    expect(lines).toEqual([`  The files go to ${path.join("~", "shop", "outputs")}.`, "  It works at high effort; if the final check finds a problem, the work goes back up to 2 times."]);
    expect(lines.join(" ")).not.toMatch(/profile:|gate|runtime/);
  });

  test("outside a project it says how to make one, and a path outside the home stays whole", () => {
    const outputs = path.resolve("/srv/outputs");
    const lines = openingLines({ ...base, project: null, outputs, effort: null, rounds: 1 }, "person", home);
    expect(lines[0]).toBe(`  The files go to ${outputs}. This folder is not a Nirvana project; \`nrv init\` makes it one.`);
    expect(lines[1]).toBe("  It works at the AI program's own effort; if the final check finds a problem, the work goes back once.");
    expect(openingLines({ ...base, rounds: 0 }, "person", home)[1]).toContain("the work never goes back for corrections");
  });
});
