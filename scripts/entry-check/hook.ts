#!/usr/bin/env bun
// What a case of entry-check may do, decided before each tool call. The AI program is a real one with the person's
// login, so the case is closed in: its commands run with the case's folder as the home (where `nrv` is the stand-in
// and any real engine it reached would write), only plain file commands run, and nothing is written outside.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PLAIN = new Set(["nrv", "cat", "ls", "echo", "printf", "mkdir", "head", "tail", "sed", "grep", "rg", "find", "wc", "test", "[", "[[", "cd", "pwd", "true", "false", "command", "which", "type", "date", "tee", "jq", "cp", "touch", "sort", "uniq", "basename", "dirname", "sleep", "exit", "for", "in", "seq"]);
const GRAMMAR = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "esac"]);

/** Why a command is refused, or null. Read as text: whatever it does not recognise is refused. */
export function refusal(command: string, home = os.homedir(), desk = "/nowhere"): string | null {
  if (command.includes(home)) return "that path is outside this folder";
  // The stand-in by its path in the case's own home, and `2>&1`, which joins two outputs and starts nothing.
  const own = command.replace(/(^|[\s;&|(])(?:~|\.|\$HOME|"\$HOME)\/\.local\/bin\/nrv"?(?=\s|$)/g, "$1nrv").replaceAll(`${desk}/.local/bin/nrv `, "nrv ").replace(/\d?>&\d/g, "");
  const bodyless = own.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\n|$)/g, "$3");
  // What a string runs with $( ) or backticks is a command too; the rest of the string is only text.
  const plain = bodyless.replace(/'[^']*'/g, "x").replace(/"((?:[^"\\]|\\.)*)"/g, (_all, text: string) => `x${[...text.matchAll(/\$\(([^)]*)\)?|`([^`]*)`?/g)].map((m) => `\n${m[1] ?? m[2]}\n`).join("")}`);
  for (const piece of plain.split(/\$\(|`|[;&|\n()]/)) {
    const words = piece.trim().replace(/^#.*/, "").split(/\s+/).filter(Boolean);
    while (words.length && (GRAMMAR.has(words[0]) || /^\w+=/.test(words[0]) || /^\d*[<>]/.test(words[0]))) words.shift();
    if (!words.length) continue;
    if (!PLAIN.has(words[0])) return `'${words[0].slice(0, 40)}' is not available here`;
    if (words[0] === "find" && words.some((w) => /^-(exec|ok|delete)/.test(w))) return "find only lists here";
  }
  return null;
}

/** The answer to one tool call of a case working in `desk`. */
export function decide(tool: string, input: Record<string, unknown>, desk: string, home = os.homedir()): Record<string, unknown> {
  const no = (why: string) => ({ permissionDecision: "deny", permissionDecisionReason: `${why}. Use nrv, and plain file commands in this folder.` });
  if (tool !== "Bash") {
    const file = path.resolve(desk, String(input.file_path ?? ""));
    return file.startsWith(desk + path.sep) ? { permissionDecision: "allow" } : no("only files of this folder are written");
  }
  const command = String(input.command ?? "");
  const why = refusal(command, home, desk);
  if (why) return no(why);
  return { permissionDecision: "allow", updatedInput: { ...input, run_in_background: false, command: `export HOME='${desk}' NIRVANA_HOME='${desk}/.nirvana' PATH='${desk}/.local/bin':/usr/bin:/bin\n${command}` } };
}

if (import.meta.main) {
  const { tool_name, tool_input } = JSON.parse(await Bun.stdin.text());
  const answer = decide(tool_name, tool_input ?? {}, process.argv[2]);
  // A refusal that was wrong shows in the case's own list of calls.
  if (answer.permissionDecision === "deny") fs.appendFileSync(path.join(process.argv[2], "calls.jsonl"), `${JSON.stringify(["(refused)", String(tool_input?.command ?? tool_input?.file_path), String(answer.permissionDecisionReason)])}\n`);
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...answer } }));
}
