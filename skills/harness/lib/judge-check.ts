// judge-check.ts — one short call to the quality judge on each runtime, to know it answers.
//
// The judge is what holds a delivery to its brief. On Codex it gave no verdict
// for weeks, outside a git repository or a trusted folder, and the offline
// rules decided in its place without anyone seeing it; a run showed nothing
// wrong (engine 0.19.35). This check is how that is seen the day it starts.
//
// Per runtime: in a new temporary folder, outside any repository (the very
// condition that hid the Codex failure), a one-line brief and a page that
// contradicts it go through the quality gate itself (`quality-gate.ts --batch
// --with-revisions`, the delivery pipeline's own call), with the judge put on
// that runtime by NIRVANA_AGENT_RUNTIME. The check passes when the judge of
// that runtime answers and fails the page. One wrong page shows both things
// that matter: the call works, and the judge reads the brief.
//
// Measured on 2026-12-17 through the real gate, one call each:
//   claude-code  8-11 s, ~10k input and 700-1000 output tokens, US$ 0.09-0.10 at list price
//   codex        12-20 s, ~23k input tokens (mostly codex's own instructions), ~400 output
//   antigravity  24-28 s, no usage reported
// The three passed the right page (88, 100, 97) and failed this one (19, 66, 50).
//
// It spends one model call per runtime, so it runs when asked (`nrv doctor
// --judge`), and on its own only once per engine or runtime version
// (`--if-changed`): after an engine update in a terminal, and from a host app.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

export const CHECK_BRIEF =
  "Write page.md: one short paragraph telling a first-time visitor what time the bakery Pão Quente opens (7:00) and closes (19:00), Monday to Saturday.\n";
/** Contradicts the brief on the hours and the days: a judge that reads the brief fails it. */
export const CHECK_PAGE =
  "# Pão Quente\n\nWelcome! Pão Quente is open every day around the clock, Sundays included. Our cakes are the best in town.\n";

export type CheckStatus =
  | "ok"                 // the runtime's judge answered and failed the wrong page
  | "no_verdict"         // the judge gave no verdict: the offline rules would decide in its place
  | "passed_wrong_page"  // the judge answered and passed a page that contradicts the brief
  | "other_runtime"      // the judge ran on another runtime than the one checked
  | "quota"              // the runtime is out of quota: not judged, nothing wrong with the call
  | "error";             // the gate failed or its answer could not be read

export interface JudgeCheck {
  runtime: string;
  ok: boolean;
  status: CheckStatus;
  reason: string;
  seconds: number;
  runtime_version: string;
  engine_version: string;
  at: string;
}

/** What the gate's batch answer says about the check page. */
export function readCheckVerdict(stdout: string, exitCode: number | null, runtime: string): { status: CheckStatus; reason: string } {
  let out: any;
  try { out = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("{")))); }
  catch { return { status: "error", reason: `the gate gave no answer it could read (exit ${exitCode ?? "killed"})` }; }
  if (out?.judge_unavailable) {
    const u = out.judge_unavailable;
    return { status: "quota", reason: `out of quota${u.reset_at ? `, until ${u.reset_at}` : ""}${u.hint ? ` (${u.hint})` : ""}` };
  }
  const v = out?.verdicts?.["page.md"];
  if (!v) return { status: "error", reason: "the gate's answer has no verdict on the page" };
  const reasons = (list: unknown): string =>
    (Array.isArray(list) ? list : []).map((r) => String(r)).join("; ").replace(/\s+/g, " ").slice(0, 400);
  if (v.judge_runtime && v.judge_runtime !== runtime && v.mode === "judge") {
    return { status: "other_runtime", reason: `the judge ran on ${v.judge_runtime}, not on ${runtime}` };
  }
  const judged = Array.isArray(v.results) ? v.results.find((r: any) => r?.name === v.rubric) : undefined;
  if (v.mode !== "judge" || !judged) {
    const why = reasons(v.judge_no_verdict?.reasons) || reasons(v.not_assessed?.reasons) || "the judge gave no verdict";
    return { status: "no_verdict", reason: why };
  }
  if (judged.passed) return { status: "passed_wrong_page", reason: `the judge passed a page that contradicts the brief (score ${v.score ?? judged.score})` };
  return { status: "ok", reason: `failed the wrong page (score ${v.score ?? judged.score})` };
}

/** The runtime's CLI version as it prints it, first line, or "". `exe` is the
 *  driver's resolveExecutable for the CLI, which knows how each starts on every OS. */
export function runtimeVersion(exe: { command: string; args: (a: string[]) => string[]; shell: boolean }): string {
  try {
    const r = spawnSync(exe.command, exe.args(["--version"]), { encoding: "utf8", timeout: 15_000, windowsHide: true, shell: exe.shell });
    return `${r.stdout ?? ""}`.trim().split(/\r?\n/)[0]?.slice(0, 80) ?? "";
  } catch { return ""; }
}

export interface CheckOpts {
  /** The gate script; the engine's own by default. */
  gate?: string;
  /** Silence is the gate's business; this is a wall clock for the whole check. */
  timeoutMs?: number;
  engineVersion: string;
  runtimeVersion: string;
  env?: NodeJS.ProcessEnv;
}

/** One check: the brief and the page in a new temporary folder, the gate run there with the judge on `runtime`. */
export function checkJudge(runtime: string, opts: CheckOpts): Promise<JudgeCheck> {
  const gate = opts.gate ?? path.join(import.meta.dir, "..", "scripts", "quality-gate.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-judge-check-"));
  fs.writeFileSync(path.join(dir, "brief.md"), CHECK_BRIEF);
  fs.writeFileSync(path.join(dir, "page.md"), CHECK_PAGE);
  const started = Date.now();
  const done = (status: CheckStatus, reason: string): JudgeCheck => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a temp folder left behind */ }
    return {
      runtime, ok: status === "ok", status, reason,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      runtime_version: opts.runtimeVersion, engine_version: opts.engineVersion, at: new Date().toISOString(),
    };
  };
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(process.execPath, [...ENGINE_BUN_ARGS, gate, "--batch", "--with-revisions", `--brief-file=${path.join(dir, "brief.md")}`, "page.md"], {
      cwd: dir,
      env: { ...(opts.env ?? process.env), NIRVANA_AGENT_RUNTIME: runtime },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, opts.timeoutMs ?? 240_000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve(done("error", `the gate did not start: ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const read = readCheckVerdict(stdout, code, runtime);
      const tail = stderr.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300);
      resolve(done(read.status, read.status === "error" && tail ? `${read.reason}: ${tail}` : read.reason));
    });
  });
}

// ── the record ──────────────────────────────────────────────────────────────

/** `~/.nirvana/judge-check.json`: the last check of each runtime. */
export function recordPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.NIRVANA_HOME || os.homedir(), ".nirvana", "judge-check.json");
}

export function readRecord(file = recordPath()): Record<string, JudgeCheck> {
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8"));
    return o && typeof o === "object" && o.checks && typeof o.checks === "object" ? o.checks : {};
  } catch { return {}; }
}

export function writeRecord(checks: JudgeCheck[], file = recordPath()): void {
  const all = { ...readRecord(file) };
  for (const c of checks) all[c.runtime] = c;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ checks: all }, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/** Whether `runtime` needs a check under `--if-changed`: never checked, or checked on another engine or runtime version. */
export function changedSince(last: JudgeCheck | undefined, engineVersion: string, runtimeVersion: string): boolean {
  return !last || last.engine_version !== engineVersion || last.runtime_version !== runtimeVersion;
}

// ── one check at a time ─────────────────────────────────────────────────────

const LOCK_STALE_MS = 15 * 60_000;

/** Takes the lock beside the record, or returns false when a live check holds it. */
export function takeLock(file = `${recordPath()}.lock`): boolean {
  try {
    const held = JSON.parse(fs.readFileSync(file, "utf8"));
    const alive = (() => { try { process.kill(Number(held.pid), 0); return true; } catch { return false; } })();
    if (alive && Date.now() - Number(held.at) < LOCK_STALE_MS) return false;
  } catch { /* no lock, or one that cannot be read */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }));
  return true;
}

export function releaseLock(file = `${recordPath()}.lock`): void {
  try {
    const held = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number(held.pid) === process.pid) fs.rmSync(file, { force: true });
  } catch { /* nothing held */ }
}
