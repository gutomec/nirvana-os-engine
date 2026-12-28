// media-look.ts — a video as sheets of its scenes, and what a program measures
// on a video or a sound, for whoever made it and for the quality judge.
//
// No model reads a video file as it reads a picture, and few hear one, so a
// video with a black stretch or a song with no sound went out unseen. A frame at
// every cut and every few seconds goes in sheets, by path (media-ref.ts); the
// volume, the clipping, the silences, the black and the still stretches are
// measured with ffmpeg, and the words said are written down by a transcriber.
//
// Only with what this computer already has: nothing is downloaded or installed
// for it. With no ffmpeg nothing is measured, and whoever asked is told.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { depsCache } from "../../_shared/lib/deps-home.ts";
import type { PageShots } from "./page-shots.ts";

export const FILM_EXTS: ReadonlySet<string> = new Set([".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi"]);
export const SOUND_EXTS: ReadonlySet<string> = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".flac"]);
const extOf = (file: string): string => path.extname(file).toLowerCase();
export const isFilm = (file: string): boolean => FILM_EXTS.has(extOf(file));
export const isSound = (file: string): boolean => SOUND_EXTS.has(extOf(file));

export interface MediaMeasure {
  /** Sheets of the scenes of a video, by path, in order. */
  sheets: string[];
  /** What was measured, a line each. */
  measured: string[];
  /** Why the file is no use to anyone, whatever was asked: it does not open, or there is nothing to see or to hear in it. */
  broken: string | null;
}

const PASS_MS = 10 * 60_000;
const NO_FFMPEG = "there is no ffmpeg on this computer";

/** One program to its end. Its words on stderr are what ffmpeg reports with. */
function run(cmd: string, args: string[], cwd?: string): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = "", err = "";
    const child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: PASS_MS, killSignal: "SIGKILL" });
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
    child.on("error", (e) => resolve({ ok: false, out, err: e.message }));
    child.on("close", (code) => resolve({ ok: code === 0, out, err }));
  });
}

/** 0:07.5, 1:02:03. Tenths only where asked: a cut is told by them, a length is not. */
export function clock(seconds: number, tenths = false): string {
  const t = Math.max(0, tenths ? Math.round(seconds * 10) / 10 : Math.round(seconds));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const ss = tenths && s % 1 ? s.toFixed(1).padStart(4, "0") : String(Math.floor(s)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const spans = (list: ReadonlyArray<{ from: number; to: number }>): string => list.map((s) => `${clock(s.from, true)} to ${clock(s.to, true)}`).join(", ");
const all = (text: string, re: RegExp): number[] => [...text.matchAll(re)].map((m) => Number(m[1])).filter(Number.isFinite);

/** Pairs a detector's starts with its ends; one still open runs to the end of the file. */
function stretches(text: string, name: string, seconds: number): Array<{ from: number; to: number }> {
  const ends = all(text, new RegExp(`${name}_end:\\s*(-?[\\d.]+)`, "g"));
  return all(text, new RegExp(`${name}_start:\\s*(-?[\\d.]+)`, "g")).map((from, i) => ({ from: Math.max(0, from), to: Math.min(ends[i] ?? seconds, seconds || Infinity) }));
}

interface Facts { seconds: number; film: { width: number; height: number; fps: number; seconds: number } | null; sound: { seconds: number } | null }

async function factsOf(file: string): Promise<Facts | null> {
  const { ok, out } = await run("ffprobe", ["-v", "error", "-of", "json", "-show_entries",
    "format=duration:stream=codec_type,width,height,avg_frame_rate,duration:stream_side_data=rotation:stream_disposition=attached_pic", file]);
  if (!ok) return null;
  let probe: any;
  try { probe = JSON.parse(out); } catch { return null; }
  const streams: any[] = probe.streams ?? [];
  // The cover of a song is a picture of its own, not a film.
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  if (!v && !a) return null;
  const seconds = Number(probe.format?.duration) || Number(v?.duration) || Number(a?.duration) || 0;
  const turned = Math.abs(Number((v?.side_data_list ?? []).find((d: any) => d.rotation !== undefined)?.rotation ?? 0)) % 180 === 90;
  const [n, d] = String(v?.avg_frame_rate ?? "0/1").split("/").map(Number);
  return {
    seconds,
    film: v ? { width: turned ? v.height : v.width, height: turned ? v.width : v.height, fps: d ? n / d : 0, seconds: Number(v.duration) || seconds } : null,
    sound: a ? { seconds: Number(a.duration) || seconds } : null,
  };
}

/** How the frames share a sheet: large enough to read what is written in them, on a picture a model takes whole. */
function sheetOf(width: number, height: number): { columns: number; rows: number; cell: number } {
  if (height > width * 1.2) return { columns: 5, rows: 2, cell: 360 };
  if (width > height * 1.2) return { columns: 3, rows: 3, cell: 640 };
  return { columns: 4, rows: 2, cell: 480 };
}

/** How long a held shot goes with no frame of it, in seconds. Every cut has its frame at any length. */
const heldFor = (seconds: number): number => (seconds <= 180 ? 2 : seconds <= 1200 ? 5 : 10);

/** One pass over the picture: the sheets (with a folder for them), and where it is black or still. */
async function lookAtFilm(file: string, film: NonNullable<Facts["film"]>, dir: string | null): Promise<{ sheets: string[]; lines: string[]; black: boolean }> {
  const { columns, rows, cell } = sheetOf(film.width, film.height);
  const every = heldFor(film.seconds);
  const detect = "scale=320:-2,blackdetect=d=0.5:pix_th=0.06,freezedetect=n=-60dB:d=5";
  const id = createHash("sha256").update(path.resolve(file)).digest("hex").slice(0, 8);
  const args = ["-hide_banner", "-nostats", "-y", "-i", path.resolve(file)];
  // A frame equal to the one before is dropped: a still title of a minute is one frame, not thirty.
  // The sheets are numbered frames of 25 a second, so no ffmpeg version drops one; it may repeat the last to fill its time.
  const pass = dir
    ? await run("ffmpeg", [...args, "-filter_complex",
      `[0:v:0]split=2[a][b];[a]select='isnan(prev_selected_t)+gt(scene,0.3)+gte(t-prev_selected_t,${every})',mpdecimate,scale=${cell}:-2,showinfo,tile=${columns}x${rows}:padding=6:color=gray,setpts=N/(25*TB)[sheets];[b]${detect}[seen]`,
      "-map", "[sheets]", "-r", "25", "-q:v", "3", `${id}-%04d.jpg`, "-map", "[seen]", "-f", "null", "-"], dir)
    : await run("ffmpeg", [...args, "-map", "0:v:0", "-vf", detect, "-f", "null", "-"]);
  const black = stretches(pass.err, "black", film.seconds);
  const still = stretches(pass.err, "freeze", film.seconds).filter((s) => !black.some((b) => b.from <= s.from + 0.2 && b.to >= s.to - 0.2));
  const lines = [
    ...(black.length ? [`The picture is black from ${spans(black)}.`] : []),
    ...(still.length ? [`The picture stands still from ${spans(still)}.`] : []),
  ];
  const sheets: string[] = [];
  if (dir) {
    const times = all(pass.err, /\bpts_time:\s*(-?[\d.]+)/g);
    const per = columns * rows;
    const made = fs.readdirSync(dir).filter((f) => f.startsWith(`${id}-`) && /-\d{4}\.jpg$/.test(f)).sort();
    for (const repeated of made.splice(Math.ceil(times.length / per))) fs.rmSync(path.join(dir, repeated), { force: true });
    made.forEach((name, i) => {
      const at = times.slice(i * per, (i + 1) * per);
      const mark = (t: number | undefined) => clock(t ?? 0).replace(/:/g, "m");
      const to = path.join(dir, name.replace(/\.jpg$/, `-from-${mark(at[0])}-to-${mark(at.at(-1))}.jpg`));
      fs.renameSync(path.join(dir, name), to);
      sheets.push(to);
      lines.push(`${path.basename(to)}: ${at.length} moment${at.length === 1 ? "" : "s"}, left to right and top to bottom, at ${at.map((t) => clock(t, true)).join(", ")}.`);
    });
    if (sheets.length) lines.push(`There is a moment at each cut and every ${every} seconds of a held shot; one equal to the moment before is left out.`);
    else lines.push("No picture of its scenes could be taken.");
  }
  return { sheets, lines, black: film.seconds - black.reduce((sum, s) => sum + s.to - s.from, 0) < Math.max(0.2, film.seconds * 0.02) };
}

/** One pass over the sound: how loud, where it clips, where nothing is heard. */
async function listen(file: string, seconds: number): Promise<{ lines: string[]; silent: boolean }> {
  const { ok, err } = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-map", "0:a:0", "-af",
    "ebur128=peak=true:framelog=verbose,silencedetect=noise=-50dB:d=2,astats=measure_perchannel=RMS_level:measure_overall=none", "-f", "null", "-"]);
  if (!ok) return { lines: ["The sound could not be measured."], silent: false };
  const loud = all(err, /\bI:\s*(-?[\d.]+) LUFS/g).at(-1) ?? -70;
  const peak = all(err, /\bPeak:\s*(-?[\d.]+) dBFS/g).at(-1) ?? -Infinity;
  if (loud <= -69 || peak < -60) return { lines: ["Nothing is heard in the sound, from start to end."], silent: true };
  const quiet = stretches(err, "silence", seconds);
  const channels = [...err.matchAll(/RMS level dB:\s*(-?inf|-?[\d.]+)/g)].map((m) => (m[1].endsWith("inf") ? -Infinity : Number(m[1])));
  const dead = channels.length === 2 ? channels.findIndex((c) => c < -70) : -1;
  return { silent: false, lines: [
    `Sound: ${loud.toFixed(1)} LUFS on the whole, highest peak ${peak.toFixed(1)} dBTP.${peak >= 0 ? " It passes the limit, so it clips." : ""}${loud < -30 ? " That is very quiet." : ""}`,
    ...(dead >= 0 ? [`Only the ${dead ? "left" : "right"} side has sound.`] : []),
    ...(quiet.length ? [`Silence from ${spans(quiet)}.`] : []),
  ] };
}

/** Models a transcriber here may use, the best for its time first; those of English alone are left out. */
const MODELS = ["ggml-small.bin", "ggml-base.bin", "ggml-large-v3-turbo-q8_0.bin", "ggml-base-q8_0.bin", "ggml-base-q5_1.bin"];

/** The transcriber already on this computer, with a model already on it, or null. */
export function transcriber(which: (bin: string) => string | null = (b) => Bun.which(b), dirs = [depsCache("whisper"), path.join(os.homedir(), ".cache", "hyperframes", "whisper", "models")]): { bin: string; model: string } | null {
  const bin = which("whisper-cli") ?? which("whisper-cpp");
  const model = dirs.flatMap((dir) => MODELS.map((m) => path.join(dir, m))).filter((m) => fs.existsSync(m)).sort((a, b) => MODELS.indexOf(path.basename(a)) - MODELS.indexOf(path.basename(b)))[0];
  return bin && model ? { bin, model } : null;
}

/** What is said, with its times. */
async function wordsOf(file: string): Promise<string> {
  const with_ = transcriber();
  if (!with_) return "What is said was not checked: there is no transcriber on this computer.";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-words-"));
  try {
    const wav = path.join(dir, "sound.wav");
    if (!(await run("ffmpeg", ["-v", "error", "-y", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "16000", wav])).ok) return "What is said could not be checked.";
    const heard = await run(with_.bin, ["-m", with_.model, "-l", "auto", "-np", "-oj", "-of", path.join(dir, "words"), "-f", wav]);
    if (!heard.ok) return "What is said could not be checked.";
    const said = (JSON.parse(fs.readFileSync(path.join(dir, "words.json"), "utf8")).transcription as Array<{ text: string; offsets: { from: number } }>)
      // [Music], (applause): what the transcriber notes, not what is said.
      .map((t) => ({ at: t.offsets.from / 1000, text: t.text.replace(/\[[^\]]*\]|\([^)]*\)|♪/g, "").trim() })).filter((t) => t.text);
    if (!said.length) return "No words are heard.";
    return `Words a transcriber heard (it can mishear a word or a name, or hear words in music): ${said.map((t) => `${clock(t.at)} "${t.text}"`).join(" ")}`;
  } catch { return "What is said could not be checked."; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const has = (bin: string): boolean => !!Bun.which(bin);
export const canMeasure = (): boolean => has("ffmpeg") && has("ffprobe");

/** Measures one video or sound. `sheets`: the folder for the pictures of its scenes; `words`: also write down what is said. */
export async function measureMedia(file: string, opts: { sheets?: string; words?: boolean } = {}): Promise<MediaMeasure> {
  const facts = await factsOf(file);
  if (!facts) return { sheets: [], measured: [], broken: "it does not open as a video or a sound" };
  const { film, sound, seconds } = facts;
  if (isFilm(file) && !film) return { sheets: [], measured: [], broken: "it has no picture" };
  if (!seconds) return { sheets: [], measured: [], broken: "it has no length" };
  const about = film
    ? `${clock(seconds)} long, ${film.width}x${film.height}, ${Math.round(film.fps * 100) / 100} frames a second.`
    : `${clock(seconds)} long.`;
  if (opts.sheets) fs.mkdirSync(opts.sheets, { recursive: true });
  const [seen, heard] = await Promise.all([
    film ? lookAtFilm(file, film, opts.sheets ?? null) : null,
    sound ? listen(file, sound.seconds) : { lines: ["It has no sound track."], silent: true },
  ]);
  const apart = film && sound && !heard.silent ? sound.seconds - film.seconds : 0;
  return {
    sheets: seen?.sheets ?? [],
    measured: [about, ...(seen?.lines ?? []), ...heard.lines,
      ...(Math.abs(apart) > 1 ? [`The sound ends ${Math.abs(apart).toFixed(1)} s ${apart < 0 ? "before" : "after"} the picture.`] : []),
      ...(opts.words && !heard.silent ? [await wordsOf(file)] : [])],
    // A black picture under a sound can be what was asked for (a song, a talk): it is said, and the judge decides.
    broken: !heard.silent ? null : seen?.black ? "its picture is black from start to end, with nothing to hear" : film ? null : "nothing is heard in it, from start to end",
  };
}

/** The videos and sounds among `files`, one after the other (each pass uses the whole processor), in the shape page-shots.ts gives. */
export async function lookAtMedia(files: readonly string[], outDir: string, { pictures = true }: { pictures?: boolean } = {}): Promise<PageShots> {
  const shots = new Map<string, string[]>();
  const measured = new Map<string, string[]>();
  if (!canMeasure()) return { shots, missing: NO_FFMPEG };
  for (const file of files) {
    const look = await measureMedia(file, { words: true, ...(pictures ? { sheets: outDir } : {}) });
    if (look.sheets.length) shots.set(file, look.sheets);
    measured.set(file, look.broken && !look.measured.length ? [`The file is broken: ${look.broken}.`] : look.measured);
  }
  return { shots, measured };
}
