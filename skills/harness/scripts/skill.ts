#!/usr/bin/env bun
// skill.ts — `nrv skill`: the Agent Skills catalog shared with nirvana-atlas (0.19.23).
//
//   nrv skill list                         the catalog: Atlas's, then Nirvana's own store
//   nrv skill show <id>                    one skill: where it is, its triage, its source
//   nrv skill add <source> [--skill <n>]   keep a skill: through Atlas when installed, else in ~/.nirvana/skills-catalog
//   nrv skill remove <id>                  take it out of the catalog
//   nrv skill search "<keywords>"          the catalog, then skills.sh (a few generic keywords leave the machine)
//
// No skill is ever installed in a runtime. A dispatch copies the ones its work needs and the worker reads them by path.
import {
  addToCatalog, atlasCli, cliAddedBy, findSkill, listCatalog, removeFromCatalog, searchRegistry, splitSpec,
} from "../../_shared/lib/skill-catalog.ts";

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const positional = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--skill" && argv[i - 1] !== "--limit");
const value = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : argv.find(a => a.startsWith(`${name}=`))?.split("=").slice(1).join("="); };
const cmd = positional[0] ?? "list";

const USAGE = `Usage: nrv skill list | show <id> | add <source> [--skill <name>] | remove <id> | search "<keywords>" [--limit <n>]   (every subcommand takes --json)

  A skill lives in a catalog shared with nirvana-atlas, never in Claude Code, Codex or any other runtime.
  A dispatch brings the skills its work needs (nrv dispatch --skill <spec>; skills.select, skills.source, skills.trust)
  and the worker reads them by path; its runtime keeps every tool, MCP server and skill the person installed.

  <source>: a folder, owner/repo[/path] on GitHub, owner/repo#name, a GitHub tree URL or a git URL; a git source
  may end in @<commit> (the full sha) to be read at exactly that commit.`;

function out(data: unknown, text: string): never {
  console.log(json ? JSON.stringify({ ok: true, ...(data as object) }) : text);
  process.exit(0);
}

function fail(message: string, code = 1): never {
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`✗ ${message}`);
  process.exit(code);
}

if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); process.exit(0); }

try {
  switch (cmd) {
    case "list": {
      const skills = listCatalog();
      const atlas = atlasCli() ? "nirvana-atlas is installed: the catalog is shared with it" : "nirvana-atlas is not installed: imports go to ~/.nirvana/skills-catalog";
      out({ skills, atlas: Boolean(atlasCli()) }, skills.length
        ? `${skills.map(s => `${s.id.padEnd(30)} ${s.triage.padEnd(11)} ${s.catalog.padEnd(7)} ${s.what.replace(/\s+/g, " ").slice(0, 90)}`).join("\n")}\n\n${skills.length} skill(s). ${atlas}.`
        : `The catalog is empty. Add one: nrv skill add <owner/repo[/path] | folder>. ${atlas}.`);
    }
    case "show": {
      const id = positional[1];
      if (!id) fail("show needs a skill id: nrv skill list shows them", 2);
      const skill = findSkill(id!);
      if (!skill) fail(`there is no skill "${id}" in the catalog: nrv skill list shows them`, 2);
      out({ skill }, [
        `${skill!.id} ${skill!.version} (${skill!.catalog} catalog)`,
        `  ${skill!.what}`,
        skill!.not_for ? `  not for: ${skill!.not_for}` : "",
        `  triage: ${skill!.triage}${skill!.selectable ? "" : " (quarantined: not used until released)"}`,
        skill!.needs_runtime ? "  ships hooks or a plugin: a run uses its instructions and files only" : "",
        `  source: ${skill!.source ?? "unknown"} · license: ${skill!.license ?? "none declared"} (${skill!.license_class})`,
        skill!.added_at || skill!.added_by ? `  added: ${skill!.added_at ?? "date unknown"}${skill!.added_by ? ` via ${skill!.added_by.via}${skill!.added_by.process ? ` (${skill!.added_by.process})` : ""}` : ""}` : "",
        `  ${skill!.path}`,
      ].filter(Boolean).join("\n"));
    }
    case "add": {
      const spec = positional[1];
      if (!spec) fail("add needs a source: a folder, owner/repo[/path] or a git URL", 2);
      const { source, skill } = splitSpec(spec!);
      const added = addToCatalog(source, { skill: value("--skill") ?? skill, addedBy: cliAddedBy() });
      const findings = added.findings.map(f => `  - ${f.level}: ${f.rule} (${f.file}:${f.line})`).join("\n");
      out({ added }, `Added ${added.id} ${added.version} to the ${added.catalog === "atlas" ? "shared (nirvana-atlas)" : "Nirvana"} catalog. Triage: ${added.triage}.${findings ? `\n${findings}` : ""}${added.triage === "quarantined" ? "\nIt is not used until released in the catalog." : ""}`);
    }
    case "remove": {
      const id = positional[1];
      if (!id) fail("remove needs a skill id", 2);
      const removed = removeFromCatalog(id!);
      out({ removed }, `Removed ${removed.id} from the ${removed.catalog} catalog.`);
    }
    case "search": {
      const query = positional.slice(1).join(" ").trim();
      if (!query) fail('search needs keywords: nrv skill search "pdf forms"', 2);
      const words = query.toLowerCase().split(/\s+/);
      const local = listCatalog().filter(s => words.some(w => `${s.id} ${s.what}`.toLowerCase().includes(w)));
      const remote = await searchRegistry(query, { limit: Number(value("--limit") ?? 5) });
      out({ catalog: local, registry: remote }, [
        local.length ? `In the catalog:\n${local.map(s => `  ${s.id} — ${s.what.replace(/\s+/g, " ").slice(0, 100)}`).join("\n")}` : "Nothing in the catalog.",
        remote.unreachable ? `skills.sh: ${remote.unreachable}` : remote.hits.length
          ? `On skills.sh:\n${remote.hits.map(h => `  ${h.spec}  (${h.installs} installs)  ${h.url}`).join("\n")}\n\nUse one in a run with --skill <spec>, or keep it with nrv skill add <spec>.`
          : "Nothing on skills.sh.",
      ].join("\n\n"));
    }
    default:
      fail(`unknown subcommand "${cmd}"\n${USAGE}`, 2);
  }
} catch (e) {
  fail((e as Error).message);
}
