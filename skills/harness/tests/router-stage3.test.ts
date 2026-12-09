// Stage 3 regression — false ambiguity between routes of the same business.
//
// A `business_route` declares an activation regex. BM25 indexes the TEXT of that
// regex, and the patterns of a single business share almost every token
// (`ebook|book|manual|guide`), so routes the brief does not trigger scored
// ~0.94 against the right route's 1.00. Three fabricated near-ties filled the
// ambiguity window and dropped HIGH to AMBIGUOUS — the router abstained
// between alternatives the declared contract itself already excluded.
//
// The rule is narrow on purpose: it only filters when the LEADER is a route that
// fires. The broad version was measured and rejected — on a domain-free brief
// ("what is two plus two") it removed the false competitor, the leader gained
// clearance and the signal turned HIGH pointing at a video squad. It traded safe
// abstention for confident error. An absolute score floor would compensate, but
// none exists: measured over real example_briefs against out-of-domain briefs,
// the distributions overlap (real reaches 5.5, out-of-domain reaches 12.2).

import { test, expect } from "bun:test";
import * as path from "node:path";

const { stage3Decide } = require(path.join(import.meta.dir, "..", "lib", "router.js"));

const route = (slug: string, pattern: string, normalized: number) => ({
  id: `business_route:ars-libri:${slug}`,
  normalized,
  meta: { type: "business_route", slug: "ars-libri", route_to: slug, pattern },
});

const WRITE = "(write|create|produce)\\s+(the|an|a)?\\s*(ebook|book|manual)";
const FORMAT = "(format|export)\\s+(the|an|a)?\\s*(epub|pdf|kindle)";
const REVISE = "(audit|revise)\\s+(the|a|my)?\\s*(draft|manuscript)";

test("a route that does not fire is no competitor when the leader fires", () => {
  const brief = "write the ebook about passive income";
  const matches = [
    route("write-bestseller", WRITE, 1.0),
    route("format-only", FORMAT, 0.94),
    route("audit-and-revise", REVISE, 0.93),
  ];
  const d = stage3Decide(matches, { brief });
  expect(d.signal).toBe("HIGH");
  expect(d.target.meta.route_to).toBe("write-bestseller");
});

test("without the brief, the old behaviour is kept", () => {
  // A caller that does not pass `brief` cannot be penalized: without text to
  // test the regex against, there is no way to know what fires.
  const matches = [
    route("write-bestseller", WRITE, 1.0),
    route("format-only", FORMAT, 0.94),
  ];
  expect(stage3Decide(matches, {}).signal).toBe("AMBIGUOUS");
});

test("a leader that does NOT fire keeps the abstention — the domain-free brief case", () => {
  // This is the test that rejected the broad version of the filter. The brief
  // triggers no route at all; without a trusted leader, abstaining is right.
  const brief = "what is two plus two";
  const matches = [
    route("write-bestseller", WRITE, 1.0),
    { id: "squad_capability:veo-motion-studio:video.image_to_video", normalized: 0.86, meta: { type: "squad_capability", squad: "veo-motion-studio" } },
  ];
  expect(stage3Decide(matches, { brief }).signal).toBe("AMBIGUOUS");
});

test("a candidate that is not a route is never filtered", () => {
  // Only `business_route` declares an activation contract. A squad capability
  // has no regex, so nothing in it can be discarded through this path.
  const brief = "write the ebook about passive income";
  const matches = [
    route("write-bestseller", WRITE, 1.0),
    { id: "squad_capability:ebook-maestro-nirvana:content.book.write_bestseller", normalized: 0.9, meta: { type: "squad_capability", squad: "ebook-maestro-nirvana" } },
  ];
  const d = stage3Decide(matches, { brief });
  expect(d.signal).toBe("AMBIGUOUS");
  expect(d.alternatives.some((a: any) => a.meta.type === "squad_capability")).toBe(true);
});

test("an inline (?i) flag does not break the regex test", () => {
  // `(?i)` is Python/Go syntax; `new RegExp` throws on it. 9 of the library's
  // 498 routes use it. We compile with 'i', so stripping the prefix preserves
  // the meaning — without this, those routes would never be evaluated.
  const brief = "write the ebook about passive income";
  const matches = [
    route("write-bestseller", `(?i)${WRITE}`, 1.0),
    route("format-only", `(?i)${FORMAT}`, 0.94),
  ];
  expect(stage3Decide(matches, { brief }).signal).toBe("HIGH");
});

test("an invalid regex keeps the candidate instead of dropping it", () => {
  const brief = "write the ebook about passive income";
  const matches = [
    route("write-bestseller", WRITE, 1.0),
    route("broken", "([unclosed", 0.94),
  ];
  // A candidate with an invalid pattern cannot vanish over a data defect; when
  // in doubt it stays, and the decision comes out as before.
  expect(stage3Decide(matches, { brief }).signal).toBe("AMBIGUOUS");
});

test("a cluster that resolves to the same squad is not ambiguity", () => {
  // `write the ebook` brings the squad's capability in 1st and the business
  // route to that SAME squad in 2nd, with a 0.076 lead — below what HIGH needs.
  // But the work lands in the same place, and choosing between "direct" and
  // "through the business" is not a question the owner answers better than the router.
  // This was case H4a/H4b of the external validation report.
  const matches = [
    { id: "squad_capability:ebook-maestro-nirvana:content.book.write_bestseller", normalized: 1.0, meta: { type: "squad_capability", squad: "ebook-maestro-nirvana" } },
    { id: "business_route:ars-libri:x", normalized: 0.924, meta: { type: "business_route", route_to: "ebook-maestro-nirvana::write-bestseller", pattern: "(write)\\s+(the)?\\s*(ebook)" } },
  ];
  const d = stage3Decide(matches, { brief: "write the ebook about passive income" });
  expect(d.signal).toBe("HIGH");
  expect(d.target.meta.squad).toBe("ebook-maestro-nirvana");
});

test("a capability + squad-doc cluster of the SAME squad collapses to HIGH", () => {
  // routing-360 Phase 2: buildMatchDocs emits one doc per squad (type 'squad').
  // It resolves to the same destination as the squad's capabilities — a near-
  // tie capability × squad-doc is not ambiguity, it is the same delivery place.
  const matches = [
    { id: "squad_capability:ebook-maestro-nirvana:content.book.write_bestseller", normalized: 1.0, meta: { type: "squad_capability", squad: "ebook-maestro-nirvana" } },
    { id: "squad:ebook-maestro-nirvana", normalized: 0.93, meta: { type: "squad", squad: "ebook-maestro-nirvana" } },
  ];
  const d = stage3Decide(matches, { brief: "write the ebook about passive income" });
  expect(d.signal).toBe("HIGH");
  expect(d.target.meta.type).toBe("squad_capability");
  expect(d.target.meta.squad).toBe("ebook-maestro-nirvana");
});

test("different destinations stay ambiguous", () => {
  // The protection cannot become a shortcut: two distinct squads tied is
  // exactly the case where abstaining is the right answer.
  const matches = [
    { id: "squad_capability:a:cap", normalized: 1.0, meta: { type: "squad_capability", squad: "squad-a" } },
    { id: "squad_capability:b:cap", normalized: 0.95, meta: { type: "squad_capability", squad: "squad-b" } },
  ];
  expect(stage3Decide(matches, { brief: "anything at all" }).signal).toBe("AMBIGUOUS");
});

test("an unknown destination is not collapsed", () => {
  // Without a `meta` identifying the squad, we cannot claim the destination is
  // the same — and claiming by omission would be worse than abstaining.
  const matches = [
    { id: "x:1", normalized: 1.0, meta: { type: "other" } },
    { id: "x:2", normalized: 0.95, meta: { type: "other" } },
  ];
  expect(stage3Decide(matches, { brief: "anything at all" }).signal).toBe("AMBIGUOUS");
});
