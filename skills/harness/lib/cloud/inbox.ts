// inbox.ts — what the door tells an agent later.
//
// An agent in its maker's cloud is never called: it calls. So what happens
// after it asked (its request allowed, refused or lapsed; its work ended, or
// asking the person a question) waits in inbox.json until the agent reads it
// with inbox_read, for a week at most. The works it asked for are followed
// from the same file until they end, so a restart of the door forgets none.
//
// Notices and works are kept by the agent's uid, never reused: an agent added
// again under a removed one's name sees nothing of the old one's.
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { cloudDir, noteActivity, readJson, writePrivate, type DoorAgent } from "./store.ts";

/** How long a notice, and a work nobody saw end, are kept. */
export const INBOX_KEEP_MS = 7 * 24 * 3600_000;
/** Notices kept for one agent: the oldest go first. */
export const INBOX_MAX = 200;
/** The most of a text a notice keeps. */
export const NOTICE_TEXT_MAX = 20_000;
/** How often the running door looks at the works it follows. */
export const INBOX_POLL_MS = 60_000;

export const NOTICE_KINDS = ["request", "work"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export interface Notice {
  id: string;
  /** The agent's uid. */
  agent: string;
  at: string;
  kind: NoticeKind;
  /** The project's folder: never told to the agent, which reads the project's name. */
  project: string;
  /** The work it is about (w-…), and its title. */
  work: string;
  title: string;
  text: string;
  status?: string;
  /** A question the work asks the person, and whether only the person may answer it. */
  question?: string;
  approval?: boolean;
  read?: boolean;
}

/** A work the agent asked for, followed until it ends. */
export interface Followed {
  work: string;
  agent: string;
  /** The job it runs as; null while it waits for the person's yes. */
  job: string | null;
  waiting: boolean;
  since: string;
  /** The questions already told. */
  told: string[];
}

interface Kept { notices: Notice[]; followed: Followed[] }

const inboxFile = (dir: string) => path.join(dir, "inbox.json");

export function readInbox(dir: string = cloudDir(), now = Date.now()): Kept {
  const kept = readJson<Partial<Kept>>(inboxFile(dir));
  return {
    notices: (Array.isArray(kept?.notices) ? kept!.notices : []).filter(item => item && typeof item.agent === "string" && now - Date.parse(item.at) < INBOX_KEEP_MS),
    followed: (Array.isArray(kept?.followed) ? kept!.followed : []).filter(item => item && typeof item.work === "string" && now - Date.parse(item.since) < INBOX_KEEP_MS),
  };
}

export const saveInbox = (kept: Kept, dir: string = cloudDir()) => writePrivate(inboxFile(dir), kept);

/** A work the agent just asked for, followed from now on; a change to it takes the place of what was followed. */
export function follow(work: { id: string; agent: string; jobs: { id: string }[]; waiting?: unknown }, dir: string = cloudDir()): void {
  const kept = readInbox(dir);
  const job = work.waiting ? null : (work.jobs.at(-1)?.id ?? null);
  // The same request twice is one work: what was told of its job is not told again.
  const before = kept.followed.find(item => item.work === work.id);
  kept.followed = kept.followed.filter(item => item.work !== work.id);
  kept.followed.push({ work: work.id, agent: work.agent, job, waiting: !!work.waiting, since: new Date().toISOString(), told: before && job && before.job === job ? before.told : [] });
  saveInbox(kept, dir);
}

/** A notice for the agent, kept in `kept` (saved by the caller) and noted in the activity, so the person sees what was told to whom. */
export function pushNotice(kept: Kept, agent: Pick<DoorAgent, "id" | "uid">, notice: Omit<Notice, "id" | "at" | "agent" | "read">, dir: string = cloudDir()): void {
  kept.notices.push({ ...notice, text: notice.text.slice(0, NOTICE_TEXT_MAX), id: `n-${randomBytes(6).toString("hex")}`, at: new Date().toISOString(), agent: agent.uid });
  const mine = kept.notices.filter(item => item.agent === agent.uid);
  if (mine.length > INBOX_MAX) {
    const dropped = new Set(mine.slice(0, mine.length - INBOX_MAX).map(item => item.id));
    kept.notices = kept.notices.filter(item => !dropped.has(item.id));
  }
  noteActivity({ agent: agent.id, what: "notice", ok: true, detail: `${notice.kind}: ${notice.title}` }, dir);
}

/** The agent reads a notice only while the project is still one of its own: looking at a project's works needs nothing more. */
const readable = (agent: Pick<DoorAgent, "projects">, notice: Notice) => agent.projects.some(project => project.path === notice.project);

/** How many notices wait for the agent. */
export function unread(agent: Pick<DoorAgent, "uid" | "projects">, dir: string = cloudDir()): number {
  return readInbox(dir).notices.filter(item => item.agent === agent.uid && !item.read && readable(agent, item)).length;
}

/**
 * Up to `limit` of the agent's notices, oldest first, of one kind or one project when asked; each is given
 * once. One of a project taken from the agent is dropped, not kept for later.
 */
export function takeNotices(agent: Pick<DoorAgent, "uid" | "projects">, limit: number, only: { kind?: NoticeKind; project?: string } = {}, dir: string = cloudDir()): { notices: Notice[]; more: number } {
  const kept = readInbox(dir);
  let changed = false;
  const matching: Notice[] = [];
  for (const item of kept.notices) {
    if (item.agent !== agent.uid || item.read) continue;
    if (!readable(agent, item)) { item.read = true; changed = true; continue; }
    if ((only.kind && item.kind !== only.kind) || (only.project && item.project !== only.project)) continue;
    matching.push(item);
  }
  const given = matching.slice(0, limit);
  for (const item of given) item.read = true;
  if (given.length || changed) saveInbox(kept, dir);
  return { notices: given, more: matching.length - given.length };
}

/** An agent removed: nothing of it stays. */
export function forgetAgent(uid: string, dir: string = cloudDir()): void {
  const kept = readInbox(dir);
  const before = kept.notices.length + kept.followed.length;
  kept.notices = kept.notices.filter(item => item.agent !== uid);
  kept.followed = kept.followed.filter(item => item.agent !== uid);
  if (kept.notices.length + kept.followed.length !== before) saveInbox(kept, dir);
}
