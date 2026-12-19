// creation-refusal.test.ts — work in progress makes no team in the library.
//
// A business at work, a squad it handed a part to, a runtime called for a piece
// and a decision step run every command that creates a squad, a business, a
// blueprint or a bot, and get a refusal with nothing written. The person's own
// session, and a squad they called by name, are not refused; nor is a squad
// written as the work's delivery. Real processes in a temporary home.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { creationRefusal, underBusiness } from "../../_shared/lib/dispatch-depth.ts";
import { makeSandbox, SKILLS } from "./helpers/blueprint-sandbox.ts";

const sb = makeSandbox("nrv-creation-refusal-");
afterAll(() => sb.dispose());
const DESCRIPTION = "Closes the month and states its total in one page.";
const COMMANDS: Array<[string, string[]]> = [
  ["_shared/scripts/scaffold.ts", ["squad", "made-inside", "--description", DESCRIPTION, "--global"]],
  ["_shared/scripts/scaffold.ts", ["business", "made-inside", "--description", DESCRIPTION, "--global"]],
  ["squads/scripts/init-squad.ts", [path.join(sb.nirvanaHome, "squads", "made-inside"), "--name", "made-inside", "--description", DESCRIPTION]],
  ["businesses/scripts/init-business.ts", ["made-inside", "--non-interactive", "--template", "solo", "--description", DESCRIPTION]],
  ["harness/scripts/blueprint.ts", ["new", "made-inside"]],
  ["harness/scripts/bot.ts", ["create", "Made Inside"]],
];
const run = (script: string, args: string[], env: Record<string, string>) => {
  const r = spawnSync(process.execPath, [path.join(SKILLS, script), ...args], { cwd: sb.root, env: { ...sb.env, BOTS_DIR: path.join(sb.nirvanaHome, "bots"), ...env }, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, text: `${r.stdout}${r.stderr}` };
};
/** Every folder the commands would have made. */
const made = () => ["squads", "businesses", "blueprints", "bots"].flatMap((kind) => {
  const dir = path.join(sb.nirvanaHome, kind);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith("made")) : [];
});

describe("who may add a team to the library", () => {
  for (const [who, env] of [
    ["a business", { NIRVANA_DISPATCH_ROLE: "solo" }],
    ["a seat of a business", { NIRVANA_DISPATCH_ROLE: "employee" }],
    ["a squad a business opened", { NIRVANA_DISPATCH_ROLE: "squad", NIRVANA_UNDER_BUSINESS: "1" }],
    ["a runtime called for a piece", { NIRVANA_DISPATCH_ROLE: "exec" }],
  ] as Array<[string, Record<string, string>]>) {
    test(`${who} creates no squad, business, blueprint or bot`, () => {
      for (const [script, args] of COMMANDS) {
        const r = run(script, args, env);
        expect(r.code, `${script} ${args.join(" ")}\n${r.text}`).not.toBe(0);
        expect(r.text).toContain("work in progress makes no");
      }
      expect(made()).toEqual([]);
    }, 120_000);
  }

  test("a runtime called for a piece hands it to no bot", () => {
    const r = run("harness/scripts/bot.ts", ["ask", "Luna", "make the cover"], { NIRVANA_DISPATCH_ROLE: "exec" });
    expect(r.code).not.toBe(0);
    expect(r.text).toContain("makes its piece itself");
  }, 60_000);

  test("a squad that is what the work delivers is written in the work's folder, and nowhere else", () => {
    const work = path.join(sb.root, "work");
    const env = { NIRVANA_DISPATCH_ROLE: "solo", NIRVANA_WORK_FOLDER: work };
    const target = path.join(work, "deliverables", "month-close");
    const r = run("squads/scripts/init-squad.ts", [target, "--name", "month-close", "--description", DESCRIPTION], env);
    expect(r.code, r.text).toBe(0);
    expect(fs.existsSync(path.join(target, "squad.yaml"))).toBe(true);
    expect(creationRefusal("squad", path.join(work, "..", "squads", "x"), env)).toContain("refused");
    expect(creationRefusal("squad", work, env)).toContain("refused");
  }, 60_000);

  test("the person's own session and a squad they called by name are not refused", () => {
    expect(creationRefusal("squad", undefined, {})).toBeNull();
    expect(creationRefusal("squad", undefined, { NIRVANA_DISPATCH_ROLE: "squad" })).toBeNull();
    const r = run("_shared/scripts/scaffold.ts", ["squad", "made-by-the-person", "--description", DESCRIPTION, "--global"], {});
    expect(r.code, r.text).toBe(0);
    expect(made()).toEqual(["made-by-the-person"]);
  }, 60_000);

  test("what a business opens keeps working for it", () => {
    expect(underBusiness("solo", {})).toBe(true);
    expect(underBusiness("squad", {})).toBe(false);
    expect(underBusiness("squad", { NIRVANA_UNDER_BUSINESS: "1" })).toBe(true);
  });
});
