// works.ts — the work an agent asked for through the cloud door.
//
// One file per work, with an id of its own: the agent never sees a job id, a
// run id or a folder, and one agent never sees what another asked. A change to
// a work that ended is one more job of the same work.
//
// A work is started by this code, as the same background job `nrv dispatch
// --detach` makes, in the project the person gave the agent. It gets the
// declared environment (`_shared/lib/child-env.ts`): what the runtimes need,
// not every credential of the server that started it.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { childEnvFor } from "../../../_shared/lib/child-env.ts";
import type { Database } from "bun:sqlite";
import { getJob, newJobId, openJobStore, refreshJob, type Job } from "../../../_shared/lib/job-store.ts";
import { startDetachedJob } from "../job-launch.ts";
import { pidAlive } from "../run-ledger.ts";
import { cloudDir, readJson, writePrivate, type DoorAgent } from "./store.ts";

const SCRIPTS = path.join(import.meta.dir, "..", "..", "scripts");
export const WORK_ID_RE = /^w-[0-9a-z]{6,12}-[0-9a-f]{6}$/;
const DAY_MS = 24 * 3600_000;
/** A request nobody allowed lapses. */
export const ASK_MS = 24 * 3600_000;
/** Works of one agent at the same time. */
export const RUNNING_MAX = 3;

export type Step =
  | { kind: "start"; target: string; brief: string }
  | { kind: "change"; change: string };

export interface Work {
  id: string;
  /** The agent's uid, and its name for the person's lists. */
  agent: string;
  agent_id: string;
  /** The project's folder: never told to the agent. */
  project: string;
  title: string;
  target: string;
  at: string;
  /** The jobs it became, the first and then each change. */
  jobs: { id: string; at: string }[];
  /** What waits for the person's yes, when the agent asks first. */
  waiting?: { step: Step; since: string; budget_usd?: number };
  /** Why the last step did not run. */
  stopped?: { why: "refused" | "expired" | "withdrawn" | "failed"; at: string; detail?: string };
}

const worksDir = (dir: string) => path.join(dir, "works");
const fileOf = (dir: string, id: string) => path.join(worksDir(dir), `${id}.json`);

export function readWork(id: string, dir: string = cloudDir()): Work | null {
  return WORK_ID_RE.test(id) ? lapse(readJson<Work>(fileOf(dir, id)), dir) : null;
}

/** Newest first. */
export function listWorks(dir: string = cloudDir()): Work[] {
  let names: string[] = [];
  try { names = fs.readdirSync(worksDir(dir)); } catch { return []; }
  return names.filter(name => WORK_ID_RE.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
    .map(name => lapse(readJson<Work>(path.join(worksDir(dir), name)), dir))
    .filter((work): work is Work => !!work)
    .sort((a, b) => b.at.localeCompare(a.at));
}

const KEPT_DAYS = 90;

/** Forgets the works nobody follows any more, when the door opens. What they delivered stays where it is. */
export function tidyWorks(dir: string = cloudDir(), now = Date.now()): number {
  const old = listWorks(dir).filter(work => !work.waiting && now - Date.parse(work.jobs[work.jobs.length - 1]?.at ?? work.at) > KEPT_DAYS * DAY_MS && jobOf(work)?.status !== "running");
  if (!old.length) return 0;
  const names = fs.readdirSync(worksDir(dir));
  for (const work of old) {
    const jobs = new Set(work.jobs.map(job => `${job.id}.md`));
    for (const name of names) if (name.startsWith(`${work.id}.`) || jobs.has(name)) fs.rmSync(path.join(worksDir(dir), name), { force: true });
  }
  return old.length;
}

/** A request that waited a day for its yes lapses when it is next read. */
function lapse(work: Work | null, dir: string, now = Date.now()): Work | null {
  if (!work?.waiting || now - Date.parse(work.waiting.since) < ASK_MS) return work;
  return settle(work, { why: "expired", at: new Date(now).toISOString() }, dir) ?? readJson<Work>(fileOf(dir, work.id));
}

/** Takes a waiting request: one taker, whoever comes first (the person, the agent that withdraws, the clock). */
function claim(work: Work, dir: string): boolean {
  const file = path.join(worksDir(dir), `${work.id}.${Date.parse(work.waiting!.since).toString(36)}.taken`);
  try { fs.closeSync(fs.openSync(file, "wx", 0o600)); return true; } catch { return false; }
}

function settle(work: Work, stopped: NonNullable<Work["stopped"]>, dir: string): Work | null {
  if (!work.waiting || !claim(work, dir)) return null;
  const { waiting: _waiting, ...rest } = work;
  const next: Work = { ...rest, stopped };
  writePrivate(fileOf(dir, work.id), next);
  return next;
}

export const refuseWork = (work: Work, dir: string = cloudDir()) => settle(work, { why: "refused", at: new Date().toISOString() }, dir);
export const withdrawWork = (work: Work, dir: string = cloudDir()) => settle(work, { why: "withdrawn", at: new Date().toISOString() }, dir);

/** The yes of the person, given on this computer: it starts here and now. Null when somebody settled it first. */
export function approveWork(work: Work, dir: string = cloudDir(), start: Starter = startJob): Work | null {
  if (!work.waiting || !claim(work, dir)) return null;
  const { waiting, ...rest } = work;
  return run(rest, waiting!.step, waiting!.budget_usd, dir, start);
}

/** The jobs of this computer, for as long as `use` takes: the door stays open for months, and holds no file meanwhile. */
export function withJobs<T>(use: (db: Database) => T): T {
  const db = openJobStore();
  try { return use(db); } finally { db.close(); }
}

export const jobOf = (work: Work): Job | null => {
  const last = work.jobs[work.jobs.length - 1];
  if (!last) return null;
  return withJobs((db) => {
    const job = getJob(db, last.id);
    return job ? refreshJob(db, job, pidAlive) : null;
  });
};

/** The run a change goes to: the one the newest job with a run worked in. */
export function runIdOf(work: Pick<Work, "jobs">): string | null {
  return withJobs((db) => {
    for (const { id } of [...work.jobs].reverse()) {
      const run = getJob(db, id)?.project;
      if (run) return run;
    }
    return null;
  });
}

/** The folder of the delivery, the newest job's that has one. */
export function outputsOf(work: Pick<Work, "jobs">): string | null {
  return withJobs((db) => {
    for (const { id } of [...work.jobs].reverse()) {
      const folder = getJob(db, id)?.outputs_dir;
      if (folder && fs.existsSync(folder)) return folder;
    }
    return null;
  });
}

/** What the agent may not do now, in words for it; null when it may start one more. */
export function limitOf(agent: DoorAgent, dir: string = cloudDir(), now = Date.now()): string | null {
  const mine = listWorks(dir).filter(work => work.agent === agent.uid);
  const steps = mine.flatMap(work => [...work.jobs.map(job => job.at), ...(work.waiting ? [work.waiting.since] : [])]).filter(at => now - Date.parse(at) < DAY_MS);
  if (steps.length >= agent.daily) {
    const free = new Date(Math.min(...steps.map(at => Date.parse(at))) + DAY_MS).toISOString();
    return `You have started ${steps.length} works in the last 24 hours, the most the person lets you start. The next one can start after ${free}. Tell the person; they change the limit on the server with \`nrv cloud set ${agent.id} --daily <number>\`.`;
  }
  const running = mine.filter(work => now - Date.parse(work.jobs[work.jobs.length - 1]?.at ?? work.at) < 7 * DAY_MS && jobOf(work)?.status === "running").length;
  if (running >= RUNNING_MAX) return `${running} of your works are running, the most at one time. Wait for one to end (work_status), then start this one.`;
  return null;
}

export interface Starting { step: Step; project: string; runId: string | null; budgetUsd?: number; dir: string }
export type Starter = (what: Starting) => { ok: true; job: string } | { ok: false; error: string };

/** The job itself. The person's words go in a file, so nothing of them is read as a flag. */
export const startJob: Starter = ({ step, project, runId, budgetUsd, dir }) => {
  const id = newJobId();
  const file = path.join(worksDir(dir), `${id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, step.kind === "start" ? step.brief : step.change, { encoding: "utf8", mode: 0o600 });
  const budget = budgetUsd ? [`--max-budget=${budgetUsd}`] : [];
  let script: string;
  let args: string[];
  if (step.kind === "start") {
    const [kind, slug] = step.target.split(/:(.*)/s);
    const head = kind === "squad" ? [`--squad=${slug}`] : kind === "business" ? [slug!] : kind === "agent-x" ? ["--agent-x"] : ["--auto"];
    script = path.join(SCRIPTS, "dispatch.ts");
    args = [...head, `--brief-file=${file}`, "--exec", "--ask-person", ...budget];
  } else {
    if (!runId) return { ok: false, error: "the work has no run to change" };
    script = path.join(SCRIPTS, "revise.ts");
    args = [runId, step.change.replace(/^[-\s]+/, ""), ...budget];
  }
  const started = withJobs((db) => startDetachedJob(db, {
    id, script, args, command: [step.kind === "start" ? "dispatch" : "revise", ...args], cwd: project,
    env: childEnvFor(process.env, { mode: "declared", runtime: null }),
  }));
  return started.ok ? { ok: true, job: started.job.id } : { ok: false, error: started.error };
};

function run(work: Omit<Work, "waiting">, step: Step, budgetUsd: number | undefined, dir: string, start: Starter): Work {
  const { stopped: _stopped, ...rest } = work;
  const made = start({ step, project: work.project, runId: step.kind === "change" ? runIdOf(work) : null, budgetUsd, dir });
  const at = new Date().toISOString();
  const next: Work = made.ok ? { ...rest, jobs: [...work.jobs, { id: made.job, at }] } : { ...rest, stopped: { why: "failed", at, detail: made.error.slice(0, 300) } };
  writePrivate(fileOf(dir, work.id), next);
  return next;
}

const titleOf = (text: string): string => {
  const line = text.split("\n").map(item => item.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
};

/** A new work: started, or waiting for the person when the agent asks first. */
export function askWork(agent: DoorAgent, project: string, target: string, brief: string, dir: string = cloudDir(), start: Starter = startJob): Work {
  const at = new Date().toISOString();
  const work: Work = { id: `w-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`, agent: agent.uid, agent_id: agent.id, project, title: titleOf(brief), target, at, jobs: [] };
  return stepOn(agent, work, { kind: "start", target, brief }, dir, start);
}

/** A change to a work that ended: one more job, under the same rules as a new one. */
export const changeWork = (agent: DoorAgent, work: Work, change: string, dir: string = cloudDir(), start: Starter = startJob): Work => stepOn(agent, work, { kind: "change", change }, dir, start);

function stepOn(agent: DoorAgent, work: Work, step: Step, dir: string, start: Starter): Work {
  if (!agent.ask) return run(work, step, agent.budget_usd, dir, start);
  const { stopped: _stopped, ...rest } = work;
  const next: Work = { ...rest, waiting: { step, since: new Date().toISOString(), ...(agent.budget_usd ? { budget_usd: agent.budget_usd } : {}) } };
  writePrivate(fileOf(dir, work.id), next);
  return next;
}
