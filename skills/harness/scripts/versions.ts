#!/usr/bin/env bun
// versions.ts — `nrv versions`: the delivery as it was before each correction.
//
//   nrv versions <project> [--worker <slug>] [--json]           what is kept, and what each correction changed
//   nrv versions <project> restore <n> [--worker <slug>] [--json]   put the delivery back as it was in version n
//
// `nrv revise` keeps a version before each correction (harness/lib/delivery-versions.ts).
// Going back keeps the files there are now first, so it can be undone as well.
// `--session-file` names one part of a work whose parts share a project.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { briefWorkDirs } from "../../_shared/lib/brief-work-dirs.ts";
import { currentRole } from "../../_shared/lib/dispatch-depth.ts";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { stamp } from "../../_shared/lib/audit-provenance.ts";
import { STATUS_FILE } from "../lib/delivery-pipeline.ts";
import { keptPath, restoreVersion, versionHistory } from "../lib/delivery-versions.ts";
import { recordWentBack } from "../lib/owner-revisions.ts";
import * as runLedger from "../lib/run-ledger.ts";
import { recentWorks } from "../lib/recent-works.ts";
import { locateRunSessions, sessionTarget, type RunSessionFile } from "../lib/run-session.ts";

const USAGE = [
  "usage: nrv versions <project> [--worker <slug>] [--json]",
  "       nrv versions <project> restore <n> [--worker <slug>] [--json]",
  "",
  "The delivery as it was before each correction. Going back keeps what is there now first, so it can be undone.",
].join("\n");

const { positional, flags } = parseArgs(process.argv.slice(2));
const json = Boolean(flags.json);

function fail(message: string, code: number = EXIT.FAILURES): never {
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`✗ nrv versions: ${message}`);
  process.exit(code);
}

if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }
const [project, action, number] = positional;
if (!project) fail([USAGE, ...(json ? [] : ["", ...recentWorks()])].join("\n").trimEnd(), EXIT.INVALID_ARGS);
if (action && action !== "restore") fail(`there is no "${action}"\n${USAGE}`, EXIT.INVALID_ARGS);

const text = (name: string) => (typeof flags[name] === "string" ? (flags[name] as string) : null);
const read = (file: string): Record<string, any> => {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return fail(`unreadable ${file}: ${(e as Error).message}`); }
};
const found: Array<RunSessionFile & { data: Record<string, any> }> = (() => {
  const named = text("session-file");
  if (named) {
    const data = read(named);
    const kind = data.target_kind === "squad" || data.target_kind === "agent-x" ? data.target_kind : "business";
    return [{ file: named, kind, slug: data.target_slug ?? data.business_slug ?? "agent-x", data }];
  }
  return locateRunSessions(project).map((s) => ({ ...s, data: read(s.file) }));
})();
const worker = text("worker");
const sessions = worker ? found.filter((s) => sessionTarget(s, s.data) === worker) : found;
if (!sessions.length) fail(worker ? `'${project}' ran no ${worker}` : `no run '${project}' that keeps versions was found here or in ~/.nirvana/outputs`);

interface Delivery { worker: string; runDir: string; outputsRoot: string; workDirs: string[]; skip: string[]; projectRoot: string; runId: string | null }
const deliveries: Delivery[] = sessions.flatMap((s) => {
  const { project_dir: runDir, outputs_root: outputsRoot } = s.data;
  if (typeof runDir !== "string" || typeof outputsRoot !== "string") return [];
  const scaffold = s.kind === "agent-x" ? path.dirname(runDir) : path.resolve(runDir, "..", "..");
  // The brief names the folders the work is done in, as `nrv revise` reads it.
  const brief = [s.data.part?.brief_file, s.data.brief_path, path.join(scaffold, s.kind === "agent-x" ? "brief-enriched.md" : "brief.md"), path.join(runDir, "brief.md")]
    .flatMap((file) => { try { const words = file ? fs.readFileSync(file, "utf8") : ""; return words.trim() ? [words] : []; } catch { return []; } })[0] ?? null;
  return [{ worker: sessionTarget(s, s.data), runDir, outputsRoot, workDirs: briefWorkDirs(brief, outputsRoot), skip: [scaffold], projectRoot: String(s.data.project_root ?? process.cwd()), runId: s.data.part?.run_id ?? null }];
});

if (!action) {
  const listed = deliveries.map((d) => ({
    worker: d.worker, outputs_root: d.outputsRoot,
    versions: versionHistory(d.runDir, d.outputsRoot, d.workDirs, d.skip).map((v) => ({
      n: v.n, at: v.at, before: v.before, change: v.change, ...(v.restored !== undefined ? { restored: v.restored } : {}),
      changes: v.changes, left_out: v.left_out,
      files: v.files.map((f) => ({ path: f.path, size: f.size, at: new Date(f.mtimeMs).toISOString(), kept: keptPath(d.runDir, f) })),
    })),
  }));
  if (json) { console.log(JSON.stringify({ ok: true, project, deliveries: listed })); process.exit(EXIT.OK); }
  if (!listed.some((d) => d.versions.length)) console.log(`'${project}' has no version kept: one is kept before each correction.`);
  for (const d of listed) {
    if (!d.versions.length) continue;
    console.log(`${d.worker} (${d.outputs_root})`);
    for (const v of d.versions) {
      const what = v.before === "restore" ? `before going back to version ${v.restored}` : `before: "${v.change.length > 160 ? `${v.change.slice(0, 159).trimEnd()}…` : v.change}"`;
      console.log(`  ${String(v.n).padStart(2)}  ${v.at.slice(0, 16).replace("T", " ")}  ${what}`);
      const names = v.changes.map((c) => `${c.path}${c.what === "changed" ? "" : ` (${c.what})`}`);
      console.log(`      then changed: ${names.length ? `${names.slice(0, 6).join(", ")}${names.length > 6 ? ` and ${names.length - 6} more` : ""}` : "nothing"}`);
    }
  }
  if (listed.some((d) => d.versions.length)) console.log(`Go back to one with: nrv versions ${project} restore <n>${listed.length > 1 ? " --worker <slug>" : ""}`);
  process.exit(EXIT.OK);
}

// ── restore ──────────────────────────────────────────────────────────────
const role = currentRole();
if (role) fail(`refused: this is a running ${role}, and only the person goes back to an earlier version`);
const n = Number(number);
if (!Number.isInteger(n) || n < 1) fail(`restore takes the number of a version: nrv versions ${project} lists them`, EXIT.INVALID_ARGS);
if (deliveries.length > 1) fail(`'${project}' has ${deliveries.length} deliveries; say whose: --worker ${deliveries.map((d) => d.worker).join(" | ")}`, EXIT.INVALID_ARGS);
const d = deliveries[0];
if (!d) fail(`'${project}' keeps no delivery to go back in`);
try {
  const ledger = runLedger.openLedger();
  const row = d.runId ? runLedger.getRun(ledger, d.runId) : runLedger.findByTraceId(ledger, project);
  if (row && !runLedger.isTerminal(row.state as never) && runLedger.stillWorking(row)) fail("it is still being worked on: stop it, or wait for it to end, and go back then");
} catch { /* no ledger: nothing says it is at work */ }

try {
  const done = restoreVersion({ runDir: d.runDir, outputsRoot: d.outputsRoot, workDirs: d.workDirs, skip: d.skip, n });
  if (done.changes.length) {
    const at = new Date().toISOString();
    // The judge reads the requests in order, and the next worker the files: both are told.
    recordWentBack(d.runDir, done.version.at, done.version.change);
    const statusFile = path.join(d.outputsRoot, STATUS_FILE);
    try {
      const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
      fs.writeFileSync(statusFile, `${JSON.stringify({ ...status, changed_files: done.changes.map((c) => c.path), went_back: { version: n, of: done.version.at, at } }, null, 2)}\n`, "utf8");
    } catch { /* a run that wrote no status: the versions say it */ }
    try {
      const dir = path.join(harnessLogsDir({ cwd: d.projectRoot }), at.slice(0, 10));
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "audit.jsonl"), `${JSON.stringify(stamp({ ts: at, event: "x_version_restored", trace_id: project, project_id: project, worker: d.worker, version: n, kept_as: done.kept?.n ?? null, files: done.changes.length }))}\n`);
    } catch { /* the trail is not the work */ }
  }
  if (json) console.log(JSON.stringify({ ok: true, project, worker: d.worker, version: n, kept_as: done.kept?.n ?? null, changes: done.changes }));
  else if (!done.changes.length) console.log(`The delivery is already as it was in version ${n}.`);
  else console.log(`Back to version ${n}, of ${done.version.at.slice(0, 16).replace("T", " ")}: ${done.changes.length} file(s). What was there is version ${done.kept?.n}.`);
} catch (e) {
  fail((e as Error).message);
}
process.exit(EXIT.OK);
