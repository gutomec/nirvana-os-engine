// steps-left-out.ts — a step of a squad's workflow that was not done is said,
// with its reason, in the account the person reads.
//
// The workflow is the author's method and the worker may do with less of it: a
// small request does not need twelve steps. What it may not do is leave one out
// in silence: whoever got the delivery took it that the whole method had run.
// The worker names each one with its reason; one whose files are nowhere and
// that it did not name is added here, with no reason given.
import * as fs from "node:fs";
import * as path from "node:path";

export const STEPS_HEADING = "## Steps left out";

/** Said under the workflow's table. */
export const STEPS_RULE = `You may leave a step out, never in silence. When a step was not done, or none of the files in its \`creates\` column exist at the end, your final answer ends with a \`${STEPS_HEADING}\` section: one line each, the step's id and why (or where its result is). With every step done there is no such section.`;

interface Step { id: string; creates: readonly string[] }

/** The body of the section, or null when the account has none. */
function sectionOf(account: string): string | null {
  const from = account.search(/^#{1,6}\s*Steps left out\s*:?\s*$/im);
  if (from < 0) return null;
  const rest = account.slice(from).replace(/^.*(\r?\n|$)/, "");
  const next = rest.search(/^#{1,6}\s/m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Names of files under `roots`, dependencies and caches aside. */
function namesUnder(roots: readonly string[]): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== ".git") walk(path.join(dir, e.name)); } else names.add(e.name.toLowerCase());
    }
  };
  for (const root of new Set(roots)) walk(root);
  return names;
}

/** A file by its own name: `report.md`, `out/report.md`. A slug, a folder or a pattern (`{slug}.md`, `*.png`) promises no name to look for. */
const FILE = /^[^{}<>*\[\]$]+\.[a-z0-9]{2,5}$/i;

/** The steps that left none of the files they promise and that the account does not name. */
export function silentSteps(steps: readonly Step[], account: string, roots: readonly string[]): string[] {
  const promised = steps.filter((s) => s.creates.length && s.creates.every((c) => FILE.test(c.trim())));
  if (!promised.length) return [];
  const names = namesUnder(roots);
  const said = sectionOf(account) ?? "";
  return promised.filter((s) => !s.creates.some((c) => names.has(path.basename(c.trim()).toLowerCase())) && !said.includes(s.id)).map((s) => s.id);
}

/** The account with every step left out in it, the unsaid ones too. */
export function withStepsLeftOut(account: string, steps: readonly Step[], roots: readonly string[]): { account: string; silent: string[] } {
  const silent = silentSteps(steps, account, roots);
  if (!silent.length) return { account, silent };
  const lines = silent.map((id) => `- \`${id}\`: no reason given; none of the files it makes is here.`).join("\n");
  const said = sectionOf(account);
  if (said === null) return { account: `${account.trimEnd()}\n\n${STEPS_HEADING}\n\n${lines}`, silent };
  const end = account.indexOf(said) + said.trimEnd().length;
  return { account: said.trim() ? `${account.slice(0, end)}\n${lines}${account.slice(end)}` : `${account.trimEnd()}\n\n${lines}`, silent };
}
