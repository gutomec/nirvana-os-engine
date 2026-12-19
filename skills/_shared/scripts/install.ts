#!/usr/bin/env bun
/**
 * install.ts — one-shot Nirvana installer / setup.
 *
 * Patches every supported agent runtime's settings.json with our audit hooks,
 * verifies the toolchain (bun, PATH), and smoke-tests the audit pipe. Safe to
 * run multiple times — it won't duplicate hooks already wired.
 *
 * Currently configures:
 *   - Claude Code   → ~/.claude/settings.json      (PreToolUse + PostToolUse, SessionStart)
 *   - Antigravity   → ~/.gemini/config/hooks.json   (named hook "nirvana-os": PreInvocation context)
 *
 *   - Codex         → ~/.codex/hooks.json           (PreToolUse + PostToolUse, matcher Bash|apply_patch; SessionStart)
 *                     plus the trust record in ~/.codex/config.toml that lets a
 *                     headless `codex exec` run them (see _shared/lib/codex-hooks.ts)
 *
 * Other future agents (Cursor, …) plug in by adding entries to AGENTS_TO_INSTALL.
 *
 * Usage:
 *   nrv setup              # install / repair hooks + verify toolchain
 *   nrv setup --dry        # show what would change, don't write
 *   nrv setup --uninstall  # remove our hooks (keeps user's other settings)
 *   nrv setup --check      # report installation status, exit 0/1
 *   nrv setup --repair-path [--apply]  # Windows: drop temporary nrv-* entries from the user PATH
 *   nrv setup -h           # this message
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { backupConfig } from "../lib/config-backup.ts";
import { orcaAutoSetup } from "../lib/orca-bots.ts";
import { openMausBotAutoSetup } from "../lib/openmausbot.ts";
import { openBotAutoSetup } from "../lib/openbot.ts";
import { parseArgs, EXIT, log } from "../lib/bun-helpers.ts";
import {
  SKIP_PATH_PERSIST_ENV, skipPathPersist, isUnderTempRoot, broadcastEnvironmentChange,
  readUserPath, writeUserPath, removeTempNrvEntries, removeEntriesUnderRoot, tempRoots, expandEnv, joinPath,
} from "../lib/windows-user-path.ts";

// ─── Marker that identifies hooks added by this script ────────────────
// Any hook whose command contains one of these tokens is "ours" and is
// safe to overwrite/remove. Keeps user-added hooks untouched.
const NIRVANA_TOKENS = ["audit-emit-from-hook.ts", "gemini-session-start.ts"];
import { codexConfigPath, codexHookHash, codexHookTrustEntries, codexHooksPath, readCodexHookState, removeCodexHookTrust, upsertCodexHookTrust } from "../lib/codex-hooks.ts";

// Shared skills tree (Option B): prefer ~/.nirvana/skills so the audit-hook
// command paths written into each runtime's settings.json survive removal of
// ~/.claude. Falls back to the legacy location during transition.
const SKILLS_DIR = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));
const HOOK_SCRIPT = path.join(SKILLS_DIR, "_shared", "scripts", "audit-emit-from-hook.ts");
const SESSION_START_SCRIPT = path.join(SKILLS_DIR, "_shared", "scripts", "gemini-session-start.ts");

interface HookSpec {
  matcher?: string;
  hooks: Array<{ name?: string; type: "command"; command: string; timeout?: number; async?: boolean }>;
}

interface AgentInstallSpec {
  name: string;                   // human label
  settingsPath: string;           // absolute path
  groups: Record<string, HookSpec[]>;  // hooks block keyed by event name
  /** "named-hooks": the file's root maps a hook name to its events (agy's
   *  hooks.json), and ours is the one entry under `hookName`. */
  format?: "settings" | "named-hooks";
  hookName?: string;
}

// Settings files an earlier engine wrote hooks into and this one no longer
// does. Install, update and uninstall take OUR handlers out of them (the
// NIRVANA_TOKENS match) and leave every other key and handler as it was.
const RETIRED_HOOK_FILES: Array<AgentInstallSpec & { why: string }> = [
  {
    // Antigravity's hooks used to go to ~/.antigravity/settings.json, which
    // the agy CLI does not read.
    name: "Antigravity (old location)", why: "Antigravity does not read it",
    settingsPath: path.join(os.homedir(), ".antigravity", "settings.json"),
    groups: { BeforeTool: [], AfterTool: [], SessionStart: [] },
  },
  {
    // The Gemini CLI is no longer a runtime. Its own settings.json carried our
    // audit and SessionStart hooks; agy's ~/.gemini/config/hooks.json is a
    // different file and is installed below, untouched by this cleanup.
    name: "Gemini CLI", why: "Gemini CLI is no longer supported",
    settingsPath: path.join(os.homedir(), ".gemini", "settings.json"),
    groups: { BeforeTool: [], AfterTool: [], SessionStart: [] },
  },
];

const AGENTS_TO_INSTALL: AgentInstallSpec[] = [
  {
    name: "Claude Code",
    settingsPath: path.join(os.homedir(), ".claude", "settings.json"),
    groups: {
      PreToolUse: [{
        matcher: "Write|Edit|MultiEdit|NotebookEdit|Bash",
        hooks: [{
          name: "nirvana-audit-pre",
          type: "command",
          command: `bun "${HOOK_SCRIPT}" pre claude-code`,
          async: true,
          timeout: 5,
        }],
      }],
      PostToolUse: [{
        matcher: "Write|Edit|MultiEdit|NotebookEdit|Bash",
        hooks: [{
          name: "nirvana-audit-post",
          type: "command",
          command: `bun "${HOOK_SCRIPT}" post claude-code`,
          async: true,
          timeout: 5,
        }],
      }],
      // When to use Nirvana in the project, where its CLAUDE.md says another
      // mode than the one in force. Not async: the model has to read it.
      SessionStart: [{
        hooks: [{ name: "nirvana-session-start", type: "command", command: `bun "${SESSION_START_SCRIPT}" --session claude-code`, timeout: 10 }],
      }],
    },
  },
  {
    // Codex reads hooks.json with the same shape Claude's settings.json `hooks`
    // block has; the payload it sends (`tool_name` "Bash" / "apply_patch",
    // `tool_input`, `tool_response`, `session_id`, `cwd`) is what the bridge
    // already parses. No `name` field: Codex ignores unknown handler keys
    // today, and the bridge token is what identifies ours anyway. Trust is
    // recorded separately (codexTrust below) — without it exec skips the hook.
    name: "Codex",
    settingsPath: codexHooksPath(),
    groups: {
      PreToolUse: [{
        matcher: "Bash|apply_patch",
        hooks: [{ type: "command", command: `bun "${HOOK_SCRIPT}" pre codex`, async: true, timeout: 5 }],
      }],
      PostToolUse: [{
        matcher: "Bash|apply_patch",
        hooks: [{ type: "command", command: `bun "${HOOK_SCRIPT}" post codex`, async: true, timeout: 5 }],
      }],
      // As in Claude Code, for AGENTS.md.
      SessionStart: [{
        hooks: [{ type: "command", command: `bun "${SESSION_START_SCRIPT}" --session codex`, timeout: 10 }],
      }],
    },
  },
  {
    // Antigravity's `agy` CLI reads named hooks from ~/.gemini/config/hooks.json
    // (its own docs: builtin/skills/agy-customizations/docs/hooks.md).
    // ~/.antigravity/settings.json, where these hooks used to be written, is
    // not read by it, so a session there never got Nirvana's context. It has no
    // SessionStart: the context goes in through PreInvocation as a transient
    // message, re-sent before each model call. Its PostToolUse carries no tool
    // name and its PreToolUse must answer with a permission decision, so the
    // audit hooks are not wired here.
    name: "Antigravity",
    settingsPath: path.join(os.homedir(), ".gemini", "config", "hooks.json"),
    format: "named-hooks",
    hookName: "nirvana-os",
    groups: {
      PreInvocation: [{ type: "command", command: `bun "${SESSION_START_SCRIPT}" --agy`, timeout: 10 } as any],
    },
  },
];

// ─── settings.json patcher (idempotent) ──────────────────────────────
function isOurHookHandler(h: any): boolean {
  return typeof h?.command === "string" && NIRVANA_TOKENS.some(tok => h.command.includes(tok));
}

function patchSettings(spec: AgentInstallSpec, mode: "install" | "uninstall"): { changed: boolean; before: any; after: any; raw: string; existed: boolean; error?: string } {
  let current: any = {};
  let raw = "";
  const existed = fs.existsSync(spec.settingsPath);
  if (existed) {
    raw = fs.readFileSync(spec.settingsPath, "utf8");
    try { current = JSON.parse(raw); }
    catch (error) { return { changed: false, before: {}, after: {}, raw, existed, error: `invalid JSON: ${(error as Error).message}` }; }
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) return { changed: false, before: current, after: current, raw, existed, error: "settings root must be a JSON object" };
  const before = JSON.parse(JSON.stringify(current || {}));
  if (spec.format === "named-hooks") {
    if (mode === "install") current[spec.hookName!] = spec.groups;
    else delete current[spec.hookName!];
    return { changed: JSON.stringify(before) !== JSON.stringify(current), before, after: current, raw, existed };
  }
  if (current.hooks === undefined) current.hooks = {};
  if (!current.hooks || typeof current.hooks !== "object" || Array.isArray(current.hooks)) return { changed: false, before, after: before, raw, existed, error: "hooks must be a JSON object when present" };

  for (const [event, ourGroups] of Object.entries(spec.groups)) {
    const source = current.hooks[event];
    if (source !== undefined && !Array.isArray(source)) return { changed: false, before, after: before, raw, existed, error: `hooks.${event} must be an array when present` };
    const existing = source || [];
    // Remove only our handlers. A user handler may share a matcher group with
    // ours, and must survive install and uninstall with the group's other keys.
    const userKept = existing.flatMap((group: any) => {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) return [group];
      if (!group.hooks.some((handler: any) => isOurHookHandler(handler))) return [group];
      const hooks = group.hooks.filter((handler: any) => !isOurHookHandler(handler));
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (mode === "install") {
      current.hooks[event] = [...userKept, ...ourGroups];
    } else {
      current.hooks[event] = userKept;
      if (current.hooks[event].length === 0) delete current.hooks[event];
    }
  }
  if (Object.keys(current.hooks).length === 0) delete current.hooks;

  const changed = JSON.stringify(before) !== JSON.stringify(current);
  return { changed, before, after: current, raw, existed };
}

function publishSettings(file: string, existed: boolean, raw: string, after: any): string | null {
  const next = JSON.stringify(after, null, 2) + "\n";
  // JSON.stringify is the candidate; parse it before creating any backup or
  // replacing the user's file, then guard against a concurrent edit.
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temp = path.join(dir, `.${path.basename(file)}.nirvana-${nonce}.tmp`);
  const mode = existed ? fs.statSync(file).mode : 0o600;
  try {
    fs.writeFileSync(temp, next, { encoding: "utf8", flag: "wx" });
    fs.chmodSync(temp, mode);
    if (!isDeepStrictEqual(JSON.parse(fs.readFileSync(temp, "utf8")), after)) throw new Error(`JSON candidate validation failed for ${file}`);
    const unchanged = fs.existsSync(file) === existed && (!existed || fs.readFileSync(file, "utf8") === raw);
    if (!unchanged) throw new Error(`refusing to replace ${file}: it changed while the candidate was prepared`);
    const bak = existed ? backup(file, nonce) : null;
    const stillUnchanged = fs.existsSync(file) === existed && (!existed || fs.readFileSync(file, "utf8") === raw);
    if (!stillUnchanged) throw new Error(`refusing to replace ${file}: it changed while the backup was prepared`);
    fs.renameSync(temp, file);
    if (!isDeepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), after)) throw new Error(`JSON readback validation failed for ${file}`);
    return bak;
  } finally {
    try { if (fs.existsSync(temp)) fs.rmSync(temp); } catch { /* preserve the original failure */ }
  }
}

function backup(file: string, nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`): string | null {
  if (!fs.existsSync(file)) return null;
  // Bounded: every writer that touches a user config takes a copy, and nothing
  // removed one. See _shared/lib/config-backup.ts.
  return backupConfig(file, nonce);
}

// ─── Toolchain checks ─────────────────────────────────────────────────
function checkBun(): { ok: boolean; path?: string } {
  for (const p of [process.execPath, "/opt/homebrew/bin/bun", "/usr/local/bin/bun", path.join(os.homedir(), ".bun", "bin", "bun")]) {
    if (p && fs.existsSync(p)) {
      try {
        const stat = fs.statSync(p);
        if (stat.isFile()) return { ok: true, path: p };
      } catch {}
    }
  }
  return { ok: false };
}

function checkPath(): { ok: boolean; missing: string[] } {
  const PATH = process.env.PATH || "";
  const expected = [path.join(os.homedir(), ".local", "bin")];
  // path.delimiter (';' on Windows) — splitting on ':' shredded Windows entries
  // at the drive-letter colon (C:\... → ["C", "\..."]), so PATH never matched.
  const isWin = process.platform === "win32";
  const norm = (p: string) => { const s = p.trim().replace(/[\\/]+$/, ""); return isWin ? s.toLowerCase() : s; };
  const parts = PATH.split(path.delimiter).map(norm);
  const missing = expected.filter(d => !parts.includes(norm(d)));
  return { ok: missing.length === 0, missing };
}

function checkScripts(): { ok: boolean; missing: string[] } {
  const required = [HOOK_SCRIPT, SESSION_START_SCRIPT];
  const missing = required.filter(p => !fs.existsSync(p));
  return { ok: missing.length === 0, missing };
}

// Auto-add ~/.local/bin to PATH so `nrv` is found after a terminal restart. The
// engine drops the `nrv` launcher in ~/.local/bin, but a fresh macOS / Linux /
// Windows shell does NOT have that dir on PATH — without this the install
// "succeeds" yet `nrv` (and every `nrv dispatch` the harness runs) is "command
// not found". Idempotent: skips if already present. Cross-platform: on Windows it
// prepends %USERPROFILE%\.local\bin to the USER PATH (registry, user-scoped) via
// PowerShell — the nrv launcher there is nrv.cmd (Bun), so no WSL is needed.
function wireLocalBinOnPath(dry: boolean): string[] {
  const notes: string[] = [];
  const home = os.homedir();
  const localBin = path.join(home, ".local", "bin");
  // Issue #87: the persistence target is the REAL user's — the registry hive on
  // Windows, the shell rc files elsewhere — even when HOME/USERPROFILE point at
  // a fake home, so a test that ran this with a temporary HOME left that path on
  // the real user PATH for good. Two guards, both stated in the output:
  // NIRVANA_SKIP_PATH_PERSIST=1 (every fake-home test sets it), and on Windows,
  // where the hive is shared, a localBin under a temporary directory is never
  // persisted, flag or not. The current process still gets it on its own PATH.
  const skipReason = skipPathPersist() ? `${SKIP_PATH_PERSIST_ENV}=1`
    : process.platform === "win32" && isUnderTempRoot(localBin) ? `${localBin} is under a temporary directory`
    : null;
  if (process.platform === "win32") {
    if (dry) {
      notes.push(skipReason ? `would not persist ${localBin} to the user PATH (${skipReason})` : `would add ${localBin} to the user PATH (Windows)`);
      return notes;
    }
    // Make the CURRENT install process see it, so the post-install `nrv index`
    // (this same run) resolves the launcher without a restart.
    if (!(process.env.PATH || "").split(";").some(p => p.trim().replace(/\\+$/, "").toLowerCase() === localBin.toLowerCase())) {
      process.env.PATH = `${localBin};${process.env.PATH || ""}`;
    }
    if (skipReason) {
      notes.push(`not persisting ${localBin} to the user PATH (${skipReason}) — this process only; registry untouched, no WM_SETTINGCHANGE broadcast.`);
      return notes;
    }
    // 1) PERSIST to the USER PATH via the registry ([Environment]::SetEnvironmentVariable
    //    'User') — NOT setx, which truncates PATH at 1024 chars. Idempotent.
    const persistPs =
      "$b=Join-Path $env:USERPROFILE '.local\\bin'; " +
      "$d=[Environment]::GetEnvironmentVariable('PATH','User'); if ($null -eq $d) { $d='' }; " +
      "if (($d -split ';' | ForEach-Object { $_.TrimEnd('\\') }) -notcontains $b) { " +
      "[Environment]::SetEnvironmentVariable('PATH', ($b + ';' + $d), 'User'); Write-Output 'added' } else { Write-Output 'present' }";
    let persisted = "";
    try {
      const r = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", persistPs], { windowsHide: true, encoding: "utf8" });
      persisted = r.stdout || "";
    } catch { /* fall through to the manual-add note below */ }

    // 2) BEST-EFFORT broadcast so terminals opened afterwards inherit the new
    //    PATH WITHOUT a logoff/restart. Its own process and try, so a failure
    //    here can NEVER undo the persistence above.
    if (/added/.test(persisted)) broadcastEnvironmentChange();

    if (/added/.test(persisted)) {
      notes.push(`added ${localBin} to the user PATH (Windows) — new terminals work immediately (no restart).`);
      notes.push(`  this window only: run  set PATH=%USERPROFILE%\\.local\\bin;%PATH%`);
    } else if (/present/.test(persisted)) { /* already there */ }
    else notes.push(`could not adjust PATH automatically; add "%USERPROFILE%\\.local\\bin" to the user PATH.`);
    return notes;
  }
  if (skipReason) {
    notes.push(`${dry ? "would not persist" : "not persisting"} ~/.local/bin to a shell profile (${skipReason}).`);
    return notes;
  }
  const marker = "# nirvana-os: nrv on PATH";
  const shell = process.env.SHELL || "";
  const targets: string[] = [];
  if (shell.includes("zsh")) targets.push(path.join(home, ".zshrc"));
  else if (shell.includes("bash")) {
    targets.push(path.join(home, ".bashrc"));
    // bash reads ~/.profile as it logs in only where there is no ~/.bash_profile. Making one would hide the
    // ~/.profile a Linux system gives every user, which is what reads ~/.bashrc: every PATH, key and alias kept
    // there would be gone from a login shell. One that is already there gets the line.
    const bashProfile = path.join(home, ".bash_profile");
    if (fs.existsSync(bashProfile)) targets.push(bashProfile);
  }
  else if (shell.includes("fish")) targets.push(path.join(home, ".config", "fish", "config.fish"));
  else if (!shell) {
    // No SHELL at all (some sandboxes and agent harnesses): ~/.profile alone
    // would leave every macOS zsh user without nrv, since zsh never reads it.
    // The block is idempotent, so covering the two common shells costs nothing.
    targets.push(path.join(home, ".zshrc"));
    targets.push(path.join(home, ".bashrc"));
  }
  if (!shell.includes("fish")) targets.push(path.join(home, ".profile")); // login-shell fallback
  for (const t of targets) {
    try {
      const cur = fs.existsSync(t) ? fs.readFileSync(t, "utf8") : "";
      if (cur.includes(marker) || cur.split(/\r?\n/).some(l => l.includes(".local/bin") && /PATH/.test(l))) continue;
      const block = t.endsWith("config.fish")
        ? `\n${marker}\nset -gx PATH $HOME/.local/bin $PATH\n`
        : `\n${marker}\nexport PATH="$HOME/.local/bin:$PATH"\n`;
      if (!dry) { fs.mkdirSync(path.dirname(t), { recursive: true }); fs.appendFileSync(t, block, "utf8"); }
      notes.push(`${dry ? "would add" : "added"} ~/.local/bin to PATH in ${t.replace(home, "~")}`);
    } catch (e) { notes.push(`could not update ${t.replace(home, "~")}: ${(e as Error).message}`); }
  }
  if (notes.some(n => /added|would add/.test(n))) notes.push("→ open a NEW terminal (or `source` your profile) for `nrv` to work.");
  return notes;
}

// Engines up to 0.19.43 made a ~/.bash_profile where there was none, and a login bash stopped reading
// ~/.profile and the ~/.bashrc it loads. One that begins with the engine's block was made that way. Holding
// nothing else, it goes; with lines another program added since, the block gives way to reading ~/.profile,
// unless the file already reads ~/.profile or ~/.bashrc itself.
function readProfileAgain(dry: boolean): string[] {
  if (process.platform === "win32" || skipPathPersist()) return [];
  const file = path.join(os.homedir(), ".bash_profile");
  const block = '\n# nirvana-os: nrv on PATH\nexport PATH="$HOME/.local/bin:$PATH"\n';
  try {
    if (!fs.existsSync(file)) return [];
    const cur = fs.readFileSync(file, "utf8");
    if (!cur.startsWith(block)) return [];
    const rest = cur.slice(block.length);
    if (!rest.trim()) {
      if (!dry) fs.rmSync(file);
      return [`${dry ? "would remove" : "removed"} the ~/.bash_profile an earlier version made: it kept bash from reading ~/.profile and ~/.bashrc`];
    }
    if (/\.(profile|bashrc)\b/.test(rest)) return [];
    if (!dry) fs.writeFileSync(file, `# bash reads this file in place of ~/.profile: read that one too.\n[ -f "$HOME/.profile" ] && . "$HOME/.profile"\n${rest}`, "utf8");
    return [`~/.bash_profile ${dry ? "would read" : "reads"} ~/.profile again, and with it ~/.bashrc`];
  } catch (e) { return [`could not update ~/.bash_profile: ${(e as Error).message}`]; }
}

// ─── Reverse of wireLocalBinOnPath ─────────────────────────────────────
// The install side above edits shell rc files and the Windows user PATH; this
// undoes exactly that, and only that. A shell rc file is never truncated: the
// marker block is removed by finding the EXACT bytes the installer appended
// (`\n${marker}\n${pathLine}\n`) and cutting only that substring, wherever it
// sits — everything else in the file, byte for byte, stays put. If the marker
// line is present but the following line does not match what we wrote (a
// human edited between them, or hand-removed just the PATH line), we say so
// and leave the file alone rather than guess where our block ended.
function unwireLocalBinFromPath(dry: boolean): string[] {
  const notes: string[] = [];
  const home = os.homedir();
  const localBin = path.join(home, ".local", "bin");
  const marker = "# nirvana-os: nrv on PATH";

  if (process.platform === "win32") {
    const reg = readUserPath();
    if (!reg) { notes.push("could not read the user PATH from the registry — nothing to remove there."); return notes; }
    const { after, removed } = removeEntriesUnderRoot(reg.value, localBin);
    if (removed.length === 0) { notes.push(`${localBin} not on the user PATH — nothing to remove.`); return notes; }
    if (dry) { notes.push(`would remove ${localBin} from the user PATH (Windows registry) — ${removed.length} entr${removed.length === 1 ? "y" : "ies"}.`); return notes; }
    if (!writeUserPath({ value: joinPath(after), kind: reg.kind })) {
      notes.push(`could not write the user PATH — ${localBin} left in place; remove it by hand via System Properties > Environment Variables.`);
      return notes;
    }
    broadcastEnvironmentChange();
    notes.push(`removed ${localBin} from the user PATH (Windows registry).`);
    return notes;
  }

  const candidates = [
    { file: path.join(home, ".zshrc"), pathLine: 'export PATH="$HOME/.local/bin:$PATH"' },
    { file: path.join(home, ".bashrc"), pathLine: 'export PATH="$HOME/.local/bin:$PATH"' },
    { file: path.join(home, ".bash_profile"), pathLine: 'export PATH="$HOME/.local/bin:$PATH"' },
    { file: path.join(home, ".profile"), pathLine: 'export PATH="$HOME/.local/bin:$PATH"' },
    { file: path.join(home, ".config", "fish", "config.fish"), pathLine: "set -gx PATH $HOME/.local/bin $PATH" },
  ];
  for (const { file, pathLine } of candidates) {
    if (!fs.existsSync(file)) continue;
    let cur: string;
    try { cur = fs.readFileSync(file, "utf8"); } catch (e) { notes.push(`could not read ${file.replace(home, "~")}: ${(e as Error).message}`); continue; }
    if (!cur.includes(marker)) continue; // nothing of ours in this file
    const block = `\n${marker}\n${pathLine}\n`;
    if (!cur.includes(block)) {
      notes.push(`marker found in ${file.replace(home, "~")} but the line after it does not match what we wrote — leaving it untouched. Remove by hand if it is ours.`);
      continue;
    }
    const rest = cur.replace(block, "");
    if (dry) {
      notes.push(rest === "" ? `would remove ${file.replace(home, "~")} (empty once our block is gone — we created it)` : `would remove the PATH block from ${file.replace(home, "~")}`);
      continue;
    }
    try {
      // The block was the only content: the file did not exist before install
      // wrote it (appendFileSync creates on demand), so removing it entirely
      // — rather than leaving a 0-byte file — is what actually restores the
      // pre-install state.
      if (rest === "") { fs.rmSync(file); notes.push(`removed ${file.replace(home, "~")} (was created solely by us)`); }
      else { fs.writeFileSync(file, rest, "utf8"); notes.push(`removed the PATH block from ${file.replace(home, "~")}`); }
    } catch (e) { notes.push(`could not update ${file.replace(home, "~")}: ${(e as Error).message}`); }
  }
  return notes;
}

// ─── Runtime dependency installer ─────────────────────────────────────
// A fresh `git clone` has no node_modules (gitignored) and no Python deps.
// The skill scripts hard-require them at runtime:
//   - JS: registry.js does require('../node_modules/yaml'), etc.
//   - Python: validators.py imports pydantic v2 (StringConstraints/ConfigDict).
// Without this step, the registry rebuild + business validation break on any
// machine that didn't accumulate the deps over time. Idempotent: re-running
// is a no-op when everything is already present.
function installDependencies(repoRoot: string, dry: boolean): { ok: boolean; notes: string[] } {
  const notes: string[] = [];
  const skillsDir = path.join(repoRoot, "skills");
  const rootNodeModules = path.join(repoRoot, "node_modules");

  // 1) bun install at the repo root (package.json declares 3 pure-JS deps;
  //    SQLite is Bun's built-in bun:sqlite — no native module, no Python).
  const pkgJson = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgJson)) {
    const haveDeps = fs.existsSync(path.join(rootNodeModules, "yaml"))
                  && fs.existsSync(path.join(rootNodeModules, "zod"))
                  && fs.existsSync(path.join(rootNodeModules, "marked"));
    if (haveDeps) {
      notes.push("npm deps already present (skip)");
    } else if (dry) {
      notes.push("would run: npm install (root)");
    } else {
      const installer = spawnSync("bun", ["install"], { windowsHide: true, cwd: repoRoot, encoding: "utf8" });
      if (installer.status !== 0) {
        const npmTry = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { windowsHide: true, cwd: repoRoot, encoding: "utf8" });
        notes.push(npmTry.status === 0 ? "npm install ok (npm fallback)" : `npm install FAILED: ${(npmTry.stderr || installer.stderr || "").slice(0, 200)}`);
      } else {
        notes.push("bun install ok");
      }
    }
  } else {
    notes.push("no root package.json — skipping npm");
  }

  // 2) NO node_modules inside a skill. Both trees resolve their imports by
  //    walking UP: <repo>/skills/<s>/scripts → <repo>/node_modules, and
  //    ~/.nirvana/skills/<s>/scripts → ~/.nirvana/node_modules (the store is
  //    the parent's). This step used to link a node_modules into every skill
  //    so `require('../node_modules/X')` would work — and Codex's skill scanner,
  //    which follows symlinks and stops at 20,000 entries per root, walked
  //    through those links into the whole store on every run. The main
  //    installer had stopped writing them; this one kept putting them back on
  //    every `nrv init` (which runs it for the audit hooks). Same defect in two
  //    emitters, fixed in one and surviving in the other: the second copy is
  //    what a measurement of the first cannot see. Now both prune.
  const pruneInside = (dir: string, label: string) => {
    if (!fs.existsSync(dir)) return;
    let n = 0;
    for (const skill of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!skill.isDirectory() && !skill.isSymbolicLink()) continue;
      const nm = path.join(dir, skill.name, "node_modules");
      let st: fs.Stats; try { st = fs.lstatSync(nm); } catch { continue; }
      if (!st.isSymbolicLink()) continue; // a real tree is not ours to delete
      if (dry) { notes.push(`would remove ${label}/${skill.name}/node_modules (link)`); continue; }
      try { fs.rmSync(nm, { force: true }); n++; } catch { /* best-effort */ }
    }
    if (!dry && n > 0) notes.push(`${label}: removed node_modules link from ${n} skill(s)`);
  };
  pruneInside(skillsDir, "repo");
  pruneInside(SKILLS_DIR, "deployment");  // shared skills tree (~/.nirvana/skills)

  // 3) pip install Python deps (pydantic v2 + pyyaml) — ONLY if Python is
  //    present. The canonical validators run on Bun (validators.ts); the Python
  //    validators are an optional legacy mirror. A Bun-only machine skips this.
  const reqs = path.join(repoRoot, "requirements.txt");
  if (fs.existsSync(reqs)) {
    const haveP = spawnSync("python3", ["-c", "import pydantic,sys; sys.exit(0 if pydantic.VERSION.startswith('2') else 1)"], { windowsHide: true, encoding: "utf8" });
    const pythonPresent = !haveP.error && haveP.status !== null;
    if (haveP.status === 0) {
      notes.push("pydantic v2 already present (skip)");
    } else if (!pythonPresent) {
      notes.push("python3 not installed — skipping pip (validators run on Bun)");
    } else if (dry) {
      notes.push("would run: pip install -r requirements.txt");
    } else {
      let p = spawnSync("pip3", ["install", "-q", "-r", reqs], { windowsHide: true, cwd: repoRoot, encoding: "utf8" });
      if (p.status !== 0) {
        // PEP 668 externally-managed env (Ubuntu 24.04 etc)
        p = spawnSync("pip3", ["install", "-q", "--break-system-packages", "--ignore-installed", "-r", reqs], { windowsHide: true, cwd: repoRoot, encoding: "utf8" });
      }
      notes.push(p.status === 0 ? "pip install ok" : `pip install FAILED: ${(p.stderr || "").slice(0, 200)}`);
    }
  } else {
    notes.push("no requirements.txt — skipping pip");
  }

  const ok = !notes.some(n => n.includes("FAILED"));
  return { ok, notes };
}

// ─── Windows user PATH repair (issue #87) ─────────────────────────────
// Engines up to 0.8.0 persisted %USERPROFILE%\.local\bin to the user PATH even
// when USERPROFILE was a test's temporary HOME, and deleting that HOME never
// removed the entry. Reports what would go by default; --apply rewrites the
// value with exactly those entries dropped — everything else verbatim, in its
// order, with the value kind it had — then broadcasts WM_SETTINGCHANGE so new
// terminals see it.
function repairUserPath(apply: boolean): number {
  console.log("Windows user PATH repair (HKCU\\Environment\\Path)\n");
  if (process.platform !== "win32") {
    console.log("  only Windows keeps the user PATH in the registry — nothing to repair here.");
    return EXIT.OK;
  }
  const reg = readUserPath();
  if (!reg) {
    console.log("  no user PATH value in HKCU\\Environment (or it could not be read) — nothing to repair.");
    return EXIT.OK;
  }
  const { before, after, removed } = removeTempNrvEntries(reg.value, tempRoots());
  const show = (entries: string[]) => entries.forEach((e, i) => {
    const mark = removed.includes(e) ? `   ← temporary nrv entry${fs.existsSync(expandEnv(e)) ? "" : " (missing on disk)"}` : "";
    console.log(`    ${String(i + 1).padStart(2)}. ${e === "" ? "(empty)" : e}${mark}`);
  });
  console.log(`  before (${before.length} entries):`);
  show(before);
  if (removed.length === 0) {
    console.log("\n  no temporary nrv entries — nothing to remove.");
    return EXIT.OK;
  }
  console.log(`\n  after (${after.length} entries):`);
  show(after);
  if (!apply) {
    console.log(`\n(dry run — ${removed.length} entr${removed.length === 1 ? "y" : "ies"} would be removed, nothing written. Re-run with --apply to remove them.)`);
    return EXIT.OK;
  }
  if (!writeUserPath({ value: joinPath(after), kind: reg.kind })) {
    console.log("\n✗ could not write HKCU\\Environment\\Path — nothing changed.");
    return EXIT.FAILURES;
  }
  broadcastEnvironmentChange();
  console.log(`\n✓ removed ${removed.length} entr${removed.length === 1 ? "y" : "ies"}; user PATH rewritten (${reg.kind}) and WM_SETTINGCHANGE broadcast — new terminals see the clean PATH.`);
  return EXIT.OK;
}

// ─── Main ─────────────────────────────────────────────────────────────
/**
 * Codex skips a hook nobody reviewed, silently. Record trust for OUR handlers
 * in ~/.codex/config.toml the way the TUI would (same key, same hash), remove
 * it on uninstall, report it on --check. Never touches another hook's record.
 */
function codexTrust(mode: "install" | "uninstall" | "check"): string[] {
  const notes: string[] = [];
  const hooksFile = codexHooksPath();
  const configFile = codexConfigPath();
  let entries;
  try { entries = NIRVANA_TOKENS.flatMap((token) => codexHookTrustEntries(hooksFile, configFile, token)); } catch (e) { return [`⚠ could not read ${hooksFile}: ${(e as Error).message}`]; }
  if (mode === "uninstall") {
    // The hooks are already gone from hooks.json by now; the keys to drop are
    // whatever OUR records were. Read them by prefix + our known events.
    const keys = [...readCodexTrustKeysForOurs(configFile, hooksFile)];
    if (keys.length && removeCodexHookTrust(configFile, keys)) notes.push(`✓ trust records removed from ${configFile} (${keys.length})`);
    return notes;
  }
  if (entries.length === 0) return notes;
  const untrusted = entries.filter((e) => !e.trusted);
  if (mode === "check") {
    notes.push(untrusted.length ? `⚠ ${untrusted.length}/${entries.length} Codex hook(s) not trusted in ${configFile} — run: nrv setup` : `✓ Codex hooks trusted (${entries.length})`);
    return notes;
  }
  if (untrusted.length === 0) return notes;
  let backedUp = false;
  for (const e of untrusted) {
    if (!backedUp) { backup(configFile); backedUp = true; }
    upsertCodexHookTrust(configFile, e.key, e.hash);
  }
  notes.push(`✓ trust recorded in ${configFile} for ${untrusted.length} hook(s) — a headless \`codex exec\` runs them without a review prompt`);
  return notes;
}

/** Keys of trust records that belong to our hooks: same file, our events, and a hash we would compute. */
function readCodexTrustKeysForOurs(configFile: string, hooksFile: string): Set<string> {
  // Ours are the ones whose hash matches a handler WE would install at that
  // position. Recompute from the spec so a user's own Bash hook in the same
  // file, trusted by hand, is never removed. Keys come back unescaped from the
  // lib, so a Windows path compares as a plain string here.
  const out = new Set<string>();
  const spec = AGENTS_TO_INSTALL.find((a) => a.name === "Codex");
  const ourHashes = new Set<string>();
  if (spec) {
    for (const [event, groups] of Object.entries(spec.groups)) {
      for (const g of groups) for (const h of g.hooks) {
        try { ourHashes.add(codexHookHash(event, g.matcher, h as any)); } catch { /* skip */ }
      }
    }
  }
  for (const [key, state] of readCodexHookState(configFile)) {
    if (key.startsWith(`${hooksFile}:`) && state.trusted_hash && ourHashes.has(state.trusted_hash)) out.add(key);
  }
  return out;
}

function main() {
  const { flags } = parseArgs();
  if (flags.h || flags.help) {
    console.log(`nrv setup — one-shot Nirvana setup

USAGE
  nrv setup                        install / repair hooks across all agents
  nrv setup --dry                  show what would change, don't write anything
  nrv setup --check                report status (exit 0 = ready, 1 = needs setup)
  nrv setup --uninstall            remove our hooks and PATH block (keeps user's other settings)
  nrv setup --repair-path          Windows: list temporary nrv-* entries left on the
                                     user PATH by earlier test runs (nothing written)
  nrv setup --repair-path --apply  remove exactly those entries, keep the rest as is
  nrv setup -h                     this help

COMPATIBILITY
  nrv install --bootstrap runs the same setup. Existing install flags such as
  --check and --repair-path remain supported.

WHAT IT DOES
  1. Verifies toolchain (bun installed, PATH includes ~/.local/bin)
  2. Patches every agent's settings.json with our hooks, idempotent
       - Claude Code: ~/.claude/settings.json (PreToolUse + PostToolUse audit, SessionStart context)
       - Codex:       ~/.codex/hooks.json     (PreToolUse + PostToolUse audit, SessionStart context)
       - Antigravity: ~/.gemini/config/hooks.json (PreInvocation context)
     and removes the hooks it once wrote for the Gemini CLI (~/.gemini/settings.json)
  3. Creates timestamped backups before modifying any file
  4. Smoke-tests the audit pipe (writes a sentinel event)

ENVIRONMENT
  NIRVANA_SKIP_PATH_PERSIST=1  never persist ~/.local/bin to the user PATH
                               (Windows registry / shell profile); this process
                               only. Set by every test that installs into a
                               temporary HOME.

After install, every Write/Edit/Bash by Claude Code or Codex lands in
~/.harness-logs/<today>/audit.jsonl automatically. Watch with 'nrv watch'.

Then create projects with 'nrv init <dir>' — without it a brief is answered
inline, with no dispatch, no quality gate and no audit trail.
`);
    process.exit(EXIT.OK);
  }

  if (flags["repair-path"]) process.exit(repairUserPath(!!flags.apply && !flags.dry));

  const dryRun = !!flags.dry;
  const uninstall = !!flags.uninstall;
  const check = !!flags.check;
  const mode = uninstall ? "uninstall" : "install";

  console.log(`Nirvana ${check ? "status check" : (mode === "install" ? "installer" : "uninstaller")}\n`);

  // Toolchain
  console.log("Toolchain");
  const bun = checkBun();
  console.log(`  ${bun.ok ? "✓" : "✗"} bun ${bun.ok ? `(${bun.path})` : "not found — install: https://bun.sh"}`);
  const pth = checkPath();
  console.log(`  ${pth.ok ? "✓" : "⚠"} PATH includes ~/.local/bin`);
  if (mode === "install" && !check) {
    // On an update nrv is already on PATH, and the file an earlier version made is there all the same.
    const mended = readProfileAgain(dryRun);
    for (const n of [...mended, ...(!pth.ok || mended.length ? wireLocalBinOnPath(dryRun) : [])]) console.log(`     ${n}`);
  }
  if (mode === "uninstall" && !check) {
    for (const n of unwireLocalBinFromPath(dryRun)) console.log(`     ${n}`);
  }
  const scripts = checkScripts();
  console.log(`  ${scripts.ok ? "✓" : "✗"} hook scripts present${scripts.ok ? "" : ` — missing: ${scripts.missing.join(", ")}`}`);

  if (!scripts.ok) {
    console.log("\n✗ Cannot proceed: hook scripts missing. Re-install Nirvana skills.");
    process.exit(EXIT.FAILURES);
  }

  // Runtime dependencies (npm + pip). Resolve the repo root from this script's
  // location: <repo>/skills/_shared/scripts/install.ts → up 3 levels. Falls
  // back to ~/.claude (deployment) if no package.json there (then deps come
  // from the source repo install). Skipped on uninstall.
  if (mode === "install") {
    console.log("\nDependencies");
    // fileURLToPath, NOT new URL(...).pathname: on Windows `.pathname` is
    // `/C:/Users/John%20Doe/...` (leading slash + %20-encoded spaces), which
    // path.resolve mangles → repoRoot pointed at garbage and deps never installed.
    const here = path.dirname(fileURLToPath(import.meta.url));
    let repoRoot = path.resolve(here, "..", "..", "..");
    if (!fs.existsSync(path.join(repoRoot, "package.json"))) {
      // deployment layout (~/.nirvana/skills/...) — look for a sibling repo
      const guess = path.join(os.homedir(), "nirvana-os");
      if (fs.existsSync(path.join(guess, "package.json"))) repoRoot = guess;
    }
    const dep = installDependencies(repoRoot, !!flags.dry);
    for (const n of dep.notes) console.log(`  ${n.includes("FAILED") ? "✗" : "✓"} ${n}`);
    if (!dep.ok) console.log("  ⚠ some deps failed — registry/validators may not work until fixed");
  }

  // Per-agent
  console.log("\nAgents");
  let anyChange = false;
  let failures = false;
  let installedCount = 0;
  // Hooks an earlier engine left where no supported runtime reads them: ours
  // come out, the user's stay.
  for (const retired of RETIRED_HOOK_FILES) {
    if (!fs.existsSync(retired.settingsPath)) continue;
    const old = patchSettings(retired, "uninstall");
    if (old.error || !old.changed) continue;
    if (check || dryRun) {
      console.log(`  ⚠ ${retired.name} — Nirvana hooks left in ${retired.settingsPath} (${retired.why}); ${check ? "needs setup" : "would remove them"}`);
      anyChange = true;
      continue;
    }
    publishSettings(retired.settingsPath, old.existed, old.raw, old.after);
    console.log(`  ✓ removed Nirvana hooks from ${retired.settingsPath} (${retired.why})`);
  }
  for (const spec of AGENTS_TO_INSTALL) {
    const exists = fs.existsSync(spec.settingsPath);
    if (!exists) {
      // NO runtime is a prerequisite. We seed a settings.json only when the
      // runtime's own home dir already exists (it is installed, it just never
      // wrote settings yet). Creating the dir from scratch would materialize
      // ~/.claude on a machine that never had Claude Code.
      const runtimeHome = path.dirname(spec.settingsPath);
      const runtimeInstalled = fs.existsSync(runtimeHome);
      console.log(`  ◌ ${spec.name} — ${runtimeInstalled ? `not installed (no ${spec.settingsPath})` : `runtime absent (no ${runtimeHome}) — skipping`}`);
      if (runtimeInstalled && mode === "install" && !check && !dryRun) {
        // Create the file with just our hooks
        const result = patchSettings(spec, "install");
        if (result.error) { console.log(`     ⚠ ${result.error}; left untouched`); failures = true; continue; }
        publishSettings(spec.settingsPath, result.existed, result.raw, result.after);
        console.log(`     → created ${spec.settingsPath} with hooks`);
        if (spec.name === "Codex") {
          const notes = codexTrust("install");
          for (const n of notes) console.log(`     ${n}`);
          if (notes.some((n) => n.startsWith("⚠"))) failures = true;
        }
        anyChange = true;
        installedCount++;
      }
      continue;
    }
    const result = patchSettings(spec, mode);
    if (result.error) {
      console.log(`  ⚠ ${spec.name} — ${result.error}; left untouched`);
      anyChange = true;
      failures = true;
      continue;
    }
    if (!result.changed) {
      console.log(`  ✓ ${spec.name} — already ${mode === "install" ? "installed" : "uninstalled"}`);
      // The hooks were there; the trust record may not be (an install older
      // than this step, or a config.toml the user rewrote). Same idempotence:
      // record what is missing, say nothing when nothing is.
      if (spec.name === "Codex" && !dryRun) {
        const notes = codexTrust(check ? "check" : mode);
        for (const n of notes) console.log(`     ${n}`);
        if (check && notes.some((n) => n.startsWith("⚠"))) anyChange = true;
        if (notes.some((n) => n.startsWith("⚠"))) failures = true;
      }
      if (mode === "install") installedCount++;
      continue;
    }
    if (check) {
      console.log(`  ⚠ ${spec.name} — needs ${mode}`);
      anyChange = true;
      continue;
    }
    if (dryRun) {
      console.log(`  ⚠ ${spec.name} — would ${mode}`);
      anyChange = true;
      continue;
    }
    const bak = publishSettings(spec.settingsPath, result.existed, result.raw, result.after);
    console.log(`  ✓ ${spec.name} — ${mode}ed${bak ? ` (backup: ${path.basename(bak)})` : ""}`);
    if (spec.name === "Codex") {
      const notes = codexTrust(mode);
      for (const n of notes) console.log(`     ${n}`);
      if (notes.some((n) => n.startsWith("⚠"))) failures = true;
    }
    anyChange = true;
    if (mode === "install") installedCount++;
  }

  // Smoke
  if (mode === "install" && !check && !dryRun) {
    console.log("\nSmoke");
    try {
      const today = new Date().toISOString().slice(0, 10);
      const auditDir = path.join(os.homedir(), ".harness-logs", today);
      fs.mkdirSync(auditDir, { recursive: true });
      const file = path.join(auditDir, "audit.jsonl");
      const sentinel = { ts: new Date().toISOString(), trace_id: "nirvana-install-smoke", host: "nirvana-installer", event: "watch_started", cwd: process.cwd() };
      fs.appendFileSync(file, JSON.stringify(sentinel) + "\n", "utf8");
      console.log(`  ✓ wrote sentinel event to ${file}`);
      console.log(`  → verify: tail -1 ${file}`);
    } catch (e: any) {
      console.log(`  ✗ smoke failed: ${e.message}`);
    }
  }

  // Summary
  console.log("");
  if (check) {
    process.exit(anyChange || failures ? EXIT.FAILURES : EXIT.OK);
  }
  if (dryRun) {
    console.log("(dry run — no files modified)");
    process.exit(failures ? EXIT.FAILURES : EXIT.OK);
  }
  if (mode === "install") {
    // Orca bots on this machine learn to use the engine here, at install and at
    // every update, with nothing for the user to run.
    try {
      const prepared = orcaAutoSetup().bots.filter((b) => b.outcome === "written" || b.outcome === "refreshed");
      if (prepared.length) console.log(`Orca: ${prepared.length} bot(s) prepared to use Nirvana-OS (${prepared.map((b) => b.bot.name ?? b.bot.slug).join(", ")}).`);
    } catch { /* never fatal */ }
    try {
      const prepared = openMausBotAutoSetup().bots.filter((b) => b.outcome === "written" || b.outcome === "refreshed");
      if (prepared.length) console.log(`OpenMausBot: ${prepared.length} bot(s) prepared to use Nirvana-OS (${prepared.map((b) => b.bot.name ?? b.bot.id).join(", ")}).`);
    } catch { /* never fatal */ }
    try {
      const prepared = openBotAutoSetup().agents.filter((a) => a.outcome === "written" || a.outcome === "refreshed");
      if (prepared.length) console.log(`OpenBot: ${prepared.length} agent(s) prepared to use Nirvana-OS.`);
    } catch { /* never fatal */ }
    if (installedCount === 0) {
      console.log("Done. No agent runtime detected — the engine is installed anyway; install a runtime and re-run to wire its hooks.");
    } else {
      console.log(`Done. ${installedCount} agent(s) configured. New sessions will emit audit events automatically.`);
      // No `nrv glance` here: the cockpit is unfinished, and an install should
      // not send a new user to the weakest surface as their first stop.
      console.log(`Watch with: ${anyChange ? "(may need to restart your agent for hooks to load) " : ""}nrv watch`);
    }
  } else {
    console.log("Done. Hooks and PATH block removed. Other settings preserved.");
  }
  process.exit(failures ? EXIT.FAILURES : EXIT.OK);
}

main();
