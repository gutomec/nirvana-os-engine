#!/usr/bin/env bun
// work.ts — `nrv work judge|status`: a work done in several dispatches, judged
// once, when every part is ready.
//
//   nrv dispatch <who> "<brief>" --exec --part-of <work>    one per part
//   nrv work judge <work> [--look text|visual|full] [--request-file <file>] [--drop <part>]... [--detach]
//   nrv work status <work> [--json]
//
// A part gets only the checks a program decides. `judge` reads the person's
// request, what each part was asked and every file, together (lib/work-judge.ts),
// and sends each problem to the session that made the file, through
// `revise.ts --session-file`. Only what changed, and what was still open, is
// judged again. Asked again later, it judges only what changed since.
//
// Exit codes, those of a dispatch: 0 delivered (with reservations or not) ·
// 2 withheld (a serious problem stayed) · 1 failed · 4 refused (a part is not
// ready, or a bad argument) · 75 the judge's or a worker's quota is spent.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { inBuildOutput, isDependencyNoise } from "../../_shared/lib/deliverable-noise.ts";
import { resolveProjectRoot } from "../../_shared/lib/project-root.js";
import { appendRunEvent, type RunEventType } from "../../_shared/lib/run-events.ts";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { openJobStore } from "../../_shared/lib/job-store.ts";
import { briefNamedFiles, GATE_FINDINGS_FILE, listWorkFiles, MATERIAL_DEFECT, QUOTA_WAIT_EXIT, STATUS_FILE, writeDeliveryStatus, type DeliveryStatus } from "../lib/delivery-pipeline.ts";
import { briefInputFiles, writeSeal } from "../lib/delivery-seal.ts";
import { notifyFinish } from "../lib/finish-notice.ts";
import { isLook, judgeScope, loadHarnessConfig, LOOKS, type JudgeScope } from "../lib/harness-config.ts";
import { adoptJob, startDetachedJob } from "../lib/job-launch.ts";
import { HANDOFF_FILE_CAP } from "../lib/return-handoff.ts";
import * as runLedger from "../lib/run-ledger.ts";
import { SERIOUS_EXTRA_ROUNDS } from "../lib/solo-review.ts";
import { factsFile, readFacts } from "../lib/work-facts.ts";
import { judgeWork, workFiles, type Problem, type WorkFile } from "../lib/work-judge.ts";
import { findWork, partReadiness, patchPart, readParts, WORK_NAME_RE, writeJson, type WorkPart } from "../lib/work-record.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const REFUSED = 4;
const PARALLEL_CORRECTIONS = 4;
const USAGE = `Usage: nrv work judge <work> [--look text|visual|full] [--request-file <file>] [--drop <part>]... [--detach]
       nrv work status <work> [--json]`;
const refuse = (message: string): never => { console.error(`✗ nrv work: ${message}`); process.exit(REFUSED); };

const argv = process.argv.slice(2);
const VALUE_FLAGS = new Set(["--look", "--request-file", "--drop"]);
const BOOLEAN_FLAGS = new Set(["--detach", "--json"]);
const positional: string[] = [];
const values = new Map<string, string[]>();
for (let i = 0; i < argv.length; i++) {
  const [name, ...rest] = argv[i].split("=");
  if (!argv[i].startsWith("--")) positional.push(argv[i]);
  else if (VALUE_FLAGS.has(name)) {
    const value = argv[i].includes("=") ? rest.join("=") : argv[++i];
    if (!value) refuse(`${name} needs a value\n${USAGE}`);
    values.set(name, [...(values.get(name) ?? []), value]);
  } else if (!BOOLEAN_FLAGS.has(argv[i])) refuse(`unknown option '${argv[i]}'\n${USAGE}`);
}
const [command, work] = positional;
if ((command !== "judge" && command !== "status") || !work || positional.length > 2) refuse(USAGE);
if (!WORK_NAME_RE.test(work)) refuse(`'${work}' is not the name of a work`);
const projectRoot = resolveProjectRoot();
const folder = findWork(work, projectRoot) ?? refuse(`no work named '${work}' here. Its parts are dispatches with --part-of ${work}.`);

interface WorkState {
  request: string | null;
  /** What was judged, by the way of looking: a file judged by its text was not looked at. */
  judged: Record<string, Record<string, string>>;
  open: Problem[];
  problems: number;
  last?: { state: string; gate: string; at: string };
}
const stateFile = path.join(folder, "work.json");
const state: WorkState = (() => {
  try { return { request: null, judged: {}, open: [], problems: 0, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) }; }
  catch { return { request: null, judged: {}, open: [], problems: 0 }; }
})();

if (command === "status") {
  const parts = readParts(folder).map((p) => ({ id: p.id, label: p.label, project: p.project, outputs_root: p.outputs_root, ...(p.dropped ? { state: "dropped" } : partReadiness(p)) }));
  const open = state.open.map((p) => ({ part: p.part, file: p.file, severity: p.severity, issue: p.issue }));
  if (argv.includes("--json")) console.log(JSON.stringify({ work, folder, parts, judgment: state.last ?? null, open }, null, 2));
  else {
    console.log(`${work}: ${parts.length} part(s)`);
    for (const p of parts) console.log(`  ${p.id} (${p.label}): ${p.state}${"why" in p ? `, ${p.why}` : ""}`);
    console.log(state.last ? `  judged ${state.last.at}: ${state.last.state}` : "  not judged yet");
    for (const p of open) console.log(`  open, ${p.severity}: ${p.issue}`);
  }
  process.exit(0);
}

// ── judge ───────────────────────────────────────────────────────────────────

const lookFlag = values.get("--look")?.at(-1);
if (lookFlag !== undefined && !isLook(lookFlag)) refuse(`--look takes text, visual or full, not '${lookFlag}'`);
const requestFile = values.get("--request-file")?.at(-1);
if (requestFile && !fs.existsSync(requestFile)) refuse(`--request-file: ${requestFile} does not exist`);

const known = readParts(folder);
for (const name of values.get("--drop") ?? []) {
  const part = known.find((p) => p.id === name || p.project === name) ?? refuse(`'${name}' is not a part of ${work} (${known.map((p) => p.id).join(", ")})`);
  patchPart(folder, part.id, { dropped: true });
}
const parts = readParts(folder).filter((p) => !p.dropped);
if (!parts.length) refuse(`${work} has no part left to judge`);
const waiting = parts.map((part) => ({ part, ready: partReadiness(part) })).flatMap(({ part, ready }) => (ready.state === "ready" ? [] : [{ part, ...ready }]));
if (waiting.length) {
  refuse([`${work} is judged once, when every part is ready. Not yet:`,
    ...waiting.map((w) => `  ${w.part.id} (${w.part.label}): ${w.why}`),
    ...(waiting.some((w) => w.state === "running") ? ["  Wait for the part to end, then ask again."] : []),
    ...(waiting.some((w) => w.state === "failed") ? [`  Finish that part (nrv revise ${waiting.find((w) => w.state === "failed")!.part.project} "<what to do>", or dispatch it again), or leave it out: --drop <part>.`] : []),
  ].join("\n"));
}

if (argv.includes("--detach")) {
  const childArgs = argv.filter((a) => a !== "--detach");
  const started = startDetachedJob(openJobStore(), { script: import.meta.path, args: childArgs, command: ["work", ...childArgs], cwd: process.cwd(), project: work });
  if (!started.ok) { console.error(`✗ nrv work: the background run could not be started (see ${started.job.log_file}).`); process.exit(1); }
  console.log(started.job.id);
  console.error(`  started in the background (pid ${started.job.pid}); its output: ${started.job.log_file}\n  Wait for it: nrv job wait ${started.job.id} (exit 124 means still running: run it again)`);
  process.exit(0);
}
const job = adoptJob(["work", ...argv], () => folder, folder);
/** The judgment's own account of itself, for whoever follows it (run-events.ts). */
const tell = (type: RunEventType, data: Record<string, unknown>) => appendRunEvent(folder, { type, data, job });

// One judgment of a work at a time: two would send the same problem twice.
const lock = path.join(folder, "judging.pid");
for (const again of [false, true]) {
  try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch {
    const holder = Number(fs.existsSync(lock) ? fs.readFileSync(lock, "utf8") : 0);
    if (again || (holder && runLedger.pidAlive(holder))) refuse(`${work} is being judged now (pid ${holder})`);
    fs.rmSync(lock, { force: true });
  }
}
process.on("exit", () => fs.rmSync(lock, { force: true }));

const config = loadHarnessConfig();
const look = lookFlag as keyof typeof LOOKS | undefined;
// What the person asked of this judgment wins over the settings, the switch that turns checking off included.
const scope: JudgeScope = look ? judgeScope(LOOKS[look]) : config.delivery?.check === false ? "off" : judgeScope(config.quality_gate.judge_enabled);
if (requestFile) state.request = fs.readFileSync(requestFile, "utf8").trim() || null;

const requireCjs = createRequire(import.meta.url);
const audit = requireCjs("../lib/audit.js") as { emit: (event: string, payload: unknown, ctx?: unknown) => void };
const emit = (event: string, payload: Record<string, unknown>, part?: WorkPart) => {
  try {
    const business = part?.workers[0]?.kind === "business" ? part.workers[0].slug : null;
    audit.emit(event, payload, { trace_id: part?.project ?? work, project_id: part?.project ?? work, ...(business ? { business_slug: business } : {}), cwd: part?.project_root ?? projectRoot ?? undefined });
  } catch { /* the judgment stands without its audit line */ }
};
const partOf = new Map(parts.map((p) => [p.id, p]));
/** A problem as the run's own account tells it: where, how serious, what. */
const told = (p: Problem) => ({ id: p.id, ...(p.part ? { part: p.part } : {}), file: shortPath(p), severity: p.severity, issue: p.issue });
const shortPath = (p: Problem) => { const part = p.part ? partOf.get(p.part) : null; return p.file && part ? path.relative(part.outputs_root, p.file).split(path.sep).join("/") : "a file that is missing"; };
const said = (p: Problem) => `${p.part ? partOf.get(p.part)?.label ?? p.part : "no part named"} · ${shortPath(p)}: ${p.issue}`;
const serious = (list: readonly Problem[]) => list.filter((p) => p.severity === "high");

/** Round by round, for whoever follows the judgment. */
function note(lines: string[]): void {
  const file = path.join(folder, GATE_FINDINGS_FILE);
  fs.appendFileSync(file, `${fs.existsSync(file) ? "" : `# What the judge found in ${work}\n\nEvery part judged together. Written by the engine.\n`}\n${lines.join("\n")}\n`, "utf8");
}
const save = () => writeJson(stateFile, state);

/** This judgment's word in a part's `_QA-RESERVATIONS.md`, in place of its last one; what others wrote there stays. */
function reservations(root: string, lines: string[]): string | null {
  const file = path.join(root, "_QA-RESERVATIONS.md");
  const title = `# QA reservations — the whole work, ${work}`;
  let blocks: string[] = [];
  try { blocks = fs.readFileSync(file, "utf8").split("\n\n---\n\n").filter((b) => b.trim() && !b.trimStart().startsWith(title)); } catch { /* none yet */ }
  if (lines.length) blocks.push([title, "", ...lines, ""].join("\n"));
  if (!blocks.length) { fs.rmSync(file, { force: true }); return null; }
  fs.writeFileSync(file, blocks.join("\n\n---\n\n"), "utf8");
  return file;
}

type Outcome = { state: DeliveryStatus["state"]; gate: DeliveryStatus["gate"]; exit: 0 | 2 };
function outcomeOf(open: readonly Problem[], unseen: number, judged: boolean): Outcome {
  if (serious(open).length) return { state: "withheld", gate: "fail", exit: 2 };
  if (open.length) return { state: "delivered_with_reservations", gate: "fail", exit: 0 };
  if (unseen) return { state: "delivered_with_reservations", gate: "not_assessed", exit: 0 };
  return { state: "delivered", gate: judged ? "pass" : "skipped", exit: 0 };
}

function finish(notAssessed: Array<{ file: WorkFile; reason: string }>, judged: boolean, rounds: number): never {
  for (const part of parts) {
    const open = state.open.filter((p) => p.part === part.id);
    const unseen = notAssessed.filter((n) => n.file.part.id === part.id).map((n) => ({ file: n.file.label, reason: n.reason }));
    const mine = outcomeOf(open, unseen.length, judged);
    const kept = reservations(part.outputs_root, [
      ...open.map((p) => `- ${p.severity === "high" ? "Serious: " : ""}\`${shortPath(p)}\`: ${p.issue}`),
      ...(unseen.length ? ["", "The judge gave no verdict on these files. Not assessed is not approved:", "", ...unseen.map((n) => `- \`${n.file}\`: ${n.reason}`)] : []),
    ]);
    let before: Partial<DeliveryStatus> = {};
    try { before = JSON.parse(fs.readFileSync(path.join(part.outputs_root, STATUS_FILE), "utf8")); } catch { /* written whole below */ }
    const { not_assessed: _old, ...rest } = before;
    let brief = "";
    try { brief = fs.readFileSync(part.brief_file, "utf8"); } catch { /* nothing is named */ }
    const named = briefNamedFiles(brief);
    const seal = mine.exit === 0 ? writeSeal(part.outputs_root, { trace: part.project, gate: mine.gate, state: mine.state,
      files: listWorkFiles(part.outputs_root).filter((f) => { const r = path.relative(part.outputs_root, f); return !isRunStateFile(r) && !isDependencyNoise(r, named); }),
      inputs: briefInputFiles(brief, part.outputs_root) }) : null;
    writeDeliveryStatus(part.outputs_root, { ...rest, state: kept && mine.state === "delivered" ? "delivered_with_reservations" : mine.state, gate: mine.gate,
      serious: serious(open).map((p) => `${shortPath(p)}: ${p.issue}`), reservations: kept, exit_code: mine.exit, part_of: work, judged_with: work,
      ...(unseen.length ? { not_assessed: unseen } : {}), sealed: !!seal });
    if (judged && mine.gate !== "skipped") {
      emit(mine.gate === "pass" ? "gate_passed" : mine.gate === "fail" ? "gate_failed" : "x_gate_not_assessed",
        { files: files.filter((f) => f.part.id === part.id).length, revisions: rounds, mode: "judge", work, judged_files: files.filter((f) => f.part.id === part.id && f.judged).length,
          ...(mine.gate === "fail" ? { serious: serious(open).length, failed_rubrics: serious(open).length ? [MATERIAL_DEFECT] : [] } : {}),
          ...(unseen.length ? { not_assessed: unseen } : {}) }, part);
    }
  }
  const whole = outcomeOf(state.open, notAssessed.length, judged);
  if (whole.gate === "skipped") tell("phase.finished", { phase: "gate", outcome: "skipped" });
  else tell("gate.verdict", { passed: whole.gate === "pass", ...(whole.gate === "not_assessed" ? { verdict: whole.gate } : {}), revisions: rounds, files: files.length, serious: serious(state.open).length, mode: "judge" });
  tell("phase.finished", { phase: "delivery", outcome: whole.state });
  tell("run.finished", { state: whole.state, exit_code: whole.exit });
  state.last = { state: whole.state, gate: whole.gate, at: new Date().toISOString() };
  save();
  writeDeliveryStatus(folder, { state: whole.state, gate: whole.gate, serious: serious(state.open).map(said), reservations: null, exit_code: whole.exit,
    ...(notAssessed.length ? { not_assessed: notAssessed.map((n) => ({ file: `${n.file.part.label}: ${n.file.label}`, reason: n.reason })) } : {}),
    parts: parts.map((p) => ({ id: p.id, label: p.label, project: p.project, outputs_root: p.outputs_root })) });
  emit("x_work_judged", { parts: parts.map((p) => p.project), files: files.length, judged_files: files.filter((f) => f.judged).length, rounds, look: scope, state: whole.state, gate: whole.gate, open: state.open.length });

  console.log("");
  const sign = whole.exit === 2 ? "⚠ Withheld (exit 2)" : whole.state === "delivered" ? "✓ Delivered" : "⚠ Delivered with reservations";
  console.log(`${sign}: ${work}, ${parts.length} part(s)${judged ? ` judged together${rounds ? ` after ${rounds} correction round(s)` : ""}` : ", not judged (the judge is off)"}.`);
  for (const p of state.open) console.log(`  ${p.severity === "high" ? "serious" : "open"}: ${said(p)}`);
  for (const n of notAssessed) console.log(`  not assessed: ${n.file.part.label} · ${n.file.label}: ${n.reason}`);
  for (const part of parts) {
    const own = files.filter((f) => f.part.id === part.id && !inBuildOutput(f.label));
    console.log(`  ${part.label}: ${part.outputs_root}`);
    for (const f of own.slice(0, HANDOFF_FILE_CAP)) console.log(`    ${f.file}`);
    if (own.length > HANDOFF_FILE_CAP) console.log(`    +${own.length - HANDOFF_FILE_CAP} more`);
  }
  console.log(`\n  Report the whole work to the user now, in their language: what was done (each part's account, the summary in its _STATUS.json), every delivered file by its full path, the decisions made for them, and what is still open. A change goes to the part it is about, nrv revise <project> "<change>", and then nrv work judge ${work} judges what changed.`);
  notifyFinish(work, whole.state, parts[0].outputs_root, whole.gate);
  process.exit(whole.exit);
}

function stopForQuota(resetAt: string | null, hint: string): never {
  save();
  tell("run.finished", { state: "quota_wait", exit_code: QUOTA_WAIT_EXIT });
  writeDeliveryStatus(folder, { state: "quota_wait", gate: "skipped", serious: [], reservations: null, exit_code: QUOTA_WAIT_EXIT, ...(resetAt ? { quota_reset_at: resetAt } : {}), quota_hint: hint });
  console.error(`⏸ The quota is spent (${hint})${resetAt ? `, back at ${new Date(resetAt).toLocaleString()}` : ""}. Nothing is lost: nrv work judge ${work} goes on from here.`);
  notifyFinish(work, "quota_wait", folder);
  process.exit(QUOTA_WAIT_EXIT);
}

/** Sends one worker its problems, in the session that did that work. */
function correct(part: WorkPart, worker: number, problems: readonly Problem[], round: number): Promise<number> {
  const who = part.workers[worker];
  const change = path.join(folder, "corrections", `${round}-${part.id}-${worker + 1}.md`);
  fs.mkdirSync(path.dirname(change), { recursive: true });
  const others = parts.filter((p) => p.id !== part.id);
  fs.writeFileSync(change, [
    "The finished work was judged as a whole, and these problems are in what you made. Fix EXACTLY these points, in the same files, and keep the rest as it is:",
    "",
    ...problems.flatMap((p) => [`- ${p.file ?? "a file that is missing"}: ${p.issue}`, ...(p.suggested_fix ? [`  Suggested: ${p.suggested_fix}`] : [])]),
    "",
    "The suggestion is the judge's: fix the problem your own way when that serves the request better.",
    "When another file you delivered is made from one you fix (a PDF or a page of the same text), bring it up to date too.",
    ...(readFacts(folder) ? [`The numbers and facts the parts share are in ${factsFile(folder)}. When you correct one of them, add the right value there too, as a line saying which one it replaces.`] : []),
    ...(others.length ? ["The other parts of this work belong to other workers. Read them when a point is about them, and never change them:", ...others.map((p) => `- ${p.label}: ${p.outputs_root}`)] : []),
  ].join("\n") + "\n", "utf8");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...ENGINE_BUN_ARGS, path.join(import.meta.dir, "revise.ts"), part.project, ...(who.session_file ? [`--session-file=${who.session_file}`] : []), `--change-file=${change}`, `--corrects=${round > 1 && serious(problems).length ? "again" : "first"}`],
      { cwd: part.project_root, env: process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.on("data", (chunk) => { const lines = (rest + chunk).split("\n"); rest = lines.pop() ?? ""; for (const l of lines) if (l.trim()) console.log(`  [${part.label}] ${l}`); });
    }
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

const workerOf = (part: WorkPart, p: Problem): number => {
  const at = p.file ? part.workers.findIndex((w) => { const r = path.relative(w.dir, p.file!); return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); }) : -1;
  return at === -1 ? part.workers.length - 1 : at;
};

let files = workFiles(parts, scope);
tell("run.started", { target: { kind: "work", slug: work }, parts: parts.map((p) => ({ id: p.id, label: p.label, project: p.project })), look: scope });
if (scope === "off") finish([], false, 0);

// The runtime of the last part, for review.runtime `same`.
if (!process.env.NIRVANA_RUNTIME) {
  try { process.env.NIRVANA_RUNTIME = JSON.parse(fs.readFileSync(parts.at(-1)!.workers.at(-1)!.session_file!, "utf8")).runtime ?? ""; } catch { /* the session's runtime decides */ }
}
const judged = (state.judged[scope] ??= {});
// A part left out, or dispatched again, takes its open problems with it.
state.open = state.open.filter((p) => !p.part || partOf.has(p.part));
const unjudged = () => files.filter((f) => f.judged && judged[f.file] !== f.hash);
const limit = config.quality_gate.max_revisions;
const nextId = () => `P${++state.problems}`;
const looked = new Set<string>();
let now = unjudged();
let notAssessed: Array<{ file: WorkFile; reason: string }> = [];
let round = 0;
console.log(`▶ ${work}: ${parts.length} part(s), ${files.length} file(s); the judge ${scope === "visual" ? "looks at" : scope === "all" ? "reads and looks at" : "reads"} ${now.length}${now.length < files.filter((f) => f.judged).length ? " (the rest did not change since the last judgment)" : ""}`);
if (!now.length && !state.open.length && !files.some((f) => f.judged)) console.log(`  nothing here for a judge that ${scope === "visual" ? "looks" : "reads text"}: --look full covers every file`);

for (;;) {
  const before = serious(state.open).map((p) => p.id);
  if (now.length) {
    tell("phase.started", { phase: "gate", judge: true, files: now.length });
    const verdict = await judgeWork({ request: state.request, parts, files, now, open: state.open, scope, facts: readFacts(folder), shotsDir: path.join(folder, "pictures"), looked }, { nextId });
    if (!verdict.ok) {
      if (verdict.quota) stopForQuota(verdict.quota.resetAt, verdict.quota.hint);
      console.error(`⚠ The judge gave no verdict: ${verdict.error}`);
      notAssessed = now.map((file) => ({ file, reason: verdict.error.replace(/\s+/g, " ").slice(0, 200) }));
      note([`## Round ${round}: no verdict`, "", verdict.error]);
      break;
    }
    if (verdict.picturesMissing) console.error(`⚠ Pages judged without all their pictures: ${verdict.picturesMissing}.`);
    tell("note", { kind: "judged", round, fixed: [...verdict.fixed], problems: verdict.problems.map(told) });
    const unseen = new Set(verdict.notAssessed.map((n) => n.file.file));
    notAssessed = [...notAssessed.filter((n) => !now.some((f) => f.file === n.file.file)), ...verdict.notAssessed];
    for (const f of now) if (!unseen.has(f.file)) judged[f.file] = f.hash;
    state.open = [...state.open.filter((p) => !verdict.fixed.has(p.id)), ...verdict.problems];
    save();
    note([`## Round ${round}${round ? ` (after correction ${round})` : ""} · ${state.open.length ? "problems" : "nothing open"} · ${new Date().toISOString()}`, "",
      ...(state.open.length ? state.open.map((p) => `- ${p.severity === "high" ? "**SERIOUS** " : ""}${p.id} · ${said(p)}${p.suggested_fix ? `\n  - fix: ${p.suggested_fix}` : ""}`) : ["No findings."])]);
    console.log(state.open.length ? `  ${state.open.length} problem(s) open, ${serious(state.open).length} serious` : "  nothing wrong found");
  }
  const bad = serious(state.open);
  if (!state.open.length) break;
  // One round answers everything; after it, only something serious is worth another.
  if (round >= limit + (bad.length ? SERIOUS_EXTRA_ROUNDS : 0) || (round > 0 && !bad.length)) break;
  if (round > 0 && before.length && before.every((id) => bad.some((p) => p.id === id))) { console.log("  the last correction fixed nothing serious: the corrections stop here"); break; }
  const turns = parts.flatMap((part) => part.workers.map((_, worker) => ({ part, worker, problems: state.open.filter((p) => p.part === part.id && workerOf(part, p) === worker) })))
    .filter((t) => t.problems.length);
  if (!turns.length) break;
  round++;
  tell("phase.started", { phase: "revision", round, limit, serious: bad.length,
    corrections: turns.map((t) => ({ part: t.part.id, label: t.part.label, worker: t.part.workers[t.worker].slug, problems: t.problems.map((p) => p.id) })) });
  const codes: number[] = [];
  const queue = [...turns];
  const hashes = new Map(files.map((f) => [f.file, f.hash]));
  console.log(`  correction ${round}: ${turns.map((t) => `${t.problems.length} for ${t.part.label}`).join(", ")}`);
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CORRECTIONS, queue.length) }, async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      const code = await correct(t.part, t.worker, t.problems, round);
      codes.push(code);
      emit("x_work_correction", { work, round, worker: t.part.workers[t.worker].slug, problems: t.problems.length, exit_code: code }, t.part);
    }
  }));
  if (codes.length && codes.every((c) => c === QUOTA_WAIT_EXIT)) stopForQuota(null, "the workers' runtime");
  files = workFiles(parts, scope);
  tell("phase.finished", { phase: "revision", round, ok: codes.some((c) => c === 0),
    changed: files.filter((f) => hashes.get(f.file) !== f.hash).map((f) => ({ part: f.part.id, file: f.label })) });
  const touched = new Set(turns.map((t) => t.part.id));
  // What changed, and the files with an open problem in a part that worked on it.
  const changed = unjudged();
  if (!changed.length) { console.log("  no file changed: the corrections stop here"); note([`Correction ${round} changed no file.`]); break; }
  const still = new Set(state.open.filter((p) => p.part && touched.has(p.part)).map((p) => p.file));
  now = files.filter((f) => changed.includes(f) || still.has(f.file));
}
finish(notAssessed, true, round);
