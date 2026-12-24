// host-session.ts — what runs open on this computer is closed when the last of them ends.
//
// A worker may open Docker Desktop (`docker info || open -a Docker`) and leave a
// container running after its run: on 2026-12-14 one did, nothing closed them,
// and Docker's virtual machine held 8.7 GB of a 16 GB Mac for 37 hours until the
// Mac froze. Runs overlap (a business's seats, two dispatches at once), so the
// first one to start notes what was there, and the last one to end closes what
// came after: the containers created since then that still run, unless one is
// labelled `nirvana.keep=true`, and Docker Desktop when it was closed then, no
// container is left running and a person did not open it themselves (macOS
// names the app that opened it: the Dock, the Finder, a launcher).
//
// The temporary folders WeasyPrint makes for the fonts of each PDF it renders go
// then too: it never removes them, and on 2026-12-24 136 of them (194 MB) were
// left in the temporary folder by the runs of two days. So do the browser builds
// of Playwright no installation needs any more (playwright-builds.ts).
//
// Best effort: it never throws, never fails a run, and every command it runs has
// a deadline. The session lives in ~/.nirvana/state/host-session.json.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { depsCache, nirvanaHome } from "../../_shared/lib/deps-home.ts";
import { pruneBrowserBuilds } from "../../_shared/lib/playwright-builds.ts";
import { withLock } from "../../_shared/lib/file-lock.ts";
import { pidAlive } from "./run-ledger.ts";

export interface HostSession {
  /** When the first run of the session started (ms). */
  started: number;
  /** Docker Desktop was running then. */
  dockerUp: boolean;
  /** The containers that existed then, by full id. */
  containers: string[];
  /** The runs holding the session, by process id. */
  runs: number[];
}

export interface Released {
  /** The containers stopped, by name. */
  stopped: string[];
  /** Docker Desktop was quit. */
  quitDocker: boolean;
  /** Why Docker Desktop was left open, when it was opened during the session. */
  keptDocker?: string;
  /** The temporary folders WeasyPrint left during the session, removed: how many, and their bytes. */
  removedTemp?: { count: number; bytes: number };
  /** The browser builds of Playwright no installation needs, removed from the engine's cache. */
  removedBrowsers?: { removed: string[]; bytes: number };
}

export interface Command { status: number | null; stdout: string }
export type Run = (cmd: string, args: string[], timeoutMs: number) => Command;

export interface HostDeps {
  run: Run;
  platform: NodeJS.Platform;
  now: () => number;
  alive: (pid: number) => boolean;
  file: string;
  /** The temporary folder the runs' programs write in. */
  tmp: string;
  /** The engine's cache of Playwright's browsers. */
  browsers: string;
}

const realRun: Run = (cmd, args, timeoutMs) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
};

export function defaultHostDeps(): HostDeps {
  return {
    run: realRun,
    platform: process.platform,
    now: Date.now,
    alive: pidAlive,
    file: process.env.NIRVANA_HOST_SESSION || path.join(nirvanaHome(), "state", "host-session.json"),
    tmp: os.tmpdir(),
    browsers: depsCache("playwright"),
  };
}

/** A folder of the fonts of one render, as WeasyPrint names it (Python's tempfile). */
const WEASYPRINT_TEMP = /^weasyprint-[a-z0-9_]{8}$/i;
/** One written to this recently may belong to a render still going on, outside the runs. */
const TEMP_BUSY_MS = 10_000;

/** Removes the folders WeasyPrint made since the session began; one that cannot be read or removed stays. */
export function removeTempSince(s: Pick<HostSession, "started">, d: Pick<HostDeps, "tmp" | "now">): { count: number; bytes: number } {
  const out = { count: 0, bytes: 0 };
  let names: string[];
  try { names = fs.readdirSync(d.tmp).filter((name) => WEASYPRINT_TEMP.test(name)); } catch { return out; }
  for (const name of names) {
    const dir = path.join(d.tmp, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) continue;
      // Linux may give no birth time: the last write stands in for it.
      const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      if (born < s.started - 5_000 || d.now() - st.mtimeMs < TEMP_BUSY_MS) continue;
      let bytes = 0;
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) if (item.isFile()) bytes += fs.statSync(path.join(dir, item.name)).size;
      fs.rmSync(dir, { recursive: true, force: true });
      out.count += 1;
      out.bytes += bytes;
    } catch { /* tried again by the next session that sees it */ }
  }
  return out;
}

/** Closing takes up to two minutes (containers stopped, Docker quit): a run that starts meanwhile waits for it, and the lock is not taken for stale while it lasts. */
const LOCK = { timeoutMs: 180_000, staleMs: 180_000 };

/** The apps through which only a person opens another: what they open is theirs, and stays open. */
const PERSON_LAUNCHERS = /parentASN="(Dock|Finder|Spotlight|loginwindow|Launchpad|Raycast|Alfred|LaunchBar)"/;

/** Docker Desktop (the app, never a server's own Docker engine) is running. */
export function dockerDesktopUp(d: Pick<HostDeps, "run" | "platform">): boolean {
  if (d.platform === "darwin") return d.run("pgrep", ["-x", "com.docker.backend"], 5_000).status === 0;
  if (d.platform === "win32") return d.run("tasklist", ["/FI", "IMAGENAME eq Docker Desktop.exe", "/NH"], 5_000).stdout.includes("Docker Desktop.exe");
  return d.run("systemctl", ["--user", "is-active", "docker-desktop"], 5_000).stdout.trim() === "active";
}

interface Container { id: string; name: string; created: number; running: boolean; keep: boolean }

/** Every container, or null when Docker does not answer. */
export function containers(d: Pick<HostDeps, "run">): Container[] | null {
  const ids = d.run("docker", ["ps", "-aq", "--no-trunc"], 8_000);
  if (ids.status !== 0) return null;
  const list = ids.stdout.split(/\s+/).filter(Boolean);
  if (!list.length) return [];
  const seen = d.run("docker", ["inspect", "--format", '{{.Id}}\t{{.Name}}\t{{.Created}}\t{{.State.Running}}\t{{index .Config.Labels "nirvana.keep"}}', ...list], 15_000);
  if (seen.status !== 0) return null;
  return seen.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [id = "", name = "", created = "", running = "", keep = ""] = line.split("\t");
    return { id, name: name.replace(/^\//, ""), created: Date.parse(created), running: running === "true", keep: keep.trim() === "true" };
  });
}

function read(file: string): HostSession | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof s?.started === "number" && Array.isArray(s.runs) ? s : null;
  } catch { return null; }
}

function write(file: string, s: HostSession | null): void {
  if (!s) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, file);
}

/**
 * Closes what came after the session began. Containers first: one created since
 * then and still running stops, unless it is labelled `nirvana.keep=true`.
 * Docker Desktop then quits when it was closed at the start, nothing is left
 * running in it, and a person did not open it.
 */
export function closeSince(s: HostSession, d: HostDeps): Released {
  const out: Released = { stopped: [], quitDocker: false };
  const temp = removeTempSince(s, d);
  if (temp.count) out.removedTemp = temp;
  const builds = pruneBrowserBuilds(d.browsers);
  if (builds.removed.length) out.removedBrowsers = builds;
  const before = new Set(s.containers);
  const all = containers(d);
  if (all) {
    const ours = all.filter((c) => c.running && !c.keep && !before.has(c.id) && Number.isFinite(c.created) && c.created >= s.started - 5_000);
    if (ours.length) {
      const r = d.run("docker", ["stop", "-t", "10", ...ours.map((c) => c.id)], 60_000);
      if (r.status === 0) out.stopped = ours.map((c) => c.name);
    }
  }
  if (s.dockerUp || !dockerDesktopUp(d)) return out;
  const left = containers(d)?.filter((c) => c.running) ?? null;
  if (left === null) out.keptDocker = "Docker did not answer, so what runs in it is unknown";
  else if (left.length) out.keptDocker = `${left.length} container${left.length === 1 ? "" : "s"} still running (${left.map((c) => c.name).join(", ")})`;
  else if (d.platform === "darwin" && PERSON_LAUNCHERS.test(d.run("lsappinfo", ["info", "-only", "parentASN", "-app", "com.docker.docker"], 5_000).stdout)) {
    out.keptDocker = "a person opened it";
  }
  if (out.keptDocker) return out;
  const quit = d.platform === "darwin"
    ? d.run("osascript", ["-e", 'quit app "Docker"'], 60_000)
    : d.run("docker", ["desktop", "stop"], 60_000);
  out.quitDocker = quit.status === 0;
  return out;
}

/**
 * This run holds the session: the first one notes what is open on the computer,
 * and a session whose runs all ended without closing it (killed) is closed first.
 */
export function holdHost(pid: number = process.pid, d: HostDeps = defaultHostDeps()): Released | null {
  try {
    return withLock(d.file, () => {
      let s = read(d.file);
      let closed: Released | null = null;
      if (s && !s.runs.some(d.alive)) { closed = closeSince(s, d); s = null; }
      if (!s) {
        const all = containers(d);
        s = { started: d.now(), dockerUp: dockerDesktopUp(d), containers: all?.map((c) => c.id) ?? [], runs: [] };
      }
      if (!s.runs.includes(pid)) s.runs.push(pid);
      write(d.file, s);
      return closed;
    }, LOCK);
  } catch { return null; }
}

/** This run lets go; when no run of the session is left, what came after it began is closed. */
export function releaseHost(pid: number = process.pid, d: HostDeps = defaultHostDeps()): Released | null {
  try {
    return withLock(d.file, () => {
      const s = read(d.file);
      if (!s) return null;
      s.runs = s.runs.filter((p) => p !== pid && d.alive(p));
      if (s.runs.length) { write(d.file, s); return null; }
      write(d.file, null);
      return closeSince(s, d);
    }, LOCK);
  } catch { return null; }
}

/** One line for the run's log, or null when nothing was closed or kept. */
export function releasedLine(r: Released | null): string | null {
  if (!r) return null;
  const parts: string[] = [];
  if (r.stopped.length) parts.push(`stopped ${r.stopped.length === 1 ? "the container" : `${r.stopped.length} containers`} the runs started (${r.stopped.join(", ")})`);
  if (r.quitDocker) parts.push("quit Docker Desktop, which the runs opened");
  if (r.keptDocker) parts.push(`left Docker Desktop open: ${r.keptDocker}`);
  if (r.removedBrowsers) parts.push(`removed the browser builds no installation uses (${r.removedBrowsers.removed.join(", ")}; ${(r.removedBrowsers.bytes / 1e6).toFixed(0)} MB)`);
  if (r.removedTemp) parts.push(`removed ${r.removedTemp.count === 1 ? "the temporary folder" : `${r.removedTemp.count} temporary folders`} WeasyPrint left (${(r.removedTemp.bytes / 1e6).toFixed(1)} MB)`);
  return parts.length ? `  host: ${parts.join("; ")}` : null;
}

/** Under the test runner a run touches this computer's session only when a test names one. */
const onThisComputer = () => process.env.NODE_ENV !== "test" || !!process.env.NIRVANA_HOST_SESSION;

/** For a dispatch or a revision: hold the session now and let it go when the process exits. */
export function holdHostForRun(): void {
  if (!onThisComputer()) return;
  const earlier = releasedLine(holdHost());
  if (earlier) console.error(earlier);
  process.on("exit", () => {
    const line = releasedLine(releaseHost());
    if (line) console.error(line);
  });
}

/** For a cancelled job, whose processes were ended before their own exit could let go. */
export function releaseHostForJob(pid: number): void {
  if (!onThisComputer()) return;
  const line = releasedLine(releaseHost(pid));
  if (line) console.error(line);
}
