// verify-deliverable-cli.test.ts — the flags mean what they say.
//
// Four ways the CLI answered FAIL over intact work, or PASS over the wrong
// files, without a word: `--outputs-root=/x` was dropped (exact-match flag
// lookup) and the argument vanished from the positionals too; a relative
// `--outputs-root` resolved against the shell's cwd, so the same command gave
// opposite verdicts from a directory and its subdirectory; the whole
// business's promises charged every step of a chain, with no way to name the
// seat; and a `deliverables.json` switched the declared `min_bytes` off while
// the report still printed the default as if it were in force.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnBudgetMs } from "../../harness/tests/helpers/test-budgets.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "verify-deliverable.ts");

function run(W: string, args: string[], cwd = W) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd, encoding: "utf8",
    env: { ...process.env, HARNESS_LOGS_DIR: join(W, ".nirvana", "logs", "harness"), BUSINESSES_DIR: join(W, "businesses") },
  });
  const text = `${r.stdout}`.trim();
  const report = text.startsWith("{") ? JSON.parse(text) : null;
  return { code: r.status, stderr: `${r.stderr}`, report };
}

/** A project root with a run, and a business whose two seats each promise one file. */
function scaffold(): { W: string; run: string } {
  const W = mkdtempSync(join(tmpdir(), "verify-cli-"));
  mkdirSync(join(W, ".nirvana"), { recursive: true });
  const run = join(W, "outputs", "proj");
  mkdirSync(join(run, "businesses", "acme"), { recursive: true });
  writeFileSync(join(run, "brief.md"), "# Brief\n\nDeliver both reports.\n", "utf8");
  const biz = join(W, "businesses", "acme");
  mkdirSync(join(biz, "employees"), { recursive: true });
  writeFileSync(join(biz, "business.yaml"), "name: acme\ndescription: fixture\n", "utf8");
  const seat = (name: string, file: string, minBytes: number) => writeFileSync(join(biz, "employees", `${name}.md`), [
    "---", `name: ${name}`, "acceptance:",
    `  - id: ${name}_delivers`, `    description: ${name} delivers its report`, `    path: ${file}`, `    min_bytes: ${minBytes}`,
    "---", `# ${name}`, "",
  ].join("\n"), "utf8");
  seat("seat-a", "seat-a.md", 200);
  seat("seat-b", "seat-b.md", 4000);
  return { W, run };
}
const content = (bytes: number) => "x".repeat(bytes) + "\n";

/** A business of three seats, each promising one file; `blocking` per seat. */
function threeSeats(blocking: Record<string, boolean> = {}): { W: string; run: string } {
  const { W, run } = scaffold();
  const biz = join(W, "businesses", "acme");
  writeFileSync(join(biz, "employees", "seat-c.md"), [
    "---", "name: seat-c", "acceptance:",
    "  - id: seat-c_delivers", "    description: seat-c delivers its quote", "    path: quote/quote.json",
    ...(blocking["seat-c"] === false ? ["    blocking: false"] : []),
    "---", "# seat-c", "",
  ].join("\n"), "utf8");
  return { W, run };
}

describe("verify-deliverable CLI", () => {
  const roots: string[] = [];
  afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

  test("--flag=value is the same flag, and an unknown flag is a usage error", () => {
    const { W, run: R } = scaffold(); roots.push(W);
    mkdirSync(join(R, "art"), { recursive: true });
    writeFileSync(join(R, "art", "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "art", "seat-b.md"), content(5000), "utf8");
    const spaced = run(W, ["proj", "acme", "--outputs-root", join(R, "art")]);
    const equals = run(W, ["proj", "acme", `--outputs-root=${join(R, "art")}`]);
    expect(spaced.report.status).toBe("PASS");
    expect(equals.report.status).toBe("PASS");
    expect(equals.report.found).toBe(spaced.report.found);
    const unknown = run(W, ["proj", "acme", "--outputs-dir", join(R, "art")]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("Unknown flag: --outputs-dir");
  }, spawnBudgetMs(3));

  test("a relative --outputs-root is relative to the run, not to the shell", () => {
    const { W, run: R } = scaffold(); roots.push(W);
    mkdirSync(join(R, "art"), { recursive: true });
    writeFileSync(join(R, "art", "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "art", "seat-b.md"), content(5000), "utf8");
    const out = run(W, ["proj", "acme", "--outputs-root", "art"]);
    expect(out.report.status).toBe("PASS");
    expect(out.report.found).toBe(2);
  }, spawnBudgetMs(1));

  test("one worker delivers the whole business: every seat's promise counts, and --employee is gone", () => {
    const { W, run: R } = scaffold(); roots.push(W);
    writeFileSync(join(R, "seat-a.md"), content(300), "utf8");
    const whole = run(W, ["proj", "acme"]);
    expect(whole.report.status).toBe("FAIL");
    expect(whole.report.expected).toBe(2);
    expect(whole.report.found).toBe(1);
    const seat = run(W, ["proj", "acme", "--employee", "seat-a"]);
    expect(seat.code).toBe(2);
    expect(seat.stderr).toContain("Unknown flag: --employee");
  }, spawnBudgetMs(2));

  test("only the seats that worked answer for their promises (participation.json)", () => {
    const { W, run: R } = threeSeats(); roots.push(W);
    writeFileSync(join(R, "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "seat-b.md"), content(5000), "utf8");
    writeFileSync(join(R, "businesses", "acme", "participation.json"), JSON.stringify({ seats: [{ seat: "seat-a", files: [] }, { seat: "seat-b", files: [] }] }), "utf8");
    const out = run(W, ["proj", "acme"]);
    expect(out.code).toBe(0);
    expect(out.report.status).toBe("PASS");
    expect(out.report.expected).toBe(2);
    expect(out.report.seats).toEqual(["seat-a", "seat-b"]);
  }, spawnBudgetMs(1));

  test("with no participation.json, the work phase's seats_played decides", () => {
    const { W, run: R } = threeSeats(); roots.push(W);
    writeFileSync(join(R, "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "_EVENTS.jsonl"), [
      JSON.stringify({ v: 1, type: "phase.finished", actor: { kind: "business", id: "acme" }, data: { phase: "work", ok: true, seats_played: ["seat-a"] } }),
      "",
    ].join("\n"), "utf8");
    const out = run(W, ["proj", "acme"]);
    expect(out.report.status).toBe("PASS");
    expect(out.report.expected).toBe(1);
    expect(out.report.seats).toEqual(["seat-a"]);
  }, spawnBudgetMs(1));

  test("a seat that worked and left its file missing still fails", () => {
    const { W, run: R } = threeSeats(); roots.push(W);
    writeFileSync(join(R, "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "businesses", "acme", "participation.json"), JSON.stringify({ seats: ["seat-a", "seat-c"] }), "utf8");
    const out = run(W, ["proj", "acme"]);
    expect(out.code).toBe(1);
    expect(out.report.missing).toHaveLength(1);
    expect(out.report.missing[0]).toEndWith(join("quote", "quote.json"));
  }, spawnBudgetMs(1));

  test("a missing path of a blocking: false criterion is a warning, never a failure", () => {
    const { W, run: R } = threeSeats({ "seat-c": false }); roots.push(W);
    writeFileSync(join(R, "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "seat-b.md"), content(5000), "utf8");
    const out = run(W, ["proj", "acme"]);
    expect(out.code).toBe(0);
    expect(out.report.status).toBe("PASS");
    expect(out.report.expected).toBe(2);
    expect(out.report.warnings).toHaveLength(1);
    expect(out.report.warnings[0]).toContain("quote.json missing (not blocking)");
  }, spawnBudgetMs(1));

  test("neither participation.json nor seats_played: every seat's promise counts", () => {
    const { W, run: R } = threeSeats(); roots.push(W);
    writeFileSync(join(R, "seat-a.md"), content(300), "utf8");
    writeFileSync(join(R, "seat-b.md"), content(5000), "utf8");
    const out = run(W, ["proj", "acme"]);
    expect(out.report.status).toBe("FAIL");
    expect(out.report.expected).toBe(3);
    expect(out.report.seats).toBeUndefined();
  }, spawnBudgetMs(1));

  test("the outcome scan counts the work, never the run's own state", () => {
    const W = mkdtempSync(join(tmpdir(), "verify-cli-scan-")); roots.push(W);
    mkdirSync(join(W, ".nirvana"), { recursive: true });
    const R = join(W, "outputs", "proj");
    mkdirSync(join(R, "art", "_work"), { recursive: true });
    writeFileSync(join(R, "brief.md"), "# Brief\n\nDeliver a report.\n", "utf8");
    writeFileSync(join(R, "art", "_SUMMARY.md"), content(300), "utf8");
    writeFileSync(join(R, "art", "_CLAIMS.json"), content(300), "utf8");
    writeFileSync(join(R, "art", "_STATUS.json"), content(300), "utf8");
    writeFileSync(join(R, "art", "_work", "PROGRESS.md"), content(300), "utf8");
    const onlyState = run(W, ["proj", "nobiz", "--outputs-root", join(R, "art")]);
    expect(onlyState.code).toBe(2);   // nothing but run state: indeterminate, not a PASS
    writeFileSync(join(R, "art", "relatorio.md"), content(300), "utf8");
    const withWork = run(W, ["proj", "nobiz", "--outputs-root", join(R, "art")]);
    expect(withWork.report.status).toBe("PASS");
    expect(withWork.report.expected).toBe(1);
  }, spawnBudgetMs(2));

  test("a declared min_bytes holds with a manifest too, and the report says which floor applied", () => {
    const { W, run: R } = scaffold(); roots.push(W);
    const b = join(R, "seat-b.md");
    writeFileSync(b, content(1404), "utf8");
    writeFileSync(join(R, "businesses", "acme", "deliverables.json"), JSON.stringify([b]), "utf8");
    const out = run(W, ["proj", "acme"]);
    expect(out.report.manifest_source).toMatch(/^manifest:/);
    expect(out.report.status).toBe("FAIL");
    expect(out.report.empty_or_stub).toHaveLength(1);
    expect(out.report.min_bytes_threshold).toBe(200);
    // Keys are canonical paths: a symlinked tmpdir (macOS) or an 8.3 short name (Windows) spells the same file two ways.
    expect(out.report.min_bytes_by_path[realpathSync.native(b)]).toBe(4000);
  }, spawnBudgetMs(1));
});
