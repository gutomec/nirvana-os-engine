#!/usr/bin/env bun
/**
 * find.ts — the orchestrator's shortlist: who could deliver a request, zero tokens.
 *
 * The orchestrator decides; this prints what it decides between. It used to
 * print the router's own verdict with five mixed alternatives and no
 * description, a business route showing as the seat it routes to: measured on
 * 48 labeled requests (2026-10-13), the right business was in that list for 78%
 * of the parts. Ranked apart, businesses and squads put the right business in
 * the first five for 95% of them, so each kind gets its own list, and each line
 * says what the entity produces, what it is and what it refuses.
 *
 *   nrv find "<request>"            the shortlist
 *   nrv find "<request>" --json     the router's full decision (unchanged), plus `shortlist`
 *   nrv find "<request>" --amplify  let the router amplify a short brief first (one model call)
 *   nrv find "<request>" --jev      TypeSafe's Jev suggestion above the list (one TypeSafe call;
 *                                   only with a TYPESAFE_API_KEY and routing.jev on). Off by
 *                                   default: its effect on the orchestrator was never measured.
 */

import * as path from "node:path";
import { createRequire } from "node:module";
import { EXIT } from "../../_shared/lib/bun-helpers.ts";
import { preflightReindex } from "../lib/preflight-index.ts";
import { rankShortlist, shortlist, SHORTLIST_SIZE, type Shortlist } from "../lib/shortlist.ts";
import type { JevRouteResult } from "../lib/jev-router.ts";

import { shellQuoted } from "../lib/shell-quoted.ts";
import { emptyLibraryHint } from "../../_shared/lib/list-filter.ts";

export { rankShortlist, shortlist, SHORTLIST_SIZE, type Shortlist };

const require_ = createRequire(import.meta.url);
const router = require_(path.join(import.meta.dir, "..", "lib", "router.js"));
const loader = require_(path.join(import.meta.dir, "..", "lib", "registry-loader.js"));
const bm25 = require_(path.join(import.meta.dir, "..", "lib", "bm25.js"));

/**
 * True when the best line of the shortlist shares too few of the request's
 * words to mean anything (the router's own coverage gate). The usual cause is a
 * request in one language and cards in another: the ranking matches words, and
 * the two share none. Measured 2026-11-22 on the 20 held-out PT/EN pairs: the
 * shortlists of the two languages overlap 0.29. Ranking by the multilingual
 * embedder (0.41, but mostly unrelated cards) and indexing alias siblings (0.16,
 * top-1 accuracy 99.1% to 98.2%) were both measured and rejected, so the list
 * says when it is weak and the reader, who understands any language, decides.
 */
export function wordsBarelyMeet(s: Shortlist): boolean {
  const best = [s.businesses[0]?.coverage, s.squads[0]?.coverage]
    .map((c) => /^(\d+)\/(\d+)$/.exec(c ?? ""))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ matched: Number(m[1]), total: Number(m[2]) }));
  return best.length > 0 && best.every((c) => bm25.coverageBelowGate(c));
}

export function renderShortlist(brief: string, s: Shortlist, empty = false): string {
  const out: string[] = [`request: ${brief}`, ""];
  // Two empty lists and advice on how to read them say nothing to who has no library yet.
  if (empty) {
    return [...out, "Your library has no businesses or squads yet. The generalist does the work without one:", `  nrv dispatch --agent-x ${shellQuoted(brief)} --exec`,
      "", "To fill it:", ...emptyLibraryHint("businesses").split("\n").filter((line) => /squads\.sh|ask your AI/.test(line)).map((line) => line.slice(2))].join("\n");
  }
  if (s.named) out.push(`named in the request: ${s.named.kind} ${s.named.slug} — it is the target`, "");
  if (!s.named && wordsBarelyMeet(s)) {
    out.push("Few of this request's words are in the library's cards: the request and the cards are in different languages, or the library has nothing for it.",
      "The lists below are weak. Choose by meaning: read `nrv list-businesses` and `nrv list-squads` (one line each) and pick from there.", "");
  }
  out.push("businesses (best first):");
  s.businesses.forEach((b, i) => out.push(`  ${i + 1}. ${b.card}`));
  if (!s.businesses.length) out.push("  (none matched)");
  out.push("", "squads (best first, with the capability that matched):");
  s.squads.forEach((q, i) => out.push(`  ${i + 1}. ${q.card}${q.capability ? ` | capability: ${q.capability}` : ""}`));
  if (!s.squads.length) out.push("  (none matched)");
  const c = s.clones;
  if (c.named.length || c.ambiguous.length || c.missing.length) {
    out.push("", "clones the request names:");
    for (const slug of c.named) out.push(`  - ${slug}`);
    for (const a of c.ambiguous) out.push(`  - "${a.name}" is more than one clone: ${a.candidates.join(", ")} (ask which)`);
    for (const m of c.missing) out.push(`  - "${m}" is not in the library`);
  }
  out.push("", "A ranking by words, not a decision: read the finalists (`nrv cards squad <slug>`, the business's business.yaml), then decide.",
    "Nothing fits? `nrv list-businesses` shows the whole library.");
  out.push("", ...nextCommands(brief, s));
  return out.join("\n");
}

/** The commands that have the request done, ready to copy: who decides, and the one a reader may choose.
 *  With nothing matched (an empty library above all), the generalist, which needs no library. */
export function nextCommands(brief: string, s: Shortlist): string[] {
  const request = shellQuoted(brief);
  if (!s.named && !s.businesses.length && !s.squads.length) {
    return ["Nothing in the library matched. The generalist does the work with no library:", `  nrv dispatch --agent-x ${request} --exec`];
  }
  const chosen = s.named ? `--${s.named.kind}=${s.named.slug}` : s.businesses[0] ? `--business=${s.businesses[0].slug}` : `--squad=${s.squads[0]!.slug}${s.squads[0]!.capability ? `:${s.squads[0]!.capability}` : ""}`;
  return ["To have it done:", `  nrv dispatch --auto ${request} --exec      Nirvana chooses who`, `  nrv dispatch ${chosen} ${request} --exec      ${s.named ? "the one the request names" : "the best match by words, once you checked it fits"}`];
}

/** The Jev's suggestion, as the lines printed above the shortlist. */
export function renderJev(r: JevRouteResult): string {
  const d = r.decision;
  const targets = d.parts?.length ? d.parts.map((p) => `${p.kind} ${p.slug}`).join(" + ")
    : d.kind === "no_match" ? "nothing in the library (the generalist)"
    : d.primary_business ? `business ${d.primary_business}` : `squad ${d.mandatory_squads[0]}`;
  const trust = r.confidence >= r.gate
    ? `confidence ${r.confidence.toFixed(2)}: at or above ${r.gate}, where every measured suggestion was right`
    : `confidence ${r.confidence.toFixed(2)}: below ${r.gate}, a guess; decide from the cards`;
  return [
    `Jev (a classifier, not a decision) suggests: ${targets}${d.parts?.length ? ` (${d.parts.length} parts)` : ""}`,
    `  ${trust}`,
    ...(d.suggested_mind_clones.length ? [`  voice: ${d.suggested_mind_clones.join(", ")}`] : []),
    "",
  ].join("\n");
}

/** What `nrv find` with no request says: what it answers, and how to ask it. */
export const FIND_USAGE = [
  'Usage: nrv find "<what you need>" [--json] [--amplify]',
  "",
  "Who in the library could do it: the businesses and the squads that fit best, with what each one produces. It starts no work.",
  "",
  "Examples:",
  '  nrv find "launch an online course with emails and ads"',
  '  nrv find "a 30 second product video"',
  "",
  "To look for one word in names and descriptions, mind-clones included: nrv search \"<words>\"",
].join("\n");

export interface FindArgs {
  brief: string;
  json: boolean;
  /** Ask the Jev too (needs the key and routing.jev on). */
  jev: boolean;
  /** Options for the router's decision under --json, as `lib/router.js find` read them. */
  route: { amplify: boolean; forceAmplify: boolean; prefer?: string; preferAmplifier?: string; disableStageMinus1: boolean };
}

/**
 * The flags `nrv find` accepted when it forwarded to `lib/router.js find`
 * (`--no-amplify`, `--prefer <x>`, `--force-amplify`, `--prefer-amplifier <x>`,
 * `--no-stage-minus-1`) are still read, never left in the request text, where
 * they became search words. No amplification unless asked.
 */
export function parseFindArgs(raw: string[]): FindArgs {
  const valued = new Set(["--prefer", "--prefer-amplifier"]);
  const value = (name: string) => { const i = raw.indexOf(name); return i >= 0 ? raw[i + 1] : undefined; };
  const words = raw.filter((a, i) => !a.startsWith("--") && !(i > 0 && valued.has(raw[i - 1])));
  const prefer = value("--prefer");
  const preferAmplifier = value("--prefer-amplifier");
  return {
    brief: words.join(" ").trim(),
    json: raw.includes("--json"),
    jev: raw.includes("--jev"),
    route: {
      amplify: raw.includes("--amplify") && !raw.includes("--no-amplify"),
      forceAmplify: raw.includes("--force-amplify"),
      ...(prefer && ["business", "squad", "auto"].includes(prefer) ? { prefer } : {}),
      ...(preferAmplifier && ["builtin", "maestro"].includes(preferAmplifier) ? { preferAmplifier } : {}),
      disableStageMinus1: raw.includes("--no-stage-minus-1"),
    },
  };
}

if (import.meta.main) {
  const raw = process.argv.slice(2);
  const args = parseFindArgs(raw);
  const wantJson = args.json;
  const brief = args.brief;
  if (!brief) {
    console.error(FIND_USAGE);
    process.exit(EXIT.INVALID_ARGS);
  }
  // Never rank against a stale corpus (routing-360 Phase 2.5); <50ms when fresh.
  preflightReindex();
  const registries = loader.loadAll();
  const list = await shortlist(brief, registries);
  let jev: JevRouteResult | null = null;
  let jevNote = "";
  if (args.jev) {
    // Loaded only when asked: the plain command stays one BM25 pass.
    const { jevDoctorLine, jevEnabled } = await import("../../_shared/lib/typesafe-client.ts");
    if (jevEnabled()) {
      const { jevRoute } = await import("../lib/jev-router.ts");
      try { jev = await jevRoute({ brief, registries }); } catch { jev = null; }
      if (!jev || (!jev.call.ok && !jev.named)) { jevNote = "jev: no answer (the call failed); the shortlist stands alone\n\n"; jev = null; }
    } else jevNote = `${jevDoctorLine()}\n\n`;
  }
  if (wantJson) {
    // The router's decision as before, for whoever parses it, with the shortlist beside it.
    // No amplification unless asked: an orchestrator already understood the request.
    const decision = await router.route(brief, { registries, ...args.route });
    const jevJson = jev ? { jev: { decision: jev.decision, confidence: jev.confidence, gate: jev.gate, escalate: jev.escalate, latency_ms: jev.call.latency_ms } } : {};
    process.stdout.write(JSON.stringify({ ...decision, shortlist: list, next_commands: nextCommands(brief, list).filter((line) => line.startsWith("  nrv ")).map((line) => line.trim().replace(/\s{2,}.*$/, "")), ...jevJson }, null, 2) + "\n");
  } else {
    process.stdout.write((jev ? renderJev(jev) : jevNote) + renderShortlist(brief, list, !Object.keys(registries.businesses?.businesses ?? {}).length && !Object.keys(registries.squads?.squads ?? {}).length) + "\n");
  }
  process.exit(EXIT.OK);
}
