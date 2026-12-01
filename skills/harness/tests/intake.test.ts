// intake.test.ts — the questions a squad or business declares (lib/intake.ts),
// the validators that admit them, `nrv intake`, and the `## Intake` section
// `nrv dispatch` writes into the worker's brief.
// Runs with: bun test skills/harness/tests
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyIntake, businessIntake, intakeFlags, parseIntakeSection, renderIntake, squadIntake } from "../lib/intake.ts";
import { BusinessManifestSchema, CapabilitySchema, SquadManifestSchema } from "../../_shared/validators/validators.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const INTAKE = path.join(SKILLS, "harness", "scripts", "intake.ts");
const DISPATCH = path.join(SKILLS, "harness", "scripts", "dispatch.ts");

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

const FORMAT_INPUT = [
  "      - name: format",
  "        type: string",
  "        required: true",
  "        options: [html, pdf, { value: video, label: A narrated video }]",
  "        default: html",
  '        ask: "Which format do you want: an interactive HTML page, a printable PDF, or a narrated video?"',
];

function writeSquad(dir: string, extra: string[] = []): void {
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "fixture.md"), "# fixture agent\n", "utf8");
  fs.writeFileSync(path.join(dir, "squad.yaml"), [
    "name: intake-squad", "version: 1.0.0", 'protocol: "5.0"', "description: A fixture squad that declares intake questions.",
    "experimental_domains: true", ...extra, "components:", "  agents: [fixture.md]", "  tasks: []", "  workflows: []", "capabilities:",
    "  - id: docs.report.create", "    description: Writes the report in the format the user picks.", "    domains: [fixture]",
    '    examples: ["write the report"]', "    invoke: { type: agent, ref: fixture }", "    inputs:", ...FORMAT_INPUT,
    "      - name: topic", "        type: string", "        description: no ask, so not an intake question",
    "      - name: audience", "        type: string", "        required: false", '        ask: "Who reads it?"',
    "  - id: docs.summary.create", "    description: Writes a one-page summary of a document.", "    domains: [fixture]",
    '    examples: ["summarize this"]', "    invoke: { type: agent, ref: fixture }", "    inputs:",
    "      - name: length", "        type: string", "        options: [short, long]", "        default: short", '        ask: "How long?"',
    "",
  ].join("\n"), "utf8");
}

function writeBusiness(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "business.yaml"), [
    "name: intake-biz", "version: 1.0.0", 'protocol: "2.0"', "description: A fixture business that declares intake questions.",
    "domains: [fixture]", "runtime_requirements: { policy: active }", "media: [image]", "intake:",
    "  - name: tone", '    ask: "Formal or casual?"', "    options: [formal, casual]", "    default: formal", "",
  ].join("\n"), "utf8");
}

describe("declared questions", () => {
  test("a squad's questions are the inputs that declare ask, of the named capability or of every one", () => {
    const root = makeTempRoot("nrv-intake-"); roots.push(root);
    writeSquad(root);
    const named = squadIntake(root, "docs.report.create");
    expect(named.map((q) => q.name)).toEqual(["format", "audience"]);
    expect(named[0]).toEqual({
      name: "format", ask: "Which format do you want: an interactive HTML page, a printable PDF, or a narrated video?",
      options: [{ value: "html", label: "html" }, { value: "pdf", label: "pdf" }, { value: "video", label: "A narrated video" }],
      default: "html", required: true, capability: "docs.report.create",
    });
    expect(named[1].required).toBe(false);
    expect(squadIntake(root).map((q) => q.name)).toEqual(["format", "audience", "length"]);
    // An id the squad does not declare reads every capability, as the bare squad does.
    expect(squadIntake(root, "squad.execute").map((q) => q.name)).toEqual(["format", "audience", "length"]);
  });

  test("a business's questions are its intake entries", () => {
    const root = makeTempRoot("nrv-intake-"); roots.push(root);
    writeBusiness(root);
    expect(businessIntake(root)).toEqual([{ name: "tone", ask: "Formal or casual?", options: [{ value: "formal", label: "formal" }, { value: "casual", label: "casual" }], default: "formal", required: true, capability: null }]);
    expect(businessIntake(path.join(root, "missing"))).toEqual([]);
  });

  test("the listing says what to ask and how to pass the answers", () => {
    const root = makeTempRoot("nrv-intake-"); roots.push(root);
    writeSquad(root);
    const text = renderIntake("squad", "intake-squad", squadIntake(root, "docs.report.create"));
    expect(text).toContain("format (required, default: html, capability docs.report.create)");
    expect(text).toContain("options: html, pdf, video (A narrated video)");
    expect(text).toContain("--intake <name>=<value>");
    expect(renderIntake("business", "x", [])).toBe("business x declares no intake questions.");
  });
});

describe("validators", () => {
  const cap = (inputs: unknown[]) => ({
    id: "docs.report.create", description: "Writes the report in the format the user picks.", domains: ["docs"],
    invoke: { type: "agent", ref: "fixture" }, examples: ["write the report"], inputs,
  });

  test("a capability input accepts ask, options and default", () => {
    const r = CapabilitySchema.safeParse(cap([{ name: "format", type: "string", options: ["html", { value: "pdf", label: "PDF" }], default: "pdf", ask: "Which format?" }]));
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
  });

  test("a default outside the options is rejected", () => {
    const r = CapabilitySchema.safeParse(cap([{ name: "format", type: "string", options: ["html", "pdf"], default: "video", ask: "Which format?" }]));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("default must be one of options");
  });

  test("an ask without a name is rejected, in a capability and in a business", () => {
    expect(CapabilitySchema.safeParse(cap([{ type: "string", ask: "Which format?" }])).success).toBe(false);
    const biz = { name: "intake-biz", version: "1.0.0", protocol: "2.0", description: "A fixture business that declares intake.", domains: ["fixture"], runtime_requirements: { policy: "active" } };
    expect(BusinessManifestSchema.safeParse({ ...biz, intake: [{ ask: "Formal or casual?" }] }).success).toBe(false);
    expect(BusinessManifestSchema.safeParse({ ...biz, intake: [{ name: "tone", ask: "Formal or casual?", options: ["formal"], default: "casual" }] }).success).toBe(false);
    expect(BusinessManifestSchema.safeParse({ ...biz, intake: [{ name: "tone", ask: "Formal or casual?", options: ["formal", "casual"], default: "casual" }], media: ["image", "tts"] }).success).toBe(true);
    expect(BusinessManifestSchema.safeParse({ ...biz, media: ["audio"] }).success).toBe(false);
  });

  test("a squad accepts media: [image, video, tts] and nothing else", () => {
    const squad = { name: "intake-squad", version: "1.0.0", protocol: "6.0", components: {} };
    expect(SquadManifestSchema.safeParse({ ...squad, media: ["image", "video", "tts"] }).success).toBe(true);
    expect(SquadManifestSchema.safeParse({ ...squad, media: ["hologram"] }).success).toBe(false);
  });
});

describe("--intake and the ## Intake section", () => {
  const questions = [
    { name: "format", ask: "Which format?", options: [{ value: "html", label: "html" }, { value: "pdf", label: "A printable PDF" }], default: "html", required: true, capability: null },
    { name: "audience", ask: "Who reads it?", options: [], default: null, required: false, capability: null },
    { name: "deadline", ask: "When?", options: [], default: null, required: true, capability: null },
  ];

  test("flags are read in both forms, repeatable, and a bad name is an error", () => {
    expect(intakeFlags(["--intake", "format=pdf", "--intake=audience=CFOs and = boards", "--exec"])).toEqual({ answers: { format: "pdf", audience: "CFOs and = boards" }, errors: [] });
    expect(intakeFlags(["--intake", "Format=pdf"]).errors).toHaveLength(1);
    expect(intakeFlags(["--intake"]).errors).toHaveLength(1);
  });

  test("answers are appended as name: value lines, defaults fill the required ones", () => {
    const r = applyIntake("Write the quarterly report.", questions, { audience: "the board" });
    expect(r.brief).toBe("Write the quarterly report.\n\n## Intake\naudience: the board\nformat: html\n");
    expect(r.defaulted).toEqual(["format"]);
    expect(r.unanswered).toEqual(["deadline"]);
  });

  test("an option's label reads as its value; an answer outside the options is kept and named", () => {
    expect(applyIntake("x", questions, { format: "a printable pdf", deadline: "friday" }).answers.format).toBe("pdf");
    const off = applyIntake("x", questions, { format: "docx", deadline: "friday" });
    expect(off.answers.format).toBe("docx");
    expect(off.offOptions).toEqual(["format"]);
  });

  test("the brief's own section is kept, completed in place, and left untouched when complete", () => {
    const brief = "Write it.\n\n## Intake\nformat: pdf\ndeadline: friday\n\n## Done when\n- it exists\n";
    expect(parseIntakeSection(brief)).toEqual({ format: "pdf", deadline: "friday" });
    expect(applyIntake(brief, questions, {}).brief).toBe(brief);
    const completed = applyIntake(brief, questions, { audience: "CFOs" }).brief;
    expect(completed).toBe("Write it.\n\n## Intake\nformat: pdf\ndeadline: friday\naudience: CFOs\n\n## Done when\n- it exists\n");
    // No questions and no answers: nothing to write.
    expect(applyIntake("Write it.", [], {}).brief).toBe("Write it.");
  });
});

describe("nrv intake", () => {
  function env(home: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(NIRVANA_|SQUADS_DIR|BUSINESSES_DIR)/.test(k)) out[k] = v;
    return { ...out, HOME: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), BUSINESSES_DIR: path.join(home, "businesses"), NIRVANA_SCOPE_QUIET: "1", NIRVANA_NO_UPDATE_CHECK: "1" };
  }

  test("prints a squad's questions as JSON and a business's as text; an unknown target exits 4", () => {
    const home = makeTempRoot("nrv-intake-cli-"); roots.push(home);
    writeSquad(path.join(home, "squads", "intake-squad"));
    writeBusiness(path.join(home, "businesses", "intake-biz"));
    const run = (...args: string[]) => spawnSync(process.execPath, [INTAKE, ...args], { cwd: home, encoding: "utf8", env: env(home) });

    const json = run("intake-squad:docs.summary.create", "--format=json");
    expect(json.status, json.stderr).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed).toMatchObject({ schema: "nirvana.intake/v1", kind: "squad", target: "intake-squad", capability: "docs.summary.create" });
    expect(parsed.questions.map((q: { name: string }) => q.name)).toEqual(["length"]);

    const text = run("intake-biz");
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain("Intake for business intake-biz: 1 question(s).");
    expect(text.stdout).toContain("Formal or casual?");

    expect(run("no-such-thing").status).toBe(4);
  });
});

describe("nrv dispatch writes the sections into the worker's brief", () => {
  test("a squad that declares media gets ## Intake (answers + defaults) and ## Media available", () => {
    const root = makeTempRoot("nrv-intake-dispatch-"); roots.push(root);
    const home = path.join(root, "home");
    const projectRoot = path.join(root, "project");
    fs.mkdirSync(path.join(projectRoot, ".nirvana"), { recursive: true });
    writeSquad(path.join(home, "squads", "intake-squad"), ["media: [video, tts]"]);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(NIRVANA_|HARNESS_|NRV_|SQUADS_DIR|BUSINESSES_DIR|OPENAI_API_KEY|ELEVENLABS_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|REPLICATE_API_TOKEN|FAL_KEY|RUNWAY_API_KEY|LUMA_API_KEY|HEYGEN_API_KEY)/.test(k)) env[k] = v;
    Object.assign(env, {
      HOME: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_PROJECT_ROOT: projectRoot,
      NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
      HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0",
      ELEVENLABS_API_KEY: "secret-value-never-printed",
    });
    const r = spawnSync(process.execPath, [DISPATCH, "--squad", "intake-squad:docs.report.create", "Escreva o relatório trimestral.",
      "--intake", "audience=the board", "--project", "proj-intake", "--scaffold-only"], { cwd: projectRoot, encoding: "utf8", env });
    expect(r.status, r.stdout + r.stderr).toBe(3);
    const brief = fs.readFileSync(path.join(projectRoot, "outputs", "proj-intake", "brief.md"), "utf8");
    expect(brief).toContain("## Intake\naudience: the board\nformat: html\n");
    expect(brief).toContain("## Media available\nimage: ");
    expect(brief).toContain("\ntts: elevenlabs (env: ELEVENLABS_API_KEY)");
    expect(brief).toContain('explain it in the delivery under "What to enable", and deliver the rest.');
    expect(brief).not.toContain("secret-value-never-printed");
    const audit = fs.readdirSync(path.join(root, "logs")).flatMap((d) => {
      const f = path.join(root, "logs", d, "audit.jsonl");
      return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
    }).join("\n");
    expect(audit).toContain("x_intake_default");
  }, 60000);
});
