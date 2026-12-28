// light-text.ts — a text file as a model reads it: whole, without the bytes
// embedded in it.
//
// A page delivered as one file carries its pictures and fonts inside, as
// base64. Of sixty deliveries of December 2026, six pages of 2 to 4 MB reached
// the quality judge with all of it and the call failed, and pages of 6 to 18 MB
// given by path could not be opened. What a model has to read in them is about
// a hundred kilobytes: the rest is bytes no model reads (media-ref.ts).
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** An embedded file shorter than this stays: a small icon costs less than its description. */
export const EMBEDDED_MIN_CHARS = 1_000;
const EMBEDDED = new RegExp(`data:([\\w.+-]+/[\\w.+-]+)?((?:;[\\w.+-]+=[\\w.+-]+)*);base64,([A-Za-z0-9+/_-]{${EMBEDDED_MIN_CHARS},}={0,2})`, "g");

/** The text with each embedded file replaced by its type and size. The same text when it holds none. */
export function withoutEmbedded(text: string): string {
  if (!text.includes(";base64,")) return text;
  return text.replace(EMBEDDED, (_whole, type: string | undefined, _params: string, bytes: string) =>
    `data:${type ?? "application/octet-stream"};base64,[embedded file of ${Math.max(1, Math.round(Buffer.byteLength(bytes) * 0.75 / 1024))} KB, left out of this reading]`);
}

/** The pictures embedded in a text, each once, written into `dir` as files a
 *  model can open: for a page no browser here could show. */
export function embeddedPictures(text: string, dir: string, stem: string): string[] {
  const files = new Map<string, string>();
  for (const [, type, , bytes] of text.matchAll(EMBEDDED)) {
    if (!type?.startsWith("image/")) continue;
    const name = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    if (files.has(name)) continue;
    const file = path.join(dir, `${stem}-${name}.${type.slice(6).replace("jpeg", "jpg").replace("svg+xml", "svg").replace(/[^a-z0-9]/g, "")}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, Buffer.from(bytes, "base64"));
    files.set(name, file);
  }
  return [...files.values()];
}
