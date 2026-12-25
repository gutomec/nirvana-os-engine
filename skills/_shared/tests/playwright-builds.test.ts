// playwright-builds.test.ts — the browser builds no installation needs leave the engine's cache;
// the newest of each kind, and every one an installation in `.links` names, stay.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { neededBuilds, pruneBrowserBuilds } from "../lib/playwright-builds.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-playwright-builds-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** A cache as Playwright leaves it, with an installation that uses some of its builds. */
function cache(uses: unknown): string {
  const dir = fs.mkdtempSync(path.join(ROOT, "cache-"));
  for (const build of ["chromium-1194", "chromium-1243", "chromium-1248", "chromium_headless_shell-1243", "chromium_headless_shell-1248", "ffmpeg-1011", "ffmpeg-1013", "firefox-1495", "firefox-1543", "webkit-2215", "webkit-2370", "b", "daemon"]) {
    fs.mkdirSync(path.join(dir, build));
    fs.writeFileSync(path.join(dir, build, "INSTALLATION_COMPLETE"), "x".repeat(1000));
  }
  fs.writeFileSync(path.join(dir, "cli-update-check.json"), "{}");
  const pkg = fs.mkdtempSync(path.join(ROOT, "pkg-"));
  fs.writeFileSync(path.join(pkg, "browsers.json"), typeof uses === "string" ? uses : JSON.stringify(uses));
  fs.mkdirSync(path.join(dir, ".links"));
  fs.writeFileSync(path.join(dir, ".links", "a115e4a0d0c2f2d4"), pkg);
  // An installation that was removed since: it needs nothing.
  fs.writeFileSync(path.join(dir, ".links", "d3887433b91173c6"), path.join(ROOT, "gone", "playwright-core"));
  return dir;
}

const USES = {
  browsers: [
    { name: "chromium", revision: "1243" },
    { name: "chromium-headless-shell", revision: "1243" },
    { name: "ffmpeg", revision: "1013", revisionOverrides: { mac12: "1011" } },
    { name: "webkit", revision: "2412", revisionOverrides: { "mac14-arm64": "2215" } },
  ],
};

describe("the browser builds of the engine's cache", () => {
  test("an old build no installation names goes; the newest of each kind and every one named stay", () => {
    const dir = cache(USES);
    const pruned = pruneBrowserBuilds(dir);
    expect(pruned).toEqual({ removed: ["chromium-1194", "firefox-1495"], bytes: 2000 });
    expect(fs.readdirSync(dir).sort()).toEqual([".links", "b", "chromium-1243", "chromium-1248", "chromium_headless_shell-1243", "chromium_headless_shell-1248", "cli-update-check.json", "daemon", "ffmpeg-1011", "ffmpeg-1013", "firefox-1543", "webkit-2215", "webkit-2370"]);
    // Nothing more goes the next time.
    expect(pruneBrowserBuilds(dir)).toEqual({ removed: [], bytes: 0 });
  });

  test("the builds an installation uses, by folder name, its revisions for other systems included", () => {
    expect([...neededBuilds(cache(USES))!].sort()).toEqual(["chromium-1243", "chromium_headless_shell-1243", "ffmpeg-1011", "ffmpeg-1013", "webkit-2215", "webkit-2412"]);
  });

  test("an installation whose list cannot be read removes nothing", () => {
    const dir = cache("{ not json");
    expect(neededBuilds(dir)).toBeNull();
    expect(pruneBrowserBuilds(dir)).toEqual({ removed: [], bytes: 0 });
    expect(fs.existsSync(path.join(dir, "chromium-1194"))).toBe(true);
  });

  test("a cache that is not there removes nothing and does not throw", () => {
    expect(pruneBrowserBuilds(path.join(ROOT, "no-cache"))).toEqual({ removed: [], bytes: 0 });
  });
});
