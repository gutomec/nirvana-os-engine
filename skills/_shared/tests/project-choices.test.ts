// project-choices.test.ts — what a project sees (library.scope) and how its
// agents reach Nirvana (orchestrator.mode): one choice for every project, in
// the global config.yaml, and one of a project's own, in its manifest, which
// wins. Two readers answer it, settings.ts and project-root.js (a .js file
// cannot load the first), so each case asks both.
// Hermetic: every layer is a temp folder. Runs with: bun test skills/_shared/tests
import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _resetSettingsCache, globalConfigPath, resolveSetting, setSetting, settingsEnvForChild, SettingsError, unsetSetting } from "../lib/settings.ts";
import { resolveOrchestrationMode, resolveScopeMode } from "../lib/project-root.js";
import { sessionContext } from "../scripts/gemini-session-start.ts";

let home: string;
let project: string;
const manifestFile = () => path.join(project, ".nirvana", "project.yaml");
const manifest = () => JSON.parse(fs.readFileSync(manifestFile(), "utf8"));
const hold = (data: Record<string, unknown> | string) => fs.writeFileSync(manifestFile(), typeof data === "string" ? data : JSON.stringify(data, null, 2));
const env = () => ({ NIRVANA_HOME: home });
const at = (scope: "project" | "global") => ({ scope, projectRoot: project, globalPath: globalConfigPath(env()), enginePath: null, env: env() }) as const;

/** Both readers, which have to agree. */
function scopeNow(): string {
  _resetSettingsCache();
  const { value } = resolveSetting("library.scope", at("project"));
  expect(resolveScopeMode(project, env(), {})).toBe(value);
  return value;
}
function modeNow(): string {
  _resetSettingsCache();
  const { value } = resolveSetting("orchestrator.mode", at("project"));
  expect(resolveOrchestrationMode(project, env())).toBe(value);
  return value;
}

beforeEach(() => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-choices-")));
  home = path.join(tmp, "home");
  project = path.join(tmp, "project");
  fs.mkdirSync(path.join(home, ".nirvana"), { recursive: true });
  fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
  hold({ project_id: "prj_1" });
  _resetSettingsCache();
});

describe("one choice for every project", () => {
  test("a project with no choice of its own follows it, and goes back to the default with it", () => {
    expect([scopeNow(), modeNow()]).toEqual(["global", "on-demand"]);
    setSetting("library.scope", "merge", at("global"));
    setSetting("orchestrator.mode", "always", at("global"));
    expect([scopeNow(), modeNow()]).toEqual(["merge", "always"]);
    expect(resolveSetting("library.scope", at("project")).source).toBe("global");
    unsetSetting("library.scope", at("global"));
    unsetSetting("orchestrator.mode", at("global"));
    expect([scopeNow(), modeNow()]).toEqual(["global", "on-demand"]);
  });

  test("the defaults an earlier engine wrote in every manifest are nobody's choice", () => {
    hold({ project_id: "prj_1", scope: "global", orchestration_mode: "on-demand" });
    setSetting("library.scope", "merge", at("global"));
    setSetting("orchestrator.mode", "always", at("global"));
    expect([scopeNow(), modeNow()]).toEqual(["merge", "always"]);
  });

  test("any other value in an earlier manifest was asked for, and wins", () => {
    hold({ project_id: "prj_1", scope: "project", orchestration_mode: "always" });
    setSetting("library.scope", "merge", at("global"));
    expect([scopeNow(), modeNow()]).toEqual(["project", "always"]);
    expect(resolveSetting("library.scope", at("project"))).toMatchObject({ source: "project", path: manifestFile() });
    // Written by hand, as YAML.
    hold("project_id: prj_1\nscope: project\n");
    expect(scopeNow()).toBe("project");
  });

  test("outside any project it says nothing", () => {
    setSetting("library.scope", "project", at("global"));
    setSetting("orchestrator.mode", "always", at("global"));
    expect(resolveScopeMode(null, env(), {})).toBe("global");
    expect(resolveOrchestrationMode(null, env())).toBe("on-demand");
  });

  test("a global file that does not parse breaks no command here; the settings name it", () => {
    fs.writeFileSync(globalConfigPath(env()), "library:\n  scope: [merge\n");
    expect(resolveScopeMode(project, env(), {})).toBe("global");
    expect(() => resolveSetting("library.scope", at("project"))).toThrow(SettingsError);
  });
});

describe("a project's own choice", () => {
  test("is kept in its manifest, the default included, and wins over every project's", () => {
    setSetting("library.scope", "merge", at("global"));
    const written = setSetting("library.scope", "global", at("project"));
    expect(written).toMatchObject({ from: null, to: "global", changed: true, path: manifestFile() });
    expect(manifest()).toEqual({ project_id: "prj_1", scope: "global", chosen: ["scope"] });
    expect(fs.existsSync(path.join(project, ".nirvana", "config.yaml"))).toBe(false);
    expect(scopeNow()).toBe("global");
    expect(setSetting("library.scope", "global", at("project")).changed).toBe(false);
  });

  test("taken back, the project follows every project's and the rest of the manifest stays", () => {
    setSetting("library.scope", "merge", at("global"));
    setSetting("library.scope", "project", at("project"));
    setSetting("orchestrator.mode", "on-demand", at("project"));
    expect(manifest().chosen).toEqual(["scope", "orchestration_mode"]);
    expect(unsetSetting("library.scope", at("project"))).toMatchObject({ from: "project", to: null, changed: true });
    expect(manifest()).toEqual({ project_id: "prj_1", orchestration_mode: "on-demand", chosen: ["orchestration_mode"] });
    expect(scopeNow()).toBe("merge");
    expect(unsetSetting("library.scope", at("project")).changed).toBe(false);
  });

  test("a manifest that is not the engine's JSON is refused, and left as it is", () => {
    const text = "project_id: prj_1\nscope: project\n";
    hold(text);
    expect(() => setSetting("library.scope", "merge", at("project"))).toThrow(/project\.yaml: not changed/);
    expect(fs.readFileSync(manifestFile(), "utf8")).toBe(text);
  });

  test("a value no one can have is refused", () => {
    expect(() => setSetting("library.scope", "everything", at("project"))).toThrow(/expected global \| project \| merge/);
    expect(manifest()).toEqual({ project_id: "prj_1" });
  });
});

test("NIRVANA_SCOPE still decides for one process, and no child is pinned to a project's scope", () => {
  setSetting("library.scope", "merge", at("project"));
  expect(resolveSetting("library.scope", { ...at("project"), env: { ...env(), NIRVANA_SCOPE: "project" } })).toMatchObject({ value: "project", source: "env" });
  expect(resolveScopeMode(project, { ...env(), NIRVANA_SCOPE: "project" }, {})).toBe("project");
  expect(settingsEnvForChild(at("project")).NIRVANA_SCOPE).toBeUndefined();
});

test("what an agent is told when a session starts follows the mode in force", () => {
  expect(sessionContext(project, env())).toContain("stays out of the way");
  setSetting("orchestrator.mode", "always", at("global"));
  expect(sessionContext(project, env())).toContain("For ANY concrete artifact");
  setSetting("orchestrator.mode", "on-demand", at("project"));
  expect(sessionContext(project, env())).toContain("stays out of the way");
});
