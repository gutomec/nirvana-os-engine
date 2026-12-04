// library-authoring.test.ts — 0.19.10: making a library entry, and reading one.
//
// `nrv scaffold` writes a squad or a business the admission gate accepts, in the
// project's library or the computer's. `nrv schema` prints a manifest's JSON
// Schema. Glance's business detail carries the README and the file list, and a
// mind-clone's documents can be read one at a time instead of all at once.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as YAML from "yaml";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const SCAFFOLD = path.join(SKILLS, "_shared", "scripts", "scaffold.ts");
const SCHEMA = path.join(SKILLS, "_shared", "scripts", "schema.ts");
const LOADER = path.join(SKILLS, "harness", "lib", "glance", "data-loader.ts");

const root = makeTempRoot("nrv-library-authoring-");
afterAll(() => removeDir(root));
const home = path.join(root, "home");
const project = path.join(root, "project");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "{}\n", "utf8");

function env(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR|DNA_LIBRARY)/.test(key)) continue;
    out[key] = value;
  }
  return {
    ...out, HOME: home, USERPROFILE: home, NIRVANA_HOME: home,
    SQUADS_DIR: path.join(home, "squads"), BUSINESSES_DIR: path.join(home, "businesses"),
    NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1",
    HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_STATE_DB: path.join(root, "state.db"),
    ...extra,
  };
}
const run = (script: string, args: string[], cwd = project) =>
  spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env: env(), timeout: 120_000 });

describe("nrv scaffold", () => {
  test("a squad lands in the project's library and passes the admission gate", () => {
    const r = run(SCAFFOLD, ["squad", "month-close", "--description", "Closes the books every month with a summary for the owner.", "--project", "--json"]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    expect(out).toMatchObject({ ok: true, kind: "squad", slug: "month-close", scope: "project", gate: { errors: 0 } });
    expect(fs.realpathSync(out.path)).toBe(fs.realpathSync(path.join(project, ".nirvana", "squads", "month-close")));
    expect(out.files).toEqual(expect.arrayContaining(["squad.yaml", "README.md", ".nirvana-surface.json"]));
    const again = run(SCAFFOLD, ["squad", "month-close", "--description", "Closes the books every month with a summary for the owner.", "--project"]);
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("already exists");
  }, 130_000);

  test("a business from its template, in the computer's library with --global", () => {
    const r = run(SCAFFOLD, ["business", "launch-studio", "--description", "A small studio that writes and designs launch pages.", "--global", "--json"]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    expect(out).toMatchObject({ ok: true, kind: "business", scope: "global", gate: { errors: 0 } });
    expect(out.path).toBe(path.join(home, "businesses", "launch-studio"));
    expect(out.files).toEqual(expect.arrayContaining(["business.yaml", "org-chart.yaml", "employees/ceo.md"]));
  }, 130_000);

  test("an app passes the description in the environment, never on a command line", () => {
    const r = spawnSync(process.execPath, [SCAFFOLD, "squad", "quote-desk", "--project", "--json"], {
      cwd: project, encoding: "utf8", timeout: 120_000,
      env: { ...env(), NIRVANA_SCAFFOLD_DESCRIPTION: "Answers quote requests with a priced proposal & a follow-up \"note\"." },
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    const manifest = YAML.parse(fs.readFileSync(path.join(out.path, "squad.yaml"), "utf8"));
    const wanted = 'Answers quote requests with a priced proposal & a follow-up "note".';
    expect(manifest.description).toBe(wanted);
    // The template's guidance comment stays a comment, out of the capability's description.
    expect(manifest.capabilities[0].description).toBe(wanted);
  }, 130_000);

  test("a mind-clone is refused with the way to make one, and a bad slug or a thin description is refused", () => {
    const clone = run(SCAFFOLD, ["mind-clone", "ada-lovelace", "--description", "Analytical writing in the voice of Ada."]);
    expect(clone.status).toBe(4);
    expect(clone.stderr).toContain("source material");
    expect(run(SCAFFOLD, ["squad", "Bad_Slug", "--description", "Long enough description for the check."]).status).toBe(4);
    expect(run(SCAFFOLD, ["squad", "short-one", "--description", "too short"]).status).toBe(4);
  });
});

describe("nrv schema", () => {
  test("prints a manifest's JSON Schema, or where it is", () => {
    const r = run(SCHEMA, ["squad"]);
    expect(r.status).toBe(0);
    const schema = JSON.parse(r.stdout);
    expect(schema.$schema ?? schema.$id ?? schema.type).toBeTruthy();
    const where = run(SCHEMA, ["mind-clone", "--path"]);
    expect(where.stdout.trim()).toBe(path.join(SKILLS, "_shared", "schemas", "mind-clone.schema.json"));
    expect(run(SCHEMA, ["nothing"]).status).toBe(4);
  });
});

describe("Glance library detail", () => {
  const clone = path.join(project, ".nirvana", "mind-clones", "ada-lovelace");
  fs.mkdirSync(path.join(clone, "agent"), { recursive: true });
  fs.mkdirSync(path.join(clone, "playbooks"), { recursive: true });
  fs.writeFileSync(path.join(clone, "MANIFEST.yaml"), "name: ada-lovelace\n", "utf8");
  fs.writeFileSync(path.join(clone, "agent", "AGENT.md"), "---\ndescription: Analytical writing.\n---\n\n# Ada\n", "utf8");
  fs.writeFileSync(path.join(clone, "playbooks", "notes.md"), "# Notes\n\nThe engine weaves algebraic patterns.\n", "utf8");
  fs.writeFileSync(path.join(project, ".nirvana", "secret.md"), "not the clone's\n", "utf8");
  const business = path.join(project, ".nirvana", "businesses", "studio");
  fs.mkdirSync(path.join(business, "employees"), { recursive: true });
  fs.writeFileSync(path.join(business, "business.yaml"), "name: studio\n", "utf8");
  fs.writeFileSync(path.join(business, "README.md"), `# Studio\n\n${"A long line of the studio's own README. ".repeat(300)}\nThe end.\n`, "utf8");
  fs.writeFileSync(path.join(business, "employees", "ceo.md"), "---\nrole: CEO\n---\n", "utf8");
  fs.writeFileSync(path.join(business, ".hidden"), "x", "utf8");

  const read = (expression: string) => {
    const r = spawnSync(process.execPath, ["-e", `const m = await import(${JSON.stringify(LOADER)}); console.log(JSON.stringify(${expression}));`], {
      cwd: project, encoding: "utf8", env: env({ NIRVANA_SCOPE: "project" }),
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout.trim().split("\n").pop()!);
  };

  test("a business carries its whole README and its files", () => {
    const detail = read(`m.getBusinessDetail("studio")`);
    expect(detail.readme).toContain("The end.");
    expect(detail.files.map((f: { path: string }) => f.path)).toEqual(["business.yaml", "employees/ceo.md", "README.md"]);
    expect(detail.files[1].bytes).toBeGreaterThan(0);
  });

  test("a mind-clone lists its documents without their contents, and serves one at a time, only from its tree", () => {
    const list = read(`m.getMindClone("_root", "ada-lovelace", undefined, { contents: false })`);
    const notes = list.files.find((f: { path: string }) => f.path === "playbooks/notes.md");
    expect(notes).toBeTruthy();
    expect(notes.content).toBeUndefined();
    expect(list.content).toContain("# Ada");
    const full = read(`m.getMindClone("_root", "ada-lovelace")`);
    expect(full.files.find((f: { path: string }) => f.path === "playbooks/notes.md").content).toContain("algebraic");
    const one = read(`m.getMindCloneFile("_root", "ada-lovelace", "playbooks/notes.md")`);
    expect(one).toMatchObject({ path: "playbooks/notes.md", language: "markdown", truncated: false });
    expect(one.content).toContain("algebraic");
    expect(read(`m.getMindCloneFile("_root", "ada-lovelace", "../../secret.md")`)).toBeNull();
    expect(read(`m.getMindCloneFile("_root", "ada-lovelace", "missing.md")`)).toBeNull();
  });
});
