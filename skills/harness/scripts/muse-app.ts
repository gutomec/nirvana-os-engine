#!/usr/bin/env bun
// muse-app.ts — hand a request to the person's Muse app and wait for the file
// it saves here.
//
// Muse Code (`muse`) is a runtime, and `nrv exec --runtime=muse-code` reaches
// it. The Muse app for macOS and muse.ai in the browser are Meta's agent too,
// free. Muse Code makes videos too since 1.5.0, where the account has them and
// from its allowance; the app makes them at no cost. No program can send them
// a request. The app takes no request from a link (15.1, measured on
// 2026-12-06: `hatch://`, an https link handed to it and its Universal Links
// all left the box empty), and muse.ai takes one only to fill its message box
// (`?prompt=`). So this command does the part a program may do and leaves the
// rest to the person:
//
//   1. it writes the request with the folder to save the file in;
//   2. it opens muse.ai in the person's browser with the request in the box;
//   3. the person presses Send, then approves Muse writing the file on this
//      computer (the Muse app carries it from Meta's cloud) and anything else
//      Muse asks;
//   4. it waits for the new file in that folder and prints its path.
//
// Only when the person asks for the Muse app: it needs them at the browser, so
// an agent that reaches for it on its own leaves a request waiting for nobody.
// It is an operator tool: a dispatched worker (any role) is refused. It
// never presses Send and never approves anything. Its audit records the size
// of the request, never the request.
//
//   nrv muse-app "a 10-second video of an octopus made of chips" --out ./media
//   nrv muse-app --detach "..." --out ./media        then: nrv job wait <id>
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { EXIT } from "../../_shared/lib/bun-helpers.ts";
import { createJob, finishJob, newJobId, openJobStore } from "../../_shared/lib/job-store.ts";
import { JOB_ID_ENV, jobLogFile, jobResultFile, startDetachedJob } from "../lib/job-launch.ts";
import { currentRole } from "../../_shared/lib/dispatch-depth.ts";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { stamp } from "../../_shared/lib/audit-provenance.ts";

/** The page that fills its message box from `?prompt=`. */
export const MUSE_WEB = "https://muse.ai/";
/** Replaces the browser opener: a program that receives the address as its one argument. */
const OPENER_ENV = "NIRVANA_MUSE_APP_OPENER";
/** Carries a detached run's request file to the child (`--detach`). */
const REQUEST_FILE_ENV = "NIRVANA_MUSE_APP_REQUEST_FILE";
/** How often the folder is looked at, and how long more files may keep arriving after the first one is complete. */
const TIMING = { pollMs: 1_000, settleMs: 3_000 };

const ANSI = { reset: "\x1b[0m", dim: "\x1b[2m", yellow: "\x1b[33m", red: "\x1b[31m", cyan: "\x1b[36m" };
const noColor = process.argv.includes("--no-color") || !process.stderr.isTTY;
const c = (color: keyof typeof ANSI, s: string) => (noColor ? s : `${ANSI[color]}${s}${ANSI.reset}`);

/** The request as Muse receives it: the person's words, then where the file goes. */
export function museRequest(request: string, folder: string): string {
  return `${request.trim()}\n\nWhen it is ready, save the file on my computer, in the folder ${folder}, and tell me its path.`;
}

/** The muse.ai address that opens with the request in the message box. */
export function museUrl(text: string): string {
  return `${MUSE_WEB}?prompt=${encodeURIComponent(text)}`;
}

/** A file a browser or a sync is still writing, or one the system keeps: never the delivery. */
function partial(name: string): boolean {
  return name.startsWith(".") || /\.(crdownload|part|partial|download|tmp)$/i.test(name);
}

export type Seen = Map<string, { size: number; mtimeMs: number }>;
export function look(folder: string): Seen {
  const seen: Seen = new Map();
  let names: string[] = [];
  try { names = fs.readdirSync(folder); } catch { return seen; }
  for (const name of names) {
    if (partial(name)) continue;
    try {
      const st = fs.statSync(path.join(folder, name));
      if (st.isFile()) seen.set(name, { size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* gone between the listing and the look */ }
  }
  return seen;
}

/** Wait for files that were not in `before` (or changed since) and stopped growing. */
export async function waitForFiles(folder: string, before: Seen, timeoutMs: number, timing = TIMING): Promise<{ files: string[]; timedOut: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let last: Seen = new Map();
  let firstDoneAt = 0;
  let done: string[] = [];
  while (Date.now() < deadline) {
    const now = look(folder);
    done = [...now].filter(([name, st]) => {
      const was = before.get(name);
      const fresh = !was || was.size !== st.size || was.mtimeMs !== st.mtimeMs;
      const prev = last.get(name);
      return fresh && st.size > 0 && prev !== undefined && prev.size === st.size && prev.mtimeMs === st.mtimeMs;
    }).map(([name]) => path.join(folder, name));
    if (done.length && !firstDoneAt) firstDoneAt = Date.now();
    if (firstDoneAt && Date.now() - firstDoneAt >= timing.settleMs) return { files: done.sort(), timedOut: false };
    last = now;
    await Bun.sleep(timing.pollMs);
  }
  return { files: done.sort(), timedOut: done.length === 0 };
}

/** Open the address in the person's browser. */
function openInBrowser(url: string): string | null {
  const custom = process.env[OPENER_ENV];
  const [cmd, args] = custom
    ? [custom, [url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const r = spawnSync(cmd, args, { stdio: "ignore", timeout: 30_000, windowsHide: true, shell: process.platform === "win32" && Boolean(custom) });
  if (r.error) return r.error.message;
  return r.status === 0 ? null : `${cmd} exited ${r.status}`;
}

function appendAudit(payload: Record<string, unknown>): void {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(harnessLogsDir({ cwd: process.cwd() }), today);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "audit.jsonl"), JSON.stringify(stamp({ ts: new Date().toISOString(), ...payload })) + "\n");
  } catch { /* never fatal */ }
}

function usage(code: number = EXIT.INVALID_ARGS): never {
  console.error("Usage: nrv muse-app \"<request>\" [--out <folder>] [--timeout <seconds>] [--detach] [--json]");
  console.error("");
  console.error("  Opens muse.ai in your browser with the request in the message box. You press Send,");
  console.error("  then approve Muse saving the file on this computer and anything else it asks; the");
  console.error("  command waits for the new file in the folder and prints its path. The Muse app must");
  console.error("  be open on this computer: it carries the file from Meta's cloud.");
  console.error("");
  console.error("  Only when the person asks for the Muse app: it never presses Send or approves anything.");
  console.error("");
  console.error("  --out <folder>       where the file is saved (default: the current folder)");
  console.error("  --timeout <seconds>  give up waiting after this long (default 900)");
  console.error("  --detach             start it as a job and print the job id; then nrv job wait <id>");
  console.error("  --json               print {ok, files, folder, timed_out, duration_ms}");
  process.exit(code);
}

if (import.meta.main) await main();

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) usage(EXIT.OK);
  const VALUE_FLAGS = new Set(["--out", "--timeout"]);
  const words: string[] = [];
  const flagArgs: string[] = [];
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.match(/^(--[a-z-]+)=(.*)$/s);
    if (eq && VALUE_FLAGS.has(eq[1]!)) { values[eq[1]!] = eq[2]!; flagArgs.push(a); continue; }
    if (VALUE_FLAGS.has(a)) { values[a] = argv[i + 1] ?? ""; flagArgs.push(a, argv[i + 1] ?? ""); i++; continue; }
    if (a.startsWith("--")) { flagArgs.push(a); continue; }
    words.push(a);
  }
  const asJson = argv.includes("--json");
  const detach = argv.includes("--detach");
  const timeoutS = Number(values["--timeout"] ?? 900);
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) usage();
  const folder = path.resolve(values["--out"] || process.cwd());

  const adoptedJob = process.env[JOB_ID_ENV];
  delete process.env[JOB_ID_ENV];
  const requestFile = process.env[REQUEST_FILE_ENV];
  delete process.env[REQUEST_FILE_ENV];
  let request = words.join(" ").trim();
  if (!request && requestFile) {
    try { request = fs.readFileSync(requestFile, "utf8").trim(); } catch { /* reported as no request */ }
    try { fs.rmSync(requestFile, { force: true }); } catch { /* best effort */ }
  }
  if (!request && !process.stdin.isTTY && !adoptedJob) request = (await Bun.stdin.text()).trim();
  if (!request) usage();

  // Before anything opens: a dispatched worker has nobody at the browser to press Send.
  const role = currentRole();
  if (role) {
    console.error(c("red", `✗ nrv muse-app refused: it runs only where the person is, and this is a dispatched ${role}. Make the deliverable with the tools you have.`));
    process.exit(EXIT.FAILURES);
  }
  try { fs.mkdirSync(folder, { recursive: true }); } catch (e) {
    console.error(c("red", `✗ the folder ${folder} cannot be created: ${(e as Error).message}`));
    process.exit(EXIT.FAILURES);
  }

  const tell = () => {
    console.error(c("cyan", "▪ The request opens in your browser, on muse.ai. The Muse app must be open on this computer."));
    console.error("  1. Press Send there.");
    console.error(`  2. Approve Muse saving the file to ${folder}, and anything else it asks.`);
    console.error(c("dim", `  Then the file arrives here; waiting up to ${Math.round(timeoutS / 60)} min.`));
  };

  if (detach && !adoptedJob) {
    let db: ReturnType<typeof openJobStore>;
    try { db = openJobStore(); } catch (e) {
      console.error(c("red", `✗ --detach needs the job store: ${(e as Error).message}`));
      process.exit(EXIT.FAILURES);
    }
    const id = newJobId();
    const file = jobLogFile(id).replace(/\.log$/, ".request.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, request, { mode: 0o600 });
    const childFlags = flagArgs.filter((a) => a !== "--detach").concat(values["--out"] ? [] : ["--out", folder]);
    const started = startDetachedJob(db!, {
      id, script: import.meta.path, args: childFlags, cwd: process.cwd(),
      command: ["muse-app", ...childFlags, `<request: ${request.length} chars>`],
      env: { ...process.env, [REQUEST_FILE_ENV]: file },
    });
    if (!started.ok) {
      try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
      console.error(c("red", `✗ nrv muse-app --detach: ${started.error}`));
      process.exit(EXIT.FAILURES);
    }
    tell();
    console.log(id);
    console.error(c("dim", `  Wait for it: nrv job wait ${id}  (exit 124 means still waiting: run it again)`));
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

  const started = Date.now();
  const before = look(folder);
  const url = museUrl(museRequest(request, folder));
  if (!job) tell();
  const openError = openInBrowser(url);
  let files: string[] = [];
  let timedOut = false;
  let error: string | null = null;
  if (openError) {
    error = `the browser could not be opened (${openError}); open this address yourself: ${url}`;
  } else {
    const r = await waitForFiles(folder, before, timeoutS * 1000);
    files = r.files;
    timedOut = r.timedOut;
    if (timedOut) error = `no file reached ${folder} in ${timeoutS} s. In the muse.ai tab: was the request sent, and is an approval still open? The file can still arrive later.`;
  }
  const ok = files.length > 0;
  const durationMs = Date.now() - started;
  appendAudit({ event: "x_muse_app", request_chars: request.length, folder, ok, files: files.length, timed_out: timedOut, duration_ms: durationMs, job: job?.id ?? null });

  const report = { ok, files, folder, timed_out: timedOut, duration_ms: durationMs, error, result: files.join("\n") };
  if (job) {
    try { fs.writeFileSync(jobResultFile(job.id), JSON.stringify(report, null, 2), { mode: 0o600 }); } catch { /* the log still has it */ }
    try { finishJob(job.db, job.id, { exit_code: ok ? EXIT.OK : EXIT.FAILURES, state: ok ? "arrived" : timedOut ? "timed_out" : "failed" }); } catch { /* refreshed as lost */ }
  }
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(ok ? EXIT.OK : EXIT.FAILURES);
  }
  if (!ok) {
    console.error(c("red", `✗ ${error}`));
    process.exit(EXIT.FAILURES);
  }
  for (const f of files) console.log(f);
  console.error(c("dim", `▪ arrived in ${(durationMs / 1000).toFixed(0)} s. Made by Muse; nothing checked it.`));
  process.exit(EXIT.OK);
}
