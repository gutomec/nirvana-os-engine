// project-contract.ts — what a project's AGENTS.md says of when to use
// Nirvana (and its CLAUDE.md or GEMINI.md, when it keeps one): the engine's
// marked block in each, for the mode in force (`orchestrator.mode`). The
// user's own lines are never touched.
//
// `nrv init` writes it. A project's own choice changed later, with `nrv config`
// or in the cockpit, brings the files along (`followSettingChange`), so
// every runtime that reads them follows it. A choice for every project changes
// no project's files: the session hook (scripts/gemini-session-start.ts) tells
// Claude Code, Codex and Antigravity where they differ.
import * as fs from "node:fs";
import * as path from "node:path";
import { log } from "./bun-helpers.ts";
import { resolveOrchestrationMode } from "./project-root.js";
import { contractFilesIn } from "./runtime-dirs.ts";

export type OrchestrationMode = "always" | "on-demand";

const TEMPLATES = path.join(import.meta.dir, "..", "templates");
const agentsTemplate = path.join(TEMPLATES, "AGENTS.md");
const writingContractSnippet = path.join(TEMPLATES, "writing-contract-snippet.md");
const onDemandSnippet = path.join(TEMPLATES, "on-demand-contract-snippet.md");
const WRITING_CONTRACT_MARKER = "<!-- nirvana-os:writing-contract:v2 -->";
const INVOCATION_CONTRACT_MARKER = "<!-- nirvana-os:invocation-contract:v4 -->";
// Markers of earlier contracts. A project initialised under one of them
// kept the old text forever: the marker check made init skip the file, so
// the fix that renamed the entry skill and added the discovery commands
// reached new projects only. The block under an older marker (up to the
// next nirvana-os marker, or the end of the file) is replaced by the
// current template; the user's own lines above it and the other contracts
// below it stay where they are. v4: the dependency section names the
// per-squad environments (~/.nirvana/envs/<squad>), not the shared store.
const MANAGED_BOUNDARY = /<!-- (?:nirvana-os:[a-z-]+:v\d+|\/nirvana-os:[a-z-]+) -->/;
const refreshManagedBlock = (dst: string, label: string, olderMarkers: string[], currentMarker: string, templatePath: string, endSentinel?: string): boolean => {
  if (!fs.existsSync(dst) || !fs.existsSync(templatePath)) return false;
  const existing = fs.readFileSync(dst, "utf8");
  const old = olderMarkers.find((m) => existing.includes(m));
  if (!old) return false;
  const start = existing.indexOf(old);
  const after = existing.slice(start + old.length);
  // The block ends at the next nirvana-os marker, or at the old block's own
  // last line when the caller names it (the writing contract has no marker
  // after it, and lines the user added below it must survive), or at EOF.
  // A blueprint's rules come after the engine's block, opening with
  // `<!-- nirvana-os:blueprint:v1 -->`, so the engine's block stops there;
  // a closing marker (`<!-- /nirvana-os:blueprint -->`) is a boundary too,
  // so an engine block never runs past the end of another block.
  const nextMarker = after.search(MANAGED_BOUNDARY);
  const sentinelAt = endSentinel ? after.indexOf(endSentinel) : -1;
  const candidates = [nextMarker >= 0 ? nextMarker : Infinity, sentinelAt >= 0 ? sentinelAt + endSentinel!.length : Infinity];
  const cut = Math.min(...candidates);
  const end = Number.isFinite(cut) ? start + old.length + cut : existing.length;
  // A snippet may open with a separator (`---`) before its marker; the
  // block replaced here starts at the marker, so drop that lead-in.
  const template = fs.readFileSync(templatePath, "utf8").replace(/^[\s\S]*?(?=<!-- nirvana-os:)/, "").replace(/\s*$/, "\n");
  let tail = existing.slice(end).replace(/^\s*/, "");
  // A second copy of the old block (an earlier init appended one it did not
  // recognise) goes with it: same bounds, same rule.
  for (let guard = 0; guard < 8; guard++) {
    const dupAt = tail.indexOf(old);
    if (dupAt < 0) break;
    const rest = tail.slice(dupAt + old.length);
    const m2 = rest.search(MANAGED_BOUNDARY);
    const s2 = endSentinel ? rest.indexOf(endSentinel) : -1;
    const c2 = Math.min(m2 >= 0 ? m2 : Infinity, s2 >= 0 ? s2 + endSentinel!.length : Infinity);
    const dupEnd = Number.isFinite(c2) ? dupAt + old.length + c2 : tail.length;
    tail = (tail.slice(0, dupAt).replace(/\s*(---\s*)?$/, "\n") + tail.slice(dupEnd).replace(/^\s*/, "\n")).replace(/^\s*/, "");
  }
  fs.writeFileSync(dst, existing.slice(0, start) + template + (tail ? "\n" + tail : ""));
  log.ok(`refreshed ${label} (${old.match(/v\d+/)![0]} → ${currentMarker.match(/v\d+/)![0]}): ${dst}`);
  return true;
};
const refreshWritingContract = (dst: string) =>
  refreshManagedBlock(dst, "writing contract", ["<!-- nirvana-os:writing-contract:v1 -->"], WRITING_CONTRACT_MARKER, writingContractSnippet, blockEnd(WRITING_CONTRACT_MARKER));
// v4: a request that only names another runtime is handed to it as itself
// (`nrv exec --work`), and the agent carries on; v3 sent it to Nirvana.
const ON_DEMAND_MARKER = "<!-- nirvana-os:on-demand-contract:v4 -->";
const INVOCATION_MARKERS = ["<!-- nirvana-os:invocation-contract:v1 -->", "<!-- nirvana-os:invocation-contract:v2 -->", "<!-- nirvana-os:invocation-contract:v3 -->", INVOCATION_CONTRACT_MARKER];
const ON_DEMAND_MARKERS = ["<!-- nirvana-os:on-demand-contract:v1 -->", "<!-- nirvana-os:on-demand-contract:v2 -->", "<!-- nirvana-os:on-demand-contract:v3 -->", ON_DEMAND_MARKER];

/** The last words of the engine's block that `marker` opens. What the user wrote
 *  after them is the user's, and a block replaced or taken out stops there:
 *  without it, a block ran to the next marker and took the user's lines along. */
export function blockEnd(marker: string): string | undefined {
  const [, name, version] = /<!-- nirvana-os:([a-z-]+):v(\d+)/.exec(marker) ?? [];
  if (name === "on-demand-contract") return version === "1" ? "`nrv glance`." : "never invoke Nirvana again.";
  if (name === "invocation-contract") return Number(version) < 3 ? "or by `nrv uninstall`." : "user's own lines.";
  if (name === "writing-contract") return "Gate flags = build fails. No auto-rewrite.";
  return undefined;
}

/** The first older block found is replaced, as with one call over the list,
 *  each with its own end. */
const refreshFirst = (dst: string, label: string, olderMarkers: string[], currentMarker: string, templatePath: string) => {
  for (const m of olderMarkers) if (refreshManagedBlock(dst, label, [m], currentMarker, templatePath, blockEnd(m))) return;
};

/**
 * Append the contents of `src` to `dst` IF `dst` doesn't already contain
 * `marker`. Idempotent: re-running is a no-op when the marker is present.
 * If `dst` doesn't exist, it's created from scratch with just the snippet.
 * Preserves the user's pre-existing content untouched (we never overwrite).
 */
function appendWithMarker(src: string, dst: string, marker: string, label = "snippet"): boolean {
  if (!fs.existsSync(src)) {
    log.warn(`snippet missing: ${src}`);
    return false;
  }
  const snippet = fs.readFileSync(src, "utf8");
  if (fs.existsSync(dst)) {
    const existing = fs.readFileSync(dst, "utf8");
    if (existing.includes(marker)) {
      log.info(`${label} already present: ${dst}`);
      return false;
    }
    fs.appendFileSync(dst, snippet);
    // Two different contracts used to log the same "appended writing contract"
    // line, so one run printed it twice and the reader could not tell WHAT
    // changed in their file. The label says which contract landed.
    log.ok(`appended ${label} to ${dst}`);
    return true;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, snippet, "utf8");
  log.ok(`created ${dst} (${label} only — no base template)`);
  return true;
}

/**
 * Writes the block of `mode` in AGENTS.md, and in CLAUDE.md or GEMINI.md
 * when the project keeps one (contractFilesIn):
 *
 *   on-demand (default) → the agent works as it would without Nirvana and
 *               reaches for it only when the request names Nirvana, asks
 *               for a business, a squad or a mind-clone, or asks for work
 *               on another runtime; the files carry one short note
 *   always    → Nirvana is the default orchestrator: every concrete
 *               artifact is dispatched (the full contract)
 *
 * `present`: only in a file that already holds one of the two.
 */
export function writeProjectContract(target: string, mode: OrchestrationMode, { present = false } = {}): void {
  if (mode === "always" && !fs.existsSync(agentsTemplate)) {
    log.warn(`AGENTS.md template missing: ${agentsTemplate} — skipping agent contract`);
    return;
  }
  for (const name of contractFilesIn(target)) {
    const dst = path.join(target, name);
    const holds = (markers: string[]) => fs.existsSync(dst) && markers.some((m) => fs.readFileSync(dst, "utf8").includes(m));
    if (present && !holds([...INVOCATION_MARKERS, ...ON_DEMAND_MARKERS])) continue;
    if (mode === "on-demand") {
      // Structure and global skills stay available; instruction files carry ONE
      // short marked note (the on-demand contract). A full invocation contract
      // an earlier init wrote is replaced by it, in place; the user's own lines
      // and the writing contract stay.
      refreshFirst(dst, "on-demand contract", [...INVOCATION_MARKERS, ...ON_DEMAND_MARKERS.slice(0, -1)], ON_DEMAND_MARKER, onDemandSnippet);
      if (!present) appendWithMarker(onDemandSnippet, dst, ON_DEMAND_MARKER, "on-demand contract");
      continue;
    }
    // An on-demand note becomes the full contract when the project opts in.
    refreshFirst(dst, "invocation contract", ON_DEMAND_MARKERS, INVOCATION_CONTRACT_MARKER, agentsTemplate);
    // Phase 0: a contract written by an earlier engine is brought to the
    // current text, in place.
    refreshFirst(dst, "invocation contract", INVOCATION_MARKERS.slice(0, -1), INVOCATION_CONTRACT_MARKER, agentsTemplate);
    refreshWritingContract(dst);
    // Phase 1: only copy the base if the file is absent (never overwrite
    // pre-existing rules the user wrote).
    if (!fs.existsSync(dst)) {
      fs.copyFileSync(agentsTemplate, dst);
      log.ok(`wrote ${dst}`);
    } else if (!present) {
      // A pre-existing CLAUDE.md is the COMMON case, not the edge: people
      // adopt Nirvana in projects they already have. Keeping the file and
      // appending only the writing contract left exactly those users without
      // the invocation contract — the part that tells the runtime to
      // orchestrate at all. AGENTS.md got it, and Claude Code does not read
      // AGENTS.md where a CLAUDE.md is. The user ran init, saw "ok", and kept
      // getting inline answers with no dispatch, no gate, no audit.
      //
      // So the invocation contract is appended too, under its own marker,
      // with the user's rules untouched above it.
      log.warn(`exists, kept: ${dst}`);
      appendWithMarker(agentsTemplate, dst, INVOCATION_CONTRACT_MARKER, "invocation contract");
    }
    // Phase 2: append the writing contract (idempotent via marker).
    if (!present) appendWithMarker(writingContractSnippet, dst, WRITING_CONTRACT_MARKER, "writing contract");
  }
}

/** After a setting was written: a project's own `orchestrator.mode`, chosen or
 *  taken back, brings the note in its files to the mode now in force. */
export function followSettingChange(change: { key: string; scope: string; path: string; changed: boolean }): void {
  if (change.key !== "orchestrator.mode" || change.scope !== "project" || !change.changed) return;
  const projectRoot = path.dirname(path.dirname(change.path));
  writeProjectContract(projectRoot, resolveOrchestrationMode(projectRoot), { present: true });
}
