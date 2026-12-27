// revision-files.test.ts — what a revision reads from disk: the files by path,
// what changed between two readings, and the note a revision that changed
// nothing leaves in the summary. No process, no model.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { accountWithRevisionNote, changedFiles, clearRevisionNote, deliverablePaths, fileLines, snapshotFiles } from "../lib/revision-files.ts";
import { accountIn, setAccount } from "../lib/worker-account.ts";
import { TEARDOWN_BUDGET_MS } from "./helpers/test-budgets.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-revision-files-"));
afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } }, TEARDOWN_BUDGET_MS);

let seq = 0;
/** A fresh folder holding `files` (name → content). */
function folder(files: Record<string, string | Buffer>): string {
  const dir = path.join(TMP, `case-${seq++}`);
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  return dir;
}

/** Moves a file's modification time, as a write a moment later does. */
const later = (file: string) => { const t = new Date(fs.statSync(file).mtimeMs + 5_000); fs.utimesSync(file, t, t); };

describe("what changed between two readings", () => {
  test("a file written, one added and one removed are changes; one left alone is not", () => {
    const dir = folder({ "a.md": "alpha", "b.md": "beta", "c.md": "gamma" });
    const before = snapshotFiles([dir]);
    later(path.join(dir, "a.md"));
    fs.writeFileSync(path.join(dir, "d.md"), "delta");
    fs.rmSync(path.join(dir, "c.md"));
    expect(changedFiles(before, snapshotFiles([dir]))).toEqual(["a.md", "c.md", "d.md"].map((n) => path.join(dir, n)));
  });

  test("installed dependencies, the engine's .nirvana, a skipped folder and what the system leaves are never read", () => {
    const dir = folder({ "site/index.html": "<p>x</p>", "site/node_modules/pkg/index.js": "x", ".nirvana/logs/a.jsonl": "{}", "run/session.json": "{}", ".DS_Store": "x" });
    const snap = snapshotFiles([dir], { skip: [path.join(dir, "run")] });
    expect([...snap.files.keys()]).toEqual([path.join(dir, "site", "index.html")]);
    expect(snap.complete).toBe(true);
  });

  test("a walk cut at its cap says it is incomplete", () => {
    const dir = folder({ "a.md": "a", "b.md": "b", "c.md": "c" });
    const snap = snapshotFiles([dir], { max: 2 });
    expect(snap.files.size).toBe(2);
    expect(snap.complete).toBe(false);
  });

  test("the deliverables among them: relative under the outputs root, run state left out, a work folder's file by absolute path", () => {
    const oroot = path.join(TMP, "outputs");
    const site = path.join(TMP, "site", "index.html");
    const files = [path.join(oroot, "note.md"), path.join(oroot, "art", "cover.png"), path.join(oroot, "_SUMMARY.md"), path.join(oroot, "_work", "plate.png"), site];
    expect(deliverablePaths(files, oroot)).toEqual(["note.md", "art/cover.png", site]);
  });
});

describe("the files a fresh session is told about", () => {
  test("by absolute path, type and size, deliverables before run state, never their content", () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("PIXELS ".repeat(20))]);
    const dir = folder({ "report.pdf": "%PDF-1.7 BODY", "_work/plate.png": png, "notes.md": "SECRET-CONTENT" });
    const lines = fileLines(snapshotFiles([dir]), dir);
    expect(lines).toEqual([
      `- ${path.join(dir, "notes.md")} (text/markdown, 14 bytes)`,
      `- ${path.join(dir, "report.pdf")} (application/pdf, 13 bytes)`,
      `- ${path.join(dir, "_work", "plate.png")} (image/png, ${png.length} bytes)`,
    ]);
    const text = lines.join("\n");
    for (const content of ["SECRET-CONTENT", "PIXELS", "%PDF", png.toString("base64").slice(0, 12)]) expect(text).not.toContain(content);
  });

  test("past the cap, the rest is counted, not listed", () => {
    const dir = folder({ "a.md": "a", "b.md": "b", "c.md": "c" });
    const lines = fileLines(snapshotFiles([dir]), dir, 2);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("- and 1 more file(s) in the same folders, not listed");
  });
});

describe("the note in the account", () => {
  const status = (summary: string) => JSON.stringify({ state: "delivered", summary });
  test("goes on top of what the account says, and the next revision takes it out", () => {
    const dir = folder({ "_STATUS.json": status("# Summary\n\nThe report.") });
    const noted = accountWithRevisionNote(dir, ["> **No change applied.**"]);
    expect(noted.startsWith("<!-- nrv:revision-note -->\n> **No change applied.**\n<!-- /nrv:revision-note -->")).toBe(true);
    expect(noted).toContain("# Summary\n\nThe report.");
    setAccount(dir, noted);
    // A second note replaces the first instead of stacking.
    setAccount(dir, accountWithRevisionNote(dir, ["> second"]));
    expect(accountIn(dir)!.match(/<!-- nrv:revision-note -->/g)).toHaveLength(1);
    clearRevisionNote(dir);
    expect(accountIn(dir)).toBe("# Summary\n\nThe report.");
  });

  test("is the whole account when there was none", () => {
    const dir = folder({});
    expect(accountWithRevisionNote(dir, ["> **No change applied.**"])).toContain("> **No change applied.**");
  });
});

