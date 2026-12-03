import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { briefWithRevisions, readRevisions, recordRevision } from "../lib/owner-revisions.ts";

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-rev-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe("owner revisions reach the gate", () => {
  test("a run with no revision is judged on its brief as it was", () => {
    expect(briefWithRevisions("# Brief\n\nDo X.", readRevisions(tmp()))).toBe("# Brief\n\nDo X.");
  });

  test("every revision is kept, oldest first, and the newest is marked", () => {
    const dir = tmp();
    recordRevision(dir, "Replace the simple example with a three-business one.", new Date("2026-12-01T20:00:00Z"));
    recordRevision(dir, "Keep the voice; shorten the intro.", new Date("2026-12-01T21:00:00Z"));
    expect(readRevisions(dir)).toEqual(["Replace the simple example with a three-business one.", "Keep the voice; shorten the intro."]);
    const judged = briefWithRevisions("# Brief\n\nShow a simple job.\n", readRevisions(dir));
    expect(judged.startsWith("# Brief\n\nShow a simple job.\n\n## Owner revisions")).toBe(true);
    expect(judged).toContain("Each revision supersedes the brief");
    expect(judged.indexOf("### Revision 1\n\nReplace the simple example")).toBeLessThan(judged.indexOf("### Revision 2 (newest)\n\nKeep the voice"));
  });
});
