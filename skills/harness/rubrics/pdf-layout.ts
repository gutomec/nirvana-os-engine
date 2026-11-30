// pdf-layout.ts — measures where the words of a PDF landed on the page, and
// fails it when two words print over each other or a word runs off the page.
//
// pdf-valid reads the file's structure and the gate gives a model judge no
// text for a PDF, so nothing looked at the printed page itself. Seen on
// 2026-11-29: a résumé shipped with a URL printed across the next card's
// label, and the gate approved it twice, because the only overflow check
// read a flag the worker had written about its own file. The words' boxes
// come from the PDF's text layer (`pdftotext -bbox`, poppler), so this is a
// measured fact about the delivered file, never a report about it.
//
// No pdftotext on the machine, or quality_gate.pdf_layout off: the rubric is
// skipped, never failed. Like html-layout, a finding is not serious: it goes
// back for correction, and if it survives the rounds the delivery ships with
// reservations that name it.
import { spawnSync } from "node:child_process";
import { resolveSetting } from "../../_shared/lib/settings.ts";

export interface PdfWord { text: string; x0: number; y0: number; x1: number; y1: number }
export interface PdfPage { number: number; width: number; height: number; words: PdfWord[] }

const skipped = (reasoning: string) => ({ name: "pdf-layout", passed: true, skipped: true, score: 1, reasoning, fix_list: [] as string[] });

const num = (attrs: string, key: string) => Number(new RegExp(`${key}="([-0-9.]+)"`).exec(attrs)?.[1] ?? NaN);
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** The pages and word boxes of `pdftotext -bbox` output. Pure, so it is tested without poppler. */
export function parseBbox(xhtml: string): PdfPage[] {
  const pages: PdfPage[] = [];
  const pageRe = /<page\b([^>]*)>([\s\S]*?)<\/page>/g;
  for (let m: RegExpExecArray | null, n = 1; (m = pageRe.exec(xhtml)); n++) {
    const words: PdfWord[] = [];
    const wordRe = /<word\b([^>]*)>([\s\S]*?)<\/word>/g;
    for (let w: RegExpExecArray | null; (w = wordRe.exec(m[2]));) {
      const word = { text: unescape(w[2].trim()), x0: num(w[1], "xMin"), y0: num(w[1], "yMin"), x1: num(w[1], "xMax"), y1: num(w[1], "yMax") };
      if (word.text && [word.x0, word.y0, word.x1, word.y1].every(Number.isFinite)) words.push(word);
    }
    pages.push({ number: n, width: num(m[1], "width"), height: num(m[1], "height"), words });
  }
  return pages;
}

/** Two words print over each other when their boxes share more than 1 pt across
 *  and most of the shorter one's height: kerning and tight leading never do.
 *  Only words of a similar size are compared: a display numeral's box takes in
 *  the room above and below its glyphs, so it covers the caption under it on
 *  the page's text layer while the print is clean (a stat row, a cover title). */
function overlap(a: PdfWord, b: PdfWord): boolean {
  const ha = a.y1 - a.y0, hb = b.y1 - b.y0;
  if (Math.max(ha, hb) > 1.6 * Math.min(ha, hb)) return false;
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  // A quarter of the narrower word: full-width punctuation in Chinese and the
  // joined glyphs of Devanagari overlap their neighbour by a few points.
  return w > Math.max(1, 0.25 * Math.min(a.x1 - a.x0, b.x1 - b.x0)) && h > 0.5 * Math.min(ha, hb);
}

/** A word worth measuring holds a letter or a digit: rules of dots and
 *  underscores, and the debris of a scanned page, are not text. */
const measurable = (w: PdfWord) => /[\p{L}\p{N}]/u.test(w.text) && !rotated(w);

/** Text set at an angle (a diagonal watermark, a spine label) gets a box that
 *  is about as tall as it is wide, and it is meant to cross the page's text.
 *  A level word of four or more characters is at least twice as wide as tall. */
const rotated = (w: PdfWord) => [...w.text].length >= 4 && w.y1 - w.y0 > 0.6 * (w.x1 - w.x0);

const short = (s: string) => (s.length > 40 ? `${s.slice(0, 37)}...` : s);

/** The verdict for a set of pages: pure, so it is tested without poppler. */
export function pdfLayoutVerdict(pages: PdfPage[]) {
  const collisions: string[] = [];
  const offPage: string[] = [];
  for (const p of pages) {
    const ws = p.words.filter(measurable).sort((a, b) => a.x0 - b.x0);
    for (let i = 0; i < ws.length; i++) {
      for (let j = i + 1; j < ws.length && ws[j].x0 < ws[i].x1; j++) {
        if (overlap(ws[i], ws[j])) collisions.push(`page ${p.number}: "${short(ws[i].text)}" prints over "${short(ws[j].text)}" at x ${Math.round(ws[j].x0)} pt, y ${Math.round(ws[j].y0)} pt`);
      }
    }
    if (Number.isFinite(p.width) && Number.isFinite(p.height)) {
      for (const w of p.words) {
        if (w.x0 < -1 || w.y0 < -1 || w.x1 > p.width + 1 || w.y1 > p.height + 1) offPage.push(`page ${p.number}: "${short(w.text)}" runs off the page (box ${Math.round(w.x0)},${Math.round(w.y0)} to ${Math.round(w.x1)},${Math.round(w.y1)} pt on a ${Math.round(p.width)} x ${Math.round(p.height)} pt page)`);
      }
    }
  }
  const fix_list: string[] = [];
  if (collisions.length) fix_list.push(`Text prints over other text in ${collisions.length} place(s): ${collisions.slice(0, 5).join("; ")}. Let the long word wrap inside its box (break points, overflow-wrap: anywhere, max-width: 100%) or give the box room, then print the PDF again.`);
  if (offPage.length) fix_list.push(`Text runs off the page in ${offPage.length} place(s): ${offPage.slice(0, 5).join("; ")}. Keep every line inside the page's printable area.`);
  const words = pages.reduce((n, p) => n + p.words.length, 0);
  const passed = fix_list.length === 0;
  return {
    name: "pdf-layout",
    passed,
    score: passed ? 1 : 0.5,
    reasoning: passed
      ? `${words} words on ${pages.length} page(s) measured: none prints over another and none runs off the page.`
      : fix_list.join(" "),
    fix_list,
  };
}

export async function evaluate(args: { artifact: string; content?: string; offline?: boolean }) {
  if (!resolveSetting("quality_gate.pdf_layout").value) return skipped("quality_gate.pdf_layout is off");
  let r;
  try {
    r = spawnSync("pdftotext", ["-bbox", args.artifact, "-"], { windowsHide: true, encoding: "utf8", timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  } catch { return skipped("pdftotext (poppler) is not on this machine"); }
  if (r.error) return skipped("pdftotext (poppler) is not on this machine");
  if (r.status !== 0 && /Usage:/.test(r.stderr || "") && !/-bbox/.test(r.stderr || "")) return skipped("this pdftotext has no -bbox (xpdf); the measure needs poppler's");
  if (r.status !== 0) return skipped(`pdftotext could not read the file: ${(r.stderr || "").trim().slice(0, 200)}`);
  const pages = parseBbox(r.stdout || "");
  if (!pages.some((p) => p.words.length)) return skipped("the PDF has no text layer to measure");
  return pdfLayoutVerdict(pages);
}
