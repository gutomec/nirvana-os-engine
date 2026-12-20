// owner-revisions.ts — the owner's revisions, kept beside the run and read by the gate.
//
// A revision changes what the owner wants. The gate used to judge the revised
// work against the ORIGINAL brief only, so a revision that contradicted it
// ("replace the simple example with a three-business one") was graded as a
// regression and the correcting worker was told to undo it. Each revision is
// now appended to `revisions.md` in the run's folder, and the gate reads the
// brief followed by every revision, newest last, each one superseding the brief
// and the older revisions wherever they conflict.

import * as fs from "node:fs";
import * as path from "node:path";

export const REVISIONS_FILE = "revisions.md";

/** How the entry that says the owner went back to an earlier version begins: it undoes requests and asks for nothing new. */
export const WENT_BACK = "Back to an earlier version.";

/** Records that the owner went back to the delivery as it was at `at`, before the change `undone` and what followed it. */
export function recordWentBack(runDir: string, at: string, undone: string, now: Date = new Date()): void {
  recordRevision(runDir, `${WENT_BACK} The owner put the delivery back as it was on ${at}, before this request: "${undone}". That request and every later one above no longer stand; the files as they are now are what the owner wants.`, now);
}

/** Appends one revision (with its time) to `<runDir>/revisions.md`. */
export function recordRevision(runDir: string, change: string, at: Date = new Date()): void {
  fs.mkdirSync(runDir, { recursive: true });
  fs.appendFileSync(path.join(runDir, REVISIONS_FILE), `### ${at.toISOString()}\n\n${change.trim()}\n\n`, "utf8");
}

/** Every revision recorded for the run, oldest first; empty when none. */
export function readRevisions(runDir: string): string[] {
  let text = "";
  try { text = fs.readFileSync(path.join(runDir, REVISIONS_FILE), "utf8"); } catch { return []; }
  return text.split(/^### .+$/m).map((s) => s.trim()).filter(Boolean);
}

/** The brief the gate judges: the original, then the owner's revisions. */
export function briefWithRevisions(brief: string, revisions: string[]): string {
  if (!revisions.length) return brief;
  const items = revisions.map((r, i) => `### Revision ${i + 1}${i === revisions.length - 1 ? " (newest)" : ""}\n\n${r}`).join("\n\n");
  return `${brief.trimEnd()}\n\n## Owner revisions\n\nThe owner asked for these changes after the first delivery. Each revision supersedes the brief, and a newer revision supersedes an older one, wherever they conflict. Judge the work against the brief as revised: a part of the brief a revision replaced is no longer a requirement.\n\n${items}\n`;
}
