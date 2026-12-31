// job-launch.ts — start an engine command as a detached job, and end one.
//
// `nrv dispatch --detach` and the `dispatch` and `revise` tools of `nrv mcp`
// start their work the same way: a row in the job store first, then bun on the
// engine's own script, detached, with its output in the job's log. The child
// adopts the row through NIRVANA_JOB_ID and records how it ended, so the work
// outlives whoever started it. `nrv job cancel` and the `job_cancel` tool end a
// job the same way too: its process tree, then its run in the ledger.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import { cancelJob, cancelJobsOfPids, createJob, finishJob, getJob, JOB_ID_RE, jobStoreFile, newJobId, noteJob, openJobStore, stateFromExit, type Job } from "../../_shared/lib/job-store.ts";
import { killProcessTree, pidAlive } from "./run-ledger.ts";
import { descendants, processTable } from "./process-cpu.ts";
import { othersAtWork, recordRemoved, removedLine, removeNewDepFolders, takeScan } from "./dep-leftovers.ts";
import { releaseHostForJob } from "./host-session.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

/** The variable a detached child reads to adopt the row its parent created. */
export const JOB_ID_ENV = "NIRVANA_JOB_ID";

/** Where a job's output goes. */
export function jobLogFile(id: string): string {
  return path.join(path.dirname(jobStoreFile()), "jobs", `${id}.log`);
}

/** Where a detached `nrv exec` or `nrv muse-app` leaves its report, for `nrv job wait` to hand back. */
export function jobResultFile(id: string): string {
  return path.join(path.dirname(jobStoreFile()), "jobs", `${id}.result.json`);
}

export interface DetachedJobInit {
  /** The id to use; a new one when omitted. */
  id?: string;
  /** The script bun runs, and its arguments. */
  script: string;
  args: string[];
  /** The command as recorded, without `nrv`: `["dispatch", ...]`. */
  command: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  project?: string | null;
}

/** Record the job, start the script in the background and return the row.
 *  `ok: false` when no process could be started; the row then reads failed. */
export function startDetachedJob(db: Database, init: DetachedJobInit): { ok: true; job: Job } | { ok: false; job: Job; error: string } {
  const id = init.id ?? newJobId();
  const logFile = jobLogFile(id);
  createJob(db, { id, command: init.command, cwd: init.cwd, detached: true, log_file: logFile, project: init.project ?? null });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, "a");
  let childPid: number | undefined;
  let error = "";
  try {
    // bun itself, on the engine's own script: no shell and no launcher to resolve, on any system.
    const child = spawn(process.execPath, [...ENGINE_BUN_ARGS, init.script, ...init.args], {
      cwd: init.cwd, env: { ...(init.env ?? process.env), [JOB_ID_ENV]: id }, detached: true, stdio: ["ignore", fd, fd], windowsHide: true,
    });
    child.on("error", () => { /* recorded below: no pid */ });
    child.unref();
    childPid = child.pid;
  } catch (e) { error = (e as Error).message; }
  fs.closeSync(fd);
  if (!childPid) {
    finishJob(db, id, { exit_code: 1, state: "failed" });
    return { ok: false, job: getJob(db, id)!, error: error || `the background run could not be started (see ${logFile})` };
  }
  noteJob(db, id, { pid: childPid });
  return { ok: true, job: getJob(db, id)! };
}

/** This process as the job its starter recorded (JOB_ID_ENV), when there is one:
 *  the row says it runs, and how it ended on the way out. `outputs` is asked
 *  for then: the folder whose `_STATUS.json` says the state. */
export function adoptJob(command: string[], outputs: () => string | null, runDir?: string): string | null {
  const id = process.env[JOB_ID_ENV];
  delete process.env[JOB_ID_ENV];
  if (!id || !JOB_ID_RE.test(id)) return null;
  try {
    const db = openJobStore();
    createJob(db, { id, command, cwd: process.cwd(), pid: process.pid, detached: true });
    if (runDir) noteJob(db, id, { run_dir: runDir });
    process.on("exit", (code) => {
      const dir = outputs();
      let state: string | null = null;
      // A status file that says what the work cost (a plan's account of the whole does) gives the job its cost.
      let cost: number | null = null;
      if (dir) {
        try {
          const status = JSON.parse(fs.readFileSync(path.join(dir, "_STATUS.json"), "utf8"));
          state = status?.state ?? null;
          cost = typeof status?.cost_usd === "number" ? status.cost_usd : null;
        } catch { /* no status file */ }
      }
      try { finishJob(db, id, { exit_code: code ?? 0, state: state ?? stateFromExit(code ?? 0), outputs_dir: dir, cost_usd: cost }); } catch { /* the job then reads as lost */ }
    });
  } catch { /* no job store: the work runs, unrecorded */ }
  return id;
}

/** End a running job: its processes (TERM, then KILL for the ones left), and
 *  its run in the ledger the way `nrv run-track stop` closes one, so the
 *  supervisor does not take the stopped run for a crash and resume it. */
export function endJob(db: Database, job: Job): { job: Job | null; cancelled: boolean; inside: Job[] } {
  let tree: number[] = [];
  // The jobs that run inside it (a plan's parts) are marked before any process is ended, as the job itself is: whoever
  // lists the jobs while the processes go, which takes seconds when one does not answer, would find a part with no
  // process and take it for one that crashed. Windows names only the root of what it ends, so this finds them there too.
  const inside: Job[] = [];
  const r = cancelJob(db, job.id, (pid) => {
    const table = processTable();
    if (table) inside.push(...cancelJobsOfPids(db, descendants(table, pid)));
    const ended = killProcessTree(pid);
    tree = ended;
    let deadline = Date.now() + 5_000;
    while (ended.some(pidAlive) && Date.now() < deadline) Bun.sleepSync(100);
    for (const p of ended.filter(pidAlive)) killProcessTree(p, "SIGKILL");
    deadline = Date.now() + 2_000;
    while (ended.some(pidAlive) && Date.now() < deadline) Bun.sleepSync(100);
  });
  // Its processes are gone: what the runs opened on this computer closes now when no other run is left.
  if (r.cancelled && job.pid != null) releaseHostForJob(job.pid);
  // One that began between the look and the end, or where the processes could not be listed, is marked now.
  if (r.cancelled) inside.push(...cancelJobsOfPids(db, tree.filter((pid) => pid !== job.pid)));
  // A plan that could not close itself (Windows' taskkill reaches no handler; elsewhere one killed after its TERM) is
  // closed here the way it closes itself; one that did is left as it is.
  if (r.cancelled && job.command[0] === "multi-target" && job.command[1] === "run" && job.command[2]) {
    spawnSync(process.execPath, [...ENGINE_BUN_ARGS, path.join(import.meta.dir, "..", "scripts", "multi-target.ts"), "stopped", job.command[2], ...(job.project ? ["--project", job.project] : []), "--reason", "cancelled (SIGTERM)"], {
      cwd: fs.existsSync(job.cwd) ? job.cwd : process.cwd(), stdio: "ignore", windowsHide: true, timeout: 30_000,
    });
  }
  // What the stopped runs installed in their projects goes as at their own end, from the look each kept at its start.
  for (const stopped of r.cancelled ? [job, ...inside] : []) {
    const scan = takeScan(stopped.id);
    if (!scan) continue;
    try {
      // Its row as it is now: the run may have named its folder after the caller read it.
      const now = getJob(db, stopped.id) ?? stopped;
      const removed = removeNewDepFolders(scan, { own: now.outputs_dir, othersAtWork: othersAtWork(db, now.id, now.project, scan.root) });
      recordRemoved(now.outputs_dir, removed);
      const line = removedLine(removed);
      if (line) console.error(line);
    } catch { /* kept: the next run sees it */ }
  }
  // A plan's parts share its folder: their runs close together, in one process, not one after the other.
  const runsIn = new Map<string, Set<string>>();
  for (const stopped of r.cancelled ? [job, ...inside] : []) {
    if (!stopped.project) continue;
    const cwd = fs.existsSync(stopped.cwd) ? stopped.cwd : process.cwd();
    runsIn.set(cwd, (runsIn.get(cwd) ?? new Set()).add(stopped.project));
  }
  for (const [cwd, projects] of runsIn) {
    spawnSync(process.execPath, [...ENGINE_BUN_ARGS, path.join(import.meta.dir, "..", "scripts", "run-track.ts"), "stop", ...projects], {
      cwd, stdio: "ignore", windowsHide: true, timeout: 30_000 + 10_000 * (projects.size - 1),
    });
  }
  return { ...r, inside };
}

/** What a stopped job is started again with, to go on from where it was, or why it cannot be. */
export function resumeArgs(job: Job): { ok: true; script: string; args: string[]; command: string[] } | { ok: false; reason: string } {
  const [name, ...rest] = job.command;
  const script = (file: string) => path.join(import.meta.dir, "..", "scripts", file);
  if (job.status === "running") return { ok: false, reason: "it is still running" };
  if (name === "multi-target" && rest[0] === "run" && rest[1]) {
    if (job.state === "delivered") return { ok: false, reason: "it delivered" };
    // One whose process went away without closing it is taken up as it is; one that closed is opened again.
    const args = [...rest.filter((a) => a !== "--retry-failed" && a !== "--detach"), ...(job.status === "lost" ? [] : ["--retry-failed"])];
    return { ok: true, script: script("multi-target.ts"), args, command: ["multi-target", ...args] };
  }
  if (name !== "dispatch") return { ok: false, reason: `nrv ${name ?? "?"} keeps nothing to go on from` };
  if (job.status !== "cancelled" && job.status !== "lost") return { ok: false, reason: `it ended by itself (${job.state ?? "unknown"}): \`nrv revise ${job.project ?? "<project>"} "<change>"\` goes on with its worker` };
  // A plan starts its parts and follows them: one taken up alone would run beside the plan.
  if (rest.some((a) => a === "--run-id" || a.startsWith("--run-id="))) return { ok: false, reason: "it is one part of a plan: resume the plan's own job, which goes on with every part that did not deliver" };
  const named = rest.some((a) => a === "--project" || a.startsWith("--project="));
  if (!named && !job.project) return { ok: false, reason: "it was stopped before it had a folder: start it again" };
  const args = [...rest.filter((a) => a !== "--detach"), ...(named ? [] : ["--project", job.project!])];
  return { ok: true, script: script("dispatch.ts"), args, command: ["dispatch", ...args] };
}

/** The stopped jobs that can go on and were not taken up since, the newest first: the same run, or the same plan, started later is it going on. */
export function stoppedToGoOn(jobs: readonly Job[]): Job[] {
  const same = (a: Job, b: Job) => (a.project && a.project === b.project) || (a.command[0] === "multi-target" && b.command[0] === "multi-target" && a.command[2] === b.command[2] && a.cwd === b.cwd);
  return jobs
    .filter((job) => (job.status === "cancelled" || job.status === "lost") && resumeArgs(job).ok)
    .filter((job) => !jobs.some((later) => later.id !== job.id && later.started_at > job.started_at && same(job, later)))
    .sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
}

/** The last lines of a job's output, for a caller that needs to see why it stopped. */
export function jobLogTail(job: Job, lines = 20): string {
  if (!job.log_file) return "";
  try {
    const text = fs.readFileSync(job.log_file, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    return text.split(/\r?\n/).filter((l) => l.trim()).slice(-lines).join("\n");
  } catch { return ""; }
}
