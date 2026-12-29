// The dependency folders a run made are removed when it ends; what was there before, what a link points to and
// the person's own app are kept (lib/dep-leftovers.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { keepScan, othersAtWork, recordRemoved, removedLine, removeNewDepFolders, restoreCommand, scanDepFolders, scanFile, takeScan } from "../lib/dep-leftovers.ts";
import { createJob, getJob, noteJob, openJobStore } from "../../_shared/lib/job-store.ts";
import { endJob } from "../lib/job-launch.ts";
import { removeDir } from "./helpers/temp-dirs.ts";

const roots: string[] = [];
const saved = { db: process.env.NIRVANA_JOB_DB, keep: process.env.NIRVANA_KEEP_RUN_DEPS };
afterEach(() => {
  for (const root of roots.splice(0)) removeDir(root);
  if (saved.db === undefined) delete process.env.NIRVANA_JOB_DB; else process.env.NIRVANA_JOB_DB = saved.db;
  if (saved.keep === undefined) delete process.env.NIRVANA_KEEP_RUN_DEPS; else process.env.NIRVANA_KEEP_RUN_DEPS = saved.keep;
});

function project(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-deps-")));
  roots.push(root);
  return root;
}

function make(file: string, content = "x"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Whether this file system keeps when a folder was made: without it, only the run's own folder is cleaned. */
function keepsBirth(root: string): boolean {
  const probe = path.join(root, ".birth-probe");
  fs.mkdirSync(probe);
  const born = fs.statSync(probe).birthtimeMs > 0;
  fs.rmdirSync(probe);
  return born;
}

describe("the dependency folders a run made", () => {
  test("a node_modules the run made in its own folder goes, and its account says how to get it back", async () => {
    const root = project();
    const own = path.join(root, "outputs", "run-1");
    fs.mkdirSync(own, { recursive: true });
    make(path.join(own, "_STATUS.json"), JSON.stringify({ state: "delivered" }));
    make(path.join(own, "_SUMMARY.md"), "# Summary\n");
    const before = scanDepFolders(root);
    // With no slack, the clock of the files (coarser than this one on Windows) must have moved on.
    await Bun.sleep(20);
    make(path.join(own, "site", "package.json"), "{}");
    make(path.join(own, "site", "package-lock.json"), "{}");
    make(path.join(own, "site", "node_modules", "left-pad", "index.js"), "module.exports = 1;");
    const removed = removeNewDepFolders(before, { own, othersAtWork: true, slackMs: 0 });
    expect(removed.map((item) => item.path)).toEqual([path.join(own, "site", "node_modules")]);
    expect(removed[0].bytes).toBeGreaterThan(0);
    expect(removed[0].restore).toBe(`cd ${JSON.stringify(path.join(own, "site"))} && npm ci`);
    expect(fs.existsSync(path.join(own, "site", "node_modules"))).toBeFalse();
    expect(fs.existsSync(path.join(own, "site", "package.json"))).toBeTrue();
    recordRemoved(own, removed);
    expect(JSON.parse(fs.readFileSync(path.join(own, "_STATUS.json"), "utf8"))).toMatchObject({ state: "delivered", removed_dependency_folders: [{ path: path.join(own, "site", "node_modules") }] });
    expect(removedLine(removed)).toContain("removed the dependency folder the run installed");
  });

  test("one that was there when the run started stays, also in the run's own folder", () => {
    const root = project();
    const own = path.join(root, "outputs", "run-1");
    make(path.join(own, "node_modules", "a.js"));
    make(path.join(root, "app", ".venv", "pyvenv.cfg"));
    const before = scanDepFolders(root);
    expect(before.folders).toEqual([path.join(root, "app", ".venv"), path.join(own, "node_modules")].sort());
    expect(removeNewDepFolders(before, { own, othersAtWork: false, slackMs: 0 })).toEqual([]);
    expect(fs.existsSync(path.join(own, "node_modules", "a.js"))).toBeTrue();
    expect(fs.existsSync(path.join(root, "app", ".venv", "pyvenv.cfg"))).toBeTrue();
  });

  test("a link is never followed: neither a link named node_modules nor a linked folder with one inside", () => {
    const root = project();
    const own = path.join(root, "outputs", "run-1");
    fs.mkdirSync(own, { recursive: true });
    const elsewhere = project();
    make(path.join(elsewhere, "real-deps", "keep.js"));
    make(path.join(elsewhere, "linked-app", "node_modules", "keep.js"));
    const before = scanDepFolders(root);
    const type = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(path.join(elsewhere, "real-deps"), path.join(own, "node_modules"), type);
    fs.symlinkSync(path.join(elsewhere, "linked-app"), path.join(own, "linked-app"), type);
    expect(scanDepFolders(root).folders).toEqual([]);
    expect(removeNewDepFolders(before, { own, othersAtWork: false, slackMs: 0 })).toEqual([]);
    expect(fs.existsSync(path.join(elsewhere, "real-deps", "keep.js"))).toBeTrue();
    expect(fs.existsSync(path.join(elsewhere, "linked-app", "node_modules", "keep.js"))).toBeTrue();
  });

  test("outside the run's folder: a project the run made is cleaned, the person's own app is kept", async () => {
    const root = project();
    const own = path.join(root, "outputs", "run-1");
    fs.mkdirSync(own, { recursive: true });
    make(path.join(root, "my-app", "package.json"), "{}");
    await Bun.sleep(20);
    const before = scanDepFolders(root);
    await Bun.sleep(20);
    make(path.join(root, "my-app", "node_modules", "a.js"));
    make(path.join(root, "made-by-run", "requirements.txt"), "requests\n");
    make(path.join(root, "made-by-run", ".venv", "pyvenv.cfg"));
    const removed = removeNewDepFolders(before, { own, othersAtWork: false, slackMs: 0 }).map((item) => item.path);
    expect(fs.existsSync(path.join(root, "my-app", "node_modules", "a.js"))).toBeTrue();
    if (keepsBirth(root)) {
      expect(removed).toEqual([path.join(root, "made-by-run", ".venv")]);
    } else {
      // Where the system keeps no date of birth, nothing outside the run's own folder can be told apart: kept.
      expect(removed).toEqual([]);
    }
  });

  test("with another job of the project at work, or NIRVANA_KEEP_RUN_DEPS=1, only the run's own folder or nothing is cleaned", async () => {
    const root = project();
    const own = path.join(root, "outputs", "run-1");
    fs.mkdirSync(own, { recursive: true });
    const before = scanDepFolders(root);
    await Bun.sleep(20);
    make(path.join(root, "made-by-someone", "node_modules", "a.js"));
    make(path.join(own, "node_modules", "a.js"));
    expect(removeNewDepFolders(before, { own, othersAtWork: true, slackMs: 0 }).map((item) => item.path)).toEqual([path.join(own, "node_modules")]);
    expect(fs.existsSync(path.join(root, "made-by-someone", "node_modules", "a.js"))).toBeTrue();
    make(path.join(own, "node_modules", "a.js"));
    process.env.NIRVANA_KEEP_RUN_DEPS = "1";
    expect(removeNewDepFolders(before, { own, othersAtWork: false, slackMs: 0 })).toEqual([]);
    expect(fs.existsSync(path.join(own, "node_modules", "a.js"))).toBeTrue();
  });

  test("how to get each back follows what sits beside it", () => {
    const root = project();
    const at = (name: string) => path.join(root, name);
    make(at("b/bun.lock"), ""); make(at("p/pnpm-lock.yaml"), ""); make(at("y/yarn.lock"), ""); make(at("n/package.json"), "{}");
    make(at("r/requirements.txt"), ""); make(at("t/pyproject.toml"), ""); make(at("u/uv.lock"), "");
    expect(restoreCommand(at("b/node_modules"))).toEndWith("&& bun install");
    expect(restoreCommand(at("p/node_modules"))).toEndWith("&& pnpm install");
    expect(restoreCommand(at("y/node_modules"))).toEndWith("&& yarn install");
    expect(restoreCommand(at("n/node_modules"))).toEndWith("&& npm install");
    expect(restoreCommand(at("r/.venv"))).toContain("install -r requirements.txt");
    expect(restoreCommand(at("t/venv"))).toContain("install -e .");
    expect(restoreCommand(at("u/.venv"))).toEndWith("&& uv sync");
  });
});

describe("a cancelled run", () => {
  test("nrv job cancel removes what the run made, from the look it kept at its start, once", async () => {
    const root = project();
    process.env.NIRVANA_JOB_DB = path.join(root, ".state", "jobs.sqlite");
    const own = path.join(root, "outputs", "run-1");
    fs.mkdirSync(own, { recursive: true });
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const db = openJobStore();
    try {
      const job = createJob(db, { command: ["dispatch", "--exec"], cwd: root, pid: child.pid! });
      noteJob(db, job.id, { outputs_dir: own });
      keepScan(job.id, scanDepFolders(root, Date.now() - 1_000));
      expect(fs.existsSync(scanFile(job.id))).toBeTrue();
      make(path.join(own, "node_modules", "a.js"));
      const r = endJob(db, getJob(db, job.id)!);
      expect(r.cancelled).toBeTrue();
      expect(fs.existsSync(path.join(own, "node_modules"))).toBeFalse();
      expect(fs.existsSync(scanFile(job.id))).toBeFalse();
      expect(takeScan(job.id)).toBeNull();
      expect(othersAtWork(db, job.id, null, root)).toBeFalse();
    } finally {
      db.close();
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }
  }, 30_000);
});
