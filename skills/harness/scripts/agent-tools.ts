#!/usr/bin/env bun
// nrv browser | nrv computer | nrv tools — the browser and the computer every
// worker has (skills/_shared/lib/agent-tools.ts).
//
//   nrv browser connect          attach this session to the best browser here, with no question
//   nrv browser status           which browser that would be, and why
//   nrv browser read <url> [--links] [--json]
//                                a public page as text on a computer with no Chrome; a public PDF saved in the project, on any (page-reader.ts)
//   nrv browser <command> ...    one of Playwright CLI's commands, in this session
//   nrv computer setup           the window where the person gives Open Computer Use its permissions
//   nrv computer status          whether those permissions are given (no window)
//   nrv computer <command> ...   one of Open Computer Use's commands (call, list-apps, snapshot, ...)
//   nrv tools [status] [--json]  both tools: version, browser, permissions
//   nrv tools install [browser|computer] [--installed]
//                                put them in ~/.nirvana/node_modules at the pinned versions (both by
//                                default; --installed: only those already there, as nrv update does)
//
// The session is PLAYWRIGHT_CLI_SESSION, which dispatch sets for each run, else
// "nirvana". A tool that is not there yet is installed on its first use, and
// only that one: nothing installs them otherwise.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AGENT_TOOLS, type AgentToolKind, browserEnv, browserTarget, hasChrome, toolEntry, toolSkill, toolsToInstall, toolVersion,
} from "../../_shared/lib/agent-tools.ts";
import { IsPdf, type Page, READER, installReader, pdfFolder, readPage, readerProgram, savePdf } from "../../_shared/lib/page-reader.ts";
import { depsEnv, depsManifest, depsStore, ensureDepsHome } from "../../_shared/lib/deps-home.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const [group, ...rest] = process.argv.slice(2);
const json = rest.includes("--json");

/** What starts a tool's script: Node when it is here (both need 18 or later), else the Bun running this. */
function runner(): string[] {
  const node = Bun.which("node");
  return node ? [node] : [process.execPath, ...ENGINE_BUN_ARGS];
}

/** Installs these tools where missing or at another version; true when they are all there after. */
function install(kinds: AgentToolKind[], quiet = false): boolean {
  const specs = toolsToInstall(depsStore(), kinds);
  if (!specs.length) return true;
  ensureDepsHome();
  const root = path.dirname(depsStore());
  if (!fs.existsSync(depsManifest())) fs.writeFileSync(depsManifest(), JSON.stringify({ name: "nirvana-deps", private: true, dependencies: {} }, null, 2) + "\n", "utf8");
  if (!quiet) console.error(`nrv: installing ${specs.join(", ")} into ${depsStore()} ...`);
  // `bun add --cwd` merges into the store's manifest and keeps the other packages (deps-home.ts).
  const bun = process.env.NIRVANA_BUN || process.execPath;
  const done = spawnSync(bun, ["add", "--cwd", root, ...specs], { encoding: "utf8", env: depsEnv(), windowsHide: true });
  if (done.status !== 0 && toolsToInstall(depsStore(), kinds).length) {
    console.error(`nrv: the install failed: ${(done.stderr || done.stdout || done.error?.message || "").trim().slice(0, 400)}`);
    return false;
  }
  return toolsToInstall(depsStore(), kinds).length === 0;
}

/** Runs a tool's own command with these arguments and settings, passing its output and exit code through. */
function run(kind: AgentToolKind, args: string[], env: Record<string, string> = {}): never {
  let entry = toolEntry(kind);
  if (!entry) {
    if (!install([kind])) process.exit(4);
    entry = toolEntry(kind);
  }
  if (!entry) {
    console.error(`nrv: ${AGENT_TOOLS[kind].pkg} is not installed; run \`nrv tools install\``);
    process.exit(4);
  }
  const [program, ...own] = runner();
  const done = spawnSync(program, [...own, entry, ...args], { stdio: "inherit", env: { ...process.env, ...env }, windowsHide: true });
  process.exit(done.status ?? 1);
}

/** What the computer tool says of its permissions, without opening a window; null where it cannot say (not macOS, not installed). */
function permissions(): { allGranted: boolean; missingPermissions?: string[] } | null {
  if (process.platform !== "darwin") return null;
  const entry = toolEntry("computer");
  if (!entry) return null;
  const [program, ...own] = runner();
  const done = spawnSync(program, [...own, entry, "doctor", "--json"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  try {
    return JSON.parse(done.stdout);
  } catch {
    return null;
  }
}

const session = process.env.PLAYWRIGHT_CLI_SESSION || "nirvana";

/** What was read, as text or as JSON; a PDF is given by its path. */
function show(page: Page, args: string[]): never {
  if (json) console.log(JSON.stringify(page, null, 2));
  else {
    const none = page.file
      ? `A PDF (application/pdf, ${((page.bytes ?? 0) / 1024 / 1024).toFixed(1)} MB), saved at ${page.file}\nOpen it by this path and read its pages yourself, as they look: text taken out of a PDF loses its tables and layout.`
      : "(the page shows no text)";
    console.log(`${page.title || "(no title)"}\n${page.url}\n\n${page.text.trim().replace(/\n{3,}/g, "\n\n") || none}`);
    if (args.includes("--links")) console.log(`\nLinks:\n${page.links.map((l) => `- ${l.text || "(no text)"}: ${l.url}`).join("\n")}`);
    else if (page.links.length) console.log(`\n(${page.links.length} links: add --links to see them)`);
  }
  process.exit(0);
}

/** `nrv browser read <url>`: a public page as text, where there is no Chrome to open it in, and a public PDF saved for the work, anywhere. */
async function read(args: string[]): Promise<never> {
  const address = args.find((a) => !a.startsWith("-"));
  if (!address) {
    console.error("usage: nrv browser read <url> [--links] [--json]");
    process.exit(2);
  }
  const pdf = () => savePdf(address, { keep: pdfFolder(browserEnv(session).PLAYWRIGHT_MCP_OUTPUT_DIR!) });
  if (hasChrome()) {
    // A PDF has nothing to snapshot in Chrome, so it is saved here too; a page is for the browser.
    const found = await pdf().catch(() => null);
    if (found) show(found, args);
    console.error("nrv: this computer has Chrome: `nrv browser connect`, then `nrv browser goto <url>` and `nrv browser snapshot`.");
    process.exit(2);
  }
  try {
    let program = readerProgram();
    if (!program) {
      console.error(`nrv: bringing the page reader (obscura ${READER.version}, about ${READER.files[`${process.platform}-${process.arch}`]?.mb ?? 70} MB), once ...`);
      program = await installReader();
    }
    // An address that says it is a PDF is fetched as one first; any other only once the reader finds that it is.
    let page = /\.pdf$/i.test(address.split(/[?#]/)[0]!) ? await pdf() : null;
    page ??= await readPage(address, { program }).catch(async (error: unknown) => {
      const found = error instanceof IsPdf ? await pdf() : null;
      if (!found) throw error;
      return found;
    });
    show(page, args);
  } catch (error) {
    console.error(`nrv: ${(error as Error).message}`);
    process.exit(4);
  }
}

async function main(): Promise<void> {
  if (group === "browser") {
    const sub = rest[0] ?? "status";
    if (sub === "status") {
      const target = await browserTarget();
      if (json) console.log(JSON.stringify({ session, target }, null, 2));
      else console.log(target.kind === "none" ? `browser: none — ${target.why}` : `browser: ${target.label}\nsession: ${session}`);
      process.exit(0);
    }
    if (sub === "read") await read(rest.slice(1));
    if (sub === "connect") {
      const target = await browserTarget();
      if (target.kind === "none") {
        console.error(`nrv: ${target.why}`);
        process.exit(3);
      }
      console.error(`nrv: connecting session "${session}" to ${target.label}`);
      run("browser", [`-s=${session}`, ...target.args], { ...browserEnv(session), ...target.env });
    }
    run("browser", [`-s=${session}`, ...rest], browserEnv(session));
  }

  if (group === "computer") {
    const sub = rest[0] ?? "status";
    if (sub === "status") {
      if (!toolEntry("computer") && !install(["computer"])) process.exit(4);
      const state = permissions();
      if (json) console.log(JSON.stringify(state ?? { allGranted: true, note: "permissions are macOS's alone" }));
      else console.log(state === null ? "computer: ready (no permission to give on this system)" : state.allGranted ? "computer: ready" : `computer: missing ${state.missingPermissions?.join(" and ")}; run \`nrv computer setup\``);
      process.exit(0);
    }
    // The onboarding window of Open Computer Use: the person allows it there, once.
    if (sub === "setup") run("computer", ["doctor"]);
    run("computer", rest);
  }

  if (group === "tools") {
    const sub = rest.find((a) => !a.startsWith("-")) ?? "status";
    if (sub === "install") {
      const named = rest.filter((a): a is AgentToolKind => a in AGENT_TOOLS);
      const asked = named.length ? named : (Object.keys(AGENT_TOOLS) as AgentToolKind[]);
      // nrv update brings up to date what the person already uses, and installs nothing new.
      const kinds = rest.includes("--installed") ? asked.filter((k) => toolVersion(k) !== null) : asked;
      if (!kinds.length) {
        console.log("tools: none installed; each installs itself on its first use");
        process.exit(0);
      }
      const ok = install(kinds);
      console.log(ok ? `tools: ${kinds.map((k) => `${AGENT_TOOLS[k].pkg} ${toolVersion(k)}`).join(", ")}` : "tools: the install failed");
      process.exit(ok ? 0 : 4);
    }
    if (sub === "status") {
      const target = toolEntry("browser") ? await browserTarget() : null;
      const state = permissions();
      const report = {
        browser: { package: AGENT_TOOLS.browser.pkg, pinned: AGENT_TOOLS.browser.version, installed: toolVersion("browser"), guide: toolSkill("browser"), target },
        computer: { package: AGENT_TOOLS.computer.pkg, pinned: AGENT_TOOLS.computer.version, installed: toolVersion("computer"), guide: toolSkill("computer"), permissions: state },
      };
      if (json) console.log(JSON.stringify(report, null, 2));
      else {
        for (const kind of ["browser", "computer"] as const) {
          const r = report[kind];
          console.log(`${kind}: ${r.package} ${r.installed ?? "not installed"}${r.installed && r.installed !== r.pinned ? ` (pinned ${r.pinned}: nrv tools install)` : ""}`);
        }
        if (!hasChrome()) console.log(`  no Chrome here: public pages are read with obscura ${READER.version} (nrv browser read), ${readerProgram() ? "installed" : "brought on its first use"}`);
        if (target) console.log(`  browser used: ${target.kind === "none" ? `none — ${target.why}` : target.label}`);
        if (state) console.log(`  computer permissions: ${state.allGranted ? "given" : `missing ${state.missingPermissions?.join(" and ")} (nrv computer setup)`}`);
        if (!report.browser.installed || !report.computer.installed) console.log("  each installs itself on its first use; nrv tools install puts them in ~/.nirvana/node_modules now");
      }
      process.exit(0);
    }
  }

  console.error("usage: nrv browser [connect|status|read <url>|<playwright-cli command>] | nrv computer [setup|status|<open-computer-use command>] | nrv tools [status|install [browser|computer] [--installed]] [--json]");
  process.exit(2);
}

void main();
