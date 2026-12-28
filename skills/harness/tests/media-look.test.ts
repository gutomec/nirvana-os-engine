// media-look.test.ts — a video or a sound is looked at and measured before it
// goes out, and the judge gets the scenes and the measures, never the bytes.
// What needs ffmpeg is skipped where there is none.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { evaluate, opensAsMedia } from "../rubrics/media-valid.ts";
import { CANNOT_INSPECT, measuredLines, playLines, seenLines, __internal__ } from "../lib/judge.ts";
import { canMeasure, clock, lookAtMedia, measureMedia, transcriber } from "../lib/media-look.ts";
import { mediaRef } from "../../_shared/lib/media-ref.ts";
import { judgeWork, workFiles } from "../lib/work-judge.ts";
import { openPart } from "../lib/work-record.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "media-look-")));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));
const at = (name: string) => path.join(R, name);
const make = (name: string, ...args: string[]) => { expect(spawnSync("ffmpeg", ["-v", "error", "-y", ...args, at(name)]).status).toBe(0); return at(name); };
const lavfi = (source: string) => ["-f", "lavfi", "-i", source];

describe("what is said of a time and of the first bytes", () => {
  test("times", () => {
    expect([clock(7.52), clock(7.52, true), clock(59.97, true), clock(125), clock(3725)]).toEqual(["0:08", "0:07.5", "1:00", "2:05", "1:02:05"]);
  });
  test("a video or a sound is told from another file saved under its name", () => {
    const head = (start: Buffer) => Buffer.concat([start, Buffer.alloc(16)]).subarray(0, 16);
    for (const good of [Buffer.from("\0\0\0\x18ftypmp42", "latin1"), Buffer.from("RIFF"), Buffer.from("ID3"), Buffer.from("OggS"), Buffer.from("fLaC"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from([0xff, 0xfb])]) expect(opensAsMedia(head(good))).toBe(true);
    for (const bad of [Buffer.from("<!doctype html>"), Buffer.alloc(16, 7), Buffer.from("{\"error\":1}")]) expect(opensAsMedia(head(bad))).toBe(false);
  });
  test("the words are written down only with a transcriber and a model already here, never one of English alone", () => {
    const dir = path.join(R, "models");
    fs.mkdirSync(dir, { recursive: true });
    const here = (bin: string) => (bin === "whisper-cli" ? "/bin/whisper-cli" : null);
    fs.writeFileSync(path.join(dir, "ggml-base.en.bin"), "x");
    expect(transcriber(here, [dir])).toBeNull();
    fs.writeFileSync(path.join(dir, "ggml-base.bin"), "x");
    expect(transcriber(here, [dir])).toEqual({ bin: "/bin/whisper-cli", model: path.join(dir, "ggml-base.bin") });
    expect(transcriber(() => null, [dir])).toBeNull();
  });
});

describe.skipIf(!canMeasure())("what is measured", () => {
  test("a film: its scenes in sheets with their times, where it is black or still, and its sound", async () => {
    // 3 s that move, 1 s of black, 6 s of one colour.
    const film = make("film.mp4", ...lavfi("testsrc2=s=640x360:r=25:d=3"), ...lavfi("color=black:s=640x360:r=25:d=1"), ...lavfi("color=blue:s=640x360:r=25:d=6"), ...lavfi("sine=440:d=8"),
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1[v]", "-map", "[v]", "-map", "3:a", "-c:v", "libx264", "-preset", "ultrafast");
    const { shots, measured } = await lookAtMedia([film], at("sheets"));
    const sheets = shots.get(film)!, lines = measured!.get(film)!;
    expect(sheets).toHaveLength(1);
    expect(path.basename(sheets[0])).toMatch(/-0001-from-0m00-to-0m0\d\.jpg$/);
    expect(fs.readFileSync(sheets[0]).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(lines[0]).toBe("0:10 long, 640x360, 25 frames a second.");
    expect(lines.join("\n")).toMatch(/black from 0:03(\.\d)? to 0:04/);
    expect(lines.join("\n")).toMatch(/stands still from 0:04(\.\d)? to 0:10/);
    expect(lines.join("\n")).toMatch(/moments?, left to right and top to bottom, at 0:00, 0:02, 0:03/);
    expect(lines.join("\n")).toMatch(/LUFS on the whole/);
    expect(lines.join("\n")).toMatch(/The sound ends 2\.0 s before the picture\./);
    // Every sheet is one of the film's: none is repeated, none is left behind.
    expect(fs.readdirSync(at("sheets"))).toHaveLength(1);
  }, 60_000);

  test("a sound: clipping, a side with nothing, a silence in the middle", async () => {
    const one = make("one.wav", ...lavfi("sine=440:d=2,volume=30dB"), "-af", "apad=pad_dur=4,pan=stereo|c0=c0|c1=0*c0");
    const { measured, broken } = await measureMedia(one);
    expect(broken).toBeNull();
    expect(measured.join("\n")).toContain("so it clips");
    expect(measured.join("\n")).toContain("Only the left side has sound.");
    expect(measured.join("\n")).toMatch(/Silence from 0:02(\.\d)? to 0:06/);
  }, 60_000);

  test("broken is only what is no use to anyone: a black picture under a sound can be what was asked for", async () => {
    const mute = make("mute.wav", ...lavfi("anullsrc=r=44100:cl=stereo"), "-t", "1");
    const dark = make("dark.mp4", ...lavfi("color=black:s=320x180:d=1"), "-c:v", "libx264");
    const song = make("song.mp4", ...lavfi("color=black:s=320x180:d=1"), ...lavfi("sine=440:d=1"), "-c:v", "libx264");
    fs.writeFileSync(at("fake.mp4"), Buffer.alloc(4096, 7));
    const passed = async (file: string) => (await evaluate({ artifact: file })).passed;
    expect(await Promise.all([passed(mute), passed(dark), passed(song), passed(at("fake.mp4"))])).toEqual([false, false, true, false]);
  }, 60_000);
});

describe("what the judge is told", () => {
  fs.writeFileSync(at("clip.mp4"), Buffer.from("\0\0\0\x18ftypmp42 not a real film", "latin1"));
  fs.writeFileSync(at("talk.mp3"), Buffer.from("ID3 not a real sound"));
  fs.writeFileSync(at("sheet.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
  const film = mediaRef(at("clip.mp4"))!, sound = mediaRef(at("talk.mp3"))!, sheet = mediaRef(at("sheet.jpg"))!;

  test("a film comes with its scenes, a sound with its measures, and neither is left without a verdict for not playing", () => {
    expect(seenLines([sheet], film).join("\n")).toContain("Sheets of the scenes of this video");
    expect(seenLines([sheet]).join("\n")).toContain("Pictures of this page");
    expect(measuredLines(["0:20 long."], sound)[0]).toContain("Measured on this sound");
    expect(playLines(film, true)[0]).toContain(`never answer ${CANNOT_INSPECT}`);
    expect(playLines(sound, true)[0]).toContain("say nothing of what only an ear tells");
    // With nothing measured the judge has only the file: it says it cannot open it.
    expect(playLines(film, false)).toEqual([]);
    const message = __internal__.buildUserMessage({ rubric: { name: "video" } as never, artifact: "", media: film, seen: [sheet], measured: ["0:16 long."], brief: "A film." });
    for (const said of [film.path, sheet.path, "0:16 long.", "A film."]) expect(message).toContain(said);
    expect(message).not.toContain("not a real film");
  });

  test("the final check of a work gets both, and opens the scenes by path", async () => {
    const root = path.join(R, "delivery");
    fs.mkdirSync(root, { recursive: true });
    for (const name of ["clip.mp4", "talk.mp3"]) fs.writeFileSync(path.join(root, name), Buffer.concat([fs.readFileSync(at(name)), Buffer.alloc(600, 1)]));
    const part = openPart(path.join(R, "work"), { project: "ad", run_id: null, outputs_root: root, project_root: R, workers: [{ kind: "agent-x", slug: "agent-x", dir: root, session_file: null }], brief: "An ad and its voice." });
    const files = workFiles([part], "visual");
    expect(files.filter((f) => f.judged).map((f) => f.label).sort()).toEqual(["clip.mp4", "talk.mp3"]);
    const sent: Array<{ message: string; read: string[] }> = [];
    const driver = { runtimeAvailable: () => true, callHostAgentAsync: async (_: string, message: string, o: { readFiles?: string[] }) => { sent.push({ message, read: o.readFiles ?? [] }); return { text: JSON.stringify({ problems: [], fixed: [] }), host: "fake", exit_code: 0 }; } };
    await judgeWork({ request: "An ad.", parts: [part], files, now: files, open: [], scope: "visual", shotsDir: R }, {
      __testDriver: driver as never, __testRuntimeRules: { loadRuntimeRules: () => [], decideRuntime: () => null, detectSessionHost: () => null } as never, nextId: () => "P1", againMs: 1,
      __play: async (played) => ({ shots: new Map([[played.find((p) => p.endsWith(".mp4"))!, [sheet.path]]]), measured: new Map(played.map((p) => [p, [`measured ${path.basename(p)}`]])) }),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].read).toContain(sheet.path);
    for (const said of ["measured clip.mp4", "measured talk.mp3", "Sheets of the scenes", "When your file-reading tool plays sound"]) expect(sent[0].message).toContain(said);
  });
});
