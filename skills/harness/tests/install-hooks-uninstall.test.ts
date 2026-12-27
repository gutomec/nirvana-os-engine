// install-hooks-uninstall.test.ts — `nrv install --uninstall` is the exact
// inverse of what `nrv install` wrote: the PATH block in a shell rc file, and
// our hook keys in settings.json.
//
// Neither had a test before this file: the rc-file write (wireLocalBinOnPath)
// had no reverse call at all — `--uninstall` skipped it entirely, so a shell
// profile kept the marker + PATH line forever. settings.json was already
// symmetric (patchSettings takes a mode), but nothing proved it end to end.
//
// Runs with a real HOME/USERPROFILE redirect (never NIRVANA_SKIP_PATH_PERSIST,
// which would skip the write this test exists to reverse) — every write lands
// inside the temporary root, never the real profile.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "./helpers/temp-dirs.ts";
import { codexHookHash, readCodexHookState } from "../../_shared/lib/codex-hooks.ts";

const IS_WINDOWS = process.platform === "win32";
const REPO = join(import.meta.dir, "..", "..", "..");
const INSTALL = join(REPO, "skills", "_shared", "scripts", "install.ts");

const ROOTS: string[] = [];
afterAll(() => { for (const r of ROOTS) removeDir(r); });

function home(): string {
  const root = mkdtempSync(join(tmpdir(), "nrv-uninstall-hooks-"));
  ROOTS.push(root);
  return root;
}

function run(args: string[], root: string, envOverride: Record<string, string> = {}) {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: root,
    USERPROFILE: root,
    NIRVANA_SKILLS_DIR: join(REPO, "skills"),
    PIP_CACHE_DIR: join(root, ".pip-cache"),
    PIP_TARGET: join(root, ".pip-target"),
    PYTHONUSERBASE: join(root, ".python-user"),
    PIP_NO_INDEX: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    SHELL: "/bin/zsh",
    ...envOverride,
  };
  delete env.NIRVANA_SKIP_PATH_PERSIST;
  delete env.CODEX_HOME; // ~/.codex under the fake HOME, never the real one // this test targets the write it exists to reverse
  delete env.HERMES_HOME;
  delete env.NIRVANA_CONNECTOR_BRIDGE;
  delete env.NIRVANA_CONNECTOR_BRIDGE_ARGS_JSON;
  const r = spawnSync(process.execPath, [INSTALL, ...args], { cwd: root, env, encoding: "utf8", windowsHide: true });
  return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe.skipIf(IS_WINDOWS)("nrv install — no SHELL in the environment (sandboxes, agent harnesses)", () => {
  test("covers zsh, bash and the login profile, and uninstall removes all three blocks", () => {
    // ~/.profile alone left every macOS zsh user without nrv: zsh never reads it.
    const root = home();
    expect(run([], root, { SHELL: "" }).code).toBe(0);
    for (const f of [".zshrc", ".bashrc", ".profile"]) {
      expect(readFileSync(join(root, f), "utf8"), f).toContain("# nirvana-os: nrv on PATH");
    }
    expect(run(["--uninstall"], root, { SHELL: "" }).code).toBe(0);
    for (const f of [".zshrc", ".bashrc", ".profile"]) expect(existsSync(join(root, f)), f).toBe(false); // created solely by us
  });
});

describe.skipIf(IS_WINDOWS)("nrv install — bash as the shell", () => {
  const BASH = { SHELL: "/bin/bash" };
  const BLOCK = '\n# nirvana-os: nrv on PATH\nexport PATH="$HOME/.local/bin:$PATH"\n';
  /** A home as a Linux system makes it: ~/.profile reads ~/.bashrc, where programs add their folders. */
  function linuxHome(): string {
    const root = home();
    writeFileSync(join(root, ".profile"), 'if [ -n "$BASH_VERSION" ]; then\n  [ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\nfi\n', "utf8");
    writeFileSync(join(root, ".bashrc"), 'export PATH="$HOME/.some-tool/bin:$PATH"\n', "utf8");
    return root;
  }
  /** The PATH a login bash of that home has. */
  const loginPath = (root: string) => spawnSync("bash", ["-lc", 'printf "%s" "$PATH"'], { env: { HOME: root, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout;

  test("no ~/.bash_profile is made, so a login bash goes on reading ~/.profile and ~/.bashrc", () => {
    const root = linuxHome();
    expect(run([], root, BASH).code).toBe(0);
    expect(existsSync(join(root, ".bash_profile"))).toBe(false);
    expect(loginPath(root)).toContain(`${root}/.some-tool/bin`);
    expect(loginPath(root)).toContain(`${root}/.local/bin`);
  });

  test("a ~/.bash_profile of the person's gets the line, and the uninstall takes it out", () => {
    const root = linuxHome();
    writeFileSync(join(root, ".bash_profile"), ". ~/.bashrc\n", "utf8");
    expect(run([], root, BASH).code).toBe(0);
    expect(readFileSync(join(root, ".bash_profile"), "utf8")).toBe(`. ~/.bashrc\n${BLOCK}`);
    expect(run(["--uninstall"], root, BASH).code).toBe(0);
    expect(readFileSync(join(root, ".bash_profile"), "utf8")).toBe(". ~/.bashrc\n");
  });

  test("the one an earlier version made goes away when it holds nothing else", () => {
    const root = linuxHome();
    writeFileSync(join(root, ".bash_profile"), BLOCK, "utf8");
    expect(loginPath(root)).not.toContain(".some-tool");
    const dry = run(["--dry"], root, BASH);
    expect(dry.out).toContain("would remove the ~/.bash_profile an earlier version made");
    expect(readFileSync(join(root, ".bash_profile"), "utf8")).toBe(BLOCK);
    expect(run([], root, BASH).code).toBe(0);
    expect(existsSync(join(root, ".bash_profile"))).toBe(false);
    expect(loginPath(root)).toContain(`${root}/.some-tool/bin`);
  });

  test("one another program wrote in since keeps its lines and reads ~/.profile again", () => {
    const root = linuxHome();
    const added = `\n# Added by another installer\nexport PATH="${root}/.other/bin:$PATH"\n`;
    writeFileSync(join(root, ".bash_profile"), BLOCK + added, "utf8");
    // As on an update: nrv is already on PATH.
    expect(run([], root, { ...BASH, PATH: `${join(root, ".local", "bin")}:${process.env.PATH}` }).code).toBe(0);
    const kept = readFileSync(join(root, ".bash_profile"), "utf8");
    expect(kept).toContain(added);
    for (const folder of [".some-tool/bin", ".other/bin", ".local/bin"]) expect(loginPath(root), folder).toContain(`${root}/${folder}`);
    // A second install changes nothing more.
    expect(run([], root, BASH).code).toBe(0);
    expect(readFileSync(join(root, ".bash_profile"), "utf8")).toBe(kept);
    // One that reads ~/.bashrc by itself is the person's way, and stays as it is.
    const own = `${BLOCK}. ~/.bashrc\n`;
    writeFileSync(join(root, ".bash_profile"), own, "utf8");
    expect(run([], root, BASH).code).toBe(0);
    expect(readFileSync(join(root, ".bash_profile"), "utf8")).toBe(own);
  });
});

describe.skipIf(IS_WINDOWS)("nrv install --uninstall — shell rc file (POSIX; Windows persists to the registry instead)", () => {
  test("removes exactly the PATH block it added, leaving every other byte identical", () => {
    const root = home();
    const zshrcBefore = "# my own aliases\nalias ll=\"ls -la\"\n";
    const profileBefore = "umask 022\n";
    writeFileSync(join(root, ".zshrc"), zshrcBefore, "utf8");
    writeFileSync(join(root, ".profile"), profileBefore, "utf8");

    const install = run([], root);
    expect(install.code).toBe(0);
    const zshrcAfterInstall = readFileSync(join(root, ".zshrc"), "utf8");
    const profileAfterInstall = readFileSync(join(root, ".profile"), "utf8");
    expect(zshrcAfterInstall).toContain("# nirvana-os: nrv on PATH");
    expect(profileAfterInstall).toContain("# nirvana-os: nrv on PATH");
    // The block is appended, so the original bytes are still a prefix.
    expect(zshrcAfterInstall.startsWith(zshrcBefore)).toBe(true);
    expect(profileAfterInstall.startsWith(profileBefore)).toBe(true);

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code).toBe(0);
    expect(readFileSync(join(root, ".zshrc"), "utf8")).toBe(zshrcBefore);
    expect(readFileSync(join(root, ".profile"), "utf8")).toBe(profileBefore);
  }, 30_000);

  test("--dry reports the removal and touches nothing", () => {
    const root = home();
    writeFileSync(join(root, ".zshrc"), "export FOO=bar\n", "utf8");
    expect(run([], root).code).toBe(0);
    const before = readFileSync(join(root, ".zshrc"), "utf8");

    const dry = run(["--uninstall", "--dry"], root);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("would remove the PATH block from ~/.zshrc");
    expect(readFileSync(join(root, ".zshrc"), "utf8")).toBe(before);
  }, 30_000);

  test("a file we created from nothing is removed entirely, not left as an empty file", () => {
    const root = home();
    expect(existsSync(join(root, ".profile"))).toBe(false);
    expect(run([], root).code).toBe(0);
    expect(existsSync(join(root, ".profile"))).toBe(true); // install created it fresh

    const dry = run(["--uninstall", "--dry"], root);
    expect(dry.out).toContain("we created it");
    expect(existsSync(join(root, ".profile"))).toBe(true); // dry touches nothing

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code).toBe(0);
    expect(uninstall.out).toContain("removed ~/.profile (was created solely by us)");
    expect(existsSync(join(root, ".profile"))).toBe(false);
  }, 30_000);

  test("a marker with a hand-edited follow-line is reported and left alone", () => {
    const root = home();
    const tampered = "# nirvana-os: nrv on PATH\nexport PATH=\"/opt/custom:$PATH\"\n";
    writeFileSync(join(root, ".zshrc"), tampered, "utf8");

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code).toBe(0);
    expect(uninstall.out).toContain("does not match what we wrote");
    expect(readFileSync(join(root, ".zshrc"), "utf8")).toBe(tampered);
  }, 30_000);

  test("no marker present — uninstall is a silent no-op for that file", () => {
    const root = home();
    const untouched = "export PATH=\"/opt/custom:$PATH\"\n";
    writeFileSync(join(root, ".zshrc"), untouched, "utf8");

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code).toBe(0);
    expect(uninstall.out).not.toContain(".zshrc");
    expect(readFileSync(join(root, ".zshrc"), "utf8")).toBe(untouched);
  }, 30_000);
});

describe("nrv install --uninstall — settings.json (symmetric with install, now proven end to end)", () => {
  test("removes only our hook entries; the user's own hooks and keys survive", () => {
    const root = home();
    const claudeDir = join(root, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const userSettings = {
      theme: "dark",
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ name: "user-own-hook", type: "command", command: "echo mine" }] }],
      },
    };
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify(userSettings, null, 2) + "\n", "utf8");

    const install = run([], root);
    expect(install.code).toBe(0);
    const afterInstall = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    expect(afterInstall.theme).toBe("dark");
    const preHooks = afterInstall.hooks.PreToolUse;
    expect(preHooks.some((g: any) => g.hooks.some((h: any) => h.command?.includes("audit-emit-from-hook.ts")))).toBe(true);
    expect(preHooks.some((g: any) => g.hooks.some((h: any) => h.name === "user-own-hook"))).toBe(true);

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code).toBe(0);
    const afterUninstall = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    expect(afterUninstall.theme).toBe("dark");
    const keptHooks = afterUninstall.hooks.PreToolUse;
    expect(keptHooks.some((g: any) => g.hooks.some((h: any) => h.name === "user-own-hook"))).toBe(true);
    expect(keptHooks.some((g: any) => g.hooks.some((h: any) => h.command?.includes("audit-emit-from-hook.ts")))).toBe(false);
  }, 30_000);

  test("a settings.json that never had our hooks is not rewritten", () => {
    const root = home();
    const claudeDir = join(root, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const raw = JSON.stringify({ theme: "light" }, null, 2) + "\n";
    writeFileSync(join(claudeDir, "settings.json"), raw, "utf8");

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code).toBe(0);
    expect(readFileSync(join(claudeDir, "settings.json"), "utf8")).toBe(raw);
    // No backup file created for a settings.json nothing changed in.
    const files = existsSync(claudeDir) ? readdirSync(claudeDir) : [];
    expect(files.filter((f: string) => f.includes(".nirvana-backup."))).toHaveLength(0);
  }, 30_000);
});


describe("nrv install — Codex: hooks.json AND the trust record, symmetric on uninstall", () => {
  test("writes our two handlers, records a trust hash Codex would compute, and --check sees it", () => {
    const root = home();
    const codexDir = join(root, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const configBefore = 'model = "gpt-5.6-sol"\n\n[projects."/x"]\ntrust_level = "trusted"\n';
    writeFileSync(join(codexDir, "config.toml"), configBefore, "utf8");
    // A hook of the user's own, already there: it must survive and keep its slot.
    writeFileSync(join(codexDir, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }] } }, null, 2) + "\n", "utf8");

    const install = run([], root);
    expect(install.code, install.out).toBe(0);
    const hooks = JSON.parse(readFileSync(join(codexDir, "hooks.json"), "utf8"));
    expect(hooks.hooks.PreToolUse[0].hooks[0].command).toBe("echo mine");
    const ours = hooks.hooks.PreToolUse[1];
    expect(ours.matcher).toBe("Bash|apply_patch");
    expect(ours.hooks[0].command).toContain("audit-emit-from-hook.ts");
    expect(ours.hooks[0].command).toContain(" pre codex");
    expect(hooks.hooks.PostToolUse[0].hooks[0].command).toContain(" post codex");
    const session = hooks.hooks.SessionStart[0];
    expect(session.hooks[0].command).toContain('gemini-session-start.ts" --session codex');
    expect(session.hooks[0].async).toBeUndefined(); // the model has to read its answer

    const state = readCodexHookState(join(codexDir, "config.toml"));
    const preKey = `${join(codexDir, "hooks.json")}:pre_tool_use:1:0`;
    const postKey = `${join(codexDir, "hooks.json")}:post_tool_use:0:0`;
    expect(state.get(preKey)?.trusted_hash).toBe(codexHookHash("PreToolUse", "Bash|apply_patch", ours.hooks[0]));
    expect(state.get(postKey)?.trusted_hash).toBe(codexHookHash("PostToolUse", "Bash|apply_patch", hooks.hooks.PostToolUse[0].hooks[0]));
    expect(state.get(`${join(codexDir, "hooks.json")}:session_start:0:0`)?.trusted_hash).toBe(codexHookHash("SessionStart", undefined, session.hooks[0]));
    expect(readFileSync(join(codexDir, "config.toml"), "utf8").startsWith(configBefore.trimEnd())).toBe(true);

    const check = run(["--check"], root);
    expect(check.out).toContain("Codex hooks trusted");

    const uninstall = run(["--uninstall"], root);
    expect(uninstall.code, uninstall.out).toBe(0);
    const after = JSON.parse(readFileSync(join(codexDir, "hooks.json"), "utf8"));
    expect(after.hooks.PreToolUse.length).toBe(1);
    expect(after.hooks.PreToolUse[0].hooks[0].command).toBe("echo mine");
    expect(after.hooks.PostToolUse).toBeUndefined();
    expect(after.hooks.SessionStart).toBeUndefined();
    expect(readCodexHookState(join(codexDir, "config.toml")).size).toBe(0);
    expect(readFileSync(join(codexDir, "config.toml"), "utf8").trim()).toBe(configBefore.trim());
  }, 60_000);

  test("reports a malformed config.toml as a failed install and leaves it unchanged", () => {
    const root = home();
    const codexDir = join(root, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const malformed = '[hooks.state."same"]\ntrusted_hash = "a"\n[hooks.state."same"]\ntrusted_hash = "b"\n';
    writeFileSync(join(codexDir, "config.toml"), malformed, "utf8");
    const install = run([], root);
    expect(install.code).toBe(1);
    expect(install.out).toContain("refusing to modify invalid TOML");
    expect(readFileSync(join(codexDir, "config.toml"), "utf8")).toBe(malformed);
  }, 30_000);
});

describe("nrv install — existing JSON settings are preserved", () => {
  // Each JSON harness and the file it reads hooks from.
  const HARNESS_FILES: Array<[string, string[]]> = [
    ["Claude Code", [".claude", "settings.json"]],
    ["Antigravity", [".gemini", "config", "hooks.json"]],
  ];
  const fileOf = (root: string, parts: string[]) => join(root, ...parts);
  const dirOf = (root: string, parts: string[]) => join(root, ...parts.slice(0, -1));

  test("is byte-idempotent for Claude Code and Antigravity", () => {
    const root = home();
    for (const [, parts] of HARNESS_FILES) mkdirSync(dirOf(root, parts), { recursive: true });
    expect(run([], root).code).toBe(0);
    const first = new Map(HARNESS_FILES.map(([name, parts]) => [name, readFileSync(fileOf(root, parts), "utf8")]));
    expect(run([], root).code).toBe(0);
    for (const [name, parts] of HARNESS_FILES) {
      const raw = first.get(name)!;
      expect(readFileSync(fileOf(root, parts), "utf8")).toBe(raw);
      const doc = JSON.parse(raw);
      if (name === "Antigravity") { expect(Object.keys(doc)).toEqual(["nirvana-os"]); continue; }
      expect(doc.hooks.SessionStart[0].hooks[0].command).toContain('gemini-session-start.ts" --session claude-code');
      for (const groups of Object.values(doc.hooks) as any[]) {
        expect(groups.flatMap((group: any) => group.hooks)).toHaveLength(1);
      }
    }
  }, 30_000);

  test("refuses malformed settings for every JSON harness without overwriting any of them", () => {
    const root = home();
    for (const [, parts] of HARNESS_FILES) {
      mkdirSync(dirOf(root, parts), { recursive: true });
      writeFileSync(fileOf(root, parts), '{"hooks": [}', "utf8");
    }
    const install = run([], root);
    expect(install.code).toBe(1);
    for (const [name, parts] of HARNESS_FILES) {
      expect(install.out).toMatch(new RegExp(`${name} — invalid JSON:.*; left untouched`));
      expect(readFileSync(fileOf(root, parts), "utf8")).toBe('{"hooks": [}');
      expect(readdirSync(dirOf(root, parts)).filter((n) => n.includes("nirvana-backup")).length).toBe(0);
    }
  }, 30_000);

  test("keeps a user handler that shares a matcher group with an existing Nirvana hook", () => {
    const root = home();
    const claudeDir = join(root, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const mixed = {
      hooks: { PreToolUse: [{ matcher: "Bash", enabled: false, hooks: [
        { name: "user-own-hook", type: "command", command: "echo mine" },
        { name: "nirvana-audit-pre", type: "command", command: "bun /tmp/audit-emit-from-hook.ts pre claude-code" },
      ] }] },
    };
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify(mixed, null, 2) + "\n", "utf8");
    expect(run([], root).code).toBe(0);
    const afterInstall = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    const preserved = afterInstall.hooks.PreToolUse.find((group: any) => group.hooks.some((hook: any) => hook.name === "user-own-hook"));
    expect(preserved.enabled).toBe(false);
    expect(preserved.hooks).toHaveLength(1);
    expect(run(["--uninstall"], root).code).toBe(0);
    const afterUninstall = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    expect(afterUninstall.hooks.PreToolUse).toEqual([{ matcher: "Bash", enabled: false, hooks: [{ name: "user-own-hook", type: "command", command: "echo mine" }] }]);
  }, 30_000);
});

describe("Antigravity: the hook goes where agy reads it", () => {
  // agy reads named hooks from ~/.gemini/config/hooks.json. They used to be
  // written to ~/.antigravity/settings.json, which agy never reads, so an agy
  // session never got Nirvana's context.
  const ORCA = { "orca-status": { PreInvocation: [{ type: "command", command: "sh orca-hook.sh", timeout: 10 }] } };
  const oldSettings = {
    theme: "dark",
    hooks: {
      SessionStart: [{ hooks: [
        { name: "nirvana-session-start", type: "command", command: 'bun "/x/gemini-session-start.ts"', timeout: 5000 },
        { name: "mine", type: "command", command: "echo mine" },
      ] }],
      BeforeTool: [{ matcher: "write_file", hooks: [{ name: "nirvana-audit-pre", type: "command", command: 'bun "/x/audit-emit-from-hook.ts" pre antigravity-cli' }] }],
    },
  };

  test("install adds a named nirvana-os PreInvocation hook beside the user's, cleans the old file, and uninstall takes it out", () => {
    const root = home();
    mkdirSync(join(root, ".gemini", "config"), { recursive: true });
    mkdirSync(join(root, ".antigravity"), { recursive: true });
    const hooksFile = join(root, ".gemini", "config", "hooks.json");
    const oldFile = join(root, ".antigravity", "settings.json");
    writeFileSync(hooksFile, JSON.stringify(ORCA, null, 2));
    writeFileSync(oldFile, JSON.stringify(oldSettings, null, 2));

    expect(run([], root).code).toBe(0);
    const hooks = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(hooks["orca-status"]).toEqual(ORCA["orca-status"]);
    const ours = hooks["nirvana-os"].PreInvocation;
    expect(ours).toHaveLength(1);
    expect(ours[0].command).toContain("gemini-session-start.ts");
    expect(ours[0].command).toContain("--agy");
    const old = JSON.parse(readFileSync(oldFile, "utf8"));
    expect(old.theme).toBe("dark");
    expect(JSON.stringify(old)).not.toContain("gemini-session-start.ts");
    expect(JSON.stringify(old)).not.toContain("audit-emit-from-hook.ts");
    expect(old.hooks.SessionStart[0].hooks).toEqual([{ name: "mine", type: "command", command: "echo mine" }]);

    const first = readFileSync(hooksFile, "utf8");
    expect(run([], root).code).toBe(0);
    expect(readFileSync(hooksFile, "utf8")).toBe(first);

    expect(run(["--uninstall"], root).code).toBe(0);
    expect(JSON.parse(readFileSync(hooksFile, "utf8"))).toEqual(ORCA);
  }, 60_000);

  test("no ~/.gemini/config (agy absent): nothing is created", () => {
    const root = home();
    expect(run([], root).code).toBe(0);
    expect(existsSync(join(root, ".gemini", "config", "hooks.json"))).toBe(false);
  }, 30_000);
});

describe("Gemini CLI is no longer a runtime: the hooks an older engine wrote come out", () => {
  // Engines that drove the Gemini CLI wrote three hooks into its own
  // ~/.gemini/settings.json. Install, update and uninstall take OURS out; the
  // user's keys and handlers stay, and agy's ~/.gemini/config/hooks.json (a
  // different file) keeps its nirvana-os entry.
  const ORCA = { "orca-status": { PreInvocation: [{ type: "command", command: "sh orca-hook.sh", timeout: 10 }] } };
  const userHandler = { name: "mine", type: "command", command: "echo mine" };
  const geminiSettings = {
    theme: "dark",
    mcpServers: { files: { command: "files-mcp" } },
    hooks: {
      BeforeTool: [{ matcher: "write_file|replace|run_shell_command", hooks: [
        { name: "nirvana-audit-pre", type: "command", command: 'bun "/x/_shared/scripts/audit-emit-from-hook.ts" pre gemini-cli', timeout: 5000 },
        userHandler,
      ] }],
      AfterTool: [{ matcher: "write_file|replace|run_shell_command", hooks: [
        { name: "nirvana-audit-post", type: "command", command: 'bun "/x/_shared/scripts/audit-emit-from-hook.ts" post gemini-cli', timeout: 5000 },
      ] }],
      SessionStart: [{ hooks: [
        { name: "nirvana-session-start", type: "command", command: 'bun "/x/_shared/scripts/gemini-session-start.ts"', timeout: 5000 },
      ] }],
      Notification: [{ hooks: [{ name: "user-notify", type: "command", command: "say done" }] }],
    },
  };

  test("--check flags them, install removes only ours and keeps agy wired, uninstall leaves the user's intact", () => {
    const root = home();
    mkdirSync(join(root, ".gemini", "config"), { recursive: true });
    const settingsFile = join(root, ".gemini", "settings.json");
    const hooksFile = join(root, ".gemini", "config", "hooks.json");
    writeFileSync(settingsFile, JSON.stringify(geminiSettings, null, 2));
    writeFileSync(hooksFile, JSON.stringify(ORCA, null, 2));

    const check = run(["--check"], root);
    expect(check.code).toBe(1);
    expect(check.out).toContain("Gemini CLI is no longer supported");
    // --check writes nothing.
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toEqual(geminiSettings);

    const install = run([], root);
    expect(install.code, install.out).toBe(0);
    expect(install.out).toContain("removed Nirvana hooks from");
    const after = JSON.parse(readFileSync(settingsFile, "utf8"));
    expect(after.theme).toBe("dark");
    expect(after.mcpServers).toEqual(geminiSettings.mcpServers);
    expect(after.hooks.BeforeTool).toEqual([{ matcher: "write_file|replace|run_shell_command", hooks: [userHandler] }]);
    expect(after.hooks.AfterTool).toBeUndefined();
    expect(after.hooks.SessionStart).toBeUndefined();
    expect(after.hooks.Notification).toEqual(geminiSettings.hooks.Notification);
    expect(JSON.stringify(after)).not.toContain("audit-emit-from-hook.ts");
    expect(JSON.stringify(after)).not.toContain("gemini-session-start.ts");

    // agy's file: the user's hook untouched, ours present and pointing at --agy.
    const hooks = JSON.parse(readFileSync(hooksFile, "utf8"));
    expect(hooks["orca-status"]).toEqual(ORCA["orca-status"]);
    expect(hooks["nirvana-os"].PreInvocation[0].command).toContain("--agy");

    // Idempotent: a second install changes neither file, and --check is clean.
    const settingsRaw = readFileSync(settingsFile, "utf8");
    const hooksRaw = readFileSync(hooksFile, "utf8");
    expect(run([], root).code).toBe(0);
    expect(readFileSync(settingsFile, "utf8")).toBe(settingsRaw);
    expect(readFileSync(hooksFile, "utf8")).toBe(hooksRaw);
    const recheck = run(["--check"], root);
    expect(recheck.out).not.toContain("Gemini CLI is no longer supported");

    expect(run(["--uninstall"], root).code).toBe(0);
    expect(readFileSync(settingsFile, "utf8")).toBe(settingsRaw);
    expect(JSON.parse(readFileSync(hooksFile, "utf8"))).toEqual(ORCA);
  }, 90_000);

  test("uninstall alone also takes the old Gemini CLI hooks out", () => {
    const root = home();
    mkdirSync(join(root, ".gemini"), { recursive: true });
    const settingsFile = join(root, ".gemini", "settings.json");
    writeFileSync(settingsFile, JSON.stringify(geminiSettings, null, 2));
    expect(run(["--uninstall"], root).code).toBe(0);
    const after = JSON.parse(readFileSync(settingsFile, "utf8"));
    expect(JSON.stringify(after)).not.toContain("audit-emit-from-hook.ts");
    expect(after.hooks.BeforeTool[0].hooks).toEqual([userHandler]);
    expect(after.theme).toBe("dark");
  }, 30_000);
});

describe("nrv install — hooks already in place", () => {
  const claude = (root: string) => join(root, ".claude", "settings.json");
  const installed = (change: (hooks: any) => void) => {
    const root = home();
    mkdirSync(join(root, ".claude"));
    writeFileSync(claude(root), "{}\n");
    expect(run([], root).code).toBe(0);
    const settings = JSON.parse(readFileSync(claude(root), "utf8"));
    change(settings.hooks);
    writeFileSync(claude(root), JSON.stringify(settings, null, 2));
    return root;
  };

  test("another program's hook after ours, and a dropped label, leave them installed and the file as it is", () => {
    const root = installed((hooks) => {
      for (const event of ["PreToolUse", "PostToolUse", "SessionStart"]) {
        for (const group of hooks[event]) for (const handler of group.hooks) delete handler.name;
        hooks[event].push({ hooks: [{ type: "command", command: "other-program watch" }] });
      }
    });
    const before = readFileSync(claude(root), "utf8");
    expect(run(["--check"], root).out).toMatch(/✓ Claude Code — already installed/);
    expect(run([], root).code).toBe(0);
    expect(readFileSync(claude(root), "utf8")).toBe(before);
  });

  test("a hook that runs something else, or is there twice, still needs the install", () => {
    for (const change of [
      (hooks: any) => { hooks.PreToolUse[0].hooks[0].timeout = 60; },
      (hooks: any) => { hooks.PreToolUse.push(hooks.PreToolUse[0]); },
      (hooks: any) => { delete hooks.PostToolUse; },
    ]) expect(run(["--check"], installed(change)).out).toMatch(/⚠ Claude Code — needs install/);
  });
});
