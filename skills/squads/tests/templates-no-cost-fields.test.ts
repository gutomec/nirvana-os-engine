// templates-no-cost-fields.test.ts — scaffolds carry no cost estimate or spend ceiling.
//
// Both fields stay optional in the protocols, but no entity declares them:
// whether a run has a spend ceiling is decided when it runs. A template that
// carries one puts it into every squad or business created from it.
//
// Runs with: bun test skills/squads/tests
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe("templates declare no cost fields", () => {
  const roots = [join(REPO, "skills", "squads", "templates"), join(REPO, "skills", "businesses", "templates")];
  for (const file of roots.flatMap(files)) {
    test(file.slice(REPO.length + 1), () => {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/^\s*estimated_cost_usd\s*:/m);
      expect(text).not.toMatch(/^\s*run_budget_usd\s*:/m);
    });
  }
});
