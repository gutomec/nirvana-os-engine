// clone-gaps.ts — the demands the clone library had no good clone for.
//
// A seat or a team member with no clone searches the library for its part of
// the request; when nothing passes the score gate it writes a minimal card for
// that work and uses it (business-solo.ts, team.ts). The card stays in the run:
// it never enters the library on its own. Each creation is one line here, so a
// demand that keeps coming back can become a real clone later.

import * as fs from "node:fs";
import * as path from "node:path";
import { nirvanaHome } from "./deps-home.ts";

export interface CloneGap {
  ts: string;
  /** Where the card was made: a business seat or a team member. */
  source: "business" | "team";
  /** `<business>/<seat>` or `<team>/<member>`. */
  seat: string;
  /** The seat's part of the request, as it was searched. */
  demand: string;
  /** The card the seat wrote for this work. */
  card: string;
  slug?: string;
  project_id?: string;
}

/** `~/.nirvana/state/clone-gaps.jsonl`; `NIRVANA_CLONE_GAPS` points it elsewhere. */
export function cloneGapsFile(): string {
  return process.env.NIRVANA_CLONE_GAPS || path.join(nirvanaHome(), "state", "clone-gaps.jsonl");
}

/** Append one gap. Best effort: a log that cannot be written never fails a run. */
export function recordCloneGap(gap: Omit<CloneGap, "ts"> & { ts?: string }, file = cloneGapsFile()): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = { ...gap, ts: gap.ts ?? new Date().toISOString(), demand: gap.demand.replace(/\s+/g, " ").trim().slice(0, 600) };
    fs.appendFileSync(file, JSON.stringify(line) + "\n", "utf8");
    return true;
  } catch { return false; }
}

export function readCloneGaps(file = cloneGapsFile()): CloneGap[] {
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out: CloneGap[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line is skipped */ }
  }
  return out;
}
