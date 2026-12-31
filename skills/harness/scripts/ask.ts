#!/usr/bin/env bun
// ask.ts — a question to one mind-clone of the library.
//
//   nrv ask <clone> "<question>" --answer   the clone answers here, on the runtime in use
//   nrv ask <clone> "<question>"            the clone's prompt in a file, to give to any runtime
//   nrv ask <clone> "<question>" --stdout   the same prompt, printed
//
// `--answer` is one call to a runtime (`nrv exec`, which takes --runtime,
// --model and --effort), so it is asked for and never the default: an agent
// that calls `nrv ask` reads the prompt and speaks as the clone itself.

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { harnessLogsDir } from "../../_shared/lib/log-paths.ts";
import { BUN_BIN, paths } from "../../_shared/lib/bun-helpers.ts";
import { resolveScope } from "../../_shared/lib/scope.ts";
import { closestWords } from "../../_shared/lib/closest.ts";
import { emptyLibraryHint, filterWords, matchesWords } from "../../_shared/lib/list-filter.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const ANSI = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m",
  lime: "\x1b[38;5;154m", red: "\x1b[31m", magenta: "\x1b[35m",
};
const noColor = process.argv.includes("--no-color") || !process.stdout.isTTY;
function c(color: keyof typeof ANSI, s: string): string {
  return noColor ? s : `${ANSI[color]}${s}${ANSI.reset}`;
}

const positional = process.argv.slice(2).filter(a => !a.startsWith("--"));
const slug = positional[0];
const question = positional.slice(1).join(" ");
const writeFile = !process.argv.includes("--stdout");
const answer = process.argv.includes("--answer");

if (!slug) {
  console.error("Usage: nrv ask <mind-clone> \"<question>\" [--answer | --stdout]");
  console.error("");
  console.error("  --answer       the mind-clone answers here, on the runtime in use (also --runtime=, --model=, --effort=)");
  console.error("  --stdout       print its prompt, to give to a runtime yourself");
  console.error("  with neither   its prompt is written to a file");
  console.error("");
  console.error("Examples:");
  console.error("  nrv ask ray-dalio \"Should I bootstrap or raise?\" --answer");
  console.error("  nrv ask rory-sutherland \"Critique this headline: ...\"");
  console.error("");
  console.error("To list the available clones: nrv list-clones");
  process.exit(2);
}

if (answer && !question) {
  console.error(`Say what to ask: nrv ask ${slug} "<question>" --answer`);
  process.exit(2);
}

// The clone roots of the resolved scope, the project's first, as list-clones and dispatch read them.
const roots = (() => { try { return resolveScope().mindCloneDirs; } catch { return []; } })();
if (!roots.length) roots.push((paths as Record<string, string>).DNA_LIBRARY);
const isClone = (dir: string) => fs.existsSync(path.join(dir, "MANIFEST.yaml"));
const cloneDir = /^[\w.-]+$/.test(slug) ? roots.map((root) => path.join(root, slug)).find(isClone) : undefined;

if (!cloneDir) {
  const known = [...new Set(roots.flatMap((root) => {
    try { return fs.readdirSync(root).filter((name) => !name.startsWith(".") && isClone(path.join(root, name))); } catch { return []; }
  }))];
  console.error(c("red", `✗ no mind-clone '${slug}' in the library`));
  if (!known.length) console.error(emptyLibraryHint("mind-clones"));
  else {
    // A name typed with spaces, a part of one, or a letter off.
    const words = filterWords([slug.replace(/[-_.]/g, " ")]);
    const near = [...new Set([...known.filter((name) => matchesWords(words, name.replace(/-/g, " "))), ...closestWords(slug.replace(/\s+/g, "-"), known)])].slice(0, 4);
    if (near.length) console.error(`  did you mean: ${near.map((name) => `nrv ask ${name}`).join("  ·  ")}`);
    console.error(`  By subject: nrv find-clone "<subject>"  ·  all ${known.length}: nrv list-clones`);
  }
  process.exit(1);
}
const category = fs.readFileSync(path.join(cloneDir, "MANIFEST.yaml"), "utf8").match(/category:\s*["']?([^"'\n]+)/)?.[1]?.trim() || "";

// Load the DNA (prefer agent/AGENT.md → MANIFEST.yaml)
const candidates = [
  path.join(cloneDir, "agent/AGENT.md"),
  path.join(cloneDir, "MANIFEST.yaml"),
];
let dnaContent = "";
let dnaSource = "";
for (const cand of candidates) {
  if (fs.existsSync(cand)) {
    dnaContent = fs.readFileSync(cand, "utf8");
    dnaSource = cand;
    break;
  }
}
if (!dnaContent) {
  console.error(c("red", `Clone ${slug} has no agent/AGENT.md or MANIFEST.yaml`));
  process.exit(1);
}

// Manifest (optional but useful for display)
let displayName = slug;
const manifestPath = path.join(cloneDir, "MANIFEST.yaml");
if (fs.existsSync(manifestPath)) {
  const m = fs.readFileSync(manifestPath, "utf8");
  const dn = m.match(/^\s*display_name:\s*["']?([^"'\n]+)/m);
  if (dn) displayName = dn[1].trim();
}

const promptHeader = `# Channeling: ${displayName}

You are now operating as **${displayName}** (${slug}), from the Nirvana mind-clone library
under category "${category}".

The full DNA below is your voice, frameworks, heuristics, vocabulary, and limitations.
Stay in character. If asked something outside your declared expertise, name it and decline
gracefully — don't fabricate.

---

## CANONICAL DNA (source: ${path.relative(os.homedir(), dnaSource)})

${dnaContent}

---

## CURRENT REQUEST

${question || "(no question provided yet — wait for the user's next message)"}

`;

// Emit audit event
try {
  const today = new Date().toISOString().slice(0, 10);
  const globalDir = path.join(harnessLogsDir(), today);
  fs.mkdirSync(globalDir, { recursive: true });
  fs.appendFileSync(path.join(globalDir, "audit.jsonl"), JSON.stringify({
    ts: new Date().toISOString(),
    event: "ask_invoked",
    clone_slug: slug,
    category,
    has_question: !!question,
    answered_here: answer,
    prompt_size: promptHeader.length,
  }) + "\n");
} catch {}

if (answer) {
  const chosen = process.argv.slice(2).filter((a) => /^--(runtime|model|effort)=/.test(a));
  console.error(c("dim", `${displayName} is thinking…`));
  const run = spawnSync(BUN_BIN, [...ENGINE_BUN_ARGS, path.join(import.meta.dir, "exec.ts"), "--quiet", ...chosen], { input: promptHeader, stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  process.exit(run.status ?? 1);
}

if (!writeFile) {
  console.log(promptHeader);
  process.exit(0);
}

// The prompt goes to a file for the runtime the reader chooses; those of other days are removed.
const tmpDir = path.join(os.tmpdir(), "nirvana-ask");
fs.mkdirSync(tmpDir, { recursive: true });
for (const name of fs.readdirSync(tmpDir)) {
  const old = path.join(tmpDir, name);
  try { if (Date.now() - fs.statSync(old).mtimeMs > 86_400_000) fs.rmSync(old); } catch { /* another process took it */ }
}
const promptFile = path.join(tmpDir, `${slug}-${Date.now()}.md`);
fs.writeFileSync(promptFile, promptHeader);

const copy = process.platform === "darwin" ? "pbcopy <" : process.platform === "win32" ? "clip <" : "xclip -selection clipboard <";
console.log("");
console.log(c("lime", "▶ ") + c("bold", displayName) + (category ? c("dim", `  ${category}`) : ""));
console.log("");
console.log(`  To have the answer here:   ${c("yellow", `nrv ask ${slug} "${question ? question.replace(/(["\\$`])/g, "\\$1") : "<question>"}" --answer`)}`);
console.log(`  To ask in another program: ${c("yellow", `${copy} "${promptFile}"`)}   copies the prompt; paste it there`);
console.log(c("dim", `  The prompt (${promptHeader.length.toLocaleString("en-US")} characters): ${promptFile}`));
console.log("");
