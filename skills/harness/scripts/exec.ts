#!/usr/bin/env bun
// exec.ts — the runtime, as itself. One prompt in, its answer out.
//
// Everything else in this engine wraps a brief: a persona, the autonomous
// directive, an outputs root, the ledger, the delivery pipeline, the quality
// gate. That wrapping is the product, and it is also why there was no way to
// ask a runtime a plain question. `--agent-x` is the thinnest dispatch and it
// still carries all of it.
//
// So this is the fourth thing `nrv` can do with a runtime, and the only one
// that promises nothing: no persona, no outputs directory, no gate, no run in
// the ledger. It exists for the errands around the work — check a fact, ask a
// second runtime when the one you are sitting in has hit a limit of its own,
// read something back in a language you do not write.
//
// It is also how one runtime hands a piece of work to another as itself: the
// agent the person talks to asks Muse for an image, or Codex for a review, in
// plain words, takes what comes back and carries on. `--work` lets the other
// runtime act in the current folder (write files, run commands) with the same
// autonomy a dispatch has, `--session=<id>` goes back to the session it left
// (every run prints its id), and `--detach` starts it as a job for a host whose
// command limit is shorter than the work (`nrv job wait <id>`). The caller
// chooses: `nrv exec` for the other runtime as itself, `nrv dispatch
// --runtime=<name>` for Nirvana's businesses and squads on that runtime.
//
// Three properties it must keep, each for a reason.
//
//   1. It says it did not pass the gate, on stderr, every time. The value of
//      this engine is that a deliverable has `gate_passed` behind it. A command
//      that returns raw text has nothing behind it, and silence about that
//      would be the dishonest kind of convenience.
//   2. Inside a running work it is counted. The operator opens one freely. A
//      business, or a squad dispatched on its own, opens one for a piece of its
//      work (--piece), taken from the quota of that work before anything starts
//      (lib/runtime-calls.ts), in a folder of its own. No other role opens one,
//      and what it opens (the `exec` role, dispatch-depth.ts) opens nothing:
//      without both, a worker shelling out to `nrv exec` would be an
//      unsupervised tree of agents with a different name.
//   3. Its cost is recorded. An errand that leaves no trace is how a bill
//      becomes a mystery.
//
//   nrv exec "what changed in the Codex CLI this month"
//   nrv exec --runtime=antigravity-cli "search the web for agent frameworks"
//   cat long-question.md | nrv exec --runtime=codex
//   nrv exec --json "one sentence on X" | jq -r .result
//   nrv exec --runtime=muse-code --work "make a square image of an octopus made of chips"
//   nrv exec --runtime=muse-code --work --session=<id> "now give it a blue background"
import { EXIT } from "../../_shared/lib/bun-helpers.ts";
import { createJob, finishJob, newJobId, openJobStore } from "../../_shared/lib/job-store.ts";
import { jobResultFile, JOB_ID_ENV, jobLogFile, startDetachedJob } from "../lib/job-launch.ts";
import { callsAreCounted, roleMayDispatch, roleRefusalMessage } from "../../_shared/lib/dispatch-depth.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import { resolveProjectRoot } from "../../_shared/lib/project-root.js";
import {
  CALL_BUSY_EXIT, CALL_ENV, CALL_REFUSED_EXIT, calledRuntimeDirective, callsLeft, callsOf, closeRuntime, findWork, finishCall, getCall, noteCall, openRuntimeCalls,
  recordedFiles, requestSha, reserveCall, WORK_ENV, WORKER_ENV, workOf, type CallFile, type CallState, type RuntimeCall,
} from "../lib/runtime-calls.ts";
import { classify } from "../lib/quota-detector.ts";
import { getCooldown, isInCooldown, markCooldown } from "../lib/cooldown-registry.ts";
import { changedFiles, snapshotFiles } from "../lib/revision-files.ts";
import { runHeadless, runtimeAvailable, listRuntimes, retiredRuntimeMessage, type Runtime } from "../../_shared/lib/host-agent-driver.ts";
import { canonicalRuntimeName, resolveRunRuntime, unavailableRuntimeMessage } from "../lib/runtime-rules.ts";
import { EFFORT_LEVELS, isEffortLevel } from "../../_shared/lib/system-model.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { stamp } from "../../_shared/lib/audit-provenance.ts";

/** Carries a detached run's prompt file to the child (`--detach`). */
const EXEC_PROMPT_FILE_ENV = "NIRVANA_EXEC_PROMPT_FILE";

/** Same shape every script in this directory uses; never fatal. */
function appendAudit(payload: Record<string, unknown>): void {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(harnessLogsDir({ cwd: process.cwd() }), today);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "audit.jsonl"), JSON.stringify(stamp({ ts: new Date().toISOString(), ...payload })) + "\n");
  } catch { /* non-fatal */ }
}

const ANSI = { reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m", yellow: "\x1b[33m", red: "\x1b[31m", lime: "\x1b[38;5;154m" };
const noColor = process.argv.includes("--no-color") || !process.stderr.isTTY;
const c = (color: keyof typeof ANSI, s: string) => (noColor ? s : `${ANSI[color]}${s}${ANSI.reset}`);

const argv = process.argv.slice(2);
const flag = (name: string) => argv.some((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const val = (name: string): string | undefined => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

function usage(code: number = EXIT.INVALID_ARGS): never {
  console.error("Usage: nrv exec [options] \"<prompt>\"        (or pipe the prompt on stdin)");
  console.error("");
  console.error("  The runtime, as itself. No persona, no outputs directory, no quality gate.");
  console.error("  For the errands around the work, and for handing a piece of it to another runtime.");
  console.error("");
  console.error("  --runtime=<name>     which runtime (default: the one this session is in)");
  console.error("  --model=<id>         the model, as the runtime names it (default: NIRVANA_MODEL, else the runtime's own)");
  console.error(`  --effort=<level>     ${EFFORT_LEVELS.join(" | ")} (default: NIRVANA_EFFORT, else the runtime's own)`);
  console.error("  --work               let it act in this folder: write files, run commands, without asking");
  console.error("  --session=<id>       go back to the session an earlier run printed (same runtime, same folder)");
  console.error("  --detach             start it as a job and print the job id; then nrv job wait <id>");
  console.error("  --json               print {ok, runtime, result, session_id, cost_usd, duration_ms}");
  console.error("  --timeout=<seconds>  give up after this long (default 300, with --work 1800)");
  console.error("  --max-budget=<usd>   spend ceiling, where the runtime accepts one");
  console.error("  --quiet              do not print the no-gate notice");
  console.error("");
  console.error("  Inside a running business or squad, each call is a piece of its work, counted against");
  console.error("  the quota of that work (exit 3: refused, do not insist; 75: too many running, wait for one):");
  console.error("  --piece=<name>       what this call makes; required there, at most 3 tries per piece");
  console.error("  --calls [<project>]  list a work's calls, their files and how many are left (--json); calls nothing");
  console.error("");
  console.error("Examples:");
  console.error("  nrv exec \"what changed in the Codex CLI this month\"");
  console.error("  nrv exec --runtime=antigravity-cli \"search the web for agent frameworks\"");
  console.error("  cat question.md | nrv exec --runtime=codex");
  console.error("  nrv exec --runtime=muse-code --work \"make a square image of an octopus made of chips\"");
  console.error("");
  console.error("  To produce something, dispatch it: nrv dispatch --auto --exec \"<brief>\"");
  process.exit(code);
}

// Asking what a command does is not a usage error. Same rule the update
// command had to learn: --help prints and exits 0, and does nothing else.
if (flag("help") || argv.includes("-h")) usage(EXIT.OK);

const asJson = flag("json");
const quiet = flag("quiet");
const work = flag("work");
const detach = flag("detach");
const session = val("session");
const piece = (val("piece") ?? "").trim();
/** A business or a squad at work: the call comes out of the quota of its work. */
const counted = callsAreCounted();
const workFolder = process.env[WORK_ENV] ?? process.env[RUN_WORKSPACE_ENV] ?? "";

if (flag("calls")) listCalls();

/** `--calls`: what a work asked of other runtimes, what came back, and what is left. Reads only. */
function listCalls(): never {
  const named = val("calls") ?? argv.find((a) => !a.startsWith("-"));
  const target = named && !named.startsWith("-") ? named : workFolder;
  const db = openRuntimeCalls();
  const found = target ? findWork(db, target) : null;
  if (!found) {
    console.error(c("red", target ? `✗ no work '${target}' opened a quota of calls to other runtimes` : "✗ say which work: nrv exec --calls <project id>"));
    process.exit(target ? EXIT.FAILURES : EXIT.INVALID_ARGS);
  }
  const calls = callsOf(db, found.folder);
  const left = callsLeft(db, found);
  if (asJson) {
    console.log(JSON.stringify({
      project: found.project, target: `${found.role === "squad" ? "squad" : "business"} ${found.target}`, folder: found.folder, calls: found.terms.calls, used: calls.length, left,
      runtimes: found.terms.runtimes, closed: found.closed,
      made: calls.map(({ id, piece: name, runtime: rt, state, started_at, duration_ms, session_id, dir, files, error }) => ({ id, piece: name, runtime: rt, state, started_at, duration_ms, session_id, dir, files, error })),
    }, null, 2));
    process.exit(EXIT.OK);
  }
  console.log(`${found.project ?? found.folder}: ${calls.length} of ${found.terms.calls} calls used, ${left} left (${found.terms.runtimes.join(", ") || "no runtime"})`);
  for (const [rt, why] of Object.entries(found.closed)) console.log(`  ${rt} is closed for this work: ${why}`);
  for (const call of calls) {
    console.log(`  ${call.piece} · ${call.runtime} · ${call.state}${call.duration_ms != null ? ` · ${(call.duration_ms / 1000).toFixed(0)}s` : ""}${call.session_id ? ` · session ${call.session_id}` : ""}${call.error ? ` · ${call.error}` : ""}`);
    for (const f of call.files) console.log(`    ${f.path} (${f.bytes} bytes)`);
  }
  process.exit(EXIT.OK);
}
// --model and --effort: for this call only, over NIRVANA_MODEL / NIRVANA_EFFORT.
// An effort the runtimes do not know is refused here, not dropped later: a
// typo would otherwise run at the runtime's own default and look obeyed.
const model = val("model");
if (model !== undefined && (!model.trim() || model.startsWith("-"))) {
  console.error(c("red", "✗ --model needs a model id: --model=<id>"));
  process.exit(EXIT.INVALID_ARGS);
}
const rawEffort = val("effort");
const effort = rawEffort === undefined ? undefined : rawEffort.trim().toLowerCase();
if (effort !== undefined && !isEffortLevel(effort)) {
  console.error(c("red", `✗ --effort must be one of ${EFFORT_LEVELS.join(" | ")}, not '${rawEffort}'`));
  process.exit(EXIT.INVALID_ARGS);
}
if (session !== undefined && (!session.trim() || session.startsWith("-"))) {
  console.error(c("red", "✗ --session needs the id an earlier run printed: --session=<id>"));
  process.exit(EXIT.INVALID_ARGS);
}
let timeoutMs = Math.max(1, Number(val("timeout") ?? (work ? 1800 : 300))) * 1000;
const budget = val("max-budget") ? Number(val("max-budget")) : undefined;

// The prompt: positional words, or stdin when it is piped. Parsed by INDEX and
// never by value — `indexOf` finds the first occurrence, so a prompt that
// repeats a word ("codex, compare codex and claude") would lose a piece of
// itself to the flag it happened to match.
const VALUE_FLAGS = new Set(["--runtime", "--timeout", "--max-budget", "--session", "--piece", "--model", "--effort"]);
const positional: string[] = [];
const flagArgs: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (VALUE_FLAGS.has(a)) { flagArgs.push(a, argv[i + 1] ?? ""); i++; continue; }   // its value belongs to it
  if (a.startsWith("--")) { flagArgs.push(a); continue; }
  positional.push(a);
}
// The job this run is, when `--detach` started it: the prompt waits in a file
// only this user can read, so it never sits in argv or in the job store, and
// the file is gone once read.
const adoptedJob = process.env[JOB_ID_ENV];
delete process.env[JOB_ID_ENV];
const promptFileEnv = process.env[EXEC_PROMPT_FILE_ENV];
delete process.env[EXEC_PROMPT_FILE_ENV];
const reservedCall = process.env[CALL_ENV];
delete process.env[CALL_ENV];
let prompt = positional.join(" ").trim();
if (!prompt && promptFileEnv) {
  try { prompt = fs.readFileSync(promptFileEnv, "utf8").trim(); } catch { /* reported as no prompt */ }
  try { fs.rmSync(promptFileEnv, { force: true }); } catch { /* best effort */ }
}
if (!prompt && !process.stdin.isTTY) prompt = (await Bun.stdin.text()).trim();
if (!prompt) usage();

const rawRuntime = val("runtime");
const explicit = (rawRuntime ? canonicalRuntimeName(rawRuntime) : undefined) as Runtime | undefined;
if (explicit && !listRuntimes().some((r) => r.name === explicit)) {
  const retired = retiredRuntimeMessage(explicit);
  console.error(c("red", retired
    ? `✗ runtime '${explicit}': ${retired}. Known: ${listRuntimes().map((r) => r.name).join(", ")}`
    : `✗ unknown runtime '${explicit}'. Known: ${listRuntimes().map((r) => r.name).join(", ")}`));
  process.exit(EXIT.INVALID_ARGS);
}
if (explicit && !runtimeAvailable(explicit)) {
  // Same rule the dispatcher holds to: a named runtime that is not installed is
  // a stop, never a silent substitution to another vendor.
  console.error(c("red", `✗ '${explicit}' is not installed on this machine. Install it, or name one that is.`));
  process.exit(EXIT.FAILURES);
}

const choice = resolveRunRuntime({ explicit: explicit ?? null, brief: prompt });
if (choice.unavailable) {
  // The brief named a runtime that is not here: same stop as --runtime.
  console.error(c("red", `✗ ${unavailableRuntimeMessage(choice)}`));
  process.exit(EXIT.FAILURES);
}
const runtime = choice.runtime;

// Inside a running work: the call is taken from its quota here, before a job or
// an agent exists. A detached run is the child of the command that took it.
const callsDb = counted ? openRuntimeCalls() : null;
const call: RuntimeCall | null = callsDb ? (adoptedJob && reservedCall ? adoptCall(reservedCall) : takeCall()) : null;

function refuseCall(message: string, code: number, left: number | null = null): never {
  appendAudit({ event: "x_runtime_call_refused", runtime, piece: piece || null, reason: message, calls_left: left, exit_code: code });
  if (asJson) console.log(JSON.stringify({ ok: false, refused: true, runtime, piece: piece || null, error: message, calls_left: left }, null, 2));
  console.error(c("red", `✗ nrv exec refused: ${message}`));
  process.exit(code);
}

function takeCall(): RuntimeCall {
  if (!explicit) refuseCall("inside a running work, name the runtime you call: --runtime=codex", EXIT.INVALID_ARGS);
  if (!piece) refuseCall("inside a running work, every call names the piece it makes: --piece \"<name of the piece>\"", EXIT.INVALID_ARGS);
  // Known to have no usage left, or to be signed out: it would answer with the
  // same error, so it is not opened and not counted.
  const root = resolveProjectRoot({ cwd: workFolder || process.cwd() }) ?? process.cwd();
  const paused = isInCooldown(root, runtime) ? getCooldown(root, runtime) : null;
  if (paused) refuseCall(`${runtime} has no usage left until ${paused.until_iso} (${paused.reason}). Do not call it before that: deliver the rest and list in your account of the work which pieces are missing and why`, CALL_REFUSED_EXIT);
  const r = reserveCall(callsDb!, {
    folder: workFolder, runtime, piece, request: prompt, session: session ?? null, worker: process.env[WORKER_ENV] ?? null, pid: process.pid,
  });
  if (!r.ok) refuseCall(r.message, r.kind === "busy" ? CALL_BUSY_EXIT : r.kind === "args" ? EXIT.INVALID_ARGS : CALL_REFUSED_EXIT, r.left);
  return r.call;
}

/** The call this job was started for: still open, and for this same request. */
function adoptCall(id: string): RuntimeCall {
  const taken = getCall(callsDb!, id);
  if (!taken || taken.state !== "running" || taken.request_sha256 !== requestSha(runtime, session ?? null, prompt)) refuseCall("this job has no call of its own in the quota", CALL_REFUSED_EXIT);
  noteCall(callsDb!, id, { pid: process.pid, job: adoptedJob });
  return taken;
}
if (call) timeoutMs = Math.min(timeoutMs, workOf(callsDb!, call.folder)!.terms.minutes * 60_000);

// --detach: every input was checked above, so the job fails only the way a run
// in the foreground would. The job store records the flags and the prompt's
// size, never the prompt.
if (detach && !adoptedJob) {
  // The operator rule holds before a job exists, not only inside it.
  if (!roleMayDispatch("exec")) {
    console.error(c("red", `✗ ${roleRefusalMessage("exec")}`));
    process.exit(EXIT.FAILURES);
  }
  let db: ReturnType<typeof openJobStore>;
  try { db = openJobStore(); } catch (e) {
    console.error(c("red", `✗ --detach needs the job store: ${(e as Error).message}`));
    process.exit(EXIT.FAILURES);
  }
  const id = newJobId();
  const promptFile = jobLogFile(id).replace(/\.log$/, ".prompt.md");
  fs.mkdirSync(path.dirname(promptFile), { recursive: true });
  fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
  const childFlags = flagArgs.filter((a) => a !== "--detach");
  const started = startDetachedJob(db!, {
    id, script: import.meta.path, args: childFlags, cwd: process.cwd(),
    command: ["exec", ...childFlags, `<prompt: ${prompt.length} chars>`],
    env: { ...process.env, [EXEC_PROMPT_FILE_ENV]: promptFile, ...(call ? { [CALL_ENV]: call.id } : {}) },
  });
  if (call) {
    if (started.ok) noteCall(callsDb!, call.id, { pid: started.job.pid!, job: id });
    else finishCall(callsDb!, call.id, { state: "failed", error: started.error });
  }
  if (!started.ok) {
    try { fs.rmSync(promptFile, { force: true }); } catch { /* best effort */ }
    console.error(c("red", `✗ nrv exec --detach: ${started.error}`));
    process.exit(EXIT.FAILURES);
  }
  console.log(id);
  if (!quiet) {
    console.error(c("dim", `▪ ${runtime} started in the background as job ${id}${call ? ` · ${call.piece} · ${callsLeft(callsDb!, workOf(callsDb!, call.folder)!)} calls left for this work` : ""}`));
    console.error(c("dim", `  Wait for it: nrv job wait ${id}  (exit 124 means still running: run it again)`));
  }
  process.exit(EXIT.OK);
}
const job = (() => {
  if (!adoptedJob) return null;
  try {
    const db = openJobStore();
    createJob(db, { id: adoptedJob, command: [], cwd: process.cwd(), pid: process.pid, detached: true });
    return { db, id: adoptedJob };
  } catch { return null; }
})();

const cwd = call ? call.dir : process.cwd();
if (!quiet && !asJson) console.error(c("dim", work ? `▪ ${runtime} — as itself, working in ${cwd}, no gate` : `▪ ${runtime} — raw, no gate`));
if (call) fs.mkdirSync(call.dir, { recursive: true });
const before = call ? snapshotFiles([call.dir]) : null;

const started = Date.now();
const r = runHeadless({
  runtime,
  prompt,
  cwd,
  // An errand runs like an errand: no project directories granted beyond the
  // one the operator is already standing in, and no subagents. Work runs with
  // the autonomy a dispatch has, in that same folder; the operator's
  // execution.headless_skip_permissions still decides (runHeadless).
  yolo: work,
  timeoutMs,
  ...(session ? { sessionId: session } : {}),
  ...(budget !== undefined ? { maxBudgetUsd: budget } : {}),
  ...(model ? { model: model.trim() } : {}),
  ...(effort ? { effort } : {}),
  dispatchRole: "exec",
  // A piece of a work: it may read the work's folder, writes in its own, and
  // is told that it opens nothing.
  ...(call ? { workCall: call.id, addDirs: [call.folder], appendSystemPrompt: calledRuntimeDirective(call.dir, work) } : {}),
});
const durationMs = Date.now() - started;
const sessionId = r.sessionId ?? null;

// How the call ended, with its files, before anything is said about it.
let files: CallFile[] = [];
let left: number | null = null;
if (call) {
  const verdict = classify(runtime, r);
  const spent = verdict.kind === "quota_exhausted" || verdict.kind === "auth_failed";
  const state: Exclude<CallState, "running"> = r.ok ? "answered" : spent ? "out_of_usage" : durationMs >= timeoutMs ? "timeout" : "failed";
  files = recordedFiles(changedFiles(before!, snapshotFiles([call.dir])));
  finishCall(callsDb!, call.id, { state, session_id: sessionId, duration_ms: durationMs, files, error: r.ok ? null : String(r.error || r.stderr || `exit ${r.exitCode}`).replace(/\s+/g, " ").slice(0, 300) });
  if (verdict.kind === "quota_exhausted" || verdict.kind === "auth_failed") {
    // The rest of the work does not ask it again, and neither does another run
    // of this project until it may have usage back.
    closeRuntime(callsDb!, call.folder, runtime, verdict.hint);
    const ttl = verdict.kind === "quota_exhausted" ? verdict.ttlSec : 900;
    try { markCooldown(resolveProjectRoot({ cwd: call.folder }) ?? call.folder, runtime, ttl, verdict.hint, verdict.kind === "quota_exhausted" ? verdict.window : "auth"); } catch { /* the work itself knows */ }
  }
  left = callsLeft(callsDb!, workOf(callsDb!, call.folder)!);
}

// What it cost and that it happened. Never the prompt: an errand can carry
// anything, and the audit is read by more people than the person who typed it.
try {
  appendAudit({
    event: "x_exec_passthrough",
    runtime, prompt_chars: prompt.length, ok: r.ok,
    cost_usd: r.costUsd ?? null, duration_ms: durationMs,
    runtime_source: choice.source, work, resumed: Boolean(session), job: job?.id ?? null,
    ...(call ? {
      project_id: workOf(callsDb!, call.folder)?.project ?? null, call: call.id, piece: call.piece, state: getCall(callsDb!, call.id)?.state ?? null,
      files: files.length, calls_left: left,
    } : {}),
  });
} catch { /* an errand is not worth failing over telemetry */ }

const report = {
  ok: r.ok, runtime, result: r.result ?? "", session_id: sessionId, resume_lost: r.resumeLost === true,
  warnings: r.warnings ?? [], cost_usd: r.costUsd ?? null, duration_ms: durationMs, gate: null, error: r.error ?? null,
  ...(call ? { piece: call.piece, dir: call.dir, files, calls_left: left } : {}),
};
if (job) {
  // What `nrv job wait` hands back for this job: the report, beside its log.
  try { fs.writeFileSync(jobResultFile(job.id), JSON.stringify(report, null, 2), { mode: 0o600 }); } catch { /* the log still has it */ }
  try { finishJob(job.db, job.id, { exit_code: r.ok ? EXIT.OK : EXIT.FAILURES, state: r.ok ? "answered" : "failed", cost_usd: r.costUsd ?? null }); } catch { /* the store refreshes a gone pid as lost */ }
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(r.ok ? EXIT.OK : EXIT.FAILURES);
}
for (const w of r.warnings ?? []) console.error(c("yellow", `▪ ${w}`));

const closed = call ? workOf(callsDb!, call.folder)?.closed[runtime] : undefined;
if (!r.ok) {
  console.error(c("red", `✗ ${runtime} failed: ${r.error || r.stderr || `exit ${r.exitCode}`}`));
  if (call) console.error(c("yellow", closed
    ? `▪ ${runtime} has no usage left for this work (${closed}). Do not call it again: deliver the rest and list in your account of the work which pieces are missing and why.`
    : `▪ this call counted: ${left} left for this work.`));
  process.exit(EXIT.FAILURES);
}

process.stdout.write((r.result ?? "").replace(/\s+$/, "") + "\n");
if (!quiet) {
  const cost = typeof r.costUsd === "number" ? ` · $${r.costUsd.toFixed(4)}` : "";
  console.error(c("dim", `▪ ${(durationMs / 1000).toFixed(1)}s${cost}`));
  if (sessionId) console.error(c("dim", `▪ session ${sessionId}: continue it with nrv exec --runtime=${runtime}${work ? " --work" : ""}${call ? ` --piece="${call.piece.replace(/"/g, "'")}"` : ""} --session=${sessionId} "<next>"`));
  console.error(c("yellow", work
    ? `▪ raw runtime output — it passed no quality gate, and nothing checked what it made in ${call ? call.dir : "this folder"}.`
    : "▪ raw runtime output — it passed no quality gate and produced no artifact."));
  if (call) {
    console.error(c("dim", files.length ? `▪ ${files.length} file(s):` : "▪ it made no file."));
    for (const f of files) console.error(c("dim", `  ${f.path} (${f.bytes} bytes)`));
    console.error(c("dim", `▪ ${left} call(s) left for this work. Open each file and check it before you use it.`));
  } else console.error(c("dim", "  To produce something the engine stands behind: nrv dispatch --auto --exec \"<brief>\""));
}
