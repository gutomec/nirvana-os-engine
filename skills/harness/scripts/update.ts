#!/usr/bin/env bun
// update.ts — self-update for Nirvana-OS deployment.
//
// Pulls latest from ~/nirvana-os git origin, then re-runs the install script
// to sync skills/ into ~/.nirvana/skills/ and bin/ into ~/.local/bin/.
//
// Usage:
//   nrv update                 # pull + reinstall (default)
//   nrv update --check         # show local vs remote diff without changing anything
//   nrv update --check --json  # the same for a host app, on one line of JSON (engine and packs)
//   nrv update --force         # discard local changes in ~/nirvana-os
//   nrv update --branch=main   # use a non-main branch
//   nrv update --skip-pull     # just re-run installer without git pull
//
// Safety:
//   - Backs up current ~/.nirvana/skills/ to ~/.nirvana/skills-backup-<ts>/
//     before applying anything (so a bad update can be reverted in 1 cp)
//   - Refuses to discard uncommitted changes unless --force
//   - Reports what changed (commits pulled + files changed)
//
// Exit codes:
//   0 = up to date or successfully updated
//   1 = update failed (network, uncommitted changes, etc.)
//   2 = invalid usage

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { ensureDir } from "../../_shared/lib/ensure-dir.ts";
import { depsStore } from "../../_shared/lib/deps-home.ts";
import { archivePathRefusal, checksumRefusal, engineSourceRefusal, mayReplace, planEngineUpdate, whatsNew } from "../../nirvana/scripts/engine-release.ts";
import { installedPackLicenses, legacyProvenancePath } from "../../_shared/lib/license-store.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const ANSI = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m",
  cyan: "\x1b[36m", lime: "\x1b[38;5;154m", magenta: "\x1b[35m",
};
const noColor = process.argv.includes("--no-color") || !process.stdout.isTTY;
function c(color: keyof typeof ANSI, s: string): string {
  return noColor ? s : `${ANSI[color]}${s}${ANSI.reset}`;
}

const args = process.argv.slice(2);
// Asking for help is not asking for an update. `nrv update --help` used to fall
// through to the default path and re-apply the engine (with a fresh backup
// directory each time); an unknown flag did the same. Both stop here.
const USAGE = [
  "nrv update [<pack-slug>] [--check [--json]] [--force] [--branch=<name>] [--skip-pull]",
  "  (no flag)        pull the engine repo and re-apply skills, with a backup of ~/.nirvana/skills",
  "  <pack-slug>      update an installed pack instead (nrv update genesis-circle); --changes says what its",
  "                   last update changed, --restore <kind>/<component> takes back one you had edited",
  "  --check          show local vs remote without changing anything",
  "  --json           with --check: one line of JSON for a host app (engine release, what is new, packs)",
  "  --force          discard local changes in the engine repo before pulling",
  "  --branch=<name>  pull a branch other than main",
  "  --skip-pull      re-apply skills without pulling",
  "A release install stays on its channel: a prerelease engine moves to the newest greater",
  "release (prerelease or stable), a stable one to the newest greater stable, and an older or",
  "equal version is never installed. NIRVANA_ENGINE_URL (an address of the official releases) or",
  "NIRVANA_ENGINE_TARBALL (a file here) pin the source. A download is checked against the checksum",
  "its release publishes before anything is unpacked.",
].join("\n");
if (args.includes("--help") || args.includes("-h")) { console.log(USAGE); process.exit(0); }
{
  const known = new Set(["--check", "--json", "--force", "--skip-pull", "--no-color"]);
  const unknown = args.find((a) => a.startsWith("-") && !known.has(a) && !a.startsWith("--branch="));
  if (unknown) { console.error(`nrv update: unknown flag ${unknown}\n${USAGE}`); process.exit(2); }
}
const checkOnly = args.includes("--check");
const asJson = args.includes("--json");
if (asJson && !checkOnly) { console.error(`nrv update: --json goes with --check\n${USAGE}`); process.exit(2); }
const force = args.includes("--force");
const skipPull = args.includes("--skip-pull");
const branchArg = args.find(a => a.startsWith("--branch="));
const branch = branchArg ? branchArg.split("=")[1] : "main";

const HOME = os.homedir();
const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(HOME, ".nirvana", "skills")) ? path.join(HOME, ".nirvana", "skills") : path.join(HOME, ".claude", "skills"));
const REPO = path.join(HOME, "nirvana-os");
const INSTALL_SCRIPT = path.join(REPO, "scripts/install.ts");

// Two update paths, auto-detected:
//   - DEV (a git checkout at ~/nirvana-os): git pull + reinstall (the path below).
//   - INSTALLED (no git checkout — e.g. installed via `npx @nirvana-os/cli`):
//     re-fetch the latest ENGINE release from GitHub and re-run its installer.
// Overrides for the release path: NIRVANA_ENGINE_URL (an official release) and
// NIRVANA_ENGINE_TARBALL (a local file, no network); NIRVANA_ENGINE_REPO and an
// address elsewhere with NIRVANA_DEV=1 (engine-release.ts engineSourceRefusal).
//
// Without an explicit URL or tarball the release is chosen by the installed
// engine's channel (nirvana/scripts/engine-release.ts): `releases/latest` is
// never a prerelease, so a beta engine used to be replaced by the newest stable,
// an older version, on every `nrv update`. An explicit source still wins.
const ENGINE_REPO = process.env.NIRVANA_ENGINE_REPO || "gutomec/nirvana-os-engine";
const ENGINE_URL_PIN = process.env.NIRVANA_ENGINE_URL || "";
const ENGINE_TARBALL = (process.env.NIRVANA_ENGINE_TARBALL || "").replace(/^file:\/\//, "");

function installedEngineVersion(): string | null {
  try { return fs.readFileSync(path.join(SKILLS_ROOT, "VERSION"), "utf8").trim() || null; }
  catch { return null; }
}

// Installed paid packs: after updating the engine (or on --check), run each
// pack's --check with PROVENANCE — the buyer sees engine AND pack in a single
// `nrv update`. Best-effort: network down or no PROVENANCE never breaks the update.
//
// Each pack has its own license file (~/.nirvana-license/packs/<slug>/) since
// setup.ts writes one per pack; an install made before that has only the single
// legacy file, whose edition names the one pack it can check.
function installedPackSlugs(): string[] {
  const slugs = installedPackLicenses().map((l) => l.slug);
  try {
    const prov = JSON.parse(fs.readFileSync(legacyProvenancePath(), "utf8"));
    const legacy = prov?.license_key ? String(prov.edition || "genesis-circle") : "";
    if (legacy && !slugs.includes(legacy)) slugs.push(legacy);
  } catch { /* no legacy PROVENANCE */ }
  return slugs;
}

function checkInstalledPacks(): void {
  const script = path.join(SKILLS_ROOT, "_shared", "scripts", "update-pack.ts");
  if (!fs.existsSync(script)) return;
  // No PROVENANCE at all = no paid pack; stay silent.
  for (const slug of installedPackSlugs()) {
    console.log("");
    console.log(c("lime", "▶") + c("bold", ` Pack installed ('${slug}') — checking for an update...`));
    spawnSync(process.execPath, [...ENGINE_BUN_ARGS, script, slug, "--check"], { windowsHide: true, stdio: "inherit" });
  }
}

/** Copy the deployed skills tree aside before anything overwrites it, and
 *  answer where it went. Shared by BOTH update paths: the header of this file
 *  presents the backup as unconditional, and on a release install — the path
 *  every buyer who did not clone the repo takes — it never ran, so the rollback
 *  command printed at the end named a directory that was never created
 *  (issue #253). */
function backupSkills(): string | null {
  console.log("");
  console.log(c("lime", "▶") + c("bold", ` Backing up ${SKILLS_ROOT}/...`));
  if (!fs.existsSync(SKILLS_ROOT)) {
    console.log(c("yellow", "  no existing skills/ to backup (fresh install)"));
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dir = path.join(path.dirname(SKILLS_ROOT), `skills-backup-${stamp}`);
  fs.cpSync(SKILLS_ROOT, dir, {
    recursive: true,
    filter: (src, dest) => {
      // cpSync recreates junctions as symlinks, which require extra privileges
      // on Windows. Keep shared directory links as junctions, without copying
      // the dependency store into every backup or traversing linked trees.
      if (process.platform === "win32" && fs.lstatSync(src).isSymbolicLink()
        && fs.statSync(src).isDirectory()) {
        ensureDir(path.dirname(dest));
        fs.symlinkSync(path.resolve(path.dirname(src), fs.readlinkSync(src)), dest, "junction");
        return false;
      }
      return true;
    },
  });
  console.log(c("dim", `  → ${dir}`));
  return dir;
}

/** Keep only the copy this run made. Runs only after a SUCCESSFUL install, so a
 *  failed update never deletes the copies that could still save it. */
function pruneOldBackups(keepDir: string | null): void {
  try {
    const parent = path.dirname(SKILLS_ROOT);
    const keep = keepDir ? path.basename(keepDir) : null;
    for (const entry of fs.readdirSync(parent)) {
      if (!entry.startsWith("skills-backup-") || entry === keep) continue;
      fs.rmSync(path.join(parent, entry), { recursive: true, force: true });
      console.log(c("dim", `  pruned old backup: ${entry}`));
    }
  } catch { /* hygiene, never fatal */ }
}

/** The `nirvana_updated` record. Never appeared on a release install, so those
 *  machines had no trace of when the engine changed. `ensureDir` rather than a
 *  bare mkdir: recursive mkdir can throw EEXIST under Bun on Windows, which is
 *  how audit events were being dropped elsewhere. */
function emitUpdated(fields: Record<string, unknown>): void {
  try {
    const auditDir = path.join(HOME, ".harness-logs", new Date().toISOString().slice(0, 10));
    ensureDir(auditDir);
    fs.appendFileSync(path.join(auditDir, "audit.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), event: "nirvana_updated", ...fields }) + "\n");
  } catch { /* the update succeeded; the record is best-effort */ }
}

/** After an engine update in a terminal, the quality judge is checked once on
 *  each runtime whose engine or CLI version changed (`nrv doctor --judge
 *  --if-changed`, one short model call each, in parallel). A host app runs the
 *  update with no terminal and checks on its own. Runs the script of the engine
 *  just installed; an engine without it (before 0.19.36) is left alone. */
function checkJudgeAfterUpdate(): void {
  if (!process.stdout.isTTY || process.env.NIRVANA_JUDGE_CHECK === "off") return;
  const script = path.join(SKILLS_ROOT, "harness", "scripts", "judge-check.ts");
  if (!fs.existsSync(script)) return;
  console.log("");
  console.log(c("lime", "▶") + c("bold", " Quality judge"));
  spawnSync(process.execPath, [...ENGINE_BUN_ARGS, script, "--if-changed"], { windowsHide: true, stdio: "inherit" });
}

/** Nirvana's browser and computer use (agent-tools.ts), brought to the versions the engine just
 *  installed pins, when they are already here: an update installs neither, since each installs itself
 *  on its first use. Runs the script of the engine just installed; one without it (before 0.19.38) is left alone. */
function updateAgentTools(): void {
  const script = path.join(SKILLS_ROOT, "harness", "scripts", "agent-tools.ts");
  if (!fs.existsSync(script)) return;
  const store = depsStore();
  if (!fs.existsSync(path.join(store, "@playwright", "cli")) && !fs.existsSync(path.join(store, "open-computer-use"))) return;
  console.log("");
  console.log(c("lime", "▶") + c("bold", " Browser and computer"));
  spawnSync(process.execPath, [...ENGINE_BUN_ARGS, script, "tools", "install", "--installed"], { windowsHide: true, stdio: "inherit" });
}

/** What the engine keeps for itself and no longer needs (backups, trash, old skills copies, search cache
 *  older than 30 days, the newest of each kept), removed once the update went in, unless updates.tidy is
 *  false. Runs the script of the engine just installed; one without it (before 0.19.51) is left alone. */
function tidyAfterUpdate(): void {
  const script = path.join(SKILLS_ROOT, "harness", "scripts", "tidy.ts");
  if (!fs.existsSync(script)) return;
  spawnSync(process.execPath, [...ENGINE_BUN_ARGS, script, "--after-update"], { windowsHide: true, stdio: "inherit", timeout: 120_000 });
}

/** What to run if the update made things worse. Printed by both paths. */
function rollbackHint(backupDir: string | null): void {
  if (!backupDir) return;
  console.log(c("dim", "If something broke, the owner can roll back with (do not run unasked):"));
  console.log("  " + c("yellow", `rm -rf ${SKILLS_ROOT} && mv ${backupDir} ${SKILLS_ROOT}`));
  console.log("");
}

/** Nothing was unpacked or changed: the last line printed says why. */
function refuseEngine(why: string): never {
  console.error(c("red", `✗ Nothing was installed: ${why}.`));
  process.exit(1);
}

async function updateFromRelease(): Promise<never> {
  console.log("");
  console.log(c("lime", "▶") + c("bold", " Nirvana-OS update (engine release)"));
  const installed = installedEngineVersion();
  // An explicit source is installed as given; otherwise the channel decides,
  // and a fallback download is installed only when it is newer (guarded below).
  let source = ENGINE_TARBALL || ENGINE_URL_PIN;
  let guarded = false;
  if (!source) {
    const plan = await planEngineUpdate(installed, { repo: ENGINE_REPO });
    if (plan.kind === "current") {
      console.log(c("green", `  ✓ ${plan.reason}.`));
      checkInstalledPacks();
      process.exit(0);
    }
    source = plan.url;
    guarded = plan.kind === "fallback";
    console.log(c(guarded ? "yellow" : "dim", `  ${plan.reason}`));
  }
  const refusal = ENGINE_TARBALL ? null : engineSourceRefusal(source);
  if (refusal) refuseEngine(refusal);
  if (checkOnly) {
    console.log(c("dim", `  source: ${source}`));
    console.log(c("dim", `  --check: would fetch this engine release${guarded ? " (installed only if newer)" : ""} and re-run the installer.`));
    checkInstalledPacks();
    process.exit(0);
  }
  let tarball = ENGINE_TARBALL;
  if (tarball) {
    if (!fs.existsSync(tarball)) { console.error(c("red", `tarball not found: ${tarball}`)); process.exit(1); }
    console.log(c("dim", `  local engine: ${tarball}`));
  } else {
    console.log(c("dim", `  downloading: ${source}`));
    let res: Response;
    let published: string | null = null;
    try {
      const sum = fetch(`${source}.sha256`, { redirect: "follow" }).then((r) => (r.ok ? r.text() : null), () => null);
      res = await fetch(source, { redirect: "follow" });
      published = await sum;
    } catch (e) { console.error(c("red", `network failure downloading the engine: ${(e as Error).message}`)); process.exit(1); }
    if (!res.ok) {
      console.error(c("red", `failed to download the engine (HTTP ${res.status}).`));
      if (res.status === 404) console.error(c("dim", `no public release in ${ENGINE_REPO} (or the repo is still private).`));
      process.exit(1);
    }
    const archive = Buffer.from(await res.arrayBuffer());
    const wrong = checksumRefusal(archive, published);
    if (wrong) refuseEngine(wrong);
    console.log(c("dim", "  checksum verified"));
    tarball = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-update-")), "engine.tar.gz");
    fs.writeFileSync(tarball, archive);
  }
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-engine-src-"));
  // tar with cwd at the tarball's dir and RELATIVE "/" paths: an absolute
  // Windows path (C:\...) has ":" and Git Bash's GNU tar treats it as a remote
  // host ("tenta conectar no C:"). Relative has no ":" and works on GNU and bsdtar.
  const tarCwd = path.dirname(tarball);
  const rel = (p: string) => {
    const r = path.relative(tarCwd, p);
    return (r === "" ? "." : r.includes(":") ? p : r).split(path.sep).join("/");
  };
  const listed = spawnSync("tar", ["-tzf", rel(tarball)], { windowsHide: true, encoding: "utf8", cwd: tarCwd, maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) { console.error(c("red", "failed to read the engine archive (needs 'tar').")); process.exit(1); }
  const outside = archivePathRefusal(listed.stdout.split(/\r?\n/).filter(Boolean));
  if (outside) refuseEngine(outside);
  const x = spawnSync("tar", ["-xzf", rel(tarball), "-C", rel(srcDir)], { windowsHide: true, stdio: "inherit", cwd: tarCwd });
  if (x.status !== 0) { console.error(c("red", "failed to extract the engine (needs 'tar').")); process.exit(1); }
  // Asset extracts flat (scripts/install.ts at root); a source archive wraps it
  // in a single top dir — handle both.
  let root = srcDir;
  if (!fs.existsSync(path.join(root, "scripts", "install.ts"))) {
    const entries = fs.readdirSync(srcDir);
    if (entries.length === 1 && fs.existsSync(path.join(srcDir, entries[0], "scripts", "install.ts"))) root = path.join(srcDir, entries[0]);
  }
  const installer = path.join(root, "scripts", "install.ts");
  if (!fs.existsSync(installer)) { console.error(c("red", "invalid engine asset: scripts/install.ts not found.")); process.exit(1); }
  if (guarded && !mayReplace(releaseVersion(root), installed)) {
    console.log(c("green", `  ✓ The latest release (${releaseVersion(root) ?? "unknown version"}) is not newer than the installed engine (${installed}); nothing changed.`));
    fs.rmSync(srcDir, { recursive: true, force: true });
    checkInstalledPacks();
    process.exit(0);
  }
  // The installer writes over ~/.nirvana/skills in place, exactly as the git
  // path does, so it needs the copy just as much.
  const backupDir = backupSkills();
  console.log(c("lime", "▶") + c("bold", " Re-running installer (engine only)..."));
  const r = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, installer, "--no-starter"], { windowsHide: true, stdio: "inherit" });
  const ok = (r.status ?? 1) === 0;
  if (ok) {
    pruneOldBackups(backupDir);
    emitUpdated({ path: "release", source: ENGINE_TARBALL || source, from_version: installed, to_version: releaseVersion(root), backup: backupDir });
    checkInstalledPacks();
    tidyAfterUpdate();
    updateAgentTools();
    checkJudgeAfterUpdate();
  } else {
    console.error(c("red", "✗ installer failed (exit code " + r.status + ")"));
  }
  console.log("");
  rollbackHint(backupDir);
  process.exit(r.status ?? 1);
}

/** The version the downloaded asset carries, for the audit record. */
function releaseVersion(root: string): string | null {
  try { return fs.readFileSync(path.join(root, "skills", "VERSION"), "utf8").trim() || null; }
  catch { return null; }
}

const isGitCheckout = fs.existsSync(REPO) && fs.existsSync(path.join(REPO, ".git"));

/** Each installed pack's check, as update-pack.ts --check --json answers it (the copy beside this engine). */
function packChecks(): Array<Record<string, unknown>> {
  const script = path.join(import.meta.dir, "..", "..", "_shared", "scripts", "update-pack.ts");
  if (!fs.existsSync(script)) return [];
  return installedPackSlugs().map((slug) => {
    const r = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, script, slug, "--check", "--json"], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
    const line = (r.stdout || "").trim().split("\n").pop() ?? "";
    try { return JSON.parse(line); } catch { return { slug, installed: null, latest: null, newer: false, license: null, error: "the pack check did not answer" }; }
  });
}

// `--check --json`: what a host app needs to offer an update, and nothing changes.
// `latest` is the newest release of the installed engine's channel; `newer` says
// whether `nrv update` would install it. `path` is "git" on a source checkout,
// which `nrv update` pulls instead, so a host should not update it on its own.
// `whats_new` is the lead paragraph of the release notes, per language.
if (checkOnly && asJson) {
  const installed = installedEngineVersion();
  const plan = await planEngineUpdate(installed, { repo: ENGINE_REPO });
  const engine = {
    installed,
    latest: plan.kind === "install" ? plan.version : plan.kind === "current" ? (plan.newest ?? plan.installed) : null,
    newer: plan.kind === "install",
    path: isGitCheckout ? "git" : "release",
    whats_new: plan.kind === "install" ? whatsNew(plan.notes) : null,
    error: plan.kind === "fallback" ? plan.reason : null,
  };
  console.log(JSON.stringify({ ok: true, engine, packs: packChecks() }));
  process.exit(0);
}

if (!isGitCheckout) {
  await updateFromRelease();
}

function git(...gitArgs: string[]): { stdout: string; stderr: string; code: number } {
  const r = spawnSync("git", gitArgs, { windowsHide: true, cwd: REPO, encoding: "utf8" });
  return { stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim(), code: r.status ?? 1 };
}

// Step 1: report current state
console.log("");
console.log(c("lime", "▶") + c("bold", " Nirvana-OS update"));
console.log(c("dim", `  repo:   ${REPO}`));
console.log(c("dim", `  branch: ${branch}`));
console.log("");

const currentHead = git("rev-parse", "--short", "HEAD").stdout;
const currentRef = git("rev-parse", "--abbrev-ref", "HEAD").stdout;
console.log(c("dim", `  HEAD:   ${currentHead} (${currentRef})`));

// Detect uncommitted changes — REPORT only at this stage. We don't decide
// whether to block until we know (after fetch) if there's anything to pull.
// Blocking on uncommitted changes when there's nothing to pull is a false
// positive: re-running the installer from the current HEAD doesn't touch the
// working tree, so uncommitted files are irrelevant in that path.
const status = git("status", "--porcelain").stdout;
const dirtyFiles = status.split("\n").filter(l => l.trim()).length;
if (dirtyFiles > 0) {
  console.log(c("yellow", `  ⚠ ${dirtyFiles} uncommitted file(s) in ${REPO} (only blocks if a pull would touch them)`));
}

// Step 2: fetch + show diff
if (!skipPull) {
  console.log("");
  console.log(c("lime", "▶") + c("bold", " Fetching from origin..."));
  const fetch = git("fetch", "origin", branch);
  if (fetch.code !== 0) {
    console.error(c("red", "✗ git fetch failed:"));
    console.error(fetch.stderr);
    process.exit(1);
  }
  const ahead = git("rev-list", "--count", `HEAD..origin/${branch}`).stdout;
  const behind = git("rev-list", "--count", `origin/${branch}..HEAD`).stdout;

  if (ahead === "0") {
    // Nothing to pull. Uncommitted changes are irrelevant here — re-running
    // the installer from current HEAD doesn't touch the working tree.
    console.log(c("green", "  ✓ Already up to date with origin/" + branch));
    if (behind !== "0") {
      console.log(c("yellow", `  ⇩ ${behind} local commit(s) not yet on origin (push when ready)`));
    }
    if (checkOnly) {
      console.log("");
      console.log(c("dim", "  --check mode: nothing to pull. Skills can be re-applied with `nrv update`."));
      checkInstalledPacks();
      process.exit(0);
    }
    // Proceed straight to re-installing skills from current HEAD. This is the
    // common case: user runs `nrv update` to make sure the deployment reflects
    // the repo. Falls through to Step 3 (backup + reinstall) below.
    console.log("");
    console.log(c("dim", "  Nothing to pull — re-applying skills from current HEAD to your deployment."));
  } else {
    // There ARE commits to pull. NOW uncommitted changes matter, because a
    // pull could conflict with them.
    console.log(c("cyan", `  ⇧ ${ahead} commit(s) to pull from origin/${branch}:`));
    const log = git("log", `HEAD..origin/${branch}`, "--oneline", "--no-color").stdout;
    log.split("\n").forEach(l => console.log("    " + c("dim", l)));
    if (behind !== "0") {
      console.log(c("yellow", `  ⇩ ${behind} local commit(s) not on origin/${branch}`));
    }

    if (checkOnly) {
      console.log("");
      console.log(c("dim", "  --check mode: no changes applied. Run without --check to pull + reinstall."));
      checkInstalledPacks();
      process.exit(0);
    }

    // Block on uncommitted changes ONLY when a real pull is pending.
    if (dirtyFiles > 0 && !force) {
      console.log("");
      console.error(c("red", `Refusing to pull ${ahead} commit(s) over ${dirtyFiles} uncommitted file(s).`));
      console.error("Options:");
      console.error("  nrv update --force      (discards local changes — DESTRUCTIVE)");
      console.error("  cd ~/nirvana-os && git stash  (save your work, then re-run)");
      console.error("  cd ~/nirvana-os && git add -A && git commit  (keep your work)");
      process.exit(1);
    }

    // Pull
    console.log("");
    console.log(c("lime", "▶") + c("bold", " Pulling..."));
    const pullArgs = force
      ? ["reset", "--hard", `origin/${branch}`]
      : ["pull", "--ff-only", "origin", branch];
    const pull = git(...pullArgs);
    if (pull.code !== 0) {
      console.error(c("red", "✗ git pull failed:"));
      console.error(pull.stderr);
      console.error("");
      console.error("If you have local commits not on origin, try:");
      console.error("  cd ~/nirvana-os && git pull --rebase origin " + branch);
      process.exit(1);
    }
    console.log(c("green", "  ✓ Pulled. New HEAD: " + git("rev-parse", "--short", "HEAD").stdout));
  }
}

// Step 3: backup current deployment
const skillsDir = SKILLS_ROOT;
const backupDir = backupSkills();

// Step 4: re-run installer
console.log("");
console.log(c("lime", "▶") + c("bold", " Re-running installer..."));
if (!fs.existsSync(INSTALL_SCRIPT)) {
  console.error(c("red", `ERROR: install script not found: ${INSTALL_SCRIPT}`));
  console.error("");
  console.error("Reinstall the engine from the repository (bun scripts/install.ts) or run `nrv doctor` to diagnose the install.");
  process.exit(1);
}

const installer = spawnSync("bun", [...ENGINE_BUN_ARGS, INSTALL_SCRIPT, "--no-starter"], {
  windowsHide: true,
  cwd: REPO,
  stdio: "inherit",
});
if (installer.status !== 0) {
  console.error(c("red", "✗ installer failed (exit code " + installer.status + ")"));
  console.error("");
  if (backupDir) {
    console.error(c("yellow", "Rollback your skills/:"));
    console.error(`  rm -rf ${skillsDir} && cp -r ${backupDir} ${skillsDir}`);
  }
  process.exit(1);
}

// Step 4.5: prune older backups — keep only the one THIS run just made.
// Every update used to leave its backup behind forever: a machine that updated
// eleven times carried eleven full copies of the skills tree (~50MB) that
// nothing would ever read again. One backup is a rollback path; eleven are
// litter. Pruning runs only AFTER the installer succeeded, so a failed update
// never deletes the copies that could still save it.
pruneOldBackups(backupDir);

// Step 5: re-index registries
console.log("");
console.log(c("lime", "▶") + c("bold", " Re-indexing registries..."));
const index = spawnSync("nrv", ["index"], { windowsHide: true, stdio: "inherit" });
if (index.status !== 0) {
  console.log(c("yellow", "  ⚠ nrv index failed (non-fatal). Run manually: `nrv index`"));
}

// Step 6: emit audit event
emitUpdated({
  path: "git",
  from_head: currentHead,
  to_head: git("rev-parse", "--short", "HEAD").stdout,
  branch,
  force,
  skip_pull: skipPull,
  backup: backupDir,
});

// Step 7: final report
console.log("");
console.log(c("green", "✓ Nirvana-OS updated."));
console.log("");
console.log(c("dim", "Next steps:"));
console.log("  " + c("yellow", "nrv doctor") + c("dim", "         # verify everything wired"));
console.log("  " + c("yellow", "nrv tui") + c("dim", "            # live cockpit"));
console.log("");
checkInstalledPacks();
tidyAfterUpdate();
if (currentHead !== git("rev-parse", "--short", "HEAD").stdout) {
  updateAgentTools();
  checkJudgeAfterUpdate();
}
console.log("");
rollbackHint(backupDir);

process.exit(0);
