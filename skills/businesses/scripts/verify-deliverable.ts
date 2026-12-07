#!/usr/bin/env bun
// verify-deliverable.ts — Compare what the brief promised vs what's on disk.
//
// Closes F2 from NIRVANA-OS-CORRECTION-REPORT. Previously, the maestro
// trusted the subagent's summary ("delivered X files!") without verifying.
// This script does the disk-truth check: parse expected paths from the brief,
// stat each one, report missing + stubs.
//
// Exposes verifyDeliverableOnDisk() as a PURE function (no audit emit, no
// process.exit) so other tools — notably `validate-chain --verify-disk` —
// reuse the exact disk-truth logic without spawning a process or polluting
// the audit log. The CLI wrapper (guarded by import.meta.main) keeps the
// original behavior: print the report, emit the audit event, exit by status.
//
// Usage:
//   bun verify-deliverable.ts <project_id> <business_slug>
//   bun verify-deliverable.ts <project_id> <business_slug> [--outputs-root <dir>] [--min-bytes N]
//   bun verify-deliverable.ts <project_id> <business_slug> --min-bytes 200
//
// Exit codes:
//   0 = 100% delivered (PASS)
//   1 = some missing or stubbed (FAIL)
//   2 = brief unparseable or project dir not found (FAIL_INDETERMINATE)

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { businessDirFor, readAcceptance } from "../lib/acceptance.ts";
import { resolveBriefAltitude } from "../../harness/lib/brief-altitude.ts";

// Run plumbing the harness writes next to the deliverables. Never a deliverable.
// One list: the API and the report builder read the same one.
import { RUN_PLUMBING, isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { RUN_EVENTS_FILE } from "../../_shared/lib/run-events.ts";

/**
 * The seats that worked in this run: the worker's `participation.json` (in the
 * business's folder of the run), else the `seats_played` of the work phase's
 * `phase.finished` event in `_EVENTS.jsonl`. Null when neither names a seat:
 * then every seat's promise counts, as before.
 */
export function seatsThatWorked(projectDir: string, businessSlug: string): string[] | null {
  const names = (list: unknown): string[] => (Array.isArray(list) ? list : [])
    .map((s: any) => String(typeof s === "string" ? s : s?.seat ?? s?.slug ?? "").trim()).filter(Boolean);
  for (const file of [path.join(projectDir, "businesses", businessSlug, "participation.json"), path.join(projectDir, "participation.json")]) {
    try {
      const seats = names(JSON.parse(fs.readFileSync(file, "utf8"))?.seats);
      if (seats.length) return [...new Set(seats)];
    } catch { /* absent or unreadable: the next source */ }
  }
  try {
    let played: string[] = [];
    for (const line of fs.readFileSync(path.join(projectDir, RUN_EVENTS_FILE), "utf8").split("\n")) {
      if (!line.includes("seats_played")) continue;
      try {
        const ev = JSON.parse(line);
        if (ev?.type !== "phase.finished" || ev?.data?.phase !== "work") continue;
        if (ev?.actor?.id && ev.actor.id !== businessSlug) continue;
        played = names(ev.data.seats_played);
      } catch { /* a line cut short */ }
    }
    if (played.length) return [...new Set(played)];
  } catch { /* no events file */ }
  return null;
}

/**
 * Outcome altitude: the brief names no paths on purpose (the executor decides
 * the artifact layout), so "no path declared" is not indeterminate — whatever
 * the run wrote under its outputs root is the deliverable set. Dotfiles,
 * `node_modules`, `scratch/`, the plumbing above and the run's own state (the
 * worker's summary and claims, `_STATUS.json`, `_work/`, `_review/`) are
 * skipped: a run that left only those delivered nothing.
 */
function scanOutputsForDeliverables(root: string, maxDepth = 6): string[] {
  const found: string[] = [];
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "scratch") continue;
      const full = path.join(dir, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!isRunStateFile(`${r}/`)) walk(full, r, depth + 1); continue; }
      if (entry.isFile() && !RUN_PLUMBING.has(entry.name) && !isRunStateFile(r)) found.push(full);
    }
  };
  walk(root, "", 0);
  return found.sort();
}

/** The effective altitude: prescriptive under the detailed template (or a
 *  stored prescriptive altitude), which wants a manifest instead of a scan. */
function briefAltitude(): string {
  try { return resolveBriefAltitude().altitude; } catch { return "outcome"; }
}

const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));

export type DeliverableReport = {
  status: "PASS" | "FAIL" | "FAIL_INDETERMINATE";
  project_id: string;
  business_slug: string;
  manifest_source: string;
  expected: number;
  found: number;
  missing: string[];
  empty_or_stub: string[];
  delta_pct: number;
  min_bytes_threshold: number;
  /** The run directory the check resolved (nested `outputs/<project_id>/` or a
   *  flat outputs root). The CLI files the verdict beside the run; recomputing
   *  the root there is how a verdict once went nowhere. Absent when indeterminate. */
  project_dir?: string;
  /** A declared `min_bytes` per promised file (absolute path), whichever list
   *  named the file. The global `min_bytes_threshold` is the CLI default. */
  min_bytes_by_path?: Record<string, number>;
  /** The seats whose acceptance paths were expected; absent when every seat counted. */
  seats?: string[];
  /** Non-blocking acceptance paths that are missing or stubbed: reported, never a failure. */
  warnings?: string[];
  reason?: string;
};

/** One spelling per file, so a manifest path and an acceptance path that name
 *  the same file meet in the same map key: a symlinked temp dir or a `..` in
 *  one of them used to make the declared floor miss the file it was declared
 *  for. A file that does not exist keeps its resolved spelling, which is the
 *  one the report names as missing. */
function canonical(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return p; }
}

// Pure disk-truth check. No console, no audit emit, no exit — returns a report
// the caller acts on. Indeterminate (project/brief/markers absent) is a status,
// not a thrown error, so callers can treat it as a gap.
export function verifyDeliverableOnDisk(
  projectId: string,
  businessSlug: string,
  opts: { outputsRoot?: string; minBytes?: number; businessDir?: string | null } = {}
): DeliverableReport {
  const minBytes = opts.minBytes ?? 200;
  let resolvedProjectDir: string | undefined;

  const base = (
    status: DeliverableReport["status"],
    extra: Partial<DeliverableReport> = {}
  ): DeliverableReport => ({
    status,
    project_id: projectId,
    business_slug: businessSlug,
    manifest_source: "none",
    expected: 0,
    found: 0,
    missing: [],
    empty_or_stub: [],
    delta_pct: 100,
    min_bytes_threshold: minBytes,
    ...(resolvedProjectDir ? { project_dir: resolvedProjectDir } : {}),
    ...extra,
  });

  // Find the project root (.nirvana/outputs in project cwd, or ~/.nirvana/outputs)
  const projectRootCandidates = [
    path.join(process.cwd(), "outputs"),            // new visible default
    path.join(process.cwd(), ".nirvana/outputs"),   // compat: old runs
    path.join(os.homedir(), ".nirvana/outputs"),
  ];
  // Two layouts. The scripted path nests a run under `outputs/<project_id>/`;
  // a run written straight into a FLAT outputs root keeps its brief.md there.
  // `projectDir` is whichever one actually holds the run.
  const projectsRoot = projectRootCandidates.find(p => fs.existsSync(path.join(p, projectId)));
  const flatRoot = !projectsRoot
    ? projectRootCandidates.find(p => fs.existsSync(path.join(p, "brief.md")))
    : null;
  if (!projectsRoot && !flatRoot) {
    return base("FAIL_INDETERMINATE", { reason: `project not found in ${projectRootCandidates.join(" or ")} (neither nested nor flat layout)` });
  }
  const projectDir = projectsRoot ? path.join(projectsRoot, projectId) : flatRoot!;
  resolvedProjectDir = projectDir;
  // A relative `--outputs-root` is relative to the run, not to wherever the
  // shell happens to be: resolved against the cwd it answered PASS from one
  // directory and FAIL from its subdirectory, over the same files.
  const outputsRoot = opts.outputsRoot
    ? (path.isAbsolute(opts.outputsRoot) ? opts.outputsRoot : path.resolve(projectDir, opts.outputsRoot))
    : undefined;

  const briefPath = path.join(projectDir, "brief.md");
  if (!fs.existsSync(briefPath)) {
    return base("FAIL_INDETERMINATE", { reason: `brief not found: ${briefPath}` });
  }
  const brief = fs.readFileSync(briefPath, "utf8");

  // F11 fix: prefer canonical deliverables.json (written by brief-business.ts
  // --manifest). It's authoritative; brief.md regex is best-effort fallback.
  let expectedPathsRaw: string[] = [];
  let manifestSource = "brief-regex";
  // A run files its manifest under the target that produced it: `businesses/<slug>/`
  // for a business, `squads/<slug>/` for a squad, or at the run root. This check
  // knew the first and the last. On 2026-09-04 a squad run had two manifests under
  // `squads/`, every promised file on disk, and got FAIL_INDETERMINATE "no
  // deliverables.json" — a verdict about where the tool looked, not about the work.
  const manifestCandidates = [
    path.join(projectDir, "businesses", businessSlug, "deliverables.json"),
    path.join(projectDir, "squads", businessSlug, "deliverables.json"),
    path.join(projectDir, "deliverables.json"), // run-level fallback
  ];
  const manifestFile: string | null = manifestCandidates.find(p => fs.existsSync(p)) ?? null;

  if (manifestFile) {
    try {
      const data = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      if (Array.isArray(data)) expectedPathsRaw = data;
      else if (data && Array.isArray(data.deliverables)) expectedPathsRaw = data.deliverables;
      manifestSource = `manifest:${path.relative(process.cwd(), manifestFile)}`;
    } catch (e: any) {
      // fall back to brief regex below; record why
      manifestSource = `brief-regex (manifest parse failed: ${e.message})`;
    }
  }

  // Business Protocol 2.0 §11: an `acceptance[]` entry that names a `path` is a
  // promise the disk can be checked against — the same completeness proof a
  // deliverables.json gives, declared by the role instead of written per run.
  // The manifest is the run's own list and wins as the list of files; the
  // declared `min_bytes` applies whichever list named the file, because a
  // manifest used to switch the declared floor off and the report still
  // printed the default as if it were in force. Only the seats that worked in
  // this run answer for their promises (participation.json, else the work
  // phase's seats_played; every seat when neither names one), and a criterion
  // with `blocking: false` is a warning, never a failure.
  const acceptanceMinBytes: Map<string, number> = new Map();
  const bizDir = opts.businessDir ?? businessDirFor(businessSlug);
  const promised = bizDir ? readAcceptance(bizDir).entries.filter(entry => entry.path) : [];
  const worked = promised.length ? seatsThatWorked(projectDir, businessSlug) : null;
  const inScope = worked ? promised.filter(entry => worked.includes(entry.employee)) : promised;
  const promiseRoot = outputsRoot ?? projectDir;
  const resolveEntry = (p: string) => canonical(path.isAbsolute(p) ? p : path.resolve(promiseRoot, p));
  let advisory: string[] = [];
  if (expectedPathsRaw.length === 0 && inScope.length > 0) {
    expectedPathsRaw = [...new Set(inScope.filter(entry => entry.blocking).map(entry => resolveEntry(entry.path!)))];
    advisory = [...new Set(inScope.filter(entry => !entry.blocking).map(entry => resolveEntry(entry.path!)))]
      .filter(p => !expectedPathsRaw.includes(p));
    if (expectedPathsRaw.length > 0) manifestSource = "acceptance";
  }
  for (const entry of promised) {
    if (typeof entry.min_bytes === "number") acceptanceMinBytes.set(resolveEntry(entry.path!), entry.min_bytes);
  }
  const warnings = advisory.flatMap(p => {
    const bytes = fs.existsSync(p) ? fs.statSync(p).size : -1;
    if (bytes < 0) return [`${p} missing (not blocking)`];
    return bytes < (acceptanceMinBytes.get(p) ?? minBytes) ? [`${p} (${bytes}B) under its floor (not blocking)`] : [];
  });
  const scopeFields = {
    ...(worked && manifestSource === "acceptance" ? { seats: worked } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  expectedPathsRaw = expectedPathsRaw.map(canonical);

  // Fallback: scan brief.md for explicit absolute paths
  if (expectedPathsRaw.length === 0) {
    const pathRegex = /\/(?:Users|home|tmp|opt)\/[^\s`'"\)\]]+\.(md|json|ya?ml|png|jpg|jpeg|html|txt|pdf|csv|tsv|svg|webp)/g;
    expectedPathsRaw = [...new Set(brief.match(pathRegex) || [])];

    // If outputs-root override given, also search for paths starting with it
    if (outputsRoot) {
      const rootRegex = new RegExp(outputsRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/[^\\s`'\"\\)\\]]+\\.(md|json|ya?ml|png|jpg|jpeg|html|txt|pdf|csv|tsv|svg|webp)", "g");
      const moreMatches = brief.match(rootRegex) || [];
      for (const m of moreMatches) {
        if (!expectedPathsRaw.includes(m)) expectedPathsRaw.push(m);
      }
    }
  }

  // Outcome / guided altitude: the run's own outputs are the promise.
  if (expectedPathsRaw.length === 0 && briefAltitude() !== "prescriptive") {
    const scanned = scanOutputsForDeliverables(promiseRoot).map(canonical);
    if (scanned.length > 0) {
      expectedPathsRaw = scanned;
      manifestSource = `outputs-scan (briefing.altitude=${briefAltitude()})`;
    }
  }

  if (expectedPathsRaw.length === 0) {
    return base("FAIL_INDETERMINATE", {
      ...scopeFields,
      manifest_source: manifestSource,
      reason: `no deliverables.json (looked in ${manifestCandidates.map(p => path.relative(projectDir, p)).join(", ")}), no blocking acceptance[] path for the seats that worked, brief.md has no /path markers, and nothing but run plumbing under ${promiseRoot}`,
    });
  }

  const results = expectedPathsRaw.map(p => {
    const exists = fs.existsSync(p);
    const bytes = exists ? fs.statSync(p).size : 0;
    // An acceptance entry may declare its own `min_bytes`; otherwise the run's threshold.
    const threshold = acceptanceMinBytes.get(p) ?? minBytes;
    return { path: p, exists, bytes, isStub: exists && bytes < threshold };
  });

  const found = results.filter(r => r.exists).length;
  const expected = results.length;
  const missing = results.filter(r => !r.exists).map(r => r.path);
  const empty = results.filter(r => r.isStub).map(r => `${r.path} (${r.bytes}B)`);
  const status = (found === expected && empty.length === 0) ? "PASS" : "FAIL";
  const deltaPct = Math.round((1 - found / expected) * 100);

  return {
    status,
    project_id: projectId,
    business_slug: businessSlug,
    manifest_source: manifestSource,
    expected,
    found,
    missing,
    empty_or_stub: empty,
    delta_pct: deltaPct,
    min_bytes_threshold: minBytes,
    project_dir: projectDir,
    ...(acceptanceMinBytes.size ? { min_bytes_by_path: Object.fromEntries(acceptanceMinBytes) } : {}),
    ...scopeFields,
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────
if (import.meta.main) {
  const USAGE = "Usage: bun verify-deliverable.ts <project_id> <business_slug> [--outputs-root <dir>] [--min-bytes N]";
  // `--flag value` and `--flag=value` both count, and a flag this script does
  // not know is a usage error, not a silent drop: `--outputs-root=/x` used to
  // vanish without a word and the verdict came back FAIL over intact work.
  const KNOWN = new Set(["--outputs-root", "--min-bytes"]);
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    if (!KNOWN.has(name)) { console.error(`Unknown flag: ${a}\n${USAGE}`); process.exit(2); }
    let value = eq === -1 ? argv[i + 1] : a.slice(eq + 1);
    if (eq === -1) {
      if (value === undefined || value.startsWith("--")) { console.error(`${name} needs a value\n${USAGE}`); process.exit(2); }
      i++;
    }
    flags[name] = value;
  }
  const projectId = positional[0];
  const businessSlug = positional[1];
  const outputsRoot = flags["--outputs-root"];
  const minBytes = parseInt(flags["--min-bytes"] ?? "200", 10);

  if (!projectId || !businessSlug || !Number.isFinite(minBytes)) {
    console.error(USAGE);
    process.exit(2);
  }

  const r = verifyDeliverableOnDisk(projectId, businessSlug, { outputsRoot, minBytes });

  if (r.status === "FAIL_INDETERMINATE") {
    console.error(`WARN: ${r.reason || "indeterminate"}`);
    if (r.reason && r.reason.startsWith("no deliverables.json")) {
      console.error("To fix: write the run's manifest next time — `brief-business.ts --manifest <paths.json>` for a business, or `squads/<slug>/deliverables.json` beside a squad's outputs.");
    }
  }

  const report = {
    trace_id: process.env.NIRVANA_TRACE_ID || null,
    project_id: r.project_id,
    business_slug: r.business_slug,
    manifest_source: r.manifest_source,
    expected: r.expected,
    found: r.found,
    missing: r.missing,
    empty_or_stub: r.empty_or_stub,
    delta_pct: r.delta_pct,
    min_bytes_threshold: r.min_bytes_threshold,
    ...(r.min_bytes_by_path ? { min_bytes_by_path: r.min_bytes_by_path } : {}),
    ...(r.seats ? { seats: r.seats } : {}),
    ...(r.warnings ? { warnings: r.warnings } : {}),
    status: r.status,
    timestamp: new Date().toISOString(),
    ...(r.reason ? { reason: r.reason } : {}),
  };
  console.log(JSON.stringify(report, null, 2));

  // Audit emit — only for an actual verdict (PASS/FAIL); indeterminate stays
  // silent in the audit (matches the original, which exited before emit).
  if (r.status === "PASS" || r.status === "FAIL") {
    try {
      // The check already resolved the run directory (nested or flat); the
      // verdict is filed beside that run. This block once recomputed the root
      // and shadowed its own variable, and the verdict never reached the audit.
      if (!r.project_dir) throw new Error("verdict without a resolved run directory");
      const projectDir = r.project_dir;
      const businessOutDir = path.join(projectDir, "businesses", businessSlug);
      fs.mkdirSync(businessOutDir, { recursive: true });
      const auditEntry = JSON.stringify({
        ts: report.timestamp,
        event: r.status === "PASS" ? "verify_passed" : "verify_failed",
        trace_id: report.trace_id,
        project_id: projectId,
        business_slug: businessSlug,
        expected: r.expected,
        found: r.found,
        missing_count: r.missing.length,
        stub_count: r.empty_or_stub.length,
        delta_pct: r.delta_pct,
      });
      fs.appendFileSync(path.join(businessOutDir, "audit.jsonl"), auditEntry + "\n");

      // Also emit to harness daily audit (per-project when inside a project, else $HOME)
      const { harnessLogsDir } = require(path.join(SKILLS_ROOT, "_shared/lib/log-paths.ts"));
      const today = new Date().toISOString().slice(0, 10);
      const auditDir = path.join(harnessLogsDir({ cwd: projectDir }), today);
      fs.mkdirSync(auditDir, { recursive: true });
      fs.appendFileSync(path.join(auditDir, "audit.jsonl"), auditEntry + "\n");
    } catch (e: any) {
      console.error(`(audit emit failed non-fatal: ${e.message})`);
    }
  }

  process.exit(r.status === "PASS" ? 0 : (r.status === "FAIL_INDETERMINATE" ? 2 : 1));
}
