#!/usr/bin/env bun
// media.ts — `nrv media`: the image, video and speech providers and the media
// tools this machine has, detected offline (lib/media-capabilities.ts). Nothing
// is called and no key value is printed.
//
//   nrv media [--format=json]
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { detectMediaCapabilities, renderMediaCapabilities } from "../../_shared/lib/media-capabilities.ts";

const USAGE = [
  "usage: nrv media [--format=json]",
  "",
  "What this machine can make besides text: image, video and speech providers",
  "(API key names, MCP servers configured for the runtimes, programs on PATH)",
  "and the media tools (ffmpeg, Playwright browsers, whisper, ...). Offline:",
  "nothing is called, nothing is spent, no key value is printed.",
].join("\n");

const { flags } = parseArgs();
if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }
const caps = detectMediaCapabilities({ cwd: process.cwd() });
console.log(flags.format === "json" || flags.json ? JSON.stringify(caps, null, 2) : renderMediaCapabilities(caps));
process.exit(EXIT.OK);
