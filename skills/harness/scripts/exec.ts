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
//   2. It is an OPERATOR tool. The role stamp (dispatch-depth.ts) gives it an
//      empty allowance, so a squad, a seat, a director or another exec cannot
//      open one. Without that it would be the perfect hole: a seat shelling out
//      to `nrv exec` is an unsupervised agent with a different name.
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
import { execResultFile, JOB_ID_ENV, jobLogFile, startDetachedJob } from "../lib/job-launch.ts";
import { roleMayDispatch, roleRefusalMessage } from "../../_shared/lib/dispatch-depth.ts";
import { runHeadless, runtimeAvailable, listRuntimes, retiredRuntimeMessage, type Runtime } from "../../_shared/lib/host-agent-driver.ts";
import { canonicalRuntimeName, resolveRunRuntime, unavailableRuntimeMessage } from "../lib/runtime-rules.ts";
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
  console.error("  --work               let it act in this folder: write files, run commands, without asking");
  console.error("  --session=<id>       go back to the session an earlier run printed (same runtime, same folder)");
  console.error("  --detach             start it as a job and print the job id; then nrv job wait <id>");
  console.error("  --json               print {ok, runtime, result, session_id, cost_usd, duration_ms}");
  console.error("  --timeout=<seconds>  give up after this long (default 300, with --work 1800)");
  console.error("  --max-budget=<usd>   spend ceiling, where the runtime accepts one");
  console.error("  --quiet              do not print the no-gate notice");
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
if (session !== undefined && (!session.trim() || session.startsWith("-"))) {
  console.error(c("red", "✗ --session needs the id an earlier run printed: --session=<id>"));
  process.exit(EXIT.INVALID_ARGS);
}
const timeoutMs = Math.max(1, Number(val("timeout") ?? (work ? 1800 : 300))) * 1000;
const budget = val("max-budget") ? Number(val("max-budget")) : undefined;

// The prompt: positional words, or stdin when it is piped. Parsed by INDEX and
// never by value — `indexOf` finds the first occurrence, so a prompt that
// repeats a word ("codex, compare codex and claude") would lose a piece of
// itself to the flag it happened to match.
const VALUE_FLAGS = new Set(["--runtime", "--timeout", "--max-budget", "--session"]);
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
    env: { ...process.env, [EXEC_PROMPT_FILE_ENV]: promptFile },
  });
  if (!started.ok) {
    try { fs.rmSync(promptFile, { force: true }); } catch { /* best effort */ }
    console.error(c("red", `✗ nrv exec --detach: ${started.error}`));
    process.exit(EXIT.FAILURES);
  }
  console.log(id);
  if (!quiet) {
    console.error(c("dim", `▪ ${runtime} started in the background as job ${id}`));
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

if (!quiet && !asJson) console.error(c("dim", work ? `▪ ${runtime} — as itself, working in ${process.cwd()}, no gate` : `▪ ${runtime} — raw, no gate`));

const started = Date.now();
const r = runHeadless({
  runtime,
  prompt,
  cwd: process.cwd(),
  // An errand runs like an errand: no project directories granted beyond the
  // one the operator is already standing in, and no subagents. Work runs with
  // the autonomy a dispatch has, in that same folder; the operator's
  // execution.headless_skip_permissions still decides (runHeadless).
  yolo: work,
  timeoutMs,
  ...(session ? { sessionId: session } : {}),
  ...(budget !== undefined ? { maxBudgetUsd: budget } : {}),
  dispatchRole: "exec",
});
const durationMs = Date.now() - started;
const sessionId = r.sessionId ?? null;

// What it cost and that it happened. Never the prompt: an errand can carry
// anything, and the audit is read by more people than the person who typed it.
try {
  appendAudit({
    event: "x_exec_passthrough",
    runtime, prompt_chars: prompt.length, ok: r.ok,
    cost_usd: r.costUsd ?? null, duration_ms: durationMs,
    runtime_source: choice.source, work, resumed: Boolean(session), job: job?.id ?? null,
  });
} catch { /* an errand is not worth failing over telemetry */ }

const report = {
  ok: r.ok, runtime, result: r.result ?? "", session_id: sessionId, resume_lost: r.resumeLost === true,
  warnings: r.warnings ?? [], cost_usd: r.costUsd ?? null, duration_ms: durationMs, gate: null, error: r.error ?? null,
};
if (job) {
  // What `nrv job wait` hands back for this job: the report, beside its log.
  try { fs.writeFileSync(execResultFile(job.id), JSON.stringify(report, null, 2), { mode: 0o600 }); } catch { /* the log still has it */ }
  try { finishJob(job.db, job.id, { exit_code: r.ok ? EXIT.OK : EXIT.FAILURES, state: r.ok ? "answered" : "failed", cost_usd: r.costUsd ?? null }); } catch { /* the store refreshes a gone pid as lost */ }
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(r.ok ? EXIT.OK : EXIT.FAILURES);
}
for (const w of r.warnings ?? []) console.error(c("yellow", `▪ ${w}`));

if (!r.ok) {
  console.error(c("red", `✗ ${runtime} failed: ${r.error || r.stderr || `exit ${r.exitCode}`}`));
  process.exit(EXIT.FAILURES);
}

process.stdout.write((r.result ?? "").replace(/\s+$/, "") + "\n");
if (!quiet) {
  const cost = typeof r.costUsd === "number" ? ` · $${r.costUsd.toFixed(4)}` : "";
  console.error(c("dim", `▪ ${(durationMs / 1000).toFixed(1)}s${cost}`));
  if (sessionId) console.error(c("dim", `▪ session ${sessionId}: continue it with nrv exec --runtime=${runtime}${work ? " --work" : ""} --session=${sessionId} "<next>"`));
  console.error(c("yellow", work
    ? "▪ raw runtime output — it passed no quality gate, and nothing checked what it made in this folder."
    : "▪ raw runtime output — it passed no quality gate and produced no artifact."));
  console.error(c("dim", "  To produce something the engine stands behind: nrv dispatch --auto --exec \"<brief>\""));
}
