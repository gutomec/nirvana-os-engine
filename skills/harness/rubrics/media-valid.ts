// media-valid.ts — a video or a sound that opens, has a length, and is not
// black or silent from start to end. What else is measured on it (how loud, a
// silence, a still stretch) may be what was asked for, so it goes to the judge
// and to whoever made the file, and never fails it here.
//
// With no ffmpeg on the machine only the first bytes are read: they tell a
// video or a sound from something else saved under its name.
import * as fs from "node:fs";
import * as path from "node:path";
import { canMeasure, measureMedia } from "../lib/media-look.ts";

const at = (head: Buffer, offset: number, text: string): boolean => head.subarray(offset, offset + text.length).toString("latin1") === text;

/** Whether the first bytes are those of a video or a sound of any known container. */
export function opensAsMedia(head: Buffer): boolean {
  return at(head, 4, "ftyp") || at(head, 4, "moov") || at(head, 4, "mdat") || at(head, 4, "wide") || at(head, 0, "RIFF") || at(head, 0, "OggS")
    || at(head, 0, "fLaC") || at(head, 0, "ID3") || head.readUInt32BE(0) === 0x1a45dfa3 || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
}

export async function evaluate({ artifact }: { artifact: string }) {
  const verdict = (broken: string | null, how: string) => ({
    name: "media-valid", passed: !broken, score: broken ? 0 : 1,
    reasoning: broken ? `${path.basename(artifact)}: ${broken}.` : how,
    fix_list: broken ? [`Make ${path.basename(artifact)} again: ${broken}.`] : [] as string[],
  });
  if (canMeasure()) {
    const { broken, measured } = await measureMedia(artifact);
    return verdict(broken, measured.join(" "));
  }
  const head = Buffer.alloc(16);
  const fd = fs.openSync(artifact, "r");
  try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  return verdict(opensAsMedia(head) ? null : "it is not a video or a sound", "It starts as a video or a sound does; there is no ffmpeg on this computer to measure it.");
}
