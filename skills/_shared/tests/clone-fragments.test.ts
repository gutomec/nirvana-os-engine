// Clone-resolver fragment budget regression.
//
// The defect these tests guard: the cut was `lastIndexOf("\n", budget)` over
// the already-joined text. Since the assembly order is SOUL → L1 → phase
// layers → coherence_map, the truncated tail was always the LAST requested
// layer, i.e. exactly the one the phase policy chose, while L1 (which enters
// every phase) survived intact. Measured on 2026-07-26: 175 of the 548 clones
// were amputated this way, and no error was emitted.
//
// Invariant that must never break again: on the fragmented path, the budget
// drops a WHOLE UNIT or drops nothing. It never cuts mid-way.

import { test, expect, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const CUT_MARK = "persona truncated";

// The resolver locates clones by SCOPE and requires MANIFEST.yaml. We build an
// isolated project in tmp and point the scope at it BEFORE importing the
// resolver, so the test does not depend on the user's real library.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-scope-"));
fs.mkdirSync(path.join(ROOT, "mind-clones"), { recursive: true });
// Module-scope env is process-wide: bun runs test FILES in one process, so a
// value set here and never restored leaks into every file that runs after,
// pointing them at this throwaway library. Snapshot and restore in afterAll.
const ENV_BEFORE = {
  NIRVANA_SCOPE: process.env.NIRVANA_SCOPE,
  NIRVANA_PROJECT_ROOT: process.env.NIRVANA_PROJECT_ROOT,
  NIRVANA_SCOPE_QUIET: process.env.NIRVANA_SCOPE_QUIET,
};
process.env.NIRVANA_SCOPE = "project";
process.env.NIRVANA_PROJECT_ROOT = ROOT;
process.env.NIRVANA_SCOPE_QUIET = "1";

afterAll(() => {
  for (const [k, v] of Object.entries(ENV_BEFORE)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const { resolveClonePersona } = await import("../lib/clone-resolver.ts");

let seq = 0;
/** Creates a clone fixture in the scope and returns the slug. */
function tmpClone(layerBytes: number, withSchema = true): string {
  const slug = `fixture-${++seq}`;
  const dir = path.join(ROOT, "mind-clones", slug);
  fs.mkdirSync(path.join(dir, "dna"), { recursive: true });
  fs.writeFileSync(path.join(dir, "MANIFEST.yaml"), `manifest:\n  slug: ${slug}\n`);
  fs.writeFileSync(path.join(dir, "AGENT.md"), "# Fixture\n\nthe agent body.");
  fs.writeFileSync(path.join(dir, "SOUL.md"), "# Soul\n\nthe persona voice.");
  if (withSchema) {
    const body = (name: string) =>
      "\n" + `- ${name} item long enough to take up some space.\n`.repeat(Math.max(1, Math.floor(layerBytes / 60)));
    fs.writeFileSync(
      path.join(dir, "dna", "dna-schema.md"),
      ["# DNA",
        "## L1 - Philosophies" + body("philosophy"),
        "## L2 - Mental Models" + body("model"),
        "## L3 - Heuristics" + body("heuristic"),
        "## L4 - Frameworks" + body("framework"),
        "## L5 - Methodologies" + body("methodology"),
      ].join("\n\n"),
    );
  }
  return slug;
}

const resolveDir = (slug: string, opts: any) => resolveClonePersona(slug, opts);

test("a fragment within budget comes out whole, with the requested layers", () => {
  const dir = tmpClone(300);
  const r = resolveDir(dir, { depth: "fragments", layers: ["L3", "L4"], byteBudget: 16000 });
  expect(r).not.toBeNull();
  expect(r!.depth).toBe("fragments");
  expect(r!.content).not.toContain(CUT_MARK);
  // L1 always enters, on top of the requested ones.
  expect(r!.layers_injected).toEqual(["L1", "L3", "L4"]);
});

test("a fragment OVER budget comes out complete, never cut mid-way", () => {
  const dir = tmpClone(20000);
  const r = resolveDir(dir, { depth: "fragments", layers: ["L3", "L4"], byteBudget: 4000 });
  expect(r).not.toBeNull();
  expect(r!.content).not.toContain(CUT_MARK);
  expect(r!.bytes).toBeGreaterThan(4000);
  // The layer the phase asked for has to be there — it was the one dying before.
  expect(r!.content).toContain("framework item");
  expect(r!.layers_injected).toContain("L4");
});

test("the phase-specific layer survives as much as the always-injected layer", () => {
  const dir = tmpClone(20000);
  const r = resolveDir(dir, { depth: "fragments", layers: ["L4"], byteBudget: 3000 })!;
  // The old cut preserved L1 (first) and killed L4 (last). Both must be present.
  expect(r.content).toContain("philosophy item");
  expect(r.content).toContain("framework item");
});

test("a different phase selects a different layer", () => {
  const dir = tmpClone(300);
  const plan = resolveDir(dir, { depth: "fragments", layers: ["L4", "L1"], byteBudget: 16000 })!;
  const verify = resolveDir(dir, { depth: "fragments", layers: ["L2", "L1"], byteBudget: 16000 })!;
  expect(plan.content).toContain("framework item");
  expect(plan.content).not.toContain("model item");
  expect(verify.content).toContain("model item");
  expect(verify.content).not.toContain("framework item");
});

test("the NON-fragmented path keeps the budget cut", () => {
  const dir = tmpClone(20000);
  const r = resolveDir(dir, { depth: "full", byteBudget: 5000 })!;
  expect(r.content).toContain(CUT_MARK);
});

test("a clone with no readable schema falls back to full instead of an empty persona", () => {
  const slug = tmpClone(0, false);
  const r = resolveDir(slug, { depth: "fragments", layers: ["L3"], byteBudget: 16000 });
  expect(r).not.toBeNull();
  expect(r!.depth).toBe("full");
  expect(r!.content).toContain("the agent body");
});

test("a fragment includes AGENT.md — it selects layers, it does not summarize the persona", () => {
  // The fragmented path did not read AGENT.md, and that was no
  // "per-layer selection": it swapped the agent's operational definition for the
  // derived schema. Measured on 2026-07-27: AGENT.md is 36% of what full injects,
  // and it is where Limitations, Commands and `What You Refuse to Do` live. In
  // a blind test of 5 pairs, the whole persona won 4x1 — and one judge decided
  // explicitly on `Limitations`, a section the fragment had no way to see.
  const slug = tmpClone(300);
  const r = resolveDir(slug, { depth: "fragments", layers: ["L3", "L4"], byteBudget: 16000 })!;
  expect(r.depth).toBe("fragments");
  expect(r.content).toContain("the agent body");   // AGENT.md present
  expect(r.content).toContain("the persona voice");    // SOUL.md present
  expect(r.content).toContain("heuristic item"); // the phase layer present
});

test("reference: a card with the persona paths, nothing of the persona itself", () => {
  const slug = tmpClone(4000);
  const r = resolveDir(slug, { depth: "reference" })!;
  expect(r.depth).toBe("reference");
  expect(r.files_used).toEqual([]);
  expect(r.content).toContain(`(\`${slug}\`)`);
  expect(r.content).toContain("persona files (read them when you need this expert's method, not before)");
  expect(r.content).toContain(path.join("mind-clones", slug, "AGENT.md"));
  expect(r.content).not.toContain("the agent body");
  expect(r.content).not.toContain("the persona voice");
  expect(r.bytes).toBeLessThan(600);
  expect(r.full_bytes).toBeGreaterThan(r.bytes * 5);
});
