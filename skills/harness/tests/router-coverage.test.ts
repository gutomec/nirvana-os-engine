/**
 * Coverage-based NO_MATCH gate (Stage 3) — 2026-07-27 census, Part 2 of
 * ROUTER-INVESTIGACAO.md (the router investigation): a real brief matches ≥3 content tokens of the winner
 * (fraction ≥0.80); out-of-domain matches ≤2 (fraction ≤0.50). Empty band.
 * Cut by count AND fraction; a legitimate short brief is protected.
 */
import { describe, expect, test } from "bun:test";
const router = require("../lib/router.js");

const m = (over: any = {}) => ({
  id: over.id ?? "squad_capability:x:cap.a",
  normalized: over.normalized ?? 1.0,
  score: 10,
  score_adjusted: over.normalized ?? 1.0,
  coverage: over.coverage,
  meta: over.meta ?? { type: "squad_capability", squad: over.squad ?? "x" },
});

describe("stage3Decide — coverage gate", () => {
  test("out of domain: the winner matches ≤1 of ≥3 tokens → NO_MATCH even with normalized 1.0", () => {
    const d = router.stage3Decide(
      [m({ coverage: { matched: 1, total: 4 } }), m({ id: "b", normalized: 0.4, coverage: { matched: 1, total: 4 } })],
      { brief: "a recipe for cornmeal cake" },
    );
    expect(d.signal).toBe("NO_MATCH");
    expect(d.reason).toContain("coverage");
  });

  test("shallow coverage: 2 of ≥4 tokens (fraction ≤0.5) → downgraded to AMBIGUOUS", () => {
    const d = router.stage3Decide(
      [m({ coverage: { matched: 2, total: 6 } }), m({ id: "b", normalized: 0.3, coverage: { matched: 1, total: 6 } })],
      { brief: "fix the washing machine that leaks water" },
    );
    expect(d.signal).toBe("AMBIGUOUS");
    expect(d.reason).toContain("coverage");
  });

  test("a 2-token brief whose winner matches only 1 → AMBIGUOUS, never HIGH (routing-360 Phase 2)", () => {
    // "what is two plus two" -> {two, plus}; the winner matches only "plus".
    // Before, total=2 escaped the gate and a same-squad shadow doc collapsed
    // the cluster to HIGH — confident dispatch on an out-of-domain brief.
    const d = router.stage3Decide(
      [
        m({ coverage: { matched: 1, total: 2 } }),
        m({ id: "squad:x", normalized: 0.97, coverage: { matched: 1, total: 2 }, meta: { type: "squad", squad: "x" } }),
      ],
      { brief: "what is two plus two" },
    );
    expect(d.signal).toBe("AMBIGUOUS");
    expect(d.reason).toContain("coverage");
  });

  test("a legitimate short brief: 2 of 2 tokens (fraction 1.0) is NOT punished — stays HIGH", () => {
    const d = router.stage3Decide(
      [m({ coverage: { matched: 2, total: 2 } }), m({ id: "b", normalized: 0.3, coverage: { matched: 0, total: 2 } })],
      { brief: "write the ebook" },
    );
    expect(d.signal).toBe("HIGH");
  });

  test("a real brief: ≥3 matched tokens passes the gate", () => {
    const d = router.stage3Decide(
      [m({ coverage: { matched: 5, total: 6 } }), m({ id: "b", normalized: 0.2, coverage: { matched: 1, total: 6 } })],
      { brief: "audit the conversion funnel of the store checkout" },
    );
    expect(d.signal).toBe("HIGH");
  });

  test("no coverage field (legacy/synthetic paths): the gate abstains, the classic decision holds", () => {
    const d = router.stage3Decide([m({}), m({ id: "b", normalized: 0.2 })], { brief: "anything" });
    expect(d.signal).toBe("HIGH");
  });
});

describe("stage2Match — results carry coverage", () => {
  test("each result exposes coverage {matched, total} computed from the brief", () => {
    const registries = {
      squads: {
        schema_version: "1.0.0",
        squads: { alpha: { name: "alpha" } },
        capabilities: {
          "video.editing.execute": [
            {
              squad: "alpha",
              description: "short video editing for social media with cuts and captions",
              domains: ["video", "video editing"],
              example_briefs: ["edit a short video with captions for instagram"],
            },
          ],
        },
        domains: {},
        _v4_inferred_capabilities: {},
      },
      businesses: { schema_version: "1.0.0", businesses: {}, _business_routing: {} },
    };
    const intent = router.stage1IntentClassify("edit a short video with captions", { knownDomains: [] });
    const res = router.stage2Match(intent, registries, { brief: "edit a short video with captions", topK: 3 });
    expect(res.length).toBeGreaterThan(0);
    expect(res[0].coverage).toBeDefined();
    expect(typeof res[0].coverage.matched).toBe("number");
    expect(res[0].coverage.matched).toBeGreaterThanOrEqual(3);
  });
});
