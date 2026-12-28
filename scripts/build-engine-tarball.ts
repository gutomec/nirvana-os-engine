#!/usr/bin/env bun
/**
 * build-engine-tarball.ts — produce the Nirvana-OS engine release asset.
 *
 * Output: dist/nirvana-os-engine.tar.gz — the engine ONLY (skills + bin +
 * installer), no content. Attach it to a GitHub release; @nirvana-os/cli
 * downloads `releases/latest/download/nirvana-os-engine.tar.gz` and installs it.
 * Engine updates ship by cutting a new GitHub release — npm is never touched.
 *
 * Layout inside the tarball (extract root):
 *   skills/{harness,businesses,squads,_shared,nirvana} + VERSION + EDITION
 *   bin/{nrv,nrv-hermes}
 *   scripts/install.ts
 *   package.json (engine deps + version)  +  bun.lock
 *
 * Invariants (build fails otherwise): every skill in SKILLS, ZERO deliverable content
 * (squad.yaml / business.yaml / MANIFEST.yaml outside any templates/ dir).
 *
 * A per-buyer attribution self-check also runs on this same staged tree, but
 * lives in the private nirvana-packs repo (never in a public GitHub repo)
 * and is run by hand before a release tag is ever pushed — see that repo's
 * scripts/verify-engine-tarball-clean.ts.
 *
 * Usage: bun scripts/build-engine-tarball.ts [outDir]
 */
import { cpSync, existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
// The ONE list of shipped skills — the same the installer and uninstaller use.
// A private copy here drifted from it once already (a rename would have passed
// the build here and failed the install there).
import { SKILLS } from "../skills/_shared/lib/runtime-dirs.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(SCRIPT_DIR, "..");
const OUT = resolve(process.argv[2] ?? join(SRC, "dist"));
const STAGE = join(OUT, "engine-stage");
const TARBALL = join(OUT, "nirvana-os-engine.tar.gz");

const BINARIES = ["nrv", "nrv-hermes"];
const COPY_FILTER = (s: string): boolean =>
  !s.split(/[\\/]/).includes("node_modules") && !s.endsWith(".DS_Store") && !/\.bak\./.test(s);

const CONTENT_SIGNATURES = new Set(["squad.yaml", "business.yaml", "MANIFEST.yaml"]);
function findContentLeaks(root: string): string[] {
  const leaks: string[] = [];
  (function walk(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      const rel = abs.slice(root.length + 1);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(abs); }
      else if (CONTENT_SIGNATURES.has(e.name) && !rel.split(/[\\/]/).includes("templates")) leaks.push(rel);
    }
  })(root);
  return leaks;
}

console.log("Building Nirvana-OS engine tarball");
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });

// skills (no starter-pack)
mkdirSync(join(STAGE, "skills"), { recursive: true });
for (const s of SKILLS) {
  const from = join(SRC, "skills", s);
  if (!existsSync(from)) throw new Error(`missing skill: ${from}`);
  cpSync(from, join(STAGE, "skills", s), { recursive: true, filter: COPY_FILTER });
}
const vf = join(SRC, "skills", "VERSION");
if (existsSync(vf)) cpSync(vf, join(STAGE, "skills", "VERSION"));
// NEUTRAL engine label — never "Free". Whoever installs a paid pack overwrites
// this file with the product name (see packaging/pack/setup.ts).
writeFileSync(join(STAGE, "skills", "EDITION"), "Nirvana-OS\n");

// dispatchers + installer
mkdirSync(join(STAGE, "bin"), { recursive: true });
for (const b of BINARIES) { const f = join(SRC, "bin", b); if (existsSync(f)) cpSync(f, join(STAGE, "bin", b)); }
mkdirSync(join(STAGE, "scripts"), { recursive: true });
cpSync(join(SRC, "scripts", "install.ts"), join(STAGE, "scripts", "install.ts"));

// engine manifest + lockfile
const repoPkg = JSON.parse(readFileSync(join(SRC, "package.json"), "utf8"));
const version: string = repoPkg.version;
writeFileSync(
  join(STAGE, "package.json"),
  JSON.stringify(
    { name: "nirvana-os", version, private: true, description: repoPkg.description, license: repoPkg.license, author: repoPkg.author, engines: repoPkg.engines, dependencies: repoPkg.dependencies },
    null, 2,
  ) + "\n",
);
if (existsSync(join(SRC, "bun.lock"))) cpSync(join(SRC, "bun.lock"), join(STAGE, "bun.lock"));

// invariants
const skillCount = readdirSync(join(STAGE, "skills")).filter((e) => SKILLS.includes(e)).length;
const leaks = findContentLeaks(STAGE);
// .env gate: NO .env may ship, EXCEPT the generic project-skeleton
// template — and even that one may not contain anything that looks like a secret.
// The owner's personal .env is never publishable (owner's rule, 2026-07-02).
const ENV_ALLOWED = join("skills", "_shared", "templates", "project-skeleton", ".env");
const SECRET_RX = /AIza[0-9A-Za-z_-]{10,}|sk-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|xox[bap]-|AKIA[0-9A-Z]{12,}|-----BEGIN/;
const envLeaks: string[] = [];
const walkEnv = (dir: string): void => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") walkEnv(full); continue; }
    if (!/^\.env(\..+)?$/.test(e.name) || e.name === ".env.example") continue;
    const rel = full.slice(STAGE.length + 1);
    if (rel !== ENV_ALLOWED) { envLeaks.push(`${rel} (not allowed)`); continue; }
    if (SECRET_RX.test(readFileSync(full, "utf8"))) envLeaks.push(`${rel} (secret pattern in the template!)`);
  }
};
walkEnv(STAGE);
console.log(`  version:      ${version}`);
console.log(`  skills:       ${skillCount}/${SKILLS.length}`);
console.log(`  content leak: ${leaks.length === 0 ? "none (correct)" : `${leaks.length} — ERROR`}`);
console.log(`  .env gate:    ${envLeaks.length === 0 ? "clean (only the skeleton template)" : `${envLeaks.length} — ERROR`}`);
if (skillCount !== SKILLS.length || leaks.length > 0 || envLeaks.length > 0) {
  for (const l of leaks) console.error(`  content: ${l}`);
  for (const ev of envLeaks) console.error(`  .env: ${ev}`);
  console.error("\nBuild FAILED invariants.");
  process.exit(1);
}

// CLI parity gate — the command table (commands.ts), bin/nrv and nrv.ts must agree.
const parity = spawnSync(process.execPath, [join(SRC, "scripts", "check-cli-parity.ts")], { stdio: "inherit" });
if (parity.status !== 0) { console.error("\nBuild FAILED: CLI parity drift."); process.exit(1); }

// pack — tar with cwd + relative path: an absolute Windows path (C:\...) has
// ":" and Git Bash's GNU tar treats it as a remote host. cwd = STAGE spares the -C.
rmSync(TARBALL, { force: true });
const relTarballRaw = relative(STAGE, TARBALL);
const relTarball = (relTarballRaw === "" || relTarballRaw.includes(":") ? TARBALL : relTarballRaw).split(sep).join("/");
// COPYFILE_DISABLE: without it macOS bsdtar embeds AppleDouble (._*) files from
// xattrs in the tarball — extracted junk on Linux/Windows (and a ._*.test.ts
// breaks the buyer's bun test).
// A Mac marks files with where they came from, which a Linux tar warns of once per file.
if (spawnSync("tar", ["--no-xattrs", "-czf", relTarball, "."], { stdio: "inherit", cwd: STAGE, env: { ...process.env, COPYFILE_DISABLE: "1" } }).status !== 0) {
  console.error("tar failed");
  process.exit(1);
}
rmSync(STAGE, { recursive: true, force: true });
// The checksum sidecar, in sha256sum format, so a downloader can prove the
// bytes that arrived are the bytes the CI produced. The release workflow
// attaches it beside the tarball; bootstrap.sh / .ps1 and cli.mjs verify it.
{
  const { createHash } = await import("node:crypto");
  const digest = createHash("sha256").update(readFileSync(TARBALL)).digest("hex");
  writeFileSync(`${TARBALL}.sha256`, `${digest}  nirvana-os-engine.tar.gz\n`);
  console.log(`  sha256:       ${digest}`);
}
console.log(`\nOK → ${TARBALL}`);
