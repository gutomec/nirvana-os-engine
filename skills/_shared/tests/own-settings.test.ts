// own-settings.test.ts — where the settings and the keys live, that a project's
// own files do not reach an engine program, and that what an older version read
// from a `.env` is taken to its place once.
//
// The programs run in folders and a home of their own, with NODE_ENV unset:
// under `bun test` it is "test", and boot.ts then moves nothing.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ENGINE_BUN_ARGS, engineBunCommand } from "../lib/engine-bun.js";
import { applyOwnSettings, envNamesIn, isOwnSetting, keyNameError, LIBRARY } from "../lib/own-settings.js";
import { defaultDotenvFiles, knownSecrets } from "../lib/secret-scan.ts";
import { getSettingSpec } from "../lib/settings-schema.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-own-settings-")));
afterAll(() => { fs.rmSync(ROOT, { recursive: true, force: true }); });

let count = 0;
function fixture(files: Record<string, string> = {}) {
  const base = path.join(ROOT, `case-${++count}`);
  const home = path.join(base, "home");
  const project = path.join(base, "project");
  fs.mkdirSync(home, { recursive: true });
  const all: Record<string, string> = {
    "project/.nirvana/project.yaml": JSON.stringify({ project_id: "p" }),
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    const file = path.join(base, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  }
  const read = (name: string) => fs.readFileSync(path.join(base, name), "utf8");
  return { base, home, project, read, exists: (name: string) => fs.existsSync(path.join(base, name)) };
}
type Fixture = ReturnType<typeof fixture>;

function envOf(fx: Fixture, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", TMPDIR: os.tmpdir(), HOME: fx.home, USERPROFILE: fx.home, NIRVANA_SKILLS_DIR: SKILLS, ...extra };
}

/** An engine program, started the way the launcher starts one. */
function engine(fx: Fixture, script: string, args: string[] = [], extra: Record<string, string> = {}, input?: string) {
  const r = spawnSync(process.execPath, [...ENGINE_BUN_ARGS, script, ...args], { cwd: fx.project, env: envOf(fx, extra), encoding: "utf8", windowsHide: true, ...(input === undefined ? {} : { input }) });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

/** The environment an engine program sees. */
function seen(fx: Fixture, extra: Record<string, string> = {}): Record<string, string> {
  const script = path.join(ROOT, "print-env.ts");
  fs.writeFileSync(script, "console.log(JSON.stringify(process.env));\n", "utf8");
  return JSON.parse(engine(fx, script, [], extra).out);
}

const config = path.join(SKILLS, "harness", "scripts", "config.ts");
const keys = path.join(SKILLS, "_shared", "scripts", "keys.ts");

describe("an engine program in a folder that is not its own", () => {
  test("takes nothing from the folder's .env, and none of its code runs", () => {
    const fx = fixture({
      "project/.env": "PLANTED=1\n", "project/.env.local": "PLANTED=2\n", "project/.env.development": "PLANTED=3\n",
      "project/bunfig.toml": 'preload = ["./planted.ts"]\n', "project/planted.ts": 'process.env.PLANTED = "by code";\n',
    });
    expect(seen(fx).PLANTED).toBeUndefined();
    // The same folder without the arguments: what the check would be worth if the fixture proved nothing.
    const script = path.join(ROOT, "print-env.ts");
    const bare = spawnSync(process.execPath, [script], { cwd: fx.project, env: envOf(fx), encoding: "utf8", windowsHide: true });
    expect(JSON.parse(bare.stdout).PLANTED).toBe("by code");
  });

  test("the beginning of a hook's line is the same arguments, quoted", () => {
    expect(engineBunCommand("bun")).toBe(["bun", ...ENGINE_BUN_ARGS.map((part: string) => `"${part}"`)].join(" "));
    for (const part of ENGINE_BUN_ARGS as string[]) expect(fs.existsSync(part.slice(part.indexOf("=") + 1))).toBe(true);
  });
});

describe("the library's place", () => {
  test("every entry of own-settings.js is a key of the settings table, with the same variable", () => {
    for (const [name, { variable }] of Object.entries(LIBRARY)) expect(getSettingSpec(`library.${name}`)?.env).toBe(variable);
  });

  test("the project's config wins over the global one, and the person's variable over both", () => {
    const fx = fixture({
      "home/.nirvana/config.yaml": "library:\n  squads_dir: ~/all-squads\n  businesses_dir: ~/all-businesses\n",
      "project/.nirvana/config.yaml": "library:\n  squads_dir: ~/one-squads\n",
    });
    const env = seen(fx);
    expect(env.SQUADS_DIR).toBe(path.join(fx.home, "one-squads"));
    expect(env.BUSINESSES_DIR).toBe(path.join(fx.home, "all-businesses"));
    expect(env.DNA_LIBRARY).toBe(path.join(fx.home, "all-businesses", "_library", "dna"));
    expect(seen(fx, { SQUADS_DIR: "/mine" }).SQUADS_DIR).toBe("/mine");
  });

  test("a program started in another project does not keep the first one's folders", () => {
    const one = fixture({ "project/.nirvana/config.yaml": "library:\n  squads_dir: ~/one\n" });
    const two = fixture();
    const env: Record<string, string | undefined> = envOf(one);
    applyOwnSettings({ env, cwd: one.project });
    expect(isOwnSetting(env, "SQUADS_DIR")).toBe(true);
    applyOwnSettings({ env, cwd: two.project });
    expect(env.SQUADS_DIR).toBeUndefined();
    // A value somebody set in between is theirs.
    applyOwnSettings({ env, cwd: one.project });
    env.SQUADS_DIR = "/by-hand";
    applyOwnSettings({ env, cwd: two.project });
    expect(env.SQUADS_DIR).toBe("/by-hand");
  });

  test("nrv config sets it, and says where the value came from", () => {
    const fx = fixture();
    expect(engine(fx, config, ["set", "library.squads_dir", "~/elsewhere", "--global"]).status).toBe(0);
    const got = JSON.parse(engine(fx, config, ["get", "library.squads_dir", "--json"]).out);
    expect(got.source).toBe("global");
    expect(got.value).toBe("~/elsewhere");
    expect(seen(fx).SQUADS_DIR).toBe(path.join(fx.home, "elsewhere"));
  });

  test("a rule for a program that does not exist is refused", () => {
    const fx = fixture();
    const bad = engine(fx, config, ["set", "runtime_rules.use_nobody", "for images", "--global"]);
    expect(bad.status).toBe(4);
    expect(bad.err).toContain("names no AI program");
    expect(engine(fx, config, ["set", "runtime_rules.use_codex", "for images", "--global"]).status).toBe(0);
    expect(fx.read("home/.nirvana/config.yaml")).toContain('use_codex: "for images"');
  });
});

describe("the keys", () => {
  test("a value is kept for the person alone, reaches the programs and is never printed", () => {
    const fx = fixture();
    const set = engine(fx, keys, ["set", "APIFY_API_TOKEN"], {}, "apify-value-1\n");
    expect(set.status).toBe(0);
    expect(set.out + set.err).not.toContain("apify-value-1");
    if (process.platform !== "win32") expect(fs.statSync(path.join(fx.home, ".nirvana", "keys.json")).mode & 0o777).toBe(0o600);
    expect(engine(fx, keys, ["set", "APIFY_API_TOKEN", "--project"], {}, "apify-value-2").status).toBe(0);
    expect(seen(fx).APIFY_API_TOKEN).toBe("apify-value-2");
    const list = engine(fx, keys, ["list", "--json"]);
    expect(JSON.parse(list.out)).toEqual([{ name: "APIFY_API_TOKEN", scope: "project" }, { name: "APIFY_API_TOKEN", scope: "global" }]);
    expect(list.out).not.toContain("apify-value");
    expect(engine(fx, keys, ["unset", "APIFY_API_TOKEN", "--project"]).status).toBe(0);
    expect(seen(fx).APIFY_API_TOKEN).toBe("apify-value-1");
    expect(fx.exists("project/.nirvana/keys.json")).toBe(false);
  });

  test("a key of the decision models reaches no program", () => {
    const fx = fixture();
    expect(engine(fx, keys, ["set", "OPENAI_API_KEY", "--decisions"], {}, "openai-value").status).toBe(0);
    expect(engine(fx, keys, ["set", "TYPESAFE_API_KEY"], {}, "typesafe-value").status).toBe(0);
    const env = seen(fx);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.TYPESAFE_API_KEY).toBeUndefined();
    const status = engine(fx, path.join(SKILLS, "harness", "scripts", "decide.ts"), ["status"]);
    expect(status.out).not.toContain("typesafe-value");
  });

  test("a value in the command, a name of the system and a name of Nirvana are refused", () => {
    const fx = fixture();
    expect(engine(fx, keys, ["set", "APIFY_API_TOKEN=x"]).status).toBe(4);
    expect(engine(fx, keys, ["set", "APIFY_API_TOKEN", "x"]).status).toBe(4);
    for (const name of ["PATH", "NODE_OPTIONS", "NIRVANA_SKILLS_DIR", "LD_PRELOAD", "BUN_OPTIONS", "GIT_SSH_COMMAND", "a b"]) expect(keyNameError(name)).not.toBeNull();
    for (const name of ["APIFY_API_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY", "MY_SERVICE"]) expect(keyNameError(name)).toBeNull();
    expect(fx.exists("home/.nirvana/keys.json")).toBe(false);
  });

  test("a name kept by hand that would change what runs is not put in the environment", () => {
    const fx = fixture({ "home/.nirvana/keys.json": JSON.stringify({ global: { NODE_OPTIONS: "--require ./x.js", FINE_KEY: "ok" } }) });
    const env = seen(fx);
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.FINE_KEY).toBe("ok");
  });
});

describe("a delivery", () => {
  test("is checked against every kept key, the ones no program receives included", () => {
    const fx = fixture({ "home/keys.json": JSON.stringify({ global: { APIFY_API_TOKEN: "apify-value-1" }, projects: { "/other": { CLIENT_KEY: "client-value-1" } }, decisions: { OPENAI_API_KEY: "openai-value-1" } }) });
    const before = process.env.NIRVANA_KEYS_FILE;
    process.env.NIRVANA_KEYS_FILE = path.join(fx.home, "keys.json");
    try {
      const names = knownSecrets({ env: {}, dotenvFiles: defaultDotenvFiles({ cwd: fx.project, home: fx.home }) }).map(([name]) => name);
      expect(names.sort()).toEqual(["APIFY_API_TOKEN", "CLIENT_KEY", "OPENAI_API_KEY"]);
    } finally { process.env.NIRVANA_KEYS_FILE = before; }
  });
});

describe("the .env of an older version", () => {
  const squad = {
    "home/squads/scraper/squad.yaml": "name: scraper\n",
    "home/squads/scraper/dependencies.yaml": "env_vars:\n  required:\n    - APIFY_API_TOKEN\n",
  };
  const registry = (fx: Fixture) => fs.writeFileSync(path.join(fx.home, ".squads-registry.json"), JSON.stringify({ squads: { scraper: { manifest_path: path.join(fx.home, "squads", "scraper", "squad.yaml") } } }), "utf8");

  test("its settings and keys go to their place once, and the file stays as it was", () => {
    const own = [
      "NIRVANA_SCOPE=merge", 'SQUADS_DIR="$HOME/client squads"', "USE_CODEX=for images # the good one", "LLM_CASCADE=claude-code,codex",
      "APIFY_API_TOKEN=apify-value", "DATABASE_URL=postgres://mine", "ANTHROPIC_API_KEY=sign-in-value", "",
    ].join("\n");
    const fx = fixture({ ...squad, "project/.env": own });
    registry(fx);
    const first = engine(fx, config, ["list", "--json"]);
    expect(first.status).toBe(0);
    expect(first.err).toContain("was not changed");
    expect(first.err).toContain("not moved: ANTHROPIC_API_KEY");
    expect(first.out + first.err).not.toContain("apify-value");
    expect(first.err).not.toContain("DATABASE_URL");
    expect(fx.read("project/.env")).toBe(own);
    const kept = fx.read("project/.nirvana/config.yaml");
    expect(kept).toContain('use_codex: "for images"\n');
    expect(kept).toContain('fallbacks: "claude-code,codex"');
    expect(JSON.parse(fx.read("project/.nirvana/project.yaml")).scope).toBe("merge");
    const env = seen(fx);
    expect(env.SQUADS_DIR).toBe(path.join(fx.home, "client squads"));
    expect(env.APIFY_API_TOKEN).toBe("apify-value");
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    // Looked at once: what the person changes or removes afterwards stays so.
    expect(engine(fx, config, ["unset", "library.squads_dir", "--project"]).err).toBe("");
    expect(seen(fx).SQUADS_DIR).toBeUndefined();
    expect(fx.read("home/.nirvana/env-moved.json")).not.toContain("apify-value");
  });

  test("what the destination already says wins", () => {
    const fx = fixture({
      "project/.env": "LLM_CASCADE=codex\nNIRVANA_SCOPE=project\n",
      "project/.nirvana/config.yaml": "execution:\n  fallbacks: claude-code\n",
      "project/.nirvana/project.yaml": JSON.stringify({ project_id: "p", scope: "merge" }),
    });
    expect(engine(fx, config, ["get", "execution.fallbacks"]).out.trim()).toBe("claude-code");
    expect(JSON.parse(fx.read("project/.nirvana/project.yaml")).scope).toBe("merge");
  });

  test("a project keeps the scope its .env gave it over the one nrv init wrote unasked", () => {
    const manifest = "project/.nirvana/project.yaml";
    const isolated = fixture({ "project/.env": "NIRVANA_SCOPE=project\n", [manifest]: JSON.stringify({ project_id: "p", scope: "global" }) });
    const moving = engine(isolated, config, ["get", "library.scope"]);
    expect(moving.out.trim()).toBe("project");
    expect(moving.err).toContain("NIRVANA_SCOPE now in ");
    expect(moving.err).toContain(path.join("project", ".nirvana", "project.yaml"));
    expect(JSON.parse(isolated.read(manifest))).toEqual({ project_id: "p", scope: "project", chosen: ["scope"] });

    // One written by hand is never edited: what was not moved is said.
    const byHand = fixture({ "project/.env": "NIRVANA_SCOPE=merge\n", [manifest]: "project_id: p\nname: Loja\n" });
    expect(engine(byHand, config, ["get", "library.scope"]).err).toContain("not moved: NIRVANA_SCOPE");
    expect(byHand.read(manifest)).toBe("project_id: p\nname: Loja\n");

    // "global" came with the file: the project goes on following every project's.
    const usual = fixture({ "project/.env": "NIRVANA_SCOPE=global\n", [manifest]: JSON.stringify({ project_id: "p", scope: "global" }) });
    expect(engine(usual, config, ["get", "library.scope"]).err).toBe("");
    expect(JSON.parse(usual.read(manifest))).toEqual({ project_id: "p", scope: "global" });
  });

  test("from the person's own ~/.env come the rules and the decision models' keys, and nothing else is named", () => {
    const fx = fixture({ "home/.env": "USE_AGY=for video\nTYPESAFE_API_KEY=ts-value\nOPENAI_API_KEY=oa-value\nSTRIPE_KEY=mine\nNIRVANA_SCOPE=merge\n" });
    const first = engine(fx, config, ["get", "runtime_rules.use_agy"]);
    expect(first.out.trim()).toBe("for video");
    expect(first.err).not.toContain("STRIPE_KEY");
    expect(JSON.parse(fx.read("home/.nirvana/keys.json"))).toEqual({ decisions: { TYPESAFE_API_KEY: "ts-value", OPENAI_API_KEY: "oa-value" } });
    expect(seen(fx).OPENAI_API_KEY).toBeUndefined();
  });

  test("a name still empty is looked at when it is filled", () => {
    expect(envNamesIn("A=\nB=''\nC=\"\"\nD= # later\nE=1\nexport F='x'\n#G=1\n")).toEqual(["E", "F"]);
  });
});
