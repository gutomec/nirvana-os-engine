#!/usr/bin/env bun
// agentic-router.ts — agentic routing over the compact routing digest.
//
// Spawns a headless host agent that reads ONE file — the routing digest built
// by scripts/build-routing-digest.ts (every business, squad, capability
// collision and mind-clone, one line each; it grows with the library and has no
// ceiling unless `routing.digest_token_budget` sets one) — instead of the raw
// registries (2MB+ ≈ 600k tokens). The digest header carries the registry
// paths, so the agent can escalate to a full manifest for finalists only.
//
// Why agentic: BM25 fails on prose briefs (the Dr. Paulo case picked
// holding-saude-ai because the brief had heavy medical vocabulary even though
// the JOB was landing-page work, and it ignored the user's explicit request to
// dispatch awwwards-singularity-studio). The agent reads the user's actual
// intent and the actual catalog, not word frequencies. It is the PRIMARY,
// language-agnostic matcher; BM25 is the deterministic fallback.
//
// Structured contract (routing-360 Phase 3.1):
//   ok    — transport: the call + parse + slug validation succeeded.
//   kind  — semantics: "decision" | "ambiguous" | "no_match".
// The two are strictly separate: a confident "nothing in the catalog fits" is
// ok:true + kind:"no_match", never an error. Legacy consumers (dispatch.ts)
// keep reading {ok, primary_business, mandatory_squads, optional_squads}.
//
// Test seams: parseAndValidate() is exported and pure; agenticRoute() accepts
// runHeadlessImpl + registry/digest path overrides so tests run zero-token.

import { listRuntimes, runtimeAvailable } from "../../_shared/lib/host-agent-driver.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { runHeadless, type Runtime, type RunHeadlessResult, type RunHeadlessOpts } from "./host-agent-driver.ts";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { BUN_BIN } from "../../_shared/lib/bun-helpers.ts";
import { resolveRoutingArtifactPaths } from "../scripts/build-routing-digest.ts";
import { canonicalRuntimeName, formatRulesForRouterPrompt, type RuntimeRule } from "./runtime-rules.ts";
import { stamp } from "../../_shared/lib/audit-provenance.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

// The roster, DERIVED. Three copies of this list lived in three files and all
// three had stopped at seven names while the driver grew to nine, so a user who
// wrote `qwen-code` or `opencode` had their entry dropped without a word. The
// driver owns the list; everyone else asks it.
const EXEC_RUNTIMES: ReadonlyArray<string> = listRuntimes().map((r) => r.name);

export type RouteKind = "decision" | "ambiguous" | "no_match";

export interface RouteCandidate {
  target: string;
  type: "business" | "squad" | "mind_clone";
  reason: string;
}

/** One deliverable of a request, and the target that delivers it. */
export interface RoutedPart { kind: "business" | "squad"; slug: string; part: string; after: string[] }

export interface AgenticRouteDecision {
  /** Transport: the router call + JSON parse + slug validation succeeded. */
  ok: boolean;
  /** Semantics: what the router concluded. Never inferred from `ok`. */
  kind: RouteKind;
  primary_business: string | null;
  mandatory_squads: string[];
  optional_squads: string[];
  /** 0-3 clone slugs, only when the brief implies a voice/persona. */
  suggested_mind_clones: string[];
  /** Two or more when the request holds deliverables for different targets; [] otherwise. */
  parts?: RoutedPart[];
  /** Populated only when kind === "ambiguous". */
  candidates: RouteCandidate[];
  rationale: string;
  /** Runtime suggested by the user's USE_* rules (null = no match). */
  runtime: Runtime | null;
  /** Non-fatal validation notes (unknown slugs filtered, etc.). */
  warnings: string[];
  cost_usd: number | null;
  duration_ms: number;
  error?: string;
  /** The routing call hit its ceiling (routing.timeout_ms). The same call again
   *  would most likely hit it again, so the fallback ladder does not repeat it. */
  timed_out?: boolean;
}

function emitAudit(payload: Record<string, any>, cwd?: string): void {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(harnessLogsDir({ cwd }), today);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "audit.jsonl"), JSON.stringify(stamp({ ts: new Date().toISOString(), ...payload })) + "\n");
  } catch { /* non-fatal */ }
}

// ─────────────────────────────────────────────────────────────────────
// Digest staleness guard
// ─────────────────────────────────────────────────────────────────────

export interface RouterPaths {
  businessesRegistry: string;
  squadsRegistry: string;
  mindClonesRegistry: string;
  digest: string;
}

function defaultRouterPaths(): RouterPaths {
  const p = resolveRoutingArtifactPaths();
  return {
    businessesRegistry: p.businessesRegistry,
    squadsRegistry: p.squadsRegistry,
    mindClonesRegistry: p.mindClonesRegistry,
    digest: p.digest,
  };
}

/**
 * The decision with no call, when the library has nothing to route to: both registries read, and neither a
 * business nor a squad in them. The router would spend its 20 to 30 seconds to answer no_match, and the
 * generalist takes the work either way. A registry missing or unreadable is not "empty": the call is made.
 */
export function emptyLibraryDecision(p: Pick<RouterPaths, "businessesRegistry" | "squadsRegistry"> = defaultRouterPaths()): AgenticRouteDecision | null {
  const count = (file: string, key: string): number | null => {
    try {
      const entries = JSON.parse(fs.readFileSync(file, "utf8"))?.[key];
      return entries && typeof entries === "object" ? Object.keys(entries).length : 0;
    } catch {
      return null;
    }
  };
  const businesses = count(p.businessesRegistry, "businesses");
  const squads = count(p.squadsRegistry, "squads");
  if (businesses !== 0 || squads !== 0) return null;
  return {
    ok: true, kind: "no_match", primary_business: null, mandatory_squads: [], optional_squads: [],
    suggested_mind_clones: [], candidates: [], rationale: "the library has no business and no squad yet",
    runtime: null, warnings: [], cost_usd: 0, duration_ms: 0,
  };
}

const mtimeOf = (p: string): number => {
  try { return fs.statSync(p).mtimeMs; } catch { return -1; }
};

/** Stale = digest missing, or older than any registry that exists. */
export function digestIsStale(p: RouterPaths): boolean {
  const digestMtime = mtimeOf(p.digest);
  if (digestMtime < 0) return true;
  for (const reg of [p.businessesRegistry, p.squadsRegistry, p.mindClonesRegistry]) {
    const m = mtimeOf(reg);
    if (m >= 0 && m > digestMtime) return true;
  }
  return false;
}

const DEFAULT_BUILDER_SCRIPT = path.join(import.meta.dir, "..", "scripts", "build-routing-digest.ts");

/**
 * Regenerate the digest when stale. Returns true when a rebuild was spawned.
 * Emits an `x_digest_regenerated` audit event (open namespace).
 */
export function ensureFreshDigest(
  p: RouterPaths,
  opts: { cwd?: string; projectId?: string | null; builderScript?: string } = {},
): boolean {
  if (!digestIsStale(p)) return false;
  const script = opts.builderScript ?? DEFAULT_BUILDER_SCRIPT;
  const started = Date.now();
  const r = spawnSync(BUN_BIN, [...ENGINE_BUN_ARGS,
    script,
    "--businesses", p.businessesRegistry,
    "--squads", p.squadsRegistry,
    "--clones", p.mindClonesRegistry,
    "--out", p.digest,
    "--quiet",
  ], { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  emitAudit({
    event: "x_digest_regenerated",
    project_id: opts.projectId ?? null,
    digest_path: p.digest,
    ok: r.status === 0,
    duration_ms: Date.now() - started,
    ...(r.status !== 0 ? { error: (r.stderr || "").trim().slice(0, 400) } : {}),
  }, opts.cwd);
  return true;
}

// ─────────────────────────────────────────────────────────────────────
// Parse + validate (pure — the zero-token test seam)
// ─────────────────────────────────────────────────────────────────────

export interface RegistrySlugs {
  businesses: Set<string>;
  squads: Set<string>;
  mindClones: Set<string>;
}

export function loadRegistrySlugs(p: RouterPaths): RegistrySlugs {
  const readKeys = (file: string, key: string): Set<string> => {
    try { return new Set(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))[key] || {})); }
    catch { return new Set(); }
  };
  return {
    businesses: readKeys(p.businessesRegistry, "businesses"),
    squads: readKeys(p.squadsRegistry, "squads"),
    mindClones: readKeys(p.mindClonesRegistry, "mind_clones"),
  };
}

/** Extract the first balanced top-level {...} block (handles fenced JSON and
 * surrounding prose — the model sometimes wraps or comments its output). */
export function extractJsonBlock(txt: string): string | null {
  const start = txt.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < txt.length; i++) {
    const ch = txt[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return txt.slice(start, i + 1); }
  }
  return null;
}

export type ParsedDecision = Pick<AgenticRouteDecision,
  "kind" | "primary_business" | "mandatory_squads" | "optional_squads" |
  "suggested_mind_clones" | "candidates" | "rationale" | "runtime" | "warnings">;

/**
 * Parse the router's raw stdout and validate every slug against the real
 * registries. Unknown slugs are FILTERED (never passed through) with a warning
 * listed in the decision. Returns ok:false only for transport-level defects
 * (no JSON, invalid JSON) — a semantic no_match parses as ok:true.
 */
export function parseAndValidate(raw: string, slugs: RegistrySlugs): { ok: boolean; error?: string; decision?: ParsedDecision } {
  const txt = (raw || "").trim();
  const jsonStr = extractJsonBlock(txt);
  if (!jsonStr) return { ok: false, error: `router did not return JSON (output head: ${txt.slice(0, 200)})` };

  let parsed: any;
  try { parsed = JSON.parse(jsonStr); }
  catch (e: any) { return { ok: false, error: `router JSON invalid: ${e.message}` }; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "router JSON is not an object" };
  }

  const warnings: string[] = [];

  const filterSlugs = (arr: unknown, known: Set<string>, label: string): string[] => {
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const s of arr) {
      if (typeof s !== "string" || !s.trim()) continue;
      if (known.has(s)) { if (!out.includes(s)) out.push(s); }
      else warnings.push(`unknown ${label} slug filtered: ${s}`);
    }
    return out;
  };

  let primary: string | null = null;
  if (typeof parsed.primary_business === "string" && parsed.primary_business.trim()) {
    if (slugs.businesses.has(parsed.primary_business)) primary = parsed.primary_business;
    else warnings.push(`unknown business slug filtered: ${parsed.primary_business}`);
  }
  const mandatory = filterSlugs(parsed.mandatory_squads, slugs.squads, "squad");
  const optional = filterSlugs(parsed.optional_squads, slugs.squads, "squad")
    .filter((s) => !mandatory.includes(s));
  const suggestedClones = filterSlugs(parsed.suggested_mind_clones, slugs.mindClones, "mind-clone").slice(0, 3);

  const candidates: RouteCandidate[] = [];
  if (Array.isArray(parsed.candidates)) {
    for (const c of parsed.candidates) {
      if (!c || typeof c.target !== "string" || !c.target.trim()) continue;
      const type: RouteCandidate["type"] =
        c.type === "squad" ? "squad" : c.type === "mind_clone" ? "mind_clone" : "business";
      const known = type === "squad" ? slugs.squads : type === "mind_clone" ? slugs.mindClones : slugs.businesses;
      if (!known.has(c.target)) { warnings.push(`unknown ${type} candidate filtered: ${c.target}`); continue; }
      candidates.push({ target: c.target, type, reason: typeof c.reason === "string" ? c.reason : "" });
    }
  }

  // kind: trust a valid declared kind; infer for legacy-shaped outputs.
  let kind: RouteKind;
  if (parsed.kind === "decision" || parsed.kind === "ambiguous" || parsed.kind === "no_match") kind = parsed.kind;
  else kind = (primary || mandatory.length) ? "decision" : candidates.length ? "ambiguous" : "no_match";

  // Consistency after filtering: a "decision" whose every slug was unknown has
  // no actionable target left — downgrade honestly instead of shipping an
  // empty decision.
  if (kind === "decision" && !primary && mandatory.length === 0) {
    kind = candidates.length ? "ambiguous" : "no_match";
    warnings.push(`kind downgraded to ${kind}: no valid primary_business or mandatory_squads after validation`);
  }
  if (kind === "ambiguous" && candidates.length === 0) {
    kind = "no_match";
    warnings.push("kind downgraded to no_match: no valid candidates after validation");
  }

  // Runtime suggested by the user's USE_* rules: canonical exec values only —
  // hermes and unknowns become null (hermes is delegation, never head exec).
  let ruleRuntime: Runtime | null = null;
  if (typeof parsed.runtime === "string" && parsed.runtime.trim()) {
    const v = parsed.runtime.trim().toLowerCase();
    if (EXEC_RUNTIMES.includes(v)) ruleRuntime = v as Runtime;
    else warnings.push(`invalid runtime '${parsed.runtime}' in router JSON — ignored`);
  }

  return {
    ok: true,
    decision: {
      kind,
      primary_business: primary,
      mandatory_squads: mandatory,
      optional_squads: optional,
      suggested_mind_clones: suggestedClones,
      candidates: kind === "ambiguous" ? candidates : [],
      rationale: typeof parsed.rationale === "string" ? parsed.rationale : "",
      runtime: ruleRuntime,
      warnings,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
// Prompt
// ─────────────────────────────────────────────────────────────────────

export function buildRouterPrompt(briefFile: string, digestPath: string, runtimeRules?: RuntimeRule[]): string {
  return `You are the agentic router of Nirvana-OS. You decide WHICH BUSINESS orchestrates, WHICH SQUADS execute, and WHICH MIND-CLONES (personas) are suggested — by reading the routing digest for real and honoring the user's literal orders.

## MOTHER RULE: SEPARATE OBJECT FROM THEME

Every brief has 2 dimensions. DO NOT MIX THEM:
- **OBJECT** = the concrete ARTIFACT to deliver (landing page, book, app, legal opinion, report, brand, social media content, video, etc.). It is WHAT to build.
- **THEME** = the SUBJECT MATTER (healthcare, agro, finance, labor law, beauty, etc.). It is WHAT IT IS ABOUT.

**The OBJECT drives ~80% of the routing.** THEME is a secondary filter.

Examples:
- "Premium landing page for a nutrology clinic" → OBJECT=landing page, THEME=healthcare. Primary business = whoever ORCHESTRATES landing/web delivery (design/frontend), NOT a medical business. THEME enters as an optional squad (e.g. a medical-compliance squad), never as primary.
- "Legal opinion on a workplace accident" → OBJECT=legal opinion, THEME=occupational safety/medicine. Primary = the labor-law business.
- "Strategic branding PDF for a clinic" → OBJECT=brand strategy + PDF, THEME=healthcare. Primary = the brand business.

If a candidate business cannot deliver the OBJECT (e.g. a medical business does not build HTML/CSS/JS), it is WRONG even when the THEME matches.

## HARD RULES
1. **An explicit target wins — and narrowly.** If the user names ONLY ONE SQUAD and no business (e.g. "use brandcraft", "create a PDF with brandcraft"): run ONLY that squad — put it in mandatory_squads, leave \`primary_business: null\`, and do NOT escalate to a business, UNLESS the OBJECT genuinely requires a multi-phase pipeline the squad alone cannot deliver (if so, justify it explicitly in the rationale). If the user names a BUSINESS, use that business. If NO target is named, survey the whole digest (businesses AND squads) and apply rule 1b.
1b. **With no explicit target, the business is the default and the squad is the exception.** A squad is one team running one workflow: it produces, and nothing in it steps back to check the result against the brief. A business is an org chart — several specialties plus a seat that consolidates and answers for the whole. Prefer the business, and go straight to a squad only when ALL THREE hold: the OBJECT is a single artifact of a single specialty; exactly one squad's declared capability delivers the whole of it; and nothing in the brief needs judgment across specialties (research feeding copy, copy feeding design, a review of the result). Any doubt resolves to the business — a direct squad dispatch is faster, and speed is the wrong thing to optimize when the deliverable comes back thin. Say in the rationale which of the three failed when you escalate.
2. **The user is in command.** If the brief says "use squad X" or "use business Y", they go into mandatory_squads / primary_business WITHOUT negotiation. If the user names an OBJECT squad (e.g. awwwards-singularity-studio for a landing page), it must be in the chain.
3. **For software/web OBJECTS** (landing page, app, site, dashboard, SaaS): if a business is the primary, it must have design+frontend+backend capabilities/employees. Beside a business, a specialist OBJECT squad (e.g. a landing-page specialist) goes into mandatory_squads only for a part of the brief that no seat of that business covers; a squad that would repeat the seats' work slows the delivery, so in that case none.
4. **For deep textual OBJECTS** (book, legal opinion, technical report): primary is the business whose intake+synthesizer provide the authority — except when a single named squad already delivers the object (rule 1).
5. **For visual OBJECTS** (logo, identity, illustration): primary is a brand/design business + an image-generation skill is assumed.
6. **optional_squads**: 0-3 complementary squads (usually THEME squads). This is not spray-and-pray.
7. **suggested_mind_clones**: 0-3 mind-clone slugs, ONLY when the brief implies a specific voice, persona, or named expert judgment (e.g. "in the style of X", "as a veteran casting director would"). They are suggestions for persona injection, not executors. Pick from the mind-clones section of the digest; respect each clone's territory (a clone is never picked for what it refuses). No voice implied → empty list.

## SURVEY
- \`Read ${briefFile}\` — the full brief.
- \`Read ${digestPath}\` — the routing digest: EVERY business, squad, capability collision and mind-clone, one line each. This single file IS your survey of all three registries — do NOT read the raw registries to survey.
- Escalation (finalists only): the digest header lists the three registry paths; each registry entry carries \`manifest_path\` (businesses/squads) or persona file paths (mind-clones). Never for the survey — the digest IS the survey.
- **When two or more finalists could plausibly do the work, OPEN THEM AND COMPARE.** A manifest is a claim; the directory beside it is the evidence. From \`manifest_path\`, \`Glob\` and \`Read\` the entity's own files: \`agents/*.md\` (who actually executes, and what they are expert in), \`tasks/*.md\` (the unit of work and its acceptance criteria), \`workflows/*\` (the pipeline, its steps and its gates), and for a business \`employees/*.md\` (the org chart). Judge on what the entity can DEMONSTRABLY do, not on how well its description is written — two squads whose manifests read alike are routinely far apart once you see one has three agents and a two-step workflow and the other has eight agents, typed tasks and a gate. Choosing between similar claims from the digest alone is the failure this step exists to prevent.

## METHOD
1. Read the brief. **State OBJECT and THEME to yourself** (they go into the rationale).
2. Extract the user's explicit mentions (phrases like "use squad X").
3. Read the digest. Filter first by OBJECT (capabilities that deliver the artifact). Then validate against THEME (optional THEME squads).
4. primary_business: the one whose capabilities/employees align with the OBJECT. A THEME business that cannot deliver the OBJECT can NEVER be primary.
5. mandatory_squads: the user's literal asks + OBJECT squads with a clear specialist (beside a business, only for parts no seat of it covers).
6. optional_squads: up to 3, usually THEME squads for validation. suggested_mind_clones: rule 7.
7. **Decide by how much company the brief has.** The library you are surveying is not the library the next machine has: a VPS carries the few entities that service needs, a customer carries the pack they bought, and this one carries everything. So decide against what is ACTUALLY INSTALLED here, never against what usually exists.
   - **Several plausible candidates** → open their directories (see SURVEY) and pick the one most capable of this brief. Say in the rationale what you read that decided it. Return "ambiguous" only when they are genuinely equivalent AND the brief itself cannot disambiguate — not merely because there is more than one.
   - **Exactly one candidate can deliver the OBJECT** → that is the answer. Dispatch it. Do not return "ambiguous" with one candidate: there is nothing for the user to choose between, and asking is a refusal wearing a question mark.
   - **Nothing in the catalog can deliver it** → kind "no_match". The engine dispatches the generalist \`agent-x\`, which is a real execution and not a failure; an honest no_match beats a forced dispatch into the wrong specialist.
8. Rationale (3-5 sentences): start with "OBJECT=<x>, THEME=<y>." then justify.

${runtimeRules?.length ? formatRulesForRouterPrompt(runtimeRules) + "\n\n" : ""}## OUTPUT
Exactly one JSON object, no markdown fences, no prose before or after. Never invent slugs — only slugs present in the digest.

Decision (the normal case):
\`\`\`
{"kind":"decision","primary_business":"<slug or null>","mandatory_squads":["<slug>",...],"optional_squads":["<slug>",...],"suggested_mind_clones":["<slug>",...],"rationale":"OBJECT=<x>, THEME=<y>. <justification>"${runtimeRules?.length ? ',"runtime":"<canonical runtime if a USE_* rule matches, else omit>"' : ""}}
\`\`\`
\`primary_business\` may be \`null\` when the user named only a squad and it delivers the object alone (rule 1):
\`\`\`
{"kind":"decision","primary_business":null,"mandatory_squads":["brandcraft"],"optional_squads":[],"suggested_mind_clones":[],"rationale":"OBJECT=branding PDF, THEME=none. The user named the brandcraft squad explicitly and it delivers the PDF alone; no escalation to a business is needed."}
\`\`\`
Ambiguous (2+ genuinely different routes fit, brief does not disambiguate — max 4 candidates):
\`\`\`
{"kind":"ambiguous","candidates":[{"target":"<slug>","type":"business|squad","reason":"<one line>"},...],"rationale":"OBJECT=<x>, THEME=<y>. <why the brief cannot disambiguate>"}
\`\`\`
No match (nothing in the catalog delivers the OBJECT):
\`\`\`
{"kind":"no_match","rationale":"OBJECT=<x>, THEME=<y>. <what is missing from the catalog>"}
\`\`\``;
}

// ─────────────────────────────────────────────────────────────────────
// agenticRoute
// ─────────────────────────────────────────────────────────────────────

export interface AgenticRouteArgs {
  brief: string;
  runtime: Runtime;
  cwd: string;
  projectId?: string | null;
  maxBudgetUsd?: number;
  /** Ceiling of the routing call; default `routing.timeout_ms`. */
  timeoutMs?: number;
  /** User USE_* rules — injected verbatim into the router prompt. */
  runtimeRules?: RuntimeRule[];
  /** Test seam: canned headless runner (zero-token tests). */
  runHeadlessImpl?: (opts: RunHeadlessOpts) => RunHeadlessResult;
  /** Test seam: registry/digest path overrides (fixture registries). */
  paths?: Partial<RouterPaths>;
  /** Test seam: digest builder script override. */
  digestBuilderScript?: string;
}

function failed(error: string, costUsd: number | null, durationMs: number, timedOut = false): AgenticRouteDecision {
  return {
    ok: false, kind: "no_match", primary_business: null, mandatory_squads: [],
    optional_squads: [], suggested_mind_clones: [], candidates: [], rationale: "",
    runtime: null, warnings: [], cost_usd: costUsd, duration_ms: durationMs, error,
    ...(timedOut ? { timed_out: true } : {}),
  };
}

/**
 * An empty folder the router runs in: nothing to read, nowhere to write. Always
 * the same one, because the runtime puts its cwd in the prompt: a fresh random
 * folder per call changed the prefix and defeated the prompt cache.
 */
export function routerCwd(): string {
  const dir = path.join(os.tmpdir(), "nrv-router");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export const addCost = (a: number | null, b: number | null | undefined): number | null =>
  typeof b === "number" ? (a ?? 0) + b : a;

/** Run the router. Writes one `agentic_route_decision` audit event. */
/** A request long enough, or in enough parts, that the router's automatic effort goes up a level. */
const LONG_REQUEST_CHARS = 1500;
const MANY_PARTS = 4;

/** The router call's effort (routing.effort). Choosing who takes a request is a decision, and the
 *  session's effort made it two to three times slower for the same answer. `auto` (the default) is
 *  low for a short request and medium for a long one or one in several parts, read from the text,
 *  with no call; no runtime has an automatic effort of its own to hand this to. Claude models still
 *  think adaptively under the level, which is a ceiling. `inherit` leaves the effort out, so the call
 *  takes the session's effort as the work does. */
export function routerEffort(brief = ""): { effort?: string } {
  const value = String(resolveSetting("routing.effort").value ?? "auto");
  if (value === "inherit") return {};
  if (value !== "auto") return { effort: value };
  const parts = brief.split("\n").filter((line) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(line)).length;
  return { effort: brief.length > LONG_REQUEST_CHARS || parts >= MANY_PARTS ? "medium" : "low" };
}

/** Runs one of the engine's own choices where the person put them (routing.runs_on), and on the
 *  program of the work when they named none, it is not installed or it gave no answer. */
export function runChoice(run: (opts: RunHeadlessOpts) => RunHeadlessResult, opts: RunHeadlessOpts, installed: (runtime: string) => boolean = (r) => runtimeAvailable(r as Runtime)): RunHeadlessResult {
  const [name, ...model] = String(resolveSetting("routing.runs_on").value ?? "").trim().split(":");
  if (!name) return run(opts);
  const runtime = canonicalRuntimeName(name) as Runtime;
  if (!installed(runtime)) return run(opts);
  const chosen = run({ ...opts, runtime, ...(model.length ? { model: model.join(":") } : {}) });
  if (chosen.ok) return chosen;
  console.error(`  ${runtime} (routing.runs_on) did not answer: ${String(chosen.error || chosen.stderr || "no reason given").split("\n")[0].slice(0, 160)}; choosing on ${opts.runtime}`);
  const again = run(opts);
  return { ...again, costUsd: addCost(again.costUsd, chosen.costUsd) };
}

export async function agenticRoute(args: AgenticRouteArgs): Promise<AgenticRouteDecision> {
  const routerPaths: RouterPaths = { ...defaultRouterPaths(), ...(args.paths || {}) };

  // Staleness guard: never let the subagent survey a digest older than the
  // registries (or none at all).
  ensureFreshDigest(routerPaths, {
    cwd: args.cwd,
    projectId: args.projectId ?? null,
    builderScript: args.digestBuilderScript,
  });
  if (!fs.existsSync(routerPaths.digest)) {
    emitAudit({
      event: "agentic_route_failed", project_id: args.projectId ?? null,
      error: `routing digest missing and rebuild failed: ${routerPaths.digest}`,
      duration_ms: 0, cost_usd: null,
    }, args.cwd);
    return failed(`routing digest missing and rebuild failed: ${routerPaths.digest}`, null, 0);
  }

  // Write the brief to a temp file the agent can `Read` (avoids quoting hell
  // for big prose briefs) and reference by absolute path.
  const briefFile = path.join(os.tmpdir(), `agentic-router-brief-${Date.now()}.md`);
  fs.writeFileSync(briefFile, args.brief, "utf8");

  const prompt = buildRouterPrompt(briefFile, routerPaths.digest, args.runtimeRules);

  const started = Date.now();
  emitAudit({
    event: "agentic_route_called",
    project_id: args.projectId ?? null,
    brief_chars: args.brief.length,
    digest_path: routerPaths.digest,
  }, args.cwd);

  const runner = args.runHeadlessImpl ?? runHeadless;
  const res = runChoice(runner, {
    runtime: args.runtime,
    prompt,
    cwd: args.cwd,
    allowedTools: ["Read", "Glob", "Grep", "Bash"],
    permissionMode: "acceptEdits",
    maxBudgetUsd: args.maxBudgetUsd,
    timeoutMs: args.timeoutMs ?? resolveSetting("routing.timeout_ms").value,
    ...routerEffort(args.brief),
    // A decision step answers with a verdict and opens nothing: the router has
    // Bash, so the stamp is what keeps it from dispatching, not its prompt.
    dispatchRole: "planner",
  });
  let durationMs = Date.now() - started;
  // What the decision cost, the re-ask included.
  let costUsd: number | null = res.costUsd;

  try { fs.rmSync(briefFile, { force: true }); } catch { /* ignore */ }

  if (!res.ok) {
    emitAudit({
      event: "agentic_route_failed",
      project_id: args.projectId ?? null,
      error: res.error || res.stderr,
      duration_ms: durationMs,
      cost_usd: res.costUsd,
    }, args.cwd);
    // A child killed at the ceiling exits 124 (the driver's code for a signal).
    return failed(res.error || res.stderr || "router run failed", res.costUsd, durationMs, res.exitCode === 124);
  }

  const slugs = loadRegistrySlugs(routerPaths);
  let parsed = parseAndValidate(res.result || "", slugs);

  // The router runs with Read, Glob, Grep and Bash, because a decision over a
  // large catalogue should be allowed to look things up. That grant has a cost
  // the director seat pays too: an agent with tools treats its final message as
  // a REPORT of the work it did, not as the payload.
  //
  // Observed on this machine, 2026-09-17: a real brief about a family holding
  // answered "Routing decision: aurum-contabil + nirvana-societario-sucessao /
  // I read the client brief ... and surveyed", spent 117 seconds, and failed to
  // parse. It had decided correctly — a business AND a squad, both real slugs —
  // and the brief still fell through to agent-x with "this brief got NO
  // specialist". The cascade's own retry cannot help there: it replays the
  // identical prompt, which answers the transport being flaky and not the
  // envelope being missing.
  //
  // So ask once for the envelope alone, carrying the answer back to be
  // transcribed rather than re-decided. No tools on the re-ask: there is no
  // work left to report on, which is what produced the prose in the first
  // place. The same shape the business director uses.
  if (!parsed.ok) {
    const narrated = (res.result || "").trim();
    emitAudit({
      event: "x_router_reask",
      project_id: args.projectId ?? null,
      error: parsed.error ?? null,
      answer_chars: narrated.length,
    }, args.cwd);
    const reask = [
      "You already made the routing decision. Below is your own answer. Transcribe the decision you ALREADY made into JSON. Do not decide again, do not change a target, do not explain.",
      "",
      "YOUR ANSWER:",
      narrated.slice(0, 6000),
      "",
      "Your entire reply must be one JSON object and nothing else, in the shape the instructions gave you:",
      '{"kind":"decision"|"ambiguous"|"no_match","primary_business":"<slug>"|null,"mandatory_squads":[],"optional_squads":[],"suggested_mind_clones":[],"rationale":"<one sentence>"}',
      "No preamble, no summary of what you did, no markdown fences. The JSON object is the whole reply.",
    ].join("\n");
    // The comment above promises no tools, and the call used to grant the
    // runtime's full set: say so in the call, from the empty router folder.
    const retry = runner({
      runtime: args.runtime,
      prompt: reask,
      cwd: routerCwd(),
      noTools: true,
      maxBudgetUsd: args.maxBudgetUsd,
      timeoutMs: 2 * 60 * 1000,
      ...routerEffort(args.brief),
      dispatchRole: "planner",
    });
    costUsd = addCost(costUsd, retry.costUsd);
    durationMs = Date.now() - started;
    parsed = retry.ok ? parseAndValidate(retry.result || "", slugs) : parsed;
  }

  if (!parsed.ok || !parsed.decision) {
    emitAudit({
      event: "agentic_route_failed",
      project_id: args.projectId ?? null,
      error: parsed.error,
      duration_ms: durationMs,
      cost_usd: costUsd,
    }, args.cwd);
    return failed(parsed.error || "router output unparsable", costUsd, durationMs);
  }

  const d = parsed.decision;
  for (const w of d.warnings) console.error(`[agentic-router] ${w}`);

  emitAudit({
    event: "agentic_route_decision",
    project_id: args.projectId ?? null,
    kind: d.kind,
    primary_business: d.primary_business,
    mandatory_squads: d.mandatory_squads,
    optional_squads: d.optional_squads,
    suggested_mind_clones: d.suggested_mind_clones,
    candidates: d.candidates,
    rationale: d.rationale,
    runtime: d.runtime,
    warnings: d.warnings,
    cost_usd: costUsd,
    duration_ms: durationMs,
  }, args.cwd);

  return { ok: true, ...d, cost_usd: costUsd, duration_ms: durationMs };
}
