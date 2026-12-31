#!/usr/bin/env bun
/**
 * nrv.ts — cross-platform dispatcher for the nrv command.
 *
 * Faithful port of bin/nrv (the bash master command). Exists so Windows can run
 * `nrv` through Bun ALONE, with no Git Bash / WSL dependency: the Windows
 * `nrv.cmd` launcher calls `bun .../nrv.ts %*`. On macOS/Linux, bin/nrv (bash)
 * stays the primary entry point.
 *
 * KEEP IN SYNC with bin/nrv: every subcommand here mirrors a case there.
 */

import { spawnSync } from "node:child_process";
import { renderHelp, suggestCommands } from "../lib/commands.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const HOME = homedir();
const SKILLS = process.env.NIRVANA_SKILLS_DIR || (existsSync(join(HOME, ".nirvana", "skills")) ? join(HOME, ".nirvana", "skills") : join(HOME, ".claude", "skills"));
const H = join(SKILLS, "harness", "scripts");
const S = join(SKILLS, "_shared", "scripts");
const BUN = process.execPath; // the bun running this file

/** Run a bun script with args, then exit with its status. */
function runScript(script: string, args: string[]): never {
  const r = spawnSync(BUN, [...ENGINE_BUN_ARGS, script, ...args], { windowsHide: true, stdio: "inherit" });
  process.exit(r.status ?? 1);
}

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "";
const rest = argv.slice(1);

switch (cmd) {
  case "version": case "--version": case "-v": case "-V": {
    let v = "unknown";
    const vf = join(SKILLS, "VERSION");
    if (existsSync(vf)) v = readFileSync(vf, "utf8").trim();
    else {
      const pj = join(SKILLS, "..", "package.json");
      if (existsSync(pj)) { try { v = JSON.parse(readFileSync(pj, "utf8")).version || v; } catch {} }
    }
    const ef = join(SKILLS, "EDITION");
    const edition = existsSync(ef) ? readFileSync(ef, "utf8").trim() : "Nirvana-OS";
    console.log(`nrv ${v} (${edition})`);
    process.exit(0);
  }
  case "glance": runScript(join(H, "glance.ts"), rest);
  case "status": runScript(join(H, "status.ts"), rest);
  case "route": runScript(join(H, "route.ts"), rest);
  case "runtime-pick": runScript(join(H, "runtime-pick.ts"), rest);
  case "use-businesses": case "business": case "businesses":
    runScript(join(H, "route.ts"), [...rest, "--prefer", "business"]);
  case "use-squads": case "squad": case "squads":
    runScript(join(H, "route.ts"), [...rest, "--prefer", "squad"]);
  case "decide": runScript(join(H, "decide.ts"), rest);
  case "find": runScript(join(H, "find.ts"), rest);
  case "validate": case "verify": runScript(join(S, "verify.ts"), rest);
  case "evidence": runScript(join(H, "evidence.ts"), rest);
  case "intake": runScript(join(H, "intake.ts"), rest);
  case "media": runScript(join(H, "media.ts"), rest);
  case "models": runScript(join(H, "models.ts"), rest);
  case "look": runScript(join(H, "look.ts"), rest);
  // The browser and the computer every worker has (agent-tools.ts), as bin/nrv does.
  case "browser": case "computer": case "tools": runScript(join(H, "agent-tools.ts"), [cmd, ...rest]);
  case "watch": case "tail": runScript(join(H, "watch.ts"), rest);
  case "watch-fs": case "fswatch": runScript(join(H, "watch-fs.ts"), rest);
  case "index": runScript(join(H, "index.ts"), rest);
  case "config": runScript(join(H, "config.ts"), rest);
  case "deps": runScript(join(S, "deps.ts"), rest);
  case "env": runScript(join(S, "env.ts"), rest);
  case "keys": runScript(join(S, "keys.ts"), rest);
  case "pack-manifest": case "gen-pack-manifest": runScript(join(S, "gen-pack-manifest.ts"), rest);
  case "init": case "init-project": runScript(join(S, "init-project.ts"), rest);
  case "install": {
    const f = rest[0] ?? "";
    if (["--bootstrap", "--check", "--starter", "--no-starter", "--dry", "--repair-path"].includes(f)) runScript(join(S, "install.ts"), rest);
    runScript(join(S, "install-asset.ts"), rest);
  }
  case "setup": runScript(join(S, "install.ts"), rest);
  case "install-content": runScript(join(S, "install-content.ts"), rest);
  case "uninstall": {
    if (rest[0] && !rest[0].startsWith("-")) {
      // Paid pack (Track A) takes precedence over the asset registry (Track B).
      const packManifest = join(HOME, ".nirvana", "packs", `${rest[0]}.json`);
      if (existsSync(packManifest) || rest.includes("--kind=pack")) runScript(join(S, "uninstall-pack.ts"), rest);
      runScript(join(S, "uninstall-asset.ts"), rest);
    }
    if (["--engine", "--all"].includes(rest[0])) runScript(join(S, "uninstall-engine.ts"), rest.slice(1));
    if (rest[0] === "--hooks") runScript(join(S, "install.ts"), ["--uninstall", ...rest.slice(1)]);
    console.error("usage: nrv uninstall <name> | --engine | --hooks");
    process.exit(2);
  }
  case "installed": case "list-installed": runScript(join(S, "list-installed.ts"), rest);
  case "validate-mind-clones": case "mc-validate": runScript(join(S, "validate-mind-clones.ts"), rest);
  case "validate-trace": case "trace-validate": runScript(join(H, "validate-trace.ts"), rest);
  case "guard": runScript(join(H, "guard.ts"), rest);
  case "fix-squad": case "doctor-squad": runScript(join(SKILLS, "squads", "scripts", "fix-squad.ts"), rest);
  case "migrate": case "migrate-squad": runScript(join(SKILLS, "squads", "scripts", "migrate-squad.ts"), rest);
  case "memory": case "mem": runScript(join(H, "memory.ts"), rest);
  case "lessons": case "lesson": runScript(join(H, "lessons.ts"), rest);
  case "baseline": runScript(join(H, "baseline.ts"), rest);
  case "improver": runScript(join(H, "improver.ts"), rest);
  case "embeddings": case "embedder": runScript(join(H, "embeddings.ts"), rest);
  case "gate": {
    if (["voice-fidelity", "voice", "mind-clone-voice-fidelity"].includes(rest[0] ?? "")) runScript(join(H, "gate-voice-fidelity.ts"), rest.slice(1));
    console.log("usage: nrv gate <rubric> <args>\navailable rubrics: voice-fidelity");
    process.exit(2);
  }
  case "doctor": case "capability-doctor": {
    const sub = rest[0] ?? "system";
    if (["--capability", "capability"].includes(sub)) runScript(join(S, "capability-doctor.ts"), rest.slice(1));
    // One short call to the quality judge on each runtime (harness/lib/judge-check.ts).
    if (rest.includes("--judge")) runScript(join(H, "judge-check.ts"), rest.filter((a) => a !== "--judge"));
    runScript(join(H, "doctor-system.ts"), (sub === "--system" || sub === "system") ? rest.slice(1) : rest);
  }
  case "audit-where": runScript(join(H, "audit-where.ts"), rest);
  case "audit-tail": runScript(join(H, "audit-tail.ts"), rest);
  case "brief": runScript(join(H, "brief.ts"), rest);
  case "cards": runScript(join(H, "cards.ts"), rest);
  case "dispatch": runScript(join(H, "dispatch.ts"), rest);
  case "run": case "autopilot": runScript(join(H, "dispatch.ts"), [...rest, "--exec"]);
  case "auto": runScript(join(H, "dispatch.ts"), [...rest, "--exec", "--auto"]);
  case "revise": runScript(join(H, "revise.ts"), rest);
  case "versions": case "version-history": runScript(join(H, "versions.ts"), rest);
  case "work": runScript(join(H, "work.ts"), rest);
  case "run-track": runScript(join(H, "run-track.ts"), rest);
  case "job": case "jobs": runScript(join(H, "job.ts"), rest);
  case "skill": case "skills": runScript(join(H, "skill.ts"), rest);
  case "schedule": case "schedules": runScript(join(H, "schedule.ts"), rest);
  case "mcp": runScript(join(H, "mcp.ts"), rest);
  case "cloud": runScript(join(H, "cloud.ts"), rest);
  case "hosts": case "host": runScript(join(H, "hosts.ts"), rest);
  case "multi-target": case "mt": runScript(join(H, "multi-target.ts"), rest);
  case "supervisor": runScript(join(H, "supervisor.ts"), rest);
  case "clean": case "clean-project": case "purge": runScript(join(H, "clean-project.ts"), rest);
  case "tidy": runScript(join(H, "tidy.ts"), rest);
  case "update": case "self-update": case "upgrade": {
    if (rest[0] && !rest[0].startsWith("-")) runScript(join(S, "update-pack.ts"), rest);
    runScript(join(H, "update.ts"), rest);
  }
  case "update-check": runScript(join(H, "update-check.ts"), rest.length ? rest : ["--status"]);
  case "pack": runScript(join(H, "pack.ts"), rest);
  case "seal": runScript(join(SKILLS, "harness", "scripts", "seal.ts"), rest);
  case "audit-view": case "audit": {
    if (rest[0] === "emit") runScript(join(H, "audit-emit.ts"), rest.slice(1));
    // The 0.13.0 notes said `nrv audit where` / `nrv audit tail`; the CLI only
    // knew the hyphenated names. Both spellings now reach the same script.
    if (rest[0] === "where") runScript(join(H, "audit-where.ts"), rest.slice(1));
    if (rest[0] === "tail") runScript(join(H, "audit-tail.ts"), rest.slice(1));
    runScript(join(H, "audit-view.ts"), rest);
  }
  case "search": runScript(join(H, "search.ts"), rest);
  case "export": runScript(join(H, "export.ts"), rest);
  case "ask": runScript(join(H, "ask.ts"), rest);
  case "ask-person": runScript(join(H, "ask-person.ts"), rest);
  case "seat": runScript(join(H, "seat.ts"), rest);
  case "scaffold": runScript(join(S, "scaffold.ts"), rest);
  case "link": runScript(join(S, "link.ts"), rest);
  case "schema": runScript(join(S, "schema.ts"), rest);
  case "exec": runScript(join(H, "exec.ts"), rest);
  case "muse-app": runScript(join(H, "muse-app.ts"), rest);
  case "build-catalog": runScript(join(H, "build-catalog.ts"), rest);
  case "eval-recall": runScript(join(H, "eval-recall.ts"), rest);
  case "mine-briefs": runScript(join(H, "mine-real-briefs.ts"), rest);
  case "launch": runScript(join(H, "launch.ts"), rest);
  case "tui": case "cockpit-tui": runScript(join(H, "tui.ts"), rest);
  case "activate": case "activate-squad": case "squad-activate": runScript(join(H, "activate.ts"), rest);
  case "serve": case "api": case "server": runScript(join(H, "serve.ts"), rest);
  case "graph": case "entity-graph": runScript(join(H, "graph.ts"), rest);
  case "validate-chain": case "chain-validate": case "chain": runScript(join(H, "validate-chain.ts"), rest);
  case "resume": case "resume-project": runScript(join(S, "resume-project.ts"), rest);
  case "list-squads": case "squads-list": runScript(join(SKILLS, "squads", "scripts", "list-squads.ts"), rest);
  case "list-businesses": case "businesses-list": runScript(join(SKILLS, "businesses", "scripts", "list-businesses.ts"), rest);
  case "list-clones": case "clones-list": case "list-mind-clones": case "mind-clones": runScript(join(S, "list-clones.ts"), rest);
  case "inspect-clone": case "clone-inspect": case "inspect-mind-clone": runScript(join(S, "inspect-clone.ts"), rest);
  case "find-clone": case "clone-find": case "find-mind-clone": runScript(join(S, "find-clone.ts"), rest);
  case "team": case "teams": runScript(join(SKILLS, "harness", "scripts", "team.ts"), rest);
  case "bot": case "bots": runScript(join(SKILLS, "harness", "scripts", "bot.ts"), rest);
  case "service": case "services": runScript(join(SKILLS, "harness", "scripts", "service.ts"), rest);
  case "blueprint": case "blueprints": runScript(join(H, "blueprint.ts"), rest);
  case "performance": case "perf": runScript(join(H, "performance.ts"), rest);
  case "changes": case "surface": runScript(join(S, "nirvana-changes.ts"), rest);
  case "validate-starter": case "starter-validate": runScript(join(process.env.NIRVANA_PACKS_DIR ?? join(HOME, "nirvana-packs"), "scripts", "validate-starter.ts"), rest);
  case "license": case "verify-license": case "whoami": runScript(join(S, "license.ts"), rest);
  case "help": case "-h": case "--help": case "":
    printHelp(cmd === "");
    process.exit(0);
  default: {
    const meant = suggestCommands(cmd);
    console.error(`nrv: unknown subcommand '${cmd}'${meant.length ? `\n     did you mean: ${meant.map((name) => `nrv ${name}`).join(", ")}` : ""}\n     run 'nrv help' to list available commands`);
    process.exit(2);
  }
}

/** The help; `nrv` alone is a person starting out, who gets the few commands to begin with. */
function printHelp(start = false): void {
  const octo = join(SKILLS, "harness", "assets", "octo.ansi");
  if (process.stdout.isTTY && !process.env.NO_COLOR && existsSync(octo)) {
    process.stdout.write("\n" + readFileSync(octo, "utf8"));
    process.stdout.write("  \x1b[1;38;2;230;57;53mNirvana-OS\x1b[0m  \x1b[2m·  command a universe of companies\x1b[0m\n\n");
  }
  // The short start reads the library's size: help.ts prints it, as bin/nrv has it do.
  if (start) runScript(join(H, "help.ts"), ["--start"]);
  console.log(renderHelp());
}
