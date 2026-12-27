// worker-account.ts — the worker's account of its work is its final answer.
//
// A worker used to write `_SUMMARY.md` and then say much the same again in its
// final answer: one more file, one more tool call and the same words twice, at
// the end of every run. The final answer comes anyway, so it is the account:
// the engine keeps it in `_STATUS.json` (`summary`), where the orchestrator, a
// host app and the parts that start after it read it.
//
// A dispatch runs the worker and delivers in one process: the runner remembers
// the answer by its outputs root (rememberAccount), and writeDeliveryStatus
// writes it with the status. A status written without a new one keeps the one
// already on disk.
import * as fs from "node:fs";
import * as path from "node:path";

/** Where a worker wrote its summary before the account moved into `_STATUS.json`: read for those runs only. */
const LEGACY_SUMMARY = "_SUMMARY.md";

/** The most of a final answer kept as the account. */
export const ACCOUNT_MAX = 8000;

/** What every worker is told to end its turn with, instead of a summary file. */
export const ACCOUNT_RULE = "End your turn with your summary of the work as your final answer, one page at most: what you delivered and where (every file by its full path), the decisions you took, what is still open and what you noticed outside the brief's scope. Add a `## Going live` section when the delivery must be run, installed, published or deployed to be used: the user's exact steps, and what you would need from them (an account, a credential, access) to do it for them. Add a `## Decisions made for you` section: each choice the user could reasonably have wanted otherwise, one line each with what you decided, why, and the alternative you passed over. Omit an empty section. Write no summary file: the engine keeps your final answer.";

/** The account in a runner's result: the final message alone when the runtime reports more (codex), else its result; null when there is none. */
export function accountOf(res: { ok?: boolean; answer?: string; result?: string } | null | undefined): string | null {
  if (!res || res.ok === false) return null;
  const text = (res.answer ?? res.result ?? "").trim();
  if (!text) return null;
  return text.length > ACCOUNT_MAX ? `${text.slice(0, ACCOUNT_MAX - 1)}…` : text;
}

const pending = new Map<string, string>();
const key = (outputsRoot: string) => path.resolve(outputsRoot);

/** Keeps a worker's account until the status of its outputs root is written. */
export function rememberAccount(outputsRoot: string, res: Parameters<typeof accountOf>[0]): void {
  const text = accountOf(res);
  if (text) pending.set(key(outputsRoot), text);
}

/** The account a worker of this outputs root gave in this process, if any. */
export function pendingAccount(outputsRoot: string): string | null {
  return pending.get(key(outputsRoot)) ?? null;
}

/** Several workers that wrote into folders of one outputs root (the squads of one dispatch): one account, each under its name. */
export function gatherAccounts(outputsRoot: string, parts: { name: string; root: string }[]): void {
  const said = parts.flatMap((part) => {
    const text = pendingAccount(part.root);
    return text ? [`## ${part.name}\n\n${text}`] : [];
  });
  if (said.length) pending.set(key(outputsRoot), said.join("\n\n").slice(0, ACCOUNT_MAX));
}

/** The account of a finished run: `summary` in its `_STATUS.json`, else the
 *  `_SUMMARY.md` a run made before the account moved there; null when neither. */
export function accountIn(outputsRoot: string): string | null {
  try {
    const summary = (JSON.parse(fs.readFileSync(path.join(outputsRoot, "_STATUS.json"), "utf8")) as { summary?: unknown }).summary;
    if (typeof summary === "string" && summary.trim()) return summary;
  } catch { /* no status yet */ }
  try {
    const legacy = fs.readFileSync(path.join(outputsRoot, LEGACY_SUMMARY), "utf8").trim();
    return legacy ? legacy.slice(0, ACCOUNT_MAX) : null;
  } catch {
    return null;
  }
}

/** Puts `text` in the `summary` of an existing `_STATUS.json`; false when there is none to write to. */
export function setAccount(outputsRoot: string, text: string): boolean {
  const file = path.join(outputsRoot, "_STATUS.json");
  try {
    const status = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!status || typeof status !== "object") return false;
    fs.writeFileSync(file, JSON.stringify({ ...status, summary: text }, null, 2) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}
