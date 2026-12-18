// work-judge.ts — the one judgment of a finished work, every part together.
//
// The judge reads the person's request, what each part was asked and every file
// of every part, in one pass, when all of it is ready. It answers with the
// problems it found, each on the file that has it, and nothing about form,
// taste or method (SCOPE_LINES). Who made the file corrects it, in the session
// that made it (scripts/work.ts); only what changed, and what was still open,
// is judged again.
//
// How it looks is the person's choice (quality_gate.judge_enabled, or --look on
// this judgment): the text, what a person sees (images, PDFs and pictures of
// each page), or both. This is the only place a delivery made of several parts
// is looked at.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDependencyNoise, isSupportingFile } from "../../_shared/lib/deliverable-noise.ts";
import { isMediaOrBinary, mediaRef, type MediaRef } from "../../_shared/lib/media-ref.ts";
import { briefNamedFiles, candidateArtifacts, fileHash, REPORT_EXTS, VISUAL_EXTS } from "./delivery-pipeline.ts";
import type { JudgeScope } from "./harness-config.ts";
import { CANNOT_INSPECT, extractJsonFromText, hostDriver, judgeCallOpts, mediaRefLines, resolveJudgePreferredRuntime, SCOPE_LINES, SEVERITY_LINES, seenLines, type JudgeOpts } from "./judge.ts";
import { shootPages, type PageShots } from "./page-shots.ts";
import { quotaStop } from "./quota-detector.ts";
import type { WorkPart } from "./work-record.ts";

/** Text that travels inside the message, all files together; past it a file is
 *  given by its path and the judge opens it. Nothing is ever cut. */
export const WORK_INLINE_MAX_CHARS = 120_000;
/** Images, PDFs and pictures of pages one session opens, at most. The rest go
 *  to further sessions at the same time: a runtime carries only so many. */
export const WORK_PICTURES_PER_SESSION = 15;
const WORK_PARALLEL_SESSIONS = 4;
const PAGE_PARTS: ReadonlySet<string> = new Set([".css", ".js", ".mjs", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".avif", ".woff", ".woff2"]);

export interface WorkFile {
  /** Short id the judge answers with ("F1"). */
  id: string;
  part: WorkPart;
  file: string;
  /** The path inside its part, as the judge reads it. */
  label: string;
  hash: string;
  /** The judge is asked about it, under the way of looking in force. */
  judged: boolean;
}

export interface Problem {
  id: string;
  /** The part that has to correct it; null when the judge named none. */
  part: string | null;
  file: string | null;
  severity: "high" | "medium";
  issue: string;
  suggested_fix: string;
}

/** Every file of every part, numbered, and which of them this way of looking covers. */
export function workFiles(parts: readonly WorkPart[], scope: JudgeScope): WorkFile[] {
  const out: WorkFile[] = [];
  for (const part of parts) {
    let brief = "";
    try { brief = fs.readFileSync(part.brief_file, "utf8"); } catch { /* no brief kept: nothing is named */ }
    const named = briefNamedFiles(brief);
    const files = candidateArtifacts(part.outputs_root, brief).filter((f) => !isDependencyNoise(path.relative(part.outputs_root, f), named)).sort();
    const support = new Set(files.filter((f) => isSupportingFile(path.relative(part.outputs_root, f), named)));
    const looks = scope === "visual" || scope === "all";
    // What a page is drawn with: a page is another picture when one of them changes.
    const drawn = looks ? createHash("sha256").update(files.filter((f) => PAGE_PARTS.has(path.extname(f).toLowerCase())).map((f) => fileHash(f)).join("\n")).digest("hex") : "";
    for (const file of files) {
      const own = fileHash(file);
      if (!own) continue;
      const ext = path.extname(file).toLowerCase();
      const hash = looks && ext === ".html" ? `${own}+${drawn}` : own;
      const covered = scope === "all" || (scope === "reports" && REPORT_EXTS.has(ext)) || (scope === "visual" && VISUAL_EXTS.has(ext));
      out.push({ id: `F${out.length + 1}`, part, file, label: path.relative(part.outputs_root, file).split(path.sep).join("/"), hash,
        // Evidence delivered alone is the delivery, and the judge reads it.
        judged: covered && (!support.has(file) || support.size === files.length) });
    }
  }
  return out;
}

const PERSONA = [
  `You are the quality judge of an autonomous multi-agent system.`,
  `You judge ONE finished work, once, with every part of it in front of you. Several`,
  `workers did it, each one part. You decide whether the whole does what the person`,
  `asked, and you name what is missing, wrong or broken, on the file that has it.`,
  ``,
  ...SCOPE_LINES,
  `The parts are one work: when two of them contradict each other (a name, a price, a`,
  `date, a colour or a logo one part defined and another got wrong), it is a problem`,
  `of the part that has to change.`,
  ``,
  ...SEVERITY_LINES,
  `You are given the list of every file of the work: something the person asked for`,
  `that no file answers is a problem of the part that was asked to do it. Where a file`,
  `was saved, its name, and what the executor said in its reply are checked elsewhere`,
  `and are never a problem.`,
  ``,
  `You MUST return ONLY a single JSON object. No prose, no markdown fences. JSON only:`,
  `{`,
  `  "problems": [`,
  `    { "part": "<part id>", "file": "<file id, or null when a file is missing>",`,
  `      "severity": "high"|"medium",`,
  `      "issue": "<the concrete problem, never empty>",`,
  `      "suggested_fix": "<what to change, actionable>" }`,
  `  ],`,
  `  "fixed": ["<id of an earlier problem that is gone>"],`,
  `  "${CANNOT_INSPECT}": [ { "file": "<file id>", "why": "<reason>" } ]`,
  `}`,
  `Leave "low" items out. A work with nothing wrong returns an empty "problems".`,
].join("\n");

export interface WorkJudgment {
  request: string | null;
  parts: readonly WorkPart[];
  files: readonly WorkFile[];
  /** The ones to judge now: all of them at first, then what changed. */
  now: readonly WorkFile[];
  open: readonly Problem[];
  scope: JudgeScope;
  /** Where pictures of pages are kept. */
  shotsDir: string;
}

export type WorkVerdict =
  | { ok: true; runtime: string; problems: Problem[]; fixed: Set<string>; notAssessed: Array<{ file: WorkFile; reason: string }>; picturesMissing?: string }
  | { ok: false; error: string; quota: { resetAt: string; hint: string } | null };

interface Opened { file: WorkFile; inline: string | null; media: MediaRef | null; seen: MediaRef[] }

function message(j: WorkJudgment, letters: ReadonlyMap<string, string>, mine: readonly Opened[], first: boolean): string {
  const listed = new Set(mine.map((o) => o.file.id));
  return [
    ...(j.request ? [`## What the person asked for`, ``, j.request, ``] : []),
    `## The parts of the work`,
    ...j.parts.flatMap((part) => {
      let brief = "";
      try { brief = fs.readFileSync(part.brief_file, "utf8").trim(); } catch { brief = "(its brief was not kept)"; }
      return [``, `### Part ${letters.get(part.id)} (${part.label}): what it was asked`, ``, brief];
    }),
    ``,
    `## Every file of the work`,
    ...j.files.map((f) => `- ${f.id} · part ${letters.get(f.part.id)} · ${f.label}${listed.has(f.id) ? "" : " (not for you to judge now)"}`),
    ``,
    `## Files to judge`,
    `A file given by its path is not in this message: open it with your file-reading tool and judge what you see. Open ONLY the paths listed here.`,
    `If you cannot open one, do not guess: name it under "${CANNOT_INSPECT}".`,
    ...mine.flatMap((o) => [
      ``,
      `### ${o.file.id}: ${o.file.label} (part ${letters.get(o.file.part.id)})`,
      ...(o.seen.length ? seenLines(o.seen) : []),
      ...(o.media ? mediaRefLines(o.media) : []),
      ...(o.inline !== null ? [`<<<${o.file.id}`, o.inline, `${o.file.id}>>>`] : []),
    ]),
    ...(first && j.open.length ? [
      ``,
      `## Problems found before, sent back and worked on`,
      `For each one that is gone, put its id under "fixed". Leave out the ones still there: they stay open without being written again.`,
      ...j.open.map((p) => `- ${p.id} · part ${p.part ? letters.get(p.part) : "?"}${p.file ? ` · ${p.file}` : ""} · ${p.severity}: ${p.issue}`),
      `Apart from them, raise only what is wrong in the files above as they are now.`,
    ] : []),
    ...(first ? [] : [``, `Another session judges the rest of the work: raise only problems of the files listed for you, and leave "fixed" empty.`]),
    ``,
    `Return the JSON. No other text.`,
  ].join("\n");
}

/** The sessions of one judgment: all the text and the first pictures in one,
 *  the pictures that do not fit in others. */
export function planSessions(opened: readonly Opened[]): Opened[][] {
  const weight = (o: Opened) => o.seen.length + (o.media ? 1 : 0);
  const sessions: Opened[][] = [opened.filter((o) => weight(o) === 0)];
  let room = WORK_PICTURES_PER_SESSION;
  for (const o of opened.filter((x) => weight(x) > 0)) {
    if (weight(o) > room && sessions[sessions.length - 1].some((x) => weight(x) > 0)) { sessions.push([]); room = WORK_PICTURES_PER_SESSION; }
    sessions[sessions.length - 1].push(o);
    room -= weight(o);
  }
  return sessions;
}

function parse(text: string, j: WorkJudgment, letters: ReadonlyMap<string, string>): { problems: Omit<Problem, "id">[]; fixed: string[]; cannot: Array<{ file: WorkFile; reason: string }> } | null {
  const answer = extractJsonFromText(text) as { problems?: unknown; fixed?: unknown } & Record<string, unknown> | null;
  if (!answer || !Array.isArray(answer.problems)) return null;
  const byId = new Map(j.files.map((f) => [f.id, f]));
  const byLetter = new Map([...letters].map(([id, letter]) => [letter, id]));
  const fileOf = (value: unknown) => byId.get(String(value ?? "").trim());
  const problems: Omit<Problem, "id">[] = [];
  for (const raw of answer.problems as Record<string, unknown>[]) {
    const issue = String(raw?.issue ?? "").trim();
    // A problem with no text can be neither read nor corrected: the answer is not the schema.
    if (!issue) return null;
    if (raw.severity === "low") continue;
    const file = fileOf(raw.file);
    const named = byLetter.get(String(raw.part ?? "").replace(/^part\s+/i, "").trim().toUpperCase()) ?? null;
    problems.push({
      // The file says whose it is; the part the judge wrote is only for a file that is missing.
      part: file?.part.id ?? named ?? (j.parts.length === 1 ? j.parts[0].id : null),
      file: file ? file.file : null,
      severity: raw.severity === "high" ? "high" : "medium",
      issue, suggested_fix: String(raw.suggested_fix ?? "").trim(),
    });
  }
  const cannot = (Array.isArray(answer[CANNOT_INSPECT]) ? answer[CANNOT_INSPECT] as Record<string, unknown>[] : [])
    .flatMap((c) => { const file = fileOf(c?.file); return file ? [{ file, reason: String(c.why ?? "the judge could not open it").replace(/\s+/g, " ").slice(0, 200) }] : []; });
  return { problems, fixed: Array.isArray(answer.fixed) ? answer.fixed.map(String) : [], cannot };
}

/** Judges the work once. `opts` are the judge's own test seams. */
export async function judgeWork(j: WorkJudgment, opts: JudgeOpts & { __shoot?: (pages: readonly string[], dir: string) => Promise<PageShots>; nextId: () => string }): Promise<WorkVerdict> {
  const driver = (opts.__testDriver as typeof import("../../_shared/lib/host-agent-driver.ts") | undefined) ?? await hostDriver();
  if (!driver) return { ok: false, error: "no agent program is installed to judge with", quota: null };
  const letters = new Map(j.parts.map((p, i) => [p.id, i < 26 ? String.fromCharCode(65 + i) : `P${i + 1}`]));
  const looks = j.scope === "visual" || j.scope === "all";
  const pages = looks ? j.now.filter((f) => path.extname(f.file).toLowerCase() === ".html") : [];
  const pictured: PageShots = pages.length ? await (opts.__shoot ?? shootPages)(pages.map((f) => f.file), j.shotsDir) : { shots: new Map() };
  let room = WORK_INLINE_MAX_CHARS;
  const opened: Opened[] = j.now.map((file) => {
    const seen = (pictured.shots.get(file.file) ?? []).flatMap((shot) => mediaRef(shot) ?? []);
    if (isMediaOrBinary(file.file)) return { file, inline: null, media: mediaRef(file.file), seen };
    if (seen.length && j.scope === "visual") return { file, inline: null, media: null, seen };
    let text = "";
    try { text = fs.readFileSync(file.file, "utf8"); } catch { /* gone since it was listed */ }
    if (text.length <= room) { room -= text.length; return { file, inline: text, media: null, seen }; }
    return { file, inline: null, media: { path: path.resolve(file.file), type: "text/plain", size_bytes: Buffer.byteLength(text) }, seen };
  });
  const available = (r: string): boolean => { try { return typeof driver.runtimeAvailable === "function" ? driver.runtimeAvailable(r as never) : true; } catch { return true; } };
  const preferredHost = await resolveJudgePreferredRuntime({ brief: j.request ?? "" } as never, opts, available);

  const sessions = planSessions(opened);
  const ask = async (mine: Opened[], first: boolean): Promise<{ runtime: string; answer: NonNullable<ReturnType<typeof parse>> } | { error: string }> => {
    const text = message(j, letters, mine, first);
    const read = mine.flatMap((o) => [...(o.media ? [o.media.path] : []), ...o.seen.map((s) => s.path)]);
    let error = "";
    // An answer that is not the schema is asked for once more; a call that failed is not.
    for (const again of [false, true]) {
      const call = await driver.callHostAgentAsync(PERSONA, again ? `${text}\n\nYour last answer was not the JSON asked for. Return only the JSON object.` : text, {
        ...(typeof opts.timeoutMs === "number" ? { timeoutMs: opts.timeoutMs } : {}),
        ...(preferredHost ? { preferredHost } : {}),
        ...judgeCallOpts(read),
      } as never);
      if ("error" in call) return { error: call.error };
      const answer = parse(call.text, j, letters);
      if (answer) return { runtime: call.host, answer };
      error = "the judge's answer was not the JSON asked for, twice";
    }
    return { error };
  };
  const answers: Array<Awaited<ReturnType<typeof ask>>> = new Array(sessions.length);
  const queue = sessions.map((mine, i) => ({ mine, i }));
  await Promise.all(Array.from({ length: Math.min(WORK_PARALLEL_SESSIONS, sessions.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) answers[next.i] = await ask(next.mine, next.i === 0);
  }));

  const failed = answers.find((a): a is { error: string } => "error" in a);
  if (failed && answers.every((a) => "error" in a || !a.answer.problems.length)) {
    const quota = quotaStop(failed.error);
    if (quota || answers.every((a) => "error" in a)) return { ok: false, error: failed.error, quota };
  }
  const problems: Problem[] = [];
  const fixed = new Set<string>();
  const notAssessed: Array<{ file: WorkFile; reason: string }> = [];
  let runtime = "";
  answers.forEach((a, i) => {
    if ("error" in a) { for (const o of sessions[i]) notAssessed.push({ file: o.file, reason: a.error.slice(0, 200) }); return; }
    runtime ||= a.runtime;
    for (const p of a.answer.problems) problems.push({ id: opts.nextId(), ...p });
    for (const id of a.answer.fixed) fixed.add(id);
    notAssessed.push(...a.answer.cannot);
  });
  return { ok: true, runtime, problems, fixed, notAssessed, ...(pictured.missing ? { picturesMissing: pictured.missing } : {}) };
}
