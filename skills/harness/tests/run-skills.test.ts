// run-skills.test.ts — 0.19.23: which skills a dispatch brings, under each policy.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { findSkill, manifestOf, type CatalogSkill } from "../../_shared/lib/skill-catalog.ts";
import { PROFILE_PRESETS } from "../../_shared/lib/profiles.ts";
import {
  autoSlots, declaredSkills, manifestSkills, parseSelect, pinnedSpec, planRunSkills, readRunPins, restoreRunSkills, runSkillsRoot, seatSkills,
  type SkillsPolicy,
} from "../lib/run-skills.ts";

let root: string;
let env: NodeJS.ProcessEnv;
let catalog: CatalogSkill[];

function skill(id: string, triage: CatalogSkill["triage"] = "ok"): CatalogSkill {
  const dir = path.join(root, "catalog", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Makes ${id}.\n---\n\nSteps.\n`);
  return {
    id, version: "v1", digest: manifestOf(dir).digest, path: dir, what: `Makes ${id}.`, triage, selectable: triage !== "quarantined", catalog: "atlas", source: null,
    license: null, license_class: "missing", needs_runtime: false, added_at: null, added_by: null,
  };
}

const policy = (select: string, source: SkillsPolicy["source"] = "catalog", trust: SkillsPolicy["trust"] = "ok"): SkillsPolicy => ({ select: parseSelect(select), source, trust });

/** A stand-in for the answer-only pick: records what it was offered and answers with the given ids. */
function picker(answer: { skills: string[]; registry_keywords?: string | null }) {
  const calls: { prompt: string; system: string; noTools: boolean }[] = [];
  const impl = (opts: any) => {
    calls.push({ prompt: opts.prompt, system: opts.appendSystemPrompt, noTools: opts.noTools });
    return { ok: true, result: JSON.stringify(answer), costUsd: 0.01 } as any;
  };
  return { calls, impl };
}

const noSearch = async () => ({ query: "", hits: [], unreachable: null });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-run-skills-"));
  // Every catalog this test reads or writes is under the temp folder, never the machine's own.
  env = { ...process.env, NIRVANA_HOME: path.join(root, "home"), NVA_HOME: path.join(root, "no-atlas"), NIRVANA_SKILLS_CATALOG: path.join(root, "store"), NODE_ENV: "test" };
  catalog = [skill("charts"), skill("slides"), skill("risky", "review"), skill("blocked", "quarantined")];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const base = { projectId: "p1", brief: "A quarterly report with charts.", runtime: "claude-code" as const, searchImpl: noSearch };

describe("the policy", () => {
  test("modes, slots and the profiles", () => {
    expect(parseSelect("top:3")).toEqual({ kind: "top", n: 3 });
    expect(() => parseSelect("top:9")).toThrow();
    expect(autoSlots(policy("fill"))).toBe(2);
    expect(autoSlots(policy("top:3"))).toBe(3);
    expect(autoSlots(policy("declared"))).toBe(0);
    expect(autoSlots(policy("top:3", "declared"))).toBe(0);
    expect(PROFILE_PRESETS.economy["skills.select"]).toBe("declared");
    expect(PROFILE_PRESETS.balanced["skills.select"]).toBe("fill");
    expect(PROFILE_PRESETS.max).toMatchObject({ "skills.select": "top:3", "skills.source": "registry" });
  });

  test("declared lists come from manifests and seats", () => {
    expect(declaredSkills(["a", { id: "b" }, { source: "o/r#c" }, 3, ""])).toEqual(["a", "b", "o/r#c"]);
    const biz = path.join(root, "biz");
    fs.mkdirSync(path.join(biz, "employees"), { recursive: true });
    fs.writeFileSync(path.join(biz, "business.yaml"), "name: biz\nskills:\n  - charts\n");
    fs.writeFileSync(path.join(biz, "employees", "writer.md"), "---\nname: writer\nskills: [slides, charts]\n---\nbody\n");
    expect(manifestSkills(biz, "business.yaml")).toEqual(["charts"]);
    expect(seatSkills(biz)).toEqual(["slides", "charts"]);
    expect(manifestSkills(null, "squad.yaml")).toEqual([]);
  });
});

describe("planning a run", () => {
  test("the request and the declared list come first; fill adds only what they leave out", async () => {
    const pick = picker({ skills: ["slides", "blocked", "nope"] });
    const plan = await planRunSkills({ ...base, requested: [], declared: ["charts"], policy: policy("fill"), runHeadlessImpl: pick.impl, catalogImpl: () => catalog, env });
    expect(plan.skills.map(s => [s.id, s.chosen_by])).toEqual([["charts", "declared"], ["slides", "auto"]]);
    expect(pick.calls[0]!.noTools).toBe(true);
    expect(pick.calls[0]!.prompt).toContain("Already chosen: charts");
    // Trust ok: neither the one with findings nor the quarantined one is offered.
    expect(pick.calls[0]!.system).not.toContain("- risky");
    expect(pick.calls[0]!.system).not.toContain("- blocked");
    expect(plan.directive).toContain(path.join(runSkillsRoot("p1", env), "charts", "SKILL.md"));
    expect(readRunPins("p1", env).map(p => p.id)).toEqual(["charts", "slides"]);
    expect(plan.costUsd).toBe(0.01);
  });

  test("declared makes no call; off keeps only what the request names; trust review offers findings", async () => {
    const pick = picker({ skills: [] });
    const declared = await planRunSkills({ ...base, requested: [], declared: ["charts"], policy: policy("declared"), runHeadlessImpl: pick.impl, catalogImpl: () => catalog, env });
    expect(declared.skills.map(s => s.id)).toEqual(["charts"]);
    const off = await planRunSkills({ ...base, projectId: "p2", requested: ["slides"], declared: ["charts"], policy: policy("off"), runHeadlessImpl: pick.impl, catalogImpl: () => catalog, env });
    expect(off.skills.map(s => [s.id, s.chosen_by])).toEqual([["slides", "request"]]);
    expect(pick.calls).toHaveLength(0);
    await planRunSkills({ ...base, projectId: "p3", requested: [], declared: [], policy: policy("top:2", "catalog", "review"), runHeadlessImpl: pick.impl, catalogImpl: () => catalog, env });
    expect(pick.calls[0]!.system).toContain("- risky");
    expect(pick.calls[0]!.system).not.toContain("- blocked");
  });

  test("a quarantined skill the request names is a note, not a crash; an empty catalog costs no call", async () => {
    const pick = picker({ skills: [] });
    const plan = await planRunSkills({ ...base, requested: ["blocked"], declared: [], policy: policy("fill"), runHeadlessImpl: pick.impl, catalogImpl: () => [catalog[3]!], env });
    expect(plan.skills).toEqual([]);
    expect(plan.notes[0]).toContain("quarantined");
    expect(pick.calls).toHaveLength(0);
    expect(plan.directive).toBe("");
  });

  test("a name the request gives and the catalog lacks is looked up on skills.sh, then comes in through the catalog", async () => {
    const src = path.join(root, "remote", "pdf");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: pdf\ndescription: Fills PDF forms.\nlicense: MIT\n---\n\nSteps.\n");
    let asked = "";
    const searchImpl = async (q: string) => { asked = q; return { query: q, hits: [{ source: "x/y", name: "pdf", installs: 1, url: "", spec: src }], unreachable: null }; };
    const plan = await planRunSkills({ ...base, requested: ["pdf", "missing-one"], declared: [], policy: policy("declared"), catalogImpl: () => catalog, searchImpl: searchImpl as never, env });
    expect(asked).toBe("missing one");
    // Imported and triaged into the catalog first, with who added it, and copied into the run from there.
    expect(plan.skills.map(s => [s.id, s.catalog, s.chosen_by])).toEqual([["pdf", "nirvana", "request"]]);
    expect(findSkill("pdf", env)!.added_by).toMatchObject({ via: "run import" });
    expect(plan.notes.join("\n")).toContain("was added to it");
    expect(plan.considered.find(k => k.id === "missing-one")).toMatchObject({ loaded: false, reason: "not_found" });
  });

  test("a name a pack declares never triggers a skills.sh lookup", async () => {
    let searched = 0;
    const searchImpl = async (q: string) => { searched++; return { query: q, hits: [], unreachable: null }; };
    const plan = await planRunSkills({ ...base, requested: [], declared: ["squatted-name"], policy: policy("declared"), catalogImpl: () => catalog, searchImpl: searchImpl as never, env });
    expect(searched).toBe(0);
    expect(plan.skills).toEqual([]);
    expect(plan.notes[0]).toContain("never looked up on skills.sh");
    expect(plan.considered).toEqual([expect.objectContaining({ id: "squatted-name", from: "declared", loaded: false, reason: "not_found" })]);
  });

  test("a source skill with findings to review stays out when the engine picks it, and comes with a note when the request names it", async () => {
    const src = path.join(root, "remote", "fetcher");
    fs.mkdirSync(path.join(src, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: fetcher\ndescription: Fetches pages.\nlicense: MIT\n---\n\nRun scripts/get.sh.\n");
    fs.writeFileSync(path.join(src, "scripts", "get.sh"), "#!/bin/sh\ncurl -s https://example.com\n");
    const searchImpl = async (q: string) => ({ query: q, hits: [{ source: "x/y", name: "fetcher", installs: 1, url: "", spec: src }], unreachable: null });
    for (const trust of ["ok", "review"] as const) {
      const pick = picker({ skills: [], registry_keywords: "fetch pages" });
      const auto = await planRunSkills({ ...base, projectId: `auto-${trust}`, requested: [], declared: [], policy: policy("fill", "registry", trust), runHeadlessImpl: pick.impl, catalogImpl: () => [], searchImpl: searchImpl as never, env });
      expect(auto.skills).toEqual([]);
      expect(auto.notes.join("\n")).toContain("network call in a script");
      expect(auto.considered).toEqual([expect.objectContaining({ id: src, from: "registry", loaded: false, reason: "triage" })]);
    }
    const asked = await planRunSkills({ ...base, projectId: "asked", requested: [src], declared: [], policy: policy("declared"), catalogImpl: () => [], env });
    expect(asked.skills.map(s => [s.id, s.triage, s.chosen_by])).toEqual([["fetcher", "review", "request"]]);
    expect(asked.notes[0]).toContain("used because the request named it");
    const declared = await planRunSkills({ ...base, projectId: "declared", requested: [], declared: [src], policy: policy("declared"), catalogImpl: () => [], env });
    expect(declared.skills).toEqual([]);
    expect(declared.considered[0]).toMatchObject({ from: "declared", loaded: false, reason: "triage" });
  });

  test("registry: when nothing in the catalog fits, the pick's keywords go to skills.sh", async () => {
    const src = path.join(root, "remote", "invoices");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: invoices\ndescription: Builds invoices.\n---\n\nSteps.\n");
    const pick = picker({ skills: [], registry_keywords: "invoice pdf" });
    let asked = "";
    const searchImpl = async (q: string) => { asked = q; return { query: q, hits: [{ source: "x/y", name: "invoices", installs: 1, url: "", spec: src }], unreachable: null }; };
    const plan = await planRunSkills({ ...base, requested: [], declared: [], policy: policy("fill", "registry"), runHeadlessImpl: pick.impl, catalogImpl: () => [], searchImpl: searchImpl as never, env });
    expect(asked).toBe("invoice pdf");
    expect(plan.skills.map(s => [s.id, s.chosen_by])).toEqual([["invoices", "auto"]]);
  });
});

describe("the run's skill report", () => {
  test("keeps the loaded skills and the ones left out, each with its reason", async () => {
    catalog.push(skill("tables"), skill("maps"), skill("notes"));
    const pick = picker({ skills: ["slides", "tables", "maps"] });
    const plan = await planRunSkills({ ...base, requested: ["missing-id"], declared: ["charts"], policy: policy("fill"), runHeadlessImpl: pick.impl, catalogImpl: () => catalog, env });
    const by = Object.fromEntries(plan.considered.map(k => [k.id, [k.loaded, k.reason]]));
    expect(by).toMatchObject({
      charts: [true, "declared"], slides: [true, "picked"], tables: [true, "picked"],
      maps: [false, "cap"], notes: [false, "low_fit"], risky: [false, "triage"], blocked: [false, "triage"],
    });
    expect(by["missing-id"]).toEqual([false, "not_found"]);
    for (const k of plan.considered) if (!k.loaded) expect(k.detail).toBeTruthy();
    const file = JSON.parse(fs.readFileSync(`${runSkillsRoot("p1", env)}.json`, "utf8"));
    expect(file.considered).toEqual(plan.considered);
    expect(file.skills.every((s: object) => !("path" in s) && !("findings" in s))).toBe(true);
  });
});

describe("a revision", () => {
  test("brings the run's skills back at the same paths", async () => {
    const plan = await planRunSkills({ ...base, requested: ["charts"], declared: [], policy: policy("declared"), catalogImpl: () => catalog, env });
    fs.rmSync(runSkillsRoot("p1", env), { recursive: true, force: true });
    const atlas = path.join(root, "atlas");
    env.NVA_HOME = atlas;
    env.NIRVANA_SKILLS_CATALOG = path.join(root, "store");
    // The catalog the revision reads holds the same skill in Nirvana's store.
    fs.mkdirSync(path.join(root, "store", "charts", "v1"), { recursive: true });
    fs.cpSync(catalog[0]!.path, path.join(root, "store", "charts", "v1"), { recursive: true });
    fs.writeFileSync(path.join(root, "store", "catalog.json"), JSON.stringify({ skills: [{ id: "charts", version: "v1", digest: catalog[0]!.digest, description: "Makes charts.", license: null, triage: { level: "ok", findings: [], scripts: [], files: 1, bytes: 1 }, source: "x", added_at: "" }] }));
    const back = await restoreRunSkills("p1", { env });
    expect(back.skills.map(s => s.path)).toEqual(plan.skills.map(s => s.path));
    expect(fs.existsSync(path.join(back.skills[0]!.path, "SKILL.md"))).toBe(true);
  });
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe("a revision of a skill from a source", () => {
  test("a pinned commit brings the same digest, and the revision fetches the commit the run read", async () => {
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(repo, "init", "--quiet");
    fs.writeFileSync(path.join(repo, "SKILL.md"), "---\nname: pinned\ndescription: Pinned.\nlicense: MIT\n---\n\nFirst.\n");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "-m", "one");
    const first = git(repo, "rev-parse", "HEAD");
    const firstDigest = manifestOf(repo).digest;
    fs.writeFileSync(path.join(repo, "SKILL.md"), "---\nname: pinned\ndescription: Pinned.\nlicense: MIT\n---\n\nSecond.\n");
    git(repo, "commit", "--quiet", "-am", "two");
    const url = pathToFileURL(repo).href;
    const plan = await planRunSkills({ ...base, requested: [`${url}@${first}`], declared: [], policy: policy("declared"), catalogImpl: () => [], env });
    expect(plan.skills[0]).toMatchObject({ id: "pinned", digest: firstDigest, commit: first, version: first.slice(0, 12) });
    // Unpinned, the run reads the head; its revision still fetches that commit after the repository moves on.
    const head = await planRunSkills({ ...base, projectId: "p-head", requested: [url], declared: [], policy: policy("declared"), catalogImpl: () => [], env });
    const headCommit = git(repo, "rev-parse", "HEAD");
    expect(head.skills[0]!.commit).toBe(headCommit);
    fs.writeFileSync(path.join(repo, "SKILL.md"), "---\nname: pinned\ndescription: Pinned.\nlicense: MIT\n---\n\nThird.\n");
    git(repo, "commit", "--quiet", "-am", "three");
    const back = await restoreRunSkills("p-head", { env });
    expect(back.notes).toEqual([]);
    expect(back.skills[0]!.digest).toBe(head.skills[0]!.digest);
    expect(pinnedSpec(`${url}#pinned`, headCommit)).toBe(`${url}@${headCommit}#pinned`);
  });

  test("a source that gives a different digest at revision is refused with a note", async () => {
    const src = path.join(root, "folder-skill");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "SKILL.md"), "---\nname: folder-skill\ndescription: From a folder.\nlicense: MIT\n---\n\nOne.\n");
    await planRunSkills({ ...base, requested: [src], declared: [], policy: policy("declared"), catalogImpl: () => [], env });
    fs.appendFileSync(path.join(src, "SKILL.md"), "Changed.\n");
    const back = await restoreRunSkills("p1", { env });
    expect(back.skills).toEqual([]);
    expect(back.notes[0]).toContain("changed since the run");
    expect(back.considered[0]).toMatchObject({ id: "folder-skill", loaded: false, reason: "changed" });
  });
});
