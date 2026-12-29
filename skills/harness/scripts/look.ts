#!/usr/bin/env bun
// look.ts — `nrv look`: the pictures of a page as a computer and a phone show
// it, or of the scenes of a video, for whoever made it to look at before
// delivering, and what a program measures on it or on a sound (lib/page-shots.ts,
// lib/media-look.ts). No model is called.
//
//   nrv look <page.html|video|sound|http://localhost:…>... [--format=json]
//
// A worker's pictures go to the folder its run gives (NIRVANA_LOOK_DIR) and are
// removed with it. Outside a run they stay a day, for the next look to remove.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { isFilm, isSound, lookAtMedia } from "../lib/media-look.ts";
import { LOCAL_PAGE, shootPages } from "../lib/page-shots.ts";

const USAGE = [
  "usage: nrv look <page.html|video|sound|http://localhost:PORT/...>... [--format=json]",
  "",
  "Takes the pictures of a page you made, whole, as a computer (1440 px) and a",
  "phone (390 px) show it, and measures it: what passes the edge of a phone's",
  "screen, pictures that did not load, links that lead nowhere, errors of its own",
  "code. Prints the path of each picture: open them and look. A page that needs a",
  "server is given by its address on this computer.",
  "",
  "Of a video: sheets of its scenes (a moment at each cut and every few seconds),",
  "where it is black or still, and its sound. Of a sound: how loud it is, whether it",
  "clips, where it is silent and, with a transcriber already on this computer, the",
  "words said. It needs ffmpeg and downloads nothing. No model is called.",
].join("\n");
const DAY_MS = 86_400_000;

const { flags, positional } = parseArgs();
if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }
if (!positional.length) { console.error(USAGE); process.exit(EXIT.INVALID_ARGS); }
const played = (p: string) => isFilm(p) || isSound(p);
const wrong = positional.filter((p) => !LOCAL_PAGE.test(p) && !((/\.html?$/i.test(p) || played(p)) && fs.existsSync(p)));
if (wrong.length) {
  console.error(`nrv look: not an HTML file, a video or a sound here, nor a page of this computer: ${wrong.join(", ")}`);
  process.exit(EXIT.INVALID_ARGS);
}

for (const name of process.env.NIRVANA_LOOK_DIR ? [] : fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("nrv-look-"))) {
  const old = path.join(os.tmpdir(), name);
  try { if (Date.now() - fs.statSync(old).mtimeMs > DAY_MS) fs.rmSync(old, { recursive: true, force: true }); } catch { /* another look removed it */ }
}
const dir = process.env.NIRVANA_LOOK_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "nrv-look-"));
const none = { shots: new Map<string, string[]>(), measured: undefined, missing: undefined };
const web = positional.filter((p) => !played(p)), media = positional.filter(played);
const looks = await Promise.all([web.length ? shootPages(web, dir) : none, media.length ? lookAtMedia(media, dir) : none]);
const missing = looks.flatMap((l) => l.missing ?? []).join("; ");
const pages = positional.map((page) => ({ page, pictures: looks.flatMap((l) => l.shots.get(page) ?? []), measured: looks.flatMap((l) => l.measured?.get(page) ?? []) }));
if (flags.format === "json" || flags.json) console.log(JSON.stringify({ pages, ...(missing ? { missing } : {}) }, null, 2));
else {
  for (const { page, pictures, measured: lines } of pages.filter((p) => p.pictures.length || p.measured.length)) {
    console.log([pictures.length ? `${page}: open each picture, ${isFilm(page) ? "in order" : "top to bottom"}.` : `${page}:`, ...pictures.map((p) => `- ${p}`), "Measured:", ...lines.map((l) => `- ${l}`)].join("\n"));
  }
  if (missing) console.log(`Not looked at: ${missing}. Go on by the ${web.length ? "code" : "file you made, and say in your answer that it was not measured"}.`);
}
process.exit(pages.some((p) => p.pictures.length || p.measured.length) ? EXIT.OK : EXIT.FAILURES);
