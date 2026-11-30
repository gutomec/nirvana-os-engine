// pdf-layout.test.ts — a PDF whose words print over each other or run off the
// page fails the gate on the measured boxes of its text layer. The verdict is
// tested on boxes; the live run needs pdftotext (poppler) and is skipped without it.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { evaluate, parseBbox, pdfLayoutVerdict, type PdfPage } from "../rubrics/pdf-layout.ts";
import { ALWAYS_RUBRICS, rubricsForExt } from "../scripts/quality-gate.ts";
import { SERIOUS_RUBRICS } from "../lib/delivery-pipeline.ts";
import { settledCriteriaNote } from "../lib/program-checks.ts";

const page = (words: PdfPage["words"]): PdfPage => ({ number: 1, width: 595, height: 842, words });
const word = (text: string, x0: number, y0: number, x1: number, y1: number) => ({ text, x0, y0, x1, y1 });

describe("the PDF layout verdict", () => {
  test("the card row of 2026-11-29: a URL printed across the next card's label fails", () => {
    const xhtml = fs.readFileSync(path.join(import.meta.dir, "fixtures/pdf-layout/card-row.bbox.html"), "utf8");
    const v = pdfLayoutVerdict(parseBbox(xhtml));
    expect(v.passed).toBe(false);
    expect(v.fix_list[0]).toContain("GITHUB.COM/GUTOMEC/PROSPECTEEZY");
    expect(v.fix_list[0]).toContain("TYPESCRIPT");
  });

  test("words side by side on a line, and lines set tight, pass", () => {
    const v = pdfLayoutVerdict([page([
      word("Built", 40, 100, 62, 110), word("eleven", 62.4, 100, 90, 110),
      word("named", 40, 109.5, 70, 119.5),
    ])]);
    expect(v.passed).toBe(true);
  });

  test("a display numeral over its caption, a rotated watermark and a rule of dots are not text collisions", () => {
    const v = pdfLayoutVerdict([page([
      word("48", 150, 160, 180, 200), word("cargos", 150, 195, 180, 203),
      word("CONFIDENCIAL", 100, 300, 300, 500), word("Saidjur", 120, 400, 150, 410),
      word("......", 40, 600, 90, 610), word("Name", 60, 600, 85, 610),
    ])]);
    expect(v.passed).toBe(true);
  });

  test("a word past the page's edge fails", () => {
    const v = pdfLayoutVerdict([page([word("overflow", 560, 100, 610, 110)])]);
    expect(v.passed).toBe(false);
    expect(v.fix_list[0]).toContain("runs off the page");
  });

  test("it runs on every PDF beside pdf-valid, and a finding goes back for correction without being serious", () => {
    expect(rubricsForExt(".pdf")).toEqual(["pdf-valid", "pdf-layout"]);
    expect(ALWAYS_RUBRICS.has("pdf-layout")).toBe(true);
    expect(SERIOUS_RUBRICS.has("pdf-layout")).toBe(false);
  });

  test("a file pdftotext cannot read is skipped, never failed", async () => {
    const v = await evaluate({ artifact: path.join(import.meta.dir, "fixtures/pdf-layout/missing.pdf") });
    expect(v.passed).toBe(true);
    expect((v as { skipped?: boolean }).skipped).toBe(true);
  });
});

describe("criteria a program decides", () => {
  test("the judge may still report a defect it sees in the content", () => {
    const note = settledCriteriaNote([{ id: "pdf_no_overflow_clip", description: "no clipped text", run: "/x.ts", args: [] } as any]);
    expect(note).toContain("yours to report at its full severity");
    expect(note).not.toContain("They are not yours to judge");
  });
});

// Poppler's pdftotext, the one with -bbox. Windows runners carry xpdf's, which has
// no -bbox: there the rubric skips, and these tests have nothing to measure.
const help = spawnSync("pdftotext", ["-h"], { encoding: "utf8" });
const hasPoppler = help.error === undefined && /-bbox\b/.test(`${help.stdout}${help.stderr}`);
describe.skipIf(!hasPoppler)("on a real PDF", () => {
  test("a clean PDF passes", async () => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "pdf-layout-"));
    const pdf = path.join(dir, "clean.pdf");
    // Smallest valid one-line PDF, written by hand: Helvetica, "Hello world" at 72,720.
    const stream = "BT /F1 12 Tf 72 720 Td (Hello world) Tj ET";
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let body = "%PDF-1.4\n"; const offs: number[] = [];
    objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = body.length;
    body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    fs.writeFileSync(pdf, body, "latin1");
    const v = await evaluate({ artifact: pdf });
    expect(v.passed).toBe(true);
    expect(v.reasoning).toContain("2 words");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
