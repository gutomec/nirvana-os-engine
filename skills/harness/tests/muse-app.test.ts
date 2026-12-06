// muse-app.test.ts — `nrv muse-app`: the request opens on muse.ai for the
// person to send, and the command waits for the file the Muse app saves.
//
// The browser is replaced by a fake opener (NIRVANA_MUSE_APP_OPENER) that
// records the address it was given and, standing in for the person and the
// Muse app, writes the file into the folder.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { look, museRequest, museUrl, waitForFiles } from "../scripts/muse-app.ts";

const SCRIPT = path.join(import.meta.dir, "..", "scripts", "muse-app.ts");
const JOB = path.join(import.meta.dir, "..", "scripts", "job.ts");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-muse-app-"));
const BIN = path.join(TMP, "bin");
const CAP = path.join(TMP, "capture");
const JOBS_DB = path.join(TMP, "state", "jobs.sqlite");
const OPENER = path.join(BIN, process.platform === "win32" ? "opener.cmd" : "opener");

beforeAll(() => {
  fs.mkdirSync(CAP, { recursive: true });
  writeFakeCli(BIN, "opener", [
    `import * as fs from "node:fs";`,
    `import * as path from "node:path";`,
    `const url = Bun.argv[2] ?? "";`,
    `fs.writeFileSync(path.join(process.env.FAKE_CAPTURE_DIR!, "url.txt"), url);`,
    `const out = process.env.FAKE_DELIVER_TO;`,
    `if (out) fs.writeFileSync(path.join(out, "octopus.mp4"), "not really a video");`,
  ].join("\n"));
});
afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });

function run(args: string[], env: Record<string, string> = {}) {
  try { fs.rmSync(path.join(CAP, "url.txt"), { force: true }); } catch { /* fresh */ }
  const r = spawnSync("bun", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      NIRVANA_MUSE_APP_OPENER: OPENER,
      HARNESS_LOGS_DIR: path.join(TMP, "logs"),
      NIRVANA_JOB_DB: JOBS_DB,
      FAKE_CAPTURE_DIR: CAP,
      NO_COLOR: "1",
      ...env,
    },
    cwd: TMP,
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}
const openedUrl = () => { try { return fs.readFileSync(path.join(CAP, "url.txt"), "utf8"); } catch { return null; } };
const fresh = (name: string) => { const d = path.join(TMP, name); fs.mkdirSync(d, { recursive: true }); return d; };

describe("the request and the address", () => {
  test("the request names the folder, and the address carries it in ?prompt=", () => {
    const text = museRequest("  a video of an octopus  ", "/Users/x/media");
    expect(text.startsWith("a video of an octopus\n\n")).toBe(true);
    expect(text).toContain("in the folder /Users/x/media");
    const url = museUrl(text);
    expect(url.startsWith("https://muse.ai/?prompt=")).toBe(true);
    expect(decodeURIComponent(url.slice("https://muse.ai/?prompt=".length))).toBe(text);
  });
});

describe("nrv muse-app", () => {
  test("tells the person what to do, opens muse.ai and prints the file that arrived", () => {
    const out = fresh("out-1");
    const r = run(["a 10-second video of an octopus", "--out", out], { FAKE_DELIVER_TO: out });
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(path.join(out, "octopus.mp4"));
    expect(r.err).toContain("opens in your browser");
    expect(r.err).toContain("Press Send");
    expect(r.err).toContain(`Approve Muse saving the file to ${out}`);
    const url = openedUrl()!;
    expect(url.startsWith("https://muse.ai/?prompt=")).toBe(true);
    expect(decodeURIComponent(url.split("?prompt=")[1]!)).toContain(`a 10-second video of an octopus\n\nWhen it is ready, save the file on my computer, in the folder ${out}`);
  }, 30_000);

  test("--json reports the files and the folder", () => {
    const out = fresh("out-2");
    const r = run(["an octopus", "--out", out, "--json"], { FAKE_DELIVER_TO: out });
    expect(r.code).toBe(0);
    const v = JSON.parse(r.out);
    expect(v.ok).toBe(true);
    expect(v.files).toEqual([path.join(out, "octopus.mp4")]);
    expect(v.folder).toBe(out);
    expect(v.timed_out).toBe(false);
  }, 30_000);

  test("a file already in the folder is not the delivery; nothing arriving ends in a timeout that says what to check", () => {
    const out = fresh("out-3");
    fs.writeFileSync(path.join(out, "old.mp4"), "from before");
    const r = run(["an octopus", "--out", out, "--timeout", "3"]);
    expect(r.code).toBe(1);
    expect(r.out.trim()).toBe("");
    expect(r.err).toContain("no file reached");
    expect(r.err).toContain("was the request sent");
    expect(openedUrl()).not.toBeNull();
  }, 30_000);

  test("a dispatched worker is refused before anything opens: nobody is at the browser", () => {
    const out = fresh("out-4");
    const r = run(["an octopus", "--out", out], { NIRVANA_DISPATCH_ROLE: "squad", FAKE_DELIVER_TO: out });
    expect(r.code).toBe(1);
    expect(r.err).toContain("nrv muse-app refused");
    expect(openedUrl()).toBeNull();
    expect(fs.readdirSync(out)).toEqual([]);
  }, 30_000);

  test("no request is a usage error", () => {
    const r = run([], {});
    expect(r.code).toBe(4);
    expect(r.err).toContain("Usage: nrv muse-app");
    expect(openedUrl()).toBeNull();
  }, 30_000);

  test("--detach prints a job id; nrv job wait hands back the files, and the request is kept nowhere", () => {
    const out = fresh("out-5");
    const started = run(["--detach", "a confidential octopus for the acquisition deck", "--out", out], { FAKE_DELIVER_TO: out });
    expect(started.code).toBe(0);
    const id = started.out.trim();
    expect(id).toMatch(/^job-\d{8}-\d{6}-[0-9a-f]{6}$/);
    expect(started.err).toContain("Press Send");
    const env = { ...process.env, NIRVANA_JOB_DB: JOBS_DB };
    const w = spawnSync("bun", [JOB, "wait", id, "--timeout", "60", "--json"], { encoding: "utf8", env, cwd: TMP });
    expect(w.status).toBe(0);
    const v = JSON.parse(w.stdout);
    expect(v.job.state).toBe("arrived");
    expect(v.result.files).toEqual([path.join(out, "octopus.mp4")]);
    expect(v.job.command[0]).toBe("muse-app");
    expect(v.job.command.join(" ")).not.toContain("acquisition");
    expect(fs.readdirSync(path.dirname(v.job.log_file)).filter((f) => f.endsWith(".request.md"))).toEqual([]);
    expect(fs.readFileSync(JOBS_DB).toString("latin1")).not.toContain("acquisition");
    const text = spawnSync("bun", [JOB, "status", id], { encoding: "utf8", env, cwd: TMP });
    expect(text.stdout).toContain(path.join(out, "octopus.mp4"));
  }, 30_000);
});

describe("waiting for the file", () => {
  test("a file still being written, or one a browser marks as partial, is not handed back", async () => {
    const out = fresh("out-6");
    const before = look(out);
    fs.writeFileSync(path.join(out, "clip.mp4.crdownload"), "partial");
    const grow = setInterval(() => fs.appendFileSync(path.join(out, "growing.mp4"), "x"), 20);
    const r = await waitForFiles(out, before, 400, { pollMs: 50, settleMs: 100 });
    clearInterval(grow);
    expect(r.files).toEqual([]);
    expect(r.timedOut).toBe(true);
  });

  test("files that arrive together are handed back together", async () => {
    const out = fresh("out-7");
    const before = look(out);
    fs.writeFileSync(path.join(out, "a.png"), "a");
    setTimeout(() => fs.writeFileSync(path.join(out, "b.png"), "b"), 60);
    const r = await waitForFiles(out, before, 3_000, { pollMs: 40, settleMs: 300 });
    expect(r.files).toEqual([path.join(out, "a.png"), path.join(out, "b.png")]);
    expect(r.timedOut).toBe(false);
  });
});
