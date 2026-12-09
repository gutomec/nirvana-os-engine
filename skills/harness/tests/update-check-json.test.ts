// update-check-json.test.ts — `nrv update --check --json`, what a host app
// (Nirvana Desktop) reads to offer an engine update on its own.
//
// The release list and the pack server are stand-ins on 127.0.0.1, and the
// machine is a temporary home with no ~/nirvana-os checkout, so the script
// takes the release path. Nothing may change on disk: it is a check.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { changelogSection, leadParagraph, parseReleaseList, releaseNotes, whatsNew } from "../../nirvana/scripts/engine-release.ts";

const UPDATE = path.join(import.meta.dir, "..", "scripts", "update.ts");
const PACK = path.join(import.meta.dir, "..", "..", "_shared", "scripts", "update-pack.ts");
const NOTES_SCRIPT = path.join(import.meta.dir, "..", "..", "..", "scripts", "release-notes.ts");
const roots: string[] = [];

const EN = [
  "## 0.19.20 — 2026-12-07",
  "",
  "A host app can offer an engine update on its own.",
  "",
  "- **A bullet.** Not the lead.",
].join("\n");
// The localized (Portuguese) changelog: release notes carry both languages.
const PT = [
  "## 0.19.20 — 2026-12-07",
  "",
  "Um app pode oferecer a atualização do engine sozinho.",
  "",
  "- **Um item.** Não é o resumo.",
].join("\n");

let releases: unknown = [];
let releasesStatus = 200;
let validate: Record<string, unknown> = {};
let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/releases") return Response.json(releases, { status: releasesStatus });
      if (url.pathname === "/validate") return Response.json(validate);
      return new Response("no", { status: 404 });
    },
  });
});
afterAll(() => {
  server.stop(true);
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const asset = (version: string) => ({ name: "nirvana-os-engine.tar.gz", browser_download_url: `https://example.invalid/${version}/nirvana-os-engine.tar.gz` });

function machine(version: string): { home: string; skills: string } {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-upd-json-")));
  roots.push(home);
  const skills = path.join(home, ".nirvana", "skills");
  fs.mkdirSync(skills, { recursive: true });
  fs.writeFileSync(path.join(skills, "VERSION"), `${version}\n`);
  return { home, skills };
}

/** Runs a script without blocking this process, which serves the stand-ins. */
async function run(script: string, args: string[], m: { home: string; skills: string }, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, script, ...args], {
    env: {
      ...process.env,
      HOME: m.home,
      USERPROFILE: m.home,
      NIRVANA_SKILLS_DIR: m.skills,
      NIRVANA_ENGINE_RELEASES_API: `http://127.0.0.1:${server.port}/releases`,
      NIRVANA_VALIDATE_URL: `http://127.0.0.1:${server.port}/validate`,
      NO_COLOR: "1",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

describe("the release notes", () => {
  test("a version's section stops at the next heading, and 0.19.1 is not 0.19.18", () => {
    const text = `# Changelog\n\n## 0.19.18 — x\n\nEighteen.\n\n## 0.19.1 — y\n\nOne.\n`;
    expect(changelogSection(text, "v0.19.1")).toBe("## 0.19.1 — y\n\nOne.");
    expect(changelogSection(text, "0.19.18")).toBe("## 0.19.18 — x\n\nEighteen.");
    expect(changelogSection(text, "0.19.2")).toBeNull();
  });

  test("the lead is the first paragraph that is not a list, on one line", () => {
    expect(leadParagraph("## 1.0.0\n\n- a bullet\n\nThe lead,\nwrapped.\n\nMore.")).toBe("The lead, wrapped.");
  });

  test("English, then Portuguese after ---, and each lead is what is new", () => {
    const notes = releaseNotes(EN, PT);
    expect(notes.split("\n---\n").length).toBe(2);
    expect(whatsNew(notes)).toEqual({ en: "A host app can offer an engine update on its own.", "pt-BR": "Um app pode oferecer a atualização do engine sozinho." });
    expect(whatsNew(undefined)).toBeNull();
  });

  test("the release list keeps a release's notes", () => {
    const [r] = parseReleaseList([{ tag_name: "v1.0.0", body: "notes", assets: [asset("1.0.0")] }]);
    expect(r!.notes).toBe("notes");
  });

  test("the workflow's script quotes a GitHub handle, so a release notifies nobody", async () => {
    const m = machine("0.0.0");
    const root = path.join(m.home, "repo");
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(root, "skills", "nirvana", "scripts"), { recursive: true });
    fs.copyFileSync(NOTES_SCRIPT, path.join(root, "scripts", "release-notes.ts"));
    fs.copyFileSync(path.join(import.meta.dir, "..", "..", "nirvana", "scripts", "engine-release.ts"), path.join(root, "skills", "nirvana", "scripts", "engine-release.ts"));
    fs.writeFileSync(path.join(root, "CHANGELOG.md"), "## 2.0.0 — x\n\nThanks to @someone-1 (and @other).\n");
    fs.writeFileSync(path.join(root, "CHANGELOG.pt-BR.md"), "## 2.0.0 — x\n\nObrigado a @someone-1.\n");
    const r = await run(path.join(root, "scripts", "release-notes.ts"), ["v2.0.0"], m);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Thanks to `@someone-1` (and `@other`).");
    expect(r.out).toContain("\n---\n");
    expect(r.out).toContain("Obrigado a `@someone-1`.");
  });
});

describe("nrv update --check --json", () => {
  test("a newer release: its version, what is new in each language, and nothing installed", async () => {
    releasesStatus = 200;
    releases = [
      { tag_name: "v0.19.20", prerelease: false, body: releaseNotes(EN, PT), assets: [asset("0.19.20")] },
      { tag_name: "v0.19.19", prerelease: false, body: "", assets: [asset("0.19.19")] },
    ];
    const m = machine("0.19.19");
    const r = await run(UPDATE, ["--check", "--json"], m);
    expect(r.code).toBe(0);
    const v = JSON.parse(r.out.trim());
    expect(v.ok).toBe(true);
    expect(v.engine).toEqual({
      installed: "0.19.19", latest: "0.19.20", newer: true, path: "release",
      whats_new: { en: "A host app can offer an engine update on its own.", "pt-BR": "Um app pode oferecer a atualização do engine sozinho." },
      error: null,
    });
    expect(v.packs).toEqual([]);
    expect(fs.readFileSync(path.join(m.skills, "VERSION"), "utf8").trim()).toBe("0.19.19");
    expect(fs.readdirSync(path.join(m.home, ".nirvana")).filter((f) => f.startsWith("skills-backup"))).toEqual([]);
  }, 30_000);

  test("already current: not newer, no notes", async () => {
    releasesStatus = 200;
    releases = [{ tag_name: "v0.19.20", prerelease: false, body: releaseNotes(EN, PT), assets: [asset("0.19.20")] }];
    const v = JSON.parse((await run(UPDATE, ["--check", "--json"], machine("0.19.20"))).out.trim());
    expect(v.engine.newer).toBe(false);
    expect(v.engine.latest).toBe("0.19.20");
    expect(v.engine.whats_new).toBeNull();
  }, 30_000);

  test("the release list out of reach is an answer with the reason, never a failure", async () => {
    releasesStatus = 500;
    const r = await run(UPDATE, ["--check", "--json"], machine("0.19.19"));
    expect(r.code).toBe(0);
    const v = JSON.parse(r.out.trim());
    expect(v.engine.newer).toBe(false);
    expect(v.engine.latest).toBeNull();
    expect(v.engine.error).toContain("HTTP 500");
    releasesStatus = 200;
  }, 30_000);

  test("--json without --check is a usage error", async () => {
    const r = await run(UPDATE, ["--json"], machine("0.19.19"));
    expect(r.code).toBe(2);
    expect(r.err).toContain("--json goes with --check");
  }, 30_000);

  test("an installed pack is checked too, each on one line of JSON", async () => {
    releases = [{ tag_name: "v0.19.19", prerelease: false, body: "", assets: [asset("0.19.19")] }];
    validate = { version: "0.1.111", status: "active" };
    const m = machine("0.19.19");
    const lic = path.join(m.home, ".nirvana-license", "packs", "genesis-circle");
    fs.mkdirSync(lic, { recursive: true });
    fs.writeFileSync(path.join(lic, "PROVENANCE.json"), JSON.stringify({ license_key: "test-key", edition: "genesis-circle" }));
    fs.mkdirSync(path.join(m.home, ".nirvana", "packs"), { recursive: true });
    fs.writeFileSync(path.join(m.home, ".nirvana", "packs", "genesis-circle.json"), JSON.stringify({ version: "0.1.110" }));
    const v = JSON.parse((await run(UPDATE, ["--check", "--json"], m)).out.trim());
    expect(v.packs).toEqual([{ slug: "genesis-circle", installed: "0.1.110", latest: "0.1.111", newer: true, license: "active", error: null }]);
  }, 30_000);

  test("a pack with no license says so in its answer", async () => {
    const r = await run(PACK, ["some-pack", "--check", "--json"], machine("0.19.19"));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.trim())).toMatchObject({ slug: "some-pack", newer: false, error: "no license for this pack on this computer" });
  }, 30_000);
});
