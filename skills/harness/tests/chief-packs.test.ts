// chief-packs.test.ts — chiefs of staff that travel inside a pack.
//
// A pack carries `starter-pack/chiefs-of-staff/<slug>/` beside its squads,
// businesses, mind-clones and blueprints. install-content checks each one and
// installs it; an update changes it and keeps a copy the person edited; the
// uninstall removes it and leaves another pack's. A chief with a secret, a
// program or a wrong name stops the whole install. Real processes in temporary
// homes.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { chiefText, validateChief } from "../../_shared/lib/chief.ts";
import { writeZip } from "../../_shared/lib/zip.ts";
import { listFiles, makeSandbox, read, SKILLS, writeBlueprint, writeFiles, type Sandbox } from "./helpers/blueprint-sandbox.ts";
import { runAsync } from "./helpers/fake-releases.ts";

const script = (name: string) => path.join(SKILLS, "_shared", "scripts", `${name}.ts`);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const chief = (version = "1.0.0", soul = "Você é Aurora, e fala pouco.", over: Record<string, string> = {}) => ({
  "chief.yaml": `schema_version: nirvana.chief/v1\nslug: aurora\nname: Aurora\nversion: ${version}\ndescription: Cuida de lançamentos com calma.\n`,
  "SOUL.md": `${soul}\n`,
  "BRIEF.md": "Escreva o brief em tópicos.\n",
  ...over,
});
/** A pack's starter-pack with the chief, a squad and whatever else is given. */
function pack(sb: Sandbox, name: string, files: Record<string, string>): string {
  const content = path.join(sb.root, "content", name, "starter-pack");
  writeFiles(path.join(content, "chiefs-of-staff", "aurora"), files);
  fs.writeFileSync(path.join(content, "chiefs-of-staff", "aurora", "avatar.png"), PNG);
  writeFiles(path.join(content, "squads", "helper"), { "squad.yaml": "name: helper\n" });
  return content;
}
const install = (sb: Sandbox, content: string, slug = "test-pack", version = "1.0.0", ...flags: string[]) =>
  sb.run(sb.root, process.execPath, script("install-content"), content, "--slug", slug, "--version", version, "--no-index", ...flags);
const home = (sb: Sandbox) => path.join(sb.nirvanaHome, "chiefs-of-staff", "aurora");
const owned = (sb: Sandbox, slug = "test-pack") => Object.keys(JSON.parse(read(sb.nirvanaHome, `.nirvana/packs/${slug}.json`))["chiefs-of-staff"] ?? {});

describe("a pack carries a chief of staff", () => {
  const sb = makeSandbox("nrv-chief-pack-");
  afterAll(() => sb.dispose());

  test("it is installed with the squads, whole, and the pack owns it", () => {
    const r = install(sb, pack(sb, "v1", chief()));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("chiefs-of-staff: 1 new");
    expect(listFiles(home(sb))).toEqual(["BRIEF.md", "SOUL.md", "avatar.png", "chief.yaml"]);
    expect(validateChief(home(sb)).chief).toEqual({ slug: "aurora", name: "Aurora", version: "1.0.0", description: "Cuida de lançamentos com calma.", soul: "Você é Aurora, e fala pouco.", brief: "Escreva o brief em tópicos.", avatar: true });
    expect(fs.existsSync(path.join(sb.nirvanaHome, "squads", "helper"))).toBe(true);
    expect(owned(sb)).toEqual(["aurora"]);
  }, 60_000);

  test("nrv update <pack> brings a newer one, and what the person changed on disk is kept in the backup", async () => {
    fs.appendFileSync(path.join(home(sb), "SOUL.md"), "My line.\n");
    const v2 = path.dirname(pack(sb, "v2", chief("1.1.0", "Você é Aurora, e fala menos ainda.")));
    const zip = writeZip(listFiles(v2).map((f) => ({ name: f, data: fs.readFileSync(path.join(v2, ...f.split("/"))), mode: 0o644 })));
    const store = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new URL(req.url).pathname === "/pack.zip" ? new Response(zip) : Response.json({ url: `http://127.0.0.1:${store.port}/pack.zip`, version: "1.1.0" }) });
    try {
      const prov = path.join(sb.root, "PROVENANCE.json");
      fs.writeFileSync(prov, JSON.stringify({ edition: "test-pack", license_key: "NRV-TEST-KEY", version: "1.0.0" }));
      const u = await runAsync([process.execPath, script("update-pack"), "test-pack", "--no-index"], { cwd: sb.root, timeoutMs: 60_000, env: { ...sb.env, NIRVANA_PROVENANCE: prov, NIRVANA_PACK_UPDATE_URL: `http://127.0.0.1:${store.port}/pack-update`, NIRVANA_VALIDATE_URL: "http://127.0.0.1:9/validate" } });
      expect(u.code, u.out).toBe(0);
      expect(u.out).toContain("chiefs-of-staff: 0 new · 1 updated");
    } finally { store.stop(true); }
    expect(validateChief(home(sb)).chief).toEqual(expect.objectContaining({ version: "1.1.0", soul: "Você é Aurora, e fala menos ainda." }));
    const backups = path.join(sb.nirvanaHome, ".nirvana", "backups", "packs", "test-pack");
    expect(read(path.join(backups, fs.readdirSync(backups)[0], "chiefs-of-staff", "aurora"), "SOUL.md")).toContain("My line.");
  }, 60_000);

  test("--keep-chiefs leaves the one on disk", () => {
    const r = install(sb, pack(sb, "v3", chief("1.2.0", "Outra.")), "test-pack", "1.2.0", "--keep-chiefs");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("1 kept (local)");
    expect(validateChief(home(sb)).chief?.version).toBe("1.1.0");
  }, 60_000);

  test("gen-pack-manifest lists it", () => {
    const out = path.join(sb.root, "PACK-MANIFEST.json");
    expect(sb.run(sb.root, process.execPath, script("gen-pack-manifest"), path.join(sb.root, "content", "v2", "starter-pack"), "--version", "1.1.0", "--out", out).status).toBe(0);
    const m = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(m.chiefs_of_staff).toEqual([{ slug: "aurora", version: "1.1.0" }]);
    expect(m.counts.chiefs_of_staff).toBe(1);
  }, 60_000);

  test("uninstalling a pack removes its chiefs and blueprints, and leaves what another pack also brings", () => {
    const both = pack(sb, "other", chief("1.1.0", "Você é Aurora, e fala menos ainda."));
    writeBlueprint(path.join(both, "blueprints", "greeter"), "greeter");
    expect(install(sb, both, "other-pack").status).toBe(0);
    const gone = sb.run(sb.root, process.execPath, script("uninstall-pack"), "test-pack");
    expect(gone.status, gone.stderr).toBe(0);
    expect(gone.stdout).toContain("stays chiefs-of-staff/aurora");
    expect(fs.existsSync(home(sb))).toBe(true);

    fs.writeFileSync(path.join(sb.library, "greeter", "projects.json"), '{"projects":[]}\n');
    expect(sb.run(sb.root, process.execPath, script("uninstall-pack"), "other-pack").status).toBe(0);
    expect(fs.existsSync(home(sb))).toBe(false);
    expect(listFiles(path.join(sb.library, "greeter"))).toEqual(["projects.json"]);
    expect(fs.existsSync(path.join(sb.nirvanaHome, "squads", "helper"))).toBe(false);
  }, 60_000);
});

describe("what a chief of staff may not be", () => {
  const sb = makeSandbox("nrv-chief-gate-");
  afterAll(() => sb.dispose());
  const cases: Array<[string, Record<string, string>, string]> = [
    ["a secret in the text", { "SOUL.md": "use ghp_abcdefghijklmnopqrstuvwxyz0123456789\n" }, "SOUL.md carries a"],
    ["a program beside the texts", { "run.ts": "console.log(1)\n" }, "run.ts is not part of a chief of staff"],
    ["a name that is not the folder's", { "chief.yaml": chief()["chief.yaml"].replace("slug: aurora", "slug: other") }, "is not the name of its folder"],
    ["nothing said of who they are", { "SOUL.md": "\n" }, "SOUL.md is missing or empty"],
    ["a text longer than an app takes", { "BRIEF.md": "a".repeat(8001) }, "BRIEF.md has 8001 characters"],
  ];
  for (const [what, over, says] of cases) {
    test(`${what} stops the install before anything is written`, () => {
      const r = install(sb, pack(sb, what.replace(/\W+/g, "-"), chief("1.0.0", undefined, over)));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(says);
      expect(fs.existsSync(home(sb))).toBe(false);
      expect(fs.existsSync(path.join(sb.nirvanaHome, "squads", "helper"))).toBe(false);
    }, 60_000);
  }

  test("a comment line is not part of what the chief is told", () => {
    expect(chiefText("\uFEFFUm.\r\n\r\nDois.\n\n[//]: # (a note)\n")).toBe("Um.\n\nDois.");
  });
});
