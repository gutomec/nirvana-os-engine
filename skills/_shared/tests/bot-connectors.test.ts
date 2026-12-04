// bot-connectors.test.ts — a bot's connectors: what Claude Code says it
// offers, how a tool is matched to its connector, what a bot.yaml may hold,
// and the rules a claude-code run gets for them.
import { describe, expect, test } from "bun:test";
import {
  claudeConnectorRules, connectorLabel, connectorOfTool, connectorToolPrefix, parseClaudeMcpList, parseInitStatuses, readConnectors,
} from "../lib/bot-connectors.ts";

// `claude mcp list` as Claude Code 2.1.336 prints it.
const LISTED = [
  "Checking MCP server health…",
  "",
  "claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp - ✔ Connected",
  "claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected",
  "claude.ai CData Connect AI: https://mcp.cloud.cdata.com/mcp - ! Needs authentication",
  "plugin:engineering:slack: https://mcp.slack.com/mcp (HTTP) - ! Needs authentication",
  "plugin:engineering:gmail:  (HTTP) - - Not configured",
  "plugin:data:definite: https://api.definite.app (HTTP) - ✘ Failed to connect — MCP endpoint not found at https://api.definite.app. Check the URL in your MCP config.",
  "local-notes: /usr/local/bin/notes-mcp --stdio - ✔ Connected",
  "plain: http://example.com/mcp - ✔ Connected",
].join("\n");

describe("what the runtime offers", () => {
  test("claude mcp list: names, URLs, statuses and sources; nothing to start and a plain-http remote are left out", () => {
    expect(parseClaudeMcpList(LISTED)).toEqual([
      { name: "claude.ai Claude Docs", url: "https://api.anthropic.com/v1/pages/mcp", status: "connected", source: "claude.ai" },
      { name: "claude.ai Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", status: "connected", source: "claude.ai" },
      { name: "claude.ai CData Connect AI", url: "https://mcp.cloud.cdata.com/mcp", status: "needs-auth", source: "claude.ai" },
      { name: "plugin:engineering:slack", url: "https://mcp.slack.com/mcp", status: "needs-auth", source: "plugin" },
      { name: "plugin:data:definite", url: "https://api.definite.app", status: "failed", source: "plugin" },
      { name: "local-notes", url: null, status: "connected", source: "local" },
    ]);
  });

  test("the init line of a stream-json run says which are signed in", () => {
    const init = JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "claude.ai Gmail", status: "needs-auth" }, { name: "claude.ai Claude Docs", status: "connected" }, { name: "odd", status: "sleeping" }] });
    expect(parseInitStatuses(init)).toEqual(new Map([["claude.ai Gmail", "needs-auth"], ["claude.ai Claude Docs", "connected"], ["odd", "unknown"]]));
    expect(parseInitStatuses(JSON.stringify({ type: "system", subtype: "hook_started" }))).toBeNull();
    expect(parseInitStatuses("not json")).toBeNull();
  });
});

describe("a bot's connectors", () => {
  test("a bot.yaml keeps only valid ones: a name, ask or allowed, and an https URL (http only on this computer)", () => {
    expect(readConnectors([
      { name: "claude.ai Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", access: "ask" },
      { name: "local-notes", access: "allowed" },
      { name: "dev", url: "http://localhost:3000/mcp", access: "allowed" },
      { name: "plain", url: "http://example.com/mcp", access: "ask" },
      { name: "claude.ai Gmail", url: "https://other.example/mcp", access: "allowed" },
      { name: "no access", url: "https://a.example/mcp" },
      { name: "bad access", access: "always" },
      { name: "two\nlines", access: "ask" },
      "a string",
    ])).toEqual([
      { name: "claude.ai Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", access: "ask" },
      { name: "local-notes", access: "allowed" },
      { name: "dev", url: "http://localhost:3000/mcp", access: "allowed" },
    ]);
    expect(readConnectors(undefined)).toEqual([]);
    expect(readConnectors({ name: "x" })).toEqual([]);
  });

  test("a tool is matched to its connector as Claude Code names it; the longer name wins", () => {
    expect(connectorToolPrefix("claude.ai Google Drive")).toBe("mcp__claude_ai_Google_Drive");
    expect(connectorToolPrefix("plugin:engineering:google calendar")).toBe("mcp__plugin_engineering_google_calendar");
    const connectors = readConnectors([
      { name: "claude.ai Google", url: "https://g.example/mcp", access: "allowed" },
      { name: "claude.ai Google Drive", url: "https://drivemcp.googleapis.com/mcp/v1", access: "ask" },
      { name: "local-notes", access: "allowed" },
    ]);
    expect(connectorOfTool("mcp__claude_ai_Google_Drive__search", connectors)?.name).toBe("claude.ai Google Drive");
    expect(connectorOfTool("mcp__claude_ai_Google__search", connectors)?.name).toBe("claude.ai Google");
    expect(connectorOfTool("mcp__local-notes__read", connectors)?.name).toBe("local-notes");
    expect(connectorOfTool("mcp__claude_ai_Google_Drive__", connectors)).toBeNull();
    expect(connectorOfTool("mcp__claude_ai_Gmail__send", connectors)).toBeNull();
    expect(connectorOfTool("Bash", connectors)).toBeNull();
  });

  test("the rules of a claude-code run: remote servers by URL, local ones by name; ask and allow by prefix", () => {
    const rules = claudeConnectorRules(readConnectors([
      { name: "claude.ai Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", access: "ask" },
      { name: "local-notes", access: "allowed" },
    ]));
    expect(rules).toEqual({
      allowedMcpServers: [{ serverUrl: "https://gmailmcp.googleapis.com/mcp/v1" }, { serverName: "local-notes" }],
      ask: ["mcp__claude_ai_Gmail"],
      allow: ["mcp__local-notes"],
    });
  });

  test("the names a person reads", () => {
    expect(connectorLabel("claude.ai Gmail")).toBe("Gmail");
    expect(connectorLabel("plugin:engineering:slack")).toBe("slack");
    expect(connectorLabel("local-notes")).toBe("local-notes");
  });
});
