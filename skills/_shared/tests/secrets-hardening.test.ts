// secrets-hardening.test.ts — a dispatched agent sees an allowlist of the
// environment, and a deliverable never carries a secret out.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE_ENV_NAMES, childEnvFor, declaredEnvNames } from "../lib/child-env.ts";
import { dotenvEntries, knownSecrets, redactText, scanText, secretLikeEntries } from "../lib/secret-scan.ts";
import { redactForClient } from "../../harness/lib/serve/runs.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");

// Shaped like vendor keys and put together here, so no file of the repository holds one whole: a secret scanner
// would take them for real ones.
const STRIPE_LIVE = ["sk", "live", "51HxQ2bL7mZpR4tY9wK3cV8nJ6fD1gS0aE5uI2oP"].join("_");
const SLACK_HOOK = ["https://hooks.slack.com/services", "T04ABCD12", "B05EFGH34", "q7Xr2LmN9vBc4KdP8sTw1YzA"].join("/");
const OPENAI_PROJECT = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
const ANTHROPIC_KEY = ["sk", "ant", "abcdefghijklmnopqrstuvwxyz012345"].join("-");
const MAPS_KEY = ["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"].join("");

describe("child-env allowlist", () => {
  const env = {
    PATH: "/usr/bin", HOME: "/home/u", LANG: "C", TERM: "xterm",
    NIRVANA_SCOPE: "global", HARNESS_LOGS_DIR: "/x",
    ANTHROPIC_API_KEY: "sk-ant-aaaaaaaaaaaaaaaaaaaaaaaa", OPENAI_API_KEY: "sk-bbbbbbbbbbbbbbbbbbbbbbbbbb",
    DATABASE_URL: "postgres://user:hunter2hunter2@db/app", STRIPE_SECRET_KEY: "sk_live_cccccccccccccccc",
    ELEVENLABS_API_KEY: "el-dddddddddddddddd",
  };

  test("inherit passes everything; declared keeps the base, the engine scope, the runtime's credentials and the declared names", () => {
    expect(childEnvFor(env, { mode: "inherit" })).toEqual(env);
    const c = childEnvFor(env, { mode: "declared", runtime: "claude-code", declared: ["ELEVENLABS_API_KEY"] });
    for (const k of ["PATH", "HOME", "LANG", "TERM", "NIRVANA_SCOPE", "HARNESS_LOGS_DIR", "ANTHROPIC_API_KEY", "ELEVENLABS_API_KEY"]) expect(c[k]).toBe((env as any)[k]);
    for (const k of ["OPENAI_API_KEY", "DATABASE_URL", "STRIPE_SECRET_KEY"]) expect(c[k]).toBeUndefined();
    expect(c.NIRVANA_CHILD_ENV).toBe("declared");
  });

  test("without a runtime pinned, every runtime's credentials pass (the cascade picks later); extras and NIRVANA_CHILD_ENV_EXTRA are honoured", () => {
    const c = childEnvFor({ ...env, NIRVANA_CHILD_ENV_EXTRA: "DATABASE_URL" }, { mode: "declared", runtime: null, declared: [], extra: ["STRIPE_SECRET_KEY"] });
    expect(c.ANTHROPIC_API_KEY).toBeDefined();
    expect(c.OPENAI_API_KEY).toBeDefined();
    expect(c.DATABASE_URL).toBeDefined();
    expect(c.STRIPE_SECRET_KEY).toBeDefined();
    expect(c.ELEVENLABS_API_KEY).toBeUndefined();
  });

  test("a runtime's home override reaches its own child: the sign-in lives there", () => {
    const homes = { ...env, CLAUDE_CONFIG_DIR: "/srv/homes/claude", CODEX_HOME: "/srv/homes/codex", GROK_HOME: "/srv/homes/grok" };
    for (const [runtime, name] of [["claude-code", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"], ["grok-cli", "GROK_HOME"]] as const) {
      const c = childEnvFor(homes, { mode: "declared", runtime, declared: [] });
      expect(c[name]).toBe(homes[name]);
    }
    expect(childEnvFor(homes, { mode: "declared", runtime: "codex", declared: [] }).GROK_HOME).toBeUndefined();
  });

  test("the base names cover what every child needs", () => {
    for (const k of ["PATH", "HOME", "LANG", "TERM", "TMPDIR"]) expect(BASE_ENV_NAMES).toContain(k);
  });

  test("declared names come from the installed squads' dependencies.yaml through the registry", () => {
    const home = mkdtempSync(join(tmpdir(), "nrv-child-env-"));
    try {
      const sq = join(home, "squads", "acme");
      mkdirSync(sq, { recursive: true });
      writeFileSync(join(sq, "squad.yaml"), "name: acme\n");
      writeFileSync(join(sq, "dependencies.yaml"), "env_vars:\n  - name: ACME_KEY\n    required: true\n  - ACME_REGION\n");
      writeFileSync(join(home, ".squads-registry.json"), JSON.stringify({ squads: { acme: { manifest_path: join(sq, "squad.yaml") } } }));
      expect(declaredEnvNames({ env: { HOME: home } })).toEqual(["ACME_KEY", "ACME_REGION"]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("secret-scan", () => {
  test("credential-like variables and dotenv lines become known values; placeholders do not", () => {
    const entries = secretLikeEntries({ API_KEY: "real-value-12345", PATH: "/usr/bin", PASSWORD: "changeme", TOKEN: "short", DB_PASS: "p@ssw0rd-long" });
    expect(entries.map(([k]) => k).sort()).toEqual(["API_KEY", "DB_PASS"]);
    const dir = mkdtempSync(join(tmpdir(), "nrv-dotenv-"));
    try {
      writeFileSync(join(dir, ".env"), "# comment\nexport SECRET_ONE=\"quoted-value-0001\"\nSECRET_TWO=bare-value-0002 # trailing\nEMPTY=\nSHORT=abc\n");
      expect(dotenvEntries(join(dir, ".env"))).toEqual([["SECRET_ONE", "quoted-value-0001"], ["SECRET_TWO", "bare-value-0002"]]);
      const known = knownSecrets({ env: { API_KEY: "real-value-12345" }, dotenvFiles: [join(dir, ".env"), join(dir, "missing.env")] });
      expect(known.map(([k]) => k).sort()).toEqual(["API_KEY", "SECRET_ONE", "SECRET_TWO"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a known value is a blocking finding; shapes are redact findings; clean text has none", () => {
    const known: Array<[string, string]> = [["STRIPE_SECRET_KEY", "sk_live_cccccccccccccccc"]];
    const leak = scanText("the key is sk_live_cccccccccccccccc, use it", known);
    expect(leak).toEqual([{ kind: "known", name: "STRIPE_SECRET_KEY", severity: "block" }]);
    const shaped = scanText("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nghp_abcdefghijklmnopqrstuvwxyz1234\nAPI_KEY=abcdefgh12345678\nDB_PASSWORD=supersecret99\n", []);
    expect(shaped.map((f) => f.kind).sort()).toEqual(["env-dump", "private-key", "token"]);
    expect(shaped.every((f) => f.severity === "redact")).toBe(true);
    expect(scanText("API_KEY=your-key-here\nTOKEN=xxxxxxxxxxxx\n# example only\n", [])).toEqual([]);
  });

  test("a project's dotenv lines are secrets by their name or their value; what the business publishes is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "nrv-dotenv-public-"));
    try {
      writeFileSync(join(dir, ".env.local"), [
        // What the business publishes, and the engine's own runtime rules.
        "COMPANY_TRADE_NAME=Northwind", 'COMPANY_CITY="Vila Serena"', "ROOT_DOMAIN=northwind.example",
        "WEBSITE_URL=https://www.northwind.example/calculadora", "NEXTAUTH_URL=https://www.northwind.example",
        "NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.Zm9vYmFyYmF6cXV4MTIzNDU2",
        `VITE_MAPS_KEY=${MAPS_KEY}`, "USE_ANTIGRAVITY=antigravity-cli", "NOT_USE_CLAUDE=claude-code",
        'BOOK_AUTHOR="Ana Lima"', 'SEO_KEYWORDS="livros, editora, jardim"', "BRAND_SLUG=NorthwindEditoraLivrosIndependentes2024",
        "DEFAULT_MODEL=claude-sonnet-4-5-20250929",
        // Credentials: by their name, or by their value under a name that does not say so.
        `OPENAI_API_KEY=${OPENAI_PROJECT}`, "DB_PASSWORD=northwind2024",
        `PAYMENTS_LIVE=${STRIPE_LIVE}`, "VOICE=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
        "SESSION_SALT=3f2504e0-4f89-41d3-9a0c-0305e82c3301", "DATABASE_URL=postgres://app:hunter2hunter2@db.internal:5432/app",
        `SLACK_WEBHOOK_URL=${SLACK_HOOK}`,
        `ANTHROPIC=${ANTHROPIC_KEY}`,
      ].join("\n"));
      const known = knownSecrets({ env: {}, dotenvFiles: [join(dir, ".env.local")] });
      expect(known.map(([k]) => k).sort()).toEqual([
        "ANTHROPIC", "DATABASE_URL", "DB_PASSWORD", "OPENAI_API_KEY", "PAYMENTS_LIVE", "SESSION_SALT", "SLACK_WEBHOOK_URL", "VOICE",
      ]);
      // The environment follows the same rule by name: a published name or a plain address is no secret there either.
      expect(secretLikeEntries({ NEXT_PUBLIC_API_KEY: "pk_live_abcdefgh12345678", NEXTAUTH_URL: "https://www.northwind.example", AUTHOR_NAME: "Ana Lima", NEXTAUTH_SECRET: "k9Xr2LmN9vBc4KdP" }))
        .toEqual([["NEXTAUTH_SECRET", "k9Xr2LmN9vBc4KdP"]]);

      // The redaction a response goes through follows the same rule.
      const report = `Northwind, de Vila Serena, vende em https://www.northwind.example/calculadora (northwind.example). Chave: ${STRIPE_LIVE}`;
      expect(scanText(report, known)).toEqual([{ kind: "known", name: "PAYMENTS_LIVE", severity: "block" }]);
      const { text, redactions } = redactText(report, known);
      expect(text).toBe("Northwind, de Vila Serena, vende em https://www.northwind.example/calculadora (northwind.example). Chave: [redacted:PAYMENTS_LIVE]");
      expect(redactions).toBe(1);
      const served = redactForClient(report, dir);
      expect(served.text).toContain("Northwind, de Vila Serena, vende em https://www.northwind.example/calculadora");
      expect(served.text).not.toContain("sk_live_51Hx");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("redaction masks values by name and shapes by kind, and counts what it did", () => {
    const known: Array<[string, string]> = [["DB_PASS", "hunter2hunter2"]];
    const { text, redactions } = redactText("pass hunter2hunter2 twice hunter2hunter2\ntoken sk-ant-abcdefghijklmnopqrstuvwxyz\n", known);
    expect(text).not.toContain("hunter2hunter2");
    expect(text).toContain("[redacted:DB_PASS]");
    expect(text).toContain("[redacted:anthropic-token]");
    expect(redactions).toBe(2);
  });
});

describe("secret-leak rubric through the gate", () => {
  test("an artifact carrying a known secret value fails the gate; one shaped like a secret passes with a note", () => {
    const dir = mkdtempSync(join(tmpdir(), "nrv-gate-secret-"));
    try {
      const gate = join(ROOT, "skills", "harness", "scripts", "quality-gate.ts");
      writeFileSync(join(dir, "leak.json"), JSON.stringify({ note: "config", key: "sk_live_zzzzzzzzzzzzzzzzzzzz" }));
      writeFileSync(join(dir, "example.json"), JSON.stringify({ example: "API_KEY=abcdefgh12345678", other: "ghp_abcdefghijklmnopqrstuvwxyz1234" }));
      const env = { ...process.env, STRIPE_SECRET_KEY: "sk_live_zzzzzzzzzzzzzzzzzzzz", NIRVANA_PROJECT_ROOT: dir, HARNESS_LOGS_DIR: join(dir, "logs"), NIRVANA_SKILLS_DIR: join(ROOT, "skills") };
      const leak = spawnSync("bun", [gate, join(dir, "leak.json"), "--auto", "--offline"], { encoding: "utf8", env, cwd: dir });
      expect(leak.status).not.toBe(0);
      const v = JSON.parse(leak.stdout);
      const r = v.results.find((x: any) => x.name === "secret-leak");
      expect(r.passed).toBe(false);
      expect(r.reasoning).toContain("STRIPE_SECRET_KEY");
      expect(r.reasoning).not.toContain("sk_live_zzzz");
      const ok = spawnSync("bun", [gate, join(dir, "example.json"), "--auto", "--offline"], { encoding: "utf8", env, cwd: dir });
      const v2 = JSON.parse(ok.stdout);
      const r2 = v2.results.find((x: any) => x.name === "secret-leak");
      expect(r2.passed).toBe(true);
      expect(r2.score).toBeLessThan(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  test("a report naming the company, its city and its site passes; the same report with a token of .env.local fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "nrv-gate-public-"));
    try {
      const gate = join(ROOT, "skills", "harness", "scripts", "quality-gate.ts");
      writeFileSync(join(dir, ".env.local"), [
        "COMPANY_TRADE_NAME=Northwind", 'COMPANY_CITY="Vila Serena"', "ROOT_DOMAIN=northwind.example",
        "WEBSITE_URL=https://www.northwind.example/calculadora", `PAYMENTS_LIVE=${STRIPE_LIVE}`,
      ].join("\n"));
      const report = { publisher: "Northwind", city: "Vila Serena", site: "https://www.northwind.example/calculadora", domain: "northwind.example" };
      writeFileSync(join(dir, "report.json"), JSON.stringify(report));
      writeFileSync(join(dir, "leak.json"), JSON.stringify({ ...report, key: STRIPE_LIVE }));
      // The home is the sandbox: the dotenv files read are this project's alone.
      const env = { ...process.env, HOME: dir, NIRVANA_PROJECT_ROOT: dir, HARNESS_LOGS_DIR: join(dir, "logs"), NIRVANA_SKILLS_DIR: join(ROOT, "skills") };
      const secretLeak = (file: string) => JSON.parse(spawnSync("bun", [gate, join(dir, file), "--auto", "--offline"], { encoding: "utf8", env, cwd: dir }).stdout)
        .results.find((x: any) => x.name === "secret-leak");
      expect(secretLeak("report.json")).toMatchObject({ passed: true, score: 1 });
      const leak = secretLeak("leak.json");
      expect(leak.passed).toBe(false);
      expect(leak.reasoning).toContain("PAYMENTS_LIVE");
      expect(leak.reasoning).not.toContain("COMPANY_");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
