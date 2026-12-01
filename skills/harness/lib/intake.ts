// intake.ts — the questions a squad or business declares for its user.
//
// A worker never asks (AUTONOMOUS_DIRECTIVE). The orchestrator may, before it
// dispatches, and these are the questions worth its one round: a capability
// input that declares `ask` (Squad Protocol §22.12), or an entry of a
// business's `intake:` (Business Protocol §6.14). `nrv intake` prints them;
// dispatch writes the answers into the brief under `## Intake`, one
// `name: value` line each, and fills a required question nobody answered with
// its `default`.
import * as fs from "node:fs";
import * as path from "node:path";

export type IntakeOption = { value: string; label: string };
export interface IntakeQuestion {
  name: string;
  ask: string;
  options: IntakeOption[];
  default: string | null;
  required: boolean;
  /** The capability that declares it; null for a business question. */
  capability: string | null;
}

const NAME = /^[a-z][a-z0-9_]*$/;

function readYaml(file: string): any {
  try { return Bun.YAML.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function toQuestion(raw: any, capability: string | null): IntakeQuestion | null {
  if (!raw || typeof raw !== "object" || typeof raw.name !== "string" || typeof raw.ask !== "string" || !raw.ask.trim()) return null;
  const options: IntakeOption[] = Array.isArray(raw.options)
    ? raw.options.flatMap((o: any) => typeof o === "string" ? [{ value: o, label: o }]
      : o && typeof o === "object" && o.value != null ? [{ value: String(o.value), label: String(o.label ?? o.value) }] : [])
    : [];
  return {
    name: raw.name, ask: raw.ask.trim(), options,
    default: raw.default === undefined || raw.default === null ? null : String(raw.default),
    required: raw.required !== false, capability,
  };
}

/** The intake questions of a squad: those of `capabilityId` when it names a
 *  declared capability, else every capability's, first declaration of a name wins. */
export function squadIntake(squadDir: string, capabilityId?: string | null): IntakeQuestion[] {
  const declared = readYaml(path.join(squadDir, "squad.yaml"))?.capabilities;
  const caps: any[] = Array.isArray(declared) ? declared : [];
  const named = capabilityId ? caps.filter((c) => c?.id === capabilityId) : [];
  const out: IntakeQuestion[] = [];
  for (const cap of named.length ? named : caps) {
    for (const input of Array.isArray(cap?.inputs) ? cap.inputs : []) {
      const q = toQuestion(input, typeof cap.id === "string" ? cap.id : null);
      if (q && !out.some((o) => o.name === q.name)) out.push(q);
    }
  }
  return out;
}

/** The intake questions of a business (`intake:` in business.yaml). */
export function businessIntake(bizDir: string): IntakeQuestion[] {
  const list = readYaml(path.join(bizDir, "business.yaml"))?.intake;
  return Array.isArray(list) ? list.map((q) => toQuestion(q, null)).filter((q): q is IntakeQuestion => !!q) : [];
}

/** The `--intake name=value` answers of a command line, repeatable, both
 *  `--intake x=y` and `--intake=x=y`. */
export function intakeFlags(argv: string[]): { answers: Record<string, string>; errors: string[] } {
  const answers: Record<string, string> = {};
  const errors: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    let raw: string | undefined;
    if (argv[i] === "--intake") raw = argv[++i];
    else if (argv[i].startsWith("--intake=")) raw = argv[i].slice("--intake=".length);
    else continue;
    const eq = raw?.indexOf("=") ?? -1;
    const name = eq > 0 ? raw!.slice(0, eq).trim() : "";
    if (!NAME.test(name)) { errors.push(`--intake expects name=value with a snake_case name (got '${raw ?? ""}')`); continue; }
    answers[name] = raw!.slice(eq + 1).trim();
  }
  return { answers, errors };
}

const SECTION = /^##\s+Intake\s*$/im;

/** The `name: value` lines of the brief's `## Intake` section; null without one. */
export function parseIntakeSection(brief: string): Record<string, string> | null {
  const m = SECTION.exec(brief);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const line of brief.slice(m.index + m[0].length).split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) break;
    const kv = /^\s*[-*]?\s*([a-z][a-z0-9_]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (kv && kv[2]) out[kv[1]] = kv[2];
  }
  return out;
}

/** An answer as the question's option value: "PDF" or the label "A printable
 *  PDF" both read as `pdf`. Anything else is kept as written. */
function canonical(q: IntakeQuestion | undefined, value: string): string {
  const v = value.trim().toLowerCase();
  return q?.options.find((o) => o.value.toLowerCase() === v || o.label.toLowerCase() === v)?.value ?? value.trim();
}

export interface IntakeResult {
  brief: string;
  answers: Record<string, string>;
  /** Required questions with no answer, filled with their default. */
  defaulted: string[];
  /** Required questions with no answer and no default. */
  unanswered: string[];
  /** Answers outside the question's options, kept as given. */
  offOptions: string[];
}

/** The brief with its `## Intake` section holding every answer: the section's
 *  own lines, then the flags, then the default of each required question still
 *  unanswered. The brief comes back unchanged when there is nothing to add. */
export function applyIntake(brief: string, questions: IntakeQuestion[], flags: Record<string, string>): IntakeResult {
  const existing = parseIntakeSection(brief);
  const byName = new Map(questions.map((q) => [q.name, q]));
  const answers: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...(existing ?? {}), ...flags })) answers[k] = canonical(byName.get(k), v);
  const defaulted: string[] = [];
  const unanswered: string[] = [];
  for (const q of questions) {
    if (answers[q.name] || !q.required) continue;
    if (q.default !== null) { answers[q.name] = q.default; defaulted.push(q.name); }
    else unanswered.push(q.name);
  }
  const offOptions = Object.entries(answers)
    .filter(([k, v]) => { const q = byName.get(k); return !!q?.options.length && !q.options.some((o) => o.value === v); })
    .map(([k]) => k);
  const result = { answers, defaulted, unanswered, offOptions };
  const same = existing && Object.keys(answers).length === Object.keys(existing).length
    && Object.entries(answers).every(([k, v]) => existing[k] === v);
  if (same || (!existing && !Object.keys(answers).length)) return { brief, ...result };
  const section = ["## Intake", ...Object.entries(answers).map(([k, v]) => `${k}: ${v}`)].join("\n");
  if (!existing) return { brief: `${brief.trimEnd()}\n\n${section}\n`, ...result };
  const m = SECTION.exec(brief)!;
  const after = brief.slice(m.index + m[0].length);
  const next = /\n#{1,2}\s/.exec(after);
  const head = `${brief.slice(0, m.index)}${section}\n`;
  return { brief: next ? `${head}\n${after.slice(next.index + 1)}` : head, ...result };
}

/** Plain-English listing for `nrv intake`. */
export function renderIntake(kind: "squad" | "business", slug: string, questions: IntakeQuestion[]): string {
  if (!questions.length) return `${kind} ${slug} declares no intake questions.`;
  const lines = [`Intake for ${kind} ${slug}: ${questions.length} question(s). Ask only those the request does not already answer.`];
  for (const q of questions) {
    const meta = [q.required ? "required" : "optional", q.default !== null ? `default: ${q.default}` : null, q.capability ? `capability ${q.capability}` : null].filter(Boolean).join(", ");
    lines.push("", `${q.name} (${meta})`, `  ${q.ask}`);
    if (q.options.length) lines.push(`  options: ${q.options.map((o) => o.label === o.value ? o.value : `${o.value} (${o.label})`).join(", ")}`);
  }
  lines.push("", "Pass the answers to dispatch: --intake <name>=<value>, once per answer.");
  return lines.join("\n");
}
