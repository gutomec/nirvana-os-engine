// page-shots.test.ts — the pictures of a page, taken with the machine's own
// browser. Skipped where there is none; the last test needs no browser.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findChrome } from "../../_shared/lib/find-chrome.ts";
import { shootPages } from "../lib/page-shots.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "page-shots-")));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));
const page = (name: string, body: string) => { const file = path.join(R, name); fs.writeFileSync(file, `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body style="margin:0">${body}</body></html>`); return file; };
/** Width and height of a PNG, from its header. */
const sizeOf = (file: string) => { const b = fs.readFileSync(file); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };

describe.skipIf(!findChrome())("shootPages", () => {
  test("a page in pieces, on a computer and on a phone; a short one is one picture each; the profile is not left behind", async () => {
    // A temporary folder of its own: other tests take pictures at the same time.
    const temporary = fs.mkdirSync(path.join(R, "tmp"), { recursive: true })!;
    const before = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    Object.assign(process.env, { TMPDIR: temporary, TEMP: temporary, TMP: temporary });
    const tall = page("tall.html", '<div style="height:4000px;background:linear-gradient(red,blue)"></div>');
    const short = page("short.html", "<h1>Short</h1>");
    const { shots, missing } = await shootPages([tall, short], path.join(R, "out"));
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    expect(missing).toBeUndefined();
    expect(shots.get(tall)!.map(sizeOf)).toEqual([[1440, 1800], [1440, 1800], [1440, 400], [390, 1500], [390, 1500], [390, 1000]]);
    expect(shots.get(short)!.map((f) => sizeOf(f)[0])).toEqual([1440, 390]);
    expect(fs.readdirSync(temporary)).toEqual([]);
  }, 60_000);

  test("what only shows once it is scrolled to is in the picture", async () => {
    const hidden = page("reveal.html", `<div style="height:2500px"></div><div id="r" style="display:none;height:2000px"></div>
      <script>new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && (document.getElementById("r").style.display = "block")).observe(document.body.appendChild(document.createElement("i")))</script>`);
    const { shots } = await shootPages([hidden], path.join(R, "reveal"));
    expect(shots.get(hidden)!.filter((f) => f.includes("desktop")).map(sizeOf).reduce((sum, [, h]) => sum + h, 0)).toBeGreaterThan(4000);
  }, 60_000);

  test("what shows a moment after it is scrolled to is in the picture too", async () => {
    const late = page("late.html", `<div style="height:2500px"></div><div id="r" style="display:none;height:2000px"></div>
      <script>new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setTimeout(() => (document.getElementById("r").style.display = "block"), 400)).observe(document.body.appendChild(document.createElement("i")))</script>`);
    const { shots } = await shootPages([late], path.join(R, "late"));
    expect(shots.get(late)!.filter((f) => f.includes("desktop")).map(sizeOf).reduce((sum, [, h]) => sum + h, 0)).toBeGreaterThan(4000);
  }, 60_000);

  test("a very tall page is seen to its last line, with what shows only when it is scrolled to", async () => {
    const book = page("book.html", `<div style="height:59000px;background:linear-gradient(red,blue)"></div><div style="height:1000px" id="last"></div>
      <script>new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && (document.getElementById("last").style.height = "2000px")).observe(document.body.appendChild(Object.assign(document.createElement("i"), { style: "position:absolute;top:57000px;height:9px;width:9px" })))</script>`);
    const { shots } = await shootPages([book], path.join(R, "book"));
    const tall = (name: string) => shots.get(book)!.filter((f) => f.includes(name)).map(sizeOf).reduce((sum, [, h]) => sum + h, 0);
    expect([tall("desktop"), tall("phone")]).toEqual([61_000, 61_000]);
  }, 90_000);

  test("what a program tells of a page: the phone widths, the pictures, the links and its own code", async () => {
    fs.writeFileSync(path.join(R, "there.html"), "<p>here</p>");
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
    const good = page("good.html", `<a href="#end">down</a><a href="there.html?x=1#y">next</a><a href="https://example.com/x">out</a><a href="mailto:a@b.co">write</a><img src="${pixel}"><div style="overflow-x:auto"><table style="width:900px"><tr><td>wide on purpose</td></tr></table></div><p id="end">end</p>`);
    const bad = page("bad.html", `<div class="hero" style="width:380px">Prices for the whole year</div><a href="#nowhere">x</a><a href="gone.html">y</a><img src="missing.png" alt="team"><script>null.start()</script>`);
    const { shots, measured } = await shootPages([good, bad], path.join(R, "measured"), { pictures: false });
    expect(shots.size).toBe(0);
    expect(measured!.get(good)).toEqual([
      "At 320, 360, 412 px wide nothing passes the edge of the screen.",
      "Every picture of the delivery on the page loaded.",
      "Every link inside the page and every file it points at is there.",
    ]);
    const told = measured!.get(bad)!;
    expect(told.slice(0, 2)).toEqual([
      'At 320 px wide the page is 60 px wider than the screen, and scrolls sideways: <div.hero> "Prices for the whole year".',
      'At 360 px wide the page is 20 px wider than the screen, and scrolls sideways: <div.hero> "Prices for the whole year".',
    ]);
    expect(told[2]).toBe("Pictures of the delivery that did not load: missing.png.");
    expect(told[3]).toBe("Links and files the page points at that are not there: #nowhere, gone.html.");
    expect(told[4]).toContain("The page's own code stopped with an error: TypeError");
  }, 60_000);
});

test("with no browser that starts, it says so and takes no picture", async () => {
  const before = process.env.PUPPETEER_EXECUTABLE_PATH;
  process.env.PUPPETEER_EXECUTABLE_PATH = process.execPath;
  try {
    const { shots, missing } = await shootPages([page("a.html", "a")], path.join(R, "none"));
    expect(shots.size).toBe(0);
    expect(missing).toContain("the browser could not start");
  } finally { if (before === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH; else process.env.PUPPETEER_EXECUTABLE_PATH = before; }
}, 60_000);
