// tidy.test.ts — `nrv tidy` removes only the engine's own copies and caches past their age, keeps the
// newest copy of each thing, never touches the deliverables, the models, the logs or the library, and never
// follows a link out of the engine's home. Hermetic: a temp NIRVANA_HOME; the real script.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { insideHome, tidy, tidyPlan } from "../scripts/tidy.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SCRIPT = path.resolve(import.meta.dir, "..", "scripts", "tidy.ts");
const DAY = 24 * 60 * 60 * 1000;
const roots: string[] = [];
afterEach(() => {
  while (roots.length) removeDir(roots.pop()!);
});

/** A file (or a folder holding one) with its age in days. */
function put(file: string, days: number, folder = false): string {
  const target = folder ? path.join(file, "inside.txt") : file;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "x".repeat(1000));
  const when = new Date(Date.now() - days * DAY);
  fs.utimesSync(target, when, when);
  if (folder) fs.utimesSync(file, when, when);
  return file;
}

function engineHome() {
  const root = makeTempRoot("nrv-tidy-");
  roots.push(root);
  const base = path.join(root, "home");
  const home = path.join(base, ".nirvana");
  const outside = put(path.join(root, "outside", "precious.txt"), 400);
  const old = {
    tarball: put(path.join(home, "backups", "library-dirty-pre-genesis.tgz"), 90),
    state: put(path.join(home, "backups", "state.db.pre-test-cleanup-2026-09-30"), 85),
    packOld: put(path.join(home, "backups", "packs", "genesis-circle", "2026-09-10T02-47-19-687Z"), 100, true),
    verifyOld: put(path.join(home, "verify-backups", "business", "acme.20260901-000000"), 100, true),
    trashed: put(path.join(home, "trash", "codex-smoke-2026-07-28T07-52-59"), 150, true),
    bak: put(path.join(home, "skills.bak-0.15.6-202611242118"), 40, true),
    backupOld: put(path.join(home, "skills-backup-2026-11-22T03-29-16"), 40, true),
    denseOld: put(path.join(home, "cache", "dense-aaaa.json"), 60),
    pages: put(path.join(home, "cache", "agent-browser", "run-old"), 45, true),
  };
  const kept = {
    recent: put(path.join(home, "backups", "squads-tasks-pre-deprescribe.tgz"), 5),
    packNewest: put(path.join(home, "backups", "packs", "genesis-circle", "2026-09-25T17-48-15-777Z"), 90, true),
    memoryOnly: put(path.join(home, "backups", "hermes", "auditor", "MEMORY.2026-11-28T20-37-00-440Z.md"), 60),
    verifyNewest: put(path.join(home, "verify-backups", "business", "acme.20260920-000000"), 95, true),
    backupNewest: put(path.join(home, "skills-backup-2026-12-22T03-29-16"), 34, true),
    pagesNow: put(path.join(home, "cache", "agent-browser", "run-now"), 2, true),
    denseNewest: put(path.join(home, "cache", "dense-bbbb.json"), 45),
    outputs: put(path.join(home, "outputs", "20261014-polymath-press"), 300, true),
    whisper: put(path.join(home, "cache", "whisper", "ggml-large.bin"), 300),
    logs: put(path.join(home, "logs", "gate.log"), 300),
    skills: put(path.join(home, "skills", "harness"), 300, true),
    ledger: put(path.join(home, "run-ledger.sqlite"), 300),
  };
  // A link in the trash that points out of the engine's home: removed as a link, its target untouched.
  const link = path.join(home, "trash", "link-out");
  fs.symlinkSync(path.dirname(outside), link);
  const when = new Date(Date.now() - 200 * DAY);
  fs.lutimesSync(link, when, when);
  return { base, home, old, kept, outside, link };
}

describe("nrv tidy", () => {
  test("lists only the engine's own copies and caches past the age, the newest of each kept", () => {
    const { home, old, kept } = engineHome();
    const listed = tidyPlan(home, 30).map(item => item.path);
    const missing = Object.entries(old).filter(([, file]) => !listed.includes(file)).map(([name]) => name);
    expect(missing).toEqual([]);
    const taken = Object.entries(kept).filter(([, file]) => listed.includes(file)).map(([name]) => name);
    expect(taken).toEqual([]);
    const kinds = new Set(tidyPlan(home, 30).map(item => item.kind));
    expect([...kinds].sort()).toEqual(["backups", "browser-files", "search-cache", "skills-copies", "trash", "verify-backups"]);
  });

  test("a dry run removes nothing; the real one removes what it listed and leaves the rest", () => {
    const { home, old, kept, outside, link } = engineHome();
    const dry = tidy(home, 30, true);
    expect(dry.items.length).toBeGreaterThan(0);
    for (const file of Object.values(old)) expect(fs.existsSync(file)).toBe(true);
    const done = tidy(home, 30, false);
    expect(done.failed).toEqual([]);
    expect(done.bytes).toBe(dry.bytes);
    for (const file of Object.values(old)) expect(fs.existsSync(file)).toBe(false);
    for (const file of Object.values(kept)) expect(fs.existsSync(file)).toBe(true);
    // The link went; what it pointed to is still there.
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toHaveLength(1000);
  });

  test("a path outside the engine's home is refused, the home itself included", () => {
    expect(insideHome("/h/.nirvana", "/h/.nirvana/trash/x")).toBe(true);
    expect(insideHome("/h/.nirvana", "/h/.nirvana")).toBe(false);
    expect(insideHome("/h/.nirvana", "/h/.nirvana/../outputs")).toBe(false);
    expect(insideHome("/h/.nirvana", "/h/other")).toBe(false);
  });

  test("the command: JSON for the app, a whole number of days or a refusal", () => {
    const { base, old } = engineHome();
    const env = { ...process.env, NIRVANA_HOME: base, HOME: base };
    const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8", timeout: spawnBudgetMs(20_000) });
    const dry = run("--dry-run", "--format=json");
    expect(dry.status).toBe(0);
    const report = JSON.parse(dry.stdout);
    expect(report.dryRun).toBe(true);
    expect(report.items.map((item: { path: string }) => item.path)).toContain(old.tarball);
    expect(fs.existsSync(old.tarball)).toBe(true);
    expect(run("--days", "soon").status).toBe(2);
    // Past 1000 days nothing here is old enough.
    expect(JSON.parse(run("--days=1000", "--format=json").stdout).items).toEqual([]);
    const done = run("--format=json");
    expect(done.status).toBe(0);
    expect(fs.existsSync(old.tarball)).toBe(false);
  });

  test("after an update: nothing when updates.tidy is false, otherwise the 30-day tidy and one line", () => {
    const { base, home, old, kept } = engineHome();
    const env: Record<string, string | undefined> = { ...process.env, NIRVANA_HOME: base, HOME: base };
    delete env.NIRVANA_TIDY_AFTER_UPDATE;
    const run = (extra: Record<string, string> = {}) =>
      spawnSync(process.execPath, [SCRIPT, "--after-update"], { env: { ...env, ...extra }, encoding: "utf8", timeout: spawnBudgetMs(20_000) });
    fs.writeFileSync(path.join(home, "config.yaml"), "updates:\n  tidy: false\n");
    const off = run();
    expect(off.status).toBe(0);
    expect(off.stdout).toBe("");
    expect(fs.existsSync(old.tarball)).toBe(true);
    expect(run({ NIRVANA_TIDY_AFTER_UPDATE: "0" }).stdout).toBe("");
    fs.rmSync(path.join(home, "config.yaml"));
    const on = run();
    expect(on.status).toBe(0);
    expect(on.stdout).toContain("freed");
    expect(on.stdout.trim().split("\n")).toHaveLength(1);
    for (const file of Object.values(old)) expect(fs.existsSync(file)).toBe(false);
    for (const file of Object.values(kept)) expect(fs.existsSync(file)).toBe(true);
    expect(run().stdout).toBe("");
  });
});
