// business-solo.ts — how a business runs: ONE agent that is the whole business.
//
// Measured on a real run of the multi-agent model this replaced: 21 agents for
// one request (9 seats, 11 reviews, 1 mapping), each born with ~47k tokens of
// base context plus a ~10k seat prompt, each rebuilding its context by reading
// what the others wrote; 76% of the plan went to re-reading context, and the
// run took 7.5 hours of wall clock, mostly in series.
//
// One agent is the whole business: it reads the brief the orchestrator wrote
// for it, plays the seats itself (opening a seat's file when it works as that
// seat, a clone's persona when it writes in that voice), and uses a squad by
// reading the squad's card and working as its agents. It opens nothing: no
// subagent, no squad dispatch, no other business (the `solo` role has an empty
// allowance). It works in phases with its state on disk, so a context ceiling
// costs nothing it has not already written down, and it ends with a one-page
// summary for the orchestrator and claims for the reviewer.
//
// Runtime-agnostic by construction: reading files, running commands and
// writing files is all it needs, so it runs the same on every runtime.

import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import * as os from "node:os";
import { AUTONOMOUS_DIRECTIVE, type Runtime } from "./host-agent-driver.ts";
import { runWithCascade } from "./cascade-runner.ts";
import { resolveEntityDir } from "../../_shared/lib/entity-resource-map.ts";
import { readEntityMemory } from "../../_shared/lib/entity-memory.ts";
import { loadCloneRegistry, resolveClonePersona } from "../../_shared/lib/clone-resolver.ts";
import { scopeGuard } from "../../_shared/lib/scope-guard.ts";
import { runFolderOf } from "../../_shared/lib/run-workspace.ts";
import { endSeat, writeTeam, type TeamMember } from "../../_shared/lib/run-seat.ts";
import { writeSquadCards } from "../../_shared/lib/work-cards.ts";
import { squadRunEnv } from "../../_shared/lib/squad-env.ts";
import { findCloneForTask, type CloneHit } from "../../_shared/lib/clone-search.ts";
import { doneWhenCriteria, parseWorkBrief, requestFile, type Criterion } from "./work-brief.ts";
import { altitudeWorkerLine, briefAltitude, type BriefAltitude } from "./brief-altitude.ts";
import { missingVoiceNotice, selectVoices, unsettledVoiceNotice, voiceGate, voiceQuery, type VoiceRerank, type VoiceSelection } from "./clone-voices.ts";
import { jevVoiceRerank } from "./jev-voice.ts";
import { jevEnabled } from "../../_shared/lib/typesafe-client.ts";
import { cloneNamesOf } from "./clone-names.ts";
import { recordCloneGap } from "../../_shared/lib/clone-gaps.ts";
import { readAcceptance } from "../../businesses/lib/acceptance.ts";
import { seatLessonsSection } from "./seat-lessons.ts";

export interface SeatVoice { slug: string; name?: string; dir: string | null; files: string[]; pinned?: boolean }

export interface Seat {
  slug: string;
  role: string;
  file: string;
  voices: SeatVoice[];
  /** The closed set of squads the seat declares, or null when it may use any. */
  squads: string[] | null;
  /** A seat with no clone: the library's best fit for its part of this request, or the card it writes (seatFits). */
  fit?: SeatFit;
}

/** What a seat that carries no clone gets for this request: the library clone
 *  that best fits its part, above the score gate, or the card it creates when
 *  none does. */
export type SeatFit =
  | { kind: "library"; slug: string; name?: string; dir: string; files: string[]; why: string; demand: string }
  | { kind: "create"; card: string; demand: string };

type CloneLookup = (slug: string) => { dir: string; files: string[] } | null;

export interface BusinessSoloArgs {
  slug: string;
  bizDir: string;
  brief: string;
  /** The brief file the orchestrator wrote (work-brief.ts). The worker re-reads
   *  it at every phase, so decisions appended mid-run reach it. When absent the
   *  brief text is written to the run folder and pointed at instead. */
  briefFile?: string;
  projectId: string;
  projectDir: string;
  projectRoot: string;
  outputsRoot: string;
  runtime: Runtime;
  /** Squads the router picked, and the ones the request names. */
  mandatorySquads?: string[];
  /** Clones the router chose for this request; offered when the request names none. */
  suggestedClones?: string[];
  optionalSquads?: string[];
  briefSquads?: string[];
  /** Failures of a carded squad's environment (squad-env.ts), by slug: its card tells the worker. */
  squadEnvProblems?: Record<string, string[]>;
  rulesDirective?: string;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  yolo?: boolean;
  ledgerRunId?: string | null;
  emit?: (event: string, payload: Record<string, unknown>) => void;
  /** Test seams. */
  runWithCascadeImpl?: typeof runWithCascade;
  cloneLookup?: CloneLookup;
  squadDirOf?: (slug: string) => string;
  memoryDirs?: string[];
  /** The clone library: its entries (for names a brief mentions) and its search. */
  cloneNames?: () => Array<{ slug: string; name: string }>;
  voiceSearch?: (query: string, gateQuery?: string) => CloneHit[];
  /** The Jev's pick among the voice candidates; default: on when jevEnabled(), `null` keeps it off. */
  voiceRerank?: VoiceRerank | null;
  /** Ranks a seat's assigned voices for this request (most relevant first). */
  seatVoiceRank?: (query: string, slugs: string[]) => string[];
}

/** `env`: the carded squads' environments (squad-env.ts squadRunEnv), for this run's child only. */
export interface SoloLaunch { cwd: string; addDirs: string[]; appendSystemPrompt: string; workspace?: string; env?: Record<string, string> }

/** A clone offered for this request, beyond the voices the seats carry. */
export interface RequestVoice { slug: string; name: string; why: string; dir: string; files: string[] }

export interface PreparedSolo {
  prompt: string;
  briefFile: string;
  seats: Seat[];
  voices: RequestVoice[];
  squadCards: Record<string, string>;
  launch: SoloLaunch;
}

export interface BusinessSoloResult {
  ok: boolean;
  sessionId: string | null;
  costUsd: number | null;
  durationMs: number;
  exitCode?: number;
  error?: string;
  stderr?: string;
  finalRuntime: Runtime;
  /** Seats the worker declares it played (participation.json). */
  seatsPlayed: string[];
  summaryFile: string;
  claimsFile: string;
  /** The brief the worker read, for the review stage. */
  briefFile: string;
  /** What the resume of a revision needs to start the same way. */
  launch: SoloLaunch;
}

export const workDir = (outputsRoot: string) => path.join(outputsRoot, "_work");
export const summaryFileOf = (outputsRoot: string) => path.join(outputsRoot, "_SUMMARY.md");
/** What every worker's `_SUMMARY.md` carries besides the account of the work:
 *  the orchestrator reports to the user from it: paths, next steps and the
 *  decisions the worker took in the user's place. */
export const SUMMARY_HANDOFF_RULE = "Name every file by its full path. When the delivery must be run, installed, published or deployed to be used, add a `## Going live` section: the exact steps the user takes, and what you would need from them (an account, a credential, access) to do it for them. Add a `## Decisions made for you` section: every choice you made where the user could reasonably have wanted otherwise, one line each with what you decided, why, and the alternative you passed over. Omit either section when it would be empty.";
export const claimsFileOf = (outputsRoot: string) => path.join(outputsRoot, "_CLAIMS.json");
export const participationFile = (projectDir: string) => path.join(projectDir, "participation.json");

/**
 * What `_CLAIMS.json` holds when the brief has "Done when" items, as the worker
 * and every correction are told it: the shape readClaims reads (solo-review.ts),
 * the files apart from where in them the proof is. Told only "<file>:<lines>",
 * a worker wrote "book.pdf:pages 1-80, ..." and the check looked for a file
 * named "book.pdf:pages" (2026-12-15). `roots`: where a relative path
 * resolves, the outputs root first, then the brief's work folders.
 */
export function claimsContract(criteria: readonly Criterion[], roots: readonly string[]): string {
  const blocking = criteria.filter((c) => c.blocking).map((c) => c.id);
  const others = roots.slice(1).map((r) => `\`${r}\``);
  return [
    `a JSON array with one entry per "Done when" item of the brief, in order (${criteria.map((c) => c.id).join(", ")}${blocking.length ? `; blocking: ${blocking.join(", ")}` : ""}):`,
    '`[{"id": "d1", "files": ["<path>"], "locator": "<where in them>", "evidence": "<what they show>"}]`.',
    `\`files\`: the deliverables that prove the item, each a path relative to \`${roots[0]}\`${others.length ? ` or to ${others.join(", ")}` : ""}, or absolute, with nothing after the file name.`,
    '`locator` (optional): where in them, such as "pages 1-80", "L10-L40" or a heading.',
    "`evidence`: what they show for the item.",
    "A file under `_work/` or `_review/` is run state, never proof: cite the deliverable it checks.",
  ].join(" ");
}

function listOf(v: unknown): string[] {
  if (v == null) return [];
  return (Array.isArray(v) ? v : [v]).map((x) => String(x ?? "").trim()).filter(Boolean);
}

/**
 * Installed squads a text names on purpose: the slug in backticks, next to the
 * word "squad" ("squad testing", "testing squad", `--squad testing`), or a
 * hyphenated slug on its own. A one-word slug alone is an ordinary word: "five
 * headlines for testing" does not ask for the `testing` squad.
 */
export function namedSquadsIn(text: string, slugs: Iterable<string>): string[] {
  const out: string[] = [];
  const before = "(^|[^A-Za-z0-9_-])", after = "($|[^A-Za-z0-9_-])";
  for (const slug of slugs) {
    const s = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const marked = new RegExp(`\`${s}\`|${before}(--)?squads?[\\s:=]+\`?${s}\`?${after}|${before}${s}\`?\\s+squad${after}`, "i");
    const bare = slug.includes("-") && new RegExp(`${before}${s}${after}`).test(text);
    if (bare || marked.test(text)) out.push(slug);
  }
  return out;
}

export function defaultCloneLookup(cwd: string): CloneLookup {
  let registry: Record<string, any> = {};
  try { registry = loadCloneRegistry({ cwd }); } catch { registry = {}; }
  return (slug) => {
    const entry = registry[slug];
    if (entry?.dir) {
      const files = Object.values(entry.persona_files ?? {}).filter((f): f is string => typeof f === "string" && fs.existsSync(f));
      return { dir: entry.dir, files };
    }
    const card = resolveClonePersona(slug, { depth: "reference", cwd });
    return card ? { dir: card.source, files: [] } : null;
  };
}

/** The business's seats, read from their own files. Tolerant: a seat whose
 *  frontmatter does not parse still appears, by its file name. */
export function readSeats(bizDir: string, cloneLookup: CloneLookup, nameOf: (slug: string) => string | undefined = () => undefined): Seat[] {
  const dir = path.join(bizDir, "employees");
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort(); } catch { return []; }
  return names.map((name) => {
    const file = path.join(dir, name);
    let fm: Record<string, any> = {};
    try {
      const raw = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      const m = /^---\n([\s\S]*?)\n---/.exec(raw);
      const parsed = m ? parseYaml(m[1]) : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fm = parsed;
    } catch { fm = {}; }
    const slug = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : path.basename(name, ".md");
    const tail = (r: string) => r.slice(r.lastIndexOf("/") + 1);
    const pinned = new Set(listOf(fm.pinned_mind_clones).map(tail));
    const refs = [...new Set([...listOf(fm.pinned_mind_clones), ...listOf(fm.assigned_mind_clones)].map(tail))];
    const voices = refs.map((s) => {
      const hit = cloneLookup(s);
      return { slug: s, name: nameOf(s), dir: hit?.dir ?? null, files: hit?.files ?? [], pinned: pinned.has(s) };
    });
    // Business Protocol v2 §6.10: an empty list is the same as none, and both mean every squad.
    const authorized = listOf(fm.squads_authorized);
    return { slug, role: typeof fm.role === "string" ? fm.role.trim() : "", file, voices, squads: authorized.length ? authorized : null };
  });
}

/** The business's memory: the directories that hold curated content, and the
 *  shipped files that no longer match the home they were seeded into. */
export interface BusinessMemory {
  dirs: string[];
  /** The business's own `memory/` folder when a file in it differs from the home; null otherwise. */
  newer: { dir: string; files: string[] } | null;
}

/**
 * The business's memory, pointed at and never pasted. Reading it seeds the
 * home from the shipped `memory/` once (entity-memory.ts), so a business that
 * ships a memory is not a business with none; a directory whose files are
 * stubs is skipped. When the shipped copy has moved on since the seed, the
 * business's own folder is named too: the home is what earlier runs honored,
 * the folder is what the author wrote after.
 */
export function businessMemory(slug: string, bizDir: string, projectRoot: string): BusinessMemory {
  try {
    const mem = readEntityMemory("businesses", slug, { projectRoot, entityDir: bizDir });
    return {
      dirs: mem.scopes.map((s) => s.dir),
      newer: mem.diverged.length ? { dir: path.join(bizDir, "memory"), files: mem.diverged } : null,
    };
  } catch { return { dirs: [], newer: null }; }
}

export function defaultMemoryDirs(slug: string, bizDir: string, projectRoot: string): string[] {
  return businessMemory(slug, bizDir, projectRoot).dirs;
}

/** The squads a business prefers (`squads_preferred` in business.yaml); [] when absent or unreadable. */
export function preferredSquads(bizDir: string | null): string[] {
  if (!bizDir) return [];
  try { return listOf(parseYaml(fs.readFileSync(path.join(bizDir, "business.yaml"), "utf8"))?.squads_preferred); }
  catch { return []; }
}

/**
 * Clones that fit this request, by the one rule squads share (clone-voices.ts):
 * the ones the request asks for, else the library's search above its coverage
 * gate, at most `limit`. A clone a seat already carries is not repeated. One
 * that was asked for and is not installed comes back in `missing`, so the
 * prompt says so instead of staying silent.
 */
export function requestVoices(
  brief: string, seats: Seat[], cloneLookup: CloneLookup,
  names: Array<{ slug: string; name: string }>, search: (query: string, gateQuery?: string) => CloneHit[], limit = 3,
  opts: { suggested?: string[]; extraQuery?: string; rerank?: VoiceRerank } = {},
): { voices: RequestVoice[]; missing: string[]; ambiguous: VoiceSelection["ambiguous"]; overflow: string[]; how: VoiceSelection["how"] } {
  const sel = selectVoices({
    // The seats' assigned voices are candidates too: a person the request only
    // describes ("the author of Thinking, Fast and Slow") is often one of them.
    ...(opts.rerank ? { rerank: opts.rerank, rerankCandidates: seats.flatMap((s) => s.voices.filter((v) => !v.pinned).map((v) => v.slug)) } : {}),
    brief, names, search, limit,
    installed: (slug) => cloneLookup(slug) !== null,
    // A voice the request asks for is offered as asked even when a seat carries
    // it; only a pinned seat voice is always on the prompt already.
    taken: seats.flatMap((s) => s.voices.filter((v) => v.pinned).map((v) => v.slug)),
    suggested: opts.suggested, extraQuery: opts.extraQuery,
  });
  const voices = sel.voices.map((v) => {
    const hit = cloneLookup(v.slug)!;
    return { ...v, dir: hit.dir, files: hit.files };
  });
  return { voices, missing: sel.missing, ambiguous: sel.ambiguous, overflow: sel.overflow, how: sel.how };
}

/** Where a seat's created card goes: the run's working folder, never the library. */
export const seatCardFile = (outputsRoot: string, seat: string) => path.join(workDir(outputsRoot), "clones", `${seat}.md`);

/**
 * The owner's rule (2026-11-28): a seat with no clone analyses the demand, uses
 * the best clone in the library for it, and when none is good enough creates a
 * simple, effective one. The engine runs the search here, per seat, on the
 * seat's role and this run's part, with the same gate the request's voices pass
 * (a wrong clone is worse than none). A seat that carries a clone is left as it is.
 */
export function seatFits(
  seats: Seat[], brief: string, context: string,
  search: (query: string, gateQuery?: string) => CloneHit[], cloneLookup: CloneLookup, outputsRoot: string,
): Seat[] {
  const part = voiceQuery(brief);
  return seats.map((s) => {
    if (s.voices.length) return s;
    const demand = [s.role, part].filter(Boolean).join("\n");
    let hits: CloneHit[] = [];
    try { hits = search([demand, context].filter(Boolean).join("\n"), demand); } catch { hits = []; }
    for (const h of hits) {
      if (h.below_gate !== false || !voiceGate(h)) continue;
      const found = cloneLookup(h.slug);
      if (!found) continue;
      return { ...s, fit: { kind: "library", slug: h.slug, name: h.display_name, dir: found.dir, files: found.files, why: `matches ${h.coverage.matched}/${h.coverage.total} of the seat's terms`, demand } };
    }
    return { ...s, fit: { kind: "create", card: seatCardFile(outputsRoot, s.slug), demand } };
  });
}

/** What the business does, for the voice search: its description, domains and products. */
export function businessContext(bizDir: string): string {
  try {
    const y = parseYaml(fs.readFileSync(path.join(bizDir, "business.yaml"), "utf8")) ?? {};
    return [String(y.description ?? ""), ...listOf(y.domains), ...listOf(y.produces).map((p) => p.replace(/-/g, " "))].join(" ").slice(0, 1500);
  } catch { return ""; }
}

/** At most this many of the seats' assigned voices reach the Voices list; the rest stay named on their seat. */
export const SEAT_VOICES_LISTED = 6;

/** The squads that get a card: the router's picks, the ones the request names
 *  and the business's preferred ones. */
export function soloSquads(args: Pick<BusinessSoloArgs, "mandatorySquads" | "optionalSquads" | "briefSquads">, preferred: string[] = []): string[] {
  return [...new Set([...(args.mandatorySquads ?? []), ...(args.optionalSquads ?? []), ...(args.briefSquads ?? []), ...preferred])];
}

/** The squads whose cards a solo run writes: the dispatch prepares their environments first. */
export function cardedSquads(args: Pick<BusinessSoloArgs, "bizDir" | "mandatorySquads" | "optionalSquads" | "briefSquads">): string[] {
  return soloSquads(args, preferredSquads(args.bizDir));
}

/** The squads the seats are authorized to use and that have no card: named, not carded.
 *  A seat open to any squad adds none: listing the whole library would be the
 *  cost this mode removes. */
export function authorizedSquads(seats: Seat[], carded: Iterable<string>): string[] {
  const has = new Set(carded);
  return [...new Set(seats.flatMap((s) => s.squads ?? []))].filter((q) => !has.has(q));
}

/** Paths a path list holds once: case-insensitive on Windows, where `C:\Proj` and `c:\proj` are one folder. */
export function uniquePaths(list: string[], platform: NodeJS.Platform = process.platform, api: typeof path = platform === "win32" ? path.win32 : path.posix): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of list) {
    const r = api.resolve(p);
    const key = platform === "win32" ? r.toLowerCase() : r;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** The folder to grant for an input: the input itself when it is one, else the folder holding it. */
function inputFolder(p: string): string {
  const isDir = (() => { try { return fs.statSync(p).isDirectory(); } catch { return false; } })();
  return isDir ? p : path.dirname(p);
}

/**
 * Files and folders the brief's "## Inputs" section names that exist on this
 * machine: absolute (POSIX, drive letter or UNC), `~/...`, or relative to the
 * project root. They are resolved here because the worker runs in its own run
 * folder, where a relative path means something else.
 */
export function briefInputPaths(
  brief: string, projectRoot: string,
  o: { exists?: (p: string) => boolean; home?: string; api?: typeof path } = {},
): string[] {
  const api = o.api ?? path;
  const exists = o.exists ?? fs.existsSync;
  const home = o.home ?? os.homedir();
  const body = parseWorkBrief(brief).sections["Inputs"] ?? "";
  const pathLike = /^(?:~|\.{1,2})?[\\/]|^~$|^[A-Za-z]:[\\/]|[\\/]/;
  const found: string[] = [];
  for (const line of body.split("\n")) {
    const bare = line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "");
    const candidates = [
      ...[...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]),
      bare.split(/\s+[\u2014\u2013-]\s+|\s+\(/)[0],
      ...bare.split(/\s+/),
    ];
    for (const raw of candidates) {
      const t = raw.trim().replace(/^["'(<]+|["')>,;.:]+$/g, "");
      if (!t || !pathLike.test(t)) continue;
      const resolved = /^~(?:[\\/]|$)/.test(t) ? api.join(home, t.slice(1)) : api.resolve(projectRoot, t);
      if (exists(resolved)) found.push(resolved);
    }
  }
  return uniquePaths(found, api === path.win32 ? "win32" : process.platform, api);
}

/** What the prompt carries beyond the seats, the squads and the memory it is handed. */
export interface SoloExtras {
  /** The business's own memory folder, when it is newer than the home the memory is read from. */
  memoryNewer?: { dir: string; files: string[] } | null;
  /** Inputs the brief names that exist on this machine, resolved. */
  inputs?: string[];
  /** Clones the request asked for that are not installed. */
  missingVoices?: string[];
  /** Asks the selection could not settle: a name two clones share, asks past the limit. */
  unsettledVoices?: Pick<VoiceSelection, "ambiguous" | "overflow">;
  /** Seat voices worth listing for this request (pinned, then the most relevant assigned). */
  seatVoicesListed?: Set<string>;
  /** Squads the seats may use that have no card. */
  authorizedSquads?: string[];
  /** briefing.altitude; absent or outcome adds nothing. */
  altitude?: BriefAltitude;
  /** The file holding the user's words, when the brief's Request names one. */
  requestFile?: string | null;
  /** The files the seats promise in `acceptance[]` (Business Protocol 2.0 §11): verify-deliverable checks them. */
  promisedFiles?: PromisedFile[];
  /** The seats' accepted lessons from earlier corrections (seat-lessons.ts), as a prompt section. */
  seatLessons?: string;
  /** The brief's "Done when" items: with any, the worker is told the exact `_CLAIMS.json` (claimsContract). */
  criteria?: Criterion[];
}

/** One file a seat's acceptance criterion promises, as the worker is told about it. */
export interface PromisedFile { path: string; seat: string; blocking: boolean; minBytes?: number }

/** The acceptance criteria of the business that name a `path`, per seat. */
export function promisedFilesOf(bizDir: string): PromisedFile[] {
  return readAcceptance(bizDir).entries.filter((e) => e.path).map((e) => ({
    path: e.path as string, seat: e.employee, blocking: e.blocking,
    ...(typeof e.min_bytes === "number" ? { minBytes: e.min_bytes } : {}),
  }));
}

/** The prompt of the one agent that is the business: a map, never pasted content. */
export function buildSoloPrompt(
  args: BusinessSoloArgs & { briefFile: string },
  seats: Seat[],
  memoryDirs: string[],
  squadCards: Record<string, string>,
  voices: RequestVoice[] = [],
  extras: SoloExtras = {},
): string {
  const lines: string[] = [];
  const progress = path.join(workDir(args.outputsRoot), "PROGRESS.md");
  lines.push(`# Business: ${args.slug}`, "");
  lines.push("You are this business, the whole of it, for one request. You play its seats yourself in this one session. Everything below is a map: open a file when the work needs it.", "");

  lines.push("## Your brief", "");
  lines.push(`\`${args.briefFile}\`. Read it first, and again at the start of every phase: the orchestrator appends decisions the user makes while you work.`);
  if (extras.requestFile) lines.push(`The user's words, verbatim: \`${extras.requestFile}\`. They win over any summary in the brief.`);
  if (extras.inputs?.length) lines.push(`Inputs it names, resolved: ${extras.inputs.map((p) => `\`${p}\``).join(", ")}.`);
  const altitudeLine = altitudeWorkerLine(extras.altitude ?? "outcome");
  if (altitudeLine) lines.push(altitudeLine);
  lines.push("");

  lines.push("## The business", "");
  lines.push(`- Folder: \`${args.bizDir}\` (business.yaml, org-chart.yaml, employees/). Forbidden there: edit, create, delete, rename or move any file. Allowed there: read what you need.`);
  if (memoryDirs.length) lines.push(`- Memory from earlier runs: ${memoryDirs.map((d) => `\`${d}\``).join(", ")}. Honor what it records.`);
  if (extras.memoryNewer) lines.push(`- The business's own \`${extras.memoryNewer.dir}\` is newer than, or different from, that memory (${extras.memoryNewer.files.join(", ")}): read it too, and where the two disagree say which you followed.`);
  lines.push(`- To record a lesson for later runs: \`nrv memory add ${args.slug} "<fact>" --scope global|project\` (global: true of the business in any project; project: only this engagement).`);
  lines.push("");

  lines.push(
    "## Seats", "",
    "Once the brief is read and you know the seats this request needs, run `nrv seat plan <slug> ...` with them in the order you expect, before you work as the first. Each time you start working as a seat, open its file and run `nrv seat <slug>`; to return to a seat later, run `nrv seat <slug>` again.",
    "",
  );
  for (const s of seats) {
    const own = s.voices.length ? s.voices.map((v) => `\`${v.slug}\``).join(", ")
      : s.fit?.kind === "library" ? `none of its own; best fit for this request: \`${s.fit.slug}\``
        : s.fit?.kind === "create" ? "none, and none in the library fits its part (see below)" : "none";
    lines.push(`- \`${s.slug}\`${s.role ? ` (${s.role})` : ""}: \`${s.file}\` · voices: ${own}`);
  }
  lines.push("");
  if (extras.seatLessons) lines.push(extras.seatLessons, "");
  const toCreate = seats.filter((s) => s.fit?.kind === "create");
  if (toCreate.length) {
    lines.push("## Seats with no clone", "", "No clone in the library fits these seats' part of this request. Before you work as one of them, create a simple, effective clone for that work and use it:", "");
    for (const s of toCreate) lines.push(`- \`${s.slug}\`${s.role ? ` (${s.role})` : ""}: write \`${(s.fit as { card: string }).card}\``);
    lines.push(
      "",
      "Keep the card short: who it is (a person whose method fits, or an archetype), the method in a few lines, how it decides, and what done means for this part. No biography, no persona pipeline. Work as that card for the seat's part and name it in participation.json under `created_clones`. A seat you do not play needs no card. The card stays in this run; the engine records it as a gap in the library.",
      "",
    );
  }

  // Each clone once, wherever it comes from: a seat carries it or the request fits it.
  const clones = new Map<string, { name?: string; dir: string | null; note: string }>();
  // The request's voices first: what the user asked for leads the list.
  for (const v of voices) if (!clones.has(v.slug)) clones.set(v.slug, { name: v.name, dir: v.dir, note: v.why === "asked for in the brief" ? "asked for in the request" : `fits this request, ${v.why}` });
  for (const s of seats) for (const v of s.voices) {
    if (clones.has(v.slug)) continue;
    if (extras.seatVoicesListed && !extras.seatVoicesListed.has(v.slug)) continue;
    clones.set(v.slug, { name: v.name, dir: v.dir, note: v.pinned ? "seat voice, pinned" : "seat voice" });
  }
  for (const s of seats) {
    if (s.fit?.kind !== "library") continue;
    const seen = clones.get(s.fit.slug);
    const note = `best fit for this request on seat \`${s.slug}\`, ${s.fit.why}`;
    if (seen) seen.note += `; ${note}`;
    else clones.set(s.fit.slug, { name: s.fit.name, dir: s.fit.dir, note });
  }
  const unsettled = extras.unsettledVoices ? unsettledVoiceNotice(extras.unsettledVoices) : "";
  if (clones.size || extras.missingVoices?.length || unsettled) {
    lines.push("## Voices", "", "To write in a clone's voice, open its persona files first; never claim a voice you did not load. Name the ones you used in participation.json.", "");
    for (const [slug, c] of clones) {
      lines.push(c.dir
        ? `- \`${slug}\`${c.name && c.name !== slug ? ` (${c.name})` : ""}: \`${c.dir}\`, AGENT.md and SOUL.md inside · ${c.note}`
        : `- \`${slug}\`: not installed · ${c.note}`);
    }
    if (extras.missingVoices?.length) lines.push(`- ${missingVoiceNotice(extras.missingVoices)}`);
    for (const l of unsettled ? unsettled.split("\n") : []) lines.push(`- ${l}`);
    if (extras.seatVoicesListed) {
      const unlisted = seats.flatMap((s) => s.voices).filter((v) => !clones.has(v.slug)).length;
      if (unlisted) lines.push(`- ${unlisted} more seat voice(s) are named on their seats above; \`nrv inspect-clone <slug>\` locates one when the work needs it.`);
    }
    lines.push("");
  }

  if (extras.promisedFiles?.length) {
    lines.push(
      "## Done when (files the engine checks)", "",
      `When you finish, the engine checks that each file below exists under \`${args.outputsRoot}\` (a relative path is relative to it) and is not a stub. Only the seats you name in participation.json are checked. A blocking file missing for a seat you played sends the run back to you; a non-blocking one is reported as a warning.`, "",
    );
    for (const f of extras.promisedFiles) {
      lines.push(`- \`${f.path}\` · seat \`${f.seat}\` · ${f.blocking ? "blocking" : "not blocking"}${f.minBytes !== undefined ? ` · at least ${f.minBytes} bytes` : ""}`);
    }
    lines.push("");
  }

  lines.push("## Squads", "");
  const cards = Object.entries(squadCards);
  lines.push("You use a squad by reading its card and working as its agents. You never dispatch it.", "");
  if (cards.length) {
    for (const [slug, file] of cards) lines.push(`- \`${slug}\`: card \`${file}\``);
    lines.push("");
  }
  if (extras.authorizedSquads?.length) lines.push(`Also authorized for the seats, with no card written: ${extras.authorizedSquads.map((q) => `\`${q}\``).join(", ")}.`, "");
  lines.push(`${cards.length ? "For another squad" : "None was picked for this request. If a part needs one"}: \`nrv find "<the need>"\` ranks the installed squads and \`nrv cards squad <slug>\` prints a card. Do not browse squad folders.`, "");

  lines.push("## How you work", "");
  lines.push(
    `1. Work in phases. Keep \`${progress}\` current: decisions taken, what is done (with paths), what is next. Update it at every milestone. If your context is compacted, the brief and PROGRESS.md are how you carry on.`,
    "2. Read with purpose: locate with a search, then read the part you need. Put independent reads in the same turn. Do not print back a file you just wrote.",
    `3. Deliverables go under \`${args.outputsRoot}\`, working files under \`${workDir(args.outputsRoot)}\`; a copy of the brief or of an input is a working file, never a deliverable (the gate judges every file beside the deliverables as one). When the brief's work lives in another folder (a project to review or fix, a new project to create), do that work there and list every path you created or changed in the summary. participation.json goes where the end of this prompt names it.`,
    "4. Deliverables follow the language of the request; a document governed by local law, that jurisdiction's. Code and file names are in English.",
    "5. Deliver the whole of your part and nothing beyond it. Anything beyond it goes in the summary as a note.",
    "",
  );

  lines.push("## When you finish", "", "Write these, then end your turn:", "");
  lines.push(
    `- \`${summaryFileOf(args.outputsRoot)}\`: one page at most. What you delivered and where, the decisions you took, what is still open. ${SUMMARY_HANDOFF_RULE} The orchestrator reads only this.`,
    extras.criteria?.length
      ? `- \`${claimsFileOf(args.outputsRoot)}\`: ${claimsContract(extras.criteria, [args.outputsRoot])}`
      : `- \`${claimsFileOf(args.outputsRoot)}\`: a JSON array with one entry per "Done when" item of the brief, in order: \`{"id": "d1", "evidence": "<file>:<lines>, <what it shows>"}\`. A file under \`_work/\` or \`_review/\` is run state, never proof.`,
    `- \`${participationFile(args.projectDir)}\` (outside the deliverables on purpose): \`{"seats": [{"seat": "<slug>", "files": ["<path>"]}], "squads": ["<slug>"], "clones": ["<slug>"]${toCreate.length ? `, "created_clones": [{"seat": "<slug>", "slug": "<card slug>", "file": "<card path>"}]` : ""}}\`, naming only what you actually used.`,
  );
  return lines.join("\n");
}

/** What a business-solo worker adds to the base directive: only what is true of a business. */
export const SOLO_ROLE_LINE = "- You are this business: you play its seats yourself (a seat's file, a clone's persona files) and use a squad by reading its card and working as its agents.";

export function soloDirective(rulesDirective = ""): string {
  return `${AUTONOMOUS_DIRECTIVE}\n${SOLO_ROLE_LINE}${rulesDirective}`;
}

/** Seats the worker declares it played, from participation.json; unknown names are dropped. */
export function seatsPlayed(projectDir: string, seats: Seat[]): string[] {
  const known = new Set(seats.map((s) => s.slug));
  try {
    const d = JSON.parse(fs.readFileSync(participationFile(projectDir), "utf8"));
    const listed = (Array.isArray(d?.seats) ? d.seats : []).map((s: any) => String(typeof s === "string" ? s : s?.seat ?? s?.slug ?? ""));
    return [...new Set(listed.filter((s: string) => known.has(s)))] as string[];
  } catch { return []; }
}

/** At most this many files of a seat reach its credit. */
export const SEAT_FILES_CREDITED = 20;

/** The files each seat declares it delivered, from participation.json, paths as written. */
export function seatFiles(projectDir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  try {
    const d = JSON.parse(fs.readFileSync(participationFile(projectDir), "utf8"));
    for (const s of Array.isArray(d?.seats) ? d.seats : []) {
      const seat = String(s?.seat ?? s?.slug ?? "").trim();
      if (!seat || !Array.isArray(s?.files)) continue;
      const files = out.get(seat) ?? [];
      for (const f of s.files) if (typeof f === "string" && f.trim() && !files.includes(f.trim())) files.push(f.trim());
      out.set(seat, files.slice(0, SEAT_FILES_CREDITED));
    }
  } catch { /* no declaration: no files */ }
  return out;
}

/** The business's members for whoever follows the run (run-seat.ts): each seat, named by its role. */
export function seatRoster(seats: Seat[]): TeamMember[] {
  return seats.map((s) => ({ id: s.slug, name: s.role || s.slug }));
}

/** Cards the worker declares it created for a seat with no clone, from participation.json. */
export function clonesCreated(projectDir: string): Array<{ seat: string; slug: string; file: string }> {
  try {
    const d = JSON.parse(fs.readFileSync(participationFile(projectDir), "utf8"));
    return (Array.isArray(d?.created_clones) ? d.created_clones : [])
      .map((c: any) => ({ seat: String(c?.seat ?? "").trim(), slug: String(c?.slug ?? "").trim(), file: String(c?.file ?? "").trim() }))
      .filter((c: { seat: string; file: string }) => c.seat && c.file);
  } catch { return []; }
}

/** Clones the worker declares it wrote in, from participation.json. */
export function clonesUsed(projectDir: string): string[] {
  try {
    const d = JSON.parse(fs.readFileSync(participationFile(projectDir), "utf8"));
    const listed = (Array.isArray(d?.clones) ? d.clones : []).map((c: any) => String(typeof c === "string" ? c : c?.clone ?? c?.slug ?? "").trim());
    return [...new Set(listed.filter(Boolean))] as string[];
  } catch { return []; }
}

/**
 * Credit what the worker declares in participation.json: the seats it played
 * and the clones it wrote in, each with where it came from (a seat's own, one
 * the engine offered for the request, or one the worker found). Shared by
 * runBusinessSolo and the Gauntlet producer, which runs the same worker. Returns
 * the seats credited.
 */
export function creditSoloRun(o: {
  emit: (event: string, payload: Record<string, unknown>) => void;
  projectId: string; projectDir: string; slug: string; runtime: Runtime;
  seats: Seat[]; voices: RequestVoice[];
  /** Test seam: where a created card's gap goes (default: clone-gaps.ts). */
  recordGap?: typeof recordCloneGap;
}): string[] {
  const base = { trace_id: o.projectId, project_id: o.projectId, business_slug: o.slug };
  const played = seatsPlayed(o.projectDir, o.seats);
  const files = seatFiles(o.projectDir);
  for (const seat of played) o.emit("x_seat_credited", { ...base, employee: seat, evidence: "declared", runtime: o.runtime, files: files.get(seat) ?? [] });
  const seatVoices = new Set(o.seats.flatMap((s) => s.voices.map((v) => v.slug)));
  const offered = new Set(o.voices.map((v) => v.slug));
  const fitted = new Set(o.seats.flatMap((s) => (s.fit?.kind === "library" ? [s.fit.slug] : [])));
  for (const clone of clonesUsed(o.projectDir)) {
    const source = seatVoices.has(clone) ? "seat" : offered.has(clone) ? "request" : fitted.has(clone) ? "seat-fit" : "own-choice";
    o.emit("x_clone_credited", { ...base, clone, source, evidence: "declared", runtime: o.runtime });
  }
  // A card written for a seat with no clone stays in the run; the demand it
  // answered is recorded as a gap in the library, so a repeated one can become a real clone.
  const recordGap = o.recordGap ?? recordCloneGap;
  for (const c of clonesCreated(o.projectDir)) {
    const seat = o.seats.find((s) => s.slug === c.seat);
    if (!seat || !fs.existsSync(c.file)) continue;
    const demand = seat.fit?.demand ?? seat.role;
    recordGap({ source: "business", seat: `${o.slug}/${seat.slug}`, demand, card: c.file, ...(c.slug ? { slug: c.slug } : {}), project_id: o.projectId });
    o.emit("x_clone_created", { ...base, employee: seat.slug, card: c.file, ...(c.slug ? { clone: c.slug } : {}), evidence: "declared", runtime: o.runtime });
  }
  return played;
}

/** The pinned seat voices, and the assigned ones this request makes most relevant. */
export function listedSeatVoices(seats: Seat[], query: string, rank: (query: string, slugs: string[]) => string[]): Set<string> {
  const listed = new Set<string>();
  const assigned: string[] = [];
  for (const s of seats) for (const v of s.voices) {
    if (v.pinned) listed.add(v.slug);
    else if (!assigned.includes(v.slug)) assigned.push(v.slug);
  }
  if (assigned.length <= SEAT_VOICES_LISTED) { for (const a of assigned) listed.add(a); return listed; }
  let ranked: string[] = [];
  try { ranked = rank(query, assigned); } catch { ranked = []; }
  for (const a of ranked.slice(0, SEAT_VOICES_LISTED)) listed.add(a);
  return listed;
}

/** The given clones in order of relevance to the query (the library's BM25, restricted to them). */
function rankAmong(query: string, slugs: string[], cwd: string): string[] {
  return findCloneForTask(query, { limit: slugs.length, cwd, only: slugs })
    .filter((h) => (h.coverage.matched ?? 0) > 0).map((h) => h.slug);
}

/** Everything a run needs, written to the run folder: the brief, the squad
 *  cards and the prompt. Shared by the run, the scaffold-only path and the
 *  Gauntlet producer, so the three hand the worker the same map. It also
 *  clears the previous participation.json, so a stale file never credits this run. */
export function prepareBusinessSolo(args: BusinessSoloArgs): PreparedSolo {
  const cloneLookup = args.cloneLookup ?? defaultCloneLookup(args.projectDir);
  const squadDirOf = args.squadDirOf ?? ((q: string) => resolveEntityDir("squads", q, args.projectDir));
  let displayNames = new Map<string, string>();
  const names = args.cloneNames ?? (() => cloneNamesOf(loadCloneRegistry({ cwd: args.projectDir }) as Record<string, any>));
  try { displayNames = new Map(names().map((c) => [c.slug, c.name])); } catch { /* names are a courtesy */ }
  let seats = readSeats(args.bizDir, cloneLookup, (slug) => displayNames.get(slug));
  const memory = args.memoryDirs ? { dirs: args.memoryDirs, newer: null } : businessMemory(args.slug, args.bizDir, args.projectRoot);
  fs.mkdirSync(workDir(args.outputsRoot), { recursive: true });
  try { fs.rmSync(participationFile(args.projectDir), { force: true }); } catch { /* best effort */ }
  let briefFile = args.briefFile;
  if (!briefFile) {
    briefFile = path.join(args.projectDir, "brief.md");
    fs.writeFileSync(briefFile, args.brief.trim() + "\n");
  }
  // Cards only for what this run is likely to use; the seats' closed sets are named.
  const squads = cardedSquads(args);
  const squadCards = writeSquadCards(path.join(args.projectDir, "cards"), squads, squadDirOf, args.squadEnvProblems);
  const authorized = authorizedSquads(seats, Object.keys(squadCards));
  const briefText = (() => { try { return fs.readFileSync(briefFile, "utf8"); } catch { return args.brief; } })();
  let voices: RequestVoice[] = [];
  let missingVoices: string[] = [];
  let unsettledVoices: Pick<VoiceSelection, "ambiguous" | "overflow"> = { ambiguous: [], overflow: [] };
  const context = businessContext(args.bizDir);
  const search = args.voiceSearch ?? ((q: string, gateQuery?: string) => findCloneForTask(q, { limit: 6, cwd: args.projectDir, gateQuery }));
  let asked = false;
  try {
    // With a TypeSafe key (and routing.jev on), the Jev picks among the candidates before the lexical search.
    const rerank = args.voiceRerank === undefined
      ? (jevEnabled({ cwd: args.projectDir }) ? jevVoiceRerank(loadCloneRegistry({ cwd: args.projectDir }) as Record<string, any>, { cwd: args.projectDir }) : undefined)
      : (args.voiceRerank ?? undefined);
    const sel = requestVoices(briefText, seats, cloneLookup, names(), search, 3, { suggested: args.suggestedClones, extraQuery: context, ...(rerank ? { rerank } : {}) });
    ({ voices, missing: missingVoices } = sel);
    unsettledVoices = { ambiguous: sel.ambiguous, overflow: sel.overflow };
    asked = sel.how === "asked";
  } catch { voices = []; } // a library that cannot be read leaves the seats' own voices
  // The voices the request names lead: a seat with no clone searches only when the request names none.
  if (!asked) seats = seatFits(seats, briefText, context, search, cloneLookup, args.outputsRoot);
  const seatVoicesListed = listedSeatVoices(seats, voiceQuery(briefText, context), args.seatVoiceRank ?? ((q, slugs) => rankAmong(q, slugs, args.projectDir)));
  const inputs = briefInputPaths(briefText, args.projectRoot);
  const userWords = requestFile(briefText, { baseDirs: [args.projectRoot], briefFile });
  const userWordsDir = userWords ? path.dirname(userWords) : null;
  const prompt = buildSoloPrompt({ ...args, briefFile }, seats, memory.dirs, squadCards, voices, {
    memoryNewer: memory.newer, inputs, missingVoices, authorizedSquads: authorized, unsettledVoices, seatVoicesListed,
    altitude: briefAltitude({ cwd: args.projectRoot }), requestFile: userWords, promisedFiles: promisedFilesOf(args.bizDir),
    seatLessons: seatLessonsSection(args.slug, seats.map((s) => s.slug)), criteria: doneWhenCriteria(briefText),
  }) + "\n\n" + scopeGuard();
  fs.writeFileSync(path.join(args.projectDir, "solo-prompt.md"), prompt);
  // What the worker may touch: the run, the business, its voices, the squads
  // on its cards and those its seats may use, its memory, the folder of the
  // brief and the inputs the brief names.
  const dirs = [args.projectDir, args.outputsRoot, args.bizDir, ...memory.dirs, path.dirname(briefFile)];
  for (const s of seats) for (const v of s.voices) if (v.dir) dirs.push(v.dir);
  for (const s of seats) if (s.fit?.kind === "library") dirs.push(s.fit.dir);
  for (const v of voices) dirs.push(v.dir);
  for (const q of [...Object.keys(squadCards), ...authorized]) {
    const d = squadDirOf(q);
    if (fs.existsSync(d)) dirs.push(d);
  }
  dirs.push(...inputs.map(inputFolder));
  if (userWordsDir) dirs.push(userWordsDir);
  const workspace = runFolderOf(args.projectDir, args.projectRoot) ?? undefined;
  // Who is on the team, for whoever follows the run; the worker names the seat it works as.
  if (workspace) writeTeam(workspace, seatRoster(seats));
  // The packages and Python of the carded squads, reached through variables on
  // the worker's run (squad-env.ts squadRunEnv).
  const env = squadRunEnv(Object.keys(squadCards));
  return {
    prompt, briefFile, seats, voices, squadCards,
    launch: {
      cwd: args.projectRoot, addDirs: uniquePaths(dirs),
      appendSystemPrompt: soloDirective(args.rulesDirective), ...(workspace ? { workspace } : {}),
      ...(Object.keys(env).length ? { env } : {}),
    },
  };
}

/** Run the business as one agent, then read which seats it declares it played. */
export function runBusinessSolo(args: BusinessSoloArgs): BusinessSoloResult {
  const emit = args.emit ?? (() => {});
  const prep = prepareBusinessSolo(args);

  emit("x_business_solo_started", {
    trace_id: args.projectId, project_id: args.projectId, business_slug: args.slug, runtime: args.runtime,
    seats: prep.seats.length, prompt_chars: prep.prompt.length, squad_cards: Object.keys(prep.squadCards), voices: prep.voices.map((v) => v.slug), brief_file: prep.briefFile,
  });

  const run = args.runWithCascadeImpl ?? runWithCascade;
  const res = run({
    dispatchRole: "solo",
    runtime: args.runtime,
    prompt: prep.prompt,
    ...prep.launch,
    maxBudgetUsd: args.maxBudgetUsd,
    timeoutMs: args.timeoutMs,
    yolo: args.yolo ?? true,
    brief: args.brief, projectRoot: args.projectRoot, outputsRoot: args.outputsRoot,
    taskHint: `business solo · ${args.slug}`,
    label: args.slug,
    projectId: args.projectId,
    ...(args.ledgerRunId ? { ledger: { runId: args.ledgerRunId, watchDir: args.outputsRoot } } : {}),
  });
  // The last seat it worked as is done: it does not look busy while the engine verifies and delivers.
  endSeat(prep.launch.workspace);

  const finalRuntime = res.finalRuntime ?? args.runtime;
  const played = creditSoloRun({ emit, projectId: args.projectId, projectDir: args.projectDir, slug: args.slug, runtime: finalRuntime, seats: prep.seats, voices: prep.voices });
  if (res.ok) {
    emit("agent_executed", {
      trace_id: args.projectId, project_id: args.projectId, business_slug: args.slug, mode: "business-solo",
      runtime: finalRuntime, session_id: res.sessionId, cost_usd: res.costUsd, duration_ms: res.durationMs,
    });
  }

  return {
    ok: res.ok, sessionId: res.sessionId, costUsd: res.costUsd, durationMs: res.durationMs,
    exitCode: res.exitCode, error: res.error, stderr: res.stderr, finalRuntime, seatsPlayed: played,
    summaryFile: summaryFileOf(args.outputsRoot), claimsFile: claimsFileOf(args.outputsRoot), briefFile: prep.briefFile,
    launch: prep.launch,
  };
}
