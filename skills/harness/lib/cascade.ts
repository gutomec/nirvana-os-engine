// cascade.ts — reads execution.fallbacks (`nrv config`, or the variable
// LLM_CASCADE) and resolves which runtime to try next.
//
// Simple:
//   claude-code,codex,antigravity-cli,ollama
//
// With model hints:
//   claude-code:claude-opus-4-7,codex:gpt-5.3-codex,antigravity-cli:gemini-3-pro,antigravity-cli:gemini-3-flash
//
// Note: Gemini CLI (`gemini-cli`, `gemini`) is no longer a runtime. An entry
// that still names it is dropped with "Gemini CLI is no longer supported; pick
// another runtime" and the cascade moves on to the next entry. Google models
// stay reachable through antigravity-cli (`agy`) and the multi-provider CLIs.
//
// With a provider hint, for CLIs that support multi-provider —
// codex / qwen-code / pi via the @provider suffix; on pi the @provider maps to
// its native `--provider`, including LOCAL providers such as ollama):
//   claude-code:claude-opus-4-7,codex:gpt-6.1-sol,codex:qwen-3-coder@openrouter,antigravity-cli:gemini-3-flash
//
// With a USD soft-budget per entry (switches to NEXT entry when
// accumulated spend on THIS project hits the threshold):
//   codex:gpt-6.1-sol$10,codex:qwen3-coder@openrouter$5,antigravity-cli:gemini-3-flash
//   (gpt-6.1-sol used until $10 spent on this project, then qwen3 until $5, then
//   gemini-flash uncapped)
//
// Each ENTRY has its own cooldown bucket — different entries of the same
// runtime (e.g. two codex entries with different models/providers) are
// independent for budget purposes. A subscription-cap event still grounds
// the whole RUNTIME (codex via subscription hitting weekly cap puts all
// codex entries in cooldown until reset), because subscription limits are
// per-account, not per-model. Budget exhaustion is the per-entry mechanism.
//
// Order = priority. The first entry the project cooldown registry says is
// FREE wins. If everything is in cooldown, returns null (caller decides what
// to do — by default the harness falls through to its currently-configured
// runtime and lets it fail naturally).

import { listRuntimes, retiredRuntimeMessage } from "../../_shared/lib/host-agent-driver.ts";
import * as path from "node:path";
import type { Runtime } from "./host-agent-driver.ts";
import { isInCooldown, getCooldown } from "./cooldown-registry.ts";
import { getSpend } from "./spend-tracker.ts";
import { findProjectRoot } from "../../_shared/lib/project-root.js";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { canonicalRuntimeName } from "./runtime-rules.ts"; // cycle is safe: used at call time only

export interface CascadeEntry {
  runtime: Runtime;
  model: string | null;
  /** Provider id for CLIs that support multi-provider config (codex, qwen-code).
   * Parsed from the @provider suffix in the cascade string. */
  providerHint: string | null;
  /** Soft USD budget for this entry on this project. When accumulated spend
   * (tracked in cascade-spend.json) reaches this, the entry is marked
   * "budget_exhausted" and the cascade falls through to the next entry.
   * Null = no budget cap. Parsed from the $N suffix. */
  budgetUsd: number | null;
}

// The roster, DERIVED. Three copies of this list lived in three files and all
// three had stopped at seven names while the driver grew to nine, so a user who
// wrote `qwen-code` or `opencode` had their entry dropped without a word. The
// driver owns the list; everyone else asks it.
const VALID_RUNTIMES: ReadonlyArray<Runtime> = listRuntimes().map((r) => r.name);

const warnedDropped = new Set<string>();

function parseCascadeString(s: string): CascadeEntry[] {
  const entries: CascadeEntry[] = [];
  for (let tok of s.split(",").map(t => t.trim()).filter(Boolean)) {
    const raw = tok;
    // Format: runtime[:model[@provider]][$N]
    // The $N (USD budget) attaches to the LAST segment — peel it off first.
    let budgetUsd: number | null = null;
    const bm = tok.match(/\$(\d+(?:\.\d+)?)$/);
    if (bm) { budgetUsd = parseFloat(bm[1]); tok = tok.slice(0, -bm[0].length); }
    const [runtimeAndModel, providerHint = null] = tok.split("@").map(x => x.trim());
    const [name, model = null] = runtimeAndModel.split(":").map(x => x.trim());
    // `claude`, `agy`, `codex-cli` … resolve through the same alias table as USE_*.
    const runtime = canonicalRuntimeName(name);
    if (!(VALID_RUNTIMES as ReadonlyArray<string>).includes(runtime)) {
      if (!warnedDropped.has(raw)) {
        const retired = retiredRuntimeMessage(name);
        console.error(retired
          ? `[cascade] execution.fallbacks entry '${raw}': ${retired} — entry dropped. Known: ${VALID_RUNTIMES.join(", ")}`
          : `[cascade] execution.fallbacks entry '${raw}' names an unknown runtime — entry dropped. Known: ${VALID_RUNTIMES.join(", ")}`);
      }
      warnedDropped.add(raw);
      continue;
    }
    entries.push({ runtime, model: model || null, providerHint: providerHint || null, budgetUsd });
  }
  return entries;
}

/** Stable string key identifying a unique entry — used by the spend tracker. */
export function entryKey(e: CascadeEntry): string {
  return `${e.runtime}${e.model ? ":" + e.model : ""}${e.providerHint ? "@" + e.providerHint : ""}`;
}

/** The project a cascade call serves (project-root.js: the nearest declared
 *  project), or the start directory itself when there is none. It used to look
 *  for files every repository has, so a run directory nested in one wrote its
 *  spend tracker at the repository root. */
export function resolveCascadeRoot(start: string): string {
  const startAbs = path.resolve(start);
  return findProjectRoot(startAbs) ?? startAbs;
}

/** `execution.fallbacks`, in order. Empty when nothing is configured. */
export function loadCascade(projectRoot: string | null): CascadeEntry[] {
  return parseCascadeString(resolveSetting("execution.fallbacks", { projectRoot: projectRoot && resolveCascadeRoot(projectRoot) }).value);
}

/** True iff this entry is currently usable: runtime not in subscription cooldown
 *  AND per-entry budget not exhausted. */
function entryIsAvailable(projectRoot: string, e: CascadeEntry): boolean {
  if (isInCooldown(projectRoot, e.runtime)) return false;
  if (e.budgetUsd != null && getSpend(projectRoot, entryKey(e)) >= e.budgetUsd) return false;
  return true;
}

/** Pick the first cascade entry that is usable (runtime OK + budget OK). */
export function nextAvailable(projectRoot: string, cascade: CascadeEntry[]): CascadeEntry | null {
  if (!cascade.length) return null;
  for (const e of cascade) if (entryIsAvailable(projectRoot, e)) return e;
  return null;
}

/** Given the current entry index (or runtime), pick the NEXT cascade entry
 * usable AND coming after. Falls back to nextAvailable if current isn't found. */
export function nextAfter(projectRoot: string, cascade: CascadeEntry[], current: Runtime, currentKey?: string): CascadeEntry | null {
  if (!cascade.length) return null;
  // Prefer exact-entry-key match (so budget-exhausted current can hand to a
  // same-runtime sibling like "codex:gpt-6.1-sol" → "codex:qwen3@openrouter").
  let idx = -1;
  if (currentKey) idx = cascade.findIndex(e => entryKey(e) === currentKey);
  if (idx < 0) idx = cascade.findIndex(e => e.runtime === current);
  const tail = idx >= 0 ? cascade.slice(idx + 1) : cascade;
  for (const e of tail) if (entryIsAvailable(projectRoot, e)) return e;
  return null;
}

/** Human-readable explanation for logs. */
export function explain(projectRoot: string, cascade: CascadeEntry[]): string {
  if (!cascade.length) return "(execution.fallbacks is empty)";
  return cascade.map(e => {
    const cd = getCooldown(projectRoot, e.runtime);
    const inCD = cd && new Date(cd.until_iso).getTime() > Date.now();
    const spent = getSpend(projectRoot, entryKey(e));
    const budgetExhausted = e.budgetUsd != null && spent >= e.budgetUsd;
    let status: string;
    if (inCD) status = `COOLDOWN until ${cd!.until_iso} (${cd!.reason})`;
    else if (budgetExhausted) status = `BUDGET EXHAUSTED (spent $${spent.toFixed(4)} of $${e.budgetUsd})`;
    else if (e.budgetUsd != null) status = `available (spent $${spent.toFixed(4)} of $${e.budgetUsd})`;
    else status = `available${spent > 0 ? ` (spent $${spent.toFixed(4)})` : ""}`;
    const label = `${e.runtime}${e.model ? ":" + e.model : ""}${e.providerHint ? "@" + e.providerHint : ""}${e.budgetUsd != null ? "$" + e.budgetUsd : ""}`;
    return `  - ${label} → ${status}`;
  }).join("\n");
}
