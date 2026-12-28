// media-ref.ts — a media or binary file travels by reference, never by its bytes.
//
// The project's rule (2026-12-15): an image, video, audio, PDF or any other
// binary file handed to a model, in a dispatch, a brief, a handoff, a revision
// or a quality-gate judge call, goes as its absolute path with its type and
// size. Never its bytes, never base64, and never an empty stand-in that drops
// which file it was.
//
// The empty stand-in is what the quality gate used to send: an image or a PDF
// reached the judge as an empty artifact with no path, so the judge listed the
// whole delivery folder and audited every image in it with shell and Python
// scripts, once per image, about forty times in a row on one book. A video or
// an audio file was worse: it was read as UTF-8 text and its bytes went into
// the prompt.
import * as fs from "node:fs";
import * as path from "node:path";

/** What a model receives for a media or binary file in place of its content. */
export interface MediaRef {
  /** Absolute path of the file on this machine. */
  path: string;
  /** MIME type from the extension, or application/octet-stream. */
  type: string;
  size_bytes: number;
}

/** Media and binary formats known by extension: never opened to be sniffed. */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".bmp": "image/bmp", ".tif": "image/tiff",
  ".tiff": "image/tiff", ".avif": "image/avif", ".heic": "image/heic", ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime", ".webm": "video/webm",
  ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac",
  ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/opus", ".flac": "audio/flac",
  ".zip": "application/zip", ".gz": "application/gzip", ".tgz": "application/gzip",
  ".tar": "application/x-tar", ".7z": "application/x-7z-compressed",
  ".epub": "application/epub+zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};

/** Text formats known by extension: read as text, as they always were, even
 *  when a file of them is not valid UTF-8 (a Latin-1 report stays a report). */
const TEXT_EXTS: ReadonlySet<string> = new Set([
  ".md", ".markdown", ".txt", ".fountain", ".json", ".yaml", ".yml", ".html", ".htm",
  ".css", ".ts", ".js", ".mjs", ".cjs", ".py", ".csv", ".tsv", ".xml",
]);

/** How much of a file of another extension is read to tell text from binary. */
const SNIFF_BYTES = 8_000;

/** True when the file holds no text a prompt could carry: a known media or
 *  binary extension, or, for an extension known as neither media nor text, a
 *  NUL byte or bytes that are not UTF-8 in its first 8,000 bytes. A file that
 *  cannot be read is not called binary here: whoever reads it next reports the
 *  error. */
export function isMediaOrBinary(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  if (MEDIA_TYPES[ext]) return true;
  if (TEXT_EXTS.has(ext)) return false;
  let head: Buffer;
  try {
    const fd = fs.openSync(file, "r");
    try {
      head = Buffer.alloc(SNIFF_BYTES);
      head = head.subarray(0, fs.readSync(fd, head, 0, SNIFF_BYTES, 0));
    } finally { fs.closeSync(fd); }
  } catch { return false; }
  if (head.includes(0)) return true;
  // `stream: true`: a character cut at the end of the sample is not an error.
  try { new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true }); return false; }
  catch { return true; }
}

/** True for a font: a file no model opens, seen only in what is written with it. */
export function isFont(file: string): boolean {
  return (MEDIA_TYPES[path.extname(file).toLowerCase()] ?? "").startsWith("font/");
}

/** The reference a media or binary file travels as, or null for a text file
 *  (and for a file that cannot be read). */
export function mediaRef(file: string): MediaRef | null {
  if (!isMediaOrBinary(file)) return null;
  let size: number;
  try { size = fs.statSync(file).size; } catch { return null; }
  return {
    path: path.resolve(file),
    type: MEDIA_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    size_bytes: size,
  };
}
