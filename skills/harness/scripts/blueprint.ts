#!/usr/bin/env bun
// blueprint.ts — `nrv blueprint`: the library's blueprints, the plants projects are born from (0.19.30).
//
//   nrv blueprint new <slug> [--from <project>]          a skeleton, or the four classes proposed from a project
//   nrv blueprint validate <slug|folder> [--run]         the admission gate; --run also creates a trial project and runs its check
//   nrv blueprint install <folder|zip> [--force]         the static gate, then into the library; nothing of it runs
//   nrv blueprint list                                   name, version and how many projects use each
//   nrv blueprint show <slug>                            what it does, requires, brings and runs; versions; projects
//   nrv blueprint release <slug> --version <x.y.z> --notes "<what changed>"   (--notes - reads them from stdin)
//   nrv blueprint export <slug> [--out <file>]           a zip install accepts
//   nrv blueprint remove <slug>                          out of the library; its projects keep working
//   nrv blueprint status <project>                       its blueprint and version, what the person changed, whether a newer one exists
//   nrv blueprint update <project> [--to <x.y.z>] [--dry-run]
//   nrv blueprint check <project>                        the blueprint's check, in the project, only when asked
//
// A project is born from one with `nrv init <folder> --blueprint <slug>[@<version>]`.
// Every subcommand takes --json. The library logic lives in _shared/lib/blueprint.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, log } from "../../_shared/lib/bun-helpers.ts";
import { creationRefusal } from "../../_shared/lib/dispatch-depth.ts";
import {
  AGENTS_MAX_BYTES, exportBlueprint, GateError, installBlueprint, listBlueprints, newBlueprint, projectStatus, readOrigin,
  releaseBlueprint, removeBlueprint, resolveBlueprintArg, runCheck, showBlueprint, trialRun, updateProject, validateFolder,
  type CheckRun, type GateReport, type UpdateAction,
} from "../../_shared/lib/blueprint.ts";

const USAGE = `usage: nrv blueprint <subcommand> [args] [--json]

  new <slug> [--from <project>]            a blueprint in the library: a skeleton, or proposed from a project
                                           (check its blueprint.yaml before the first release)
  validate <slug|folder> [--run]           the admission gate; --run also creates a project in a temporary
                                           folder and runs the blueprint's check there
  install <folder|zip> [--force]           the static gate, then into the library; never runs its check or code
  list                                     the blueprints, their version and how many projects use each
  show <slug>                              what it does and requires, its files by class, the scripts and the
                                           runtime configuration it brings, its versions and its projects
  release <slug> --version <x.y.z> --notes "<what changed>"
                                           close a version (semver, greater than the last);
                                           --notes - reads the notes from standard input (UTF-8, up to 8 KiB)
  export <slug> [--out <file>]             a zip that install accepts
  remove <slug>                            out of the library; projects born from it keep working
  status <project>                         the blueprint and version it was born from, the owned files you
                                           changed, whether a newer version exists
  update <project> [--to <x.y.z>] [--dry-run]
                                           bring the project to the newest (or that) version: files you did not
                                           change are replaced; yours stay, with <file>.blueprint-new beside them;
                                           a data folder new in that version is made empty
  check <project>                          run the blueprint's check in the project

A project is born from a blueprint with: nrv init <folder> --blueprint <slug>[@<x.y.z>]
The agents' rules file may be at most ${AGENTS_MAX_BYTES / 1024} KiB.`;

const VALUE_FLAGS = new Set(["--from", "--version", "--notes", "--out", "--to"]);
const argv = process.argv.slice(2);
const json = argv.includes("--json");
const flags = new Map<string, string | true>();
const positional: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const eq = a.indexOf("=");
  const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
  if (VALUE_FLAGS.has(name)) flags.set(name, eq > 0 && a.startsWith("--") ? a.slice(eq + 1) : (argv[++i] ?? ""));
  else if (a.startsWith("--") || a === "-h") flags.set(a, true);
  else positional.push(a);
}
const value = (name: string) => { const v = flags.get(name); return typeof v === "string" ? v : undefined; };
// With --json, stdout carries one JSON line and nothing else.
if (json) log.setQuiet(true);
const [cmd, arg] = positional;

function done(data: Record<string, unknown>, text: string, code: number = EXIT.OK): never {
  console.log(json ? JSON.stringify({ ok: code === EXIT.OK, ...data }) : text);
  process.exit(code);
}

function fail(message: string, code: number = EXIT.FAILURES, data: Record<string, unknown> = {}): never {
  if (json) console.log(JSON.stringify({ ok: false, error: message, ...data }));
  else console.error(`nrv blueprint: ${message}`);
  process.exit(code);
}

/** The release notes `--notes -` pipes in: UTF-8, at most 8 KiB, never empty.
 *  A host passes free text this way because a command line does not carry it
 *  intact everywhere (on Windows nrv is a .cmd, read again by cmd.exe). */
const NOTES_MAX_BYTES = 8 * 1024;
function notesFromStdin(): string {
  if (process.stdin.isTTY) fail("--notes - reads the notes from standard input, and nothing was piped in", EXIT.INVALID_ARGS);
  const bytes = fs.readFileSync(0);
  if (bytes.length > NOTES_MAX_BYTES) fail(`the notes on standard input are ${bytes.length} bytes; the limit is ${NOTES_MAX_BYTES} (8 KiB)`, EXIT.INVALID_ARGS);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { fail("the notes on standard input are not UTF-8 text", EXIT.INVALID_ARGS); }
  const notes = text!.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!notes) fail("the notes on standard input are empty: a release says what changed", EXIT.INVALID_ARGS);
  return notes;
}

function needArg(what: string): string {
  if (!arg) fail(`${cmd} needs ${what}\n${USAGE}`, EXIT.INVALID_ARGS);
  return arg!;
}

const findingLines = (r: GateReport) => [
  ...r.errors.map((f) => `  refused  ${f.message}`),
  ...r.warnings.map((f) => `  warning  ${f.message}`),
];

const gateJson = (r: GateReport) => ({
  blueprint: r.slug, folder: r.folder, errors: r.errors, warnings: r.warnings, runtime_config: r.runtime_config, scripts: r.scripts,
});

const runtimeConfigNote = (files: string[]) => files.length
  ? [`  ! runtime configuration: ${files.join(", ")}`, "    A runtime that opens a project born from this blueprint may run code from these on its own (hooks, MCP servers, tasks): read them before trusting such a project."]
  : [];

const checkLines = (c: CheckRun) => [`check: ${c.command} → exit ${c.exit_code ?? "none (it did not start or timed out)"}`, ...(c.output.trim() ? c.output.trimEnd().split("\n").slice(-40).map((l) => `  | ${l}`) : [])];

function gateFailure(e: unknown): never {
  if (e instanceof GateError) {
    fail(json ? e.message : [e.message, ...findingLines(e.report)].join("\n"), EXIT.FAILURES, gateJson(e.report));
  }
  fail((e as Error).message);
}

if (flags.has("--help") || flags.has("-h")) { console.log(USAGE); process.exit(EXIT.OK); }
if (!cmd) { console.error(USAGE); process.exit(EXIT.INVALID_ARGS); }

{
  const refused = ["new", "install", "release", "remove"].includes(cmd) ? creationRefusal("blueprint") : null;
  if (refused) fail(refused);
}

try {
  switch (cmd) {
    case "new": {
      const slug = needArg("a slug");
      const r = newBlueprint(slug, { from: value("--from") });
      done({ created: r }, [
        `Created ${r.slug} in ${r.folder}${r.from ? `, proposed from ${r.from}` : ""}.`,
        `  owned:   ${r.owned.join(", ") || "none"}`,
        `  seed:    ${r.seed.join(", ") || "none"}`,
        `  data:    ${r.data.join(", ") || "none"}`,
        ...(r.exclude.length ? [`  exclude: ${r.exclude.join(", ")}`] : []),
        ...(r.left_out.length ? ["Left out:", ...r.left_out.map((l) => `  ${l.path} (${l.reason})`)] : []),
        `Check ${path.join(r.folder, "blueprint.yaml")} (requires, check) and AGENTS.blueprint.md, then:`,
        `  nrv blueprint validate ${r.slug}`,
        `  nrv blueprint release ${r.slug} --version 1.0.0 --notes "<what it is>"`,
      ].join("\n"));
    }
    case "validate": {
      const target = resolveBlueprintArg(needArg("a slug or a folder"));
      const report = validateFolder(target.folder, { library: target.library });
      let check: CheckRun | null = null;
      if (flags.has("--run") && report.ok) {
        const trial = trialRun(target.folder, report.manifest!);
        for (const p of trial.problems) report.errors.push({ rule: "run", message: `--run: ${p}` });
        check = trial.check;
        if (check && check.exit_code !== 0) report.errors.push({ rule: "run", message: `--run: the check "${check.command}" exited ${check.exit_code ?? "without a code"} in a freshly created project` });
        report.ok = report.errors.length === 0;
      }
      done({ ...gateJson(report), check }, [
        `${report.slug ?? report.folder}: ${report.ok ? "accepted" : "refused"}${flags.has("--run") ? " (with a trial project)" : " (static: nothing ran)"}`,
        ...findingLines(report),
        ...runtimeConfigNote(report.runtime_config),
        ...(report.scripts.length ? [`  scripts and executables it brings: ${report.scripts.join(", ")}`] : []),
        ...(check ? checkLines(check) : []),
      ].join("\n"), report.ok ? EXIT.OK : EXIT.FAILURES);
    }
    case "install": {
      const r = installBlueprint(needArg("a folder or a zip"), { force: flags.has("--force") });
      done({ installed: { blueprint: r.slug, version: r.version, folder: r.folder }, warnings: r.report.warnings, runtime_config: r.report.runtime_config, scripts: r.report.scripts }, [
        `Installed ${r.slug} ${r.version ?? "(no release yet)"} in ${r.folder}. Nothing of it ran.`,
        ...r.report.warnings.map((w) => `  warning  ${w.message}`),
        ...runtimeConfigNote(r.report.runtime_config),
        ...(r.report.scripts.length ? [`  scripts and executables it brings (they run only when someone runs them): ${r.report.scripts.join(", ")}`] : []),
        `A project: nrv init <folder> --blueprint ${r.slug}`,
      ].join("\n"));
    }
    case "list": {
      const all = listBlueprints();
      done({ blueprints: all }, all.length
        ? all.map((b) => `${b.slug.padEnd(28)} ${(b.version ?? "unreleased").padEnd(11)} ${String(b.projects).padStart(3)} project(s)  ${b.name}`).join("\n")
        : "No blueprints in the library. Make one: nrv blueprint new <slug> [--from <project>]");
    }
    case "show": {
      const b = showBlueprint(needArg("a slug"));
      const req = b.requires;
      const lib = (["businesses", "squads", "mind-clones"] as const).filter((k) => req.library[k].length).map((k) => `${k} ${req.library[k].join(", ")}`).join("; ");
      done({ blueprint: b }, [
        `${b.slug} ${b.version ?? "(unreleased)"}: ${b.name}`,
        `  ${b.description}`,
        ...runtimeConfigNote(b.runtime_config),
        `  folder: ${b.folder} (the working copy: edit it there, then release a new version)`,
        `  requires: Nirvana-OS ${req.nirvana_os} · programs: ${req.programs.join(", ") || "none"} · runtimes: ${req.runtimes === "any" ? "any" : req.runtimes.join(", ")} · library: ${lib || "nothing"}`,
        `  owned (an update replaces them where you did not change them): ${b.files.owned.join(", ") || "none"} (${b.files.owned_files.length} file(s))`,
        `  seed (copied once, then the project's own): ${b.files.seed.join(", ") || "none"} (${b.files.seed_files.length} file(s))`,
        `  data (created empty, never touched): ${b.files.data.join(", ") || "none"}`,
        ...(b.files.exclude.length ? [`  exclude: ${b.files.exclude.join(", ")}`] : []),
        `  agents' rules: ${b.agents}`,
        `  check: ${b.check ?? "none"}${b.check ? " (runs only when asked: nrv blueprint check <project>)" : ""}`,
        `  scripts and executables it brings: ${b.scripts.join(", ") || "none"}`,
        "  versions:",
        ...(b.versions.length ? b.versions.map((v) => `    ${v.version.padEnd(10)} ${v.released_at.slice(0, 10)}  ${v.notes.split("\n")[0]}`) : ["    none released"]),
        `  projects (${b.projects.length}):`,
        ...b.projects.map((p) => `    ${p.path}  ${p.version}`),
      ].join("\n"));
    }
    case "release": {
      const slug = needArg("a slug");
      const version = value("--version");
      const notes = value("--notes");
      if (!version || notes === undefined) fail(`release needs --version <x.y.z> and --notes "<what changed>" (or --notes - with the notes on standard input)`, EXIT.INVALID_ARGS);
      const r = releaseBlueprint(slug, version!, notes === "-" ? notesFromStdin() : notes!);
      done({ released: { blueprint: slug, ...r } }, `Released ${slug} ${r.version}${r.previous ? ` (after ${r.previous})` : ""}: ${r.files} file(s), ${r.owned} of them owned, in ${r.zip}.`);
    }
    case "export": {
      const slug = needArg("a slug");
      const r = exportBlueprint(slug, value("--out"));
      done({ exported: { blueprint: slug, ...r } }, `Exported ${slug} ${r.version} to ${r.file}. Install it elsewhere with: nrv blueprint install ${r.file}`);
    }
    case "remove": {
      const r = removeBlueprint(needArg("a slug"));
      done({ removed: r }, `Removed ${r.slug} from the library.${r.projects ? ` The ${r.projects} project(s) born from it keep their files and keep working; they can no longer be updated from it.` : ""}`);
    }
    case "status": {
      const s = projectStatus(needArg("a project folder"));
      done({ status: s }, [
        `${s.project}: born from ${s.blueprint} ${s.version} (${s.name})`,
        s.in_library ? (s.newer ? `  a newer version exists: ${s.latest} (nrv blueprint update ${s.project})` : `  up to date with the library (${s.latest ?? "no release"})`) : "  the blueprint is no longer in the library",
        `  owned files you changed: ${s.changed.join(", ") || "none"}`,
        ...(s.missing.length ? [`  owned files you removed: ${s.missing.join(", ")}`] : []),
        ...(s.blueprint_new.length ? [`  new versions left beside your files: ${s.blueprint_new.join(", ")}`] : []),
      ].join("\n"));
    }
    case "update": {
      const r = updateProject(needArg("a project folder"), { to: value("--to"), dryRun: flags.has("--dry-run") });
      const say = (a: UpdateAction) => {
        switch (a.action) {
          case "replace": return `  replaced  ${a.path}`;
          case "add": return `  added     ${a.path}`;
          case "beside": return `  kept      ${a.path} (you changed it); the new version is in ${a.beside}`;
          case "remove": return `  removed   ${a.path} (gone in ${r.to})`;
          case "keep": return `  kept      ${a.path} (gone from the blueprint's own files in ${r.to}; it is the project's now)`;
          case "data": return `  made      ${a.path}/ (a data folder new in ${r.to}, empty)`;
          case "rules": return `  rules     ${a.path} (the blueprint's block)`;
        }
      };
      if (r.up_to_date) done({ update: r }, `${r.project} is already at ${r.blueprint} ${r.to}.`);
      done({ update: r }, [
        `${r.dry_run ? "Would update" : "Updated"} ${r.project}: ${r.blueprint} ${r.from} → ${r.to}${r.dry_run ? " (dry run: nothing changed)" : ""}`,
        ...r.actions.map(say),
        ...(r.backup ? [`Backup of what changed: ${r.backup}`] : []),
        "Seed files and existing data are never touched.",
      ].join("\n"));
    }
    case "check": {
      const project = path.resolve(needArg("a project folder"));
      const origin = readOrigin(project);
      if (!origin) fail(`${project} was not born from a blueprint (its .nirvana/project.yaml names none)`);
      if (!origin!.check) fail(`${origin!.slug} ${origin!.version} declares no check`);
      const c = runCheck(project, origin!.check!);
      done({ project, blueprint: origin!.slug, version: origin!.version, check: c }, checkLines(c).join("\n"), c.exit_code === 0 ? EXIT.OK : EXIT.FAILURES);
    }
    default:
      fail(`unknown subcommand "${cmd}"\n${USAGE}`, EXIT.INVALID_ARGS);
  }
} catch (e) {
  gateFailure(e);
}
