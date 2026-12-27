// recent-works.ts — the works a person most likely means when a command that needs one was given none.
//
// `nrv revise`, `versions`, `resume` and `audit-view` answered with a usage line and an id nobody
// remembers. Under it now come the newest works of this folder, by id, with who did them and when;
// with none here, the newest of the computer and the folder each was made in. Read from the job store.
import * as fs from "node:fs";
import * as path from "node:path";
import { nirvanaHome } from "../../_shared/lib/deps-home.ts";
import { listJobs, openJobStore, type Job } from "../../_shared/lib/job-store.ts";
import { ago, columns, homeShort, onlyPrepared, whoOf } from "./job-words.ts";
import { resolveProjectRoot } from "./run-ledger.ts";

const real = (dir: string) => { try { return fs.realpathSync(dir); } catch { return dir; } };
const within = (child: string, parent: string) => {
  const inside = path.relative(parent, child);
  return inside === "" || (!inside.startsWith("..") && !path.isAbsolute(inside));
};

/** The lines to print under a usage; none when nothing was made yet, or the store cannot be read. */
export function recentWorks(cwd = process.cwd(), limit = 5): string[] {
  let jobs: Job[];
  try { jobs = listJobs(openJobStore(), { limit: 500 }); } catch { return []; }
  const seen = new Set<string>();
  // A change to a work carries its id: the work is listed once, by the newest thing done to it.
  const works = jobs.filter((job) => job.project && job.status !== "running" && !onlyPrepared(job) && !seen.has(job.project) && seen.add(job.project));
  const root = real(resolveProjectRoot(cwd) ?? cwd);
  // What was delivered under the engine's own outputs is found from any folder.
  const shared = path.join(nirvanaHome(), "outputs");
  const here = works.filter((job) => within(real(job.cwd), root) || (job.outputs_dir && within(job.outputs_dir, shared))).slice(0, limit);
  const madeBy = (job: Job) => whoOf(jobs.find((other) => other.project === job.project && other.command[0] !== "revise") ?? job);
  if (here.length) return ["The newest here:", ...columns(here.map((job) => [job.project!, madeBy(job), ago(job.started_at)]), 60).map((line) => `  ${line}`)];
  const elsewhere = works.slice(0, limit);
  if (!elsewhere.length) return [];
  return ["None in this folder. The newest on this computer, each from its own folder:", ...columns(elsewhere.map((job) => [job.project!, ago(job.started_at), homeShort(job.cwd)]), 60).map((line) => `  ${line}`)];
}
