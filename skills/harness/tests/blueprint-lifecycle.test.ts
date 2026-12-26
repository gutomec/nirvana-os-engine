// blueprint-lifecycle.test.ts — a blueprint's whole life, through the commands
// a person types: made from a project, validated, released, projects born from
// it, a new version brought to them, exported, installed in another library,
// removed. The tests run in order and share one sandbox.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  BLUEPRINT_TIMEOUT_MS, count, GREET_TEST, GREET_V1, json, listFiles, makeSandbox, read, RULE, snapshot, writeFiles,
} from "./helpers/blueprint-sandbox.ts";
import { zipIsSound, zipNames } from "./helpers/zip-oracle.ts";

const sb = makeSandbox("nrv-blueprint-life-");
afterAll(() => sb.dispose());

const lib = () => path.join(sb.library, "greeter");
const project = (name: string) => path.join(sb.root, name);
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const origin = (dir: string) => JSON.parse(read(dir, ".nirvana/project.yaml")).blueprint;

const STEPS_V1 = "# Steps\n\n1. Read the name.\n";
const STEPS_V2 = "# Steps\n\n1. Read the name.\n2. Greet.\n";
const GREET_V2 = `${GREET_V1}export const version = 2;\n`;
const MINE = `// my own greeting\n${GREET_V1}`;

describe("a blueprint from a project, to the projects born from it", () => {
  test("new --from proposes the four classes and copies nothing from exclude, data or .nirvana/", () => {
    const src = project("source");
    expect(sb.init(src).status).toBe(0);
    writeFiles(src, {
      "scripts/greet.ts": GREET_V1, "tests/greet.test.ts": GREET_TEST,
      "method/steps.md": STEPS_V1, "method/old.md": "# Old notes\n", "docs/guide.md": "# Guide\n",
      "clients/acme/notes.md": "Acme's private notes\n", "outputs/run-1/report.md": "a delivery\n",
      ".env": "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n",
      ".nirvana/state.db": "sqlite", ".nirvana/file-history/a.json": "{}", ".nirvana/logs/run.log": "log\n",
      // nrv init makes only AGENTS.md; a CLAUDE.md and a GEMINI.md of the project's own stay out as well.
      "CLAUDE.md": "# Mine\n", "GEMINI.md": "# Mine\n",
    });
    fs.writeFileSync(path.join(src, "AGENTS.md"), `# Greeter project\n\n${RULE}\n\n${read(src, "AGENTS.md")}`);

    const r = sb.blueprint("new", "greeter", "--from", src, "--json");
    expect(r.status).toBe(0);
    const created = json(r).created;
    expect(created.owned).toEqual(["method/", "scripts/", "tests/"]);
    expect(created.data).toEqual(["clients/"]);
    expect(created.seed).toEqual(expect.arrayContaining(["README.md", "docs/"]));
    expect(created.left_out.map((l: { path: string }) => l.path)).toEqual(expect.arrayContaining([".env", "AGENTS.md", "CLAUDE.md", "GEMINI.md"]));

    const files = listFiles(lib());
    expect(files.filter((f) => f.startsWith("clients/") || f.startsWith("outputs/") || f.startsWith(".nirvana/") || f === ".env")).toEqual([]);
    expect(files).toEqual(expect.arrayContaining(["blueprint.yaml", "AGENTS.blueprint.md", "CHANGELOG.md", "scripts/greet.ts", "tests/greet.test.ts", "method/steps.md", "docs/guide.md"]));
    const rules = read(lib(), "AGENTS.blueprint.md");
    expect(rules).toContain(RULE);
    expect(rules).not.toContain("nirvana-os:");

    // What the person checks before the first release: the program and the check.
    const yaml = read(lib(), "blueprint.yaml").replace(/^  programs: \[\]/m, "  programs: [bun]").replace(/^# check: bun test/m, "check: bun test");
    fs.writeFileSync(path.join(lib(), "blueprint.yaml"), yaml);
    const v = sb.blueprint("validate", "greeter", "--json");
    expect(v.status).toBe(0);
    expect(json(v).errors).toEqual([]);
  }, BLUEPRINT_TIMEOUT_MS);

  test("release closes 1.0.0 and refuses 1.0.0 again or 0.9.0 after it", () => {
    const r = sb.blueprint("release", "greeter", "--version", "1.0.0", "--notes", "Greets by name.", "--json");
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(lib(), "releases", "1.0.0.zip"))).toBe(true);
    const versions = JSON.parse(read(lib(), "versions.json"));
    expect(versions.versions.map((v: { version: string }) => v.version)).toEqual(["1.0.0"]);
    expect(Object.keys(versions.versions[0].owned).sort()).toEqual(["method/old.md", "method/steps.md", "scripts/greet.ts", "tests/greet.test.ts"]);
    expect(read(lib(), "blueprint.yaml")).toMatch(/^version: 1\.0\.0/m);
    expect(read(lib(), "CHANGELOG.md")).toContain("## 1.0.0");

    for (const again of ["1.0.0", "0.9.0"]) {
      const refused = sb.blueprint("release", "greeter", "--version", again, "--notes", "again");
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(`${again} is not greater than 1.0.0`);
    }
    expect(sb.blueprint("release", "greeter", "--version", "1.0", "--notes", "x").stderr).toContain("not a version");
  }, BLUEPRINT_TIMEOUT_MS);

  test("init --blueprint makes a project whose check passes, with the origin and the hashes in project.yaml", () => {
    const p1 = project("p1");
    const r = sb.init(p1, "--blueprint", "greeter");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("blueprint greeter 1.0.0");
    const o = origin(p1);
    expect(o.slug).toBe("greeter");
    expect(o.version).toBe("1.0.0");
    expect(Object.keys(o.owned).sort()).toEqual(["method/old.md", "method/steps.md", "scripts/greet.ts", "tests/greet.test.ts"]);
    for (const [f, h] of Object.entries(o.owned)) expect(h).toBe(sha(path.join(p1, f)));
    expect(read(p1, "docs/guide.md")).toBe("# Guide\n");
    expect(fs.readdirSync(path.join(p1, "clients"))).toEqual([]);
    expect(fs.existsSync(path.join(p1, "outputs"))).toBe(false);
    for (const f of ["CLAUDE.md", "GEMINI.md"]) expect(fs.existsSync(path.join(p1, f))).toBe(false);
    for (const f of ["AGENTS.md"]) {
      const text = read(p1, f);
      expect(count(text, "<!-- nirvana-os:on-demand-contract:v4 -->")).toBe(1);
      expect(count(text, "<!-- nirvana-os:blueprint:v1 -->")).toBe(1);
      expect(count(text, "<!-- /nirvana-os:blueprint -->")).toBe(1);
      expect(text).toContain(RULE);
      expect(text.indexOf("on-demand-contract:v4")).toBeLessThan(text.indexOf("nirvana-os:blueprint:v1"));
      expect(text).toContain("<!-- blueprint greeter 1.0.0:");
    }
    const check = sb.blueprint("check", p1, "--json");
    expect(check.status).toBe(0);
    expect(json(check).check.exit_code).toBe(0);
  }, BLUEPRINT_TIMEOUT_MS);

  test("list, show and status name the version and the projects", () => {
    const p1 = fs.realpathSync(project("p1"));
    const list = json(sb.blueprint("list", "--json")).blueprints;
    expect(list).toEqual([expect.objectContaining({ slug: "greeter", version: "1.0.0", projects: 1 })]);
    expect(sb.blueprint("list").stdout).toMatch(/greeter\s+1\.0\.0\s+1 project/);
    const show = json(sb.blueprint("show", "greeter", "--json")).blueprint;
    expect(show.version).toBe("1.0.0");
    expect(show.folder).toBe(lib());
    expect(sb.blueprint("show", "greeter").stdout).toContain(`folder: ${lib()}`);
    expect(show.projects).toEqual([{ path: p1, version: "1.0.0" }]);
    expect(show.scripts).toEqual(expect.arrayContaining(["scripts/greet.ts"]));
    expect(show.versions.map((v: { version: string }) => v.version)).toEqual(["1.0.0"]);
    expect(sb.blueprint("show", "greeter").stdout).toContain(p1);
    const status = json(sb.blueprint("status", p1, "--json")).status;
    expect(status).toEqual(expect.objectContaining({ blueprint: "greeter", version: "1.0.0", newer: false, changed: [], in_library: true }));
  }, BLUEPRINT_TIMEOUT_MS);

  test("1.0.1: the untouched file is replaced, the edited one stays beside its new version, the dropped one leaves only if untouched", () => {
    const p1 = project("p1");
    const p2 = project("p2");
    expect(sb.init(p2, "--blueprint", "greeter").status).toBe(0);
    // The person's work: p1 edits the script and its own seed and data; p2 edits the file 1.0.1 drops.
    fs.writeFileSync(path.join(p1, "scripts", "greet.ts"), MINE);
    writeFiles(p1, { "clients/acme.md": "Acme\n", "docs/guide.md": "# My guide\n" });
    fs.writeFileSync(path.join(p2, "method", "old.md"), "# Old notes, kept by me\n");
    const seedAndData = { readme: read(p1, "README.md"), guide: read(p1, "docs/guide.md"), acme: read(p1, "clients/acme.md") };

    writeFiles(lib(), { "method/steps.md": STEPS_V2, "scripts/greet.ts": GREET_V2 });
    fs.rmSync(path.join(lib(), "method", "old.md"));
    expect(sb.blueprint("release", "greeter", "--version", "1.0.1", "--notes", "A second step; greet says its version; old notes go.").status).toBe(0);

    const before = json(sb.blueprint("status", p1, "--json")).status;
    expect(before).toEqual(expect.objectContaining({ newer: true, latest: "1.0.1", changed: ["scripts/greet.ts"] }));

    // --dry-run lists and changes nothing.
    const picture = snapshot(p1);
    const dry = sb.blueprint("update", p1, "--dry-run", "--json");
    expect(dry.status).toBe(0);
    expect(json(dry).update.actions).toEqual(expect.arrayContaining([
      { action: "replace", path: "method/steps.md" },
      { action: "beside", path: "scripts/greet.ts", beside: "scripts/greet.ts.blueprint-new" },
      { action: "remove", path: "method/old.md" },
    ]));
    expect(snapshot(p1)).toEqual(picture);

    const up = sb.blueprint("update", p1);
    expect(up.status).toBe(0);
    expect(up.stdout).toContain("scripts/greet.ts.blueprint-new");
    expect(read(p1, "method/steps.md")).toBe(STEPS_V2);
    expect(read(p1, "scripts/greet.ts")).toBe(MINE);
    expect(read(p1, "scripts/greet.ts.blueprint-new")).toBe(GREET_V2);
    expect(fs.existsSync(path.join(p1, "method", "old.md"))).toBe(false);
    expect({ readme: read(p1, "README.md"), guide: read(p1, "docs/guide.md"), acme: read(p1, "clients/acme.md") }).toEqual(seedAndData);
    const backups = fs.readdirSync(path.join(p1, ".nirvana", "blueprint-backups"));
    expect(backups.length).toBe(1);
    const backup = path.join(p1, ".nirvana", "blueprint-backups", backups[0]);
    expect(read(backup, "method/steps.md")).toBe(STEPS_V1);
    expect(read(backup, "method/old.md")).toBe("# Old notes\n");
    expect(fs.existsSync(path.join(backup, "AGENTS.md"))).toBe(true);
    expect(JSON.parse(read(backup, ".nirvana/project.yaml")).blueprint.version).toBe("1.0.0");
    const o = origin(p1);
    expect(o.version).toBe("1.0.1");
    expect(Object.keys(o.owned).sort()).toEqual(["method/steps.md", "scripts/greet.ts", "tests/greet.test.ts"]);
    expect(o.owned["method/steps.md"]).toBe(sha(path.join(p1, "method", "steps.md")));
    const agents = read(p1, "AGENTS.md");
    expect(count(agents, "<!-- nirvana-os:blueprint:v1 -->")).toBe(1);
    expect(agents).toContain("<!-- blueprint greeter 1.0.1:");
    expect(sb.blueprint("check", p1).status).toBe(0);

    // p2 changed the dropped file: it stays, as the project's own.
    const up2 = json(sb.blueprint("update", p2, "--json")).update;
    expect(up2.actions).toEqual(expect.arrayContaining([{ action: "keep", path: "method/old.md" }, { action: "replace", path: "scripts/greet.ts" }]));
    expect(read(p2, "method/old.md")).toBe("# Old notes, kept by me\n");
    expect(read(p2, "scripts/greet.ts")).toBe(GREET_V2);

    // Nothing left to do.
    expect(sb.blueprint("update", p1).stdout).toContain("already at greeter 1.0.1");
  }, BLUEPRINT_TIMEOUT_MS);

  test("init --blueprint greeter@1.0.0 after 1.0.1 still makes 1.0.0's files", () => {
    const p0 = project("p0");
    expect(sb.init(p0, "--blueprint", "greeter@1.0.0").status).toBe(0);
    expect(read(p0, "method/steps.md")).toBe(STEPS_V1);
    expect(read(p0, "method/old.md")).toBe("# Old notes\n");
    expect(read(p0, "scripts/greet.ts")).toBe(GREET_V1);
    expect(origin(p0).version).toBe("1.0.0");
    expect(read(p0, "AGENTS.md")).toContain("<!-- blueprint greeter 1.0.0:");
  }, BLUEPRINT_TIMEOUT_MS);

  test("the export zip, installed in another library, makes a project that passes its check", () => {
    const zip = path.join(sb.root, "out", "greeter.zip");
    const r = sb.blueprint("export", "greeter", "--out", zip, "--json");
    expect(r.status).toBe(0);
    expect(json(r).exported.version).toBe("1.0.1");
    expect(zipIsSound(zip)).toBe(true);
    expect(zipNames(zip)).toEqual(expect.arrayContaining(["greeter/blueprint.yaml", "greeter/versions.json", "greeter/releases/1.0.0.zip", "greeter/releases/1.0.1.zip"]));
    expect(zipNames(zip).some((n) => n.includes("projects.json"))).toBe(false);

    const other = sb.withHome("other-home");
    const installed = other.blueprint("install", zip, "--json");
    expect(installed.status).toBe(0);
    expect(json(installed).installed).toEqual(expect.objectContaining({ blueprint: "greeter", version: "1.0.1" }));
    expect(json(other.blueprint("list", "--json")).blueprints).toEqual([expect.objectContaining({ slug: "greeter", version: "1.0.1", projects: 0 })]);
    const p3 = project("p3");
    expect(other.init(p3, "--blueprint", "greeter").status).toBe(0);
    expect(other.blueprint("check", p3).status).toBe(0);
    expect(other.init(project("p3-old"), "--blueprint", "greeter@1.0.0").status).toBe(0);
    expect(read(project("p3-old"), "method/old.md")).toBe("# Old notes\n");
    // Installing it again needs --force, which keeps the list of its projects.
    expect(other.blueprint("install", zip).stderr).toContain("--force");
    expect(other.blueprint("install", zip, "--force").status).toBe(0);
    expect(json(other.blueprint("list", "--json")).blueprints[0].projects).toBe(2);
  }, BLUEPRINT_TIMEOUT_MS);

  test("a project whose folder is gone leaves the registry; after remove, the projects still pass their own check", () => {
    fs.rmSync(project("p2"), { recursive: true, force: true });
    expect(json(sb.blueprint("list", "--json")).blueprints[0].projects).toBe(2);
    expect(JSON.parse(read(lib(), "projects.json")).projects.map((p: { path: string }) => path.basename(p.path)).sort()).toEqual(["p0", "p1"]);

    const r = sb.blueprint("remove", "greeter", "--json");
    expect(r.status).toBe(0);
    expect(json(r).removed).toEqual({ slug: "greeter", projects: 2 });
    expect(fs.existsSync(lib())).toBe(false);
    expect(json(sb.blueprint("list", "--json")).blueprints).toEqual([]);
    const p1 = project("p1");
    expect(json(sb.blueprint("status", p1, "--json")).status.in_library).toBe(false);
    expect(sb.run(p1, process.execPath, "test").status).toBe(0);
    expect(sb.blueprint("check", p1).status).toBe(0);
    expect(sb.blueprint("update", p1).stderr).toContain('there is no blueprint "greeter" in the library');
  }, BLUEPRINT_TIMEOUT_MS);
});
