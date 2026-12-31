/**
 * data-loader.ts — scope-aware data access for Nirvana Glance.
 *
 * Most reads are derived from the scope-aware paths.js + scope.ts, and the
 * visualizer writes nothing outside the OS temp dir on its own. The org-chart
 * card editor (updateEmployeePosition / createEmployeeBelow, below) is the
 * one deliberate exception: real writes to a business's employees/*.md and
 * org-chart.yaml, gated one layer up by server.ts's --allow-actions check.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import yaml from "yaml";
import { paths } from "../../../_shared/lib/bun-helpers.ts";
import { resolveScope, enumerate } from "../../../_shared/lib/scope.ts";
import { entryFolder, isOutside } from "../../../_shared/lib/library-links.js";
import { readFrontmatter } from "../../../_shared/lib/frontmatter-edit.ts";
import * as orgChartEditor from "./org-chart-editor.ts";
import * as employeeFrontmatterEditor from "./employee-frontmatter-editor.ts";
import { findRunSessions } from "../run-session.ts";
import { parseAuditLine } from "../../../_shared/lib/cloudevents.js";
import { provenanceOf } from "../../../_shared/lib/audit-provenance.js";
import { cloneRegistryPath, loadCloneRegistry } from "../../../_shared/lib/clone-resolver.ts";
import { isFolderName } from "../../../_shared/lib/run-id.ts";

// Neutral skills-tree root. Resolves to ~/.nirvana/skills when present so the
// tree survives ~/.claude removal; falls back to the legacy ~/.claude/skills.
const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));

// Lazy state-db handle. SQLite-backed; falls back to empty when unavailable.
let _stateDb: any = null;
function getStateDb() {
  if (_stateDb !== null) return _stateDb;
  try {
    const sdb = require(path.join(SKILLS_ROOT, "_shared", "lib", "state-db.js"));
    const scope = resolveScope();
    const handle = sdb.openDb(scope.projectRoot);
    _stateDb = handle.available ? { sdb, handle } : false;
  } catch { _stateDb = false; }
  return _stateDb;
}

export interface ScopeSnapshot {
  mode: "global" | "project" | "merge";
  projectRoot: string | null;
  squadDirs: string[];
  businessDirs: string[];
  mindCloneDirs: string[];
  globalInclude: string[] | null;
  globalExclude: string[];
  registries: {
    squads: string;
    businesses: string;
  };
  state: {
    squads: string;
  };
  logs: {
    harness: string;
    maestro: string;
  };
}

export function getScope(): ScopeSnapshot {
  const scope = resolveScope();
  return {
    mode: scope.mode,
    projectRoot: scope.projectRoot,
    squadDirs: scope.squadDirs,
    businessDirs: scope.businessDirs,
    mindCloneDirs: scope.mindCloneDirs,
    globalInclude: scope.globalInclude ? [...scope.globalInclude] : null,
    globalExclude: [...scope.globalExclude],
    registries: {
      squads: paths.SQUADS_REGISTRY_PATH,
      businesses: paths.BUSINESSES_REGISTRY_PATH,
    },
    state: {
      squads: paths.SQUADS_STATE_DIR,
    },
    logs: {
      harness: paths.HARNESS_LOGS_DIR,
      maestro: paths.MAESTRO_LOGS_DIR,
    },
  };
}

/** What a listing says of an item reached by a link, and that it is kept outside the computer's library when it is. */
const linkOf = (item: { dir: string; link?: string }, library: string): { linked?: true; outside?: true } =>
  item.link ? { linked: true, ...(isOutside(item.dir, library) ? { outside: true as const } : {}) } : {};

function readJson<T = any>(p: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fallback; }
}

/** The start of a description, for a listing: the whole one is the entry's own detail. */
const LISTED_DESCRIPTION = 400;
const listed = (text: unknown): { description?: string } => {
  const said = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return said ? { description: said.length > LISTED_DESCRIPTION ? `${said.slice(0, LISTED_DESCRIPTION)}…` : said } : {};
};

export function listSquads() {
  const scope = resolveScope();
  const entries = enumerate(scope, "squads").filter(e => !e.overridden);
  const reg = readJson<any>(paths.SQUADS_REGISTRY_PATH, { squads: {} });
  return entries.map(e => {
    const meta = reg.squads?.[e.slug] ?? {};
    return {
      slug: e.slug,
      source: e.source,
      ...linkOf(e, paths.SQUADS_DIR),
      dir: e.dir,
      version: meta.version ?? "?",
      protocol: meta.protocol ?? "?",
      capabilities: meta.capabilities ?? [],
      domains: meta.domains ?? [],
      manifest_path: meta.manifest_path ?? path.join(e.dir, "squad.yaml"),
      manifest_hash: meta.manifest_hash ?? null,
      ...listed(meta.description),
    };
  }).sort((a, b) => a.slug.localeCompare(b.slug));
}

// A README is the entry's own document, read whole up to this size: a reader
// shows it, so cutting it at a preview's length showed half a page.
const README_MAX_CHARS = 64 * 1024;
function readReadme(dir: string): string | null {
  const file = path.join(dir, "README.md");
  try { return fs.readFileSync(file, "utf8").slice(0, README_MAX_CHARS); } catch { return null; }
}

// Every file of an entry, as paths relative to its folder and sizes: what is
// there to open. Hidden files and folders stay out; the list stops at
// ENTRY_FILES_MAX so a folder someone filled with exports cannot swell a reply.
const ENTRY_FILES_MAX = 500;
function listEntryFiles(dir: string): Array<{ path: string; bytes: number }> {
  const out: Array<{ path: string; bytes: number }> = [];
  const walk = (folder: string, prefix: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= ENTRY_FILES_MAX || entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) {
        try { out.push({ path: rel, bytes: fs.statSync(abs).size }); } catch { /* gone meanwhile */ }
      }
    }
  };
  walk(dir, "");
  return out;
}

export function getSquadDetail(slug: string) {
  const scope = resolveScope();
  const match = enumerate(scope, "squads").find(e => e.slug === slug && !e.overridden);
  if (!match) return null;
  const reg = readJson<any>(paths.SQUADS_REGISTRY_PATH, { squads: {} });
  const meta = reg.squads?.[slug] ?? {};
  const manifestPath = meta.manifest_path ?? path.join(match.dir, "squad.yaml");
  const manifestRaw = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : null;

  // Activation state (per scope-aware STATE_DIR)
  const stateFile = path.join(paths.SQUADS_STATE_DIR, slug, "activated.json");
  const state = fs.existsSync(stateFile) ? readJson<any>(stateFile, null) : null;

  const readme = readReadme(match.dir);

  // Agents/tasks/workflows file lists (just names, not contents)
  const ls = (sub: string) => {
    const dir = path.join(match.dir, sub);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => !f.startsWith(".")).sort();
  };

  return {
    slug,
    source: match.source,
    ...linkOf(match, paths.SQUADS_DIR),
    dir: match.dir,
    meta: {
      version: meta.version ?? "?",
      protocol: meta.protocol ?? "?",
      domains: meta.domains ?? [],
      capabilities: meta.capabilities ?? [],
      manifest_hash: meta.manifest_hash,
    },
    manifest_path: manifestPath,
    manifest_raw: manifestRaw,
    readme,
    files: {
      agents: ls("agents"),
      tasks: ls("tasks"),
      workflows: ls("workflows"),
      checklists: ls("checklists"),
    },
    activation_state: state,
  };
}

export function listBusinesses() {
  const scope = resolveScope();
  const entries = enumerate(scope, "businesses").filter(e => !e.overridden);
  const reg = readJson<any>(paths.BUSINESSES_REGISTRY_PATH, { businesses: {} });
  return entries.map(e => {
    const meta = reg.businesses?.[e.slug] ?? {};
    return {
      slug: e.slug,
      source: e.source,
      ...linkOf(e, paths.BUSINESSES_DIR),
      dir: e.dir,
      version: meta.version ?? "?",
      domains: meta.domains ?? [],
      employee_count: meta.employee_count ?? 0,
      business_type: meta.business_type ?? "?",
      manifest_path: meta.manifest_path ?? path.join(e.dir, "business.yaml"),
      ...listed(meta.description),
    };
  }).sort((a, b) => a.slug.localeCompare(b.slug));
}

export function getBusinessDetail(slug: string) {
  const scope = resolveScope();
  const match = enumerate(scope, "businesses").find(e => e.slug === slug && !e.overridden);
  if (!match) return null;
  const reg = readJson<any>(paths.BUSINESSES_REGISTRY_PATH, { businesses: {} });
  const meta = reg.businesses?.[slug] ?? {};
  const manifestPath = meta.manifest_path ?? path.join(match.dir, "business.yaml");
  const manifestRaw = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, "utf8") : null;

  const orgChartPath = path.join(match.dir, "org-chart.yaml");
  const orgChartRaw = fs.existsSync(orgChartPath) ? fs.readFileSync(orgChartPath, "utf8") : null;

  const routingPath = path.join(match.dir, "routing.yaml");
  const routingRaw = fs.existsSync(routingPath) ? fs.readFileSync(routingPath, "utf8") : null;

  const memoryPath = path.join(match.dir, "memory", "permanent.md");
  const memoryPreview = fs.existsSync(memoryPath)
    ? fs.readFileSync(memoryPath, "utf8").slice(0, 4096)
    : null;

  const employeesDir = path.join(match.dir, "employees");
  const employees = fs.existsSync(employeesDir)
    ? fs.readdirSync(employeesDir).filter(f => f.endsWith(".md")).map(f => f.replace(/\.md$/, "")).sort()
    : [];

  // Full employee markdown (frontmatter + body), keyed by slug — the org
  // chart renderer (org-chart-renderer.js) reads role/description/dna/
  // squads_authorized out of each employee's own frontmatter. org_chart_raw
  // alone only carries the reports-to/manages edges, not who anyone is.
  const employeesMd: Record<string, string> = {};
  for (const slug2 of employees) {
    const p = path.join(employeesDir, `${slug2}.md`);
    try { employeesMd[slug2] = fs.readFileSync(p, "utf8"); } catch { /* skip unreadable */ }
  }

  return {
    slug,
    source: match.source,
    ...linkOf(match, paths.BUSINESSES_DIR),
    dir: match.dir,
    meta,
    manifest_path: manifestPath,
    manifest_raw: manifestRaw,
    org_chart_raw: orgChartRaw,
    routing_raw: routingRaw,
    memory_preview: memoryPreview,
    readme: readReadme(match.dir),
    files: listEntryFiles(match.dir),
    employees,
    employees_md: employeesMd,
  };
}

// ──────────────────── Org-chart card editing (Glance actions) ────────────────────
// Edit an existing position or add a new one below it, from the org-chart tab.
// Two files move together: the employee's own .md frontmatter (identity/description/
// DNA/squads, plus a reports_to mirror) and the business's org-chart.yaml (the real
// hierarchy edges) — org-chart-editor.ts does the line-surgical org-chart.yaml part,
// employee-frontmatter-editor.ts the frontmatter part. Both preserve every byte they
// don't need to touch; see those files' header comments for why that matters here.

function resolveBusinessDir(slug: string): string {
  const biz = listBusinesses().find(b => b.slug === slug);
  if (!biz) throw new Error(`business "${slug}" not found`);
  return biz.dir;
}

function slugify(s: string): string {
  return String(s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // strip accents (á -> a + combining acute)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** This business's employee-slug prefix (e.g. "ac" for ac-bookkeeping-coord),
 *  taken from whichever prefix the majority of existing employees share —
 *  a fresh business with zero employees has nothing to derive from, so
 *  callers get "" (no prefix) rather than a guess. */
function employeeSlugPrefix(employeeSlugs: string[]): string {
  const counts = new Map<string, number>();
  for (const s of employeeSlugs) {
    const m = /^([a-z0-9]{2,5})-/.exec(s);
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  let best = "", bestCount = 0;
  for (const [prefix, count] of counts) if (count > bestCount) { best = prefix; bestCount = count; }
  return best;
}

function uniqueEmployeeSlug(businessDir: string, base: string): string {
  const employeesDir = path.join(businessDir, "employees");
  const existing = new Set(
    fs.existsSync(employeesDir) ? fs.readdirSync(employeesDir).filter(f => f.endsWith(".md")).map(f => f.replace(/\.md$/, "")) : []
  );
  if (!existing.has(base)) return base;
  for (let i = 2; ; i++) { const c = `${base}-${i}`; if (!existing.has(c)) return c; }
}

function chartUsesSupportedShape(orgChartRaw: string): boolean {
  return /^chart:\s*$/m.test(orgChartRaw);
}

/** Employee's current parent per org-chart.yaml (not the frontmatter mirror,
 *  which can drift) — null for the root. */
function currentParentOf(chartRaw: string, employeeSlug: string): string | null {
  const parsed = yaml.parse(chartRaw) || {};
  const entry = (parsed.chart || []).find((e: any) => e.employee === employeeSlug);
  return entry?.reports?.[0] ?? null;
}

export interface EmployeeEditPatch {
  role?: string;
  description?: string;
  reportsTo?: string;
  assignedMindClones?: string[];
  squadsAuthorized?: string[];
}

/** Validates DNA/squad references against the real registries; throws
 *  listing exactly which slugs don't resolve, so a typo is rejected
 *  loudly instead of silently written into a business's org chart. */
function validateReferences(patch: EmployeeEditPatch) {
  if (patch.assignedMindClones?.length) {
    const clones = listMindClones();
    const bad = patch.assignedMindClones.filter(ref => {
      const bareSlug = ref.split("/").pop();
      return !clones.some(mc => ref === `${mc.category}/${mc.slug}` || bareSlug === mc.slug);
    });
    if (bad.length) throw new Error(`unknown mind-clone(s): ${bad.join(", ")}`);
  }
  if (patch.squadsAuthorized?.length) {
    const squads = listSquads();
    const bad = patch.squadsAuthorized.filter(ref => !squads.some(sq => sq.slug === ref));
    if (bad.length) throw new Error(`unknown squad(s): ${bad.join(", ")}`);
  }
}

/** Edits one employee's card: frontmatter fields, and — when reportsTo names
 *  a different manager — a real reparent in org-chart.yaml (cycle-checked). */
export function updateEmployeePosition(businessSlug: string, employeeSlug: string, patch: EmployeeEditPatch): { ok: true } {
  const bizDir = resolveBusinessDir(businessSlug);
  const empPath = path.join(bizDir, "employees", `${employeeSlug}.md`);
  if (!fs.existsSync(empPath)) throw new Error(`employee "${employeeSlug}" not found in ${businessSlug}`);
  validateReferences(patch);

  const orgChartPath = path.join(bizDir, "org-chart.yaml");
  const orgChartRaw = fs.existsSync(orgChartPath) ? fs.readFileSync(orgChartPath, "utf8") : "";

  const fmPatch: employeeFrontmatterEditor.EmployeePatch = {
    role: patch.role, description: patch.description,
    assignedMindClones: patch.assignedMindClones, squadsAuthorized: patch.squadsAuthorized,
  };

  if (patch.reportsTo !== undefined) {
    if (!chartUsesSupportedShape(orgChartRaw)) {
      throw new Error("this business's org-chart.yaml uses a legacy format Glance can't reparent yet — edit reports_to by hand");
    }
    const oldParent = currentParentOf(orgChartRaw, employeeSlug);
    if (patch.reportsTo !== oldParent) {
      const employees = fs.readdirSync(path.join(bizDir, "employees")).map(f => f.replace(/\.md$/, ""));
      if (!employees.includes(patch.reportsTo)) throw new Error(`"${patch.reportsTo}" is not an employee of ${businessSlug}`);
      if (orgChartEditor.wouldCreateCycle(orgChartRaw, yaml.parse, employeeSlug, patch.reportsTo)) {
        throw new Error(`moving "${employeeSlug}" under "${patch.reportsTo}" would create a reporting cycle`);
      }
      const newChartRaw = orgChartEditor.reparentEmployee(orgChartRaw, employeeSlug, oldParent, patch.reportsTo);
      fs.writeFileSync(orgChartPath, newChartRaw, "utf8");
      fmPatch.reportsTo = patch.reportsTo;
    }
  }

  const empRaw = fs.readFileSync(empPath, "utf8");
  const newEmpRaw = employeeFrontmatterEditor.applyEmployeePatch(empRaw, fmPatch);
  if (newEmpRaw !== empRaw) fs.writeFileSync(empPath, newEmpRaw, "utf8");
  return { ok: true };
}

export interface NewEmployeeInput {
  role: string;
  description?: string;
  reportsTo: string;
}

/** Creates a new employee reporting to `reportsTo`: a minimal-but-valid .md
 *  skeleton plus a real chart:[] entry + parent direct_reports link. Not a
 *  substitute for the businesses skill's full creation pipeline (no
 *  acceptance criteria, no DNA assignment) — a deliberately small seed the
 *  owner can flesh out afterward, either by hand or via that skill. */
export function createEmployeeBelow(businessSlug: string, input: NewEmployeeInput): { ok: true; slug: string } {
  const bizDir = resolveBusinessDir(businessSlug);
  const employeesDir = path.join(bizDir, "employees");
  const existingSlugs = fs.existsSync(employeesDir)
    ? fs.readdirSync(employeesDir).filter(f => f.endsWith(".md")).map(f => f.replace(/\.md$/, ""))
    : [];
  if (!existingSlugs.includes(input.reportsTo)) throw new Error(`"${input.reportsTo}" is not an employee of ${businessSlug}`);

  const orgChartPath = path.join(bizDir, "org-chart.yaml");
  const orgChartRaw = fs.existsSync(orgChartPath) ? fs.readFileSync(orgChartPath, "utf8") : "";
  if (!chartUsesSupportedShape(orgChartRaw)) {
    throw new Error("this business's org-chart.yaml uses a legacy format Glance can't extend yet — add the employee by hand");
  }

  const prefix = employeeSlugPrefix(existingSlugs);
  const base = [prefix, slugify(input.role)].filter(Boolean).join("-") || "new-employee";
  const slug = uniqueEmployeeSlug(bizDir, base);
  const description = input.description?.trim() || `${input.role} at ${businessSlug}.`;

  const skeleton = [
    "---",
    `name: ${slug}`,
    `role: ${slugify(input.role).replace(/-/g, "_")}`,
    `description: "${description.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
    `reports_to: ${input.reportsTo}`,
    "manages: []",
    "authority_level: tier-3",
    // No `effort:` and no `model:`. A seat that declares neither is dispatched
    // without either, so the runtime uses the model and effort the USER has
    // configured. Stamping `effort: medium` into every new employee was the
    // engine deciding that for them.
    "operation_mode: zero_human",
    "---",
    "",
    `# ${input.role}`,
    "",
    "## Role",
    "",
    `Adicionado via Glance. ${description}`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(employeesDir, `${slug}.md`), skeleton, "utf8");

  let newChartRaw = orgChartEditor.appendChartEntry(orgChartRaw, slug, input.reportsTo);
  newChartRaw = orgChartEditor.addDirectReport(newChartRaw, input.reportsTo, slug);
  fs.writeFileSync(orgChartPath, newChartRaw, "utf8");

  return { ok: true, slug };
}

// ──────────────────────── Runs (audit-derived) ────────────────────────
// A "run" is a group of audit events sharing the same trace_id. Unlike
// listProjects() (which scans MAESTRO_LOGS_DIR for orchestrator metadata),
// buildRuns() works for ANY agent that emits audit events — Claude Code,
// Codex, Antigravity, the auto-emit hook, anything. This is what powers
// the Projects/Runs tab in Glance with paperclip-style command-center UX.

/** Event names that say only "an agent was running" — which the run's status
 *  already says. The hook fires one `tool_invoked` and one `bash_completed` per
 *  tool call, and the ledger renews a lease on a timer; measured on 2026-08-28,
 *  those four names were 4702 of 5250 events in ~/.harness-logs and 323 of 1940
 *  in the project's log. Counting them made a run that did one thing and a run
 *  that did fifty look equally busy.
 *
 *  Deliberately a DENY list, not an allow list: a new event name is signal until
 *  someone measures that it is not, so a future emitter is never silently
 *  dropped from the count. The events stay in the log — they have other readers
 *  (the swimlane, the fabrication detector, cost). Only the count changes. */
const NOISE_EVENTS = new Set([
  "tool_invoked",
  "bash_completed",
  "x_ledger_lease_renewed",
  "x_ledger_progress_ping",
]);

interface Run {
  trace_id: string;
  project_id: string | null;
  cwd: string | null;
  brief: string | null;             // first brief_received excerpt
  business_slug: string | null;
  squad_name: string | null;
  target: string | null;            // "<kind>:<slug>" of what the run was dispatched to
  outputs_dir: string | null;       // where the dispatched target was told to write
  status: "running" | "delivered" | "gate_failed" | "unknown";
  started_at: string;               // ISO of first event
  last_event_at: string;             // ISO of last event
  event_count: number;              // every event on the trace
  noise_event_count: number;        // the NOISE_EVENTS share of event_count
  signal_event_count: number;       // event_count - noise_event_count
  artifact_paths: string[];          // unique artifacts touched
  events: any[];                    // full timeline (truncated to last 200)
  suspicious: boolean;              // fabrication detector verdict
  suspicion_score: number;
  suspicion_evidence: string[];
  hosts: string[];                  // distinct hosts seen (for UI hint)
  resumable: boolean;               // session.json exists with session_id → nrv revise
  session_id: string | null;        // runtime conversation id (for --resume)
  session_runtime: string | null;   // runtime that runs the session
}

// Locates a run's session.json the way revise.ts does (lib/run-session.ts: a
// business, a squad or agent-x) and returns the continuation metadata.
// resumable=false when there is no session_id, or when the run holds several
// workers' sessions (a route of several squads), which revise refuses.
function findRunSession(pid: string): { resumable: boolean; session_id: string | null; runtime: string | null } {
  const none = { resumable: false, session_id: null, runtime: null };
  if (!pid) return none;
  const roots = [
    path.join(process.cwd(), "outputs", pid),
    path.join(os.homedir(), ".nirvana/outputs", pid),
    path.join(process.cwd(), ".nirvana/outputs", pid),
    path.join(os.homedir(), pid),
  ];
  for (const root of roots) {
    const found = findRunSessions(root);
    if (!found.length) continue;
    if (found.length > 1) return none;
    try {
      const s = JSON.parse(fs.readFileSync(found[0].file, "utf8"));
      return { resumable: !!s.session_id, session_id: s.session_id ?? null, runtime: s.runtime ?? null };
    } catch { return none; /* unreadable json */ }
  }
  return none;
}

export function buildRuns(opts: { since?: string; limit?: number; days?: number } = {}): { runs: Run[]; total: number } {
  // Lazy require to avoid circular import chain at startup.
  let detectFabrication: any;
  try { detectFabrication = require("../../../_shared/lib/audit-fabrication.ts").detectFabrication; }
  catch { detectFabrication = (_: any) => ({ suspicious: false, score: 0, evidence: [] }); }

  const { harnessLogsDir } = require(path.join(SKILLS_ROOT, "_shared", "lib", "log-paths.ts"));
  const HARNESS_LOGS_ROOT = harnessLogsDir();
  // No logs root ⇒ undetermined, not zero runs. See listProjects above.
  if (!fs.existsSync(HARNESS_LOGS_ROOT)) return { runs: null, total: null };

  // Walk last N days of audit logs (default 7)
  const days = opts.days ?? 7;
  const cutoffMs = Date.now() - days * 86_400_000;
  const dirs = fs.readdirSync(HARNESS_LOGS_ROOT)
    .filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n))
    .filter(n => new Date(n + "T00:00:00Z").getTime() >= cutoffMs)
    .sort();

  const runs = new Map<string, Run>();

  // One run writes its audit to up to FOUR files: the orchestrator's daily log,
  // one per dispatched target under its outputs tree, and the global fallback.
  // Reading a subset is how a reader concludes a healthy run never dispatched —
  // measured 2026-09-04, when a viewer looking only here saw gate_passed with no
  // dispatch anywhere and was one sentence from reporting fraud. `validate-chain`
  // disagreed, and the disagreement is what saved it. The cockpit reads them all.
  // Two guards, both learned from breaking the tests that caught them:
  //
  //  - A caller that PINNED a log root (HARNESS_LOGS_DIR) means "read this, not
  //    the world". Without this, a fixture with its own root went wandering
  //    through the machine's real projects and reported the owner's runs.
  //  - An absent root is UNDETERMINED, not zero, and that distinction has its
  //    own test. Widening the search would have answered "zero runs" for a
  //    question whose honest answer is "I cannot tell".
  const perTargetLogs: string[] = [];
  const rootIsPinned = !!process.env.HARNESS_LOGS_DIR;
  try {
    for (const projRoot of (rootIsPinned || !fs.existsSync(HARNESS_LOGS_ROOT) ? [] : listProjectRootsForAudit())) {
      // The project's own daily log: where the orchestrator's phases land when
      // the run happened inside a project. Missing it is why a chain run showed
      // no seats here while its files sat on disk.
      const projLogRoot = path.join(projRoot, ".nirvana", "logs", "harness");
      try {
        for (const d of fs.readdirSync(projLogRoot)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
          const f = path.join(projLogRoot, d, "audit.jsonl");
          if (fs.existsSync(f)) perTargetLogs.push(f);
        }
      } catch { /* no project log yet */ }

      const outs = path.join(projRoot, "outputs");
      if (!fs.existsSync(outs)) continue;
      const stack = [outs];
      while (stack.length) {
        const dir = stack.pop()!;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) { if (stack.length < 512) stack.push(full); }
          else if (e.name === "audit.jsonl") perTargetLogs.push(full);
        }
      }
    }
  } catch { /* a project tree we cannot walk contributes nothing, not an error */ }

  for (const d of [...dirs, ...perTargetLogs]) {
    const f = perTargetLogs.includes(d) ? d : path.join(HARNESS_LOGS_ROOT, d, "audit.jsonl");
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      let ev: any;
      // Both forms: a CloudEvents envelope comes back flat, a legacy line
      // comes back by identity. See _shared/lib/cloudevents.js.
      try { ev = parseAuditLine(line); } catch { continue; }
      // Who wrote it, on the run view as on the tail. Without this the cockpit
      // shows a typed dispatch and an emitted one identically.
      try { ev._provenance = provenanceOf(JSON.parse(line)); } catch { ev._provenance = "unsigned"; }
      const tid = ev.trace_id || "no-trace";
      if (opts.since && ev.ts < opts.since) continue;

      let r = runs.get(tid);
      if (!r) {
        r = {
          trace_id: tid,
          project_id: ev.project_id || null,
          cwd: ev.cwd || null,
          brief: null,
          business_slug: null,
          squad_name: null,
          target: null,
          outputs_dir: null,
          status: "unknown",
          started_at: ev.ts,
          last_event_at: ev.ts,
          event_count: 0,
          noise_event_count: 0,
          signal_event_count: 0,
          artifact_paths: [],
          events: [],
          suspicious: false,
          suspicion_score: 0,
          suspicion_evidence: [],
          hosts: [],
          resumable: false,
          session_id: null,
          session_runtime: null,
        };
        runs.set(tid, r);
      }
      // Take the session_id straight from the agent_executed event (cheaper than a
      // disk stat; findRunSession below covers the fallback and resumability).
      if (ev.session_id && !r.session_id) { r.session_id = ev.session_id; r.session_runtime = ev.runtime || r.session_runtime; }
      // Track distinct hosts (for fabrication detector + UI hint)
      if (ev.host && !r.hosts.includes(ev.host)) r.hosts.push(ev.host);
      r.event_count++;
      if (NOISE_EVENTS.has(ev.event)) r.noise_event_count++;
      else r.signal_event_count++;
      if (ev.ts < r.started_at) r.started_at = ev.ts;
      if (ev.ts > r.last_event_at) r.last_event_at = ev.ts;
      if (!r.project_id && ev.project_id) r.project_id = ev.project_id;
      if (!r.cwd && ev.cwd) r.cwd = ev.cwd;
      const evBiz = ev.business_slug ?? (ev as any).business; // agentic alias (E3)
      const evSquad = ev.squad_name ?? (ev as any).squad;
      if (!r.business_slug && evBiz) r.business_slug = evBiz;
      if (!r.squad_name && evSquad) r.squad_name = evSquad;
      // Capture brief from the first event that carries one. `brief_excerpt` is
      // the bounded field every emitter writes today (see brief-excerpt.ts);
      // `brief` is the router CLI's old unbounded one, still in logs on disk.
      // dispatch_squad / dispatch_agent_x carry it too, so a run whose
      // brief_received landed elsewhere still shows what it was asked to do.
      if (!r.brief) {
        r.brief = ev.brief_excerpt || ev.brief || ev.user_input || ev.payload?.brief || null;
      }
      // What the run was dispatched TO. Only ever read from the dispatch events
      // — the ones whose whole purpose is to record the decision. Nothing is
      // inferred: a run with no dispatch event keeps `target: null`, which the
      // view renders as `—` (views/absence.js).
      if (!r.target) {
        if (ev.event === "dispatch_squad") r.target = `squad:${ev.squad_name ?? ev.squad_slug ?? "?"}`;
        else if (ev.event === "dispatch_business") r.target = `business:${ev.business_slug ?? "?"}`;
        else if (ev.event === "dispatch_agent_x") r.target = "agent-x";
        else if (ev.event === "brief_received" && ev.target) r.target = String(ev.target);
      }
      if (!r.outputs_dir && (ev.outputs_dir || ev.outputs_root)) {
        r.outputs_dir = ev.outputs_dir || ev.outputs_root;
      }
      // Status precedence: gate_failed > delivered > running
      if (ev.event === "delivered") r.status = "delivered";
      else if (ev.event === "gate_failed" && r.status !== "delivered") r.status = "gate_failed";
      else if (r.status === "unknown") r.status = "running";
      // Track artifact paths
      const artifact = ev.artifact_path || (ev.event === "artifact_touched" ? ev.file_path : null);
      if (artifact && !r.artifact_paths.includes(artifact)) r.artifact_paths.push(artifact);
      // Append to event timeline (cap at 200 per run for safety)
      if (r.events.length < 200) r.events.push(ev);
    }
  }

  // Stale heartbeat: a "running" run with no event in the last 10 min is stale.
  // Distinguishes live agents from crashed/abandoned ones (was a known bug:
  // runs displayed as "running 7h ago" forever).
  const STALE_THRESHOLD_MS = 10 * 60 * 1000;
  const nowMs = Date.now();
  for (const r of runs.values()) {
    if (r.status === "running") {
      const lastMs = new Date(r.last_event_at).getTime();
      if (nowMs - lastMs > STALE_THRESHOLD_MS) {
        r.status = "stale";
        (r as any).stale_since_ms = nowMs - lastMs;
      }
    }
  }

  // Apply fabrication detector to each run's full event list
  for (const r of runs.values()) {
    const verdict = detectFabrication(r.events);
    r.suspicious = verdict.suspicious;
    r.suspicion_score = verdict.score;
    r.suspicion_evidence = verdict.evidence;
  }

  const arr = Array.from(runs.values()).sort((a, b) => b.last_event_at.localeCompare(a.last_event_at));
  const sliced = opts.limit ? arr.slice(0, opts.limit) : arr;
  // Resumability: stat session.json only for the returned runs (cheap). If the
  // event already carried a session_id, it is resumable; otherwise confirm on disk.
  for (const r of sliced) {
    if (r.session_id) { r.resumable = true; if (!r.session_runtime) r.session_runtime = findRunSession(r.trace_id).runtime; continue; }
    const s = findRunSession(r.trace_id);
    r.resumable = s.resumable; r.session_id = s.session_id; r.session_runtime = s.runtime;
  }
  return { runs: sliced, total: arr.length };
}

export function getRun(trace_id: string): Run | null {
  const { runs } = buildRuns({ days: 30 });
  return runs?.find(r => r.trace_id === trace_id) || null;
}

/**
 * The projects the maestro has logged, or `null` when that cannot be determined.
 *
 * The directory's absence is not a measurement of zero projects: it means nothing
 * has ever written there, or the logs live somewhere this process cannot see. The
 * old `return []` turned that into "Projects 0" in the panel while runs were
 * executing. `[]` is now reserved for a directory that exists and holds nothing.
 */
export function listProjects() {
  const dir = paths.MAESTRO_LOGS_DIR;
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir)
    .filter(f => !f.startsWith(".") && fs.statSync(path.join(dir, f)).isDirectory())
    .map(id => {
      const full = path.join(dir, id);
      const stat = fs.statSync(full);
      const planPath = path.join(full, "project-plan.json");
      const dagPath = path.join(full, "dag-state.json");
      const briefPath = path.join(full, "brief.md");
      return {
        id,
        path: full,
        modified: stat.mtimeMs,
        has_plan: fs.existsSync(planPath),
        has_dag: fs.existsSync(dagPath),
        brief_preview: fs.existsSync(briefPath)
          ? fs.readFileSync(briefPath, "utf8").slice(0, 500)
          : null,
      };
    })
    .sort((a, b) => b.modified - a.modified);
}

export function getProjectDag(id: string) {
  const dir = path.join(paths.MAESTRO_LOGS_DIR, id);
  if (!fs.existsSync(dir)) return null;
  const dagPath = path.join(dir, "dag-state.json");
  const planPath = path.join(dir, "project-plan.json");
  const briefPath = path.join(dir, "brief.md");
  return {
    id,
    dir,
    dag: fs.existsSync(dagPath) ? readJson(dagPath, null) : null,
    plan: fs.existsSync(planPath) ? readJson(planPath, null) : null,
    brief: fs.existsSync(briefPath) ? fs.readFileSync(briefPath, "utf8") : null,
    waves: fs.readdirSync(dir).filter(f => f.startsWith("wave-") && fs.statSync(path.join(dir, f)).isDirectory()).sort(),
  };
}

/**
 * Read the last N audit events across the most recent day file(s).
 * Used as a fallback for /api/activity/stream when state-db is empty
 * or unavailable (was a known bug: activity sidebar showed nothing
 * until SQLite was populated).
 *
 * Returns events in newest-first order with synthetic numeric `id` so
 * the SSE delta logic upstream can de-duplicate.
 */
/** Project roots whose outputs trees may hold per-target audit logs. Derived
 *  from the projects Glance already knows about, so this walks what the cockpit
 *  already lists and nothing else. */
function listProjectRootsForAudit(): string[] {
  // `discoverKnownProjects` — the name matters, and a silent catch is why it
  // took a manual check to notice the first attempt called something that does
  // not exist. A helper that swallows its own wiring error reports zero and
  // looks healthy.
  const { discoverKnownProjects } = require(path.join(SKILLS_ROOT, "harness", "lib", "glance", "project-discovery.ts"));
  return (discoverKnownProjects() || []).map((p: any) => p.path).filter(Boolean).slice(0, 60);
}

export function tailJsonlEvents(limit = 50): Array<any> {
  const baseDir = paths.HARNESS_LOGS_DIR;
  if (!fs.existsSync(baseDir)) return [];
  const dates = fs.readdirSync(baseDir)
    .filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n))
    .sort()
    .reverse();
  const out: any[] = [];
  for (const d of dates) {
    const f = path.join(baseDir, d, "audit.jsonl");
    if (!fs.existsSync(f)) continue;
    const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    // Walk newest→oldest just for the cap, but record the original file
    // index in `_ord` so consumers can break sub-millisecond ties using
    // the actual append order (Pre fires before Post, etc.).
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        // Provenance travels with the event, because the cockpit is where
        // somebody decides whether a run happened. An event an agent typed
        // renders identically to one the engine emitted unless the reader is
        // told — measured 2026-09-04, when a maestro wrote its own
        // dispatch_business and gate_passed into a live run's audit and
        // nothing in their shape distinguished them.
        const raw = JSON.parse(lines[i]);
        const ev = parseAuditLine(lines[i]);
        out.push({ ...ev, id: new Date(ev.ts).getTime(), _ord: i, _provenance: provenanceOf(raw) });
      } catch {}
    }
    if (out.length >= limit) break;
  }
  // Return chronological (oldest→newest) so naive consumers iterate in time order.
  out.reverse();
  return out;
}

/** A day's folder under a log root. */
const LOG_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function tailLogs(opts: { type: "harness" | "maestro"; date?: string; limit?: number }) {
  const limit = opts.limit ?? 200;
  const baseDir = opts.type === "harness" ? paths.HARNESS_LOGS_DIR : paths.MAESTRO_LOGS_DIR;
  // The log root's absence is undetermined; a day directory that exists without
  // events is a real, measured zero for that day.
  if (!fs.existsSync(baseDir)) return { events: null, source: baseDir, type: opts.type };

  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  // The date comes from a query string and names a day under the root, never a
  // path: `../../x` used to read every *.jsonl of any folder.
  if (!LOG_DAY.test(date)) return { events: [], total_in_day: 0, source: baseDir, date, type: opts.type };
  const dayDir = path.join(baseDir, date);
  if (!fs.existsSync(dayDir)) return { events: [], total_in_day: 0, source: dayDir, date, type: opts.type };

  // Read from the newest line back, and only what is asked for is parsed: the
  // open log view asks again every 3 seconds, for 200 events of the whole day.
  const files = fs.readdirSync(dayDir).filter(f => f.endsWith(".jsonl")).sort().reverse();
  const wanted = limit > 0 ? limit : Infinity;
  const newestFirst: any[] = [];
  let total = 0;
  for (const f of files) {
    const lines = fs.readFileSync(path.join(dayDir, f), "utf8").split("\n").filter(Boolean);
    total += lines.length;
    for (let i = lines.length - 1; i >= 0 && newestFirst.length < wanted; i--) {
      try { newestFirst.push({ ...parseAuditLine(lines[i]), _file: f, _provenance: provenanceOf(JSON.parse(lines[i])) }); } catch {}
    }
  }
  return {
    events: newestFirst.reverse(),
    total_in_day: total,
    source: dayDir,
    date,
    type: opts.type,
  };
}

export function listAvailableLogDates(type: "harness" | "maestro"): string[] | null {
  const baseDir = type === "harness" ? paths.HARNESS_LOGS_DIR : paths.MAESTRO_LOGS_DIR;
  // No log root ⇒ undetermined; an existing root with no day directories ⇒ [].
  if (!fs.existsSync(baseDir)) return null;
  return fs.readdirSync(baseDir)
    .filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f))
    .sort()
    .reverse();
}

// Locale-variant filename pattern, e.g. "alex-hormozi.en.md", "naval.pt-BR.md".
// Canonical mind-clones use bare ".md"; translated variants are skipped from
// listings so the same persona doesn't appear twice in Glance/registries.
const LOCALE_VARIANT_RE = /\.[a-z]{2}(-[A-Z]{2})?\.md$/;

export function listMindClones() {
  const scope = resolveScope();
  const out: Array<{ slug: string; category: string; source: string; dir: string; format: "flat" | "canonical"; linked?: true; outside?: true }> = [];
  const seen = new Set<string>();
  const isCanonicalCloneDir = (p: string): boolean => {
    return fs.existsSync(path.join(p, "MANIFEST.yaml"))
        || fs.existsSync(path.join(p, "manifest.yaml"));
  };
  for (const root of scope.mindCloneDirs) {
    if (!fs.existsSync(root)) continue;
    const isProject = scope.mode === "project" || (scope.mode === "merge" && root === scope.mindCloneDirs[0]);
    const source = isProject ? "project" : "global";
    for (const top of fs.readdirSync(root)) {
      if (top.startsWith(".")) continue;
      const topPath = path.join(root, top);
      let topIsDir = false;
      try { topIsDir = fs.statSync(topPath).isDirectory(); } catch { continue; }
      if (!topIsDir) {
        if (top.endsWith(".md") && !LOCALE_VARIANT_RE.test(top)) {
          const slug = top.replace(/\.md$/, "");
          const key = `_root/${slug}`;
          if (!seen.has(key)) { seen.add(key); out.push({ slug, category: "_root", source, dir: root, format: "flat" }); }
        }
        continue;
      }

      // Case A: persona at top level (e.g. dna/steve-jobs/MANIFEST.yaml)
      if (isCanonicalCloneDir(topPath)) {
        const key = `_root/${top}`;
        if (!seen.has(key)) {
          seen.add(key);
          const { dir = topPath, link } = entryFolder(topPath) ?? {};
          out.push({ slug: top, category: "_root", source, dir, format: "canonical", ...linkOf({ dir, link }, paths.DNA_LIBRARY) });
        }
        continue;
      }

      // Case B: top is a category — walk one level deeper
      for (const entry of fs.readdirSync(topPath)) {
        if (entry.startsWith(".")) continue;
        const entryPath = path.join(topPath, entry);
        let entryIsDir = false;
        try { entryIsDir = fs.statSync(entryPath).isDirectory(); } catch { continue; }

        if (entryIsDir) {
          if (!isCanonicalCloneDir(entryPath)) continue;
          const key = `${top}/${entry}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ slug: entry, category: top, source, dir: entryPath, format: "canonical" });
        } else if (entry.endsWith(".md")) {
          if (LOCALE_VARIANT_RE.test(entry)) continue;
          const slug = entry.replace(/\.md$/, "");
          const key = `${top}/${slug}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ slug, category: top, source, dir: topPath, format: "flat" });
        }
      }
    }
  }
  return out;
}

/** The index of mind-clones, read again only when its file changes: a large library's is some megabytes. */
let cloneIndex: { file: string; mtime: number; clones: Record<string, any> } | null = null;
function indexedClones(): Record<string, any> {
  try {
    const file = cloneRegistryPath();
    const mtime = fs.statSync(file).mtimeMs;
    if (cloneIndex?.file !== file || cloneIndex.mtime !== mtime) cloneIndex = { file, mtime, clones: loadCloneRegistry() };
    return cloneIndex.clones;
  } catch { return {}; }
}

/**
 * The mind-clones as a reader lists them: each with the name, the line about it, its area and its tags as the index
 * keeps them, so listing a library opens none of its records. One the index does not have yet comes without them.
 */
export function listMindCloneCards() {
  const indexed = indexedClones();
  return listMindClones().map(clone => {
    const known = indexed[clone.slug];
    if (!known || known.dir !== clone.dir) return clone;
    return {
      ...clone,
      display_name: String(known.display_name ?? clone.slug),
      ...(known.match?.one_liner ? { one_liner: String(known.match.one_liner) } : {}),
      ...(known.manifest_category ? { area: String(known.manifest_category) } : {}),
      tags: (Array.isArray(known.tags) ? known.tags : []).slice(0, 12).map(String),
    };
  });
}

/**
 * Diagnose mind-clones library health. Detects:
 *   - missing dirs
 *   - broken symlinks (point to unmounted volumes / deleted targets)
 *   - empty categories
 *
 * Used by Glance setup mode to explain why mind-clones list is empty.
 */
export function diagnoseMindClones() {
  const scope = resolveScope();
  const issues: Array<{ kind: string; path: string; detail?: string }> = [];
  const categories: Array<{ category: string; dir: string; broken: boolean; mind_clone_count: number; target?: string }> = [];
  for (const dir of scope.mindCloneDirs) {
    if (!fs.existsSync(dir)) {
      issues.push({ kind: "missing_dir", path: dir });
      continue;
    }
    let entries: string[];
    try { entries = fs.readdirSync(dir); }
    catch (e: any) { issues.push({ kind: "unreadable_dir", path: dir, detail: e.message }); continue; }
    for (const cat of entries) {
      const catPath = path.join(dir, cat);
      let broken = false;
      let target: string | undefined;
      try {
        const lst = fs.lstatSync(catPath);
        if (lst.isSymbolicLink()) {
          target = fs.readlinkSync(catPath);
          try { fs.statSync(catPath); }
          catch { broken = true; issues.push({ kind: "broken_symlink", path: catPath, detail: `→ ${target}` }); }
        }
        if (!broken && !fs.statSync(catPath).isDirectory()) continue;
      } catch { broken = true; issues.push({ kind: "broken_path", path: catPath }); }
      let count = 0;
      if (!broken) {
        try {
          for (const f of fs.readdirSync(catPath)) {
            if (f.endsWith(".md") && !f.startsWith(".") && !LOCALE_VARIANT_RE.test(f)) count++;
          }
        } catch { broken = true; }
      }
      categories.push({ category: cat, dir: catPath, broken, mind_clone_count: count, target });
    }
  }
  const total = categories.reduce((s, c) => s + c.mind_clone_count, 0);
  return {
    library_dirs: scope.mindCloneDirs,
    total_mind_clones: total,
    categories,
    issues,
    healthy: issues.length === 0 && total > 0,
  };
}

/**
 * Look up a mind-clone with optional locale preference.
 * Tries `<slug>.<locale>.md` and `<slug>.<lang>.md` first, falling back to
 * the canonical `<slug>.md`. Returns the canonical when no translation exists.
 */
// Walk a directory recursively and return a flat list of files relative to base.
// Filters out hidden files, locale variants (.en.md, .pt-BR.md), and binaries.
function walkMindCloneFiles(baseDir: string): Array<{ rel: string; abs: string; bytes: number }> {
  const out: Array<{ rel: string; abs: string; bytes: number }> = [];
  const TEXT_EXT = /\.(md|markdown|yaml|yml|json|txt|toml|ini|cfg)$/i;
  const walk = (dir: string, prefix: string) => {
    let entries: string[] = [];
    try { entries = fs.readdirSync(dir); } catch { return; }
    for (const e of entries) {
      if (e.startsWith(".")) continue;
      const abs = path.join(dir, e);
      let stat: fs.Stats;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (stat.isDirectory()) {
        walk(abs, prefix ? `${prefix}/${e}` : e);
      } else if (stat.isFile() && TEXT_EXT.test(e)) {
        if (LOCALE_VARIANT_RE.test(e)) continue;     // skip translated variants
        out.push({ rel: prefix ? `${prefix}/${e}` : e, abs, bytes: stat.size });
      }
    }
  };
  walk(baseDir, "");
  // Sort canonical files first (AGENT.md > SOUL.md > MANIFEST.yaml > everything else alphabetical)
  const priority = (rel: string): number => {
    if (rel === "agent/AGENT.md") return 0;
    if (rel === "agent/SOUL.md")  return 1;
    if (rel === "MANIFEST.yaml" || rel === "manifest.yaml") return 2;
    if (rel === "agent/DNA-CONFIG.yaml") return 3;
    if (rel.startsWith("dna/"))      return 4;
    if (rel.startsWith("playbooks/")) return 5;
    if (rel.startsWith("dossiers/"))  return 6;
    if (rel.startsWith("memory/"))    return 7;
    return 8;
  };
  out.sort((a, b) => {
    const dp = priority(a.rel) - priority(b.rel);
    if (dp !== 0) return dp;
    return a.rel.localeCompare(b.rel);
  });
  return out;
}

/**
 * One document of a mind-clone, by its path in the clone's file tree. Only a
 * path the tree lists is served, so nothing outside the clone's folder is.
 */
export function getMindCloneFile(category: string, slug: string, rel: string) {
  const clone = getMindClone(category, slug, undefined, { contents: false });
  const file = clone?.files.find(f => f.path === rel);
  if (!clone || !file) return null;
  const { content, truncated } = readCapped(file.abs_path, file.bytes);
  return { category: clone.category, slug, path: file.path, bytes: file.bytes, truncated, language: file.language, content };
}

// Individual files are capped so an unusually large memory or playbook entry
// cannot blow the JSON reply; a truncated one says so, for a "preview only".
const MIND_CLONE_FILE_MAX_BYTES = 256 * 1024;
function readCapped(abs: string, bytes: number): { content: string; truncated: boolean } {
  try {
    if (bytes <= MIND_CLONE_FILE_MAX_BYTES) return { content: fs.readFileSync(abs, "utf8"), truncated: false };
    const fd = fs.openSync(abs, "r");
    try {
      const buf = Buffer.alloc(MIND_CLONE_FILE_MAX_BYTES);
      fs.readSync(fd, buf, 0, MIND_CLONE_FILE_MAX_BYTES, 0);
      return { content: buf.toString("utf8"), truncated: true };
    } finally { fs.closeSync(fd); }
  } catch {
    return { content: "", truncated: false };
  }
}

/**
 * `contents: false` lists the tree without each file's content (the legacy
 * `content` concatenation of AGENT, SOUL and MANIFEST stays): a reader asks for
 * a document when it opens it, with getMindCloneFile.
 */
export function getMindClone(category: string, slug: string, locale?: string, opts: { contents?: boolean } = {}) {
  const withContents = opts.contents !== false;
  // Both come from the address asked for. Each is one folder of the library:
  // with `../` in them this read any folder of the computer, file by file.
  if (!isFolderName(slug) || (category !== "_root" && !isFolderName(category))) return null;
  const scope = resolveScope();

  // Prefix with category, unless the synthetic `_root` category which means
  // the persona lives directly under the mind-clones root (no category dir).
  const baseFor = (root: string) => category === "_root" ? root : path.join(root, category);

  // Filename candidates for the FLAT legacy format (locale-aware).
  const flatCandidates: string[] = [];
  if (locale) {
    const lang = locale.split("-")[0];
    flatCandidates.push(`${slug}.${locale}.md`);
    if (lang && lang !== locale) flatCandidates.push(`${slug}.${lang}.md`);
  }
  flatCandidates.push(`${slug}.md`);

  for (const root of scope.mindCloneDirs) {
    const base = baseFor(root);

    // 1. CANONICAL format: <base>/<slug>/{agent,dna,playbooks,dossiers,memory,…}
    const canonicalDir = entryFolder(path.join(base, slug))?.dir;
    if (canonicalDir) {
      const tree = walkMindCloneFiles(canonicalDir);
      if (tree.length === 0) continue;

      // Build a `files` array, with each file's content unless only the tree
      // was asked for (the three documents of the legacy `content` are read
      // either way).
      const LEGACY = new Set(["agent/AGENT.md", "AGENT.md", "agent/SOUL.md", "MANIFEST.yaml", "manifest.yaml"]);
      const files = tree.map(f => {
        const { content, truncated } = withContents || LEGACY.has(f.rel)
          ? readCapped(f.abs, f.bytes)
          : { content: "", truncated: f.bytes > MIND_CLONE_FILE_MAX_BYTES };
        // Categorize by top-level directory for UI grouping
        const top = f.rel.includes("/") ? f.rel.split("/")[0] : "_root";
        const language =
          /\.(yaml|yml)$/i.test(f.rel) ? "yaml" :
          /\.json$/i.test(f.rel)        ? "json" :
          /\.(md|markdown)$/i.test(f.rel) ? "markdown" :
          "text";
        return {
          path: f.rel,
          abs_path: f.abs,
          bytes: f.bytes,
          truncated,
          category: top,    // "agent" | "dna" | "playbooks" | "dossiers" | "memory" | "_root"
          language,
          content,
        };
      });

      // Concatenated content (the legacy field — kept for callers that
      // injectMindClones() into a single prompt).
      const sections: string[] = [];
      const agent = files.find(f => f.path === "agent/AGENT.md" || f.path === "AGENT.md");
      const soul  = files.find(f => f.path === "agent/SOUL.md");
      const manifest = files.find(f => f.path === "MANIFEST.yaml" || f.path === "manifest.yaml");
      if (agent)    sections.push(`# ${agent.path}\n\n${agent.content}`);
      if (soul)     sections.push(`\n\n---\n\n# ${soul.path}\n\n${soul.content}`);
      if (manifest) sections.push(`\n\n---\n\n# ${manifest.path}\n\n\`\`\`yaml\n${manifest.content}\n\`\`\``);

      return {
        category, slug,
        content: sections.join(""),                 // legacy concatenation (used by injectMindClones)
        path: agent?.abs_path || manifest?.abs_path || canonicalDir,
        format: "canonical",
        locale: null,
        is_translation: false,
        // NEW — full file tree for the UI
        dir: canonicalDir,
        files: withContents ? files : files.map(({ content: _content, ...rest }) => rest),
        total_bytes: files.reduce((s, f) => s + f.bytes, 0),
        file_count: files.length,
      };
    }

    // 2. FLAT legacy format: <base>/<slug>.md (with optional locale variants)
    for (const filename of flatCandidates) {
      const full = category === "_root" ? path.join(root, filename) : path.join(root, category, filename);
      if (fs.existsSync(full)) {
        const isCanonical = filename === `${slug}.md`;
        const content = fs.readFileSync(full, "utf8");
        return {
          category, slug,
          content,
          path: full,
          format: "flat",
          locale: isCanonical ? null : (filename.match(LOCALE_VARIANT_RE)?.[0]?.replace(/^\./, "").replace(/\.md$/, "") || null),
          is_translation: !isCanonical,
          dir: path.dirname(full),
          files: [{
            path: filename, abs_path: full,
            bytes: Buffer.byteLength(content, "utf8"),
            truncated: false, category: "_root", language: "markdown",
            ...(withContents ? { content } : {}),
          }],
          total_bytes: Buffer.byteLength(content, "utf8"),
          file_count: 1,
        };
      }
    }
  }
  // Fallback: employees declare category-prefixed slugs (e.g.
  // "21-media-moguls/jane-friedman"), but the canonical library is often FLAT
  // (clones live directly under the mind-clones root, no category dir). If the
  // prefixed lookup missed, retry against the flat root so the DNA still
  // resolves. The recursive call uses "_root", so it cannot recurse again.
  if (category !== "_root") return getMindClone("_root", slug, locale, opts);
  return null;
}

// ───────────────────────── Memory layer (state.db) ─────────────────────────
// Read-only access to SQLite-backed authoritative state: decisions_history,
// quality_gates, audit_events. Wired to ~/.nirvana/skills/_shared/lib/state-db.js.
// All helpers gracefully degrade when SQLite is unavailable (return [] or null).

export function getDecisions(filters: { project_id?: string; limit?: number } = {}) {
  const sd = getStateDb();
  if (!sd) return { available: false, decisions: [] };
  try {
    const rows = sd.sdb.listDecisions(sd.handle, filters.project_id || null, { limit: filters.limit ?? 100 });
    return { available: true, decisions: rows };
  } catch { return { available: false, decisions: [] }; }
}

export function getDecision(decisionId: string) {
  const sd = getStateDb();
  if (!sd) return null;
  try {
    const rows = sd.sdb.findDecision(sd.handle, decisionId);
    return rows ? rows : null;
  } catch { return null; }
}

export function appendDecision(decision: any) {
  const sd = getStateDb();
  if (!sd) return { ok: false, error: "state-db-unavailable" };
  try {
    const id = sd.sdb.appendDecision(sd.handle, decision);
    return { ok: true, id };
  } catch (e: any) { return { ok: false, error: e.message }; }
}

export function getGates(filters: { project_id?: string; phase?: string; verdict?: string; limit?: number } = {}) {
  const sd = getStateDb();
  if (!sd) return { available: false, gates: [] };
  try {
    const rows = sd.sdb.listGates(sd.handle, filters, filters.limit ?? 50);
    return { available: true, gates: rows };
  } catch { return { available: false, gates: [] }; }
}

export function getAuditEvents(filters: { event?: string; trace_id?: string; project_id?: string; since?: string; limit?: number } = {}) {
  const sd = getStateDb();
  if (!sd) return { available: false, events: [] };
  try {
    const rows = sd.sdb.listAudit(sd.handle, filters, filters.limit ?? 200);
    return { available: true, events: rows };
  } catch { return { available: false, events: [] }; }
}

export function getMemoryStats() {
  const sd = getStateDb();
  if (!sd) return { available: false };
  try {
    const decisions = sd.sdb.listDecisions(sd.handle, null, { limit: 999999 });
    const gates = sd.sdb.listGates(sd.handle, {}, 999999);
    const events = sd.sdb.listAudit(sd.handle, {}, 999999);
    return {
      available: true,
      db_path: sd.handle.path,
      decisions: decisions.length,
      gates: gates.length,
      events: events.length,
      gate_verdicts: gates.reduce((acc: any, g: any) => { acc[g.verdict] = (acc[g.verdict] || 0) + 1; return acc; }, {}),
    };
  } catch { return { available: false }; }
}


// ───────────────────────── Knowledge Graph ─────────────────────────
// buildGraph aggregates registries + scope + state.db decisions to produce
// {nodes, edges} for the D3 force-directed graph view. Each edge has a real
// source: routing.yaml, squad.yaml capabilities, dna refs, mind-clones.

export function buildGraph(opts: { include_decisions?: boolean } = {}) {
  const linkExtractor = require(path.join(SKILLS_ROOT, "_shared", "lib", "link-extractor.js"));

  const nodes: any[] = [];
  const edges: any[] = [];
  const seen = new Set<string>();
  const addNode = (n: any) => {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    nodes.push(n);
  };
  const addEdge = (e: any) => {
    if (!seen.has(e.source) || !seen.has(e.target)) return;
    edges.push(e);
  };

  // Audit scores for tier coloring
  let scoresByKind: any = { squads: {}, businesses: {}, "mind-clones": {} };
  try {
    const ar = readJson<any>(path.join(paths.CLAUDE_SKILLS_DIR, "squads", ".audit-state", "scores.json"), { scores: [] });
    for (const s of ar.scores || []) scoresByKind.squads[s.slug] = { tier: s.tier, score: s.score };
  } catch {}

  // Squads → nodes
  for (const sq of listSquads()) {
    addNode({
      id: `squad:${sq.slug}`,
      type: "squad",
      slug: sq.slug,
      label: sq.slug,
      score: scoresByKind.squads[sq.slug]?.score,
      tier: scoresByKind.squads[sq.slug]?.tier,
      domains: sq.domains,
      cap_count: (sq.capabilities || []).length,
      source: sq.source,
    });
    // Capability nodes (id format: capability:<id>)
    for (const cap of sq.capabilities || []) {
      const capId = cap.id || (typeof cap === "string" ? cap : null);
      if (!capId) continue;
      addNode({ id: `capability:${capId}`, type: "capability", slug: capId, label: capId });
      addEdge({ source: `squad:${sq.slug}`, target: `capability:${capId}`, kind: "exposes" });
    }
  }

  // Mind-clones → nodes (top-level only — categories not duplicated). Built
  // BEFORE businesses: the uses-mc edges added in that loop target these ids,
  // and addEdge() silently drops an edge whose target isn't in `seen` yet.
  // mcSlugIndex is a fallback for employee frontmatter that cites a category
  // path (e.g. `21-media-moguls/jane-friedman`) which no longer matches the
  // clone's real, current category (this library is flat — jane-friedman is
  // `_root/jane-friedman` on disk) — resolve by bare slug when the exact
  // "category/slug" the employee cites isn't a real node id.
  const mcSlugIndex = new Map<string, string>();
  for (const mc of listMindClones()) {
    const id = `mind-clone:${mc.category}/${mc.slug}`;
    addNode({
      id,
      type: "mind-clone",
      slug: `${mc.category}/${mc.slug}`,
      label: mc.slug,
      category: mc.category,
      source: mc.source,
    });
    if (!mcSlugIndex.has(mc.slug.toLowerCase())) mcSlugIndex.set(mc.slug.toLowerCase(), id);
  }
  const resolveMindCloneId = (ref: string): string | null => {
    const direct = `mind-clone:${ref}`;
    if (seen.has(direct)) return direct;
    const bareSlug = ref.split("/").pop()!.toLowerCase();
    return mcSlugIndex.get(bareSlug) || null;
  };

  // Businesses → nodes + routing edges to squads
  for (const biz of listBusinesses()) {
    addNode({
      id: `business:${biz.slug}`,
      type: "business",
      slug: biz.slug,
      label: biz.slug,
      domains: biz.domains,
      employees: biz.employee_count,
      source: biz.source,
    });
    // business → squad ("routes-via"): NOT in routing.yaml — verified against
    // all 57 real routing.yaml files, every one uses `auto_routes: [{pattern,
    // route_to}]` (route_to is an EMPLOYEE slug, for brief intake), never the
    // `routes: { <cap>: { squad } }` shape this edge used to look for. That
    // shape doesn't exist anywhere in the registry, so this edge was always
    // empty (owner report, 2026-08-31: Businesses missing from the chart).
    // The real link lives one level down, in each employee's own frontmatter
    // (`squads_authorized` / `squad_dispatched`) — the same fields
    // org-chart-renderer.js already reads to draw a card's "Squad →" line.
    const employeesDir = path.join(biz.dir, "employees");
    if (fs.existsSync(employeesDir)) {
      const toList = (v: unknown): string[] => Array.isArray(v) ? v.filter(Boolean).map(String) : (v ? [String(v)] : []);
      for (const f of fs.readdirSync(employeesDir).filter(x => x.endsWith(".md"))) {
        const empPath = path.join(employeesDir, f);
        // uses-mc: mostly frontmatter (assigned_mind_clones / mind_clones_used —
        // 108 of the real employee files), a small minority still use [[wikilink]]
        // prose refs (13 files) — a Set merges both sources without duplicating
        // the edge when a file happens to use both.
        const mcTargets = new Set<string>();
        try {
          const content = fs.readFileSync(empPath, "utf8");
          for (const l of linkExtractor.extractFromContent(content)) {
            if (l.kind === "wikilink" || l.kind === "mdlink") mcTargets.add(l.target);
          }
        } catch {}
        try {
          const fm = readFrontmatter(empPath)?.data || {};
          for (const mc of [...toList((fm as any).assigned_mind_clones), ...toList((fm as any).mind_clones_used)]) mcTargets.add(mc);
          const squadSlugs = new Set<string>([...toList((fm as any).squads_authorized), ...toList((fm as any).squad_dispatched)]);
          for (const sq of squadSlugs) {
            addEdge({ source: `business:${biz.slug}`, target: `squad:${sq}`, kind: "routes-via", via: f.replace(/\.md$/, "") });
          }
        } catch {}
        for (const mc of mcTargets) {
          const targetId = resolveMindCloneId(mc);
          if (targetId) addEdge({ source: `business:${biz.slug}`, target: targetId, kind: "uses-mc" });
        }
      }
    }
  }

  // Artifacts (briefs/handoffs/plans/dags/outputs) — "what was CREATED".
  // Decisions, projects, and artifact nodes are added before edges so the
  // produced_by / led-to / decided-in edges can reference real source/target ids.
  let artifactsList: any[] = [];
  try {
    const indexer = require(require("path").join(SKILLS_ROOT, "_shared", "lib", "artifact-indexer.js"));
    const scope2 = resolveScope();
    const logsDirs = [
      paths.MAESTRO_LOGS_DIR,
      paths.HARNESS_LOGS_DIR,
      scope2.projectRoot ? require("path").join(scope2.projectRoot, ".nirvana", "logs", "maestro") : null,
      scope2.projectRoot ? require("path").join(scope2.projectRoot, ".nirvana", "logs", "harness") : null,
    ].filter(Boolean) as string[];
    const outputsDirs = [
      scope2.projectRoot ? require("path").join(scope2.projectRoot, "outputs") : null,
      scope2.projectRoot ? require("path").join(scope2.projectRoot, ".nirvana", "outputs") : null,
    ].filter(Boolean) as string[];
    // FS activity: in global mode, also pick up loose deliverables in cwd
    // (catches Claude Code Task subagent outputs that bypass Nirvana orchestration).
    const fsRoots = (scope2.projectRoot ? [scope2.projectRoot] : [process.cwd()]).filter(Boolean) as string[];
    artifactsList = indexer.indexArtifacts({
      logsDirs,
      outputsDirs,
      fsRoots,
      fsOpts: { maxDepth: 3, maxFiles: 200, sinceMs: Date.now() - 30 * 86400_000 },
    });
  } catch { artifactsList = []; }

  // Project meta-nodes (one per unique project_id seen in artifacts/decisions)
  const projectIds = new Set<string>();
  for (const a of artifactsList) if (a.project_id) projectIds.add(a.project_id);

  const decSd = getStateDb();
  let decisionsList: any[] = [];
  if (decSd) {
    try { decisionsList = decSd.sdb.listDecisions(decSd.handle, null, { limit: 50 }); } catch {}
    for (const d of decisionsList) if (d.project_id) projectIds.add(d.project_id);
  }
  for (const pid of projectIds) {
    addNode({ id: `project:${pid}`, type: "project", slug: pid, label: pid });
  }

  // Artifact nodes
  for (const a of artifactsList) {
    addNode({
      id: `artifact:${a.id}`,
      type: a.type,        // brief | plan | dag | handoff | audit_run | output
      slug: a.id,
      label: a.title || a.id,
      created_at: a.created_at,
      project_id: a.project_id,
      path: a.path,
      size_bytes: a.size_bytes,
    });
    if (a.project_id) {
      addEdge({ source: `project:${a.project_id}`, target: `artifact:${a.id}`, kind: "produced" });
    }
    if (a.parent_id) {
      addEdge({ source: `artifact:${a.parent_id}`, target: `artifact:${a.id}`, kind: "led-to" });
    }
    if (a.produced_by?.kind && a.produced_by?.slug) {
      addEdge({ source: `${a.produced_by.kind}:${a.produced_by.slug}`, target: `artifact:${a.id}`, kind: "produced-by" });
    }
  }

  // Decision nodes (always included now). Edge: decision → project.
  for (const d of decisionsList) {
    addNode({
      id: `decision:${d.id}`,
      type: "decision",
      slug: d.decision_id,
      label: d.decision_id,
      created_at: d.recorded_at,
      project_id: d.project_id,
    });
    if (d.project_id) {
      addEdge({ source: `decision:${d.id}`, target: `project:${d.project_id}`, kind: "decided-in" });
    }
  }

  return {
    nodes,
    edges,
    totals: {
      nodes: nodes.length,
      edges: edges.length,
      by_type: nodes.reduce((acc: any, n: any) => { acc[n.type] = (acc[n.type] || 0) + 1; return acc; }, {}),
    },
  };
}

