// blueprint-sandbox.ts — a home, a library and the blueprint commands, all in
// one temporary root, for the blueprint tests.
//
// Every command runs as a real process with HOME, USERPROFILE and NIRVANA_HOME
// in the root, the engine's own skills tree, Orca off and the update check off,
// so no test reads or writes the owner's ~/.nirvana, ~/blueprints or library.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { stringify } from "yaml";
import { fakeHomeEnv } from "./fake-home.ts";
import { makeTempRoot, removeDir } from "./temp-dirs.ts";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..", "..");
export const SKILLS = path.join(ROOT, "skills");
const BLUEPRINT = path.join(SKILLS, "harness", "scripts", "blueprint.ts");
const INIT = path.join(SKILLS, "_shared", "scripts", "init-project.ts");
/** A test spawns Bun several times (init, the command, a check). */
export const BLUEPRINT_TIMEOUT_MS = 120_000;

export interface Run { status: number | null; stdout: string; stderr: string }

export interface Sandbox {
  root: string;
  /** NIRVANA_HOME: the library is `<home>/blueprints`. */
  nirvanaHome: string;
  library: string;
  env: NodeJS.ProcessEnv;
  blueprint(...args: string[]): Run;
  init(...args: string[]): Run;
  /** A program run in `cwd` with the sandbox's environment. */
  run(cwd: string, program: string, ...args: string[]): Run;
  /** The same sandbox root with another NIRVANA_HOME. */
  withHome(name: string): Sandbox;
  dispose(): void;
}

function makeEnv(root: string, nirvanaHome: string): NodeJS.ProcessEnv {
  const env = fakeHomeEnv(path.join(root, "home"), {
    NIRVANA_HOME: nirvanaHome, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_ORCA_HOST: "off", NIRVANA_NO_UPDATE_CHECK: "1",
  });
  for (const k of ["SQUADS_DIR", "BUSINESSES_DIR", "DNA_LIBRARY", "NIRVANA_PROJECT_ROOT", "NIRVANA_RUN_WORKSPACE"]) delete env[k];
  return env;
}

function sandboxAt(root: string, nirvanaHome: string): Sandbox {
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  fs.mkdirSync(nirvanaHome, { recursive: true });
  const env = makeEnv(root, nirvanaHome);
  const run = (cwd: string, program: string, ...args: string[]): Run => {
    const r = spawnSync(program, args, { cwd, env, encoding: "utf8", timeout: BLUEPRINT_TIMEOUT_MS, windowsHide: true });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return {
    root, nirvanaHome, library: path.join(nirvanaHome, "blueprints"), env,
    blueprint: (...args) => run(root, process.execPath, BLUEPRINT, ...args),
    init: (...args) => run(root, process.execPath, INIT, ...args),
    run,
    withHome: (name) => sandboxAt(root, path.join(root, name)),
    dispose: () => removeDir(root),
  };
}

export function makeSandbox(prefix: string): Sandbox {
  const root = makeTempRoot(prefix);
  return sandboxAt(root, path.join(root, "nirvana-home"));
}

/** Write each file (relative path → text), making the folders. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  }
}

/** Every file under `dir`, relative with `/`, sorted. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, base: string) => {
    for (const n of fs.readdirSync(d)) {
      const full = path.join(d, n);
      const rel = base ? `${base}/${n}` : n;
      if (fs.lstatSync(full).isDirectory()) walk(full, rel); else out.push(rel);
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return out.sort();
}

/** Every file under `dir` with its text: a picture to compare before and after. */
export function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(listFiles(dir).map((f) => [f, fs.readFileSync(path.join(dir, ...f.split("/")), "utf8")]));
}

export const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, ...rel.split("/")), "utf8");

export const RULE = "Start every answer with BLUEPRINT-OK.";
export const GREET_V1 = "export const greet = (name: string) => `hello ${name}`;\n";
export const GREET_TEST = [
  'import { expect, test } from "bun:test";',
  'import { greet } from "../scripts/greet.ts";',
  'test("greets by name", () => expect(greet("ana")).toBe("hello ana"));',
  "",
].join("\n");

/** The manifest of the test blueprint, with `over` merged on top. */
export function manifest(slug: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: "nirvana.blueprint/v1",
    slug,
    name: "Greeter",
    description: "A project that greets people by name, with its test.",
    version: "0.0.0",
    requires: { nirvana_os: ">=0.19.0", programs: ["bun"], runtimes: "any", library: { businesses: [], squads: [], "mind-clones": [] } },
    files: { owned: ["scripts/", "tests/", "method/"], seed: ["README.md", "docs/"], data: ["clients/"], exclude: ["outputs/", "**/.render/"] },
    agents: "AGENTS.blueprint.md",
    check: "bun test",
    ...over,
  };
}

/** A test blueprint folder: a rule, a script, a test as its check, method
 *  files, a seed file and a data folder. `files` adds or replaces files; a
 *  file mapped to null is left out. */
export function writeBlueprint(dir: string, slug: string, opts: { manifest?: Record<string, unknown>; files?: Record<string, string | null> } = {}): string {
  const files: Record<string, string | null> = {
    "blueprint.yaml": stringify(manifest(slug, opts.manifest)),
    "AGENTS.blueprint.md": `# Rules\n\n${RULE}\n`,
    "CHANGELOG.md": "# Changelog\n",
    "README.md": "# Greeter\n\nGreets people.\n",
    "docs/guide.md": "# Guide\n\nRun the tests with bun test.\n",
    "scripts/greet.ts": GREET_V1,
    "tests/greet.test.ts": GREET_TEST,
    "method/steps.md": "# Steps\n\n1. Read the name.\n",
    "method/old.md": "# Old notes\n",
    ...opts.files,
  };
  writeFiles(dir, Object.fromEntries(Object.entries(files).filter(([, v]) => v !== null)) as Record<string, string>);
  return dir;
}

/** The parsed JSON a command printed with --json. */
export function json(r: Run): any {
  try { return JSON.parse(r.stdout.trim().split("\n").pop() ?? ""); }
  catch { throw new Error(`not JSON (exit ${r.status}):\n${r.stdout}\n${r.stderr}`); }
}

/** How many times `needle` occurs in `text`. */
export const count = (text: string, needle: string) => text.split(needle).length - 1;
