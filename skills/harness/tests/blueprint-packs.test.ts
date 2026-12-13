// blueprint-packs.test.ts — blueprints that travel inside a paid pack.
//
// A pack carries `starter-pack/blueprints/<slug>/` beside its squads,
// businesses and mind-clones. install-content gates each blueprint, installs
// it into the library without running anything of it, and an update (also
// through update-pack, from a fake squads.sh) brings its newer releases while
// the list of projects born from it stays. The files a project receives come
// from the release zips, so lines a pack appends to its own copy of the
// working files never reach a project. Also here: what `update` does with
// data folders a newer version brings and with owned files a newer version did
// not change, how a check starts on Windows, and what a host app relies on
// (release notes on standard input, the JSON of `new` and `show`). Every
// command runs as a real process in temporary homes and libraries.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { planCheck, type CheckHost } from "../../_shared/lib/blueprint.ts";
import { readZip, writeZip } from "../../_shared/lib/zip.ts";
import {
  BLUEPRINT_TIMEOUT_MS, GREET_V1, json, listFiles, makeSandbox, read, SKILLS, writeBlueprint, writeFiles, type Sandbox,
} from "./helpers/blueprint-sandbox.ts";
import { runAsync } from "./helpers/fake-releases.ts";

const INSTALL = path.join(SKILLS, "_shared", "scripts", "install-content.ts");
const UPDATE_PACK = path.join(SKILLS, "_shared", "scripts", "update-pack.ts");
const GEN_MANIFEST = path.join(SKILLS, "_shared", "scripts", "gen-pack-manifest.ts");
const BLUEPRINT = path.join(SKILLS, "harness", "scripts", "blueprint.ts");
const PACK = "test-pack";

const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const GREET_V2 = `${GREET_V1}export const version = 2;\n`;
const GREET_V3 = `${GREET_V1}export const version = 3;\n`;

/** A seller's library (another NIRVANA_HOME in the same root) where the
 *  blueprint is written and released, and the pack content made from it. */
function seller(sb: Sandbox, opts: Parameters<typeof writeBlueprint>[2] = {}) {
  const s = sb.withHome("seller-home");
  const src = writeBlueprint(path.join(sb.root, "seller-src"), "greeter", opts);
  expect(s.blueprint("install", src).status).toBe(0);
  const lib = path.join(s.library, "greeter");
  return {
    s, lib,
    release(version: string, files: Record<string, string> = {}) {
      writeFiles(lib, files);
      const r = s.blueprint("release", "greeter", "--version", version, "--notes", `Release ${version}.`);
      expect(r.status, r.stderr).toBe(0);
    },
    /** The pack's starter-pack/ with the library copy of the blueprint, as a
     *  pack build would lay it down (never the seller's projects.json). */
    pack(name: string): string {
      const content = path.join(sb.root, "content", name, "starter-pack");
      fs.mkdirSync(path.join(content, "blueprints"), { recursive: true });
      fs.cpSync(lib, path.join(content, "blueprints", "greeter"), { recursive: true, filter: (p) => path.basename(p) !== "projects.json" });
      return content;
    },
  };
}

const installContent = (sb: Sandbox, content: string, version: string, ...flags: string[]) =>
  sb.run(sb.root, process.execPath, INSTALL, content, "--slug", PACK, "--version", version, "--no-index", ...flags);

const projectsOf = (sb: Sandbox) => {
  try { return JSON.parse(read(path.join(sb.library, "greeter"), "projects.json")).projects.map((p: { path: string; version: string }) => [path.basename(p.path), p.version]); }
  catch { return []; }
};

// A note written into the library's working copy after a release, as a comment of each kind of file.
const NOTE = "edited in the library after the release";
const COMMENT: Record<string, string> = { ".md": `\n<!-- ${NOTE} -->\n`, ".yaml": `\n# ${NOTE}\n`, ".yml": `\n# ${NOTE}\n`, ".ts": `\n// ${NOTE}\n`, ".js": `\n// ${NOTE}\n` };

/** Edit every text file of the working copy, never its releases. */
function editWorkingCopy(dir: string): string[] {
  const edited: string[] = [];
  for (const f of listFiles(dir)) {
    const note = COMMENT[path.extname(f)];
    if (!note || f.startsWith("releases/")) continue;
    fs.appendFileSync(path.join(dir, ...f.split("/")), note);
    edited.push(f);
  }
  return edited;
}

describe("a pack carries a blueprint", () => {
  const sb = makeSandbox("nrv-bp-pack-");
  afterAll(() => sb.dispose());
  const marker = path.join(sb.root, "CHECK-RAN");
  let sl: ReturnType<typeof seller>;
  const lib = () => path.join(sb.library, "greeter");

  test("install-content installs it into the library, nrv blueprint list shows it, and nothing of it runs", () => {
    sl = seller(sb, {
      manifest: { check: "bun scripts/mark.ts" },
      files: { "scripts/mark.ts": `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "ran\\n");\n` },
    });
    sl.release("1.0.0");
    const r = installContent(sb, sl.pack("v1"), "1.0.0");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("blueprints: 1 new");
    expect(json(sb.blueprint("list", "--json")).blueprints).toEqual([expect.objectContaining({ slug: "greeter", version: "1.0.0", projects: 0 })]);
    expect(fs.existsSync(path.join(lib(), "releases", "1.0.0.zip"))).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    const manifest = JSON.parse(read(sb.nirvanaHome, `.nirvana/packs/${PACK}.json`));
    expect(Object.keys(manifest.blueprints)).toEqual(["greeter"]);
  }, BLUEPRINT_TIMEOUT_MS);

  test("a project is born from it with --blueprint=<slug>, and registered", () => {
    const r = sb.init(path.join(sb.root, "p1"), "--blueprint=greeter");
    expect(r.status, r.stderr).toBe(0);
    expect(projectsOf(sb)).toEqual([["p1", "1.0.0"]]);
    expect(fs.existsSync(marker)).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);

  test("update-pack brings 1.0.1 from squads.sh and keeps the projects born from it", async () => {
    sl.release("1.0.1", { "scripts/greet.ts": GREET_V2 });
    const v2 = sl.pack("v2");
    const entries = listFiles(path.dirname(v2)).map((f) => ({ name: f, data: fs.readFileSync(path.join(path.dirname(v2), ...f.split("/"))), mode: 0o644 }));
    const zip = writeZip(entries);
    const store = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/pack-update") return Response.json({ url: `http://127.0.0.1:${store.port}/pack.zip`, version: "1.0.1" });
        if (url.pathname === "/pack.zip") return new Response(zip);
        return new Response("no", { status: 404 });
      },
    });
    try {
      const prov = path.join(sb.root, "PROVENANCE.json");
      fs.writeFileSync(prov, JSON.stringify({ edition: PACK, license_key: "NRV-TEST-KEY", version: "1.0.0" }));
      const u = await runAsync([process.execPath, UPDATE_PACK, PACK, "--no-index"], {
        cwd: sb.root, timeoutMs: BLUEPRINT_TIMEOUT_MS,
        env: { ...sb.env, NIRVANA_PROVENANCE: prov, NIRVANA_PACK_UPDATE_URL: `http://127.0.0.1:${store.port}/pack-update`, NIRVANA_VALIDATE_URL: "http://127.0.0.1:9/validate" },
      });
      expect(u.code, u.out).toBe(0);
      expect(u.out).toContain(`Pack '${PACK}' updated to 1.0.1`);
      expect(u.out).toContain("blueprints: 0 new · 1 updated");
    } finally { store.stop(true); }
    expect(json(sb.blueprint("list", "--json")).blueprints).toEqual([expect.objectContaining({ slug: "greeter", version: "1.0.1", projects: 1 })]);
    expect(projectsOf(sb)).toEqual([["p1", "1.0.0"]]);
    const p1 = path.join(sb.root, "p1");
    expect(json(sb.blueprint("status", p1, "--json")).status).toEqual(expect.objectContaining({ newer: true, latest: "1.0.1", changed: [] }));
    expect(sb.blueprint("update", p1).status).toBe(0);
    expect(read(p1, "scripts/greet.ts")).toBe(GREET_V2);
    expect(projectsOf(sb)).toEqual([["p1", "1.0.1"]]);
    expect(fs.existsSync(marker)).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);

  test("--keep-blueprints leaves the library's copy as it is; without it, the copy the person changed is backed up first", () => {
    sl.release("1.0.2", { "scripts/greet.ts": GREET_V3 });
    const v3 = sl.pack("v3");
    fs.appendFileSync(path.join(lib(), "README.md"), "My notes.\n");
    const kept = installContent(sb, v3, "1.0.2", "--keep-blueprints");
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    expect(kept.stdout).toContain("1 kept (local)");
    expect(json(sb.blueprint("list", "--json")).blueprints[0].version).toBe("1.0.1");
    expect(read(lib(), "README.md")).toContain("My notes.");

    const plain = installContent(sb, v3, "1.0.2");
    expect(plain.status, plain.stdout + plain.stderr).toBe(0);
    expect(plain.stdout).toContain("~ blueprints/greeter");
    expect(json(sb.blueprint("list", "--json")).blueprints[0]).toEqual(expect.objectContaining({ version: "1.0.2", projects: 1 }));
    expect(read(lib(), "README.md")).not.toContain("My notes.");
    const stamps = fs.readdirSync(path.join(sb.nirvanaHome, ".nirvana", "backups", "packs", PACK));
    expect(read(path.join(sb.nirvanaHome, ".nirvana", "backups", "packs", PACK, stamps[0], "blueprints", "greeter"), "README.md")).toContain("My notes.");
    expect(projectsOf(sb)).toEqual([["p1", "1.0.1"]]);
  }, BLUEPRINT_TIMEOUT_MS);

  test("gen-pack-manifest lists the pack's blueprints with their newest release", () => {
    const out = path.join(sb.root, "PACK-MANIFEST.json");
    const v3 = path.join(sb.root, "content", "v3", "starter-pack");
    const r = sb.run(sb.root, process.execPath, GEN_MANIFEST, v3, "--version", "9.9.9", "--out", out, "--now", "2026-12-12T00:00:00Z");
    expect(r.status, r.stderr).toBe(0);
    const m = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(m.blueprints).toEqual([{ slug: "greeter", version: "1.0.2" }]);
    expect(m.counts.blueprints).toBe(1);
    fs.writeFileSync(path.join(v3, "blueprints", "greeter", "projects.json"), '{"projects":[]}\n');
    expect(sb.run(sb.root, process.execPath, GEN_MANIFEST, v3, "--out", out).stderr).toContain("projects.json");
  }, BLUEPRINT_TIMEOUT_MS);

  test("a blueprint that fails its gate stops the whole overlay before anything is installed", () => {
    const other = sb.withHome("refused-home");
    const bad = sl.pack("bad");
    fs.writeFileSync(path.join(bad, "blueprints", "greeter", "docs", "keys.md"), "use ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");
    fs.mkdirSync(path.join(bad, "squads", "helper"), { recursive: true });
    fs.writeFileSync(path.join(bad, "squads", "helper", "squad.yaml"), "name: helper\n");
    const r = installContent(other, bad, "1.0.0");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refused by the blueprint gate: greeter");
    expect(fs.existsSync(path.join(other.library, "greeter"))).toBe(false);
    expect(fs.existsSync(path.join(other.nirvanaHome, "squads", "helper"))).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("a working copy edited after its release", () => {
  const sb = makeSandbox("nrv-bp-edited-");
  afterAll(() => sb.dispose());
  let sl: ReturnType<typeof seller>;
  const lib = () => path.join(sb.library, "greeter");
  const p = () => path.join(sb.root, "p");
  /** The project's files that carry an edit of the working copy. */
  const edited = (dir: string) => listFiles(dir).filter((f) => !f.startsWith(".nirvana/") && read(dir, f).includes(NOTE));

  test("the gate, show and init work, and the project receives the release, not the edits", () => {
    sl = seller(sb);
    sl.release("1.0.0");
    const v1 = sl.pack("v1");
    const changed = editWorkingCopy(path.join(v1, "blueprints", "greeter"));
    expect(changed).toEqual(expect.arrayContaining(["blueprint.yaml", "AGENTS.blueprint.md", "README.md", "scripts/greet.ts", "method/steps.md"]));
    const r = installContent(sb, v1, "1.0.0");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(lib(), "scripts/greet.ts")).toContain(NOTE);
    expect(sb.blueprint("validate", "greeter").status).toBe(0);
    expect(json(sb.blueprint("show", "greeter", "--json")).blueprint).toEqual(expect.objectContaining({ version: "1.0.0" }));

    expect(sb.init(p(), "--blueprint", "greeter").status).toBe(0);
    expect(edited(p())).toEqual([]);
    const release = new Map(readZip(fs.readFileSync(path.join(lib(), "releases", "1.0.0.zip"))).map((e) => [e.name, Buffer.from(e.data).toString("utf8")]));
    const origin = JSON.parse(read(p(), ".nirvana/project.yaml")).blueprint;
    for (const [f, h] of Object.entries(origin.owned)) {
      expect(h).toBe(sha(path.join(p(), f)));
      expect(read(p(), f)).toBe(release.get(f)!);
    }
    expect(read(p(), "README.md")).toBe(release.get("README.md")!);
    expect(json(sb.blueprint("status", p(), "--json")).status).toEqual(expect.objectContaining({ changed: [], missing: [], newer: false }));
  }, BLUEPRINT_TIMEOUT_MS);

  test("a newer pack, edited the same way, updates the project with its release only", () => {
    sl.release("1.0.1", { "scripts/greet.ts": GREET_V2, "method/steps.md": "# Steps\n\n1. Read the name.\n2. Greet.\n" });
    const v2 = sl.pack("v2");
    editWorkingCopy(path.join(v2, "blueprints", "greeter"));
    expect(installContent(sb, v2, "1.0.1").status).toBe(0);
    expect(json(sb.blueprint("status", p(), "--json")).status).toEqual(expect.objectContaining({ changed: [], newer: true, latest: "1.0.1" }));
    const dry = json(sb.blueprint("update", p(), "--dry-run", "--json")).update.actions.filter((a: { action: string }) => a.action !== "rules");
    expect(dry).toEqual([{ action: "replace", path: "method/steps.md" }, { action: "replace", path: "scripts/greet.ts" }]);
    expect(sb.blueprint("update", p()).status).toBe(0);
    expect(read(p(), "scripts/greet.ts")).toBe(GREET_V2);
    expect(edited(p())).toEqual([]);
    expect(json(sb.blueprint("status", p(), "--json")).status).toEqual(expect.objectContaining({ changed: [], newer: false, version: "1.0.1" }));
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("update, with what a newer version brings and what it leaves", () => {
  const sb = makeSandbox("nrv-bp-update-");
  afterAll(() => sb.dispose());
  const SETTINGS = `${JSON.stringify({ hooks: {} }, null, 2)}\n`;
  const owned = ["scripts/", "tests/", "method/", ".claude/"];
  let sl: ReturnType<typeof seller>;
  const p = () => path.join(sb.root, "p");
  const plan = () => json(sb.blueprint("update", p(), "--dry-run", "--json")).update.actions.filter((a: { action: string }) => a.action !== "rules");
  const denyRules = () => JSON.parse(read(p(), ".claude/settings.json")).permissions.deny as string[];

  test("an owned file the new version did not change is not listed, the person's edit to one included", () => {
    sl = seller(sb, {
      manifest: { files: { owned, seed: ["README.md", "docs/"], data: ["clients/"], exclude: [] } },
      files: { ".claude/settings.json": SETTINGS },
    });
    sl.release("1.0.0");
    expect(installContent(sb, sl.pack("v1"), "1.0.0").status).toBe(0);
    expect(sb.init(p(), "--blueprint", "greeter").status).toBe(0);
    expect(denyRules().some((r) => r.includes(".env"))).toBe(true);
    fs.writeFileSync(path.join(p(), "method", "steps.md"), "# My steps\n");
    sl.release("1.0.1", { "scripts/greet.ts": GREET_V2 });
    expect(installContent(sb, sl.pack("v2"), "1.0.1").status).toBe(0);
    expect(plan()).toEqual([{ action: "replace", path: "scripts/greet.ts" }]);
    const up = json(sb.blueprint("update", p(), "--json")).update;
    expect(up.actions.filter((a: { action: string }) => a.action !== "rules")).toEqual([{ action: "replace", path: "scripts/greet.ts" }]);
    const backup = up.backup as string;
    expect(fs.existsSync(path.join(backup, ".claude", "settings.json"))).toBe(false);
    expect(fs.existsSync(path.join(p(), "method", "steps.md.blueprint-new"))).toBe(false);
    expect(read(p(), "method/steps.md")).toBe("# My steps\n");
    expect(denyRules().some((r) => r.includes(".env"))).toBe(true);
    expect(json(sb.blueprint("status", p(), "--json")).status.changed).toEqual(["method/steps.md"]);
  }, BLUEPRINT_TIMEOUT_MS);

  test("an owned .claude/settings.json the new version changes is replaced, with the dotenv rules merged again", () => {
    sl.release("1.0.2", { ".claude/settings.json": `${JSON.stringify({ hooks: {}, env: { GREETER: "1" } }, null, 2)}\n` });
    expect(installContent(sb, sl.pack("v3"), "1.0.2").status).toBe(0);
    expect(plan()).toEqual([{ action: "replace", path: ".claude/settings.json" }]);
    expect(sb.blueprint("update", p()).status).toBe(0);
    expect(JSON.parse(read(p(), ".claude/settings.json")).env).toEqual({ GREETER: "1" });
    expect(denyRules().some((r) => r.includes(".env"))).toBe(true);
    expect(json(sb.blueprint("status", p(), "--json")).status.changed).toEqual(["method/steps.md"]);
  }, BLUEPRINT_TIMEOUT_MS);

  test("a data folder new in a version is made empty; one the person removed stays removed, and no seed file is added", () => {
    fs.rmSync(path.join(p(), "clients"), { recursive: true });
    const yaml = read(sl.lib, "blueprint.yaml").replace(/^ {2}data:\n {4}- clients\/?$/m, "  data:\n    - clients/\n    - inputs/");
    expect(yaml).toContain("- inputs/");
    fs.writeFileSync(path.join(sl.lib, "blueprint.yaml"), yaml);
    sl.release("1.1.0", { "docs/new.md": "# New\n" });
    expect(installContent(sb, sl.pack("v4"), "1.1.0").status).toBe(0);
    expect(plan()).toEqual([{ action: "data", path: "inputs" }]);
    const up = sb.blueprint("update", p());
    expect(up.status).toBe(0);
    expect(up.stdout).toContain("made      inputs/");
    expect(fs.readdirSync(path.join(p(), "inputs"))).toEqual([]);
    expect(fs.existsSync(path.join(p(), "clients"))).toBe(false);
    expect(fs.existsSync(path.join(p(), "docs", "new.md"))).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("a check on Windows", () => {
  const win = (files: string[], launchers: Record<string, { program: string; args: string[] }> = {}): CheckHost => ({
    platform: "win32",
    pathValue: "C:\\Tools;C:\\Program Files\\nodejs",
    isFile: (p) => files.includes(p),
    readLauncher: (f) => launchers[f] ?? null,
  });

  test("an .exe starts as it is, by its full path", () => {
    expect(planCheck("bun test", "C:\\work\\p", win(["C:\\Tools\\bun.exe"]))).toEqual({ program: "C:\\Tools\\bun.exe", args: ["test"] });
  });

  test("a launcher whose program can be read starts that program, never cmd.exe", () => {
    const host = win(["C:\\Program Files\\nodejs\\npm.cmd"], {
      "C:\\Program Files\\nodejs\\npm.cmd": { program: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js"] },
    });
    expect(planCheck("npm test", "C:\\work\\p", host)).toEqual({
      program: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", "test"],
    });
  });

  test("any other batch file is refused with the reason, also when it is the project's own", () => {
    const own = planCheck("scripts\\check.bat --all", "C:\\work\\p", win(["C:\\work\\p\\scripts\\check.bat"]));
    expect(own).toEqual({ refused: expect.stringContaining("check.bat, a Windows batch file") });
    expect((own as { refused: string }).refused).toContain("never runs through a shell");
    expect(planCheck("tool", "C:\\work\\p", win(["C:\\Tools\\tool.cmd"]))).toEqual({ refused: expect.stringContaining("tool.cmd") });
  });

  test("a program not found is left to the spawn, and elsewhere the command is used as split", () => {
    expect(planCheck("nope --x", "C:\\work\\p", win([]))).toEqual({ program: "nope", args: ["--x"] });
    expect(planCheck('bun test "a b.test.ts"', "/work/p", { ...win([]), platform: "darwin" })).toEqual({ program: "bun", args: ["test", "a b.test.ts"] });
  });
});

describe("what a host app relies on", () => {
  const sb = makeSandbox("nrv-bp-host-");
  afterAll(() => sb.dispose());
  const lib = () => path.join(sb.library, "greeter");
  /** `nrv blueprint release greeter <args>` with `input` on standard input. */
  const release = (input: string | Buffer, ...args: string[]) => {
    const r = spawnSync(process.execPath, [BLUEPRINT, "release", "greeter", ...args], { cwd: sb.root, env: sb.env, input, encoding: "utf8", timeout: BLUEPRINT_TIMEOUT_MS });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const versions = () => JSON.parse(read(lib(), "versions.json")).versions.map((v: { version: string; notes: string }) => [v.version, v.notes]);

  test("new --from --json keeps its shape: created with slug, folder, from, owned, seed, data, exclude and left_out", () => {
    const src = path.join(sb.root, "source");
    writeFiles(src, { "scripts/greet.ts": GREET_V1, "README.md": "# Greeter\n", "clients/.keep": "" });
    const r = sb.blueprint("new", "greeter", "--from", src, "--json");
    expect(r.status, r.stderr).toBe(0);
    const out = json(r);
    expect(Object.keys(out).sort()).toEqual(["created", "ok"]);
    expect(Object.keys(out.created).sort()).toEqual(["data", "exclude", "folder", "from", "left_out", "owned", "seed", "slug"]);
    expect(out.created).toEqual(expect.objectContaining({ slug: "greeter", folder: lib(), from: src, owned: ["scripts/"], seed: ["README.md"], data: ["clients/"] }));
    expect(Array.isArray(out.created.exclude) && Array.isArray(out.created.left_out)).toBe(true);
  }, BLUEPRINT_TIMEOUT_MS);

  test("--notes - reads the notes from standard input, UTF-8 and trimmed; --notes \"<text>\" still works", () => {
    const piped = release("\uFEFF  Versão com acentuação: ação, coração.\r\nSegunda linha.\n\n", "--version", "1.0.0", "--notes", "-");
    expect(piped.status, piped.stderr).toBe(0);
    expect(versions()).toEqual([["1.0.0", "Versão com acentuação: ação, coração.\nSegunda linha."]]);
    expect(read(lib(), "CHANGELOG.md")).toContain("## 1.0.0");
    expect(read(lib(), "CHANGELOG.md")).toContain("Versão com acentuação: ação, coração.\nSegunda linha.\n");
    const inline = release("ignored\n", "--version", "1.0.1", "--notes", "Notes on the command line.");
    expect(inline.status, inline.stderr).toBe(0);
    expect(versions()[1]).toEqual(["1.0.1", "Notes on the command line."]);
    expect(release("Equals form.\n", "--version", "1.0.2", "--notes=-").status).toBe(0);
    expect(versions()[2]).toEqual(["1.0.2", "Equals form."]);
  }, BLUEPRINT_TIMEOUT_MS);

  test("--notes - refuses empty notes, more than 8 KiB and bytes that are not UTF-8, and releases nothing", () => {
    const before = versions();
    for (const [input, says] of [
      [" \n\t\n", "empty"],
      ["x".repeat(8 * 1024 + 1), "the limit is 8192"],
      [Buffer.from([0x56, 0x65, 0x72, 0xff, 0xfe, 0x0a]), "not UTF-8"],
    ] as Array<[string | Buffer, string]>) {
      const r = release(input, "--version", "2.0.0", "--notes", "-");
      expect(r.status).toBe(4);
      expect(r.stderr).toContain(says);
    }
    expect(versions()).toEqual(before);
    expect(fs.existsSync(path.join(lib(), "releases", "2.0.0.zip"))).toBe(false);
    expect(read(lib(), "blueprint.yaml")).toMatch(/^version: 1\.0\.2/m);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("what an update leaves beside a changed file", () => {
  const sb = makeSandbox("nrv-bp-leftover-");
  afterAll(() => sb.dispose());

  test("new --from leaves every *.blueprint-new out, saying why, and validate warns about one without refusing", () => {
    // A project after an update: the person's files, each with the new version beside it.
    const src = path.join(sb.root, "updated-project");
    writeFiles(src, {
      "scripts/check.sh": "#!/bin/sh\necho mine\n",
      "scripts/check.sh.blueprint-new": "#!/bin/sh\necho theirs\n",
      "README.md": "# Mine\n",
      "README.md.blueprint-new": "# Theirs\n",
    });
    fs.chmodSync(path.join(src, "scripts", "check.sh.blueprint-new"), 0o755);
    const r = sb.blueprint("new", "made-from-it", "--from", src, "--json");
    expect(r.status, r.stderr).toBe(0);
    const created = json(r).created;
    const why = "a new version an update left beside a changed file";
    expect(created.left_out).toEqual(expect.arrayContaining([
      { path: "README.md.blueprint-new", reason: why },
      { path: "scripts/check.sh.blueprint-new", reason: why },
    ]));
    const lib = path.join(sb.library, "made-from-it");
    expect(fs.existsSync(path.join(lib, "scripts", "check.sh"))).toBe(true);
    expect(fs.existsSync(path.join(lib, "scripts", "check.sh.blueprint-new"))).toBe(false);
    expect(fs.existsSync(path.join(lib, "README.md.blueprint-new"))).toBe(false);
    const clean = json(sb.blueprint("validate", "made-from-it", "--json"));
    expect(clean.scripts).not.toContain("scripts/check.sh.blueprint-new");
    expect(clean.warnings.map((w: { rule: string }) => w.rule)).not.toContain("update-leftover");

    // One put in by hand: a warning that names it, never a refusal.
    fs.copyFileSync(path.join(src, "scripts", "check.sh.blueprint-new"), path.join(lib, "scripts", "check.sh.blueprint-new"));
    const v = sb.blueprint("validate", "made-from-it", "--json");
    expect(v.status, v.stderr).toBe(0);
    const out = json(v);
    expect(out.errors).toEqual([]);
    expect(out.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "update-leftover", file: "scripts/check.sh.blueprint-new", message: expect.stringContaining("Merge what you want into scripts/check.sh") }),
    ]));
    expect(sb.blueprint("validate", "made-from-it").stdout).toContain("scripts/check.sh.blueprint-new is a new version an update left beside a changed file");
  }, BLUEPRINT_TIMEOUT_MS);
});
