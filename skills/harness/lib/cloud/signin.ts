// signin.ts — who may come through the cloud door.
//
// Two ways in, both of one agent alone: its key sent with each request, or an
// OAuth 2.1 sign-in (authorization code with PKCE) in which the person pastes
// that key on this door's own page. The rules, each with a test:
//
//   · A sign-in goes back only to the agent's own sites, or to an app on the
//     person's computer, and only with the key of that agent.
//   · Codes live one minute and work once. Access lasts an hour. A refresh
//     token is changed at every use, and one used twice ends the sign-in.
//   · A sign-in belongs to a key: a new key, or a removed agent, ends it at
//     the next request.
//   · Registration keeps nothing: the client id carries what was registered,
//     signed, so nobody fills the disk with registrations.
//   · The door never fetches an address it was given (no client metadata
//     documents), so it cannot be used to reach inside this network.
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { agentOfKey, cloudDir, readJson, sameDigest, sha256, signed, writePrivate, type AgentKind, type Door, type DoorAgent } from "./store.ts";

export const SCOPE = "nirvana";
export const ACCESS_S = 3600;
const REFRESH_MS = 90 * 24 * 3600_000;
const CODE_MS = 60_000;
/** A refresh whose answer was lost on the way may be asked again this soon. */
const RETRY_MS = 60_000;
const CODES_MAX = 200;
const TOKENS_PER_AGENT = 200;

/** The sites a sign-in may go back to, and every name under them. */
export const AGENT_SITES: Record<AgentKind, readonly string[]> = {
  muse: ["muse.ai", "meta.ai"],
  grok: ["grok.com", "x.ai"],
  chatgpt: ["chatgpt.com", "openai.com"],
  claude: ["claude.ai", "claude.com"],
  other: [],
};
/** Exact addresses besides: Grok Bot signs in through Cursor's cloud. */
export const AGENT_CALLBACKS: Partial<Record<AgentKind, readonly string[]>> = { grok: ["https://www.cursor.com/agents/mcp/oauth/callback"] };

const onSite = (host: string, sites: readonly string[]) => sites.some(site => host === site || host.endsWith(`.${site}`));

/** Which agents a sign-in may go back to at this address; none when it is nobody's. "here" is an app on the person's computer. */
export function agentsOfRedirect(uri: string): AgentKind[] | "here" | null {
  if (uri.length > 500) return null;
  let url: URL;
  try { url = new URL(uri); } catch { return null; }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === "http:") return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? "here" : null;
  if (url.protocol !== "https:" || url.port) return null;
  const kinds = (Object.keys(AGENT_SITES) as AgentKind[]).filter(kind => onSite(url.hostname, AGENT_SITES[kind]) || AGENT_CALLBACKS[kind]?.includes(uri));
  return kinds.length ? kinds : null;
}

/** Whether a page of this origin may call the door from a browser: the agents' own sites. */
export function agentOrigin(origin: string): boolean {
  let url: URL;
  try { url = new URL(origin); } catch { return false; }
  return url.protocol === "https:" && !url.port && Object.values(AGENT_SITES).some(sites => onSite(url.hostname, sites));
}

interface Client { redirects: string[]; name: string }

interface TokenRow {
  digest: string;
  /** The agent and the key it was signed in with. */
  agent: string;
  key: string;
  client: string;
  /** Every token of one sign-in, so all end together. */
  family: string;
  kind: "access" | "refresh";
  expires: number;
  /** A refresh token already changed for a new one, and when. */
  used?: number;
}

interface Code { agent: string; key: string; client: string; redirect: string; challenge: string; expires: number }

export interface Asked { client: string; name: string; redirect: string; kinds: AgentKind[] | "here"; challenge: string; state: string | null }

export class OAuthProblem extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export class SignIn {
  private codes = new Map<string, Code>();
  private file: string;

  constructor(private door: () => Door, dir: string = cloudDir(), private now: () => number = Date.now) {
    this.file = path.join(dir, "tokens.json");
  }

  // ── who a request is from ──────────────────────────────────────────

  /** The agent of a key or of an access token, if it may still come in. */
  agentOf(secret: string): DoorAgent | null {
    const door = this.door();
    const byKey = agentOfKey(door, secret);
    if (byKey) return byKey;
    const digest = sha256(secret);
    const row = this.rows().find(item => item.kind === "access" && sameDigest(item.digest, digest));
    if (!row || row.expires <= this.now()) return null;
    return this.holder(door, row);
  }

  /** The agent a token was given to, while it has the same key. */
  private holder(door: Door, row: Pick<TokenRow, "agent" | "key">): DoorAgent | null {
    return door.agents.find(agent => agent.uid === row.agent && agent.key.id === row.key) ?? null;
  }

  // ── registration ───────────────────────────────────────────────────

  register(body: unknown): Record<string, unknown> {
    const asked = (body && typeof body === "object" ? body : {}) as { redirect_uris?: unknown; client_name?: unknown };
    const redirects = Array.isArray(asked.redirect_uris) ? asked.redirect_uris.filter((uri): uri is string => typeof uri === "string") : [];
    if (!redirects.length || redirects.length > 10) throw new OAuthProblem("invalid_redirect_uri", "Register with one to ten redirect_uris.");
    if (redirects.some(uri => !agentsOfRedirect(uri))) throw new OAuthProblem("invalid_redirect_uri", "A sign-in goes back only to Muse, Grok, ChatGPT, Claude or an app on the person's computer. Other agents send their key with each request.");
    const name = typeof asked.client_name === "string" ? asked.client_name.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 60) : "";
    const payload = Buffer.from(JSON.stringify({ redirects, name } satisfies Client), "utf8").toString("base64url");
    return {
      client_id: `${payload}.${signed(this.door(), "client", payload)}`,
      client_id_issued_at: Math.floor(this.now() / 1000),
      redirect_uris: redirects,
      ...(name ? { client_name: name } : {}),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    };
  }

  private client(id: string): Client | null {
    const [payload, proof, rest] = id.split(".");
    if (!payload || !proof || rest !== undefined || !sameDigest(proof, signed(this.door(), "client", payload))) return null;
    try { return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Client; } catch { return null; }
  }

  // ── the page ───────────────────────────────────────────────────────

  /** What a sign-in asks, checked before anything is shown. A problem is told on the page, never by sending the person on. */
  asked(query: URLSearchParams): Asked {
    const one = (name: string) => query.get(name) ?? "";
    const client = this.client(one("client_id"));
    if (!client) throw new OAuthProblem("invalid_client", "The agent is not registered with this door. Remove the connector in the agent and add it again.");
    const redirect = one("redirect_uri") || (client.redirects.length === 1 ? client.redirects[0]! : "");
    const kinds = client.redirects.includes(redirect) ? agentsOfRedirect(redirect) : null;
    if (!kinds) throw new OAuthProblem("invalid_redirect_uri", "The address to go back to is not the one the agent registered.");
    if (one("response_type") !== "code") throw new OAuthProblem("unsupported_response_type", "The agent asked for a kind of sign-in this door does not have.");
    const challenge = one("code_challenge");
    if (one("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new OAuthProblem("invalid_request", "The agent did not protect the sign-in (PKCE with S256), so it stops here.");
    const resource = query.get("resource");
    const address = this.door().address;
    if (resource && resource.replace(/\/$/, "") !== address && resource.replace(/\/$/, "") !== `${address}/mcp`) throw new OAuthProblem("invalid_target", "The sign-in is for another address.");
    return { client: one("client_id"), name: client.name, redirect, kinds, challenge, state: query.get("state") };
  }

  /** The key the person pasted: where to go back to, with a code; or null when the key is not of this agent. */
  allow(asked: Asked, key: string): { to: string; agent: DoorAgent } | null {
    const agent = agentOfKey(this.door(), key.trim());
    if (!agent || (asked.kinds !== "here" && !asked.kinds.includes(agent.kind))) return null;
    const now = this.now();
    for (const [digest, code] of this.codes) if (code.expires <= now) this.codes.delete(digest);
    if (this.codes.size >= CODES_MAX) this.codes.delete(this.codes.keys().next().value!);
    const code = randomBytes(32).toString("base64url");
    this.codes.set(sha256(code), { agent: agent.uid, key: agent.key.id, client: asked.client, redirect: asked.redirect, challenge: asked.challenge, expires: now + CODE_MS });
    return { to: this.back(asked, { code }), agent };
  }

  back(asked: Asked, params: Record<string, string>): string {
    const to = new URL(asked.redirect);
    for (const [name, value] of Object.entries(params)) to.searchParams.set(name, value);
    if (asked.state !== null) to.searchParams.set("state", asked.state);
    to.searchParams.set("iss", this.door().address!);
    return to.href;
  }

  // ── tokens ─────────────────────────────────────────────────────────

  token(form: URLSearchParams): Record<string, unknown> {
    const grant = form.get("grant_type");
    if (grant === "authorization_code") return this.fromCode(form);
    if (grant === "refresh_token") return this.fromRefresh(form);
    throw new OAuthProblem("unsupported_grant_type", "Only authorization_code and refresh_token.");
  }

  private fromCode(form: URLSearchParams): Record<string, unknown> {
    const digest = sha256(form.get("code") ?? "");
    const code = this.codes.get(digest);
    // Once, whatever comes of it.
    this.codes.delete(digest);
    const verifier = form.get("code_verifier") ?? "";
    const proven = /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && createHash("sha256").update(verifier).digest("base64url") === code?.challenge;
    if (!code || code.expires <= this.now() || form.get("client_id") !== code.client || (form.get("redirect_uri") ?? code.redirect) !== code.redirect || !proven || !this.holder(this.door(), code)) {
      throw new OAuthProblem("invalid_grant", "The code is wrong, was used or has run out: sign in again.");
    }
    return this.give(code, randomBytes(9).toString("hex"), this.rows());
  }

  private fromRefresh(form: URLSearchParams): Record<string, unknown> {
    const digest = sha256(form.get("refresh_token") ?? "");
    const rows = this.rows();
    const row = rows.find(item => item.kind === "refresh" && sameDigest(item.digest, digest));
    const now = this.now();
    const over = () => new OAuthProblem("invalid_grant", "The sign-in has ended: sign in again.");
    if (!row || row.expires <= now || form.get("client_id") !== row.client || !this.holder(this.door(), row)) throw over();
    if (row.used !== undefined && now - row.used > RETRY_MS) {
      // Two hold the same refresh token: one of them took it. Nobody keeps this sign-in.
      this.write(rows.filter(item => item.family !== row.family));
      throw over();
    }
    row.used ??= now;
    return this.give(row, row.family, rows);
  }

  private give(to: Pick<TokenRow, "agent" | "key" | "client">, family: string, rows: TokenRow[]): Record<string, unknown> {
    const access = `nrva_${randomBytes(32).toString("base64url")}`;
    const refresh = `nrvr_${randomBytes(32).toString("base64url")}`;
    const now = this.now();
    const made = { agent: to.agent, key: to.key, client: to.client, family };
    this.write([
      ...rows,
      { ...made, digest: sha256(access), kind: "access", expires: now + ACCESS_S * 1000 },
      { ...made, digest: sha256(refresh), kind: "refresh", expires: now + REFRESH_MS },
    ]);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_S, refresh_token: refresh, scope: SCOPE };
  }

  private rows(): TokenRow[] { return readJson<{ tokens: TokenRow[] }>(this.file)?.tokens ?? []; }

  /** Without what ended, and with a ceiling for each agent: the oldest go first. */
  private write(rows: TokenRow[]): void {
    const door = this.door();
    const now = this.now();
    const alive = rows.filter(row => row.expires > now && this.holder(door, row));
    const kept = door.agents.flatMap(agent => alive.filter(row => row.agent === agent.uid).slice(-TOKENS_PER_AGENT));
    writePrivate(this.file, { tokens: kept });
  }
}
