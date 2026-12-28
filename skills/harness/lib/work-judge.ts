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
import { embeddedPictures, withoutEmbedded } from "../../_shared/lib/light-text.ts";
import { isFont, isMediaOrBinary, mediaRef, type MediaRef } from "../../_shared/lib/media-ref.ts";
import { briefNamedFiles, candidateArtifacts, fileHash, REPORT_EXTS, VISUAL_EXTS } from "./delivery-pipeline.ts";
import type { JudgeScope } from "./harness-config.ts";
import { callJudge, CANNOT_INSPECT, extractJsonFromText, groupsOf, hostDriver, judgeCallOpts, measuredLines, mediaRefLines, PIECE_LINE, playLines, resolveJudgePreferredRuntime, SCOPE_LINES, SESSION_PICTURES, sessionText, SEVERITY_LINES, seenLines, textPieces, TOO_MUCH, type JudgeOpts } from "./judge.ts";
import { isFilm, isSound, lookAtMedia } from "./media-look.ts";
import { shootPages, type PageShots } from "./page-shots.ts";
import { quotaStop } from "./quota-detector.ts";
import type { WorkPart } from "./work-record.ts";

const WORK_PARALLEL_SESSIONS = 4;
const PAGE_PARTS: ReadonlySet<string> = new Set([".css", ".js", ".mjs", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".avif", ".woff", ".woff2", ".ttf", ".otf"]);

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
        // Evidence delivered alone is the delivery, and the judge reads it. A font
        // is seen in the pages written with it: asked about the file, the judge
        // could only say it cannot open it, and the delivery got a reservation.
        judged: covered && (!support.has(file) || support.size === files.length) && (!isFont(file) || files.every(isFont)) });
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
  `of the part that has to change. When the parts kept a sheet of the numbers and facts`,
  `they share, it is given to you: the last line about a thing is the one that counts,`,
  `and a file that states another value is wrong, unless the request says so. A line`,
  `that is itself wrong is a problem of the files that use it.`,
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
  /** The numbers and facts the parts share, a line each (work-facts.ts). */
  facts?: string;
  /** Where pictures of pages are kept. */
  shotsDir: string;
  /** The pictures already looked at, by their content: in a later round only
   *  what looks different is looked at again. The judgment adds to it. */
  looked?: Set<string>;
}

export type WorkVerdict =
  | { ok: true; runtime: string; problems: Problem[]; fixed: Set<string>; notAssessed: Array<{ file: WorkFile; reason: string }>; picturesMissing?: string }
  | { ok: false; error: string; quota: { resetAt: string; hint: string } | null };

interface Opened {
  file: WorkFile; inline: string | null; media: MediaRef | null; seen: MediaRef[];
  /** What a program measured on a page, a video or a sound. */
  measured: readonly string[];
  /** The text is without the pictures and fonts embedded in it. */
  light: boolean;
  /** Which piece of the text this is, when one session does not hold the whole. */
  piece?: { n: number; of: number };
  /** Said of its pictures: which of them these are, or which are not here. */
  about?: string;
}
const LIGHT_NOTE = "The pictures and fonts embedded in this file were left out of what you read, each replaced by its type and size. They are in the delivered file: that they are missing here is not a problem.";

function message(j: WorkJudgment, letters: ReadonlyMap<string, string>, mine: readonly Opened[], first: boolean, alone: boolean): string {
  const listed = new Set(mine.map((o) => o.file.id));
  // A session answers for the open problems of the files it has; the first, for those of no file too.
  const open = j.open.filter((p) => { const file = p.file && j.files.find((f) => f.file === p.file); return file ? listed.has(file.id) : first; });
  return [
    ...(j.request ? [`## What the person asked for`, ``, j.request, ``] : []),
    `## The parts of the work`,
    ...j.parts.flatMap((part) => {
      let brief = "";
      try { brief = fs.readFileSync(part.brief_file, "utf8").trim(); } catch { brief = "(its brief was not kept)"; }
      return [``, `### Part ${letters.get(part.id)} (${part.label}): what it was asked`, ``, brief];
    }),
    ``,
    ...(j.facts ? [`## Numbers and facts the parts share`, ``, j.facts, ``] : []),
    `## Every file of the work`,
    ...j.files.map((f) => `- ${f.id} · part ${letters.get(f.part.id)} · ${f.label}${listed.has(f.id) ? "" : " (not for you to judge now)"}`),
    ``,
    `## Files to judge`,
    `A file given by its path is not in this message: open it with your file-reading tool and judge what you see. Open ONLY the paths listed here.`,
    `If you cannot open one, do not guess: name it under "${CANNOT_INSPECT}".`,
    ...mine.flatMap((o) => [
      ``,
      `### ${o.file.id}: ${o.file.label} (part ${letters.get(o.file.part.id)})`,
      ...(o.piece ? [`This is piece ${o.piece.n} of ${o.piece.of} of its text. ${PIECE_LINE}`] : []),
      ...(o.about ? [o.about] : []),
      ...(o.seen.length ? seenLines(o.seen, o.media) : []),
      ...measuredLines(o.measured, o.media),
      ...playLines(o.media, !!(o.seen.length || o.measured.length)),
      ...(o.light ? [LIGHT_NOTE] : []),
      ...(o.media ? mediaRefLines(o.media) : []),
      ...(o.inline !== null ? [`<<<${o.file.id}`, o.inline, `${o.file.id}>>>`] : []),
    ]),
    ...(open.length ? [
      ``,
      `## Problems found before, sent back and worked on`,
      `For each one that is gone, put its id under "fixed". Leave out the ones still there: they stay open without being written again.${alone ? "" : " Leave out too one whose place is not in what you were given: another session answers for it."}`,
      ...open.map((p) => `- ${p.id} · part ${p.part ? letters.get(p.part) : "?"}${p.file ? ` · ${p.file}` : ""} · ${p.severity}: ${p.issue}`),
      `Apart from them, raise only what is wrong in the files above as they are now.`,
    ] : []),
    ...(alone ? [] : [``, `Other sessions judge the rest of the work at this moment: raise only problems of what was given to you, and never that something you were not given is missing.`]),
    ``,
    `Return the JSON. No other text.`,
  ].join("\n");
}

/** The sessions of one judgment. Everything is in one of them, whole: the texts
 *  together in the first while they fit, so one reader sees them agree or not,
 *  and the pictures in turn, some in each. */
export function planSessions(opened: readonly Opened[], room: number): Opened[][] {
  const texts = opened.filter((o) => o.inline !== null).flatMap((o) => {
    const pieces = textPieces(o.inline!, room);
    return pieces.map((inline, i): Opened => ({ ...o, inline, media: null, seen: [], measured: i ? [] : o.measured, ...(pieces.length > 1 ? { piece: { n: i + 1, of: pieces.length } } : {}) }));
  });
  const looks = opened.filter((o) => o.media || o.seen.length || o.inline === null).flatMap((o) => {
    const groups = o.seen.length ? groupsOf(o.seen, SESSION_PICTURES) : [[]];
    return groups.map((seen, i): Opened => ({ ...o, inline: null, light: false, seen, measured: o.inline === null && !i ? o.measured : [],
      about: [groups.length > 1 ? `These are its pictures ${i * SESSION_PICTURES + 1} to ${i * SESSION_PICTURES + seen.length} of ${o.seen.length}; other sessions have the others.` : "", o.about ?? ""].filter(Boolean).join(" ") || undefined }));
  });
  const sessions: Array<{ items: Opened[]; text: number; pictures: number }> = [];
  for (const o of [...texts, ...looks]) {
    const text = o.inline?.length ?? 0, pictures = o.seen.length + (o.media ? 1 : 0);
    let into = sessions.find((s) => s.text + text <= room && s.pictures + pictures <= SESSION_PICTURES);
    if (!into) { into = { items: [], text: 0, pictures: 0 }; sessions.push(into); }
    into.items.push(o);
    into.text += text;
    into.pictures += pictures;
  }
  return sessions.map((s) => s.items);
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
export async function judgeWork(j: WorkJudgment, opts: JudgeOpts & { __shoot?: typeof shootPages; __play?: typeof lookAtMedia; nextId: () => string }): Promise<WorkVerdict> {
  const driver = (opts.__testDriver as typeof import("../../_shared/lib/host-agent-driver.ts") | undefined) ?? await hostDriver();
  if (!driver) return { ok: false, error: "no agent program is installed to judge with", quota: null };
  const letters = new Map(j.parts.map((p, i) => [p.id, i < 26 ? String.fromCharCode(65 + i) : `P${i + 1}`]));
  const looks = j.scope === "visual" || j.scope === "all";
  const pages = j.now.filter((f) => path.extname(f.file).toLowerCase() === ".html");
  const pictured: PageShots = pages.length ? await (opts.__shoot ?? shootPages)(pages.map((f) => f.file), j.shotsDir, { pictures: looks }) : { shots: new Map() };
  const played = j.now.filter((f) => isFilm(f.file) || isSound(f.file));
  const media: PageShots = played.length ? await (opts.__play ?? lookAtMedia)(played.map((f) => f.file), j.shotsDir) : { shots: new Map() };
  const looked = new Map<MediaRef, string>();
  const opened: Opened[] = j.now.map((file) => {
    if (isMediaOrBinary(file.file)) return { file, light: false, inline: null, media: mediaRef(file.file),
      seen: (media.shots.get(file.file) ?? []).flatMap((sheet) => mediaRef(sheet) ?? []), measured: media.measured?.get(file.file) ?? [] };
    const all = (pictured.shots.get(file.file) ?? []).flatMap((shot) => mediaRef(shot) ?? []);
    for (const shot of all) looked.set(shot, fileHash(shot.path));
    const seen = all.filter((shot) => !j.looked?.has(looked.get(shot)!));
    const same = all.length - seen.length;
    const base = { file, seen, media: null, measured: pictured.measured?.get(file.file) ?? [], light: false,
      ...(same ? { about: `${same} of the ${all.length} pictures of this page look exactly as they did when they were last judged, and are not here.` } : {}) };
    if (all.length && j.scope === "visual") return { ...base, inline: null };
    let whole = "";
    try { whole = fs.readFileSync(file.file, "utf8"); } catch { /* gone since it was listed */ }
    const text = withoutEmbedded(whole);
    // A page no browser here could show: at least the pictures inside it are seen.
    if (looks && !all.length && text !== whole) {
      return { ...base, inline: text, light: true, about: "No browser here could show this page. These are the pictures embedded in it.",
        seen: embeddedPictures(whole, path.resolve(j.shotsDir), file.id).flatMap((picture) => mediaRef(picture) ?? []) };
    }
    return { ...base, inline: text, light: text !== whole };
  }).filter((o) => o.inline !== null || o.media || o.seen.length);
  const available = (r: string): boolean => { try { return typeof driver.runtimeAvailable === "function" ? driver.runtimeAvailable(r as never) : true; } catch { return true; } };
  const preferredHost = await resolveJudgePreferredRuntime({ brief: j.request ?? "" } as never, opts, available);

  const ask = async (mine: Opened[], first: boolean, alone: boolean): Promise<{ runtime: string; answer: NonNullable<ReturnType<typeof parse>> } | { error: string }> => {
    const text = message(j, letters, mine, first, alone);
    const read = mine.flatMap((o) => [...(o.media ? [o.media.path] : []), ...o.seen.map((s) => s.path)]);
    let error = "";
    // An answer that is not the schema is asked for once more; a call that failed has its own second try (callJudge).
    for (const again of [false, true]) {
      const call = await callJudge(driver, PERSONA, again ? `${text}\n\nYour last answer was not the JSON asked for. Return only the JSON object.` : text, {
        ...(typeof opts.timeoutMs === "number" ? { timeoutMs: opts.timeoutMs } : {}),
        ...(preferredHost ? { preferredHost } : {}),
        ...judgeCallOpts(read),
      }, opts.againMs);
      if ("error" in call) return { error: call.error };
      const answer = parse(call.text, j, letters);
      if (answer) return { runtime: call.host, answer };
      error = "the judge's answer was not the JSON asked for, twice";
    }
    return { error };
  };
  const askAll = async (sessions: Opened[][]) => {
    const answers: Array<Awaited<ReturnType<typeof ask>>> = new Array(sessions.length);
    const queue = sessions.map((mine, i) => ({ mine, i }));
    await Promise.all(Array.from({ length: Math.min(WORK_PARALLEL_SESSIONS, sessions.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) answers[next.i] = await ask(next.mine, next.i === 0, sessions.length === 1);
    }));
    return answers;
  };
  let sessions = planSessions(opened, sessionText(preferredHost));
  let answers = await askAll(sessions);
  // An account may have the smaller window of a program that offers a wide one.
  if (sessionText(preferredHost) > sessionText(preferredHost, true) && answers.some((a) => "error" in a && TOO_MUCH.test(a.error))) {
    sessions = planSessions(opened, sessionText(preferredHost, true));
    answers = await askAll(sessions);
  }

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
    for (const shot of sessions[i].flatMap((o) => o.seen)) { const seen = looked.get(shot); if (seen) j.looked?.add(seen); }
    for (const p of a.answer.problems) problems.push({ id: opts.nextId(), ...p });
    for (const id of a.answer.fixed) fixed.add(id);
    notAssessed.push(...a.answer.cannot);
  });
  // Several sessions may have had a piece of one file: it is named once.
  const unseen = notAssessed.filter((n, i) => notAssessed.findIndex((other) => other.file === n.file) === i);
  return { ok: true, runtime, problems, fixed, notAssessed: unseen, ...(pictured.missing ? { picturesMissing: pictured.missing } : {}) };
}
