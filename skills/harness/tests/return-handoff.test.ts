// return-handoff.test.ts — the closing handoff names every delivered file by
// its absolute path, leaves run state out, and collapses a long list.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HANDOFF_FILE_CAP, returnHandoffLines } from "../lib/return-handoff.ts";

const roots: string[] = [];
function outputsRoot(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-handoff-")));
  roots.push(root);
  return root;
}
function write(root: string, rel: string, text = "x"): string {
  const file = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("returnHandoffLines", () => {
  test("lists only the deliverables, by absolute path, then the worker's account whole, the measures and the report", () => {
    const root = outputsRoot();
    const page = write(root, "site/index.html");
    write(root, "_work/PROGRESS.md");
    write(root, "_STATUS.json", JSON.stringify({ state: "delivered", summary: "# done\n\nThe site is in site/index.html." }));
    write(root, "_MEASURES.json", JSON.stringify({ measures: [{ name: "load", unit: "s", better: "lower", method: "timer", before: 4, after: 1, gain_from: "work" }] }));

    const lines = returnHandoffLines(root, "delivered", "20261113-site");
    expect(lines[0]).toBe("  Delivered files (1):");
    expect(lines[1]).toBe(`    ${page}`);
    expect(path.isAbsolute(lines[1].trim())).toBe(true);
    // The account is printed here: whoever reports opens no file for it.
    expect(lines).toContain("  Account of the work (the worker's final answer):");
    expect(lines).toContain("    # done");
    expect(lines).toContain("    The site is in site/index.html.");
    expect(lines).toContain("  Measures, checked by the engine:");
    expect(lines.some((line) => line.startsWith("    - load: 4 s → 1 s, 4.00x better"))).toBe(true);
    expect(lines.filter((line) => line.includes("_work") || line.includes("_STATUS.json") || line.includes("_SUMMARY"))).toEqual([]);
    expect(lines).toContain("  Report to the user now, in their language:");
    expect(lines.some((line) => line.includes('"Going live"'))).toBe(true);
    const decisions = lines.find((line) => line.includes('"Decisions made for you"'))!;
    expect(decisions).toContain('nrv revise 20261113-site "<change>"');
    expect(decisions).toContain("same worker in the same session");
    expect(lines[lines.length - 1]).toBe("    5. what is still open");
  });

  test("a person at a terminal gets the files from where they are and how to open one, with no orders for an agent", () => {
    const root = outputsRoot();
    write(root, "page.html");
    write(root, "_STATUS.json", JSON.stringify({ state: "delivered", summary: "The page is ready." }));
    const from = process.cwd();
    process.chdir(root);
    try {
      const lines = returnHandoffLines(root, "delivered", "20261227-page", null, "person");
      expect(lines[1]).toBe("    page.html");
      expect(lines).toContain("  What was done:");
      expect(lines).toContain("    The page is ready.");
      expect(lines[lines.length - 1]).toMatch(/^  Open it: .+ "page\.html"$/);
      expect(lines.join("\n")).not.toContain("Report to the user");
    } finally { process.chdir(from); }
  });

  test("a part of a larger work is not reported: its whole is judged first", () => {
    const root = outputsRoot();
    write(root, "page.html");
    const lines = returnHandoffLines(root, "delivered", "page", "20261218-brand").join("\n");
    expect(lines).toContain("nrv work judge 20261218-brand");
    expect(lines).not.toContain("Report to the user now");
    // Withheld, it is the part's own problem, said now.
    expect(returnHandoffLines(root, "withheld", "page", "20261218-brand").join("\n")).toContain("Report to the user now");
  });

  test("a relative outputs root is still printed absolute", () => {
    const root = outputsRoot();
    const file = write(root, "report.md");
    const lines = returnHandoffLines(path.relative(process.cwd(), root) || ".", "delivered_with_reservations");
    expect(lines[1].trim()).toBe(path.resolve(file));
  });

  test(`past ${HANDOFF_FILE_CAP} files the rest is a count and the folder`, () => {
    const root = outputsRoot();
    for (let i = 0; i < HANDOFF_FILE_CAP + 3; i++) write(root, `out/f${String(i).padStart(2, "0")}.txt`);
    const lines = returnHandoffLines(root, "delivered");
    expect(lines[0]).toBe(`  Delivered files (${HANDOFF_FILE_CAP + 3}):`);
    expect(lines.filter((line) => line.endsWith(".txt")).length).toBe(HANDOFF_FILE_CAP);
    expect(lines).toContain(`    +3 more under ${root}`);
    expect(lines).toContain("  Account of the work: the worker gave none; read the files.");
  });

  test("a withheld run says the files are on disk and not delivered", () => {
    const root = outputsRoot();
    write(root, "report.md");
    const lines = returnHandoffLines(root, "withheld");
    expect(lines[0]).toBe("  Files on disk, NOT delivered (1):");
    expect(lines.some((line) => line.includes("withheld and why"))).toBe(true);
  });

  test("nothing is printed for a run that delivered nothing to report", () => {
    const root = outputsRoot();
    write(root, "report.md");
    for (const state of ["stopped", "quota_wait", "indeterminate", "failed"]) expect(returnHandoffLines(root, state)).toEqual([]);
  });
});
