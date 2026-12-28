// return-handoff.ts — the closing handoff a dispatch prints for the orchestrator.
//
// The orchestrating agent reads the end of `nrv dispatch` / `nrv revise` and
// reports to the user from it. Without the files named by their full paths the
// report came back as a localhost URL and the user had to ask where the work
// was, so the engine names every delivered file itself and says what the
// report must carry.

import * as fs from "node:fs";
import * as path from "node:path";
import { deliverableFiles } from "./solo-review.ts";
import { accountIn, pendingAccount } from "./worker-account.ts";
import { measureLine, readMeasures } from "./measures.ts";

/** Files listed one by one; past this the rest is a count and the folder. */
export const HANDOFF_FILE_CAP = 25;

const HANDOFF_STATES: ReadonlySet<string> = new Set(["delivered", "delivered_with_reservations", "withheld"]);

/** The lines to print after a delivery was judged: every deliverable by its
 *  absolute path, the summary's path, and what the orchestrator reports to the
 *  user (`projectId` names the run in the revise command). Empty for a state
 *  that delivered nothing to report (stopped, waiting on quota, indeterminate,
 *  failed). With `partOf`, the run did one part of a larger work: the report
 *  waits for the judgment of the whole. `reader` is who reads the end: an agent,
 *  or a person at a terminal, who gets the files as seen from their folder and
 *  how to open the first, and no instruction on what to report. */
export function returnHandoffLines(outputsRoot: string, state: string, projectId = "<project>", partOf: string | null = null, reader: "agent" | "person" = "agent"): string[] {
  if (!HANDOFF_STATES.has(state)) return [];
  const root = path.resolve(outputsRoot);
  const files = deliverableFiles(root).sort().map((rel) => path.join(root, ...rel.split("/")));
  const withheld = state === "withheld";
  const lines: string[] = [];
  lines.push(withheld ? `  Files on disk, NOT delivered (${files.length}):` : `  Delivered files (${files.length}):`);
  const shown = (file: string): string => {
    if (reader === "agent") return file;
    const near = path.relative(process.cwd(), file);
    return near && !near.startsWith("..") && !path.isAbsolute(near) ? near : file;
  };
  for (const file of files.slice(0, HANDOFF_FILE_CAP)) lines.push(`    ${shown(file)}`);
  if (files.length > HANDOFF_FILE_CAP) lines.push(`    +${files.length - HANDOFF_FILE_CAP} more under ${root}`);
  // The worker's account goes here whole: whoever reports reads it from this output, with no file to open.
  const account = pendingAccount(root) ?? accountIn(root);
  if (account) {
    lines.push(reader === "person" ? "  What was done:" : "  Account of the work (the worker's final answer):");
    for (const line of account.split("\n")) lines.push(line.trim() ? `    ${line}` : "");
  } else lines.push("  Account of the work: the worker gave none; read the files.");
  const measured = readMeasures(root);
  if (measured?.measures.length) {
    lines.push("  Measures, checked by the engine:");
    for (const m of measured.measures) lines.push(`    - ${measureLine(m)}`);
  }
  lines.push("");
  if (partOf && !withheld) {
    lines.push(`  This is one part of ${partOf}, and nobody has judged it yet. When every part has ended (nrv work status ${partOf}):`);
    lines.push(`    nrv work judge ${partOf}`);
    lines.push("  It judges all the parts together, once, and sends each problem to the session that made it. Report the whole work to the user after it, never a part as finished work.");
    return lines;
  }
  if (reader === "person") {
    if (files.length) lines.push(`  Open it: ${process.platform === "win32" ? 'start ""' : process.platform === "darwin" ? "open" : "xdg-open"} "${shown(files[0])}"`);
    return lines;
  }
  lines.push("  Report to the user now, in their language:");
  lines.push(withheld
    ? "    1. that the delivery was withheld and why (_STATUS.json, _GATE-FINDINGS.md), and what was done (from the account above)"
    : "    1. what was done (from the account above)");
  lines.push(`    2. each ${withheld ? "file on disk" : "delivered file"} by its full path, and how to open it`);
  lines.push('    3. the "Going live" steps of the account, when it has them: what the user must do, and what you need from them to do it for them');
  lines.push(`    4. the decisions made for them and why (from "Decisions made for you" in the account); a different choice is nrv revise ${projectId} "<change>", which goes back to the same worker in the same session`);
  lines.push("    5. what is still open");
  return lines;
}
