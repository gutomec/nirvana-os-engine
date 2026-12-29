// judge-media-ref.test.ts — a media file reaches the judge as its path, type
// and size: never its bytes, never base64, never an empty block.
//
// The gate used to hand the judge an empty artifact for an image or a PDF, with
// no path. The judge listed the delivery folder and audited every image in it,
// three to five minutes each, once per image. A video or an audio file was
// read as UTF-8 and its bytes went into the prompt. A fake `claude` stands in
// for the runtime in the gate runs below: it records what it was given.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { __internal__ } from "../lib/judge.ts";
import { canMeasure } from "../lib/media-look.ts";
import { isMediaOrBinary, mediaRef } from "../../_shared/lib/media-ref.ts";
import type { RubricMeta } from "../lib/rubric-selector.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "judge-media-")));
const ART = path.join(R, "delivery", "art");
const BIN = path.join(R, "bin");
const SEEN = path.join(R, "judge-seen.jsonl");
const GATE = path.join(import.meta.dir, "..", "scripts", "quality-gate.ts");
const RUBRIC = { name: "image", display_name: "Image", pass_threshold: 70, target_model: "any", body: "## Criteria\n- fine\n" } as RubricMeta;

// Bytes that a prompt would show if they leaked: a PNG signature, an ID3 tag,
// an MP4 box and a PDF header, each followed by a marker that is valid UTF-8.
const MARK = "LEAKED-MEDIA-BYTES";
const FILES: Record<string, Buffer> = {
  "cover.png": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(MARK), Buffer.alloc(2048, 7)]),
  "page.pdf": Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(MARK), Buffer.alloc(1024, 0)]),
  "teaser.mp4": Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.from(MARK), Buffer.alloc(4096, 1)]),
  "theme.mp3": Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0]), Buffer.from(MARK), Buffer.alloc(3000, 2)]),
};
const base64Of = (name: string) => FILES[name].toString("base64").slice(0, 40);
const file = (name: string) => path.join(ART, name);

beforeAll(() => {
  fs.mkdirSync(ART, { recursive: true });
  for (const [name, bytes] of Object.entries(FILES)) fs.writeFileSync(file(name), bytes);
  // The fake judge records its stdin (the message) and argv, then passes every
  // file it was asked about, in a batch or alone; a file whose name ends with
  // FAKE_JUDGE_CANNOT_OPEN is one it says it cannot open.
  writeFakeCli(BIN, "claude", `
import * as fs from "node:fs";
const input = await Bun.stdin.text();
fs.appendFileSync(${JSON.stringify(SEEN)}, JSON.stringify({ input, argv: Bun.argv.slice(2) }) + "\\n");
const say = (result) => console.log(JSON.stringify({ type: "result", result, total_cost_usd: 0 }));
const ok = { verdict: "pass", total_score: 90, criteria_scores: [], critique: [] };
const cannot = process.env.FAKE_JUDGE_CANNOT_OPEN || "";
if (!input.includes("## Files to evaluate")) {
  say(JSON.stringify(cannot && input.includes(cannot + "\\n") ? { cannot_inspect: "no tool reads this format" } : ok));
  process.exit(0);
}
const files = [...input.matchAll(/^### File (F\\d+): (\\S+) \\(rubrics: ([^)]+)\\)$/gm)];
say(JSON.stringify({ verdicts: files.flatMap(([, id, label, rubrics]) => cannot && label.endsWith(cannot)
  ? [{ file: id, cannot_inspect: "no tool reads this format" }]
  : rubrics.split(", ").map((rubric) => ({ file: id, rubric, ...ok }))) }));
`);
});
afterAll(() => { fs.rmSync(R, { recursive: true, force: true }); });

function seen(): Array<{ input: string; argv: string[] }> {
  return fs.existsSync(SEEN) ? fs.readFileSync(SEEN, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

function gate(argv: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  fs.rmSync(SEEN, { force: true });
  const r = spawnSync(process.execPath, [GATE, ...argv], {
    cwd: R, encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
      NIRVANA_HOST_RUNTIME: "claude-code",
      // This tree's own checks, not those of the engine installed on the machine.
      NIRVANA_SKILLS_DIR: path.resolve(import.meta.dir, "..", ".."),
      // An empty home: the runtime settings of the machine running the tests stay out.
      NIRVANA_HOME: R,
      NIRVANA_AGENT_RUNTIME: "", NIRVANA_RUNTIME: "", NIRVANA_DEFAULT_RUNTIME: "",
      ...env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function expectReferenceOnly(message: string, name: string): void {
  const ref = mediaRef(file(name))!;
  expect(message).toContain(`- path: ${ref.path}`);
  expect(message).toContain(`- type: ${ref.type}`);
  expect(message).toContain(`- size_bytes: ${FILES[name].length}`);
  expect(message).not.toContain(MARK);
  expect(message).not.toContain(base64Of(name));
  expect(message).not.toContain("base64");
}

describe("media-ref.ts", () => {
  test("png, pdf, mp4 and mp3: absolute path, type and size", () => {
    const types: Record<string, string> = { "cover.png": "image/png", "page.pdf": "application/pdf", "teaser.mp4": "video/mp4", "theme.mp3": "audio/mpeg" };
    for (const [name, type] of Object.entries(types)) {
      const ref = mediaRef(path.relative(process.cwd(), file(name)));
      expect(ref).toEqual({ path: file(name), type, size_bytes: FILES[name].length });
    }
  });

  test("a text file has no reference; an unknown extension is told by its bytes", () => {
    const md = path.join(R, "notes.md");
    const latin1 = path.join(R, "relatorio.txt");
    const blob = path.join(R, "model.bin");
    const log = path.join(R, "build.log");
    fs.writeFileSync(md, "# Notes\n\nAção e opinião.\n", "utf8");
    fs.writeFileSync(latin1, Buffer.from("Relat\xf3rio de a\xe7\xe3o\n", "latin1"));
    fs.writeFileSync(blob, Buffer.from([1, 2, 0, 3, 4]));
    fs.writeFileSync(log, "ok: build finished\n", "utf8");
    expect(mediaRef(md)).toBeNull();
    // A declared text format stays text, even when it is not UTF-8.
    expect(isMediaOrBinary(latin1)).toBe(false);
    expect(mediaRef(blob)).toEqual({ path: blob, type: "application/octet-stream", size_bytes: 5 });
    expect(mediaRef(log)).toBeNull();
    expect(mediaRef(path.join(R, "missing.png"))).toBeNull();
  });
});

describe("the judge's message for a media file", () => {
  test("one file: its path, type and size, the one-file rule, and none of its bytes", () => {
    for (const name of Object.keys(FILES)) {
      const message = __internal__.buildUserMessage({ rubric: RUBRIC, artifact: "", media: mediaRef(file(name))!, brief: "Illustrate chapter 1." });
      expectReferenceOnly(message, name);
      expect(message).toContain("Inspect ONLY that file");
      expect(message).toContain("do not list its folder");
      expect(message).toContain('"cannot_inspect"');
      expect(message).toContain("## Brief\nIllustrate chapter 1.");
    }
  });

  test("a text file is still delivered whole, inline, as before", () => {
    const message = __internal__.buildUserMessage({ rubric: RUBRIC, artifact: "The whole text.", brief: "b" });
    expect(message).toContain("The whole text.");
    expect(message).not.toContain("- path:");
    expect(message).not.toContain("Inspect ONLY");
  });

  test("a batch: media files by reference, text files between their markers", () => {
    const items = [
      { id: "F1", label: "art/cover.png", artifact: "", media: mediaRef(file("cover.png"))!, rubrics: [RUBRIC] },
      { id: "F2", label: "notes.md", artifact: "Plain notes.", rubrics: [RUBRIC] },
      { id: "F3", label: "art/theme.mp3", artifact: "", media: mediaRef(file("theme.mp3"))!, rubrics: [RUBRIC] },
    ];
    const message = __internal__.buildBatchUserMessage({ items });
    expectReferenceOnly(message, "cover.png");
    expectReferenceOnly(message, "theme.mp3");
    expect(message).toContain("<<<F2\nPlain notes.\nF2>>>");
    expect(message).not.toContain("<<<F1");
    expect(message).toContain("Open ONLY the paths listed here");
    expect(message).toContain("### File F1: art/cover.png (rubrics: image)");
  });

  test("a text-only batch reads as it always did", () => {
    const message = __internal__.buildBatchUserMessage({ items: [{ id: "F1", label: "a.md", artifact: "A.", rubrics: [RUBRIC] }] });
    expect(message).toBe([
      "## Files to evaluate",
      "Each file is delivered WHOLE between its two markers.",
      "",
      "### File F1: a.md (rubrics: image)",
      "<<<F1", "A.", "F1>>>",
      "",
      "## Your task",
      'Return {"verdicts": [...]} with exactly these entries:',
      '- file "F1", rubric "image"',
      "No other text.",
    ].join("\n"));
  });

  test("a judge that cannot open the file says so, and that is no verdict", () => {
    const v = __internal__.validateJudgeOutput({ cannot_inspect: "this runtime cannot read video" });
    expect(v.ok).toBe(false);
    expect(v.errors).toEqual(["cannot_inspect: this runtime cannot read video"]);
    // In a batch the file is set apart from those to judge again alone.
    const items = [
      { id: "F1", label: "teaser.mp4", artifact: "", media: mediaRef(file("teaser.mp4"))!, rubrics: [RUBRIC] },
      { id: "F2", label: "notes.md", artifact: "text", rubrics: [RUBRIC] },
    ];
    const cannot = new Map<string, string>();
    const answer = JSON.stringify({ verdicts: [{ file: "F1", cannot_inspect: "cannot read video" }, { file: "F2", cannot_inspect: "lazy" }] });
    expect(__internal__.parseBatchAnswer(answer, items, cannot)).toEqual(new Map());
    // Only a media file can be one the judge could not open.
    expect([...cannot]).toEqual([["F1", "cannot read video"]]);
  });
});

describe("the quality gate hands the judge a media file by path", () => {
  test("an image judged alone: the reference, the Read tool, the file's folder, and no bytes", () => {
    const r = gate([file("cover.png"), "--auto", "--with-revisions"]);
    expect(r.status).toBe(0);
    const calls = seen();
    expect(calls).toHaveLength(1);
    expectReferenceOnly(calls[0].input, "cover.png");
    const argv = calls[0].argv;
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read");
    expect(argv[argv.indexOf("--add-dir") + 1]).toBe(ART);
  }, spawnBudgetMs(2));

  test("a PDF, a video and an audio file: the same, never read as text", () => {
    for (const name of ["page.pdf", "teaser.mp4", "theme.mp3"]) {
      gate([file(name), "--auto", "--with-revisions"]);
      const calls = seen();
      expect(calls).toHaveLength(1);
      expectReferenceOnly(calls[0].input, name);
    }
  }, spawnBudgetMs(4));

  test("a video with no judge: no text rubric calls its bytes a stub, and one that does not open is said to be broken", () => {
    const r = gate([file("teaser.mp4"), "--auto", "--offline"]);
    const v = JSON.parse(r.stdout);
    expect(v.rubrics_evaluated).toEqual(["media-valid"]);
    // It starts as a video and is none: ffmpeg tells, and a computer without it says that it did not look.
    expect(v.results[0].reasoning).toMatch(canMeasure() ? /does not open as a video|is not a video/ : /no ffmpeg on this computer/);
    expect(r.status).toBe(canMeasure() ? 1 : 0);
  }, spawnBudgetMs(1));

  test("with no ffmpeg on the computer, a file whose first bytes are no video's is still said to be broken, and one never looked at says so", () => {
    const text = file("words.mp4");
    fs.writeFileSync(text, "these are only words saved under a video's name");
    try {
      const words = gate([text, "--auto", "--offline"], { PATH: BIN, Path: BIN });
      expect(JSON.parse(words.stdout).results[0].reasoning).toContain("it is not a video or a sound");
      expect(words.status).toBe(1);
      const film = gate([file("teaser.mp4"), "--auto", "--offline"], { PATH: BIN, Path: BIN });
      expect(JSON.parse(film.stdout).results[0].reasoning).toContain("no ffmpeg on this computer");
      expect(film.status).toBe(0);
    } finally { fs.rmSync(text, { force: true }); }
  }, spawnBudgetMs(2));

  test("--batch: one session, every media file by reference", () => {
    const files = [file("cover.png"), file("page.pdf"), file("theme.mp3")];
    const r = gate(["--batch", "--auto", "--with-revisions", ...files]);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.unjudged).toEqual([]);
    expect(Object.keys(out.verdicts).sort()).toEqual([...files].sort());
    const calls = seen();
    expect(calls).toHaveLength(1);
    for (const name of ["cover.png", "page.pdf", "theme.mp3"]) expectReferenceOnly(calls[0].input, name);
    expect(calls[0].argv.filter((a) => a === "--add-dir")).toHaveLength(1);
  }, spawnBudgetMs(2));

  test("a file the judge cannot open is not assessed, and is not asked about again", () => {
    const files = [file("cover.png"), file("theme.mp3")];
    const r = gate(["--batch", "--auto", "--with-revisions", ...files], { FAKE_JUDGE_CANNOT_OPEN: "cover.png" });
    const out = JSON.parse(r.stdout);
    expect(seen()).toHaveLength(1);
    expect(out.unjudged).toEqual([]);
    expect(out.verdicts[file("theme.mp3")].mode).toBe("judge");
    // The image's own check still runs; the verdict says the judge could not grade it.
    expect(out.verdicts[file("cover.png")]).toMatchObject({ status: "NOT_ASSESSED", mode: "heuristic" });
    expect(out.verdicts[file("cover.png")].not_assessed.reasons).toEqual(["the judge could not open the file (no tool reads this format)"]);
  }, spawnBudgetMs(2));

  test("alone, the same answer is no verdict: the gate says the judge gave none", () => {
    const r = gate([file("cover.png"), "--auto", "--with-revisions"], { FAKE_JUDGE_CANNOT_OPEN: "cover.png" });
    expect(seen()).toHaveLength(1);
    expect(r.stderr).toContain("cannot_inspect: no tool reads this format");
    expect(JSON.parse(r.stdout).mode).not.toBe("judge");
  }, spawnBudgetMs(2));
});
