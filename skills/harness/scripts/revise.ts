#!/usr/bin/env bun
// revise.ts — request changes to an autopilot deliverable, keeping the session.
//
// Resumes the SAME runtime conversation (claude --resume <session_id>) so the
// agent has full context of what it produced, applies the change, then re-runs
// verify + gate + (re)export. State lives in the session.json `nrv dispatch
// --exec` leaves beside the worker's scaffold (lib/run-session.ts):
// <run>/businesses/<slug>/, <run>/squads/<slug>/ or <run>/agent-x/, and in the
// run's ledger row.
//
// The revision continues the ORIGINAL worker: the same role (a business runs
// as one `solo` worker with the solo directive, a squad as `squad`, the
// generalist as `agent-x`; none of them may open anything), on the runtime that
// finished the run, pinned when the owner chose it (flag or brief), from the
// folder the session was started in.
//
// When there is no conversation to continue (a run whose runtime returned no
// id, a run from before runs recorded one, a session the runtime pruned, or
// `--runtime` naming another runtime), the revision does not fail: it runs a
// FRESH session seeded with the run's brief, its deliverables as the work to
// revise, the gate's findings and the change, and says so on screen and in
// the audit (`x_revise_fresh_session`, with the reason). A route of several
// squads has no single worker to continue and is refused (exit 4).
//
// A conversation that cannot go on gets the same fresh session, once: one the
// runtime no longer knows, one past what its runtime will carry (agy's limit
// on inline media, said by this resume or by the run's last attempt), or a
// resume that ended within a minute without writing a file. Any other failure
// is reported as it is, never run again blind. A fresh session is told the
// files of the deliverables and work folders by path, with type and size,
// never their content (revision-files.ts).
//
// A revision that changed no deliverable did not apply its change: nothing is
// judged or delivered, `_STATUS.json` says state no_changes_applied with
// `changed_files` empty, the account in `_STATUS.json` says so at its top, and it exits 1.
// Otherwise every `_STATUS.json` it writes lists the deliverables it changed
// in `changed_files`.
//
// The delivery is kept as it was before the worker starts (delivery-versions.ts):
// `nrv versions <project>` lists those versions and goes back to one.
//
// Usage:
//   nrv revise <project_id> "<change request>"
//   nrv revise --last [<business|squad|agent-x>] "<change>"   the newest run (of that worker)
//   nrv revise <project_id> "<change>" --zip --max-budget=10 --timeout=20 --runtime=<rt>
//   nrv revise <project_id> "<change>" --seat=<member>        to the member of the run's _TEAM.json whose work it is about
//
// Exit codes (SAME TABLE as dispatch.ts — BREAKING, see CHANGELOG):
//   0 = revised + DELIVERED (gate pass, or with reservations for findings
//       that are not serious)
//   1 = failed (runtime error, no verifiable deliverable on disk, or no
//       deliverable changed: state no_changes_applied)
//   2 = delivery WITHHELD — a serious finding after the corrections (in the
//       supervisor's sweep, any gate failure)
//   3 = delivery INDETERMINATE — zero gateable artifacts; nothing was judged
//   4 = invalid args, or a run this command cannot continue (EXIT.INVALID_ARGS)
//  75 = waiting on quota — the revision, a correction or the judge met a spent
//       quota; nothing more ran, and the run resumes at or after the reset
//
// 0 means DELIVERED, and only that. This script used to exit 0 whenever the
// text-only gate had nothing to chew on, while emitting `delivered` with
// gate:"pass" — see the delivery block below.

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { runtimeAvailable, AUTONOMOUS_DIRECTIVE, type Runtime } from "../lib/host-agent-driver.ts";
import { correctionEffort, onLedgerStall } from "../../_shared/lib/host-agent-driver.ts";
import { reportStall, STALLED_EXIT } from "../lib/stall-guard.ts";
import { patchPart, saveSession, type SessionPart } from "../lib/work-record.ts";
import { findRunSessions, latestRunSession, runRoots as projectRunRoots, type RunSessionFile } from "../lib/run-session.ts";
import { looksLikeMissingSession, looksLikeSaturatedSession } from "../../_shared/lib/session-capture.ts";
import { detectExecutionRuntime } from "../lib/control-plane/execution-runner.ts";
import { GATE_FINDINGS_FILE, NO_CHANGES_APPLIED, STATUS_FILE, writeDeliveryStatus } from "../lib/delivery-pipeline.ts";
import { accountWithRevisionNote, changedFiles, clearRevisionNote, deliverablePaths, dropAnsweredReservations, fileLines, reservationsNow, snapshotFiles } from "../lib/revision-files.ts";
import { quotaStop } from "../lib/quota-detector.ts";
import { sealChangeLines } from "../lib/delivery-seal.ts";
import { keepVersion, listVersions } from "../lib/delivery-versions.ts";
import { resolveEntityDir } from "../../_shared/lib/entity-resource-map.ts";
import { resolveCascadeRoot } from "../lib/cascade.ts";
import { formatRulesForDirective, loadRuntimeRules } from "../lib/runtime-rules.ts";
import { openBotSpecialistsDirective } from "../../_shared/lib/openbot-call.ts";
import { recurringFindingsDirective } from "../lib/entity-performance.ts";
import { paths } from "../../_shared/lib/bun-helpers.ts";
import { runWithCascade } from "../lib/cascade-runner.ts";
import { squadRunEnv } from "../../_shared/lib/squad-env.ts";
import { claimsContract, soloDirective } from "../lib/business-solo.ts";
import { runDelivery, deliverAfterRuntimeError, type DeliveryArgs, type DeliveryResult } from "../lib/delivery-pipeline.ts";
import * as runLedger from "../lib/run-ledger.ts";
import type { DispatchRole } from "../../_shared/lib/dispatch-depth.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { scopeGuard } from "../../_shared/lib/scope-guard.ts";
import { isRunFolder, readRoster, seatInstructions, startSeat } from "../../_shared/lib/run-seat.ts";
import { stamp } from "../../_shared/lib/audit-provenance.ts";
import { briefWorkDirs, workElsewhereRule } from "../../_shared/lib/brief-work-dirs.ts";
import { currentBrief } from "../../_shared/lib/run-messages.ts";
import { briefWithRequest, doneWhenCriteria } from "../lib/work-brief.ts";
import { briefWithRevisions, readRevisions, recordRevision } from "../lib/owner-revisions.ts";
import { returnHandoffLines } from "../lib/return-handoff.ts";
import { holdHostForRun } from "../lib/host-session.ts";
import { keepScan, recordRemoved, removedLine, removeNewDepFolders, scanDepFolders, takeScan } from "../lib/dep-leftovers.ts";
import { measuresDirective } from "../lib/measures.ts";
import { notifyFinish } from "../lib/finish-notice.ts";
import { createJob, finishJob, JOB_ID_RE, noteJob, openJobStore, stateFromExit } from "../../_shared/lib/job-store.ts";
import { JOB_ID_ENV } from "../lib/job-launch.ts";
import { cleanModelId, EFFORT_LEVELS, isEffortLevel, RUN_EFFORT_ENV, RUN_MODELS_ENV } from "../../_shared/lib/system-model.ts";
import { closeSkillsOnExit, planRunSkills, restoreRunSkills, skillsPolicy, toPin } from "../lib/run-skills.ts";
import { proposeLessons } from "../lib/seat-lessons.ts";
import { callTerms, declaredCalls, runtimeCallsDirective } from "../lib/runtime-calls.ts";
import { seatsThatWorked } from "../../businesses/scripts/verify-deliverable.ts";
import { accountIn, ACCOUNT_RULE, rememberAccount } from "../lib/worker-account.ts";
import { recentWorks } from "../lib/recent-works.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const ANSI = { reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", cyan: "\x1b[36m", lime: "\x1b[38;5;154m" };
const noColor = process.argv.includes("--no-color") || !process.stdout.isTTY;
function c(k: keyof typeof ANSI, s: string): string { return noColor ? s : `${ANSI[k]}${s}${ANSI.reset}`; }

// A revision started as a job (the `revise` tool of `nrv mcp`, harness/lib/
// job-launch.ts) adopts the row its starter created and records how it ended,
// as a detached dispatch does. Only this process is that job.
const reviseJob = (() => {
  const id = process.env[JOB_ID_ENV];
  delete process.env[JOB_ID_ENV];
  if (!id || !JOB_ID_RE.test(id)) return null;
  try {
    const db = openJobStore();
    createJob(db, { id, command: ["revise", ...process.argv.slice(2)], cwd: process.cwd(), pid: process.pid, detached: true });
    const rec = { db, id, outputs: null as string | null };
    process.on("exit", (code) => {
      let state: string | null = null;
      if (rec.outputs) { try { state = JSON.parse(fs.readFileSync(path.join(rec.outputs, "_STATUS.json"), "utf8"))?.state ?? null; } catch { /* no status file */ } }
      try { finishJob(db, id, { exit_code: code ?? 0, state: state ?? stateFromExit(code ?? 0), outputs_dir: rec.outputs }); } catch { /* the job then reads as lost */ }
    });
    return rec;
  } catch { return null; }
})();
// What the revision opens on this computer (Docker Desktop, containers) is closed
// when the last run that overlaps it ends.
holdHostForRun();

function arg(name: string): string | undefined {
  const eq = process.argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.split("=").slice(1).join("=");
  const i = process.argv.indexOf(name);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return undefined;
}

const SKILLS = process.env.NIRVANA_SKILLS_DIR || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));
// Skip space-form value-flag values so they aren't mistaken for positionals.
const VALUE_FLAGS = new Set(["--max-budget", "--timeout", "--runtime", "--model", "--effort", "--skill", "--skills", "--seat"]);
const positional: string[] = [];
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { if (!a.includes("=") && VALUE_FLAGS.has(a)) i++; continue; }
    positional.push(a);
  }
}
// `--last [<target>]`: the change is the last positional; a target before it
// narrows the search to that worker's runs.
const wantLast = process.argv.includes("--last");
const lastPick = wantLast
  ? latestRunSession({ target: positional.length >= 2 ? positional[0] : null })
  : null;
const projectId = wantLast ? lastPick?.projectId : positional[0];
// A correction the judgment of a whole work asks for (scripts/work.ts): the
// session by its file, since the parts of one plan share a run folder, and the
// request by its file, since it can be long.
const correctionSession = arg("--session-file");
const changeFile = arg("--change-file");
const correcting = !!changeFile;
const change = changeFile ? fs.readFileSync(changeFile, "utf8").trim() : wantLast ? positional[positional.length - 1] : positional[1];
const runtimeFlag = arg("--runtime");
const wantZip = process.argv.includes("--zip");
// Default = full trust (same criterion as dispatch.ts). --safe opts into restricted.
let yolo = !process.argv.includes("--safe");
const maxBudget = arg("--max-budget");
const timeoutMin = arg("--timeout");

if (wantLast && !lastPick && change) {
  console.error(`✗ --last: no run with a session file${positional.length >= 2 ? ` of '${positional[0]}'` : ""} under ${path.join(process.cwd(), "outputs")} or ~/.nirvana/outputs.`);
  console.error("  List the project's runs with `nrv run-track list`, then name one: nrv revise <project> \"<change>\".");
  process.exit(4);
}
if (!projectId || !change) {
  console.error('Usage: nrv revise <project_id> "<change>" [--zip] [--max-budget=<usd>] [--timeout=<min>] [--runtime=<rt>] [--model=<id>] [--effort=<level>] [--seat=<member>] [--skill <spec>] [--no-auto-skills] [--safe]');
  console.error('       nrv revise --last [<business|squad|agent-x>] "<change>"');
  if (!projectId) for (const line of recentWorks()) console.error(line);
  process.exit(4);   // EXIT.INVALID_ARGS — 2 now means WITHHELD (see the table above)
}
if (reviseJob) { try { noteJob(reviseJob.db, reviseJob.id, { project: projectId }); } catch { /* the end records the rest */ } }
if (lastPick) console.log(`  --last → ${projectId} (${lastPick.kind === "agent-x" ? "agent-x" : `${lastPick.kind} ${lastPick.slug}`})`);

function appendAudit(payload: Record<string, any>, projectRoot?: string): void {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(harnessLogsDir({ cwd: projectRoot }), today);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "audit.jsonl"), JSON.stringify(stamp({ ts: new Date().toISOString(), ...payload })) + "\n");
  } catch { /* non-fatal */ }
}

function readIfExists(p: string): string | null {
  try { return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null; } catch { return null; }
}

/** The run folders a project id can live in, nearest first (run-session.ts). */
function runRoots(pid: string): string[] {
  return projectRunRoots(pid);
}

/** The session files of the run, from the nearest run folder that holds any. */
function findSessions(pid: string): RunSessionFile[] {
  for (const root of runRoots(pid)) {
    const found = findRunSessions(root);
    if (found.length) return found;
  }
  return [];
}

/** The run's ledger row (the newest attempt of this trace), when the ledger has one. */
const ledger = (() => {
  try {
    const handle = runLedger.openLedger();
    // A part's own row: the runs of one plan share the trace, and the newest is another part's.
    const own = correctionSession ? (JSON.parse(fs.readFileSync(correctionSession, "utf8")).part as SessionPart | undefined)?.run_id : null;
    return { handle, row: own ? runLedger.getRun(handle, own) : runLedger.findByTraceId(handle, projectId) };
  } catch (e) {
    console.error(c("dim", `  (run ledger unavailable: ${(e as Error)?.message ?? e}; the revision is not tracked)`));
    return null;
  }
})();

/** What kind of run this id is when it has no session file: the ledger says
 *  it, or the run folder's shape does. A squad or agent-x run dispatched before
 *  those runs wrote one keeps none. */
function sessionlessKind(pid: string): "squad" | "agent-x" | null {
  const kind = ledger?.row?.target_kind;
  if (kind === "squad" || kind === "agent-x") return kind;
  for (const root of runRoots(pid)) {
    if (fs.existsSync(path.join(root, "squads"))) return "squad";
    if (fs.existsSync(path.join(root, "agent-x"))) return "agent-x";
  }
  return null;
}

/** A session for a run that kept no session.json (a squad or agent-x run from
 *  before those runs wrote one): its one worker folder, read from the run
 *  folder, with no id. The revision then runs fresh and seeded, and the file is
 *  written when the new session comes back. */
function legacySession(pid: string): RunSessionFile | null {
  const kind = sessionlessKind(pid);
  if (!kind) return null;
  for (const root of runRoots(pid)) {
    const dirs = kind === "agent-x" ? (fs.existsSync(path.join(root, "agent-x")) ? ["agent-x"] : [])
      : (() => { try { return fs.readdirSync(path.join(root, "squads"), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } })();
    if (dirs.length !== 1) continue;
    const projectDir = kind === "agent-x" ? path.join(root, "agent-x") : path.join(root, "squads", dirs[0]);
    const meta: Record<string, any> = ledger?.row?.meta ?? {};
    const deliverables = path.join(root, "deliverables");
    const data = {
      project_id: pid, target_kind: kind, target_slug: kind === "agent-x" ? "agent-x" : dirs[0],
      runtime: ledger?.row?.runtime ?? null, session_id: null, project_dir: projectDir,
      project_root: ledger?.row?.project_root ?? meta.project_root ?? process.cwd(),
      outputs_root: meta.outputs_root ?? (fs.existsSync(deliverables) ? deliverables : root),
      workspace: root, manifest: null, created_at: new Date().toISOString(),
    };
    return { file: path.join(projectDir, "session.json"), kind, slug: data.target_slug, legacy: data } as RunSessionFile & { legacy: Record<string, unknown> };
  }
  return null;
}

let sessions: RunSessionFile[] = correctionSession ? (() => {
  const data = JSON.parse(fs.readFileSync(correctionSession, "utf8"));
  const kind: RunSessionFile["kind"] = data.target_kind === "squad" || data.target_kind === "agent-x" ? data.target_kind : "business";
  return [{ file: correctionSession, kind, slug: data.target_slug ?? data.business_slug ?? "agent-x" }];
})() : findSessions(projectId);
if (!sessions.length) {
  const legacy = legacySession(projectId);
  if (legacy) sessions = [legacy];
  else {
    console.error(c("red", `✗ no run '${projectId}' with a session to continue was found (looked for businesses/<slug>/, squads/<slug>/ and agent-x/session.json under ${runRoots(projectId).join(", ")}).`));
    process.exit(1);
  }
}
if (sessions.length > 1) {
  console.error(c("red", `✗ '${projectId}' ran ${sessions.length} workers (${sessions.map(s => s.kind === "agent-x" ? "agent-x" : `${s.kind} ${s.slug}`).join(", ")}), and nrv revise continues one worker's own session.`));
  console.error("  This run has no single conversation to continue: a change to it is a new dispatch.");
  process.exit(4);
}
const { file: sessionFile, kind } = sessions[0];
const legacyData = (sessions[0] as RunSessionFile & { legacy?: Record<string, unknown> }).legacy;
const session: Record<string, any> = legacyData ? { ...legacyData } : JSON.parse(fs.readFileSync(sessionFile, "utf8"));
// The larger work this run did one part of, when it did: the revision gets the
// automatic checks, and the judgment is the work's (`nrv work judge`).
const part = session.part as SessionPart | undefined;
const meta: Record<string, unknown> = ledger?.row?.meta ?? {};
const partOf = part?.work ?? (typeof meta.part_of === "string" ? meta.part_of : null);
const metaStr = (key: string): string | null => {
  const v = meta[key] ?? session[key];
  return typeof v === "string" && v ? v : null;
};
// `--seat <member>`: the change is asked of one member of the run, the one whose work it is about. One session
// plays them all, so it goes to that session, which starts the revision as that member, signed and measured as such.
const seatFlag = arg("--seat");
const roster = isRunFolder(session.workspace) ? readRoster(session.workspace) : null;
const seat = seatFlag ? roster?.find(m => m.id === seatFlag) ?? null : null;
if (seatFlag && !seat) {
  console.error(c("red", roster ? `✗ --seat: '${seatFlag}' is not a member of this run; its members: ${roster.map(m => m.id).join(", ")}.` : `✗ --seat: the run '${projectId}' keeps no list of its members. Ask for the change without it.`));
  process.exit(4);
}
// The runtime that owns the session: the conversation can be resumed only
// there. The ledger's runtime is the fallback for a session that never named one.
const sessionRuntime = ((session.runtime as string) || ledger?.row?.runtime || "") as Runtime;
const sessionId = session.session_id as string | null;
// A run that was restricted stays restricted: a correction is not a way out of it.
if (session.safe === true) yolo = false;
// The model the run was started with goes on with its revisions, on its runtime only.
if (session.run_models && typeof session.run_models === "object" && !process.env[RUN_MODELS_ENV]) {
  process.env[RUN_MODELS_ENV] = JSON.stringify(session.run_models);
}
// `--model`: the model asked for this change, on the runtime that makes it. The one the work was made with is a
// choice of that day: a person who moved to a better one and asked for a correction got the first one again.
{
  const asked = arg("--model");
  const on = runtimeFlag || sessionRuntime;
  if (asked !== undefined) {
    const model = cleanModelId(asked);
    if (!model || !on) { console.error(c("red", model ? "✗ --model names a model of one runtime, and this run records none: add --runtime=<name>." : `✗ --model '${asked}' is not a model id.`)); process.exit(4); }
    let named: Record<string, unknown> = {};
    try { named = JSON.parse(process.env[RUN_MODELS_ENV] || "{}"); } catch { /* unreadable: only the one asked for */ }
    process.env[RUN_MODELS_ENV] = JSON.stringify({ ...named, [on]: model });
  }
}
// The effort: the one asked for this change, else the one the run was given. A
// correction of a judged work (`--corrects=first|again`, work.ts) takes more
// when what it corrects was made with less, or was not fixed by the last one.
{
  const asked = arg("--effort")?.trim().toLowerCase();
  if (asked !== undefined && !isEffortLevel(asked)) { console.error(c("red", `✗ --effort must be one of ${EFFORT_LEVELS.join(" | ")}, not '${asked}'`)); process.exit(4); }
  if (asked) process.env[RUN_EFFORT_ENV] = asked;
  else if (typeof session.run_effort === "string" && !process.env[RUN_EFFORT_ENV]) process.env[RUN_EFFORT_ENV] = session.run_effort;
  const corrects = arg("--corrects");
  const more = corrects && !asked && sessionRuntime ? correctionEffort(sessionRuntime, corrects === "again") : undefined;
  if (more) process.env[RUN_EFFORT_ENV] = more;
}
// The worker's slug: the business's, the squad's, or "agent-x".
const slug = ((kind === "business" ? session.business_slug : session.target_slug) as string) || sessions[0].slug;
const projDir = session.project_dir as string;
const projectRoot = session.project_root as string;
const oroot = session.outputs_root as string;
if (reviseJob) { reviseJob.outputs = oroot; try { noteJob(reviseJob.db, reviseJob.id, { outputs_dir: oroot }); } catch { /* recorded at the end */ } }
// What the revision installs in the run's folder goes when it ends, as at a dispatch's end (dep-leftovers.ts).
{
  const depScan = scanDepFolders(oroot);
  if (reviseJob) keepScan(reviseJob.id, depScan);
  process.on("exit", () => {
    try {
      const scan = reviseJob ? takeScan(reviseJob.id) : depScan;
      if (!scan) return;
      const removed = removeNewDepFolders(scan, { own: oroot, othersAtWork: false });
      recordRemoved(oroot, removed);
      const line = removedLine(removed);
      if (line) console.error(line);
    } catch { /* kept: the next run sees it */ }
  });
}

// The original worker's role, never the operator's: a business runs as one
// solo worker, a squad as `squad`, the generalist as `agent-x`. Each may open
// nothing, and the revision carries the same stamp.
const role: DispatchRole = kind === "business" ? "solo" : kind;
// The owner chose this runtime (a flag, or a mention in the brief): the
// revision stays on it and never hands off to another vendor.
const pinned = ["flag", "brief"].includes(metaStr("runtime_source") ?? "") || !!runtimeFlag;

// ── continue, or start fresh and say why ───────────────────────────────────
//
// The conversation is continued whenever it exists. When it cannot be, the
// revision is not refused: it runs in a fresh session seeded with what the
// original worker knew (freshPrompt below). The reasons, as audited:
//   legacy_run          the run predates session files
//   no_session_id       the runtime returned no id (an Orca worker before 0.15, qwen, opencode)
//   runtime_changed     --runtime names another runtime than the session's
//   runtime_unavailable the session's runtime is not installed, and nobody pinned it
//   resume_failed       the runtime no longer knows the session (pruned, deleted)
//   session_saturated   the session is past what its runtime will carry (agy's
//                       inline media budget): the resume said so, or the run's
//                       last attempt on it did, and then it is not resumed at all
//   resume_no_work      the resume ended within EMPTY_RESUME_MS without writing a file
let freshReason: string | null = legacyData ? "legacy_run" : !sessionId ? "no_session_id" : null;
let rt: Runtime = sessionRuntime;
if (runtimeFlag && runtimeFlag !== sessionRuntime) { rt = runtimeFlag as Runtime; freshReason ??= "runtime_changed"; }
if (!rt) { rt = detectExecutionRuntime().runtime; }
if (!runtimeAvailable(rt) && !pinned) {
  const fallback = detectExecutionRuntime();
  if (fallback.available && fallback.runtime !== rt) { rt = fallback.runtime; freshReason ??= "runtime_unavailable"; }
}
if (looksLikeSaturatedSession(ledger?.row?.last_error) && (!ledger?.row?.session_id || ledger.row.session_id === sessionId)) freshReason ??= "session_saturated";
/** A resume that ends this soon having written nothing did no work: in the
 *  2026-12-15 runs a saturated agy conversation ended in under a minute, with
 *  no tool call. */
const EMPTY_RESUME_MS = 60_000;
const FRESH_WHY: Record<string, string> = {
  legacy_run: "the run is from before runs recorded their session",
  no_session_id: `the ${kind} run's runtime${sessionRuntime ? ` (${sessionRuntime})` : ""} returned no session id`,
  runtime_changed: `--runtime ${runtimeFlag} is not the session's runtime (${sessionRuntime || "unknown"})`,
  runtime_unavailable: `the session's runtime (${sessionRuntime}) is not installed`,
  resume_failed: `${sessionRuntime} no longer knows session ${sessionId}`,
  session_saturated: `${sessionRuntime} session ${sessionId} is past what the runtime will carry in one conversation`,
  resume_no_work: `${sessionRuntime} resumed session ${sessionId} and it ended within ${EMPTY_RESUME_MS / 1000} s without writing a file`,
};

/** The run's own folder: two levels above businesses/<slug> or squads/<slug>,
 *  one level above agent-x, unless the run recorded it. */
const scaffoldRoot = metaStr("scaffold_root") ?? (kind === "agent-x" ? path.dirname(projDir) : path.resolve(projDir, "..", ".."));

/** The brief the run answered: where the run recorded it, else the run's
 *  scaffold root (`<run>/brief.md`; `<run>/brief-enriched.md` for agent-x),
 *  else beside the session. Never the project root, which holds no brief. */
function readBrief(): string | null {
  const briefName = kind === "agent-x" ? "brief-enriched.md" : "brief.md";
  for (const file of [part?.brief_file, metaStr("brief_path"), path.join(scaffoldRoot, briefName), path.join(projDir, "brief.md")]) {
    if (!file) continue;
    const text = readIfExists(file);
    if (text?.trim()) return text;
  }
  return null;
}
const brief = readBrief();
const revisionStarted = new Date();
// The owner's revisions travel with the run: this one is recorded before the
// worker starts, and the gate below judges against the brief plus all of them.
// A correction of the judge's is not the owner's word, and is not kept as one.
if (!correcting) recordRevision(projDir, change);
// The note a revision that changed nothing left at the top of the account
// spoke of that revision, not of this one.
clearRevisionNote(oroot);

/** The squad's own folder, as squad-exec granted it to the run; none for a business or agent-x. */
function squadDirs(): string[] {
  if (kind !== "squad") return [];
  // Through the scope, as the run found it: a squad kept in the project lives under it.
  const dir = resolveEntityDir("squads", slug, projectRoot);
  return fs.existsSync(dir) ? [dir] : [];
}

/** The squads whose environments (squad-env.ts) the run worked with: the
 *  squad itself, or those a business run had cards for. */
function envSquads(): string[] {
  if (kind === "squad") return [slug];
  if (kind !== "business") return [];
  try {
    return fs.readdirSync(path.join(projDir, "cards")).map((f) => /^squad-(.+)\.md$/.exec(f)?.[1]).filter((x): x is string => !!x);
  } catch { return []; }
}

console.log("");
console.log(c("lime", "▶") + c("bold", ` nrv revise — ${projectId} (${rt})`));
if (freshReason) console.log(c("yellow", `  FRESH session: ${FRESH_WHY[freshReason]}. Seeded with the brief, the files by path and the gate findings.`));
else console.log(c("dim", `  resume session: ${sessionId}`));

if (!runtimeAvailable(rt)) {
  console.error(c("red", `✗ runtime '${rt}' is not on the PATH${pinned ? " (pinned by the owner, so no other runtime takes the revision)" : ""}.`));
  process.exit(1);
}

// The ledger row this revision moves. A live row (the supervisor marked it
// `running` before spawning us, or a run a human picks up mid-way) is carried
// on; a finished one is history, so the revision opens a new attempt of the
// same trace, which `nrv run-track status <trace>` then reports.
const ledgerRun: { handle: runLedger.LedgerHandle; runId: string } | null = (() => {
  if (!ledger?.row) return null;
  const { handle, row } = ledger;
  try {
    if (!runLedger.isTerminal(row.state)) {
      // This process now drives the row: `nrv run-track stop` must reach it.
      // Left on the dead dispatcher's pid (the supervisor's resume, a run whose
      // dispatcher died), stop found "no live process" while this revision
      // and its judge kept running (2026-10-14). The earlier values come back
      // on exit, while the row is still ours.
      const previous = { dispatcher_pid: row.meta?.dispatcher_pid ?? null, dispatcher_started_at: row.meta?.dispatcher_started_at ?? null };
      const mine = { dispatcher_pid: process.pid, dispatcher_started_at: runLedger.processStartedAt(process.pid) };
      runLedger.patchMeta(handle, row.run_id, mine);
      process.on("exit", () => {
        try {
          const now = runLedger.getRun(handle, row.run_id);
          if (now && !runLedger.isTerminal(now.state) && Number(now.meta?.dispatcher_pid) === process.pid) runLedger.patchMeta(handle, row.run_id, previous);
        } catch { /* the ledger is closing with the process */ }
      });
      // `verifying` and `gated` have no direct edge back to `running`: the
      // hop goes through `failed`, as the supervisor's own resume does, instead
      // of throwing and leaving the revision untracked.
      if (row.state !== "running") {
        if (!runLedger.canTransition(row.state, "running")) runLedger.markState(handle, row.run_id, "failed", { error: "taken over by nrv revise" });
        runLedger.markState(handle, row.run_id, "running");
      }
      return { handle, runId: row.run_id };
    }
    const fresh = runLedger.openRun(handle, {
      traceId: projectId, projectId, projectRoot: row.project_root, targetSlug: row.target_slug ?? slug, targetKind: kind, runtime: rt,
      // This process is the revision's dispatcher: `nrv run-track stop` ends it
      // with its worker, instead of the earlier run's pid the copied meta carries.
      sessionId: freshReason ? null : sessionId, meta: { ...row.meta, revision_of: row.run_id, dispatch_role: role,
        dispatcher_pid: process.pid, dispatcher_started_at: runLedger.processStartedAt(process.pid) },
    });
    runLedger.markState(handle, fresh.run_id, "running");
    // The part is being worked on again, under this attempt.
    if (part) { part.run_id = fresh.run_id; patchPart(part.folder, part.id, { run_id: fresh.run_id, pid: process.pid }); saveSession(sessionFile, session); }
    return { handle, runId: fresh.run_id };
  } catch (e) {
    console.error(c("dim", `  (run ledger: ${(e as Error)?.message ?? e}; the revision is not tracked)`));
    return null;
  }
})();

// A revision whose worker stalls ends like a dispatch that stalls: the sidecar
// ended the worker; nothing is judged, _STATUS.json says why, exit 76.
onLedgerStall((stall, result, opts) => {
  let row: runLedger.RunRow | null = null;
  try { row = runLedger.getRun(ledgerRun?.handle ?? runLedger.openLedger(opts.ledger?.dbPath), opts.ledger!.runId); } catch { row = null; }
  if (row) reportStall(row, stall as never, { audit: (event, payload) => appendAudit({ event, ...payload, revision: true }, projectRoot) });
  else console.error(c("red", `■ STALLED (exit ${STALLED_EXIT}): ${String(result.error ?? "the worker stalled")}`));
  notifyFinish(projectId!, "stalled", oroot);
  process.exit(STALLED_EXIT);
});

const solo = role === "solo";
// The user's USE_* rules, as the dispatch handed them to the worker.
// With them, what kept failing this entity's gate in its recent runs.
// The run's skills come back at the same paths: the dispatch removed its copies when it ended.
// A person's change may need one the run did not have ("now add a voice-over"): the engine weighs the catalog again for
// the change, and what it picks stays with the run. A correction of the judge, or a resume, only brings back what was there.
let revisionSkills = await restoreRunSkills(projectId!, { cwd: projectRoot || process.cwd() });
{
  const requested = process.argv.flatMap((a, i, all) => (a.startsWith("--skill=") ? a.slice(8).split(",") : a === "--skill" && all[i + 1] ? all[i + 1]!.split(",") : [])).map(v => v.trim()).filter(Boolean);
  let policy = skillsPolicy(null, projectRoot);
  try { policy = skillsPolicy(process.argv.includes("--no-auto-skills") ? "declared" : arg("--skills") ?? null, projectRoot); } catch (e) { console.error(c("yellow", `⚠ ${(e as Error).message}; the revision goes on with the configured skills`)); }
  if (!correcting && process.env.NRV_IN_SWEEP !== "1") {
    revisionSkills = await planRunSkills({
      projectId: projectId!, brief: change, requested, declared: [], already: revisionSkills, policy, runtime: rt,
      cwd: projectRoot || process.cwd(), ...(maxBudget ? { maxBudgetUsd: Number(maxBudget) } : {}),
    });
  }
  if (revisionSkills.skills.length || revisionSkills.considered.length) {
    const ids = { trace_id: projectId, project_id: projectId, revision: true };
    appendAudit({
      event: "x_run_skills", ...ids, select: policy.select, source: policy.source, trust: policy.trust, skills: revisionSkills.skills.map(toPin),
      considered: revisionSkills.considered, left_out: revisionSkills.considered.filter(k => !k.loaded), notes: revisionSkills.notes, cost_usd: revisionSkills.costUsd,
    }, projectRoot);
    closeSkillsOnExit(projectId!, revisionSkills.skills, used => appendAudit({ event: "x_run_skills_used", ...ids, ...used }, projectRoot));
  }
}
for (const note of revisionSkills.notes) console.error(c("yellow", `⚠ skill: ${note}`));
const rulesDirective = formatRulesForDirective(loadRuntimeRules(resolveCascadeRoot(projectRoot || process.cwd()))) + openBotSpecialistsDirective()
  + (kind === "business" || kind === "squad" ? await recurringFindingsDirective(kind, slug, { cwd: projectRoot || process.cwd() }) : "")
  // The run's own balance of calls to other runtimes: the engine opened it with
  // the run, and a revision uses what is left. Only the person's change can
  // declare more (a `Runtime calls` line in it); a correction never does.
  + (kind === "business" || kind === "squad"
    ? runtimeCallsDirective({ folder: session.workspace || scaffoldRoot, project: projectId!, role: kind === "squad" ? "squad" : "solo", target: slug, runtime: rt,
      terms: callTerms(!correcting && declaredCalls(change) ? change : brief ?? "", rt) })
    : "")
  + (revisionSkills.directive ? `\n\n${revisionSkills.directive}` : "")
  // `_MEASURES.json` (measures.ts): when the change asks for a measured result, or the run keeps one to bring up to date.
  + measuresDirective(`${brief ?? ""}\n${change ?? ""}`, oroot);
// The folders the brief places the work in: a revision works there too, and
// is never told to move that work under the outputs root.
const workDirs = briefWorkDirs(brief, oroot);
// The folders the revision works in, read before the worker starts and after
// it ends (revision-files.ts). The run's own folder is the engine's (the
// session, the revisions on record) and is left out.
const watched = [oroot, ...workDirs];
const watchOpts = { skip: [scaffoldRoot] };
// A person's revision asks for a change. So does the supervisor's resume of a
// revision (its row says what it revises); its resume of an interrupted
// dispatch only asks the worker to finish, and finished work needs no change.
const changeAsked = process.env.NRV_IN_SWEEP !== "1" || !!ledger?.row?.meta?.revision_of;
// The brief's "Done when" items: a solo worker is told the exact _CLAIMS.json again.
const criteria = doneWhenCriteria(brief ?? "");
// What moved since the last approval: a person's own edits, or an input that
// changed. The worker is told, so it neither overwrites the first nor builds on
// a stale reading of the second.
const sinceApproval = sealChangeLines(oroot);
if (sinceApproval.length) appendAudit({ event: "x_revise_after_changes", trace_id: projectId, project_id: projectId, lines: sinceApproval.length - 1 }, projectRoot);
/** The owner went back to an earlier version since the worker last wrote: what it remembers of the files is not what is there. */
const wentBack = ((): string[] => {
  const last = listVersions(projDir, oroot).at(-1);
  return last?.before === "restore" ? [`The owner went back to an earlier version of the delivery (the one kept on ${listVersions(projDir, oroot).find((v) => v.n === last.restored)?.at ?? last.at}): the files on disk are that version, not what you last wrote. Read again the ones this change is about before you write them.`] : [];
})();
const memberWord = kind === "squad" ? "agent" : "seat";
const revisePrompt = [
  "REVISION INSTRUCTION (same session: you have the full context of what you produced):",
  "",
  change,
  "",
  ...(wentBack.length ? [...wentBack, ""] : []),
  ...(sinceApproval.length ? [...sinceApproval, ""] : []),
  ...(seat ? [`The change is about what ${seat.name} (${seat.id}) did: work as that ${memberWord} again, by its file. It is already marked as the one at work; \`nrv seat ${seat.id} --now "<what you do now>"\` says it better, and \`nrv seat done --did "<what changed>"\` ends it, each in one short sentence in the language of the request. Another ${memberWord} comes in only when the change needs one.`, ""] : []),
  `Rewrite or update the deliverables in the places the brief names. ${workElsewhereRule(oroot, workDirs)}`,
  ...(solo ? [`Then update ${path.join(oroot, "_CLAIMS.json")} so it describes the revised delivery; each claim's evidence names a file that exists under ${oroot}${workDirs.length ? ` or under ${workDirs.join(", ")}` : ""}, never a file under _work/ or _review/ (run state does not count as proof).${criteria.length ? ` _CLAIMS.json is ${claimsContract(criteria, [oroot, ...workDirs])}` : ""}`] : []),
  `${ACCOUNT_RULE} It describes the revised delivery as a whole.`,
  scopeGuard(),
  'Your account never stands in for the updated files. Update the assumptions section ("## Assumptions" or its equivalent in the language of the deliverable) if anything changed.',
].join("\n");

/** The prompt of a revision that cannot continue the conversation: what the
 *  original worker knew, rebuilt from disk, then the change. Every file goes
 *  by path, type and size, never by content: a prompt carrying the images a
 *  run made is how a conversation outgrows its runtime. */
function freshPrompt(reason: string): string {
  const findingsFile = path.join(oroot, GATE_FINDINGS_FILE);
  const findings = readIfExists(findingsFile)?.trim();
  const capped = findings && findings.length > 8000 ? `${findings.slice(-8000)}\n(older rounds cut; the whole file is ${findingsFile})` : findings;
  const summary = accountIn(oroot)?.trim();
  const lastSummary = summary && summary.length > 4000 ? `${summary.slice(0, 4000)}\n(cut; the whole account is the summary in ${path.join(oroot, "_STATUS.json")})` : summary;
  return [
    `REVISION INSTRUCTION (NEW session: ${FRESH_WHY[reason] ?? reason}, so you do not have the conversation that produced this work).`,
    "",
    "The brief this work answered:",
    "",
    (brief?.trim() ? briefWithRequest(brief, { baseDirs: [projectRoot] }).trim() : "") || "(the run recorded no brief; the deliverables below are the whole record)",
    "",
    `The delivered work is in ${oroot}${workDirs.length ? ` and in ${workDirs.join(", ")}` : ""}. Read it before you change anything: it is the input of this revision, not a draft to redo. Change what the request below asks and keep the rest as it is.`,
    "",
    "Its files, by absolute path with type and size. Nothing of their content is in this message: open from disk the ones the change needs, and an image, a PDF or a video only when the change is about it.",
    ...fileLines(snapshotFiles(watched, watchOpts), oroot),
    ...(lastSummary ? ["", "What the worker's account said of that work:", "", lastSummary] : []),
    ...(capped ? ["", `The quality gate's findings on that work (${findingsFile}):`, "", capped] : []),
    // The one who did the work was told how to say who works; this session was not.
    ...(roster && !seat ? ["", seatInstructions(memberWord)] : []),
    "",
    "The change requested:",
    "",
    ...revisePrompt.split("\n").slice(2),
  ].join("\n");
}

appendAudit({ event: "revision_requested", trace_id: projectId, project_id: projectId, business_slug: kind === "business" ? slug : null,
  target_kind: kind, target_slug: slug, runtime: rt, session_id: freshReason ? null : sessionId, dispatch_role: role, pinned,
  ...(freshReason ? { fresh_session: freshReason } : {}) }, projectRoot);

function auditFresh(reason: string): void {
  appendAudit({ event: "x_revise_fresh_session", trace_id: projectId, project_id: projectId, business_slug: kind === "business" ? slug : null,
    target_kind: kind, target_slug: slug, runtime: rt, previous_runtime: sessionRuntime || null, previous_session_id: sessionId ?? null, reason }, projectRoot);
}
if (freshReason) auditFresh(freshReason);

/** What the member at work does, as the person reads it until the worker says it: the first line of the change. */
const asked = change.split("\n").map(line => line.trim()).find(Boolean) ?? change;
const runRevision = (resume: string | undefined, prompt: string) => {
  if (seat) startSeat(session.workspace, seat.id, new Date(), { now: asked.length > 160 ? `${asked.slice(0, 157).trimEnd()}...` : asked });
  return runWithCascade({
    runtime: rt,
    prompt,
    cwd: projectRoot,
    // A squad's own tree, granted again as the run granted it: its resource map
    // names files under it, and claude-code and agy refuse an ungranted path.
    addDirs: [projDir, oroot, ...workDirs, ...squadDirs()],
    // The folder the session was started in (absent on runs from before runs
    // had one): claude resumes a session only from its own folder.
    workspace: session.workspace || undefined,
    // The same squad packages and Python the run had, on the revision's child only.
    env: squadRunEnv(envSquads()),
    sessionId: resume,
    appendSystemPrompt: solo ? soloDirective(rulesDirective) : AUTONOMOUS_DIRECTIVE + rulesDirective,
    dispatchRole: role,
    pinned,
    maxBudgetUsd: maxBudget ? parseFloat(maxBudget) : undefined,
    timeoutMs: timeoutMin ? parseInt(timeoutMin, 10) * 60 * 1000 : undefined,
    yolo,
    label: `revise ${projectId}`,
    brief: brief ?? change, projectRoot, outputsRoot: oroot, taskHint: `revise ${projectId}`, projectId,
    ...(ledgerRun ? { ledger: { runId: ledgerRun.runId, watchDir: oroot } } : {}),
  });
};
/** Why a resumed revision runs once more, in a fresh seeded session, or null.
 *  Only the signs that the conversation itself is what failed: the runtime no
 *  longer knows it, it is past what the runtime will carry, or the resume
 *  ended at once without writing a file. A spent quota, a model error or any
 *  other failure is reported as it is: that turn was paid for, and running it
 *  again blind is what the agy runner stopped doing (host-agent-driver.ts). */
function freshRetryReason(r: ReturnType<typeof runRevision>, written: string[]): string | null {
  const text = [r.error, r.stderr, r.result].filter(Boolean).join("\n");
  if (!r.ok) return looksLikeMissingSession(text) ? "resume_failed" : looksLikeSaturatedSession(text) ? "session_saturated" : null;
  return changeAsked && !written.length && r.durationMs < EMPTY_RESUME_MS ? "resume_no_work" : null;
}

const before = snapshotFiles(watched, watchOpts);
// The delivery as it is now, before the change writes over it. A copy that cannot be made never holds the revision back: it is said.
if (changeAsked) {
  try {
    const kept = keepVersion({ runDir: projDir, outputsRoot: oroot, snapshot: before, before: correcting ? "correction" : "revision", change });
    if (kept) {
      console.log(c("dim", `  version ${kept.n} kept (${kept.files.length} file(s)): nrv versions ${projectId}`));
      appendAudit({ event: "x_version_kept", trace_id: projectId, project_id: projectId, target_kind: kind, target_slug: slug, version: kept.n, files: kept.files.length, left_out: kept.left_out.length }, projectRoot);
      if (kept.left_out.length) console.error(c("yellow", `⚠ ${kept.left_out.length} file(s) not kept as they were: ${kept.left_out.slice(0, 3).map((f) => `${f.path} (${f.why})`).join("; ")}`));
    } else if (before.files.size) console.error(c("yellow", "⚠ The delivery was not kept as it was: its folders hold too many files."));
  } catch (e) {
    console.error(c("yellow", `⚠ The delivery was not kept as it was: ${(e as Error)?.message ?? e}`));
  }
}
let res = freshReason ? runRevision(undefined, freshPrompt(freshReason)) : runRevision(sessionId!, revisePrompt);
let after = snapshotFiles(watched, watchOpts);
const retryReason = freshReason ? null : freshRetryReason(res, changedFiles(before, after));
if (retryReason) {
  freshReason = retryReason;
  console.error(c("yellow", `⚠ The session cannot go on (${FRESH_WHY[freshReason]}): the revision runs once more, in a FRESH session seeded with the brief, the files by path and the gate findings.`));
  auditFresh(freshReason);
  res = runRevision(undefined, freshPrompt(freshReason));
  after = snapshotFiles(watched, watchOpts);
}
// A run that was not pinned may have been handed to another runtime; the
// session it came back with belongs to that one.
const finalRuntime = (res.finalRuntime ?? rt) as Runtime;
// The owner's revision ends with the worker's account of the revised delivery; a judge's
// correction answers about the fix, and the account of the delivery stays as it was.
if (!correcting) rememberAccount(oroot, res);

// claude --resume can mint a fresh session id, and a fresh revision has a new
// one; persist whatever we got back, so the next revision continues it.
if ((res.sessionId && res.sessionId !== sessionId) || finalRuntime !== sessionRuntime) {
  if (res.sessionId) session.session_id = res.sessionId;
  session.runtime = finalRuntime;
  saveSession(sessionFile, session);
}
if (ledgerRun && res.sessionId) {
  try { runLedger.recordSession(ledgerRun.handle, ledgerRun.runId, res.sessionId); } catch { /* the session file has it */ }
}
// The runtime ran the revision in a NEW conversation (agy on an id it no longer
// knows): the change was applied blind to what the run produced before.
if (res.resumeLost) {
  console.error(c("yellow", "⚠ The revision did NOT resume the run's conversation: it ran without the previous context."));
  for (const w of res.warnings ?? []) console.error(c("dim", `  ${w}`));
  appendAudit({ event: "x_resume_lost", trace_id: projectId, project_id: projectId, business_slug: kind === "business" ? slug : null,
    target_kind: kind, runtime: finalRuntime, requested_session_id: sessionId, session_id: res.sessionId, revision: true }, projectRoot);
}
console.log(c("dim", `  ${res.durationMs}ms${res.costUsd != null ? ` · $${res.costUsd.toFixed(4)}` : ""}`));

// ── delivery (verify → gate → deliver) ────────────────────────────────────
//
// The SAME pipeline as the dispatch path and the supervisor. What lived here
// before was a private copy of both steps, and it failed open twice over: a
// 200-byte verify, a .md/.txt/.json-only gate, and an `allPass` flag that
// started at TRUE — so a revision producing only an .html, a PDF or an image
// was judged by nothing and still emitted `delivered` with gate:"pass". A real
// gate FAIL also emitted `delivered` (gate:"fail") before exiting 1. Phase 4
// closed exactly that at dispatch time; the route the WITHHELD message sends
// users to (`nrv revise <pid> "<fix>"`) kept it open.
//
// Revision budget: `nrv revise` is the human's own iteration loop, so the
// config budget applies, and the owner's rule A with it (a serious finding
// gets extra rounds and is withheld if it stays; anything else ships with
// reservations) — EXCEPT when the SUPERVISOR spawned us (NRV_IN_SWEEP=1, set
// by supervisor.ts defaultResume). An unattended sweep (`watch`'s loop or a
// lazy background trigger) runs with nobody watching; a revision loop there
// spends LLM money and can re-trigger on the next sweep. There no correction
// runs, and any gate failure goes straight back to the supervisor, which
// withholds and escalates to a human. Do NOT raise this number to "make
// recovery work": deliberate iteration is the human's call.
const inSweep = process.env.NRV_IN_SWEEP === "1";
const config = loadHarnessConfig();
const zipWanted = Boolean(session.zip_path) || wantZip;

/** The deliverables changed since the worker started, as `_STATUS.json` names
 *  them: asked again when a status is written, so the corrections count too. */
const changedNow = (): string[] => deliverablePaths(changedFiles(before, snapshotFiles(watched, watchOpts)), oroot);
// The worker wrote no deliverable: the change it was asked for is not on disk.
// A walk cut at its cap proves nothing either way, so it never says so.
const noChanges = changeAsked && before.complete && after.complete && deliverablePaths(changedFiles(before, after), oroot).length === 0;

/** The revision's row was closed under it (`nrv run-track stop`): that state stands. */
function runClosed(): boolean {
  if (!ledgerRun) return false;
  try { const row = runLedger.getRun(ledgerRun.handle, ledgerRun.runId); return !!row && runLedger.isTerminal(row.state); } catch { return false; }
}

const oneLine = (text: string, max = 300): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The revision changed no deliverable, so its change was not applied. Nothing
 *  is judged: the gate would read the earlier files and the revision would
 *  look done, which is how a resume that did nothing was reported as a
 *  delivery on 2026-12-15. `_STATUS.json` and the top of its account, the row
 *  and the audit all say so, and the exit is 1. */
function finishNoChanges(runtimeError: string | null): never {
  const why = runtimeError ? `the worker's run failed (${oneLine(runtimeError)})` : "the worker ended without writing a deliverable";
  console.log("");
  console.log(c("red", `✗ No change applied: the revision changed no deliverable; ${why}.`));
  console.log(c("dim", `  Nothing was judged or delivered. The files in ${oroot} are the earlier delivery's.`));
  // The account is the earlier delivery's, with a note on top; a correction that changed nothing is told by the judgment.
  const noted = correcting ? null : accountWithRevisionNote(oroot, [
    `> **No change applied.** The revision of ${new Date().toISOString()} asked: "${oneLine(change!)}".`,
    `> No deliverable changed, so that change was not applied and nothing was judged or delivered: ${why}.`,
    "> What follows is the account of the earlier delivery.",
  ]);
  writeDeliveryStatus(oroot, { state: NO_CHANGES_APPLIED, gate: "skipped", serious: [], reservations: null, exit_code: 1, changed_files: [], ...(noted ? { summary: noted } : {}) });
  if (ledgerRun) {
    try {
      const { handle, runId } = ledgerRun;
      const row = runLedger.getRun(handle, runId);
      const metaPatch = { no_changes_applied: true, ...(runtimeError ? { runtime_errored: true } : {}) };
      if (row?.state === "failed") runLedger.patchMeta(handle, runId, metaPatch);
      else if (row && !runLedger.isTerminal(row.state)) runLedger.markState(handle, runId, "failed", { error: `the revision changed no deliverable${runtimeError ? `: ${runtimeError}` : ""}`, metaPatch });
      runLedger.clearChildPid(handle, runId);
    } catch (e) {
      console.error(c("dim", `  (run ledger: ${(e as Error)?.message ?? e})`));
    }
  }
  appendAudit({ event: "x_revise_no_changes", trace_id: projectId, project_id: projectId, business_slug: kind === "business" ? slug : null,
    target_kind: kind, target_slug: slug, runtime: finalRuntime, session_id: res.sessionId ?? null, fresh_session: freshReason, error: runtimeError }, projectRoot);
  if (!correcting) notifyFinish(projectId!, "no changes applied", oroot);
  process.exit(1);
}

/** Re-export the zip. Hangs off afterGate, so a WITHHELD delivery never
 *  refreshes the artifact a user might ship. */
function rezip(): string | null {
  if (!zipWanted) return null;
  const exportScript = path.join(SKILLS, "harness/scripts/export.ts");
  const out = (session.zip_path as string | null) || path.resolve(`./${projectId}.zip`);
  const z = spawnSync("bun", [...ENGINE_BUN_ARGS, exportScript, projectId, "--format=zip", "--deliverables-only", `--output=${out}`], { windowsHide: true, encoding: "utf8", stdio: "inherit" });
  if (z.status !== 0) return null;
  session.zip_path = out;
  saveSession(sessionFile, session);
  return out;
}

const deliveryArgs: DeliveryArgs = {
  // The run's own brief followed by the owner's revisions (newest wins): the
  // claims check reads its "Done when", and the judge grades against it. The
  // change request stands in only when the run kept no brief. What the person
  // told the run while it worked stands under its revisions, and what they told
  // this revision stands over them (run-messages.ts).
  brief: currentBrief(session.workspace, brief ? briefWithRevisions(currentBrief(session.workspace, brief, { until: revisionStarted }), readRevisions(projDir)) : change, { since: revisionStarted }),
  outputsRoot: oroot,
  // The dispatch records its --manifest in session.json, so a revision keeps
  // the completeness proof instead of silently falling back to the disk scan.
  // Older sessions predate the field: null there, and verify degrades as before.
  manifest: (typeof session.manifest === "string" && session.manifest) ? session.manifest : null,
  pid: projectId,
  slug: kind === "business" ? slug : null,
  targetKind: kind,
  runtime: finalRuntime,
  producerRole: role,
  rulesDirective,
  projectDir: projDir,
  projectRoot,
  workingDir: process.cwd(),
  // A fresh revision's corrections continue the fresh session, never the lost one.
  sessionId: (session.session_id as string | null) ?? (freshReason ? null : sessionId),
  maxRevisions: inSweep ? 0 : config.quality_gate.max_revisions,
  // Unattended, strict: the supervisor reads exit 2 and escalates. A human's
  // revision follows rule A like any delivery.
  ...(inSweep ? { gateExhaustedPolicy: "withhold" as const } : {}),
  maxBudgetUsd: maxBudget ? parseFloat(maxBudget) : undefined,
  timeoutMs: timeoutMin ? parseInt(timeoutMin, 10) * 60 * 1000 : undefined,
  yolo,
  config,
  ledger: ledgerRun,
  audit: (event, payload) => appendAudit({ event, ...payload, revision: true }, projectRoot),
  afterGate: () => ({ zipPath: rezip() }),
  onSession: (sid) => {
    session.session_id = sid;
    saveSession(sessionFile, session);
  },
  changedFiles: changedNow,
  ...(partOf ? { partOf } : {}),
  verifyScript: path.join(SKILLS, "businesses/scripts/verify-deliverable.ts"),
  gateScript: path.join(SKILLS, "harness/scripts/quality-gate.ts"),
  log: (l) => console.log(c("dim", l)),
  warn: (l) => console.error(c("yellow", l)),
};

/** One outcome report for both doors: a clean revision and a salvaged one. */
function printOutcome(result: DeliveryResult): void {
  console.log("");
  if (result.quotaWait) {
    console.log(c("yellow", `⏸ Waiting on quota (exit ${result.exitCode}): ${result.quotaWait.hint}. Nothing more ran; nothing was delivered.`));
    console.log(c("dim", `  Resets: ${result.quotaWait.resetAt}${result.quotaWait.named ? "" : " (estimated)"}.`));
  } else if (result.state === "delivered") {
    console.log(c("green", partOf && result.gateOutcome === "skipped"
      ? `✓ Revision applied. Not judged: ${partOf} is judged once, whole.`
      : "✓ Revision applied and delivered."));
  } else if (result.state === "delivered_with_reservations") {
    console.log(c("yellow", result.gateOutcome === "not_assessed"
      ? "✓ Revision applied and delivered WITH RESERVATIONS: the judge could not assess every file (not approved)."
      : "✓ Revision applied and delivered WITH RESERVATIONS (nothing serious left)."));
    if (result.reservations) console.log(c("dim", `  Reservations: ${result.reservations}`));
  } else if (result.exitCode === 2) {
    console.log(c("yellow", "⚠ Revision applied, delivery WITHHELD (exit 2)."));
    for (const s of result.serious) console.log(c("dim", `  serious: ${s}`));
    console.log(c("dim", "  The files stay on disk; nothing was marked as delivered."));
  } else if (result.exitCode === 3) {
    console.log(c("yellow", "⚠ Delivery INDETERMINATE — no artifact the gate knows how to judge (exit 3)."));
    console.log(c("dim", "  Nothing was judged, so nothing was delivered."));
  } else {
    console.log(c("red", "✗ Revision with no verifiable deliverable."));
  }
  console.log(c("dim", `  Deliverables: ${oroot}`));
  const changed = changedNow();
  console.log(c("dim", `  Changed:      ${changed.length ? `${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` and ${changed.length - 10} more` : ""} (changed_files in ${STATUS_FILE})` : "no deliverable"}`));
  if (result.zipPath) console.log(c("dim", `  Zip:          ${result.zipPath}`));
  const finalState = result.stopped ? "stopped" : result.quotaWait ? "quota_wait" : result.state;
  // The judgment that asked for a correction tells the person how the work ended.
  if (correcting) return;
  for (const line of returnHandoffLines(oroot, finalState, projectId, partOf, process.stdout.isTTY ? "person" : "agent")) console.log(line);
  notifyFinish(projectId!, finalState.replace(/_/g, " "), oroot, result.gateOutcome);
  proposeSeatLessons();
  console.log("");
}

/** The run closes with revisions on record: one lesson proposal per revision
 *  item for each seat that worked (seat-lessons.ts). Pending until the owner
 *  accepts it; nothing here waits for that, and a failure never fails the run. */
function proposeSeatLessons(): void {
  if (kind !== "business" && kind !== "squad") return;
  try {
    const made = proposeLessons({ runDir: projDir, traceId: projectId!, entityKind: kind, entity: slug, seats: kind === "business" ? seatsThatWorked(projDir, slug) : null });
    if (!made.length) return;
    appendAudit({ event: "x_seat_lessons_proposed", trace_id: projectId, project_id: projectId, business_slug: kind === "business" ? slug : null,
      target_kind: kind, target_slug: slug, lessons: made.map((l) => ({ id: l.id, seat: l.seat, level: l.level })) }, projectRoot);
    const items = new Set(made.map((l) => `${l.revision}.${l.item}`)).size;
    console.log(c("cyan", `  ${items} correction(s) kept. To find the lessons they hold for the next works: nrv lessons digest`));
  } catch (e) {
    console.error(c("dim", `  (seat lessons not proposed: ${(e as Error)?.message ?? e})`));
  }
}

const reservedBefore = reservationsNow(oroot);
if (!res.ok) {
  const runtimeError = `revision run: ${res.error || res.stderr || `exit ${res.exitCode}`}`;
  console.error(c("red", `✗ revision failed (exit ${res.exitCode}): ${res.error || res.stderr || "unknown"}`));
  appendAudit({ event: "revision_failed", trace_id: projectId, project_id: projectId, business_slug: kind === "business" ? slug : null, target_kind: kind, exit_code: res.exitCode, error: res.error || res.stderr }, projectRoot);
  // A failed revision does NOT mean nothing changed on disk: the usual case is
  // a limit hit after the edits were written. Judge what exists instead of
  // abandoning it — same policy the dispatch path applies (deliverAfterRuntimeError).
  // No artifacts -> the historical exit 1 stands. When nothing changed there is
  // nothing new to judge: the change was not applied, unless a spent quota (it
  // waits for the reset) or a stop (its state stands) says more.
  if (noChanges && !quotaStop(runtimeError, finalRuntime) && !runClosed()) finishNoChanges(runtimeError);
  const outcome = deliverAfterRuntimeError({ ...deliveryArgs, runtimeError, errorContext: { revision: true } });
  if (!outcome.result) { notifyFinish(projectId!, "failed", oroot); process.exit(1); }
  dropAnsweredReservations(oroot, reservedBefore, outcome.result.gateOutcome);
  printOutcome(outcome.result!);
  process.exit(outcome.exitCode);
}

if (noChanges && !runClosed()) finishNoChanges(null);
const result = runDelivery(deliveryArgs);
dropAnsweredReservations(oroot, reservedBefore, result.gateOutcome);
printOutcome(result);
process.exit(result.exitCode);
