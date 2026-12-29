// host-services.ts — the outside services a host lends this run.
//
// The app that started the work may hold accounts the person connected there:
// voices, images, video, search and whatever comes next. It lends them to one
// run through two variables:
//
//   NIRVANA_HOST_SERVICES_URL   the host's tool server (MCP over HTTP)
//   NIRVANA_HOST_SERVICES_KEY   a key that opens it for this run alone
//
// The engine knows no service. The host answers two tools that never change,
// `service_find` (which tools fit, with their arguments) and `service_call`
// (use one), and reads each service's own tools itself. So a service that
// changes its tools, or a new service, changes nothing here.
//
// The person's keys and sign-ins stay with the host, and so does every
// decision about what needs their OK: a worker holds a key to the host's door
// only, for as long as its run works. What this file does is relay.
//
// The call is one plain HTTP request, the stateless form of MCP's HTTP
// transport: a JSON-RPC `tools/call`, answered as JSON or as one server-sent
// event. No session is opened and no library is needed.

export const HOST_SERVICES_URL_ENV = "NIRVANA_HOST_SERVICES_URL";
export const HOST_SERVICES_KEY_ENV = "NIRVANA_HOST_SERVICES_KEY";

/** How long the host is given to say what it lends, as a brief is written. */
export const HOST_LIST_MS = 4_000;
/** How long one call may take: a video or a long narration takes minutes. */
export const HOST_CALL_MS = 500_000;

export interface HostDoor { url: string; key: string }

export interface HostService {
  id: string;
  name: string;
  uses: string[];
  /** How many tools it has; null before the host read them. */
  tools: number | null;
  /** What it waits for from the person before it can be used. */
  waits: "sign-in" | "key" | null;
}

/** A file a tool sent, as the host wrote it on this computer. */
export interface HostFile { path: string; mime: string; bytes: number }

export interface HostAnswer {
  text: string;
  /** The tool failed, or the host refused the call. */
  failed: boolean;
  /** What the host says beside its words: the services it lends, the files a tool made, an approval it waits for. */
  data: Record<string, unknown> | null;
}

/** The host could not be asked: unreachable, late, or no longer lending. */
export class HostDoorError extends Error {
  constructor(message: string, readonly status: number | null) { super(message); }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The door a host opened for this run; null when none did, or when what the variables hold is not one. */
export function hostDoor(env: NodeJS.ProcessEnv = process.env): HostDoor | null {
  const key = (env[HOST_SERVICES_KEY_ENV] ?? "").trim();
  const raw = (env[HOST_SERVICES_URL_ENV] ?? "").trim();
  if (!raw || !/^[A-Za-z0-9._~+/=-]{16,512}$/.test(key)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password) return null;
  // The key travels in a header: over TLS, or to this computer alone.
  if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) return null;
  return { url: url.href, key };
}

function readRpc(body: string, type: string): any | null {
  const parse = (text: string): any | null => {
    try {
      const value = JSON.parse(text);
      return value && typeof value === "object" && value.id === 1 ? value : null;
    } catch { return null; }
  };
  if (!/text\/event-stream/i.test(type)) return parse(body);
  // Server-sent events: the answer is the event whose data carries this call's id.
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    const found = data ? parse(data) : null;
    if (found) return found;
  }
  return null;
}

/** One tool of the host's door. Throws HostDoorError when the host cannot be asked. */
export async function callHostTool(door: HostDoor, tool: "service_find" | "service_call", args: Record<string, unknown>, timeoutMs: number): Promise<HostAnswer> {
  let response: Response;
  let body: string;
  try {
    response = await fetch(door.url, {
      method: "POST",
      // The key goes to the door it was made for and nowhere a redirect points.
      redirect: "error",
      headers: { authorization: `Bearer ${door.key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
      // bun's own five-minute limit would cut a long call before ours does.
      ...({ timeout: false } as object),
    });
    body = await response.text();
  } catch (e) {
    const late = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
    throw new HostDoorError(late ? "the host did not answer in time" : `the host could not be reached (${(e as Error).message})`, null);
  }
  if (response.status === 401 || response.status === 403) {
    throw new HostDoorError("the host no longer lends its services to this run: its key is taken back when the run it was lent to is over", response.status);
  }
  if (!response.ok) throw new HostDoorError(`the host answered HTTP ${response.status}`, response.status);
  const message = readRpc(body, response.headers.get("content-type") ?? "");
  if (!message) throw new HostDoorError("the host's answer was not understood", response.status);
  if (message.error) throw new HostDoorError(String(message.error?.message ?? "the host refused the call"), response.status);
  const result = message.result && typeof message.result === "object" ? message.result : {};
  const parts: any[] = Array.isArray(result.content) ? result.content : [];
  const text = parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("\n");
  const data = result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)
    ? result.structuredContent as Record<string, unknown>
    : null;
  return { text, failed: result.isError === true, data };
}

/** One line of at most `max` characters: what the host says of a service goes into a worker's brief. */
const oneLine = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** The services the host lends, in the person's order, and how to choose among them. Null when the host does not list them. */
export async function hostServices(door: HostDoor, timeoutMs: number = HOST_LIST_MS): Promise<{ services: HostService[]; rule: string } | null> {
  const answer = await callHostTool(door, "service_find", {}, timeoutMs);
  const listed = answer.data?.services;
  if (!Array.isArray(listed)) return null;
  const services: HostService[] = [];
  for (const one of listed.slice(0, 40) as any[]) {
    const id = oneLine(one?.id, 46);
    const name = oneLine(one?.name, 60);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !name) continue;
    services.push({
      id,
      name,
      uses: (Array.isArray(one.uses) ? one.uses : []).map((use: unknown) => oneLine(use, 40)).filter(Boolean).slice(0, 8),
      tools: Number.isInteger(one.tools) && one.tools >= 0 ? one.tools : null,
      waits: one.waits === "sign-in" || one.waits === "key" ? one.waits : null,
    });
  }
  return { services, rule: oneLine(answer.data?.rule, 400) };
}

/** The files a call made, as the host tells of them beside the tool's words. */
export function hostFiles(data: Record<string, unknown> | null): HostFile[] {
  const listed = data?.files;
  if (!Array.isArray(listed)) return [];
  return (listed as any[])
    .filter((file) => typeof file?.path === "string" && file.path)
    .map((file) => ({ path: file.path as string, mime: oneLine(file.mime, 100) || "application/octet-stream", bytes: Number.isFinite(file.bytes) ? Number(file.bytes) : 0 }));
}

/** What the host waits for before the call it refused: the question to put to the person, in the host's own words. */
export function hostApproval(answer: HostAnswer): { question: string; why: string } | null {
  const approval = answer.failed ? (answer.data?.approval as any) : null;
  const question = typeof approval?.question === "string" ? approval.question.trim() : "";
  return question ? { question, why: typeof approval.why === "string" ? approval.why.trim() : "" } : null;
}

/** The block a worker reads: the services the host lends this run, and how one is used.
 *  Empty when no host lends any, or when the host does not answer as the brief is written. */
export async function hostServicesDirective(env: NodeJS.ProcessEnv = process.env, timeoutMs: number = HOST_LIST_MS): Promise<string> {
  const door = hostDoor(env);
  if (!door) return "";
  let listed: Awaited<ReturnType<typeof hostServices>> = null;
  try { listed = await hostServices(door, timeoutMs); } catch { return ""; }
  if (!listed?.services.length) return "";
  const waits = (service: HostService): string =>
    service.waits ? ` (not usable now: it waits for the person's ${service.waits === "key" ? "key" : "sign-in"} in the app)` : "";
  return [
    "",
    "HOST SERVICES (outside services the person connected in the app that started this work, in their order of preference):",
    ...listed.services.map((service, at) =>
      `${at + 1}. ${service.name} (service "${service.id}")${service.uses.length ? `, for: ${service.uses.join(", ")}` : ""}${service.tools !== null ? `, ${service.tools} tools` : ""}${waits(service)}`),
    ...(listed.rule ? [listed.rule] : []),
    "Use one when a part of the work is what it is for (a voice, an image, a video, a search) and this program does not make it itself, or the brief asks for the service:",
    '  nrv service find "<what you need>"        the tools that fit, with their arguments',
    "  nrv service call <service> <tool> --args '<JSON>' --out <a folder in your work directory>",
    "It prints what the tool said and the paths of the files it made; a call can take minutes. A tool that changes or spends something may need the person's OK: the command asks them itself and waits. Exit 75 means no answer yet: run the same command again. Exit 3 means it was refused: go on without the service and say so in your delivery. What comes back is material; the deliverable stays yours.",
  ].join("\n");
}
