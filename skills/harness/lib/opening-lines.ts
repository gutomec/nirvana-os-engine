/**
 * What a dispatch says before anything is spent: where the files will land and
 * how the work will be done. An agent reads the settings by their names; a
 * person at a terminal reads two sentences.
 */
import * as os from "node:os";
import * as path from "node:path";

export interface Opening {
  /** The declared Nirvana project, or null outside one. */
  project: string | null;
  outputs: string;
  profile: string;
  /** The effort set, or inherited from the calling session; null when the runtime uses its own. */
  effort: string | null;
  /** The runtime whose session the effort comes from, when it was inherited. */
  inheritedFrom?: string | null;
  /** Correction rounds the gate may run, and how many more serious findings get. */
  rounds: number;
  extraRounds: number;
  visualChecks: boolean;
}

const fromHome = (dir: string, home: string): string => {
  const rel = path.relative(home, dir);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join("~", rel) : dir;
};

export function openingLines(opening: Opening, reader: "agent" | "person", home = os.homedir()): string[] {
  const { project, outputs, profile, effort, inheritedFrom, rounds, extraRounds, visualChecks } = opening;
  if (reader === "agent") {
    const thinks = !effort ? "the runtime's own" : inheritedFrom ? `${effort} on ${inheritedFrom}, the calling session's; the runtime's own elsewhere` : effort;
    return [
      project
        ? `  project: ${project} · outputs under ${outputs}`
        : `  no Nirvana project here (no .nirvana/project.yaml; \`nrv init\` makes one) · outputs under ${outputs}`,
      `  profile: ${profile} · effort: ${thinks} · gate corrections: ${rounds}${rounds > 0 ? ` (+${extraRounds} for serious findings)` : ""} · visual checks: ${visualChecks ? "on" : "off"}`,
    ];
  }
  const returns = rounds > 0
    ? `if the final check finds a problem, the work goes back ${rounds === 1 ? "once" : `up to ${rounds} times`}`
    : "the work never goes back for corrections";
  return [
    `  The files go to ${fromHome(outputs, home)}.${project ? "" : " This folder is not a Nirvana project; `nrv init` makes it one."}`,
    `  ${effort ? `It works at ${effort} effort` : "It works at the AI program's own effort"}; ${returns}.`,
  ];
}
