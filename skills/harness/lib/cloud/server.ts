// server.ts — the cloud door: an MCP server over HTTP for agents that run in
// their maker's cloud. `nrv cloud start` runs it, behind a proxy that holds the
// certificate (Caddy, nginx, Tailscale Funnel, ngrok).
//
// It listens on this computer alone, or on a private address of it. Everything
// but the sign-in and its public descriptions needs an agent's key or a
// sign-in made with it. Every answer is one JSON document: nothing is kept
// between requests, so a restart ends no conversation.
import { randomBytes } from "node:crypto";
import { McpServer, PROTOCOL_LEGACY, PROTOCOL_MODERN } from "../mcp-server.ts";
import { contentTypeFor } from "../serve/artifacts.ts";
import { INBOX_POLL_MS } from "./inbox.ts";
import { signInPage } from "./page.ts";
import { agentOrigin, OAuthProblem, SCOPE, SignIn } from "./signin.ts";
import { cloudDir, loadDoor, noteActivity, rateOf, sha256, signed, type Door, type DoorAgent } from "./store.ts";
import { callDoorTool, DOOR_INSTRUCTIONS, doorToolsFor, followWorks, type DoorTools } from "./tools.ts";

const BODY_MAX = 1024 * 1024;
const FORM_MAX = 16 * 1024;
/** Wrong keys in ten minutes, from everyone, before the door only says "wait". A right key always passes: it has 256 random bits, so nobody guesses one, and nobody else's tries may lock the person out. */
const TRIES_MAX = 10;
const TRIES_MS = 10 * 60_000;
const LINK_MS = 30 * 60_000;
const LINKS_MAX = 500;
/** Handshake versions the tools work the same in. */
const LEGACY_VERSIONS = [PROTOCOL_LEGACY, "2025-06-18", "2025-03-26"];
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

export interface DoorServerOptions {
  dir?: string;
  door?: () => Door | null;
  now?: () => number;
  tools?: Pick<DoorTools, "start" | "library" | "earlyMs">;
  /** How often the open door looks at the works its agents asked for (a minute). */
  pollMs?: number;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
const plain = (status: number, text: string, headers: Record<string, string> = {}) => new Response(`${text}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

class TooLarge extends Error {}

/** The body, read up to a ceiling whatever its header says. */
async function bodyOf(request: Request, max: number): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > max) throw new TooLarge();
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > max) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function formOf(request: Request): Promise<URLSearchParams> {
  const raw = await bodyOf(request, FORM_MAX);
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return new URLSearchParams(raw);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return new URLSearchParams(Object.entries(parsed ?? {}).map(([name, value]) => [name, String(value)]));
}

/** The secret a request brings: a bearer token, or the headers some agents use for a key. */
function secretOf(headers: Headers): string | null {
  const bearer = /^Bearer\s+(\S{1,400})$/i.exec(headers.get("authorization") ?? "")?.[1];
  const key = bearer ?? headers.get("x-api-key") ?? headers.get("x-auth-token");
  return key && key.length <= 400 ? key.trim() : null;
}

export class DoorServer {
  private dir: string;
  private readDoor: () => Door | null;
  private now: () => number;
  private signIn: SignIn;
  private wrong: number[] = [];
  private links = new Map<string, { agent: string; key: string; file: string; name: string; expires: number }>();
  /** Each agent's calls of the last minute, and when the activity last said it was stopped for too many. */
  private calls = new Map<string, number[]>();
  private limited = new Map<string, number>();
  /** Requests being answered: a restart for a new version waits for none. */
  busy = 0;

  constructor(private options: DoorServerOptions = {}) {
    this.dir = options.dir ?? cloudDir();
    this.readDoor = options.door ?? (() => loadDoor(this.dir));
    this.now = options.now ?? Date.now;
    this.signIn = new SignIn(() => this.door(), this.dir, this.now);
  }

  /**
   * One look at the works the agents asked for, and what changed goes to their inboxes. With no door to read,
   * nothing is let go: a removed agent's notices go at the next look that reads the door.
   */
  followRound(): void {
    try {
      const door = this.readDoor();
      if (door) followWorks(door.agents, this.dir);
    } catch (error) { console.error(`the door could not look at the works: ${(error as Error).message}`); }
  }

  private door(): Door {
    const door = this.readDoor();
    if (!door?.address) throw new Error("the door has no address: run `nrv cloud open --address https://…`");
    return door;
  }

  async handle(request: Request): Promise<Response> {
    this.busy++;
    let response: Response;
    try {
      response = await this.route(request, this.door());
    } catch (error) {
      if (error instanceof TooLarge) response = plain(413, "Too large.");
      else if (error instanceof OAuthProblem) response = json(400, { error: error.code, error_description: error.message });
      else {
        noteActivity({ agent: "-", what: "error", ok: false, detail: (error as Error).message }, this.dir);
        response = plain(500, "The door failed. `nrv cloud log` on the server says why.");
      }
    } finally { this.busy--; }
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  }

  private async route(request: Request, door: Door): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    // A page on somebody's own domain pointed at this computer brings that domain's name: refused.
    const host = (request.headers.get("host") ?? url.host).toLowerCase();
    if (![new URL(door.address!).host, `${door.bind}:${door.port}`, `127.0.0.1:${door.port}`, `localhost:${door.port}`].includes(host)) return plain(421, "This door answers only at its own address.");

    const read = method === "GET" || method === "HEAD";
    const route = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
    if (read && route === "/health") {
      const asked = url.searchParams.get("n") ?? "";
      return json(200, { ok: true, door: "nirvana", ...(/^[0-9a-f]{16,64}$/.test(asked) ? { proof: signed(door, "health", asked) } : {}) });
    }
    if (read && (route === "/.well-known/oauth-protected-resource" || route === "/.well-known/oauth-protected-resource/mcp")) {
      return json(200, { resource: `${door.address}/mcp`, authorization_servers: [door.address], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Nirvana-OS" });
    }
    if (read && ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp", "/.well-known/openid-configuration"].includes(route)) {
      return json(200, {
        issuer: door.address, authorization_endpoint: `${door.address}/oauth/authorize`, token_endpoint: `${door.address}/oauth/token`, registration_endpoint: `${door.address}/oauth/register`,
        response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"], scopes_supported: [SCOPE], authorization_response_iss_parameter_supported: true,
      });
    }
    if (route === "/oauth/register" && method === "POST") {
      let body: unknown;
      try { body = JSON.parse(await bodyOf(request, FORM_MAX)); } catch (error) { if (error instanceof TooLarge) throw error; throw new OAuthProblem("invalid_client_metadata", "Send JSON."); }
      return json(201, this.signIn.register(body));
    }
    if (route === "/oauth/authorize" && (read || method === "POST")) return this.authorize(request, read ? url.searchParams : await formOf(request));
    if (route === "/oauth/token" && method === "POST") return json(200, this.signIn.token(await formOf(request)), { Pragma: "no-cache" });
    if (read && route.startsWith("/files/")) return this.file(door, route.slice("/files/".length));
    if (route === "/mcp") return this.mcp(request, door);
    return plain(404, "Nothing here.");
  }

  // ── the sign-in page ───────────────────────────────────────────────

  private authorize(request: Request, query: URLSearchParams): Response {
    const language = request.headers.get("accept-language");
    let asked;
    try { asked = this.signIn.asked(query); } catch (error) {
      if (error instanceof OAuthProblem) return signInPage(query, language, { refusal: error.message }, 400);
      throw error;
    }
    if (request.method !== "POST") return signInPage(query, language, { asked }, 200);
    const go = (to: string) => new Response(null, { status: 303, headers: { Location: to } });
    if (query.get("decision") === "cancel") return go(this.signIn.back(asked, { error: "access_denied" }));
    const allowed = this.signIn.allow(asked, query.get("key") ?? "");
    if (allowed) {
      noteActivity({ agent: allowed.agent.id, what: "sign-in", ok: true, detail: new URL(asked.redirect).host }, this.dir);
      return go(allowed.to);
    }
    const slow = this.wrongKey("sign-in page");
    return signInPage(query, language, { asked, problem: slow ? "slow" : "wrong" }, slow ? 429 : 401);
  }

  /** Counts a wrong key; true when there were too many lately. The first of a run is noted, then the one that closes the door. */
  private wrongKey(where: string): boolean {
    const now = this.now();
    this.wrong = this.wrong.filter(at => now - at < TRIES_MS);
    if (this.wrong.length > TRIES_MAX) return true;
    this.wrong.push(now);
    if (this.wrong.length === 1 || this.wrong.length === TRIES_MAX + 1) noteActivity({ agent: "-", what: "wrong key", ok: false, detail: this.wrong.length === 1 ? where : `more than ${TRIES_MAX} in ten minutes` }, this.dir);
    return this.wrong.length > TRIES_MAX;
  }

  // ── the files that are not text ────────────────────────────────────

  private link(agent: DoorAgent, file: string, name: string): string {
    const now = this.now();
    for (const [digest, link] of this.links) if (link.expires <= now) this.links.delete(digest);
    if (this.links.size >= LINKS_MAX) this.links.delete(this.links.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    this.links.set(sha256(token), { agent: agent.uid, key: agent.key.id, file, name, expires: now + LINK_MS });
    return `${this.door().address}/files/${token}/${encodeURIComponent(name)}`;
  }

  private file(door: Door, rest: string): Response {
    const link = this.links.get(sha256(rest.split("/")[0] ?? ""));
    // The agent it was made for may have been removed since.
    if (!link || link.expires <= this.now() || !door.agents.some(agent => agent.uid === link.agent && agent.key.id === link.key)) return plain(404, "This link has ended. Ask the agent for a new one.");
    const ascii = link.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return new Response(Bun.file(link.file), {
      headers: {
        "Content-Type": contentTypeFor(link.file),
        "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(link.name)}`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  }

  // ── MCP ────────────────────────────────────────────────────────────

  /** A key past its calls of the minute waits, told how long; the activity says so once a minute, not once a call. */
  private tooMany(agent: DoorAgent): Response | null {
    const rate = rateOf(agent);
    if (rate === null) return null;
    const now = this.now();
    const recent = (this.calls.get(agent.uid) ?? []).filter(at => now - at < 60_000);
    if (recent.length < rate) {
      recent.push(now);
      this.calls.set(agent.uid, recent);
      return null;
    }
    this.calls.set(agent.uid, recent);
    const wait = Math.max(1, Math.ceil((recent[0]! + 60_000 - now) / 1000));
    if (now - (this.limited.get(agent.uid) ?? 0) >= 60_000) {
      this.limited.set(agent.uid, now);
      noteActivity({ agent: agent.id, what: "rate_limit", ok: false, detail: `more than ${rate} calls a minute` }, this.dir);
    }
    return json(429, { jsonrpc: "2.0", id: null, error: { code: -32029, message: `Too many calls: this key may make ${rate} a minute. Try again in ${wait} s.` } }, { "Retry-After": String(wait) });
  }

  private async mcp(request: Request, door: Door): Promise<Response> {
    const origin = request.headers.get("origin");
    if (origin && !agentOrigin(origin)) return plain(403, "This page may not call the door.");
    const secret = secretOf(request.headers);
    const agent = secret ? this.signIn.agentOf(secret) : null;
    if (!agent) {
      const slow = secret ? this.wrongKey("mcp") : false;
      const challenge = `Bearer ${secret ? 'error="invalid_token", ' : ""}resource_metadata="${door.address}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`;
      return json(slow ? 429 : 401, { error: secret ? "invalid_token" : "unauthorized", error_description: "Sign in, or send this agent's key as Authorization: Bearer." }, slow ? { "Retry-After": "600" } : { "WWW-Authenticate": challenge });
    }
    if (request.method !== "POST") return plain(405, "Send MCP messages with POST.", { Allow: "POST" });
    const stopped = this.tooMany(agent);
    if (stopped) return stopped;
    const raw = await bodyOf(request, BODY_MAX);
    const refused = (status: number, code: number, message: string, id: unknown = null) => json(status, { jsonrpc: "2.0", id, error: { code, message } });
    let message: { id?: unknown; method?: unknown; params?: Record<string, any> };
    try { message = JSON.parse(raw); } catch { return refused(400, -32700, "Parse error"); }
    if (!message || typeof message !== "object" || Array.isArray(message)) return refused(400, -32600, "Send one JSON-RPC message per request.");
    const wrong = headerProblem(request.headers, message);
    if (wrong) return refused(400, wrong.code, wrong.message, message.id ?? null);

    const lines: string[] = [];
    const server = new McpServer({
      write: line => lines.push(line),
      log: () => { /* what each call did is in the activity list */ },
      door: {
        tools: doorToolsFor(agent), instructions: DOOR_INSTRUCTIONS, legacyVersions: LEGACY_VERSIONS,
        call: (name, args, ctx) => callDoorTool(agent, name, args, ctx, { dir: this.dir, link: (...of) => this.link(...of), ...this.options.tools }),
      },
    });
    request.signal.addEventListener("abort", () => server.abortAll(), { once: true });
    server.handleLine(JSON.stringify(message));
    await server.drain();
    const answer = lines.map(line => JSON.parse(line) as { id?: unknown; error?: { code?: number } }).find(line => "id" in line);
    if (!answer) return new Response(null, { status: 202 });
    return json(answer.error?.code === UNSUPPORTED_VERSION ? 400 : 200, answer);
  }
}

/** The headers a request must carry beside its body, by its era. The body says which. */
function headerProblem(headers: Headers, message: { method?: unknown; params?: Record<string, any> }): { code: number; message: string } | null {
  const asked = headers.get("mcp-protocol-version");
  const claimed = message.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (typeof claimed !== "string") {
    if (asked && message.method !== "initialize" && ![...LEGACY_VERSIONS, PROTOCOL_MODERN].includes(asked)) return { code: -32600, message: `MCP-Protocol-Version ${asked.slice(0, 40)} is not supported.` };
    return null;
  }
  if (asked !== claimed) return { code: HEADER_MISMATCH, message: "MCP-Protocol-Version does not match the body." };
  if (headers.get("mcp-method") !== message.method) return { code: HEADER_MISMATCH, message: "Mcp-Method does not match the body." };
  if (message.method !== "tools/call") return null;
  const name = headers.get("mcp-name")?.trim();
  const decoded = name && /^=\?base64\?(.*)\?=$/.exec(name);
  if ((decoded ? Buffer.from(decoded[1]!, "base64").toString("utf8") : name) !== message.params?.name) return { code: HEADER_MISMATCH, message: "Mcp-Name does not match the body." };
  return null;
}

/** Listens where the door says. The proxy in front holds the certificate. */
export function listen(door: Door, options: DoorServerOptions = {}): { server: ReturnType<typeof Bun.serve>; door: DoorServer } {
  const handler = new DoorServer(options);
  const server = Bun.serve({
    hostname: door.bind, port: door.port, maxRequestBodySize: BODY_MAX,
    // work_status waits up to 45 s without a byte.
    idleTimeout: 120,
    fetch: request => handler.handle(request),
  });
  // An agent's works are followed while nobody asks: what changed waits in its inbox.
  setInterval(() => handler.followRound(), options.pollMs ?? INBOX_POLL_MS).unref();
  return { server, door: handler };
}
