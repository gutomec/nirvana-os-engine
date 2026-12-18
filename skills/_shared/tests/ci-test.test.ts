// ci-test.test.ts — the CI's test step retries a failed file once, and only a
// failure it can place in a file.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canRetry, failedFiles, retryArgs, summaryFailCount } from "../../../scripts/ci-test.ts";

const SCRIPT = path.resolve(import.meta.dir, "..", "..", "..", "scripts", "ci-test.ts");

describe("reading a run", () => {
  test("the report names each file with a failure, with either separator", () => {
    const xml = `<testsuites>
      <testsuite name="skills\\a.test.ts" file="skills\\a.test.ts" tests="2" failures="1">
      <testsuite name="skills/b.test.ts" file="skills/b.test.ts" tests="3" failures="0">
      <testsuite name="skills/c.test.ts" file="skills/c.test.ts" tests="1" failures="2">
      <testsuite name="skills/c.test.ts" file="skills/c.test.ts" tests="1" failures="1">
    </testsuites>`;
    expect(failedFiles(xml)).toEqual({ files: ["skills/a.test.ts", "skills/c.test.ts"], failures: 4 });
  });

  test("the summary's fail count is the last one printed", () => {
    expect(summaryFailCount(" 4 pass\n 2 fail\n")).toBe(2);
    expect(summaryFailCount("(fail) x 1 fail inside a name\n 0 pass\n 3 fail\n")).toBe(3);
    expect(summaryFailCount("nothing here")).toBeUndefined();
  });

  test("a retry needs every counted failure placed in a file; the report may count one twice", () => {
    expect(canRetry(["a.test.ts"], 2, 1)).toBe(true);
    expect(canRetry(["a.test.ts"], 1, 1)).toBe(true);
    expect(canRetry(["a.test.ts"], 1, 2)).toBe(false);
    expect(canRetry([], 0, 1)).toBe(false);
    expect(canRetry(["a.test.ts"], 1, undefined)).toBe(false);
  });

  test("the second run keeps the options and drops the shard and the timings", () => {
    expect(retryArgs(["skills", "--timeout=30000", "--shard=2/3", "--timings=t.json"], ["skills/a.test.ts"]))
      .toEqual(["--timeout=30000", "./skills/a.test.ts"]);
  });
});

describe("the step", () => {
  const run = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-ci-test-"));
    try {
      for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
      const r = spawnSync(process.execPath, [SCRIPT, "."], { cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: path.join(dir, "summary.md") } });
      const summary = fs.existsSync(path.join(dir, "summary.md")) ? fs.readFileSync(path.join(dir, "summary.md"), "utf8") : "";
      return { status: r.status, out: r.stdout + r.stderr, summary };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const HEAD = `import { test, expect } from "bun:test";\nimport { existsSync, writeFileSync } from "node:fs";\n`;

  test("a file that fails once and then passes turns the step green and is named as unstable", () => {
    const r = run({
      "flaky.test.ts": `${HEAD}const mark = import.meta.dir + "/.ran";\ntest("t", () => { const first = !existsSync(mark); writeFileSync(mark, "x"); expect(first).toBe(false); });\n`,
      "good.test.ts": `${HEAD}test("g", () => expect(1).toBe(1));\n`,
    });
    expect(r.status).toBe(0);
    expect(r.out).toContain("::warning title=Unstable test::flaky.test.ts");
    expect(r.summary).toContain("`flaky.test.ts`");
  }, 30_000);

  test("a file that fails twice fails the step", () => {
    const r = run({ "bad.test.ts": `${HEAD}test("b", () => expect(1).toBe(2));\n` });
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("the failure is real");
    expect(r.summary).toBe("");
  }, 30_000);

  test("a file that cannot load fails the step, retried only where the report names it", () => {
    const r = run({
      "load.test.ts": `throw new Error("cannot load");\n`,
      "bad.test.ts": `${HEAD}test("b", () => expect(1).toBe(2));\n`,
    });
    expect(r.status).not.toBe(0);
    expect(r.summary).toBe("");
    // Bun 1.5 names the file in its report, and 1.4 left it out: named, it has its second run like any other.
    if (r.out.includes("second run of")) expect(r.out).toMatch(/second run of 2 file\(s\)[^]*load\.test\.ts[^]*the failure is real/);
    else expect(r.out).toContain("not retrying what cannot be named");
  }, 30_000);
});
