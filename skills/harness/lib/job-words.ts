// job-words.ts — a job as a person reads it: what was asked, how it stands, where and when.
//
// `nrv status` and `nrv job list` print these; a program reads `--json`, which keeps the
// store's own words. Pure: a job in, text out.
import * as os from "node:os";
import * as path from "node:path";
import type { Job } from "../../_shared/lib/job-store.ts";

/** What a flag of the command was given, `--name=value` or `--name value`; null when it is not there. */
function given(command: readonly string[], name: string): string | null {
  const at = command.findIndex((word) => word === `--${name}` || word.startsWith(`--${name}=`));
  if (at < 0) return null;
  const word = command[at]!;
  return word.includes("=") ? word.slice(word.indexOf("=") + 1) : (command[at + 1] ?? "");
}
const has = (command: readonly string[], name: string) => given(command, name) !== null;

/** Who has the work: "squad ledger", "a change to month-close", "codex, as itself". */
export function whoOf(job: Pick<Job, "command" | "project">): string {
  const command = job.command;
  switch (command[0]) {
    case "dispatch": case "run": case "auto": {
      const squad = given(command, "squad"), business = given(command, "business");
      if (squad) return `squad ${squad}`;
      if (business) return `business ${business}`;
      return has(command, "agent-x") ? "agent-x" : "chosen by Nirvana";
    }
    case "exec": return `${given(command, "runtime") || "the session's program"}, as itself`;
    case "bot": return command[1] === "ask" && command[2] ? `bot ${command[2]}` : "a bot";
    case "revise": return job.project ? `a change to ${job.project}` : "a change";
    case "work": return "the final check";
    case "multi-target": return "a plan of parts";
    case "muse-app": return "the Muse app";
    default: return command[0] || "a work";
  }
}

/** A dispatch that only wrote its folder and brief (no `--exec`, or `--scaffold-only`): nothing ran, so there is nothing to judge. */
export const onlyPrepared = (job: Pick<Job, "command" | "state">): boolean =>
  job.state === "indeterminate" && job.command[0] === "dispatch" && (has(job.command, "scaffold-only") || !has(job.command, "exec"));

/** How it stands, in words. */
export function standing(job: Pick<Job, "command" | "status" | "state">): string {
  if (job.status === "running") return job.state === "waiting_on_person" ? "waiting for you" : "working";
  if (job.status === "cancelled") return "cancelled";
  if (job.status === "lost") return "stopped, no word why";
  if (onlyPrepared(job)) return "prepared, not run";
  switch (job.state) {
    case "delivered_with_reservations": return "delivered, with notes";
    case "withheld": return "held back";
    case "indeterminate": return "not judged";
    case "quota_wait": return "waiting for quota";
    case "timed_out": return "nothing arrived";
    default: return (job.state ?? "ended").replace(/_/g, " ");
  }
}

/** How long ago, as a person says it; past two weeks, the day. */
export function ago(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`;
  const days = Math.floor(minutes / (24 * 60));
  return days <= 14 ? `${days} days ago` : iso.slice(0, 10);
}

/** How long it has been going, or took. */
export function lasted(job: Pick<Job, "started_at" | "ended_at">, now = Date.now()): string {
  const seconds = Math.max(0, Math.round(((job.ended_at ? Date.parse(job.ended_at) : now) - Date.parse(job.started_at)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** The project a job was started in, by its folder's name: a call made inside a run stands in that run's own folder. */
export const whereOf = (job: Pick<Job, "cwd">): string => path.basename(job.cwd.split(/[\\/]outputs[\\/]/)[0]!);

/** A folder with the person's home as `~`. */
export function homeShort(dir: string, home = os.homedir()): string {
  return dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
}

/** Lines of cells under one another: each column as wide as its widest cell, up to `most`; the last keeps its length. */
export function columns(rows: readonly (readonly string[])[], most = 34): string[] {
  const cut = (text: string) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, cut(cell).length); });
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cut(cell).padEnd(widths[i]!))).join("  ").trimEnd());
}
