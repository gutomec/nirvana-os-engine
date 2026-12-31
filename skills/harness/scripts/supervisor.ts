#!/usr/bin/env bun
// supervisor.ts — the never-stall guarantee (routing-360 Phase 4).
//
// "The system must not stall like this; it must always deliver what was asked."
// A dispatched run may NEVER be silently forgotten. This script sweeps the
// dispatch ledger (lib/run-ledger.ts) for runs whose lease expired and
// recovers them:
//
//   lease valid                  → skip (the heartbeat sidecar is renewing it)
//   expired + child pid DEAD     → auto-resume (revise.ts session machinery,
//                                  which delivers through the same pipeline and
//                                  answers with its exit code: 0 delivered ·
//                                  2 withheld · 3 indeterminate), retries++,
//                                  audit x_ledger_auto_resumed
//   expired + pid ALIVE          → one more activity check; truly stalled →
//                                  SIGTERM the LEDGERED pid, mark failed,
//                                  re-dispatch via cascade-runner (runtime
//                                  failover), audit x_ledger_redispatched, and
//                                  hand the fresh run's output to the delivery
//                                  pipeline (verify → gate → delivered |
//                                  withheld | indeterminate)
//   retries exhausted            → mark stalled + SALVAGE the artifacts left on
//                                  disk (read-only verify → gate → withheld |
//                                  delivered) + human_notification_required
//                                  + loud stderr block + macOS notification,
//                                  all three now carrying the salvage verdict
//
// The session IS the supervisor — no OS service is ever registered, on any
// platform. Three triggers, all inside a session that is already running:
//
//   1. dispatch start    maybeSweep() piggybacks on every nrv dispatch made
//                         inside a project (never one from a folder outside
//                         any project): a run abandoned by a session that
//                         died is recovered by the next dispatch on the same
//                         project — exactly
//                         when someone starts caring about it again. Lookups
//                         (nrv find, nrv route) never trigger it: a recovery
//                         spawns runtime workers and spends quota, and a
//                         question must not start work. A `find` for a squad
//                         once relaunched a superseded attempt from the day
//                         before on a worker that rewrote its outputs.
//   2. dispatch return    dispatch.ts calls maybeSweep() again on the way
//                         out (process.on("exit")). A dispatch can run for
//                         tens of minutes; reconciling once more when it
//                         hands control back catches whatever else went
//                         stale while it was busy, with no timer involved.
//   3. `nrv supervisor watch`   a foreground loop for the unattended case:
//                         the user starts it, the user kills it, it lives in
//                         their terminal and nowhere else.
//
// The honest gap: if a session dispatches once and nobody runs another nrv
// command or `watch` afterward, nobody sweeps until one of them does. That
// is a deliberate answer, not an oversight — this engine registers nothing
// with launchd/systemd/schtasks on any platform, so "recovered eventually,
// next time someone returns" is the guarantee, not "recovered within N
// seconds of stalling". A previous version relied on a launchd LaunchAgent
// as a fourth, OS-registered layer (`nrv supervisor install`, macOS-only);
// it was removed because it needed a human to run `install` in the first
// place and, measured on the machine this change shipped from, was never
// once loaded — the automatic recovery it promised had never run. A stray
// LaunchAgent from before the removal is reported (never touched) by
// `nrv doctor` — see doctor-system.ts.
//
// Anti-respawn guards (hard rules):
//   - the supervisor NEVER signals a pid that is not row.child_pid of a
//     ledgered run;
//   - it never touches itself or its parent (process.pid / process.ppid);
//   - `sweep` ALWAYS exits 0 — a supervisor crash must never fail a caller.
//
// Subcommands: sweep [--quiet] [--all-projects] (stoppable: Ctrl+C or SIGTERM
//              ends the sweep and every process it started) ·
//              status [--all-projects] [--follow [--interval=5]] ·
//              status --json [--recent=<n>] [--all-projects] ·
//              watch [--interval=120] [--all-projects]
//
// PROJECT SCOPE — the supervisor is the exception, and the only one.
// Every other reader of the ledger sees just the project it is serving, because
// a session working in one project must not see (or close) another project's
// runs. Recovery cannot work that way: a run whose session died has nobody left
// in its project to sweep it. So:
//
//   --all-projects            the whole machine. How an operator running
//                             `watch` or a manual `sweep` asks for the
//                             machine-wide picture instead of one project.
//   no flag, project found    only the project this process stands in — the
//                             lazy sweep piggybacking on a user's nrv command.
//   no flag, no project       the whole machine, with a note on stderr saying
//                             why: `sweep`/`watch` started BY HAND from a
//                             directory with no project marker (HOME, `/`, a
//                             bare temp dir) still has to recover SOMETHING
//                             rather than silently scoping itself to nothing.
//                             The lazy sweep never gets here: maybeSweep()
//                             outside a project sweeps nothing.
//
// QUOTA. A row whose last stop was a spent quota (meta.quota_reset_at, or a
// usage-limit message in last_error) is left alone until its reset, with one
// x_ledger_quota_wait event per reset and no retry spent (quotaWaitOf). A
// part of a plan (meta.plan_node) is left alone after it too: its plan goes on with it.
//
// Env: NRV_SUPERVISOR=0 disables maybeSweep; NRV_IN_SWEEP=1 is the recursion
// guard (set for every child the sweep spawns).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { notifyDesktop, outputsRootOf } from "../lib/os-notify.ts";
import { resolveRunRuntime } from "../lib/runtime-rules.ts";
import { runFolderOf } from "../../_shared/lib/run-workspace.ts";
import type { DispatchRole } from "../../_shared/lib/dispatch-depth.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

/** The runtime to resume a run whose ledger row never recorded one (a legacy
 *  row, or a row written before the runtime was decided). It used to be the
 *  literal `"claude-code"`, which silently resumed a stranger's work on a
 *  vendor the owner may not even be signed into. The session's own runtime is
 *  the honest answer (resolveRunRuntime asks detectSessionHost, then falls
 *  through to what is installed). */
let _recoveryRuntime: ReturnType<typeof resolveRunRuntime>["runtime"] | null = null;
function recoveryRuntime() {
  if (!_recoveryRuntime) _recoveryRuntime = resolveRunRuntime({}).runtime;
  return _recoveryRuntime;
}
import {
  openLedger,
  closeForgotten,
  getRun,
  markState,
  renewLease,
  incrementRetries,
  findNonTerminal,
  findRecentTerminal,
  countNonTerminal,
  resumeInfo,
  pidAlive,
  processStartedAt,
  latestMtimeMs,
  isTerminal,
  AGENTIC_LEASE_SEC,
  resolveAgenticLiveness,
  canTransition,
  getSupervisorMeta,
  setSupervisorMeta,
  patchMeta,
  resolveProjectRoot,
  latestTraceActivity,
  stillWorking,
  type LedgerHandle,
  type RunRow,
  type RunState,
  resolveLedgerDbPath,
  killProcessTree,
  quotaWaitOf,
} from "../lib/run-ledger.ts";
import { acquireLockSync } from "../../_shared/lib/file-lock.ts";
import { quotaStop } from "../lib/quota-detector.ts";
import type { DeliveryArgs, DeliveryResult, GateOutcome } from "../lib/delivery-pipeline.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { dispatcherOwnsStall, STALLED_EXIT } from "../lib/stall-guard.ts";

const requireCjs = createRequire(import.meta.url);
const SUPERVISOR_PATH = fileURLToPath(import.meta.url);

const STALL_BUDGET_MS = resolveSetting("supervisor.stall_threshold_ms").value;   // the driver's stall budget reads the same setting
const GRACE_LEASE_SEC = 600;          // lease extension when a live run shows activity
const SWEEP_MIN_INTERVAL_MS = 5 * 60_000;
const RESUME_TIMEOUT_MS = 50 * 60_000;
const PID_EXIT_WAIT_MS = 2000;        // bounded wait for a SIGTERMed child before salvage
/** How often a still-running run reports in. The owner asked to be kept in the
 *  loop, not only told at the end: an hour of silence is indistinguishable from
 *  a dead run. Rate-limited per row, so a 120s sweep never becomes spam.
 *  0 disables it (the supervisor.progress_ping_sec setting: env
 *  NIRVANA_PROGRESS_PING_SEC, else the project or global config). */
const PROGRESS_PING_SEC = resolveSetting("supervisor.progress_ping_sec").value;

/** Why an escalated run's artifacts can never be called complete: the run was
 *  interrupted, so the file set on disk is whatever it managed to write. */
const SALVAGE_CEILING_REASON =
  "supervisor salvage: the run was interrupted, so the deliverable set is unproven; only a passing manifest verification can call it complete";

// Heavy deps (cascade-runner → host-agent-driver → …) load lazily so
// maybeSweep stays feather-weight on the nrv dispatch hot path.
function lazyCascade(): { runWithCascade: (args: any) => any } {
  return requireCjs("../lib/cascade-runner.ts");
}
function lazyDriver(): { AUTONOMOUS_DIRECTIVE: string; reapOrphanedPromptFiles: (opts?: { dir?: string; maxAgeMs?: number }) => string[] } {
  return requireCjs("../lib/host-agent-driver.ts");
}
function lazyDelivery(): typeof import("../lib/delivery-pipeline.ts") {
  return requireCjs("../lib/delivery-pipeline.ts");
}
function lazyConfig(): typeof import("../lib/harness-config.ts") {
  return requireCjs("../lib/harness-config.ts");
}

/** A row's events land in the swept project's own audit (row.project_root),
 *  not in the audit of whatever directory the sweep started in: the project's
 *  coordinator reads its own trail, and a machine-wide sweep wrote there
 *  nothing it did to that project (2026-10-14). */
function emitAudit(event: string, payload: Record<string, unknown>, row?: RunRow | null): void {
  try {
    const audit = requireCjs("../lib/audit.js");
    audit.emit(event, payload, {
      trace_id: row?.trace_id ?? undefined, project_id: row?.project_id ?? undefined,
      ...(row?.project_root ? { cwd: row.project_root } : {}),
    });
  } catch (e) {
    console.error(`[supervisor] audit emit failed for '${event}': ${(e as Error)?.message ?? e}`);
  }
}

// ── recovery seams (injectable for tests) ─────────────────────────────────

export interface RecoveryResult {
  ok: boolean;
  /** Terminal-ish outcome the sweep should record: delivered | withheld | failed,
   *  or stalled when the run's own stall guard ended it again. */
  finalState?: Extract<RunState, "delivered" | "withheld" | "failed" | "stalled">;
  detail?: string;
}

/** What the salvage of an escalated run concluded. Rides into the audit
 *  payloads, the ledger row (meta.salvage) and the human notification, so a
 *  human can decide from the message instead of doing archaeology on disk. */
export interface SalvageVerdict {
  /** true when the delivery pipeline actually judged the artifacts. */
  judged: boolean;
  /** Why nothing was judged; null when `judged`. */
  skipReason: "no_outputs_root" | "no_artifacts" | "live_writer" | "pipeline_error" | null;
  /** Non-stub artifacts found under the outputs root. */
  artifacts: number;
  /** How many of them the quality gate knows how to judge. */
  gateable: number;
  gate: GateOutcome | "fail-forced" | null;
  delivered: boolean;
  /** Completeness-ceiling reason when the ceiling bound the outcome. */
  ceiling: string | null;
  outputsRoot: string | null;
  /** Ledger state the run ended in, read back after the salvage. */
  finalState: RunState | null;
  detail: string | null;
}

export interface SweepDeps {
  handle?: LedgerHandle;
  /** Sweep every project instead of the one this process is serving. The
   *  supervisor's exception — see the PROJECT SCOPE block at the top. */
  allProjects?: boolean;
  /** Injectable clock (ms) so tests can fast-forward leases/heartbeats. */
  now?: number;
  resumeImpl?: (row: RunRow) => RecoveryResult;
  redispatchImpl?: (row: RunRow) => RecoveryResult;
  killImpl?: (pid: number) => void;
  notifyImpl?: (row: RunRow, message: string, verdict?: SalvageVerdict | null) => void;
  /** Artifact salvage at escalation (default: salvageStalledRun). */
  salvageImpl?: (row: RunRow) => SalvageVerdict;
  /** Bounded wait for a SIGTERMed child to exit before salvaging (tests: 0). */
  pidExitWaitMs?: number;
  /** Periodic "still working" notice (default: desktop notification). */
  pingImpl?: (row: RunRow, elapsedMin: number) => void;
  quiet?: boolean;
}

export interface SweepSummary {
  scanned: number;
  skipped: number;
  graced: number;
  resumed: number;
  redispatched: number;
  recovered: number;
  escalated: number;
  salvaged: number;
  /** Rows left alone because they wait for a quota reset. */
  quotaWaiting: number;
  /** Open runs nothing had touched for a week, closed (run-ledger's closeForgotten). */
  forgotten: number;
  errors: number;
}

function defaultKill(pid: number): void {
  killProcessTree(pid);
}

/** Why the salvage landed where it landed, in one human-readable clause. */
function salvageWhy(v: SalvageVerdict): string {
  if (v.ceiling) return v.gate === "not_assessed" ? "the judge could not assess every file, completeness unproven (no manifest)" : "gate passed, completeness unproven (no manifest)";
  if (v.gate === "fail") return "quality gate rejected the artifacts";
  if (v.gate === "not_assessed") return v.delivered ? "delivered with reservations: the judge could not assess every file" : "the judge could not assess every file";
  if (v.gate === "indeterminate") return "no artifact the gate knows how to judge";
  if (v.delivered) return "gate passed and the manifest proved the set complete";
  return v.detail ?? "see the audit trail";
}

const SKIP_WHY: Record<NonNullable<SalvageVerdict["skipReason"]>, string> = {
  no_outputs_root: "the ledger row has no outputs dir on disk",
  no_artifacts: "the outputs dir holds no non-stub artifact",
  live_writer: "the run's child process is still alive; judging it would race a writer",
  pipeline_error: "the delivery pipeline itself errored",
};

/** The salvage block of the escalation notice: what was found, what the gate
 *  said, what was decided, and where the files are. */
function salvageLines(v: SalvageVerdict | null | undefined): string[] {
  if (!v) return [];
  if (!v.judged) {
    return [
      `  salvage:  nothing judged — ${SKIP_WHY[v.skipReason ?? "no_artifacts"]}`,
      ...(v.outputsRoot ? [`  outputs:  ${v.outputsRoot}`] : []),
    ];
  }
  return [
    `  salvage:  ${v.artifacts} artifact(s) on disk · ${v.gateable} gateable · gate ${String(v.gate ?? "n/a").toUpperCase()}`,
    `  decision: ${v.delivered ? "DELIVERED" : "WITHHELD"} — ${salvageWhy(v)}`,
    `  outputs:  ${v.outputsRoot ?? "?"}`,
  ];
}

/** One-line salvage summary for the OS notification (no room for a block). */
function salvageOneLiner(v: SalvageVerdict | null | undefined): string {
  if (!v) return "";
  if (!v.judged) return ` — artifacts not judged (${v.skipReason ?? "unknown"})`;
  return ` — ${v.artifacts} artifact(s), gate ${String(v.gate ?? "n/a")}, ${v.delivered ? "delivered" : "WITHHELD"}`;
}

/** The boxed stderr escalation block. Exported so tests can pin its text
 *  without the osascript side effect of defaultNotify. */
export function renderEscalationNotice(row: RunRow, message: string, verdict?: SalvageVerdict | null): string {
  return [
    "",
    "╔══════════════════════════════════════════════════════════════════╗",
    "║  NIRVANA-OS SUPERVISOR — HUMAN ATTENTION REQUIRED                ║",
    "╚══════════════════════════════════════════════════════════════════╝",
    `  run:      ${row.run_id}`,
    `  target:   ${row.target_kind ?? "?"}/${row.target_slug ?? "?"}`,
    `  project:  ${row.project_id ?? "?"}`,
    `  retries:  ${row.retries}/${row.max_retries} (exhausted)`,
    `  reason:   ${message}`,
    ...salvageLines(verdict),
    `  action:   nrv revise ${row.project_id ?? "<project>"} \"<instruction>\"  ·  or: nrv supervisor status`,
    "",
  ].join("\n");
}

function defaultNotify(row: RunRow, message: string, verdict?: SalvageVerdict | null): void {
  console.error(renderEscalationNotice(row, message, verdict));
  notifyDesktop("Nirvana-OS supervisor", `Run ${row.run_id} needs attention: ${message}${salvageOneLiner(verdict)}`, outputsRootOf(row));
}

function defaultPing(row: RunRow, elapsedMin: number): void {
  notifyDesktop("Nirvana-OS", `${row.target_kind ?? "run"}/${row.target_slug ?? row.run_id}: running for ${elapsedMin} min (${row.state})`, outputsRootOf(row));
}

/** Move a run to `running` regardless of which active state it crashed in.
 *  Illegal direct hops route through `failed` (always legal from active). */
function toRunning(h: LedgerHandle, runId: string, why: string): RunRow {
  let row = getRun(h, runId)!;
  if (row.state === "running") return row;
  if (canTransition(row.state, "running")) return markState(h, runId, "running", { error: why });
  row = markState(h, runId, "failed", { error: why });
  return markState(h, runId, "running");
}

function toState(h: LedgerHandle, runId: string, target: RunState, why: string): RunRow {
  const row = getRun(h, runId)!;
  if (row.state === target) return row;
  if (canTransition(row.state, target)) return markState(h, runId, target, { error: why });
  // Route through failed when the direct hop is illegal (e.g. verifying → stalled is legal,
  // but keep this defensive for any future table change).
  const mid = markState(h, runId, "failed", { error: why });
  return canTransition(mid.state, target) ? markState(h, runId, target) : mid;
}

function hasRecentActivity(row: RunRow, now: number, budgetMs: number = STALL_BUDGET_MS): boolean {
  if (row.heartbeat_at && now - Date.parse(row.heartbeat_at) < budgetMs) return true;
  const oroot = typeof row.meta?.outputs_root === "string" ? (row.meta.outputs_root as string) : null;
  if (oroot) {
    const m = latestMtimeMs(oroot);
    if (m > 0 && now - m < budgetMs) return true;
  }
  return false;
}

/** True for a run opened by the agentic door (brief-squad / brief-business /
 *  run-track), as opposed to one this supervisor's scripted dispatch spawned. */
function isAgentic(row: RunRow): boolean {
  return row.meta?.path === "agentic";
}

/**
 * True when the live process AT `row.child_pid` is provably NOT the one the
 * ledger recorded — the OS has reused the pid for an unrelated process since.
 * `pidAlive` alone cannot see this: it only asks "does something answer at
 * this number", and a recycled pid always does.
 *
 * `child_pid_started_at` (written by run-ledger's recordChildPid, next to the
 * pid itself, at discovery time) is the fingerprint: two `ps -o lstart=`
 * reads of a process that never died agree byte for byte; a different
 * process born later almost never lands on the same start second. No
 * fingerprint on the row (recorded before this cut, or the sidecar never
 * discovered a child) or no ps on this platform → `processStartedAt` returns
 * null on one or both sides → treated as "cannot prove recycling", not as
 * "recycled": an unverifiable pid keeps today's behavior instead of gaining
 * a new way to be skipped.
 */
function pidRecycled(row: RunRow, pid: number): boolean {
  const recorded = typeof row.meta?.child_pid_started_at === "string" ? (row.meta.child_pid_started_at as string) : null;
  if (!recorded) return false;
  const current = processStartedAt(pid);
  return current !== null && current !== recorded;
}

/** Tell the owner a long run is still alive, at most once per PROGRESS_PING_SEC.
 *  The stamp lives in meta so the interval survives across sweeps and restarts;
 *  created_at seeds it, so the first ping lands one interval after the start and
 *  never at the moment of dispatch. */
function maybePing(h: LedgerHandle, row: RunRow, now: number, deps: SweepDeps): void {
  if (PROGRESS_PING_SEC <= 0) return;
  const last = Date.parse(String(row.meta?.last_ping_at ?? row.created_at ?? "")) || 0;
  if (!last || now - last < PROGRESS_PING_SEC * 1000) return;
  const started = Date.parse(String(row.created_at ?? "")) || now;
  const elapsedMin = Math.max(1, Math.round((now - started) / 60_000));
  patchMeta(h, row.run_id, { last_ping_at: new Date(now).toISOString() });
  emitAudit("x_ledger_progress_ping", { run_id: row.run_id, elapsed_min: elapsedMin, state: row.state }, row);
  (deps.pingImpl ?? defaultPing)(row, elapsedMin);
}

// ── default recovery implementations ──────────────────────────────────────

/** What the supervisor asks of a resumed run. It names no folder of its own:
 *  "writing the final files under the outputs root" sent a resumed worker to
 *  copy a whole project it was fixing into its deliverables (2026-10-14).
 *  revise.ts adds where the deliverables go and the folders the brief names. */
export const CONTINUE_PROMPT = [
  "The previous autonomous run was interrupted before completion (detected by the dispatch-ledger supervisor).",
  "Resume from where it stopped and FINISH every deliverable required by the original brief, in the places the brief names:",
  "work the brief places in another folder (a project to review or fix, a new project to create) is finished there, in place, never copied under the outputs root.",
  "Do not print a summary; deliver files.",
].join(" ");

/** cwd from which revise.ts's findSessionFile can locate the project. */
function reviseCwdFor(meta: Record<string, unknown>): string {
  const pr = typeof meta.project_root === "string" ? (meta.project_root as string) : null;
  if (pr) {
    // Rows written before the dispatch had one answer for "which project is this?" stored the
    // SCAFFOLD here (`<project>/outputs/<pid>`, or `<project>/.nirvana/outputs/<pid>`), so those
    // are still walked back. A row written since already names the project: take it as it is,
    // instead of falling through to HOME because it does not look like an outputs path.
    let d = path.dirname(pr);                       // …/outputs
    if (path.basename(d) === "outputs") {
      d = path.dirname(d);                          // base or base/.nirvana
      return path.basename(d) === ".nirvana" ? path.dirname(d) : d;
    }
    return pr;
  }
  return os.homedir();
}

function defaultResume(h: LedgerHandle, row: RunRow): RecoveryResult {
  const info = resumeInfo(h, row.run_id);
  if (!info) return { ok: false, finalState: "failed", detail: "resumeInfo: run vanished" };
  if (!info.sessionId || !info.projectId) {
    // No session to resume (crashed before session.json) → cold re-dispatch.
    return redispatchRun(h, row);
  }
  const reviseScript = path.join(import.meta.dir, "revise.ts");
  const r = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, reviseScript, info.projectId, CONTINUE_PROMPT, "--no-color"], {
    windowsHide: true,
    cwd: reviseCwdFor(info.meta),
    encoding: "utf8",
    timeout: RESUME_TIMEOUT_MS,
    // NRV_IN_SWEEP is the recursion guard AND revise.ts's signal that nobody is
    // watching: it drops its revision budget to 0 and hands the verdict back.
    env: { ...process.env, NRV_IN_SWEEP: "1" },
  });
  // revise.ts speaks the delivery pipeline's exit table (same as dispatch.ts):
  // 0 delivered · 2 withheld (gate FAIL) · 3 indeterminate (nothing judged) ·
  // anything else failed. Read the CODE — the previous version grepped stdout
  // for "gate FAIL", and prose is not a control-flow signal.
  return resumeOutcome(r.status);
}

/** revise.ts exit code → recovery outcome. Exported so the mapping is pinned by
 *  a test instead of only by a live spawn. */
export function resumeOutcome(status: number | null): RecoveryResult {
  switch (status) {
    case 0: return { ok: true, finalState: "delivered", detail: "resumed via revise session (delivered)" };
    case 2: return { ok: false, finalState: "withheld", detail: "resumed but delivery WITHHELD (revise exit 2: gate FAIL)" };
    case 3: return { ok: false, finalState: "withheld", detail: "resumed but INDETERMINATE (revise exit 3: no gateable artifact; nothing judged)" };
    // The revision met a spent quota again and recorded the reset on the row:
    // the next sweep waits for it instead of resuming.
    case 75: return { ok: false, finalState: "failed", detail: "resumed, but it stopped on a spent quota again (revise exit 75); it waits for the reset" };
    // The revision's worker stalled: the row is `stalled`, stamped for the
    // orchestrating agent, and stays that way.
    case STALLED_EXIT: return { ok: false, finalState: "stalled", detail: `resumed, but the worker stalled again (revise exit ${STALLED_EXIT}); left to the agent` };
    default: return { ok: false, finalState: "failed", detail: `revise exit ${status ?? "?"}` };
  }
}

export interface RedispatchOverrides extends Partial<DeliveryArgs> {
  /** Test seam standing in for cascade-runner's runWithCascade — the fresh run
   *  the supervisor starts. Everything else here is a DeliveryArgs override. */
  runCascadeImpl?: (args: any) => { ok: boolean; error?: string; stderr?: string; sessionId?: string | null; finalRuntime?: string; stalled?: unknown };
}

/** The pipeline's verdict, restated in the ledger/sweep vocabulary. The
 *  pipeline has ALREADY driven the row to its terminal state; this only names
 *  it for finalize() and the sweep counters, so `recovered` keeps meaning
 *  "actually delivered" and never "we ran something".
 *
 *  exit 0 delivered · 2 withheld (gate FAIL, or the ceiling when a caller sets
 *  one) · 3 indeterminate — nothing gateable was judged, so the ledger row is
 *  `withheld` with gate:"indeterminate" and NOTHING is delivered · 1 failed. */
function recoveryFromDelivery(res: DeliveryResult): RecoveryResult {
  const files = res.produced.length;
  switch (res.exitCode) {
    case 0:
      return {
        ok: true, finalState: "delivered",
        detail: `redispatched: delivered (${files} file(s), ${res.gatedFiles.length} judged, gate ${res.gateOutcome}${res.revisionsUsed ? `, ${res.revisionsUsed} revision(s)` : ""})`,
      };
    case 2:
      return {
        ok: false, finalState: "withheld",
        detail: `redispatched: WITHHELD (gate ${res.gateOutcome}, ${res.gatedFiles.length} judged, ${res.revisionsUsed} revision(s))${res.ceilingApplied ? " — completeness ceiling" : ""}`,
      };
    case 3:
      return {
        ok: false, finalState: "withheld",
        detail: `redispatched: INDETERMINATE — no gateable artifact among ${files} file(s); nothing judged, nothing delivered`,
      };
    default:
      return { ok: false, finalState: "failed", detail: "redispatched: verification found no deliverable" };
  }
}

/**
 * Re-dispatch a stalled/orphaned run, then judge what it produced through the
 * SAME delivery pipeline the dispatch path (delivery-pipeline.runDelivery) and
 * the salvage (salvageStalledRun) use — third caller, zero re-implementation.
 *
 * This used to hand-roll its own verify (a private 200-byte rule) and its own
 * gate (.md/.txt/.json only), and then FAIL OPEN: a run producing only
 * .html/.pdf/images/code was declared `delivered` with "gate indeterminate",
 * i.e. delivered without a single rubric ever running. The pipeline closes all
 * three: isDeliverable/manifest verification, the full GATEABLE_EXTS surface,
 * and exit 3 = INDETERMINATE = never delivered.
 *
 * Two policy choices distinguish this caller from the salvage:
 *
 *   - NO completeness ceiling. The ceiling encodes "the run was INTERRUPTED, so
 *     the file set on disk is whatever it managed to write" — false here: this
 *     run was started by the supervisor and returned ok, the same completion
 *     evidence the dispatch path delivers on. Capping it would make every
 *     manifest-less redispatch permanently un-deliverable and turn the
 *     never-stall guarantee into a never-deliver one. Fail-closed is preserved
 *     by the pipeline itself, not by the cap: no gateable artifact → exit 3 →
 *     withheld; gate FAIL → exit 2 → withheld.
 *   - `maxRevisions: 0`, for BUDGET — not for the read-only reason the salvage
 *     has. The sweep runs unattended, whether from `watch`'s loop or a lazy
 *     background trigger; a revision loop there spends LLM money with nobody
 *     watching, and re-triggers on the next sweep. The supervisor's job is
 *     recovery, not iterative improvement: a failing gate is WITHHELD and
 *     escalated, and the human then runs
 *     `nrv revise` deliberately. Do NOT raise this number to "make recovery
 *     work" — that is the unattended spend this zero exists to prevent.
 */
export function redispatchRun(h: LedgerHandle, row: RunRow, overrides: RedispatchOverrides = {}): RecoveryResult {
  const { runCascadeImpl, ...deliveryOverrides } = overrides;
  const meta = row.meta || {};
  const promptPath = metaStr(meta, "prompt_path");
  const briefPath = metaStr(meta, "brief_path");
  const projectDir = metaStr(meta, "project_dir");
  const projectRoot = metaStr(meta, "project_root");
  const outputsRoot = metaStr(meta, "outputs_root");
  let prompt: string | null = null;
  try { if (promptPath && fs.existsSync(promptPath)) prompt = fs.readFileSync(promptPath, "utf8"); } catch { /* fall through */ }
  let brief = "";
  try { if (briefPath && fs.existsSync(briefPath)) brief = fs.readFileSync(briefPath, "utf8"); } catch { /* keep "" */ }
  if (!prompt) prompt = brief || null;
  if (!prompt || !projectDir || !projectRoot || !outputsRoot) {
    return { ok: false, finalState: "failed", detail: "meta lacks prompt/paths; cannot re-dispatch" };
  }
  const runCascade = runCascadeImpl ?? lazyCascade().runWithCascade;
  const { AUTONOMOUS_DIRECTIVE } = lazyDriver();
  const role = restoredDispatchRole(row);
  const res = runCascade({
    runtime: (row.runtime as any) || recoveryRuntime(),
    // The original worker's restrictions, not the supervisor's own.
    ...(role ? { dispatchRole: role } : {}),
    label: restoredLabel(row),
    workspace: runFolderOf(projectDir, projectRoot) ?? undefined,
    pinned: restoredPinned(row),
    prompt,
    cwd: projectRoot,
    addDirs: [projectDir, outputsRoot],
    appendSystemPrompt: AUTONOMOUS_DIRECTIVE,
    yolo: true,
    brief: brief || prompt.slice(0, 4000),
    projectRoot,
    outputsRoot,
    projectId: row.project_id,
    taskHint: `supervisor auto-redispatch · ${row.target_slug ?? "?"}`,
    ledger: { runId: row.run_id, watchDir: outputsRoot },
  });
  // The fresh run stalled: its sidecar ended it and stamped the row. Nothing
  // to judge, and nothing for the sweep to retry.
  if (res.stalled) return { ok: false, finalState: "stalled", detail: `redispatch stalled: ${res.error ?? "no activity"}` };
  if (!res.ok) {
    const error = res.error || res.stderr || "unknown";
    // A spent quota: the row records its reset, and the next sweep waits for it.
    const q = quotaStop(error, (row.runtime as never) || null);
    if (q) patchMeta(h, row.run_id, { stop_reason: "quota", quota_reset_at: q.resetAt, quota_reset_named: q.named, quota_step: "worker" });
    return { ok: false, finalState: "failed", detail: `redispatch failed: ${error}` };
  }

  const delivery = lazyDelivery();
  const args: DeliveryArgs = {
    ...baseDeliveryArgs(h, row, brief || prompt, outputsRoot),
    sessionId: typeof res.sessionId === "string" ? res.sessionId : null,
    // The runtime the cascade actually landed on, not the one the row asked for.
    runtime: (res.finalRuntime as DeliveryArgs["runtime"]) || (row.runtime as DeliveryArgs["runtime"]) || recoveryRuntime(),
    maxRevisions: 0,
    // Unattended path stays strict: nobody is awake to read the reservations
    // note, so the owner's accept-with-reservations default (delivery-pipeline)
    // does not apply here — a failing gate is withheld and escalated, as the
    // salvage doctrine documents.
    gateExhaustedPolicy: "withhold",
    ...deliveryOverrides,
  };
  try {
    return recoveryFromDelivery(delivery.runDelivery(args));
  } catch (e) {
    return { ok: false, finalState: "failed", detail: `delivery pipeline errored: ${(e as Error)?.message ?? e}` };
  }
}

// ── the supervisor's two doors into the delivery pipeline ─────────────────

const DISPATCH_ROLES: ReadonlySet<string> = new Set(["business", "employee", "squad", "agent-x", "planner", "exec", "solo"]);

/** What the worker of this ledger row WAS, so a restarted worker is as
 *  restricted as the original. Without it the redispatch carried no role and
 *  inherited the supervisor's (the operator's: unrestricted, may open agents).
 *  The row's own `meta.dispatch_role` wins; rows written before it existed are
 *  read from what they recorded: a business run as one agent is `solo`, a
 *  squad is `squad`, the generalist is `agent-x`. null when nothing says. */
export function restoredDispatchRole(row: RunRow): DispatchRole | null {
  const meta = row.meta || {};
  const recorded = metaStr(meta, "dispatch_role");
  if (recorded && DISPATCH_ROLES.has(recorded)) return recorded as DispatchRole;
  if (row.target_kind === "squad") return "squad";
  if (row.target_kind === "agent-x") return "agent-x";
  if (row.target_kind === "business" && (meta.mode === "solo" || meta.mode === "single")) return "solo";
  return null;
}

/** The tab label the host shows for this row's worker. */
function restoredLabel(row: RunRow): string {
  if (row.target_kind === "squad") return `squad ${row.target_slug ?? "?"}`;
  if (row.target_kind === "business") return `business/${row.target_slug ?? "?"}`;
  return "agent-x";
}

/** True when the owner chose this row's runtime (flag or brief mention), as
 *  the dispatch recorded in `meta.runtime_source`: a restarted run is then
 *  pinned to it and never hands off to another vendor. */
function restoredPinned(row: RunRow): boolean {
  const source = metaStr(row.meta || {}, "runtime_source");
  return source === "flag" || source === "brief";
}

function metaStr(meta: Record<string, unknown>, key: string): string | null {
  const v = meta[key];
  return typeof v === "string" && v ? v : null;
}

/** Identity, paths, ledger and audit wiring shared by BOTH supervisor entries
 *  into the delivery pipeline (redispatchRun, salvageStalledRun). Policy —
 *  revision budget, judge mode, completeness ceiling, runtime seam — is the
 *  caller's, and each one states it right where a reader can weigh it. */
function baseDeliveryArgs(h: LedgerHandle, row: RunRow, brief: string, outputsRoot: string): DeliveryArgs {
  const meta = row.meta || {};
  const kind = row.target_kind === "business" || row.target_kind === "squad" ? row.target_kind : "agent-x";
  return {
    brief,
    outputsRoot,
    manifest: metaStr(meta, "manifest"),
    pid: row.project_id ?? row.run_id,
    slug: kind === "business" ? row.target_slug : null,
    targetKind: kind,
    runtime: (row.runtime as DeliveryArgs["runtime"]) || recoveryRuntime(),
    // The revision calls the pipeline makes run as the same kind of worker.
    ...(restoredDispatchRole(row) ? { producerRole: restoredDispatchRole(row)! } : {}),
    projectDir: metaStr(meta, "project_dir") ?? outputsRoot,
    projectRoot: metaStr(meta, "project_root") ?? outputsRoot,
    workingDir: reviseCwdFor(meta),
    config: lazyConfig().loadHarnessConfig(),
    // A part of a larger work stays one: the work is judged once, whole.
    ...(metaStr(meta, "part_of") ? { partOf: metaStr(meta, "part_of") } : {}),
    ledger: { handle: h, runId: row.run_id },
    audit: (event, payload) => emitAudit(event, payload, row),
  };
}

/** Brief text for the salvage. It only widens the deliverable floor for small
 *  files the brief named explicitly (delivery-pipeline briefNamedFiles), so an
 *  empty string is a safe, conservative fallback. */
function briefTextFor(meta: Record<string, unknown>): string {
  const pr = metaStr(meta, "project_root");
  for (const p of [metaStr(meta, "brief_path"), pr ? path.join(pr, "brief.md") : null]) {
    try { if (p && fs.existsSync(p)) return fs.readFileSync(p, "utf8"); } catch { /* try the next */ }
  }
  return "";
}

/** Bounded wait for a SIGTERMed child to actually exit. The live-pid branch
 *  signals the ledgered pid and escalates in the same breath; without this the
 *  salvage would meet a still-flushing writer and skip judging for good. */
function awaitPidExit(pid: number, budgetMs: number): void {
  const step = 100;
  for (let waited = 0; waited < budgetMs && pidAlive(pid); waited += step) Bun.sleepSync(step);
}

/**
 * Judge what an escalated run left on disk.
 *
 * The supervisor used to mark a run `stalled`, shout at a human and walk away —
 * leaving whatever artifacts existed unjudged, which is precisely the defect
 * the delivery pipeline exists to prevent, arriving through a narrower door.
 * So the escalated run walks ONCE into the SAME pipeline (verify → gate →
 * delivered | withheld | indeterminate) instead of nothing.
 *
 * Read-only by construction — the salvage never writes into the outputs dir:
 *   - `maxRevisions: 0` — the revision loop's condition is false, so no fix run;
 *   - `judge_enabled: false` — the gate runs offline heuristics, never the LLM
 *     judge whose --with-revisions loop rewrites artifacts;
 *   - `runHeadlessImpl` throws — any future path that tries to spawn a runtime
 *     from here fails loudly instead of racing a live writer;
 *   - a live ledgered child aborts the salvage outright (`live_writer`).
 *
 * And it can never over-claim: `completenessCeiling` caps the outcome at
 * `withheld` unless a manifest verification proves the deliverable set complete
 * (see DeliveryArgs.completenessCeiling).
 */
export function salvageStalledRun(h: LedgerHandle, row: RunRow, overrides: Partial<DeliveryArgs> = {}): SalvageVerdict {
  const meta = row.meta || {};
  const outputsRoot = metaStr(meta, "outputs_root");
  const verdict: SalvageVerdict = {
    judged: false, skipReason: null, artifacts: 0, gateable: 0, gate: null,
    delivered: false, ceiling: null, outputsRoot, finalState: row.state, detail: null,
  };
  if (!outputsRoot || !fs.existsSync(outputsRoot)) return { ...verdict, skipReason: "no_outputs_root" };

  // Second guard behind the call site (see escalate): never judge files a live
  // child may still be writing.
  const pid = row.child_pid ?? 0;
  if (pid > 0 && pidAlive(pid)) return { ...verdict, skipReason: "live_writer" };

  const delivery = lazyDelivery();
  const brief = briefTextFor(meta);
  const artifacts = delivery.candidateArtifacts(outputsRoot, brief);
  if (artifacts.length === 0) return { ...verdict, skipReason: "no_artifacts" };

  const base = baseDeliveryArgs(h, row, brief, outputsRoot);
  const cfg = base.config;
  const args: DeliveryArgs = {
    ...base,
    maxRevisions: 0,
    // Unattended path stays strict: nobody is awake to read the reservations
    // note, so the owner's accept-with-reservations default (delivery-pipeline)
    // does not apply here — a failing gate is withheld and escalated, as the
    // salvage doctrine documents.
    gateExhaustedPolicy: "withhold",
    config: { ...cfg, quality_gate: { ...cfg.quality_gate, judge_enabled: false } },
    completenessCeiling: { reason: SALVAGE_CEILING_REASON },
    runHeadlessImpl: (() => { throw new Error("supervisor salvage is read-only: no runtime spawn"); }) as any,
    ...overrides,
  };

  try {
    const res = delivery.runDelivery(args);
    return {
      ...verdict, judged: true, artifacts: artifacts.length, gateable: res.gatedFiles.length,
      gate: res.gateOutcome, delivered: res.delivered, ceiling: res.ceilingApplied,
      detail: `exit ${res.exitCode}`,
    };
  } catch (e) {
    return { ...verdict, skipReason: "pipeline_error", artifacts: artifacts.length, detail: (e as Error)?.message ?? String(e) };
  }
}

/** The salvage verdict as audit/meta fields — one shape, three consumers. */
function salvageFields(v: SalvageVerdict): Record<string, unknown> {
  return {
    salvage_judged: v.judged,
    salvage_skip_reason: v.skipReason,
    artifacts: v.artifacts,
    gateable: v.gateable,
    gate: v.gate,
    delivered: v.delivered,
    ceiling: v.ceiling,
    outputs_root: v.outputsRoot,
    final_state: v.finalState,
    detail: v.detail,
  };
}

// ── the sweep ─────────────────────────────────────────────────────────────

/**
 * Cross-process sweep lock. TWO triggers can fire at once: an `nrv supervisor
 * watch` loop running in one terminal and the lazy maybeSweep() a user
 * command spawns in another. Without a lock both sweeps see the same row and
 * both act on it — two re-dispatches of the same work, paid twice, writing
 * into the SAME outputs dir concurrently, which corrupts the artifacts the
 * recovery exists to save. `last_sweep_at` only throttles the lazy trigger;
 * it cannot bind a `watch` loop running as a separate process.
 *
 * Try-lock semantics, not wait: a sweeper that finds the lock held returns
 * immediately, because the holder is already doing this exact work. Stale locks
 * (crashed sweeper) are reclaimed by file-lock's pid+mtime check — a recovery
 * can legitimately run for many minutes, so the staleness window is generous.
 */
const SWEEP_LOCK_STALE_MS = 30 * 60_000;

/**
 * How wide this supervisor invocation looks — the one place that decides it.
 * See the PROJECT SCOPE block at the top of the file: the flag wins, a
 * resolvable project scopes to itself, and a supervisor with no project at
 * all stays machine-wide rather than quietly recovering nothing.
 */
export function resolveSweepScope(flagged: boolean, quiet = false): { allProjects: boolean; projectRoot: string | null } {
  if (flagged) return { allProjects: true, projectRoot: null };
  const projectRoot = resolveProjectRoot();
  if (projectRoot) return { allProjects: false, projectRoot };
  if (!quiet) {
    console.error(
      "[supervisor] no project root here (no NIRVANA_PROJECT_ROOT, no marker above the cwd) — " +
      "sweeping ALL projects. Pass --all-projects to say so explicitly, or run from inside a project to scope it.",
    );
  }
  return { allProjects: true, projectRoot: null };
}

export function sweep(deps: SweepDeps = {}): SweepSummary {
  const summary: SweepSummary = { scanned: 0, skipped: 0, graced: 0, resumed: 0, redispatched: 0, recovered: 0, escalated: 0, salvaged: 0, quotaWaiting: 0, forgotten: 0, errors: 0 };
  // deps.handle => a test drives its own ledger; skip the global lock so
  // in-process tests never contend with a real sweeper on this machine.
  if (deps.handle) return sweepLocked(deps, summary);
  let lock: { release(): void };
  try {
    lock = acquireLockSync(resolveLedgerDbPath(), { timeoutMs: 0, staleMs: SWEEP_LOCK_STALE_MS });
  } catch {
    console.error("[supervisor] another sweep is in progress — skipping this one");
    return summary;
  }
  try { return sweepLocked(deps, summary); }
  finally { lock.release(); }
}

function sweepLocked(deps: SweepDeps, summary: SweepSummary): SweepSummary {
  let h: LedgerHandle;
  try { h = deps.handle ?? openLedger(); } catch (e) {
    console.error(`[supervisor] cannot open ledger: ${(e as Error)?.message ?? e}`);
    summary.errors++;
    return summary;
  }
  const now = deps.now ?? Date.now();
  // What nobody came back to in a week is closed first: it is not taken up again by a dispatch of today.
  try { summary.forgotten = closeForgotten(h, { allProjects: deps.allProjects, now }).length; } catch (e) {
    console.error(`[supervisor] closing the forgotten runs failed: ${(e as Error)?.message ?? e}`);
  }
  let rows: RunRow[] = [];
  try { rows = findNonTerminal(h, { allProjects: deps.allProjects }); } catch (e) {
    console.error(`[supervisor] ledger query failed: ${(e as Error)?.message ?? e}`);
    summary.errors++;
    return summary;
  }
  for (const row of rows) {
    summary.scanned++;
    try { sweepOne(h, row, now, deps, summary); }
    catch (e) {
      summary.errors++;
      console.error(`[supervisor] sweep of ${row.run_id} failed: ${(e as Error)?.message ?? e}`);
    }
  }
  // Process-wide cleanup for prompt/directive temp files a killed dispatch
  // process never got to remove itself (see reapOrphanedPromptFiles): a
  // process.on('SIGTERM') handler cannot preempt a blocking spawnSync, so the
  // creator's own finally is structurally unable to run when the supervisor's
  // kill above lands mid-call. This sweeper is a different, later-running
  // process, so it reaps what that one could not.
  try {
    const reaped = lazyDriver().reapOrphanedPromptFiles();
    if (reaped.length) emitAudit("x_ledger_tmp_reaped", { count: reaped.length, files: reaped });
  } catch (e) {
    console.error(`[supervisor] tmp-file reap failed: ${(e as Error)?.message ?? e}`);
  }
  try { setSupervisorMeta(h, "last_sweep_at", String(Date.now())); } catch { /* bookkeeping only */ }
  return summary;
}

function sweepOne(h: LedgerHandle, row: RunRow, now: number, deps: SweepDeps, summary: SweepSummary): void {
  // Already escalated: a human owns it now. Re-notifying every sweep would be
  // notification spam, not supervision — so a stalled row is swept exactly
  // ONCE more, and only to salvage the artifacts it left behind (rows escalated
  // before salvage existed, or escalated while a writer was still alive).
  // meta.salvaged is that one-shot record; after it the row is skipped forever.
  // The skip is per-row, so it can never hide a NEW stalled run: that row
  // carries no meta.salvaged and gets its own escalation.
  if (row.state === "stalled") {
    if (row.meta?.salvaged) { summary.skipped++; return; }
    escalate(h, row, deps, summary, String(row.last_error || "stalled run; retries exhausted").replace(/^supervisor:\s*/, ""));
    return;
  }
  const lease = row.lease_expires_at ? Date.parse(row.lease_expires_at) : 0;
  if (lease > now) { maybePing(h, row, now, deps); summary.skipped++; return; }

  // One owner per phase: while its dispatcher is alive, the dispatcher's own
  // stall guard (stall-guard.ts) decides whether the run is stuck, with every
  // signal the run has, and ends it with exit 76 when it is. The lease alone
  // would have killed healthy runs that were silent 47 to 72 minutes. The
  // supervisor steps in only when the run has shown no sign of life for longer
  // than the stall threshold plus a grace: a wedged dispatcher or sidecar.
  if (dispatcherOwnsStall(row, now)) {
    if (row.meta?.dispatcher_owned_noted !== row.lease_expires_at) {
      patchMeta(h, row.run_id, { dispatcher_owned_noted: row.lease_expires_at });
      emitAudit("x_ledger_dispatcher_owns_stall", { run_id: row.run_id, dispatcher_pid: row.meta?.dispatcher_pid ?? null, heartbeat_at: row.heartbeat_at }, row);
    }
    maybePing(h, row, now, deps);
    summary.skipped++;
    return;
  }

  const pid = row.child_pid ?? 0;
  // NEVER touch ourselves or our parent, no matter what the ledger says.
  if (pid && (pid === process.pid || pid === process.ppid)) {
    console.error(`[supervisor] self-guard: run ${row.run_id} claims pid ${pid} (this process/parent); skipping`);
    emitAudit("x_ledger_self_guard_skip", { run_id: row.run_id, pid }, row);
    summary.skipped++;
    return;
  }

  // An AGENTIC run is orchestrated inside a live agent session — nothing here is
  // a child of ours. Both scripted recoveries are wrong for it: there is no pid
  // we own to signal (the ledger deliberately records none, so a recycled pid can
  // never get a stranger's process SIGTERMed), and there is no prompt or session
  // to relaunch from. The third door is the right one: judge what it left on disk
  // and tell the human. So it escalates on the first expired lease instead of
  // burning two retries against recoveries that cannot apply — and, crucially, it
  // consults the trace's proof of life FIRST, which the pid-less path below never
  // would: the row's own beats, the child runs its employee dispatched, the hook
  // activity of the session, and only then the files under outputs_root
  // (resolveAgenticLiveness). A business that delegates writes nothing under its
  // own dir while its squad works; judged by that dir alone it was escalated
  // while working.
  //
  // It also asks the liveness question on the right scale. The 5-minute stall
  // budget belongs to a driver that heartbeats every few seconds; an agentic run
  // has no heartbeat at all, and a squad legitimately thinks for ten minutes
  // between writes. Judged by that budget it would be declared dead while
  // working. So the window here is the lease itself: "anything at all since we
  // last looked?" — and a yes buys another full lease.
  if (isAgentic(row)) {
    const life = resolveAgenticLiveness(h, row, now, AGENTIC_LEASE_SEC * 1000);
    if (life.alive) {
      renewLease(h, row.run_id, AGENTIC_LEASE_SEC);
      emitAudit("x_ledger_grace_extended", {
        run_id: row.run_id, lease_sec: AGENTIC_LEASE_SEC, path: "agentic",
        liveness_source: life.source, liveness_at: new Date(life.at).toISOString(), child_run_id: life.childRunId,
      }, row);
      summary.graced++;
      return;
    }
    escalate(h, row, deps, summary, "agentic run stopped reporting (no heartbeat, no child run, no hook activity, no file activity)");
    return;
  }

  const rawAlive = pid > 0 && pidAlive(pid);
  // A pid that answers is not proof it is OUR pid: the process that used to
  // live there can have exited between the last observation and this sweep,
  // and the OS is free to hand the same number to anything spawned since.
  // Signaling it then would SIGTERM a stranger. A recycled pid is treated as
  // the dead-pid case below (orphaned → auto-resume), never as "alive, kill
  // it" — the class of failure the owner asked to be named explicitly.
  const recycled = rawAlive && pidRecycled(row, pid);
  if (recycled) {
    emitAudit("x_ledger_pid_recycled_skip", { run_id: row.run_id, pid, recorded_started_at: row.meta?.child_pid_started_at ?? null }, row);
  }
  const alive = rawAlive && !recycled;

  // A run stopped by a spent quota waits for the reset. Resumed before it, it
  // meets the same limit, burns a retry and is withheld for findings it could
  // never have fixed: on 2026-10-14 a sweep resumed one 16 minutes before the
  // reset its own error named. No retry is spent while it waits.
  // A part of a plan stopped on a quota goes on with its plan, also after the
  // reset (`nrv multi-target run --retry-failed`, which whoever follows the
  // plan starts): resumed alone it would run beside the plan's own new
  // attempt, or against the person who said the plan waits.
  if (!alive && typeof row.meta?.plan_node === "string" && row.meta?.stop_reason === "quota") {
    summary.quotaWaiting++;
    return;
  }
  if (!alive) {
    const wait = quotaWaitOf(row, now);
    if (wait) {
      if (row.meta?.quota_wait_noted !== wait.resetAt) {
        patchMeta(h, row.run_id, { quota_wait_noted: wait.resetAt });
        emitAudit("x_ledger_quota_wait", { run_id: row.run_id, reset_at: wait.resetAt, reset_named: wait.named, hint: wait.hint, retries: row.retries, max_retries: row.max_retries }, row);
      }
      summary.quotaWaiting++;
      return;
    }
  }

  if (alive) {
    // One more activity check before any signal — a healthy long-thinking run
    // must never be killed for a merely-expired lease.
    if (hasRecentActivity(row, now)) {
      renewLease(h, row.run_id, GRACE_LEASE_SEC);
      emitAudit("x_ledger_grace_extended", { run_id: row.run_id, lease_sec: GRACE_LEASE_SEC }, row);
      summary.graced++;
      return;
    }
    // Truly stalled with a live pid: SIGTERM the LEDGERED pid only, mark
    // failed, then fail over via the cascade (fresh runtime, fresh prompt).
    (deps.killImpl ?? defaultKill)(pid);
    toState(h, row.run_id, "failed", `supervisor: stalled >${STALL_BUDGET_MS}ms with live pid ${pid}; SIGTERM sent`);
    let fresh = getRun(h, row.run_id)!;
    if (fresh.retries >= fresh.max_retries) { escalate(h, fresh, deps, summary, "stalled with live pid; retries exhausted"); return; }
    incrementRetries(h, row.run_id);
    toRunning(h, row.run_id, "supervisor redispatch attempt");
    emitAudit("x_ledger_redispatched", { run_id: row.run_id, attempt: fresh.retries + 1, prev_pid: pid }, row);
    summary.redispatched++;
    const res = recovering(h, row.run_id, () => (deps.redispatchImpl ?? ((r: RunRow) => redispatchRun(h, r)))(getRun(h, row.run_id)!));
    finalize(h, row.run_id, res, summary);
    return;
  }

  // Lease expired and the driving process is DEAD: the run was orphaned.
  if (row.retries >= row.max_retries) { escalate(h, row, deps, summary, "orphaned run; retries exhausted"); return; }
  incrementRetries(h, row.run_id);
  markResumed(row, new Date(now).toISOString());
  toRunning(h, row.run_id, "supervisor auto-resume attempt");
  emitAudit("x_ledger_auto_resumed", { run_id: row.run_id, attempt: row.retries + 1, session_id: row.session_id }, row);
  summary.resumed++;
  const res = recovering(h, row.run_id, () => (deps.resumeImpl ?? ((r: RunRow) => defaultResume(h, r)))(getRun(h, row.run_id)!));
  finalize(h, row.run_id, res, summary);
}

/** Taking up again a run whose account says it waits on a spent quota: `resumed_at`
 *  in its `_STATUS.json` says when, at once, so whoever follows the run (the
 *  desktop's bell) can tell it goes on now, and not only once it ended. The rest
 *  stays as the stop wrote it until the resumed run writes its own account at its
 *  end. Any other account is left as it is. */
export function markResumed(row: Pick<RunRow, "meta">, at: string): boolean {
  const root = outputsRootOf(row);
  if (!root) return false;
  const file = path.join(root, "_STATUS.json");
  try {
    const status = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
    if (!status || status.state !== "quota_wait") return false;
    fs.writeFileSync(file, JSON.stringify({ ...status, resumed_at: at }, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Run a recovery with the row saying which process is recovering it, so
 *  `nrv run-track stop` can reach this sweep and what it spawned
 *  (run-ledger.ts runProcesses) while the pids on the row are stale. */
function recovering<T>(h: LedgerHandle, runId: string, fn: () => T): T {
  try { patchMeta(h, runId, { recovering: true, recovered_by_pid: process.pid, recovered_by_started_at: processStartedAt(process.pid) }); } catch { /* bookkeeping only */ }
  try { return fn(); }
  finally { try { if (getRun(h, runId)) patchMeta(h, runId, { recovering: false }); } catch { /* bookkeeping only */ } }
}

function finalize(h: LedgerHandle, runId: string, res: RecoveryResult, summary: SweepSummary): void {
  const target = res.finalState ?? (res.ok ? "delivered" : "failed");
  const row = getRun(h, runId);
  if (!row) return;
  // A stall the run's own guard confirmed stays a stall: it is the
  // orchestrating agent's to act on (meta.salvaged), never a retry.
  if (row.state === "stalled" && row.meta?.stall) {
    emitAudit("x_ledger_recovery_result", { run_id: runId, ok: false, final_state: row.state, detail: res.detail ?? null }, row);
    return;
  }
  // A recovery that walked the delivery pipeline (redispatchRun) has ALREADY
  // driven the row to its terminal state. Record what the ledger says instead
  // of re-transitioning it — but still emit the recovery result and count it,
  // or the sweep would report `recovered=0` for the runs it actually saved.
  const finalState = isTerminal(row.state) || row.state === target
    ? row.state
    : toState(h, runId, target, res.detail ?? "").state;
  emitAudit("x_ledger_recovery_result", { run_id: runId, ok: res.ok, final_state: finalState, detail: res.detail ?? null }, row);
  if (res.ok) summary.recovered++;
}

function escalate(h: LedgerHandle, row: RunRow, deps: SweepDeps, summary: SweepSummary, reason: string): void {
  toState(h, row.run_id, "stalled", `supervisor: ${reason}`);
  // Idempotence stamp written BEFORE the salvage: sweepOne skips a row that
  // carries meta.salvaged, so a crash mid-salvage can never become a re-judge
  // loop on the next sweep.
  patchMeta(h, row.run_id, { salvaged: true, salvaged_at: new Date().toISOString() });

  // ── salvage ────────────────────────────────────────────────────────────
  // Confined to this function BY CONSTRUCTION, and this function is reached
  // from exactly three places in sweepOne — the dead-pid exhaustion branch,
  // the live-pid exhaustion branch (after the SIGTERM) and the
  // already-stalled-never-salvaged branch — each of which `return`s
  // immediately. The recovery seams (resumeImpl / redispatchImpl) live in the
  // NOT-exhausted branches, which return before ever reaching here, so no
  // re-dispatch can be writing into the outputs dir while the gate reads it.
  // The bounded wait below closes the one gap the control flow leaves: a
  // SIGTERMed child that has not finished dying yet.
  const pid = row.child_pid ?? 0;
  if (pid > 0) awaitPidExit(pid, deps.pidExitWaitMs ?? PID_EXIT_WAIT_MS);
  const salvage = deps.salvageImpl ?? ((r: RunRow) => salvageStalledRun(h, r, {
    log: deps.quiet ? () => {} : (l: string) => console.error(l),
    warn: deps.quiet ? () => {} : (l: string) => console.error(l),
  }));
  const verdict = salvage(getRun(h, row.run_id) ?? row);

  // The salvage may have driven the row to a terminal state (delivered /
  // withheld). Any other state goes back to `stalled`: an escalated run is
  // never left looking recoverable to the next sweep.
  const after = getRun(h, row.run_id);
  if (after && !isTerminal(after.state) && after.state !== "stalled") {
    toState(h, row.run_id, "stalled", `supervisor: ${reason}`);
  }
  verdict.finalState = (getRun(h, row.run_id) ?? row).state;
  if (verdict.judged) summary.salvaged++;
  patchMeta(h, row.run_id, { salvage: salvageFields(verdict) });
  emitAudit("x_ledger_salvage_result", { run_id: row.run_id, reason, ...salvageFields(verdict) }, row);

  // Escalation is ENRICHED by the salvage, never replaced by it: every channel
  // still fires, now carrying the verdict.
  // human_notification_required is in the audit enum; the ledger trail gets
  // the x_ variant too so `grep x_ledger_` tells the whole recovery story.
  emitAudit("human_notification_required", {
    run_id: row.run_id, reason, retries: row.retries, max_retries: row.max_retries,
    target_slug: row.target_slug, target_kind: row.target_kind,
    ...salvageFields(verdict),
  }, row);
  emitAudit("x_ledger_notify_human", { run_id: row.run_id, reason, ...salvageFields(verdict) }, row);
  (deps.notifyImpl ?? defaultNotify)(row, reason, verdict);
  summary.escalated++;
}

// ── lazy sweep (wired into nrv dispatch; never into a lookup) ──

/** <20ms when nothing pending: one supervisor_meta read + one indexed COUNT.
 *  When runs are pending and the last sweep is >5 min old, spawns a DETACHED
 *  background `supervisor sweep --quiet` (recovery may run LLMs — it must
 *  never block the user's command). Guards: NRV_SUPERVISOR=0 opt-out,
 *  NRV_IN_SWEEP=1 recursion guard. Returns true when a sweep was spawned.
 *
 *  Only the dispatch's own project is swept. A dispatch from a folder outside
 *  any project sweeps NOTHING: on 2026-10-14 an unrelated test dispatch from a
 *  bare folder started a machine-wide sweep that resumed a client's run in
 *  another project, on that client's spent quota. The machine-wide sweep is
 *  for whoever asks for it (`nrv supervisor sweep --all-projects`, `watch`). */
export function maybeSweep(): boolean {
  try {
    if (process.env.NRV_SUPERVISOR === "0" || process.env.NRV_IN_SWEEP === "1") return false;
    if (!resolveProjectRoot()) return false;
    const h = openLedger();
    const last = getSupervisorMeta(h, "last_sweep_at");
    if (last && Date.now() - Number(last) < SWEEP_MIN_INTERVAL_MS) return false;
    setSupervisorMeta(h, "last_sweep_at", String(Date.now()));
    // Count what the child will actually sweep. Counting a different scope than
    // the one it sweeps is how a pending run gets skipped forever.
    if (countNonTerminal(h, { allProjects: false }) === 0) return false;
    const child = spawn(process.execPath, [...ENGINE_BUN_ARGS, SUPERVISOR_PATH, "sweep", "--quiet", "--inner"], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, NRV_IN_SWEEP: "1" },
    });
    child.unref();
    return true;
  } catch (e) {
    console.error(`[supervisor] maybeSweep failed: ${(e as Error)?.message ?? e}`);
    return false;
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────

// How far back "what is it doing" is allowed to reach. Generous on purpose:
// a STALLED row is exactly the case where the last real action is old, and
// the honest answer to "what was it doing" is that action, not a blank —
// only a row with no matching event AT ALL renders UNKNOWN_DOING. This is a
// different budget from resolveAgenticLiveness's AGENTIC_LEASE_SEC window,
// which answers a different question ("is it alive right now").
const DOING_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Event families that answer "what is this run doing" — hook-level activity
 *  (tool/file/bash, keyed by the Claude Code session, matched via
 *  run-ledger's hookEventOfRun) plus the coarser harness-level milestones a
 *  hook never emits (dispatch_*, gate_*, delivered, …), which DO carry the
 *  ledger's own trace_id. Both are ACTIVITY_EVENTS_HOOK ∪ the milestones,
 *  because latestTraceActivity's matcher (hookEventOfRun) already knows how
 *  to find either kind — the ID match handles the milestones, the path-prefix
 *  fallback handles the hook events a session tags with its own id. */
const DOING_EVENTS: ReadonlySet<string> = new Set([
  "tool_invoked", "artifact_touched", "bash_completed",
  "dispatch_squad", "dispatch_business", "routing_decision",
  "gate_passed", "gate_failed", "verify_passed", "delivered",
]);

function shortPath(p: unknown): string {
  const s = typeof p === "string" ? p : "";
  return s.split(/[\\/]/).pop() || s;
}

/** One honest line for an activity event. Exported so a test can pin the
 *  wording without spinning up a ledger or an audit log. */
export function describeActivity(ev: Record<string, any>): string {
  switch (ev.event) {
    case "artifact_touched": return `${ev.action || "edit"}: ${shortPath(ev.file_path)}`;
    case "tool_invoked": return `tool: ${ev.action || ev.tool_name || "?"}${ev.file_path ? " " + shortPath(ev.file_path) : ""}`;
    case "bash_completed": return `bash: ${String(ev.command || "").slice(0, 40)}`;
    case "dispatch_squad": return `dispatched squad ${ev.squad_slug || ev.target?.squad || ""}`.trim();
    case "dispatch_business": return `dispatched business ${ev.business_slug || ev.target?.business || ""}`.trim();
    case "routing_decision": return `routing: ${ev.target_id || ev.target?.squad || ev.target?.business || "?"}`;
    case "gate_passed": return "gate passed";
    case "gate_failed": return "gate failed, revising";
    case "verify_passed": return "verifying";
    case "delivered": return "delivered";
    default: return String(ev.event || "").replace(/_/g, " ");
  }
}

/** The label this codebase already agreed on for "we could not determine
 *  this" (lib/glance/views/absence.js's UNKNOWN_LABEL) — a measured absence
 *  reads differently from an unmeasured one, and inventing progress is worse
 *  than admitting we don't know. */
const UNKNOWN_DOING = "—";

/** Last activity for this row, or UNKNOWN_DOING when the audit trail has
 *  nothing to say. Thin wrapper around run-ledger's latestTraceActivity —
 *  the same scan resolveAgenticLiveness already trusts for "is this run
 *  alive", reused here for "what did it last do" instead of reinvented. */
function doingFor(row: RunRow, now: number): string {
  const found = latestTraceActivity(row, now, DOING_WINDOW_MS, DOING_EVENTS);
  return found ? describeActivity(found.event) : UNKNOWN_DOING;
}

/** Table body shared by the one-shot and `--follow` renders. Prints nothing
 *  and returns 0 when the ledger is clean — the caller decides what a "empty"
 *  render means (exit vs. keep polling). */
function printStatusTable(where: string, rows: RunRow[]): number {
  if (rows.length === 0) { console.log(`supervisor: no non-terminal runs in ${where}. Ledger is clean.`); return 0; }
  console.log(`scope: ${where}`);
  const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
  console.log(
    pad("RUN", 24) + pad("STATE", 11) + pad("TARGET", 26) + pad("DOING", 34) + pad("PID", 8)
    + pad("RETRIES", 8) + pad("LEASE EXPIRES", 22) + "LAST HEARTBEAT",
  );
  const now = Date.now();
  for (const r of rows) {
    const leaseMs = r.lease_expires_at ? Date.parse(r.lease_expires_at) : 0;
    const lease = r.lease_expires_at ? `${r.lease_expires_at.slice(11, 19)}Z${leaseMs < now ? " EXPIRED" : ""}` : "(none)";
    const alive = r.child_pid && pidAlive(r.child_pid) ? "" : r.child_pid ? " dead" : "";
    console.log(
      pad(r.run_id, 24) + pad(r.state, 11) + pad(`${r.target_kind ?? "?"}/${r.target_slug ?? "?"}`, 26)
      + pad(doingFor(r, now), 34) + pad(`${r.child_pid ?? "-"}${alive}`, 8)
      + pad(`${r.retries}/${r.max_retries}`, 8) + pad(lease, 22)
      + (r.heartbeat_at ? `${r.heartbeat_at.slice(11, 19)}Z` : "(never)"),
    );
  }
  return rows.length;
}

/** `status` and `status --follow` share this: open the ledger (cheap — cached
 *  by path, see run-ledger's openLedger), read the non-terminal rows for this
 *  scope, print the table. */
function renderStatusOnce(allProjects: boolean): number {
  const h = openLedger();
  const scope = resolveSweepScope(allProjects);
  const rows = findNonTerminal(h, { allProjects: scope.allProjects });
  const where = scope.allProjects ? "all projects" : scope.projectRoot;
  return printStatusTable(where, rows);
}

/** `nrv supervisor status --follow` — a plain re-render loop, no daemon and no
 *  spawned process: same read-only table as the one-shot render, on a timer.
 *
 *  `await Bun.sleep`, never `Bun.sleepSync`, and that choice is load-bearing:
 *  `sleepSync` blocks the event loop, so a `process.on("SIGINT", …)` handler
 *  registered anywhere in this process cannot run until the blocking call
 *  returns — Ctrl-C stops being instant and starts being "whenever the
 *  current tick ends", which is exactly the class of Ctrl-C defect this
 *  engine has already spent a cut chasing. An async sleep keeps the loop
 *  cooperative, so the handler below fires within the same tick it arrives
 *  in, and the process holds nothing across it (no lock, no open file, no
 *  child) — the exit is instant and there is nothing left to clean up. */
async function followStatus(allProjects: boolean, intervalSec: number): Promise<never> {
  console.log(`supervisor status --follow — refreshing every ${intervalSec}s (Ctrl-C to stop)\n`);
  const stop = () => { console.log("\nsupervisor status --follow: stopped."); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  for (;;) {
    console.log(`---- ${new Date().toISOString()} ----`);
    renderStatusOnce(allProjects);
    console.log("");
    await Bun.sleep(intervalSec * 1000);
  }
}

/** One row as `status --json` prints it. `gate` and `outputs_root` are what
 *  the delivery pipeline recorded on the row; null when it recorded none.
 *  `in_progress` is the ledger's own liveness reading (stillWorking): an open
 *  row whose processes are gone and whose lease ran out is not in progress. */
export function statusJsonRow(r: RunRow): Record<string, unknown> {
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    run_id: r.run_id, trace_id: r.trace_id, project_id: r.project_id, project_root: r.project_root,
    target_kind: r.target_kind, target_slug: r.target_slug, state: r.state, in_progress: stillWorking(r),
    gate: text(r.meta?.gate), outputs_root: text(r.meta?.outputs_root) ?? text(r.meta?.project_dir),
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

/** `nrv supervisor status --json [--recent=<n>]`: the open runs, then the
 *  `n` newest ended ones, as one JSON object on stdout. Read-only, like the
 *  table; a host surface (the Orca plugin) reads it instead of the table. */
export function statusJson(allProjects: boolean, recent: number, handle: LedgerHandle = openLedger()): { scope: string; runs: Record<string, unknown>[] } {
  const scope = resolveSweepScope(allProjects, true);
  const opts = scope.allProjects ? { allProjects: true } : { projectRoot: scope.projectRoot };
  const rows = [...findNonTerminal(handle, opts).reverse(), ...(recent > 0 ? findRecentTerminal(handle, recent, opts) : [])];
  return { scope: scope.allProjects ? "all projects" : scope.projectRoot!, runs: rows.map(statusJsonRow) };
}

function cliStatus(allProjects: boolean): number {
  renderStatusOnce(allProjects);
  console.log("\nfollow live:  nrv supervisor status --follow   ·   watch one run's raw events:  nrv watch --trace <run>");
  return 0;
}

/**
 * `nrv supervisor sweep` in the foreground, stoppable. The sweep itself is
 * synchronous (a resume is a `spawnSync` of revise.ts that can run for most of
 * an hour), and a blocked event loop runs no signal handler: SIGTERM ended the
 * sweep and left its revise and the judge under it running (2026-10-14, the
 * coordinator had to walk the process tree by hand). So the sweep runs in a
 * child (`sweep --inner`), and this process only waits: Ctrl+C, SIGTERM or
 * SIGHUP end the child's whole tree (killProcessTree), then this process,
 * always with exit 0 like any sweep. The lazy sweep spawns `--inner` directly.
 */
function sweepStoppable(args: string[]): void {
  const child = spawn(process.execPath, [...ENGINE_BUN_ARGS, SUPERVISOR_PATH, "sweep", "--inner", ...args.filter(a => a !== "--inner")], {
    windowsHide: true,
    stdio: "inherit",
    env: { ...process.env, NRV_IN_SWEEP: "1" },
  });
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.error(`\n[supervisor] ${signal}: ending the sweep and everything it started`);
    const ended = child.pid ? killProcessTree(child.pid) : [];
    const deadline = Date.now() + 5_000;
    const check = setInterval(() => {
      const alive = ended.filter(pidAlive);
      if (alive.length && Date.now() < deadline) return;
      for (const pid of alive) killProcessTree(pid, "SIGKILL");
      clearInterval(check);
      process.exit(0);
    }, 100);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    try { process.on(signal, () => stop(signal)); } catch { /* SIGHUP is not catchable everywhere */ }
  }
  child.on("exit", () => { if (!stopping) process.exit(0); });
  child.on("error", (e) => { console.error(`[supervisor] sweep could not start: ${e.message}`); process.exit(0); });
}

function argValue(name: string, fallback?: string): string | undefined {
  const eq = process.argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.split("=").slice(1).join("=");
  const i = process.argv.indexOf(name);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return fallback;
}

if (import.meta.main) {
  const sub = process.argv[2] ?? "status";
  const quiet = process.argv.includes("--quiet");
  const allProjects = process.argv.includes("--all-projects");
  switch (sub) {
    case "sweep": {
      if (!process.argv.includes("--inner")) { sweepStoppable(process.argv.slice(3)); break; }
      // Anything spawned below must not recursively trigger maybeSweep.
      process.env.NRV_IN_SWEEP = "1";
      try {
        const s = sweep({ quiet, allProjects: resolveSweepScope(allProjects, quiet).allProjects });
        if (!quiet) {
          console.log(`sweep: scanned=${s.scanned} skipped=${s.skipped} graced=${s.graced} resumed=${s.resumed} redispatched=${s.redispatched} recovered=${s.recovered} escalated=${s.escalated} salvaged=${s.salvaged} quota_waiting=${s.quotaWaiting} forgotten=${s.forgotten} errors=${s.errors}`);
        }
      } catch (e) {
        console.error(`[supervisor] sweep crashed: ${(e as Error)?.message ?? e}`);
      }
      process.exit(0); // sweep ALWAYS exits 0 (anti-respawn guard)
    }
    case "status": {
      if (process.argv.includes("--json")) {
        const recent = Math.min(200, Math.max(0, parseInt(argValue("--recent", "0") || "0", 10) || 0));
        console.log(JSON.stringify(statusJson(allProjects, recent)));
        process.exit(0);
      }
      if (process.argv.includes("--follow")) {
        const intervalSec = Math.max(2, parseInt(argValue("--interval", "5") || "5", 10));
        // Fire-and-forget: followStatus is async (it awaits between ticks so
        // Ctrl-C stays responsive — see its own comment), so without this
        // `else` execution would fall straight through to the one-shot
        // `cliStatus` call below and exit after a single tick.
        followStatus(allProjects, intervalSec);
      } else {
        process.exit(cliStatus(allProjects));
      }
      break;
    }
    case "watch": {
      const intervalSec = Math.max(10, parseInt(argValue("--interval", "120") || "120", 10));
      process.env.NRV_IN_SWEEP = "1";
      const watchScope = resolveSweepScope(allProjects, quiet);
      console.log(`supervisor watch — sweeping ${watchScope.allProjects ? "all projects" : watchScope.projectRoot} every ${intervalSec}s (Ctrl-C to stop)`);
      for (;;) {
        try {
          const s = sweep({ quiet, allProjects: watchScope.allProjects });
          if (!quiet) console.log(`[${new Date().toISOString()}] scanned=${s.scanned} graced=${s.graced} resumed=${s.resumed} redispatched=${s.redispatched} escalated=${s.escalated} salvaged=${s.salvaged}`);
        } catch (e) { console.error(`[supervisor] sweep crashed: ${(e as Error)?.message ?? e}`); }
        Bun.sleepSync(intervalSec * 1000);
      }
    }
    default:
      console.log([
        "usage: nrv supervisor <sweep|status|watch> [--all-projects]",
        "",
        "  sweep [--quiet]        one recovery pass over the dispatch ledger (always exits 0)",
        "  status                 table of non-terminal runs, with the last activity the audit",
        "                         trail recorded for each (— when nothing was recorded)",
        "  status --follow [--interval=5]   re-render the table on a timer (Ctrl-C to stop);",
        "                         read-only — never sweeps, never recovers, never spawns anything",
        "  status --json [--recent=<n>]     the same runs as one JSON object ({ scope, runs }),",
        "                         followed by the n newest ended runs; read-only",
        "  watch [--interval=120] loop sweep forever, in the foreground (Ctrl-C to stop)",
        "",
        "  --all-projects         every project on the machine. Without it, sweep/status/watch",
        "                         see only the project of the cwd — the supervisor is the ONE",
        "                         reader allowed the machine-wide view. With no project around",
        "                         it goes machine-wide anyway and says so.",
        "",
        "No OS service is ever registered — the session is the supervisor. Recovery",
        "triggers lazily on every nrv dispatch and again when a dispatch",
        "returns; `watch` covers the unattended case as long as it keeps running.",
        "",
        "env: NRV_SUPERVISOR=0 disables the lazy sweep on nrv dispatch",
      ].join("\n"));
      process.exit(sub === "help" || sub === "--help" ? 0 : 2);
  }
}
