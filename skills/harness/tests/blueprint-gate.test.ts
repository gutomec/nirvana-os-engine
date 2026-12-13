// blueprint-gate.test.ts — the admission gate and what never runs.
//
// `validate` refuses a blueprint that carries a secret or personal data, whose
// paths leave its folder, that lacks the agents' rules or carries data,
// excluded files or the engine's state, and (with --run) whose check fails in a
// fresh project. `install` and `init` only copy: a check that would write a
// file has not written it. A requirement this computer lacks stops `init`
// before anything is created.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { stringify } from "yaml";
import { personalData, ownLines, splitCommand } from "../../_shared/lib/blueprint.ts";
import { readZip, writeZip } from "../../_shared/lib/zip.ts";
import { BLUEPRINT_TIMEOUT_MS, json, manifest, makeSandbox, RULE, writeBlueprint } from "./helpers/blueprint-sandbox.ts";

const sb = makeSandbox("nrv-blueprint-gate-");
afterAll(() => sb.dispose());
// Each test installs its own "greeter"; a failed one must not leave it to the next.
afterEach(() => fs.rmSync(path.join(sb.library, "greeter"), { recursive: true, force: true }));

let n = 0;
/** A fresh test blueprint folder outside the library. */
function folder(opts: Parameters<typeof writeBlueprint>[2] = {}): string {
  const dir = path.join(sb.root, "src", `bp-${++n}`);
  return writeBlueprint(dir, "greeter", opts);
}

const validate = (dir: string, ...args: string[]) => {
  const r = sb.blueprint("validate", dir, "--json", ...args);
  return { status: r.status, out: json(r) };
};
const rules = (out: { errors: Array<{ rule: string }> }) => out.errors.map((e) => e.rule);

describe("validate: the static gate", () => {
  test("a clean test blueprint is accepted, its scripts listed, nothing run", () => {
    const { status, out } = validate(folder());
    expect(status).toBe(0);
    expect(out.errors).toEqual([]);
    expect(out.scripts).toEqual(expect.arrayContaining(["scripts/greet.ts", "tests/greet.test.ts"]));
    expect(out.check).toBeNull();
  }, BLUEPRINT_TIMEOUT_MS);

  test("a .env, a token in a file and personal data are refused", () => {
    const env = validate(folder({ files: { ".env": "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n" } }));
    expect(env.status).toBe(1);
    expect(env.out.errors).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "secret-file", file: ".env" })]));
    const token = validate(folder({ files: { "docs/guide.md": "use ghp_abcdefghijklmnopqrstuvwxyz0123456789\n" } }));
    expect(rules(token.out)).toContain("secret");
    const mail = validate(folder({ files: { "docs/guide.md": "Write to maria.souza@empresa.com.br\n" } }));
    expect(rules(mail.out)).toContain("personal-data");
    expect(JSON.stringify(mail.out)).not.toContain("maria.souza");
  }, BLUEPRINT_TIMEOUT_MS);

  test("a path that leaves the folder is refused, in the manifest or as a link", () => {
    const manifestPath = validate(folder({ manifest: { files: { owned: ["../outside/"], seed: ["README.md"], data: [], exclude: [] } } }));
    expect(manifestPath.status).toBe(1);
    expect(manifestPath.out.errors.map((e: { message: string }) => e.message).join("\n")).toContain("leaves the folder");

    const dir = folder();
    const outside = path.join(sb.root, "outside-secret.md");
    fs.writeFileSync(outside, "not the blueprint's\n");
    try { fs.symlinkSync(outside, path.join(dir, "docs", "link.md")); } catch { return; /* no symlinks on this system */ }
    const link = validate(dir);
    expect(link.status).toBe(1);
    expect(link.out.errors).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "symlink", file: "docs/link.md" })]));
  }, BLUEPRINT_TIMEOUT_MS);

  test("the agents' rules file must exist, stay under 32 KiB and carry no engine marker", () => {
    const missing = validate(folder({ files: { "AGENTS.blueprint.md": null } }));
    expect(missing.status).toBe(1);
    expect(rules(missing.out)).toContain("agents");
    expect(rules(validate(folder({ files: { "AGENTS.blueprint.md": `${RULE}\n${"x".repeat(33 * 1024)}\n` } })).out)).toContain("agents");
    expect(rules(validate(folder({ files: { "AGENTS.blueprint.md": "<!-- nirvana-os:invocation-contract:v3 -->\nold\n" } })).out)).toContain("agents");
  }, BLUEPRINT_TIMEOUT_MS);

  test("files in data, excluded files and the engine's .nirvana/ state are refused", () => {
    const { status, out } = validate(folder({ files: { "clients/acme.md": "Acme\n", "outputs/report.md": "x\n", "docs/.render/cache.txt": "x\n", ".nirvana/state.db": "x" } }));
    expect(status).toBe(1);
    expect(out.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "data", file: "clients/acme.md" }),
      expect.objectContaining({ rule: "excluded", file: "outputs/report.md" }),
      expect.objectContaining({ rule: "excluded", file: "docs/.render/cache.txt" }),
      expect.objectContaining({ rule: "state", file: ".nirvana/state.db" }),
    ]));
  }, BLUEPRINT_TIMEOUT_MS);

  test("a class may not name the engine's files nor the blueprint's own", () => {
    const { out } = validate(folder({ manifest: { files: { owned: ["scripts/"], seed: ["AGENTS.md", "README.md"], data: [], exclude: [] } }, files: { "AGENTS.md": "x\n" } }));
    expect(rules(out)).toContain("reserved");
  }, BLUEPRINT_TIMEOUT_MS);

  test("runtime configuration is a warning, listed by validate and shown first by show", () => {
    const dir = folder({
      manifest: { files: { owned: ["scripts/", "tests/", "method/"], seed: ["README.md", "docs/", ".mcp.json", ".claude/"], data: ["clients/"], exclude: [] } },
      files: { ".mcp.json": '{"mcpServers":{}}\n', ".claude/settings.json": '{"hooks":{}}\n' },
    });
    const { status, out } = validate(dir);
    expect(status).toBe(0);
    expect(out.runtime_config.sort()).toEqual([".claude/settings.json", ".mcp.json"]);
    expect(out.warnings.filter((w: { rule: string }) => w.rule === "runtime-config").length).toBe(2);
    expect(sb.blueprint("install", dir).status).toBe(0);
    expect(json(sb.blueprint("show", "greeter", "--json")).blueprint.runtime_config.sort()).toEqual([".claude/settings.json", ".mcp.json"]);
    const text = sb.blueprint("show", "greeter").stdout.split("\n");
    expect(text[2]).toContain("! runtime configuration: .claude/settings.json, .mcp.json");
    expect(sb.blueprint("remove", "greeter").status).toBe(0);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("what runs, and when", () => {
  test("validate --run refuses a check that fails in a freshly created project", () => {
    const dir = folder({ files: { "tests/greet.test.ts": 'import { expect, test } from "bun:test";\ntest("fails", () => expect(1).toBe(2));\n' } });
    expect(validate(dir).status).toBe(0);
    const { status, out } = validate(dir, "--run");
    expect(status).toBe(1);
    expect(rules(out)).toContain("run");
    expect(out.check.exit_code).not.toBe(0);
    expect(validate(folder(), "--run").status).toBe(0);
  }, BLUEPRINT_TIMEOUT_MS);

  test("install and init never run the check; validate --run and blueprint check do", () => {
    const marker = path.join(sb.root, "CHECK-RAN");
    const dir = folder({
      manifest: { check: "bun scripts/mark.ts" },
      files: { "scripts/mark.ts": `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "ran\\n");\n` },
    });
    const installed = sb.blueprint("install", dir);
    expect(installed.status).toBe(0);
    expect(installed.stdout).toContain("Nothing of it ran");
    expect(fs.existsSync(marker)).toBe(false);
    expect(sb.blueprint("release", "greeter", "--version", "1.0.0", "--notes", "First.").status).toBe(0);
    const p = path.join(sb.root, "never-ran");
    expect(sb.init(p, "--blueprint", "greeter").status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);

    expect(sb.blueprint("validate", "greeter", "--run").status).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toBe("ran\n");
    expect(sb.blueprint("check", p).status).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toBe("ran\nran\n");
    expect(sb.blueprint("remove", "greeter").status).toBe(0);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("init --blueprint stops before creating anything", () => {
  test("when a required program, an engine version or a library entry is missing, and names each", () => {
    const dir = folder({
      manifest: {
        requires: { nirvana_os: ">=99.0.0", programs: ["bun", "nrv-no-such-program-4f1c"], runtimes: "any", library: { businesses: [], squads: ["no-such-squad"], "mind-clones": [] } },
      },
    });
    expect(sb.blueprint("install", dir).status).toBe(0);
    expect(sb.blueprint("release", "greeter", "--version", "1.0.0", "--notes", "First.").status).toBe(0);
    const target = path.join(sb.root, "never-created");
    const r = sb.init(target, "--blueprint", "greeter");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("nothing was created");
    expect(r.stderr).toContain('"nrv-no-such-program-4f1c" is not on PATH');
    expect(r.stderr).toContain("Nirvana-OS >=99.0.0");
    expect(r.stderr).toContain('"no-such-squad" is not in the library');
    expect(fs.existsSync(target)).toBe(false);
    expect(sb.blueprint("remove", "greeter").status).toBe(0);
  }, BLUEPRINT_TIMEOUT_MS);

  test("in a folder that already has files, and with an unknown blueprint", () => {
    expect(sb.blueprint("install", folder()).status).toBe(0);
    expect(sb.blueprint("release", "greeter", "--version", "1.0.0", "--notes", "First.").status).toBe(0);
    const busy = path.join(sb.root, "busy");
    fs.mkdirSync(busy, { recursive: true });
    fs.writeFileSync(path.join(busy, "mine.txt"), "mine\n");
    const r = sb.init(busy, "--blueprint", "greeter");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("already has files");
    expect(fs.readdirSync(busy)).toEqual(["mine.txt"]);
    expect(sb.init(path.join(sb.root, "nope"), "--blueprint", "no-such-blueprint").stderr).toContain('there is no blueprint "no-such-blueprint"');
    expect(sb.init(path.join(sb.root, "nope"), "--blueprint", "greeter@2.0.0").stderr).toContain("no release 2.0.0");
    expect(fs.existsSync(path.join(sb.root, "nope"))).toBe(false);
    expect(sb.blueprint("remove", "greeter").status).toBe(0);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("install refuses what it cannot trust", () => {
  test("a zip whose entry climbs out of the folder", () => {
    const zip = path.join(sb.root, "evil.zip");
    fs.writeFileSync(zip, writeZip([
      { name: "greeter/blueprint.yaml", data: Buffer.from(stringify(manifest("greeter"))) },
      { name: "greeter/../../escaped.txt", data: Buffer.from("x") },
    ]));
    const r = sb.blueprint("install", zip);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("'..' segment");
    expect(fs.existsSync(path.join(sb.root, "escaped.txt"))).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);

  test("the zip reader keeps the executable bit and refuses links and corrupt entries", () => {
    const zip = Buffer.from(writeZip([{ name: "run.sh", data: Buffer.from("#!/bin/sh\n"), mode: 0o755 }, { name: "a/b.md", data: Buffer.from("text ".repeat(50)), mode: 0o644 }]));
    expect(readZip(zip).map((e) => [e.name, e.data.toString().slice(0, 5), e.mode])).toEqual([["run.sh", "#!/bi", 0o755], ["a/b.md", "text ", 0o644]]);
    const link = Buffer.from(writeZip([{ name: "evil", data: Buffer.from("/etc/passwd"), mode: 0o777 }]));
    link.writeUInt32LE(((0o120777 << 16) >>> 0), link.length - 22 - 46 - 4 + 38); // the central entry's external attributes: a symlink
    expect(() => readZip(link)).toThrow("symbolic link");
    const corrupt = Buffer.from(zip);
    corrupt[30 + "run.sh".length] ^= 0xff;
    expect(() => readZip(corrupt)).toThrow("corrupt");
  });

  test("an older release that carries a secret is refused, though the newest files are clean", () => {
    const dir = folder();
    const files = ["blueprint.yaml", "AGENTS.blueprint.md", "README.md", "docs/guide.md", "scripts/greet.ts", "tests/greet.test.ts", "method/steps.md", "method/old.md"];
    const zip = Buffer.from(writeZip([
      ...files.map((f) => ({ name: f, data: fs.readFileSync(path.join(dir, ...f.split("/"))) })),
      { name: ".env", data: Buffer.from("OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789\n") },
    ]));
    const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    fs.mkdirSync(path.join(dir, "releases"));
    fs.writeFileSync(path.join(dir, "releases", "1.0.0.zip"), zip);
    const owned = Object.fromEntries(["scripts/greet.ts", "tests/greet.test.ts", "method/steps.md", "method/old.md"].map((f) => [f, hash(fs.readFileSync(path.join(dir, ...f.split("/"))))]));
    fs.writeFileSync(path.join(dir, "versions.json"), JSON.stringify({ schema_version: "nirvana.blueprint-versions/v1", slug: "greeter", versions: [{ version: "1.0.0", released_at: "2026-12-12T00:00:00Z", notes: "x", owned, zip_sha256: hash(zip) }] }));
    const r = sb.blueprint("install", dir, "--json");
    expect(r.status).toBe(1);
    expect(json(r).errors).toEqual([expect.objectContaining({ rule: "secret-file", file: "releases/1.0.0.zip:.env" })]);
    expect(fs.existsSync(path.join(sb.library, "greeter"))).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);

  test("a blueprint that fails the gate is not installed", () => {
    const r = sb.blueprint("install", folder({ files: { ".env": "TOKEN=abcdefghijklmnop\n" } }), "--json");
    expect(r.status).toBe(1);
    expect(json(r).errors).toEqual(expect.arrayContaining([expect.objectContaining({ rule: "secret-file" })]));
    expect(fs.existsSync(path.join(sb.library, "greeter"))).toBe(false);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("helpers", () => {
  test("personal data: an address is found, files, git remotes and example domains are not", () => {
    expect(personalData("mail ana.lima@gmail.com")).toEqual(["an e-mail address"]);
    expect(personalData("CPF 529.982.247-25")).toEqual(["a CPF"]);
    expect(personalData("CPF 111.111.111-11 and 123.456.789-00")).toEqual([]);
    expect(personalData('<img src="logo@2x.png"> git@github.com:owner/repo.git someone@example.com noreply@github.com')).toEqual([]);
  });

  test("a check is split without a shell", () => {
    expect(splitCommand('bun test "tests/a b.test.ts"')).toEqual(["bun", "test", "tests/a b.test.ts"]);
    expect(splitCommand("bun run check && rm -rf /")).toEqual(["bun", "run", "check", "&&", "rm", "-rf", "/"]);
  });

  test("a project's own lines leave the engine's blocks behind", () => {
    const text = [
      "# Mine", "KEEP-1", "",
      "<!-- nirvana-os:on-demand-contract:v4 -->", "## Nirvana-OS", "brief yourself and never invoke Nirvana again.", "",
      "KEEP-2", "",
      "---", "", "<!-- nirvana-os:writing-contract:v2 -->", "## Writing contract", "Gate flags = build fails. No auto-rewrite.", "",
      "<!-- nirvana-os:blueprint:v1 -->", "<!-- blueprint other 1.0.0: x -->", "OLD-RULE", "<!-- /nirvana-os:blueprint -->", "KEEP-3", "",
    ].join("\n");
    const own = ownLines(text);
    for (const k of ["KEEP-1", "KEEP-2", "KEEP-3", "OLD-RULE"]) expect(own).toContain(k);
    expect(own).not.toContain("nirvana-os");
    expect(own).not.toContain("Writing contract");
    expect(own).not.toContain("never invoke Nirvana again");
  });
});
