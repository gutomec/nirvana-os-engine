// behavioral-rules-travel.test.ts — the four build rules reach every runtime.
//
// They lived only in the project contract, which `nrv init` writes in AGENTS.md
// (and in a CLAUDE.md or GEMINI.md the project keeps). Two independent failure
// modes: most projects never run `nrv init`, and the file a runtime reads
// differs across the eight adapters (AGENTS.md for every one, but a CLAUDE.md
// is read by claude-code in its place, and GEMINI.md by antigravity beside it). Anything that depends on a project file is
// therefore unreliable twice over.
//
// So the rules travel with what is always present: the dispatch instruction for
// the entity that builds, the skill itself for the orchestrator.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { PROJECT_CONTRACT_FILES } from "../../_shared/lib/runtime-dirs.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const tpl = fs.readFileSync(path.join(ROOT, "skills/harness/templates/DISPATCH-INSTRUCTION.template.md"), "utf8");
const skill = fs.readFileSync(path.join(ROOT, "skills/harness/SKILL.md"), "utf8");
const ADAPTERS = path.join(ROOT, "skills/_shared/adapters");

describe("the builder's rules ride the dispatch", () => {
  test("all four are present", () => {
    for (const rule of [/Think before building/i, /Minimum that solves it/i, /Surgical changes/i, /Verifiable done/i]) {
      expect(tpl).toMatch(rule);
    }
  });

  test("the anti-patterns are named concretely, not gestured at", () => {
    expect(tpl).toMatch(/do not refactor what is not broken/i);
    expect(tpl).toMatch(/abstraction for\s+single-use code/i);
    expect(tpl).toMatch(/Remove\s+orphans YOUR change created/i);
  });

  test("it says why it is carried rather than assumed", () => {
    expect(tpl).toMatch(/nrv init/);
    expect(tpl).toMatch(/the file each runtime reads differs/i);
  });
});

describe("no runtime is left out", () => {
  test("every adapter's contract file is one nrv init writes", () => {
    // If an adapter ever declares a file `nrv init` does not create, a project
    // on that runtime would silently get no contract at all.
    // AGENTS.md is always written, and a CLAUDE.md or GEMINI.md the project keeps (contractFilesIn).
    const written = new Set(PROJECT_CONTRACT_FILES);
    const missing: string[] = [];
    for (const f of fs.readdirSync(ADAPTERS)) {
      if (!f.endsWith(".md") || f === "README.md") continue;
      const text = fs.readFileSync(path.join(ADAPTERS, f), "utf8");
      for (const decl of new Set(text.match(/\b(AGENTS|CLAUDE|GEMINI|QWEN)\.md\b/g) || [])) {
        if (!written.has(decl)) missing.push(`${f} → ${decl}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("the rules do not depend on any project file to reach the builder", () => {
    // The template is written per dispatch by the orchestrator; it exists
    // regardless of whether the project was ever initialised.
    expect(tpl).toMatch(/travel with the dispatch instead of with the directory/i);
  });
});
