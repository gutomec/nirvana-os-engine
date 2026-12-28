#!/usr/bin/env bun
// run-track.ts — `nrv run-track`: the ledger door for the AGENTIC path.
//
// The never-stall guarantee — "a brief that entered the system either reaches a
// terminal state or is picked up again, never forgotten" — was only ever true for
// scripted dispatch. `nrv dispatch --exec` opens a ledger run, heartbeats it, and
// the supervisor sweeps expired leases and notifies. An agent orchestrating the
// same brief in-session emitted audit events and opened NOTHING, so the supervisor
// had nothing to find: the run could die mid-flight and no one would ever learn.
//
// That is exactly what happened on 2026-08-10 in teste-novo-brandcraft: 11
// brief_received, 5 dispatch_squad, 8 gate_passed in the audit — and zero rows in
// the ledger. The owner was never told the work had finished, because nothing was
// watching it.
//
// This is the missing door. It is deliberately tiny: an agent should not need to
// understand the state machine to be covered by it.
//
//   nrv run-track open   --target <slug> --kind <business|squad|agent-x|clone> --outputs <dir> [--project <id>]
//   nrv run-track beat   <run-id>                    # still working (renews the lease)
//   nrv run-track close  <run-id> --state <delivered|withheld|failed> [--error "<why>"]
//                                                     # a close is final: `failed` ends in
//                                                     # `abandoned`, never resumed
//   nrv run-track stop   <run-id|project-id>         # end the dispatcher and its worker, close the run
//   nrv run-track list                               # what is open right now, IN THIS PROJECT
//   nrv run-track status <run-id|trace-id> [--json]  # one-shot: is it done, and how did it end
//   nrv run-track wait   <run-id|trace-id> [--timeout <sec>] [--json]
//                                                     # block until it is, woken by the signal;
//                                                     # always ends: 0, 1, 2, 75 (quota),
//                                                     # 76 (stalled)
//
// `status`/`wait` answer the question `close` exists to make answerable: a
// caller that started a dispatch detached (`nohup … &`) and either walked away
// or crashed and reconnected needs a door that still works once the run left
// `list`'s non-terminal view — see run-ledger.ts's done-sentinel
// (writeRunSignal, fired from markState on every delivered/withheld/failed/
// abandoned decision). `wait` blocks on an fs.watch of that signal's
// directory — event-driven, not a sleep-and-poll loop — with a slow DB
// recheck only as a backstop for a missed fs event.
//
// Every subcommand is scoped to the project this process is serving
// (NIRVANA_PROJECT_ROOT, else the first marker-bearing ancestor of cwd). A run
// of another project is neither listed nor closable here — see refuseForeignRun.
// `nrv supervisor status --all-projects` is the one machine-wide view left.
//
// `open` prints the run id on stdout, alone, so a caller can capture it.
// Every subcommand is fail-soft: a broken ledger must never take down real work.
// It degrades loudly (stderr) and exits 0, because losing the tracking of a run is
// bad, and losing the RUN because tracking broke is worse. `status`/`wait` are the
// one exception, by necessity: their whole job is to report the run's outcome
// through the process exit code, so a broken ledger there is reported honestly
// (exit 5) rather than swallowed into a false "still running".

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveScope } from "../../_shared/lib/scope.ts";
import {
  openLedger, openAgenticRun, markState, abandon, renewLease, findNonTerminal, getRun, findByTraceId,
  resolveProjectRoot, sameProjectRoot, isTerminal, pidAlive, runSignalDir,
  killProcessTree, processStartedAt, workerPidAlive, dispatcherAlive, runProcesses, quotaWaitOf,
  AGENTIC_LEASE_SEC, type RunState, type RunRow,
} from "../lib/run-ledger.ts";
import { notifyDesktop, outputsRootOf } from "../lib/os-notify.ts";
import { leaseLongExpired, stallNextSteps, STALLED_EXIT } from "../lib/stall-guard.ts";
import { closeOrcaWorker, orcaWorkerOf } from "../../_shared/lib/orca.ts";
import { endRunningCalls } from "../lib/runtime-calls.ts";

const argv = process.argv.slice(2);
const sub = argv[0];

function flag(name: string): string | undefined {
  const i = argv.findIndex(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i === -1) return undefined;
  const a = argv[i];
  return a.includes("=") ? a.split("=").slice(1).join("=") : argv[i + 1];
}

function warn(msg: string): void {
  process.stderr.write(`[run-track] ${msg}\n`);
}

/**
 * A project id that survives a round trip. The agentic path used to derive it from
 * the working directory and turned every hyphen into a slash — a run in
 * `teste-novo-brandcraft` was filed under `teste/novo/brandcraft`, which no lookup
 * would ever match. The directory NAME is the identity; separators are not.
 */
function defaultProjectId(): string {
  const root = resolveScope().projectRoot || process.cwd();
  return path.basename(path.resolve(root));
}

/**
 * A run of ANOTHER project is not this session's to touch.
 *
 * A session working in one project ran `list`, saw rows of two other
 * projects — the ledger showed the whole machine — and closed one of them. `list` no longer shows them; this refuses
 * the operation even when the id arrives some other way (a log, a paste, a
 * script). A LEGACY row (no project_root, nothing to derive it from) is let
 * through: ownership cannot be proven, and refusing would strand it forever.
 *
 * Exit 4, like a bad argument: the ledger is healthy and the run is intact, so
 * the fail-soft exit 0 of the other paths would be a lie about what happened.
 */
function refuseForeignRun(row: RunRow, action: string): void {
  const mine = resolveProjectRoot();
  if (!row.project_root || sameProjectRoot(row.project_root, mine)) return;
  process.stderr.write(
    `[run-track] refused: run '${row.run_id}' belongs to project ${row.project_root}` +
    `${row.project_id ? ` (${row.project_id})` : ""}, and this session serves ${mine ?? "no project"}.\n` +
    `  Nothing was ${action}. Run the command from inside the owning project, or use\n` +
    `  \`nrv supervisor status --all-projects\` for the whole-machine view.\n`,
  );
  process.exit(4);
}

function usage(code: number): never {
  process.stderr.write(
    "usage:\n" +
    "  nrv run-track open   --target <slug> --kind <business|squad|agent-x|clone> --outputs <dir> [--project <id>] [--runtime <r>]\n" +
    "  nrv run-track beat   <run-id>\n" +
    "  nrv run-track close  <run-id> --state <delivered|withheld|failed> [--error \"<why>\"]\n" +
    "  nrv run-track stop   <run-id|project-id>        # end the dispatcher and worker, close the run\n" +
    "  nrv run-track list                              # only this project's runs\n" +
    "  nrv run-track status <run-id|trace-id> [--json]  # finished? in which state?\n" +
    "  nrv run-track wait   <run-id|trace-id> [--timeout <sec>] [--json]\n",
  );
  process.exit(code);
}

/** How a caller OUTSIDE the ledger's own state machine reads a row: `failed`
 *  is recoverable INSIDE the ledger (the supervisor may resume the same
 *  run_id), but for one dispatch attempt it is exactly as final as
 *  delivered/withheld/abandoned — the process that held it already exited. A
 *  run whose worker died after writing never passes through `failed` (the
 *  salvage walks it straight into `verifying`), so a `failed` read here is not
 *  a recovery in progress.
 *  A row whose WORKER is still supposed to be at work (dispatched, running)
 *  and whose recorded pid is no longer alive is not "still running" either: it
 *  is `killed`, the fourth outcome the owner asked to distinguish from a live
 *  run. In `verifying` and `gated` the worker has ended by design and the
 *  dispatcher itself is judging and publishing, so a dead worker pid there
 *  says nothing (the pipeline also clears it). This is a READ — it never
 *  mutates the row; only the supervisor's own sweep gets to decide what
 *  happens to an abandoned run. Pid-less (agentic) rows are left as-is: their
 *  liveness is the supervisor's richer, multi-signal call
 *  (resolveAgenticLiveness), not this quick check. */
const WORKER_STATES: ReadonlySet<string> = new Set(["dispatched", "running"]);

/** Something recorded on the row is still working on it: its worker, its
 *  dispatcher (revise.ts records itself when it takes a row over), or a sweep
 *  recovering it. */
function anyoneAlive(row: RunRow): boolean {
  return (!!row.child_pid && pidAlive(row.child_pid)) || dispatcherAlive(row) || runProcesses(row, null).length > 0;
}

/**
 * Two more readings, both from 2026-10-14, where a `verifying` row whose
 * dispatcher had died five hours earlier read as `verifying`, with an
 * `ended_at`, and its usage-limit error in `error`:
 *
 *  - `quota_wait`: the row stopped on a spent quota whose reset is still
 *    ahead (run-ledger.ts quotaWaitOf), whether it reads `failed` (the
 *    pipeline's own quota stop) or a working state nobody drives any more.
 *    The supervisor resumes it at `retry_at`. Exit 75, "not done yet".
 *  - `stale`: a working state (verifying, gated, …) whose recorded dispatcher
 *    and worker are both dead. Nobody will move it until the supervisor
 *    sweeps it. Exit 1, like `killed`.
 *
 * A row with no dispatcher recorded (an agentic run, an older row) keeps its
 * state: its liveness is the supervisor's call.
 */
function interpretState(row: RunRow): string {
  if (isTerminal(row.state)) return row.state;
  // Stalled: the dispatcher's stall guard ended the worker (or the supervisor
  // escalated it). Nobody resumes it unasked: it is the agent's to act on.
  if (row.state === "stalled") return "stalled";
  // The safety net for a wedged sidecar: the dispatcher is alive, but nothing
  // has renewed the lease for longer than the stall threshold plus the grace,
  // so nothing will end it either. A waiter is told instead of left waiting.
  if (dispatcherAlive(row) && leaseLongExpired(row)) return "stalled";
  // Only a RECORDED dispatcher can be found dead: in verifying and gated the
  // worker has ended by design, so its pid alone says nothing.
  const dead = Number(row.meta?.dispatcher_pid) > 0 && !anyoneAlive(row);
  if (row.state === "failed") return quotaWaitOf(row) ? "quota_wait" : "failed";
  if (dead && quotaWaitOf(row)) return "quota_wait";
  // A dead worker pid is a killed run only when the dispatcher is gone too:
  // the pid the sidecar recorded can be a launcher that exited while the real
  // agent kept working, and the status flipped between killed and running.
  if (WORKER_STATES.has(row.state) && row.child_pid && !pidAlive(row.child_pid) && !dispatcherAlive(row)) return "killed";
  if (dead && row.state !== "stalled") return "stale";
  return row.state;
}

/** The wait's slow DB recheck; tests shorten it. */
const BACKSTOP_MS = Math.max(50, Number(process.env.NIRVANA_RUN_TRACK_BACKSTOP_MS) || 30_000);

const DONE_STATES = new Set(["delivered", "withheld", "abandoned", "failed", "killed", "stale", "quota_wait", "stalled"]);
const EXIT_BY_STATE: Record<string, number> = { delivered: 0, withheld: 2, failed: 1, abandoned: 1, killed: 1, stale: 1, quota_wait: 75, stalled: STALLED_EXIT };

function findRowById(id: string): RunRow | null {
  return getRun(handle, id) ?? findByTraceId(handle, id);
}

/** Print the answer and exit with the code the state maps to — 0 delivered,
 *  2 withheld, 1 failed/abandoned/killed, or 75 ("not done yet") for any live
 *  state `status` was asked to report on directly. */
function report(row: RunRow, state: string): never {
  const meta = row.meta ?? {};
  const outputsRoot = (typeof meta.outputs_root === "string" && meta.outputs_root)
    || (typeof meta.project_dir === "string" && meta.project_dir) || null;
  // ended_at only for a run that ended: a `verifying` row reported its last
  // update as `ended_at`, and the caller polled a "finished" run for minutes.
  const wait = state === "quota_wait" ? quotaWaitOf(row) : null;
  const payload = {
    run_id: row.run_id, trace_id: row.trace_id, state,
    ...(state !== row.state ? { ledger_state: row.state } : {}),
    outputs_root: outputsRoot, ended_at: isTerminal(row.state) ? (row.terminal_at ?? row.updated_at) : null,
    updated_at: row.updated_at, lease_expires_at: row.lease_expires_at,
    dispatcher_alive: dispatcherAlive(row),
    ...(wait ? { retry_at: wait.resetAt } : {}),
    ...(state === "stalled" ? {
      stall: row.meta?.stall ?? { rule: "lease_expired", reason: "the dispatcher is alive but nothing has renewed the run's lease for longer than the stall threshold plus the grace" },
      next: stallNextSteps(row.project_id ?? row.trace_id),
    } : {}),
    error: row.last_error,
  };
  if (argv.includes("--json")) {
    process.stdout.write(JSON.stringify(payload) + "\n");
  } else {
    const why = row.last_error ? ` — ${row.last_error}` : "";
    const retry = wait ? ` (retry at ${wait.resetAt})` : "";
    process.stdout.write(`${row.run_id} → ${state}${retry}${why}\n`);
    if (state === "stalled") for (const n of stallNextSteps(row.project_id ?? row.trace_id)) process.stdout.write(`  next: ${n}\n`);
  }
  process.exit(state in EXIT_BY_STATE ? EXIT_BY_STATE[state] : 75);
}

let handle;
try {
  handle = openLedger();
} catch (e) {
  warn(`ledger unavailable (${(e as Error).message}) — this run will NOT be tracked`);
  process.exit(0);
}
try {
  if (sub === "open") {
    const target = flag("target");
    const kind = flag("kind");
    if (!target || !kind) usage(4);
    const outputs = flag("outputs") || null;
    if (!outputs) warn("no --outputs given: the supervisor cannot read file activity, so a long run may be reported as stalled");
    const opened = openAgenticRun({
      projectId: flag("project") || defaultProjectId(),
      traceId: flag("trace") || null,
      targetSlug: target,
      targetKind: kind,
      outputsRoot: outputs,
      projectDir: outputs,
      runtime: flag("runtime") || null,
      meta: { opened_by: "run-track", cwd: process.cwd() },
    });
    if (!opened) process.exit(0);   // openAgenticRun already warned
    process.stdout.write(opened.runId + "\n");
    process.exit(0);
  }

  if (sub === "beat") {
    const runId = argv[1];
    if (!runId) usage(4);
    const beating = getRun(handle, runId);
    if (beating) refuseForeignRun(beating, "renewed");
    const ok = renewLease(handle, runId, Number(flag("seconds") || AGENTIC_LEASE_SEC));
    if (!ok) warn(`run '${runId}' is not renewable (unknown or already terminal)`);
    process.exit(0);
  }

  if (sub === "close") {
    const runId = argv[1];
    const state = flag("state") as RunState | undefined;
    if (!runId || !state) usage(4);
    if (!["delivered", "withheld", "failed"].includes(state)) {
      warn(`state must be delivered | withheld | failed (got '${state}')`);
      process.exit(4);
    }
    const before = getRun(handle, runId);
    if (!before) { warn(`run '${runId}' not found — nothing closed`); process.exit(0); }
    refuseForeignRun(before, "closed");
    // Walk the state machine rather than jumping: a run that is still `running`
    // cannot go straight to `delivered`, and refusing here would leave it open
    // forever — the very thing this command exists to prevent.
    for (const step of ["verifying", "gated"] as RunState[]) {
      try { markState(handle, runId, step); } catch { /* already past it */ }
    }
    markState(handle, runId, state, { error: flag("error") || undefined });
    // A close is the end of the run. `failed` is a recoverable state in the
    // ledger, because the engine uses it for failures it detected itself (a
    // runtime that died, a worker that stalled), and the supervisor resumes
    // those. A run someone CLOSED as failed was decided, not detected: left in
    // `failed`, the next sweep resumed it. A superseded attempt closed this way
    // was relaunched a day later on a runtime worker, rewrote its stale outputs
    // and spent quota on work a later attempt had already delivered. So the
    // declared failure is recorded, and the run ends in `abandoned`, which
    // carries the reason and which the supervisor never touches.
    if (state === "failed") abandon(handle, runId, `failed: ${flag("error") || "closed by the operator"}`);
    // A worker the engine opened in an Orca terminal is not in any process
    // tree here: closing its terminal is what ends that CLI (an agy left on a
    // trust dialog outlived its run by hours, 2026-10-15).
    const orca = orcaWorkerOf((getRun(handle, runId) ?? before).meta);
    if (orca && !closeOrcaWorker(orca)) warn(`could not close Orca terminal ${orca.terminal}; close it in Orca`);
    // The whole point of the ledger, from the owner's side: they are not
    // watching this terminal, so the END of the work has to travel to them.
    const label = { delivered: "delivered", withheld: "WITHHELD by the gate", failed: "FAILED" }[state] ?? state;
    const why = flag("error") ? ` — ${flag("error")}` : "";
    notifyDesktop("Nirvana-OS", `${before.target_kind ?? "run"}/${before.target_slug ?? runId}: ${label}${why}`, outputsRootOf(before));
    process.stdout.write(`${runId} → ${state}\n`);
    process.exit(0);
  }

  if (sub === "stop") {
    // Killing a run's processes by hand leaves its row open: once the lease
    // expires the supervisor takes it for a crash and resumes it, which is how
    // a Grok run its owner had stopped would have come back by itself. This
    // ends the dispatcher first (so it does not take a killed worker for a
    // failure and go on to the gate), then the worker, and closes the run.
    // Several at once, as a plan's parts are, take one process of this command.
    const targets = argv.slice(1).filter((a) => !a.startsWith("-"));
    if (!targets.length) usage(4);
    const target = targets.join(", ");
    const found = targets.flatMap((name) => {
      const one = getRun(handle, name);
      return one ? [one] : findNonTerminal(handle).filter(r => r.project_id === name || r.trace_id === name);
    });
    const rows = [...new Map(found.map((row) => [row.run_id, row])).values()];
    const open = rows.filter(r => !isTerminal(r.state));
    if (!open.length) { process.stdout.write(`no open run for '${target}'; nothing to stop\n`); process.exit(0); }
    for (const row of open) refuseForeignRun(row, "stopped");
    let stopFailed = false;
    for (const row of open) {
      const dispatcher = Number(row.meta?.dispatcher_pid) || 0;
      const startedAt = typeof row.meta?.dispatcher_started_at === "string" ? row.meta.dispatcher_started_at as string : null;
      const pids: number[] = [];
      // A pid whose start time no longer matches belongs to another process now.
      if (dispatcher > 0 && pidAlive(dispatcher) && (!startedAt || (processStartedAt(dispatcher) ?? startedAt) === startedAt)) pids.push(dispatcher);
      if (workerPidAlive(row)) pids.push(row.child_pid!);
      // The pids on the row can be stale while the run still works: a sweep
      // recovering it, a revise started for it. Found by what they run.
      pids.push(...runProcesses(row));
      // Every process of the run, the dispatcher's and the worker's trees, from
      // one snapshot: a worker the CLI launcher started as a grandchild
      // outlived the stop when only the recorded pids were signalled.
      const ended = [...new Set(pids.flatMap((pid) => killProcessTree(pid)))];
      let deadline = Date.now() + 5_000;
      while (ended.some(pidAlive) && Date.now() < deadline) Bun.sleepSync(100);
      for (const pid of ended.filter(pidAlive)) killProcessTree(pid, "SIGKILL");
      deadline = Date.now() + 2_000;
      while (ended.some(pidAlive) && Date.now() < deadline) Bun.sleepSync(100);
      const survivors = ended.filter(pidAlive);
      // A worker in an Orca terminal is not in the dispatcher's tree: closing
      // its terminal is what ends that CLI (an agy left on a trust dialog
      // outlived a stop by hours, 2026-10-15).
      const fresh = getRun(handle, row.run_id) ?? row;
      const orca = orcaWorkerOf(fresh.meta);
      let orcaNote = "";
      if (orca) {
        const closed = closeOrcaWorker(orca);
        orcaNote = closed ? ` · closed Orca terminal ${orca.terminal}` : ` · could not close Orca terminal ${orca.terminal}; close it in Orca`;
        if (!closed) stopFailed = true;
      }
      // The dispatcher may have closed the run itself on the way out.
      if (!isTerminal(getRun(handle, row.run_id)?.state ?? "abandoned")) abandon(handle, row.run_id, "stopped by the user");
      // Its calls to other runtimes are jobs of their own, outside its tree.
      const called = row.project_id ? endRunningCalls({ project: row.project_id }, "the run was stopped") : 0;
      if (called) orcaNote += ` · ended ${called} call(s) to another runtime`;
      process.stdout.write(`${row.run_id} stopped${ended.length ? ` (ended ${ended.length} process(es): ${ended.join(", ")})` : " (no live process)"}${orcaNote}\n`);
      if (survivors.length) { warn(`pid ${survivors.join(", ")} still alive after SIGKILL; end it from the task manager`); stopFailed = true; }
    }
    process.exit(stopFailed ? 1 : 0);
  }

  if (sub === "list") {
    // This project's open runs, never the machine's. `nrv supervisor status
    // --all-projects` is the one place that still shows everything.
    const rows = findNonTerminal(handle);
    if (!rows.length) {
      const root = resolveProjectRoot();
      process.stdout.write(`no open runs${root ? ` in ${root}` : ""}\n`);
      process.exit(0);
    }
    // The `run_id` column is the point of the listing: `beat` and `close` take
    // that id and nothing else. It used to print `project_id` alone — a
    // directory basename — so the one command that discovers open runs handed
    // over an identifier the two commands that act on them answer `not found`
    // to, and the id had to be read out of the SQLite file by hand. Both are
    // here now, labelled, because they are different things and neither
    // substitutes for the other.
    process.stdout.write(
      `${"state".padEnd(10)} ${"run_id".padEnd(24)} ${"project".padEnd(24)} target  lease→\n`,
    );
    for (const r of rows) {
      process.stdout.write(
        `${r.state.padEnd(10)} ${r.run_id.padEnd(24)} ${String(r.project_id ?? "?").padEnd(24)} ${String(r.target_kind ?? "?")}/${String(r.target_slug ?? "?")}  lease→${String(r.lease_expires_at ?? "").slice(11, 19)}\n`,
      );
    }
    process.exit(0);
  }

  if (sub === "status") {
    const id = argv[1];
    if (!id) usage(4);
    const row = findRowById(id);
    if (!row) { warn(`no run found for '${id}' (checked run_id and trace_id)`); process.exit(5); }
    refuseForeignRun(row, "queried");
    report(row, interpretState(row));
  }

  if (sub === "wait") {
    const id = argv[1];
    if (!id) usage(4);
    const timeoutSec = Number(flag("timeout") || "0");

    // The row can legitimately not exist YET: a caller that just backgrounded
    // the dispatch (`( nohup nrv dispatch … & )`) and immediately asks to wait
    // races the row's own creation — openRun happens a moment into the child's
    // startup (argv parsing, preflight), not before it. A short, bounded grace
    // of real existence checks (never the terminal decision itself, which stays
    // event-driven below) turns that race into a wait instead of a false "no
    // such run" for a dispatch that is, in truth, seconds from opening its row.
    const graceMs = timeoutSec > 0 ? Math.min(10_000, timeoutSec * 1000) : 10_000;
    let row0 = findRowById(id);
    const graceUntil = Date.now() + graceMs;
    while (!row0 && Date.now() < graceUntil) {
      await new Promise(r => setTimeout(r, 200));
      row0 = findRowById(id);
    }
    if (!row0) { warn(`no run found for '${id}' (checked run_id and trace_id)`); process.exit(5); }
    refuseForeignRun(row0, "awaited");
    const runId = row0.run_id;

    const early = interpretState(row0);
    if (DONE_STATES.has(early)) report(row0, early);

    const dir = runSignalDir();
    fs.mkdirSync(dir, { recursive: true });
    const sigFile = `${runId}.json`;
    const sigPath = path.join(dir, sigFile);

    await new Promise<void>((resolve) => {
      let settled = false;
      let watcher: fs.FSWatcher | null = null;
      let backstop: ReturnType<typeof setInterval> | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settle = () => {
        if (settled) return;
        settled = true;
        watcher?.close();
        if (backstop) clearInterval(backstop);
        if (timer) clearTimeout(timer);
        resolve();
      };
      // A signal file left by an earlier attempt of the same run (a resumed
      // stall, a revised failure) is not this attempt's end: the row decides.
      const decided = () => { const fresh = getRun(handle, runId); return !!fresh && DONE_STATES.has(interpretState(fresh)); };
      if (fs.existsSync(sigPath) && decided()) { settle(); return; }
      try {
        watcher = fs.watch(dir, (_event, filename) => {
          if (filename === sigFile && fs.existsSync(sigPath) && decided()) settle();
        });
      } catch { /* fs.watch unsupported here: the backstop below still gets there */ }
      // Backstop, never the mechanism: a resumed run whose decision this
      // process never saw as an fs event, or a platform where fs.watch drops
      // one, is still found — just on a slow clock, and only as a fallback.
      backstop = setInterval(() => { if (decided()) settle(); }, BACKSTOP_MS);
      if (timeoutSec > 0) timer = setTimeout(settle, timeoutSec * 1000);
    });

    const final = getRun(handle, runId) ?? row0;
    const finalState = interpretState(final);
    if (DONE_STATES.has(finalState)) report(final, finalState);
    // Timed out: honest about not knowing, never a fabricated terminal state.
    if (argv.includes("--json")) {
      process.stdout.write(JSON.stringify({ run_id: runId, trace_id: final.trace_id, state: finalState, timed_out: true }) + "\n");
    } else {
      process.stdout.write(`${runId} → still ${finalState} (timed out after ${timeoutSec}s)\n`);
    }
    process.exit(6);
  }

  usage(sub ? 4 : 0);
} catch (e) {
  warn(`failed: ${(e as Error).message} — the run continues untracked`);
  process.exit(0);
}
