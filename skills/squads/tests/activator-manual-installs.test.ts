// activator-manual-installs.test.ts — what an install line really is (field
// report, 2026-12-04: nine squads ended `nrv activate` in failure).
//
// Squad authors write a tool with no installer as what a person would do: a
// line that opens the download page, `true`, an echo, a sentence. Executed,
// each one "succeeded", the check failed again, and the activation reported a
// failure for a tool no shell could ever install; the page opened on every
// run. They also wrote `windows:` for win32, `optional: true` (never read),
// post_install maps (run as `[object Object]`) and hooks with `.` that ran in
// the caller's folder. Each case below is one of those.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnBudgetMs } from "../../harness/tests/helpers/test-budgets.ts";

const REPO = join(import.meta.dir, "..", "..", "..");
const ACTIVATOR = join(REPO, "skills", "squads", "lib", "activator.js");
const lib = require(ACTIVATOR);

const ALL = (cmd: string) => ["    install:", `      darwin: ${JSON.stringify(cmd)}`, `      linux: ${JSON.stringify(cmd)}`, `      win32: ${JSON.stringify(cmd)}`];

function squad(slug: string, deps: string[]): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "activator-manual-"));
  const dir = join(root, "squads", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "squad.yaml"), `name: ${slug}\nversion: "1.0.0"\nprotocol: "5.0"\ndescription: test\n`);
  writeFileSync(join(dir, "dependencies.yaml"), deps.join("\n") + "\n");
  return { root, dir };
}

function activate(s: { root: string; dir: string }, slug: string) {
  const r = spawnSync(process.execPath, [ACTIVATOR, "activate", slug], {
    encoding: "utf8",
    // The caller's folder is NOT the squad: a hook with `.` must not land here.
    cwd: s.root,
    env: {
      ...process.env,
      NIRVANA_RESOLVED_SQUAD_PATH: s.dir,
      NIRVANA_HOME: s.root,
      NIRVANA_STATE_DIR: join(s.root, "state"),
    },
  });
  return { status: r.status, json: JSON.parse(r.stdout) };
}

describe("an install line that installs nothing is shown, never run", () => {
  test("a download page, a sentence and a missing package manager are warnings with the instruction", () => {
    const s = squad("manual-squad", [
      "system:",
      "  - name: page-tool-xyz",
      '    check: "command -v page-tool-xyz"',
      ...ALL("open https://example.invalid/download"),
      "  - name: prose-tool-xyz",
      '    check: "command -v prose-tool-xyz"',
      ...ALL("Download prose-tool from https://example.invalid and put it on PATH"),
      "  - name: pm-tool-xyz",
      '    check: "command -v pm-tool-xyz"',
      ...ALL("no-such-package-manager-xyz install pm-tool-xyz"),
    ]);
    try {
      const { status, json } = activate(s, "manual-squad");
      expect(status).toBe(0);
      expect(json.failures).toEqual([]);
      const byName = Object.fromEntries(json.steps.system.map((i: any) => [i.name, i]));
      for (const n of ["page-tool-xyz", "prose-tool-xyz", "pm-tool-xyz"]) expect(byName[n].status).toBe("missing_system_tool");
      expect(byName["page-tool-xyz"].note).toContain("https://example.invalid/download");
      expect(byName["prose-tool-xyz"].note).toContain("put it on PATH");
      expect(json.warnings.length).toBe(3);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, spawnBudgetMs(2));

  test("`true` means not needed on this platform; a `manual` entry names what to do", () => {
    const s = squad("noop-squad", [
      "system:",
      "  - name: noop-tool-xyz",
      '    check: "command -v noop-tool-xyz"',
      ...ALL("true"),
      "  - name: manual-tool-xyz",
      '    check: "command -v manual-tool-xyz"',
      "    manual:",
      '      darwin: "Install it from the App Store"',
      '      linux: "Install it from the App Store"',
      '      win32: "Install it from the App Store"',
    ]);
    try {
      const { status, json } = activate(s, "noop-squad");
      expect(status).toBe(0);
      const byName = Object.fromEntries(json.steps.system.map((i: any) => [i.name, i]));
      expect(byName["noop-tool-xyz"].status).toBe("install_unsupported_platform");
      expect(byName["manual-tool-xyz"].status).toBe("missing_system_tool");
      expect(byName["manual-tool-xyz"].note).toContain("App Store");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, spawnBudgetMs(2));

  test("an optional tool is reported, and its install never runs", () => {
    const s = squad("optional-squad", [
      "system:",
      "  - name: optional-tool-xyz",
      '    check: "command -v optional-tool-xyz"',
      "    optional: true",
      ...ALL("touch ./optional-install-ran"),
    ]);
    try {
      const { status, json } = activate(s, "optional-squad");
      expect(status).toBe(0);
      expect(json.steps.system[0].status).toBe("optional_missing");
      expect(json.warnings).toEqual([]);
      expect(existsSync(join(s.root, "optional-install-ran"))).toBe(false);
      expect(existsSync(join(s.dir, "optional-install-ran"))).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, spawnBudgetMs(2));
});

describe("post_install runs in the squad, with the squad's environment", () => {
  test("`.` is the squad folder, a map runs its command, an optional failure is not a warning", () => {
    const s = squad("hook-squad", [
      "post_install:",
      '  - "touch ./string-hook-ran"',
      "  - name: map-hook",
      '    command: "touch ./map-hook-ran"',
      "  - name: optional-hook",
      '    command: "exit 3"',
      "    optional: true",
    ]);
    try {
      const { status, json } = activate(s, "hook-squad");
      expect(status).toBe(0);
      expect(existsSync(join(s.dir, "string-hook-ran"))).toBe(true);
      expect(existsSync(join(s.dir, "map-hook-ran"))).toBe(true);
      expect(existsSync(join(s.root, "string-hook-ran"))).toBe(false);
      const items = json.steps.post_install.items;
      expect(items.map((i: any) => i.status)).toEqual(["ok", "ok", "optional_unavailable"]);
      expect(json.warnings).toEqual([]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, spawnBudgetMs(2));

  test("a CLI in the squad's node_modules resolves by name", () => {
    const s = squad("env-squad", ["post_install:", '  - "env-cli-xyz"']);
    const bin = join(s.root, ".nirvana", "envs", "env-squad", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "env-cli-xyz"), "#!/bin/sh\ntouch ./env-cli-ran\n");
    chmodSync(join(bin, "env-cli-xyz"), 0o755);
    try {
      const { json } = activate(s, "env-squad");
      expect(json.steps.post_install.items[0].status).toBe("ok");
      expect(existsSync(join(s.dir, "env-cli-ran"))).toBe(true);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, spawnBudgetMs(2));
});

describe("install-line classifier", () => {
  test("platform aliases read as the canonical key", () => {
    expect(lib._forPlatform({ windows: "winget install x" }, "win32")).toBe("winget install x");
    expect(lib._forPlatform({ macos: "brew install x" }, "darwin")).toBe("brew install x");
    expect(lib._forPlatform({ darwin: "brew install x" }, "linux")).toBeNull();
  });

  test("pages, no-ops and lone echoes are instructions; real commands are not", () => {
    expect(lib._manualInstruction("start https://x.invalid/d")).toBe("download it from https://x.invalid/d");
    expect(lib._manualInstruction("xdg-open https://x.invalid/d")).toBe("download it from https://x.invalid/d");
    expect(lib._manualInstruction("true")).toBe("");
    expect(lib._manualInstruction("echo 'macOS has no tc; use dnctl'")).toBe("macOS has no tc; use dnctl");
    expect(lib._manualInstruction("brew install git")).toBeNull();
    expect(lib._manualInstruction("echo hi && brew install x")).toBeNull();
    expect(lib._manualInstruction("curl -LsSf https://astral.sh/uv/install.sh | sh")).toBeNull();
    expect(lib._leadingProgram("FOO=1 choco install x")).toBe("choco");
    expect(lib._leadingProgram("cd x && make")).toBeNull();
  });
});

// An installer that drops its program in ~/.local/bin (grok, uv, the dotnet
// symlink) left it off the activator's own PATH, so the check right after the
// install failed although the install worked (field test, 2026-12-05).
describe("a program installed into ~/.local/bin is found by the check after the install", () => {
  test.skipIf(process.platform === "win32")("the recheck passes and the folder is reported", () => {
    const s = squad("localbin-squad", [
      "system:",
      "  - name: localbin-tool-xyz",
      '    check: "localbin-tool-xyz --version"',
      "    install:",
      `      darwin: "mkdir -p \\"$HOME/.local/bin\\" && printf '#!/bin/sh\\\\nexit 0\\\\n' > \\"$HOME/.local/bin/localbin-tool-xyz\\" && chmod 755 \\"$HOME/.local/bin/localbin-tool-xyz\\""`,
      `      linux: "mkdir -p \\"$HOME/.local/bin\\" && printf '#!/bin/sh\\\\nexit 0\\\\n' > \\"$HOME/.local/bin/localbin-tool-xyz\\" && chmod 755 \\"$HOME/.local/bin/localbin-tool-xyz\\""`,
    ]);
    const home = join(s.root, "home");
    mkdirSync(home, { recursive: true });
    try {
      const r = spawnSync(process.execPath, [ACTIVATOR, "activate", "localbin-squad"], {
        encoding: "utf8",
        cwd: s.root,
        env: {
          ...process.env,
          HOME: home,
          NIRVANA_SKILLS_DIR: join(REPO, "skills"),
          PATH: (process.env.PATH ?? "").split(":").filter((d) => !d.endsWith("/.local/bin")).join(":"),
          NIRVANA_RESOLVED_SQUAD_PATH: s.dir,
          NIRVANA_HOME: s.root,
          NIRVANA_STATE_DIR: join(s.root, "state"),
        },
      });
      const item = JSON.parse(r.stdout).steps.system[0];
      expect(item.status).toBe("installed");
      expect(item.path_added).toEqual([join(home, ".local", "bin")]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, spawnBudgetMs(2));
});
