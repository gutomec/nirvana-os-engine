// glance-settings-panel.test.ts — the pure module behind the Glance
// "Settings" panel: groups and fields rendered from the API payload (the
// real schema, through settingInfo), the locked state of a key pinned by a
// variable, the control per kind, the mapping from a control's input to the
// value the API receives, the requests and the notices the panel shows.
// Runs with: bun test skills/harness/tests
import { describe, expect, test } from "bun:test";
import { SETTINGS_SCHEMA, settingInfo } from "../../_shared/lib/settings.ts";
import {
  GROUP_LABELS, buildSettingsPanel, changeNotice, controlFor, controlState, defaultScope, displayValue, groupLabel,
  inputValue, lockReason, problemMessage, sourceLabel, unsetRequest, writeRequest,
} from "../lib/glance/views/settings-panel.js";

const schema = SETTINGS_SCHEMA.map(settingInfo);
const entry = (value: unknown, source = "default", extra: Record<string, unknown> = {}) =>
  ({ value, source, path: null, variable: null, raw: null, locked: source === "env", ...extra });
const values: Record<string, unknown> = Object.fromEntries(schema.map((spec) => [spec.key, entry(spec.default)]));
values["routing.mode"] = entry("cards", "project", { path: "/prj/.nirvana/config.yaml" });
values["gauntlet.evaluator"] = entry("judge-x", "global", { path: "/home/.nirvana/config.yaml" });
values["multi_target.enabled"] = entry(false, "env", { variable: "NIRVANA_MULTI_TARGET_KILL_SWITCH", raw: "1" });
values["budget.default_max_cost_usd"] = entry(0, "engine-default", { path: "/engine/skills/harness/config.yaml" });
const payload = { schema, values, files: { project: { path: "/prj/.nirvana/config.yaml", exists: true } }, allow_actions: true };

describe("Glance settings panel module", () => {
  test("groups every schema key by section, in schema order, with English labels and the seven groups the panel names", () => {
    const panel = buildSettingsPanel(payload);
    expect(panel.groups.map((group: any) => group.id)).toEqual([...new Set(SETTINGS_SCHEMA.map((spec) => spec.key.split(".")[0]))]);
    expect(panel.groups.flatMap((group: any) => group.fields.map((field: any) => field.key))).toEqual(SETTINGS_SCHEMA.map((spec) => spec.key));
    const labels = Object.fromEntries(panel.groups.map((group: any) => [group.id, group.label]));
    expect(labels).toMatchObject({ gauntlet: "Gauntlet", multi_target: "Multi-target", execution: "Execution", runtime: "Runtime", routing: "Routing", supervisor: "Supervisor", updates: "Updates" });
    expect(Object.keys(GROUP_LABELS)).toEqual(expect.arrayContaining(Object.keys(labels)));
    expect(groupLabel("future_section")).toBe("future section");
    expect(panel.allowActions).toBe(true);
    expect(panel.files.project.path).toBe("/prj/.nirvana/config.yaml");
  });

  test("a field carries the schema, the effective value, its origin in words and the control for its kind", () => {
    const fields = Object.fromEntries(buildSettingsPanel(payload).groups.flatMap((group: any) => group.fields).map((field: any) => [field.key, field]));
    expect(fields["routing.mode"]).toMatchObject({
      section: "routing", name: "mode", kind: "enum", control: "select", options: ["agentic", "cards"], default: "agentic",
      value: "cards", source: "project", sourceLabel: "project", origin: "/prj/.nirvana/config.yaml", locked: false, writable: true, env: "NIRVANA_ROUTING_MODE",
    });
    expect(typeof fields["routing.mode"].description).toBe("string");
    expect(fields["gauntlet.evaluator"]).toMatchObject({ kind: "string", control: "text", value: "judge-x", sourceLabel: "global", origin: "/home/.nirvana/config.yaml" });
    expect(fields["supervisor.progress_ping_sec"]).toMatchObject({ kind: "number", control: "number", value: 1800, source: "default", sourceLabel: "default", origin: "" });
    expect(fields["budget.default_max_cost_usd"]).toMatchObject({ source: "engine-default", sourceLabel: "engine", origin: "/engine/skills/harness/config.yaml" });
    expect(fields["updates.check"]).toMatchObject({ kind: "boolean", control: "toggle", scopes: ["global"] });
    expect(controlFor("boolean")).toBe("toggle");
    expect(controlFor("enum")).toBe("select");
    expect(controlFor("number")).toBe("number");
    expect(controlFor("string")).toBe("text");
    expect(controlFor("unknown")).toBe("text");
  });

  test("a key pinned by a variable is locked and read-only, with the variable in the reason; read-only mode locks everything", () => {
    const fields = Object.fromEntries(buildSettingsPanel(payload).groups.flatMap((group: any) => group.fields).map((field: any) => [field.key, field]));
    const pinned = fields["multi_target.enabled"];
    expect(pinned).toMatchObject({ locked: true, writable: false, value: false, source: "env", variable: "NIRVANA_MULTI_TARGET_KILL_SWITCH", raw: "1", sourceLabel: "variable NIRVANA_MULTI_TARGET_KILL_SWITCH=1", origin: "" });
    expect(pinned.lockReason).toContain("NIRVANA_MULTI_TARGET_KILL_SWITCH=1");
    expect(lockReason({ source: "project" })).toBe("");
    expect(sourceLabel({ source: "env" })).toBe("environment variable");
    const readOnly = buildSettingsPanel({ ...payload, allow_actions: false });
    expect(readOnly.allowActions).toBe(false);
    expect(readOnly.groups.every((group: any) => group.fields.every((field: any) => field.writable === false))).toBe(true);
    expect(readOnly.groups.flatMap((group: any) => group.fields).filter((field: any) => field.locked).map((field: any) => field.key)).toEqual(["multi_target.enabled"]);
  });

  test("a key missing from values falls back to its default; a malformed payload renders nothing", () => {
    // Two keys of different groups, by name: their place in the schema is not what this checks.
    const partial = buildSettingsPanel({ schema: ["multi_target.enabled", "gauntlet.default_mode"].map((key) => schema.find((spec: any) => spec.key === key)), values: {}, allow_actions: true });
    expect(partial.groups.flatMap((group: any) => group.fields).map((field: any) => [field.key, field.value, field.source])).toEqual([
      ["multi_target.enabled", true, "default"], ["gauntlet.default_mode", "standard", "default"],
    ]);
    expect(buildSettingsPanel(null)).toEqual({ groups: [], files: null, allowActions: false });
    expect(buildSettingsPanel({ schema: [{ key: "nodot" }, null] }).groups).toEqual([]);
  });

  test("controls map their input to the value the API receives and show values as words", () => {
    const toggle = { key: "multi_target.enabled", kind: "boolean", control: "toggle", value: true, scopes: ["global", "project"] };
    const number = { key: "supervisor.progress_ping_sec", kind: "number", control: "number", value: 1800, scopes: ["global", "project"] };
    const text = { key: "gauntlet.evaluator", kind: "string", control: "text", value: "", scopes: ["global", "project"] };
    expect(controlState(toggle)).toBe(true);
    expect(controlState(number)).toBe("1800");
    expect(controlState(text)).toBe("");
    expect(inputValue(toggle, false)).toBe(false);
    expect(inputValue(toggle, "true")).toBe(true);
    expect(inputValue(number, " 7 ")).toBe(" 7 ");
    expect(inputValue(text, null)).toBe("");
    expect(displayValue(toggle)).toBe("on");
    expect(displayValue(toggle, false)).toBe("off");
    expect(displayValue(text)).toBe("(empty)");
    expect(displayValue(number)).toBe("1800");
    expect(displayValue(null, null)).toBe("(unset)");
    expect(defaultScope(toggle)).toBe("project");
    expect(defaultScope(toggle, false)).toBe("global");
    expect(defaultScope({ scopes: ["global"] })).toBe("global");
  });

  test("requests target /api/v1/settings/<key> with the scope, and notices read the API's answer", () => {
    const field = { key: "routing.mode", kind: "enum", control: "select", value: "agentic", scopes: ["global", "project"] };
    expect(writeRequest(field, "project", "cards")).toEqual({ method: "PUT", path: "/api/v1/settings/routing.mode", body: { value: "cards", scope: "project" } });
    expect(unsetRequest(field, "global")).toEqual({ method: "DELETE", path: "/api/v1/settings/routing.mode?scope=global", body: null });
    expect(changeNotice({ key: "routing.mode", scope: "project", path: "/p/config.yaml", from: null, to: "cards", changed: true, effective: { value: "cards", source: "project" } }))
      .toBe("routing.mode = cards written to project (/p/config.yaml)");
    expect(changeNotice({ key: "routing.mode", scope: "global", path: "/g/config.yaml", from: "cards", to: "agentic", changed: true, effective: { value: "cards", source: "project" } }))
      .toBe("routing.mode = agentic written to global (/g/config.yaml) (was cards) · effective value now: cards (project)");
    expect(changeNotice({ key: "routing.mode", scope: "project", path: "/p/config.yaml", from: "cards", to: "cards", changed: false, effective: { value: "cards", source: "project" } }))
      .toBe("routing.mode was already cards in project (/p/config.yaml); nothing changed");
    expect(changeNotice({ key: "routing.mode", scope: "project", path: "/p/config.yaml", from: "cards", to: null, changed: true, effective: { value: "agentic", source: "default" } }))
      .toBe("routing.mode removed from project (/p/config.yaml); was cards · effective value now: agentic (default)");
    expect(changeNotice({ key: "routing.mode", scope: "project", path: "/p/config.yaml", from: null, to: null, changed: false, effective: { value: "agentic", source: "project" } }))
      .toBe("routing.mode was not set in project (/p/config.yaml); nothing changed");
    expect(changeNotice(null)).toBe("");
    expect(problemMessage({ type: "about:blank", title: "Invalid value", detail: 'routing.mode: invalid value "turbo"' }, 400)).toBe('routing.mode: invalid value "turbo"');
    expect(problemMessage({ title: "Forbidden" }, 403)).toBe("Forbidden");
    expect(problemMessage({ error: "actions disabled" }, 403)).toBe("actions disabled");
    expect(problemMessage(null, 500)).toBe("HTTP 500");
  });
});
