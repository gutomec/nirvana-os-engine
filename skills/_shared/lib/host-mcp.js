// host-mcp.js — where the HOST runtime keeps its MCP servers.
//
// A squad never runs an MCP server. It declares one (dependencies.yaml,
// `mcps:`) so the operator knows what the runtime that executes the squad
// (Claude Code, Codex, Antigravity, …) must have configured. This
// module answers one question for that declaration: in which of the host
// configuration files this machine has does a server of that name appear?
// Plain CommonJS so the activator (JS) and the TypeScript callers share it.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** The files each runtime documents for MCP servers, label first. Presence is
 *  a name match inside the file: a `mcpServers` map key (Claude Code,
 *  a project `.mcp.json`) or a `[mcp_servers.<name>]` table (Codex). */
function hostMcpConfigFiles(cwd, homeDir) {
  const home = homeDir || os.homedir();
  const files = [
    ["claude-code (~/.claude.json)", path.join(home, ".claude.json")],
    ["claude-code (~/.claude/settings.json)", path.join(home, ".claude", "settings.json")],
    ["codex (~/.codex/config.toml)", path.join(home, ".codex", "config.toml")],
    ["antigravity (~/.antigravity/settings.json)", path.join(home, ".antigravity", "settings.json")],
  ];
  if (cwd) files.push(["project (.mcp.json)", path.join(cwd, ".mcp.json")]);
  return files;
}

function mentionsServer(text, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // JSON: "name": { … } under mcpServers. TOML: [mcp_servers.name] or [mcp_servers."name"].
  return new RegExp(`"${esc}"\\s*:`).test(text) || new RegExp(`\\[mcp_servers\\.("?)${esc}\\1\\]`).test(text);
}

/** Labels of the host configuration files where a server named `name` appears. */
function mcpConfiguredIn(name, opts) {
  const found = [];
  for (const [label, file] of hostMcpConfigFiles(opts && opts.cwd)) {
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (mentionsServer(text, name)) found.push(label);
  }
  return found;
}

/** Every MCP server the host configuration files name, with where each was
 *  found: the keys of a JSON `mcpServers` map (top level, and the project's
 *  entry under `projects` in ~/.claude.json) and the `[mcp_servers.<name>]`
 *  tables of a TOML file. Reads only; a file that does not parse is skipped. */
function listMcpServers(opts) {
  const cwd = opts && opts.cwd;
  const found = new Map();
  const add = (name, label) => {
    if (!found.has(name)) found.set(name, []);
    if (!found.get(name).includes(label)) found.get(name).push(label);
  };
  for (const [label, file] of hostMcpConfigFiles(cwd, opts && opts.home)) {
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    if (file.endsWith(".toml")) {
      for (const m of text.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]/gm)) add(m[1] || m[2], label);
      continue;
    }
    let json;
    try { json = JSON.parse(text); } catch { continue; }
    const maps = [json && json.mcpServers];
    if (cwd && json && json.projects && typeof json.projects === "object") {
      const project = json.projects[cwd] || json.projects[cwd.replace(/\\/g, "/")];
      maps.push(project && project.mcpServers);
    }
    for (const map of maps) if (map && typeof map === "object") for (const name of Object.keys(map)) add(name, label);
  }
  return [...found].map(([name, configured_in]) => ({ name, configured_in }));
}

/** Normalises the `mcps:` list of a dependencies.yaml: strings or objects. */
function normalizeMcps(mcps) {
  if (!Array.isArray(mcps)) return [];
  const out = [];
  for (const m of mcps) {
    if (typeof m === "string" && m.trim()) out.push({ name: m.trim(), purpose: null, required: false });
    else if (m && typeof m === "object" && typeof m.name === "string" && m.name.trim()) {
      out.push({ name: m.name.trim(), purpose: typeof m.purpose === "string" ? m.purpose : null, required: !!m.required });
    }
  }
  return out;
}

module.exports = { hostMcpConfigFiles, mcpConfiguredIn, listMcpServers, normalizeMcps, _mentionsServer: mentionsServer };
