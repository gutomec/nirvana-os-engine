// activator-python-discovery.test.ts — the Python branch on a machine we know
// nothing about.
//
// Bun is there. "Probably" a node and a python, and no idea which. The
// activator used to probe `pip --version`, fall back to `pip3`, and install
// with `--user` into whatever Python that pip belonged to, never having asked.
// Measured on the maintainer's own machine: `python` on PATH was a dead shim
// ("Failed to locate 'python'", exit 1) ahead of a working `python3`; the
// Homebrew Python carried an EXTERNALLY-MANAGED marker, so `--user` there is
// refused by PEP 668; and 0 of the 48 Python entries in the installed library
// declared a `check:`, so pip ran on every activation of all 118 squads that
// declare Python at all.
//
// Every case here runs the real activator as a subprocess against fake
// interpreters on PATH and asserts on the argv they were actually given.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { callsOf, deadShims, fakePython, fakeUv, seedFakeVenv } from "./helpers/fake-python.ts";

const REPO = join(import.meta.dir, "..", "..", "..");
const ACTIVATOR = join(REPO, "skills", "squads", "lib", "activator.js");
const POSIX = process.platform !== "win32";
const { _pythonCandidates } = createRequire(import.meta.url)(ACTIVATOR) as { _pythonCandidates: (platform: string) => string[][] };

interface Fixture { root: string; squadDir: string; binDir: string; venvDir: string; satisfied: string; }

function fixture(pythonDeps: string): Fixture {
  const root = mkdtempSync(join(tmpdir(), "activator-python-"));
  const squadDir = join(root, "squads", "py-squad");
  const binDir = join(root, "bin");
  mkdirSync(squadDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(squadDir, "squad.yaml"), 'name: py-squad\nversion: "1.0.0"\nprotocol: "5.0"\ndescription: test\n');
  writeFileSync(join(squadDir, "dependencies.yaml"), pythonDeps);
  // Every probed name is dead until a test brings one to life, so the machine
  // running the suite cannot answer for the machine under test.
  if (POSIX) deadShims(binDir);
  // NIRVANA_HOME points at the fixture, so the squad's own venv lands here.
  return { root, squadDir, binDir, venvDir: join(root, ".nirvana", "envs", "py-squad", ".venv"), satisfied: join(root, "pip-satisfied") };
}

/** A PATH holding ONLY the fixture's fakes plus the directory bun lives in, so
 *  the machine's real python, uv and pip can never answer a probe. */
function isolatedPath(f: Fixture): string {
  const bunDir = join(process.execPath, "..");
  return `${f.binDir}${delimiter}${bunDir}${delimiter}/usr/bin${delimiter}/bin`;
}

/** Run the activator and hand back its exit code and its own account of what
 *  it did: `activate` prints the activation record as JSON on stdout in both
 *  modes, and that record is what every assertion below reads. */
function activate(f: Fixture, flags: string[] = []) {
  const r = spawnSync(process.execPath, [ACTIVATOR, "activate", "py-squad", ...flags], {
    encoding: "utf8",
    env: {
      ...process.env,
      NIRVANA_SKILLS_DIR: join(REPO, "skills"),
      NIRVANA_RESOLVED_SQUAD_PATH: f.squadDir,
      NIRVANA_STATE_DIR: join(f.root, "state"),
      NIRVANA_HOME: f.root,
      PATH: isolatedPath(f),
    },
  });
  let result: any = null;
  try { result = JSON.parse(r.stdout ?? ""); } catch { /* a crash prints no JSON; the status assertion says so */ }
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", result };
}

const DEPS_ONE = 'python:\n  - "pyyaml>=6.0"\n';
const installs = (calls: string[][]) => calls.filter((c) => c[0] === "-m" && c[1] === "pip" && c[2] === "install" && !c.includes("--dry-run"));
const dryRuns = (calls: string[][]) => calls.filter((c) => c.includes("--dry-run"));
const probes = (calls: string[][]) => calls.filter((c) => c[0] === "-c");

describe("where python3 is tried", () => {
  test("Windows tries the py launcher and python first, and python3 last — the Store alias lives there", () => {
    expect(_pythonCandidates("win32")).toEqual([["py", "-3"], ["python"], ["python3"]]);
  });
  test("POSIX tries the versioned names newest first, then python3, then python", () => {
    const posix = [["python3.14"], ["python3.13"], ["python3.12"], ["python3.11"], ["python3.10"], ["python3"], ["python"]];
    expect(_pythonCandidates("darwin")).toEqual(posix);
    expect(_pythonCandidates("linux")).toEqual(posix);
  });
});

describe("when the install runs", () => {
  test.skipIf(!POSIX)("the first activation installs INTO the squad's own venv, with the token as one argument", () => {
    const f = fixture(DEPS_ONE);
    const log = join(f.root, "py.log");
    const py = fakePython(f.binDir, "python3", log, { version: "3.11", satisfiedFlag: f.satisfied });
    seedFakeVenv(f.venvDir, py);
    try {
      const r = activate(f);
      expect(r.status).toBe(0);
      const calls = callsOf(log);
      expect(dryRuns(calls)).toHaveLength(0);
      expect(installs(calls)).toEqual([["-m", "pip", "install", "pyyaml>=6.0"]]);
      expect(r.result.steps.python).toMatchObject({ status: "installed", venv: f.venvDir });
      // Never the venv the squads used to share.
      expect(existsSync(join(f.root, ".nirvana", "python", "venv"))).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("an unchanged declaration installs nothing on the next activation; a changed one installs again", () => {
    const f = fixture(DEPS_ONE);
    const log = join(f.root, "py.log");
    const py = fakePython(f.binDir, "python3", log, { version: "3.11", satisfiedFlag: f.satisfied });
    seedFakeVenv(f.venvDir, py);
    try {
      expect(activate(f).status).toBe(0);
      const second = activate(f);
      expect(second.result.steps.python).toMatchObject({ status: "already_present" });
      expect(installs(callsOf(log))).toHaveLength(1);
      writeFileSync(join(f.squadDir, "dependencies.yaml"), 'python:\n  - "pyyaml>=6.0.1"\n');
      expect(activate(f).result.steps.python).toMatchObject({ status: "installed" });
      expect(installs(callsOf(log)).at(-1)).toEqual(["-m", "pip", "install", "pyyaml>=6.0.1"]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});

describe("which interpreter", () => {
  test.skipIf(!POSIX)("a dead shim first on PATH is skipped by proof of execution, not by name", () => {
    // The maintainer's machine: `python` printed "Failed to locate 'python'"
    // and exited 1, ahead of a working `python3`. POSIX tries python3 first, so
    // here the dead one IS python3 and the working one is python.
    const f = fixture(DEPS_ONE);
    const deadLog = join(f.root, "dead.log");
    const liveLog = join(f.root, "live.log");
    fakePython(f.binDir, "python3", deadLog, { version: "3.11", satisfiedFlag: f.satisfied, broken: true });
    fakePython(f.binDir, "python", liveLog, { version: "3.11", satisfiedFlag: f.satisfied });
    try {
      const r = activate(f);
      expect(r.status).toBe(0);
      expect(probes(callsOf(deadLog))).toHaveLength(1);          // asked, and it failed
      expect(installs(callsOf(deadLog))).toHaveLength(0);        // never trusted with anything
      expect(r.result.steps.python).toMatchObject({ status: "installed" });
      expect(installs(callsOf(liveLog))).toHaveLength(1);
      expect(existsSync(join(f.venvDir, "pyvenv.cfg"))).toBe(true);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("an interpreter below 3.8 cannot prove anything and is skipped", () => {
    const f = fixture(DEPS_ONE);
    const oldLog = join(f.root, "old.log");
    const newLog = join(f.root, "new.log");
    fakePython(f.binDir, "python3", oldLog, { version: "3.7", satisfiedFlag: f.satisfied });
    fakePython(f.binDir, "python", newLog, { version: "3.12", satisfiedFlag: f.satisfied });
    try {
      const r = activate(f);
      expect(r.status).toBe(0);
      expect(installs(callsOf(oldLog))).toHaveLength(0);
      expect(r.result.steps.python.status).toBe("installed");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("no usable Python and no uv: reported as a warning with a hint, and the activation goes on", () => {
    const f = fixture(DEPS_ONE);
    fakePython(f.binDir, "python3", join(f.root, "old.log"), { version: "3.7", satisfiedFlag: f.satisfied });
    try {
      const r = activate(f);
      expect(r.status).toBe(0);   // not a failure: a buyer's machine without Python must not fail every other step
      const step = r.result.steps.python;
      expect(step.status).toBe("python_unavailable");
      expect(step.hint).toContain("uv");
      expect(existsSync(f.venvDir)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});

describe("uv, when it is on the machine", () => {
  test.skipIf(!POSIX)("creates the venv with --seed --no-project and installs with --python <venv>; the next activation spawns nothing", () => {
    const f = fixture(DEPS_ONE);
    const uvLog = join(f.root, "uv.log");
    const pyLog = join(f.root, "py.log");
    // The interpreter uv copies into the venv; nothing else on PATH answers to python.
    const pySrc = fakePython(join(f.root, "src"), "python", pyLog, { version: "3.12", satisfiedFlag: f.satisfied });
    fakeUv(f.binDir, uvLog, pySrc);
    try {
      const first = activate(f);
      expect(first.status).toBe(0);
      const uv = callsOf(uvLog);
      // No 3.10+ answered on PATH: uv is asked for one, from the machine or its own download.
      expect(uv).toContainEqual(["venv", "--seed", "--no-project", "--python", ">=3.10", f.venvDir]);
      expect(uv).toContainEqual(["pip", "install", "--python", join(f.venvDir, "bin", "python"), "pyyaml>=6.0"]);
      expect(first.result.steps.python).toMatchObject({ status: "installed" });
      // Second activation: the declared specs hash the same, so neither uv nor pip runs.
      const second = activate(f);
      expect(second.status).toBe(0);
      expect(dryRuns(callsOf(pyLog))).toHaveLength(0);
      expect(callsOf(uvLog).filter((c) => c[0] === "pip" && c[1] === "install")).toHaveLength(1);
      expect(second.result.steps.python).toMatchObject({ status: "already_present" });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});

describe("--dry-run", () => {
  test.skipIf(!POSIX)("plans the venv and the install without creating either", () => {
    const f = fixture(DEPS_ONE);
    fakePython(f.binDir, "python3", join(f.root, "py.log"), { version: "3.11", satisfiedFlag: f.satisfied });
    try {
      const r = activate(f, ["--dry-run"]);
      expect(r.status).toBe(0);
      expect(existsSync(f.venvDir)).toBe(false);
      // `--dry-run` prints the plan as JSON on stdout; that is the contract the
      // plan test in activator-package-token-injection reads too.
      const step = r.result.steps.python;
      expect(step.status).toBe("would_install");
      expect(step.would_create_venv).toContain("-m venv");
      expect(step.argv.at(-1)).toBe("pyyaml>=6.0");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});

// Stock macOS answers `python3` with 3.9, which current numpy, pandas,
// scikit-learn and google-genai no longer install on (field test, 2026-12-05).
describe("a Python new enough for current packages", () => {
  test.skipIf(!POSIX)("python3 at 3.9 and python3.12 beside it: the venv is made with 3.12", () => {
    const f = fixture(DEPS_ONE);
    const oldLog = join(f.root, "old.log");
    const newLog = join(f.root, "new.log");
    fakePython(f.binDir, "python3", oldLog, { version: "3.9", satisfiedFlag: f.satisfied });
    fakePython(f.binDir, "python3.12", newLog, { version: "3.12", satisfiedFlag: f.satisfied });
    try {
      const r = activate(f);
      expect(r.status).toBe(0);
      expect(callsOf(newLog).some((c) => c[0] === "-m" && c[1] === "venv")).toBe(true);
      expect(callsOf(oldLog).some((c) => c[0] === "-m" && c[1] === "venv")).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("only a 3.9 on the machine: it is used, and a failed install says why and what to install", () => {
    const f = fixture(DEPS_ONE);
    const log = join(f.root, "py.log");
    const py = fakePython(f.binDir, "python3", log, { version: "3.9", satisfiedFlag: f.satisfied });
    seedFakeVenv(f.venvDir, py);
    writeFileSync(join(f.venvDir, "pyvenv.cfg"), "home = fake\nversion = 3.9.6\n");
    // The venv's pip refuses, the way a package that needs 3.10 does.
    writeFileSync(join(f.venvDir, "bin", "python"), "#!/bin/sh\necho 'ERROR: No matching distribution found for numpy>=2.1' >&2\nexit 1\n", { mode: 0o755 });
    try {
      const r = activate(f);
      const step = r.result.steps.python;
      expect(step.status).toBe("install_failed");
      expect(String(step.error)).toContain("Python 3.9");
      expect(String(step.error)).toContain("3.10");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("a venv made with 3.9 is remade with 3.12 once 3.12 is on the machine", () => {
    const f = fixture(DEPS_ONE);
    const oldLog = join(f.root, "old.log");
    const newLog = join(f.root, "new.log");
    const old = fakePython(join(f.root, "src"), "python3", oldLog, { version: "3.9", satisfiedFlag: f.satisfied });
    seedFakeVenv(f.venvDir, old);
    writeFileSync(join(f.venvDir, "pyvenv.cfg"), "home = /usr/bin\nversion = 3.9.6\n");
    fakePython(f.binDir, "python3.12", newLog, { version: "3.12", satisfiedFlag: f.satisfied });
    try {
      const r = activate(f);
      expect(r.status).toBe(0);
      expect(callsOf(newLog).some((c) => c[0] === "-m" && c[1] === "venv" && c[2] === f.venvDir)).toBe(true);
      expect(r.result.steps.python).toMatchObject({ status: "installed" });
      expect(installs(callsOf(newLog))).toEqual([["-m", "pip", "install", "pyyaml>=6.0"]]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("with uv and a 3.12 on PATH, uv is pointed at that interpreter", () => {
    const f = fixture(DEPS_ONE);
    const uvLog = join(f.root, "uv.log");
    const py = fakePython(f.binDir, "python3.12", join(f.root, "py.log"), { version: "3.12", satisfiedFlag: f.satisfied });
    fakeUv(f.binDir, uvLog, py);
    try {
      expect(activate(f).status).toBe(0);
      expect(callsOf(uvLog)).toContainEqual(["venv", "--seed", "--no-project", "--python", py, f.venvDir]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!POSIX)("an interpreter uv refuses is passed over for the next one", () => {
    // The maintainer's Mac: a Homebrew 3.14 answered the probe, and uv refused it
    // ("Broken Python installation, platform.mac_ver() returned an empty value").
    const f = fixture(DEPS_ONE);
    const uvLog = join(f.root, "uv.log");
    const broken = fakePython(f.binDir, "python3.14", join(f.root, "b.log"), { version: "3.14", satisfiedFlag: f.satisfied });
    const good = fakePython(f.binDir, "python3.12", join(f.root, "g.log"), { version: "3.12", satisfiedFlag: f.satisfied });
    fakeUv(f.binDir, uvLog, good);
    // uv exits 2 for the 3.14, the way it does for a broken installation.
    const uvBin = join(f.binDir, "uv");
    const body = readFileSync(uvBin, "utf8").replace('if [ "$1" = "venv" ]; then', `if [ "$1" = "venv" ] && [ "$5" = ${JSON.stringify(broken)} ]; then echo "error: Broken Python installation" >&2; exit 2; fi\nif [ "$1" = "venv" ]; then`);
    writeFileSync(uvBin, body, { mode: 0o755 });
    try {
      const r = activate(f);
      expect(r.status).toBe(0);
      const venvCalls = callsOf(uvLog).filter((c) => c[0] === "venv");
      expect(venvCalls.map((c) => c[4])).toEqual([broken, good]);
      expect(r.result.steps.python).toMatchObject({ status: "installed" });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});
