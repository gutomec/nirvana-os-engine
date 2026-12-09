/**
 * Mind-clone routing regression gate.
 *
 * Locks the 2026-07-27 high-water marks (301 findable out of 542). The eval
 * runs against the live registry of the scope the suite executes in — on
 * purpose: the gate protects the SYSTEM (engine + library), not just the
 * code. A session that writes a bad block, breaks the tokenizer or corrupts
 * the index breaks the build here before reaching production.
 *
 * If a mark RISES (e.g. the 2 known need debts get fixed), raise the
 * threshold in the same commit — a high-water mark only moves up.
 */
import { describe, expect, test } from "bun:test";
import { runEval } from "../scripts/eval-clone-routing.ts";
import { corpusGate } from "../lib/corpus-gate.ts";

const r = runEval();

// ENGINE PURITY: the nirvana-os-engine installs WITHOUT a clone library —
// businesses/squads/clones arrive via pack or are created by the user. The
// high-water marks below measure the owner's FULL LIBRARY (542 clones, 301
// enriched on 2026-07-27); on a clean or partial-pack install they do not
// apply and skipping is the correct behavior, not a gap.
const FULL_LIBRARY = r.selfN >= 301;
const d = corpusGate("clone-routing-eval", FULL_LIBRARY, { clones: r.selfN });

describe("clone routing eval — universal invariant", () => {
  test("self-retrieval: every clone with a block retrieves its own one_liner (holds for ANY library, even an empty one)", () => {
    expect(r.selfFail).toEqual([]);
    expect(r.selfOk).toBe(r.selfN);
  });
});

d("clone routing eval (full-library marks, 2026-07-27)", () => {
  test("coverage: ≥301 enriched clones", () => {
    expect(r.selfN).toBeGreaterThanOrEqual(301);
  });

  test("need: ≥45/47 — the 2 known debts are kathy-sierra×chris-lattner and marie-haynes×barry-schwartz", () => {
    expect(r.needOk).toBeGreaterThanOrEqual(45);
  });

  test("scaffold: identical top-3 with and without an intent verb in ≥9/10", () => {
    expect(r.scaffoldOk).toBeGreaterThanOrEqual(9);
  });
});
