// claude-deny-rules.ts — the dotenv deny rules `nrv init` keeps in a project's
// `.claude/settings.json`.
//
// Claude Code applies `permissions.deny` before the folder is trusted, to Read
// and to the shell alike. A layer, not the guarantee: file ownership and the
// child-env allowlist are. A Read refusal covers its Write and Edit too, so an
// agent creates and fills these files with `nrv env` (env.ts). It lives here, not in init-project.ts, because a
// blueprint that brings its own `.claude/settings.json` must get the rules back
// after its copy lands, at `nrv init --blueprint` and at `nrv blueprint update`.
import * as fs from "node:fs";
import * as path from "node:path";
import { log } from "./bun-helpers.ts";

/** The rules `nrv init` writes into `<target>/.claude/settings.json`
 *  (`permissions.deny`), merged into whatever the project already has. */
export const CLAUDE_DENY_RULES = ["Read(./.env)", "Read(./.env.*)", "Read(./**/.env)", "Read(./**/.env.*)"];

/** Merge the rules in; true when the file was written. A file that is not a
 *  JSON object is left alone, with a warning. */
export function ensureClaudeDenyRules(target: string): boolean {
  const dir = path.join(target, ".claude");
  const file = path.join(dir, "settings.json");
  let settings: any = {};
  if (fs.existsSync(file)) {
    try { settings = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { log.warn(`not valid JSON, left alone: ${file}`); return false; }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) { log.warn(`unexpected shape, left alone: ${file}`); return false; }
  }
  const perms = (settings.permissions && typeof settings.permissions === "object") ? settings.permissions : (settings.permissions = {});
  const deny: string[] = Array.isArray(perms.deny) ? perms.deny : (perms.deny = []);
  const missing = CLAUDE_DENY_RULES.filter((r) => !deny.includes(r));
  if (!missing.length) { log.info(`dotenv deny rules already present: ${file}`); return false; }
  deny.push(...missing);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n", "utf8");
  log.ok(`wrote dotenv deny rules (${missing.length}) to ${file}`);
  return true;
}
