// store.ts — what the cloud door keeps on this computer.
//
// The door (`nrv cloud`) lets agents that run in their maker's cloud (Muse,
// Grok, ChatGPT, Claude) hand work to the Nirvana-OS of this computer, usually
// a server. Everything it knows is under ~/.nirvana/cloud, in a folder only
// its owner opens:
//
//   door.json            the address, the port and one entry per agent. Only
//                        `nrv cloud` writes it; the server reads it on every
//                        request, so a removed agent is out at once.
//   tokens.json          the sign-ins, written only by the server.
//   works/<id>.json      one file per piece of work an agent asked for.
//   activity.jsonl       what each agent did, for `nrv cloud log`.
//
// No key and no token is ever written: only its sha256. Each has 192 random
// bits or more, so the digest alone lets nobody in.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { nirvanaHome } from "../../../_shared/lib/deps-home.ts";

export const AGENT_KINDS = ["muse", "grok", "chatgpt", "claude", "other"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];
export const KIND_NAMES: Record<AgentKind, string> = { muse: "Muse", grok: "Grok", chatgpt: "ChatGPT", claude: "Claude", other: "another agent" };

/**
 * What an agent may do besides looking: start work, change it, stop it, pass the person's answer to its
 * question. Looking (its projects, the library, its own works and what they delivered) needs nothing.
 */
export const DOOR_POWERS = ["start", "change", "cancel", "answer"] as const;
export type DoorPower = (typeof DOOR_POWERS)[number];

/** What the agent may do. An agent added before there were powers, or with none named, may do all of it. */
export const powersOf = (agent: Pick<DoorAgent, "can">): DoorPower[] => (Array.isArray(agent.can) ? DOOR_POWERS.filter(power => agent.can!.includes(power)) : [...DOOR_POWERS]);

/** What the agent may do in one project: the project's own powers when the person set them, the agent's otherwise. */
export const powersIn = (agent: Pick<DoorAgent, "can">, project: Pick<DoorProject, "can">): DoorPower[] =>
  Array.isArray(project.can) ? DOOR_POWERS.filter(power => project.can!.includes(power)) : powersOf(agent);

/** What the agent may do in at least one of its projects: the tools it is offered. */
export const powersAnywhere = (agent: Pick<DoorAgent, "can"> & { projects?: Pick<DoorProject, "can">[] }): DoorPower[] =>
  agent.projects?.length ? DOOR_POWERS.filter(power => agent.projects!.some(project => powersIn(agent, project).includes(power))) : powersOf(agent);

/** Calls a minute each agent may make, unless the person chose another number or none. */
export const DEFAULT_RATE = 120;
export const RATE_MAX = 10_000;

/** The calls a minute the agent may make; null: no limit. */
export const rateOf = (agent: Pick<DoorAgent, "rate">): number | null => (agent.rate === "off" ? null : typeof agent.rate === "number" ? agent.rate : DEFAULT_RATE);

/** `--rate 60` or `--rate off`, checked. Throws with what to write instead. */
export function parseRate(value: string): number | "off" {
  const text = value.trim().toLowerCase();
  if (text === "off") return "off";
  const rate = Number(text);
  if (!Number.isInteger(rate) || rate < 1 || rate > RATE_MAX) throw new Error(`--rate takes the calls a minute, from 1 to ${RATE_MAX}, or off for no limit`);
  return rate;
}

/** `--can start,change`, `--can all` or `--can none`, checked. Throws with what to write instead. */
export function parsePowers(value: string): DoorPower[] {
  const asked = value.split(",").map(item => item.trim().toLowerCase()).filter(Boolean);
  if (asked.length === 1 && asked[0] === "all") return [...DOOR_POWERS];
  if (asked.length === 1 && asked[0] === "none") return [];
  const wrong = asked.filter(item => !(DOOR_POWERS as readonly string[]).includes(item));
  if (!asked.length || wrong.length) throw new Error(`--can takes ${DOOR_POWERS.join(", ")}, separated by commas, or all, or none${wrong.length ? `; ${wrong.join(", ")} is not one` : ""}`);
  return DOOR_POWERS.filter(power => asked.includes(power));
}

export const DEFAULT_PORT = 7788;
export const DEFAULT_DAILY = 20;
export const PROJECTS_MAX = 30;

export interface DoorProject {
  /** What the agent calls it by; its folder is never told. */
  name: string;
  path: string;
  /** What the agent may do in this project besides looking; absent means what the agent may do everywhere. */
  can?: DoorPower[];
}

export interface DoorAgent {
  /** What the person calls it by in `nrv cloud`: `grok`, `grok-maria`. */
  id: string;
  /** Never reused, so a new agent called like a removed one sees none of its work. */
  uid: string;
  kind: AgentKind;
  /** The key's number and digest. A new key has a new number: the sign-ins of the old one end with it. */
  key: { id: string; hash: string };
  /** Where it may work; the first is where work goes when it names none. */
  projects: DoorProject[];
  /** Works it may start in any 24 hours. */
  daily: number;
  /** The most one work may cost, in US$. */
  budget_usd?: number;
  /** Each work waits for `nrv cloud approve` on this computer. */
  ask?: boolean;
  /** What it may do besides looking; absent means all of it, as before there were powers. */
  can?: DoorPower[];
  /** Calls a minute it may make; absent means the default, "off" no limit. */
  rate?: number | "off";
  created_at: string;
}

export interface Door {
  /** The public HTTPS address, without a path: https://nirvana.example.com */
  address: string | null;
  port: number;
  /** The address of this computer it listens on: the computer itself, or its private network for a proxy in a container. */
  bind: string;
  allow_root?: boolean;
  /** Signs the client ids and the proof `nrv cloud check` asks for. */
  secret: string;
  agents: DoorAgent[];
}

export const cloudDir = (env: NodeJS.ProcessEnv = process.env): string => env.NIRVANA_CLOUD_DIR || path.join(nirvanaHome(), "cloud");

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export const signed = (door: Pick<Door, "secret">, purpose: string, text: string): string => createHmac("sha256", door.secret).update(`${purpose}\n${text}`).digest("hex");

/** Whole or not at all, and only its owner reads it. */
export function writePrivate(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return null; }
}

const doorFile = (dir: string) => path.join(dir, "door.json");

export function loadDoor(dir: string = cloudDir()): Door | null {
  const file = doorFile(dir);
  if (!fs.existsSync(file)) return null;
  const door = readJson<Door>(file);
  // A file cut short must not read as a door with no agents and a new secret.
  if (!door || typeof door.secret !== "string" || !Array.isArray(door.agents)) throw new Error(`${file} cannot be read. Move it away and run \`nrv cloud open\` again: the agents then need new keys.`);
  return door;
}

export const newDoor = (): Door => ({ address: null, port: DEFAULT_PORT, bind: "127.0.0.1", secret: randomBytes(32).toString("hex"), agents: [] });

export function saveDoor(door: Door, dir: string = cloudDir()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* Windows: the profile folder is the person's already */ }
  writePrivate(doorFile(dir), door);
}

/** A key, told once, and what is kept of it. */
export function newKey(): { key: string; kept: DoorAgent["key"] } {
  const key = `nrvc_${randomBytes(32).toString("base64url")}`;
  return { key, kept: { id: randomBytes(6).toString("hex"), hash: sha256(key) } };
}

/** The agent this key is of. Every key is compared, so the time it takes says nothing. */
export function agentOfKey(door: Door, key: string): DoorAgent | null {
  const digest = sha256(key);
  let found: DoorAgent | null = null;
  for (const agent of door.agents) if (sameDigest(agent.key.hash, digest)) found = agent;
  return found;
}

/**
 * The public address, checked: https, a name and nothing after it. Throws with what to write instead.
 */
export function checkAddress(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error(`"${value}" is not an address. Write it whole, like https://nirvana.example.com`); }
  if (url.protocol !== "https:") throw new Error("The address must start with https://. A key sent over plain http can be read on the way.");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new Error(`Write only the address, like https://${url.hostname}, with nothing after it.`);
  if (!url.hostname.includes(".") || /^[\d.]+$/.test(url.hostname) || url.hostname.startsWith("[")) throw new Error("The address needs a name, like nirvana.example.com: the agents do not accept a bare IP.");
  return url.origin;
}

/** Where it may listen: this computer itself or a private network of it, never an address the internet reaches. */
export function checkBind(value: string): string {
  const ip = value.trim();
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)?.slice(1).map(Number);
  if (parts && parts.every(n => n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return ip;
  }
  throw new Error(`The door listens on this computer (127.0.0.1) or on a private address of it, like 172.17.0.1 for a proxy in Docker; ${ip || "that"} is neither. The proxy with the certificate is what faces the internet.`);
}

/** What the agents call each project by: its folder's name, told apart by the folder around it when two share one. */
export function nameProjects(folders: readonly string[]): DoorProject[] {
  const own = folders.map(folder => path.basename(folder).slice(0, 80));
  const shared = (list: readonly string[], name: string) => list.filter(item => item.toLowerCase() === name.toLowerCase()).length > 1;
  const told = own.map((name, i) => (shared(own, name) ? `${name} (${path.basename(path.dirname(folders[i]!))})` : name));
  return folders.map((folder, i) => {
    const name = told[i]!;
    return { path: folder, name: shared(told, name) ? `${name} #${told.slice(0, i + 1).filter(item => item.toLowerCase() === name.toLowerCase()).length}` : name };
  });
}

// ── what the agents did ─────────────────────────────────────────────────

export interface Activity { at: string; agent: string; what: string; ok: boolean; detail?: string }
const ACTIVITY_MAX_BYTES = 1024 * 1024;
const activityFile = (dir: string) => path.join(dir, "activity.jsonl");

export function noteActivity(entry: Omit<Activity, "at">, dir: string = cloudDir(), now: Date = new Date()): void {
  const file = activityFile(dir);
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > ACTIVITY_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    const detail = entry.detail?.replace(/\s+/g, " ").trim().slice(0, 160);
    fs.appendFileSync(file, `${JSON.stringify({ at: now.toISOString(), ...entry, ...(detail ? { detail } : {}) })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch { /* the list is for the person; a full disk must not stop the answer */ }
}

/**
 * The calls as CSV for a spreadsheet: every cell quoted, and a cell that a spreadsheet would run as a formula
 * (=, +, -, @, a tab or a carriage return first) begins with a quote mark, so opening the file runs nothing.
 */
export function activityCsv(entries: readonly Activity[]): string {
  const cell = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const rows = entries.map(entry => [entry.at, entry.agent, entry.what, entry.ok ? "yes" : "no", entry.detail ?? ""].map(cell).join(","));
  return `${["at,agent,what,ok,detail", ...rows].join("\r\n")}\r\n`;
}

export function readActivity(limit: number, dir: string = cloudDir()): Activity[] {
  let text = "";
  for (const file of [`${activityFile(dir)}.1`, activityFile(dir)]) { try { text += fs.readFileSync(file, "utf8"); } catch { /* none yet */ } }
  const out: Activity[] = [];
  for (const line of text.split("\n").filter(Boolean).slice(-limit)) { try { out.push(JSON.parse(line) as Activity); } catch { /* cut short */ } }
  return out;
}
