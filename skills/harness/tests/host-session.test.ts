// host-session.test.ts — what runs open on this computer is closed when the last one ends.
//
// A stand-in Docker answers the commands the session runs: no Docker is started.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeSince, holdHost, releaseHost, releasedLine, removeTempSince, type HostDeps } from "../lib/host-session.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "host-session-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
/** A temporary folder with nothing WeasyPrint left in it, for the Docker cases. */
const EMPTY_TMP = path.join(ROOT, "tmp-empty");
fs.mkdirSync(EMPTY_TMP);

interface Box { name: string; created: number; running: boolean; keep?: boolean }

/** A computer with Docker Desktop on it, and the commands that ran there. */
function world(platform: NodeJS.Platform = "darwin") {
  let clock = Date.parse("2026-12-14T08:00:00Z");
  const w = {
    up: false,
    answers: true,
    openedBy: "",
    boxes: new Map<string, Box>(),
    live: new Set<number>(),
    ran: [] as string[],
    tick: (ms: number) => { clock += ms; },
    open: () => { w.up = true; },
    start: (id: string, name: string, extra: Partial<Box> = {}) => { w.boxes.set(id, { name, created: clock, running: true, ...extra }); },
  };
  let n = 0;
  const deps: HostDeps = {
    platform,
    now: () => clock,
    alive: (pid) => w.live.has(pid),
    file: path.join(ROOT, `session-${platform}-${++n}-${Math.random().toString(36).slice(2)}.json`),
    tmp: EMPTY_TMP,
    browsers: EMPTY_TMP,
    run: (cmd, args) => {
      w.ran.push([cmd, ...args].join(" "));
      const ok = (stdout = "") => ({ status: 0, stdout });
      if (cmd === "pgrep") return { status: w.up ? 0 : 1, stdout: "" };
      if (cmd === "tasklist") return ok(w.up ? "Docker Desktop.exe   123 Console" : "INFO: No tasks are running");
      if (cmd === "systemctl") return ok(w.up ? "active\n" : "inactive\n");
      if (cmd === "lsappinfo") return ok(w.openedBy ? `    parentASN="${w.openedBy}" ASN:0x0-0x1001:\n` : "    parentASN=ASN:0x0-0x1001:\n");
      if (cmd === "osascript" || (cmd === "docker" && args[0] === "desktop")) {
        w.up = false;
        for (const b of w.boxes.values()) b.running = false;
        return ok();
      }
      if (cmd !== "docker") return { status: 127, stdout: "" };
      if (!w.up || !w.answers) return { status: 1, stdout: "" };
      if (args[0] === "ps") return ok([...w.boxes.keys()].join("\n"));
      if (args[0] === "inspect") {
        return ok(args.slice(3).map((id) => {
          const b = w.boxes.get(id)!;
          return [id, `/${b.name}`, new Date(b.created).toISOString(), String(b.running), b.keep ? "true" : "<no value>"].join("\t");
        }).join("\n"));
      }
      if (args[0] === "stop") {
        for (const id of args.slice(3)) w.boxes.get(id)!.running = false;
        return ok();
      }
      return { status: 1, stdout: "" };
    },
  };
  return { w, deps };
}

describe("a run that opens Docker Desktop", () => {
  test("and leaves a container running: the container stops and Docker Desktop quits when the run ends", () => {
    const { w, deps } = world();
    w.live.add(100);
    expect(holdHost(100, deps)).toBeNull();
    w.tick(60_000);
    w.open();
    w.start("c-review", "pagebreak-hub-review-local");
    const r = releaseHost(100, deps)!;
    expect(r).toEqual({ stopped: ["pagebreak-hub-review-local"], quitDocker: true });
    expect(w.up).toBe(false);
    expect(fs.existsSync(deps.file)).toBe(false);
    expect(w.ran).toContain('osascript -e quit app "Docker"');
    expect(releasedLine(r)).toBe("  host: stopped the container the runs started (pagebreak-hub-review-local); quit Docker Desktop, which the runs opened");
  });

  test("a container labelled nirvana.keep stays running, and so does Docker Desktop, which says why", () => {
    const { w, deps } = world();
    w.live.add(100);
    holdHost(100, deps);
    w.tick(1_000);
    w.open();
    w.start("c-site", "site-preview", { keep: true });
    w.start("c-test", "site-test");
    const r = releaseHost(100, deps)!;
    expect(r.stopped).toEqual(["site-test"]);
    expect(r.quitDocker).toBe(false);
    expect(r.keptDocker).toBe("1 container still running (site-preview)");
    expect(w.boxes.get("c-site")!.running).toBe(true);
    expect(w.up).toBe(true);
  });

  test("Docker Desktop a person opened from the Dock during the run stays open", () => {
    const { w, deps } = world();
    w.live.add(100);
    holdHost(100, deps);
    w.open();
    w.openedBy = "Dock";
    const r = releaseHost(100, deps)!;
    expect(r).toEqual({ stopped: [], quitDocker: false, keptDocker: "a person opened it" });
    expect(w.up).toBe(true);
  });

  test("Docker that does not answer is left open: what runs in it is unknown", () => {
    const { w, deps } = world();
    w.live.add(100);
    holdHost(100, deps);
    w.open();
    w.answers = false;
    const r = releaseHost(100, deps)!;
    expect(r.quitDocker).toBe(false);
    expect(r.keptDocker).toBe("Docker did not answer, so what runs in it is unknown");
  });
});

describe("Docker Desktop already open when the run began", () => {
  test("only the containers the run started stop; the person's keep running and Docker stays open", () => {
    const { w, deps } = world();
    w.open();
    w.start("c-db", "persons-postgres");
    w.tick(3_600_000);
    w.live.add(100);
    holdHost(100, deps);
    w.tick(1_000);
    w.start("c-run", "run-test");
    const r = releaseHost(100, deps)!;
    expect(r).toEqual({ stopped: ["run-test"], quitDocker: false });
    expect(w.boxes.get("c-db")!.running).toBe(true);
    expect(w.up).toBe(true);
    expect(w.ran.some((line) => line.startsWith("osascript"))).toBe(false);
  });

  test("an old container the run only started again is not the run's: created before, it keeps running", () => {
    const { w, deps } = world();
    w.open();
    w.start("c-old", "old-cache");
    w.boxes.get("c-old")!.running = false;
    w.tick(3_600_000);
    w.live.add(100);
    holdHost(100, deps);
    w.boxes.get("c-old")!.running = true;
    const r = releaseHost(100, deps)!;
    expect(r.stopped).toEqual([]);
    expect(w.boxes.get("c-old")!.running).toBe(true);
  });
});

describe("runs that overlap", () => {
  test("nothing closes while another run of the session still works; the last one closes it", () => {
    const { w, deps } = world();
    w.live.add(100);
    holdHost(100, deps);
    w.tick(1_000);
    w.open();
    w.live.add(200);
    holdHost(200, deps);
    w.start("c-a", "run-a-test");
    w.live.delete(100);
    expect(releaseHost(100, deps)).toBeNull();
    expect(w.up).toBe(true);
    expect(w.boxes.get("c-a")!.running).toBe(true);
    // The second run came in with Docker open, yet the session began before it: Docker still quits.
    const r = releaseHost(200, deps)!;
    expect(r).toEqual({ stopped: ["run-a-test"], quitDocker: true });
  });

  test("a session whose runs were all killed is closed by the next run, before it notes what is open", () => {
    const { w, deps } = world();
    w.live.add(100);
    holdHost(100, deps);
    w.open();
    w.start("c-left", "left-behind");
    w.live.delete(100);
    w.tick(60_000);
    w.live.add(300);
    const closed = holdHost(300, deps)!;
    expect(closed).toEqual({ stopped: ["left-behind"], quitDocker: true });
    const now = JSON.parse(fs.readFileSync(deps.file, "utf8"));
    expect(now.runs).toEqual([300]);
    expect(now.dockerUp).toBe(false);
  });

  test("a cancelled job's run lets go by its process id even before its process is gone", () => {
    const { w, deps } = world();
    w.live.add(100);
    holdHost(100, deps);
    w.open();
    expect(releaseHost(100, deps)).toEqual({ stopped: [], quitDocker: true });
  });
});

describe("on other systems", () => {
  test("Windows finds Docker Desktop by its process and quits it through its own command", () => {
    const { w, deps } = world("win32");
    w.live.add(100);
    holdHost(100, deps);
    w.open();
    w.start("c-w", "win-test");
    expect(releaseHost(100, deps)).toEqual({ stopped: ["win-test"], quitDocker: true });
    expect(w.ran).toContain("docker desktop stop");
    expect(w.ran.some((line) => line.startsWith("lsappinfo"))).toBe(false);
  });

  test("Linux asks the user's service manager about Docker Desktop, never the system's Docker engine", () => {
    const { w, deps } = world("linux");
    w.live.add(100);
    holdHost(100, deps);
    w.open();
    expect(releaseHost(100, deps)).toEqual({ stopped: [], quitDocker: true });
    expect(w.ran).toContain("systemctl --user is-active docker-desktop");
    expect(w.ran.some((line) => line.includes("systemctl stop") || line.includes("service docker"))).toBe(false);
  });
});

test("a session with nothing new says nothing", () => {
  const { w, deps } = world();
  w.live.add(100);
  holdHost(100, deps);
  expect(releasedLine(releaseHost(100, deps))).toBeNull();
  expect(releasedLine(closeSince({ started: 0, dockerUp: true, containers: [], runs: [] }, deps))).toBeNull();
});

describe("the temporary folders WeasyPrint leaves", () => {
  // The real clock: a folder's birth time cannot be set back on every system.
  const folder = (tmp: string, name: string, at?: number) => {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "0b761632584d024df63be0f168748c70"), "x".repeat(2048));
    if (at !== undefined) fs.utimesSync(dir, new Date(at), new Date(at));
    return dir;
  };

  test("go when the session closes; one of before it, one still written to and anything else stay", () => {
    const tmp = fs.mkdtempSync(path.join(ROOT, "tmp-"));
    const later = Date.now() + 60_000;
    const made = folder(tmp, "weasyprint-_trw4atm");
    const busy = folder(tmp, "weasyprint-rnhenfkx", later - 5_000);
    const unlike = folder(tmp, "weasyprint-notours");
    const other = folder(tmp, "nrv-report-pdf-abc123");
    const removed = removeTempSince({ started: Date.now() - 60_000 }, { tmp, now: () => later });
    expect(removed).toEqual({ count: 1, bytes: 2048 });
    expect(fs.existsSync(made)).toBe(false);
    for (const dir of [busy, unlike, other]) expect(fs.existsSync(dir)).toBe(true);

    // Made before the session began: another program's, or the last session's to remove.
    const before = folder(tmp, "weasyprint-uwyw1ruo");
    expect(removeTempSince({ started: Date.now() + 3_600_000 }, { tmp, now: () => Date.now() + 7_200_000 })).toEqual({ count: 0, bytes: 0 });
    expect(fs.existsSync(before)).toBe(true);
  });

  test("the run's log says how many went and their size", () => {
    expect(releasedLine({ stopped: [], quitDocker: false, removedTemp: { count: 3, bytes: 4_500_000 } })).toBe("  host: removed 3 temporary folders WeasyPrint left (4.5 MB)");
    expect(releasedLine({ stopped: [], quitDocker: false, removedTemp: { count: 1, bytes: 1_500_000 } })).toBe("  host: removed the temporary folder WeasyPrint left (1.5 MB)");
  });

  test("the browser builds no installation uses are told with them", () => {
    expect(releasedLine({ stopped: [], quitDocker: false, removedBrowsers: { removed: ["chromium-1194", "firefox-1495"], bytes: 571_000_000 } })).toBe("  host: removed the browser builds no installation uses (chromium-1194, firefox-1495; 571 MB)");
  });

  test("a temporary folder that cannot be read closes the session all the same", () => {
    expect(removeTempSince({ started: 0 }, { tmp: path.join(ROOT, "no-such-folder"), now: Date.now })).toEqual({ count: 0, bytes: 0 });
  });
});
