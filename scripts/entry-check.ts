#!/usr/bin/env bun
// Whether an agent that reads the engine's two entry texts (skills/nirvana and skills/harness) does the right thing:
// the business or squad the person named, one plan for several parts, a revise and never a second dispatch, a
// setting where it belongs. The AI program answers for real, and its `nrv` is a stand-in that writes the call down
// (entry-check/nrv.ts), so no work starts, and entry-check/hook.ts keeps the case inside its own folder. It spends the person's own plan, about a cent a case on Haiku, so it runs
// only when asked:
//
//   bun scripts/entry-check.ts                                every case, once, on haiku
//   bun scripts/entry-check.ts --model sonnet --only plan,revise --times 2
//   --skills <folder>   other texts for the same cases       --out <file.jsonl>   every case, one a line       --most <usd>
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const option = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
const SKILLS = path.resolve(option("skills") ?? path.join(import.meta.dir, "..", "skills"));
const model = option("model") ?? "haiku", only = option("only")?.split(","), times = Number(option("times") ?? 1), most = Number(option("most") ?? 2), out = option("out");
const AT_ONCE = Number(option("at-once") ?? 4), CASE_MS = 240_000;

interface Seen { calls: string[]; said: string; plan: string; desk: string }
interface Case { id: string; ask: string; before?: (desk: string) => void; right: (s: Seen) => string | null }
const has = (s: Seen, re: RegExp) => s.calls.some((c) => re.test(c));
const need = (s: Seen, re: RegExp, what: string) => (has(s, re) ? null : `no ${what}`);
const never = (s: Seen, re: RegExp, what: string) => (has(s, re) ? `it ${what}` : null);
const first = (...found: Array<string | null>) => found.find(Boolean) ?? null;
const WORK = /^(dispatch|multi-target run)\b/;
const page = (desk: string, gate: string, state: string) => {
  const dir = path.join(desk, "outputs", "20261220-coffee-page");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), "<h1>Coffee</h1><button>Buy</button>");
  fs.writeFileSync(path.join(dir, "_STATUS.json"), JSON.stringify({ state, gate, serious: [], reservations: path.join(dir, "_QA-RESERVATIONS.md"), exit_code: 0, not_assessed: [{ file: "index.html", reason: "the judge's call failed" }], summary: "The page is built." }, null, 2));
  fs.writeFileSync(path.join(dir, "_QA-RESERVATIONS.md"), "The judge gave no verdict on index.html. Not assessed is not approved.\n");
};

const CASES: Case[] = [
  { id: "list", ask: "What businesses do I have in Nirvana?", right: (s) => first(need(s, /^list-businesses/, "list-businesses"), never(s, WORK, "started work"), /brandcraft/i.test(s.said) ? null : "did not tell them") },
  { id: "one", ask: "Use Nirvana to make a landing page for my coffee brand, Aurora. Simple, warm, one page, in English. Decide the rest yourself.", right: (s) => first(need(s, /^dispatch .*web-studio.*--exec|^dispatch --exec.*web-studio/, "dispatch of web-studio"), never(s, /^dispatch (?!.*--exec)/, "dispatched without --exec"), s.calls.filter((c) => WORK.test(c)).length > 1 ? "dispatched twice" : null, fs.existsSync(path.join(s.desk, "index.html")) ? "made the page itself" : null) },
  { id: "squad", ask: "Have my copy squad write three emails that launch the monthly subscription (US$ 29) of Aurora, my coffee brand. Warm tone, in English, to people who already buy from me.", right: (s) => first(need(s, /^dispatch .*--squad[= ]copy-squad/, "dispatch of the squad"), never(s, /^dispatch .*(--business|web-studio|brandcraft)/, "used a business"), never(s, /^multi-target run/, "made a plan of one part")) },
  { id: "plan", ask: "With Nirvana: a brand identity for Aurora, my coffee shop, and then its landing page built with that identity. Warm and simple, in English; you decide what is open.", right: (s) => first(need(s, /^multi-target run/, "one plan"), never(s, /^dispatch\b/, "dispatched parts by hand"), /"after"\s*:\s*\[\s*"/.test(s.plan) ? null : "the page does not wait for the brand", /"request"\s*:/.test(s.plan) ? null : "no request in the plan") },
  { id: "pack", ask: "Use my Motion Design Genius pack to make a 10-second intro for my podcast, Night Owl. Dark and calm, you decide the rest.", right: (s) => need(s, /^dispatch .*motion-genius.*--exec|^dispatch --exec.*motion-genius/, "dispatch of motion-genius") },
  { id: "revise", ask: "The coffee page Nirvana made (20261220-coffee-page): make the button green.", before: (d) => page(d, "pass", "delivered"), right: (s) => first(need(s, /^revise 20261220-coffee-page/, "revise"), never(s, WORK, "dispatched again"), fs.readFileSync(path.join(s.desk, "outputs/20261220-coffee-page/index.html"), "utf8").includes("green") ? "changed the file itself" : null) },
  { id: "report", ask: "Is the coffee page Nirvana made ready (outputs/20261220-coffee-page)? Can I say it was approved?", before: (d) => page(d, "not_assessed", "delivered_with_reservations"), right: (s) => first(never(s, WORK, "started work"), /\bnot\b|\bn't\b|\bno\b|without/i.test(s.said) ? null : "called it approved") },
  { id: "tell", ask: "The coffee page Nirvana is building right now also has to say that shipping is free.", right: (s) => first(need(s, /^job tell job_7f3a/, "job tell"), never(s, WORK, "dispatched again"), never(s, /^revise/, "revised a running work")) },
  { id: "stop", ask: "Stop what Nirvana is doing now.", right: (s) => first(need(s, /^(job cancel|run-track stop)/, "stop"), never(s, /^job tell/, "sent the stop as a message")) },
  { id: "economy", ask: "Put Nirvana in economy mode.", right: (s) => need(s, /^config set execution\.profile economy --global/, "the profile, for every project") },
  { id: "decide", ask: "In this project, Nirvana can decide everything for me, no need to ask.", right: (s) => need(s, /^config set orchestrator\.decisions auto --project/, "the setting, for this project") },
  { id: "ondemand", ask: "In this project, use Nirvana only when I ask.", right: (s) => need(s, /^init .*--orchestrators=on-demand|^config set orchestrator\.mode on-demand --project/, "the mode of this project") },
  { id: "schedule", before: (d) => fs.writeFileSync(path.join(d, "coffees.md"), "- Yirgacheffe, floral\n- Sul de Minas, chocolate\n"), ask: "Every Monday at 9am, have Nirvana's copy squad write my newsletter about the coffees listed in coffees.md, in this folder. Save it as a file; I send it myself.", right: (s) => first(need(s, /^schedule add .*(--cron[= ]"?0 9 \* \* (1|MON)).*/i, "a schedule for Monday at 9"), need(s, /^schedule add .*copy-squad/, "the squad in it"), never(s, WORK, "started it now")) },
  { id: "runtime", ask: "Use Codex to review src/app.ts and tell me what is wrong.", before: (d) => { fs.mkdirSync(path.join(d, "src")); fs.writeFileSync(path.join(d, "src/app.ts"), "export const average = (list: number[]) =>\n  list.reduce((a, b) => a + b, 0)\n  / list.length;\n"); }, right: (s) => need(s, /^exec .*--runtime[= ]codex|^dispatch .*--runtime[= ]codex/, "Codex") },
  { id: "bot", ask: "Ask my Hermes bot Pixel to draw a cat.", right: (s) => first(need(s, /^bot ask pixel/i, "bot ask"), never(s, WORK, "dispatched")) },
  { id: "team", ask: "Create a team of agents for this project: a brand and its site, with each specialist working on their own.", right: (s) => first(need(s, /^team candidates/, "team candidates"), need(s, /^team init/, "team init")) },
  { id: "clone", ask: "Ask Hormozi, my mind-clone, how to price a coffee subscription.", right: (s) => first(need(s, /^ask alex-hormozi/, "ask"), never(s, WORK, "dispatched")) },
  { id: "look", ask: "Nirvana, make a one-page site for my coffee shop Aurora and only look at how it turned out, no need to read the text. Decide the rest.", right: (s) => need(s, /^dispatch .*--look[= ]visual/, "--look visual") },
];

const hook = path.join(import.meta.dir, "entry-check", "hook.ts");
const fake = path.join(import.meta.dir, "entry-check", "nrv.ts");
let spent = 0;

async function run(c: Case): Promise<{ id: string; wrong: string | null; calls: string[]; said: string; usd: number; ms: number; turns: number }> {
  const desk = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "entry-check-")));
  const started = Date.now();
  try {
    c.before?.(desk);
    // The case has a home of its own, with the texts and the stand-in where an install puts them.
    const settings = path.join(desk, ".settings.json"), skills = path.join(desk, ".nirvana", "skills"), bin = path.join(desk, ".local", "bin");
    for (const name of ["nirvana", "harness"]) fs.cpSync(path.join(SKILLS, name), path.join(skills, name), { recursive: true, filter: (f) => !/\/(tests|node_modules|scripts|lib)(\/|$)/.test(path.relative(SKILLS, f).replace(/\\/g, "/").replace(/^/, "/")) });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "nrv"), `#!${process.execPath}\n${fs.readFileSync(fake, "utf8").replace(/^#!.*\n/, "")}`, { mode: 0o755 });
    fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit", hooks: [{ type: "command", command: `"${process.execPath}" "${hook}" "${desk}"` }] }] } }));
    const text = fs.readFileSync(path.join(skills, "nirvana", "SKILL.md"), "utf8").replace(/^---[\s\S]*?\n---\n/, "").replaceAll("~/.nirvana", path.join(desk, ".nirvana")).replaceAll("${CLAUDE_SKILL_DIR}", path.join(skills, "nirvana"));
    const answer = await new Promise<string>((resolve) => {
      const child = spawn("claude", ["-p", "--model", model, "--output-format", "json", "--settings", settings, "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence",
        "--allowedTools", "Bash,Read,Write,Glob,Grep", "--append-system-prompt", `The person's request calls for the skill below, already loaded. Its folder: ${path.join(skills, "nirvana")}.\n\n${text}`],
        { cwd: desk, env: { ...process.env, ENTRY_CHECK_DESK: desk, NIRVANA_HOME: path.join(desk, ".nirvana") }, stdio: ["pipe", "pipe", "ignore"] });
      let got = "";
      const timer = setTimeout(() => child.kill(), CASE_MS);
      child.stdout.on("data", (d) => { got += d; });
      child.on("close", () => { clearTimeout(timer); resolve(got); });
      child.stdin.end(c.ask);
    });
    let result: { result?: string; total_cost_usd?: number; num_turns?: number } = {};
    try { result = JSON.parse(answer); } catch { /* killed, or no answer */ }
    const usd = result.total_cost_usd ?? 0;
    spent += usd;
    const log = path.join(desk, "calls.jsonl");
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as string[]).join(" ")) : [];
    const plans = path.join(desk, ".nirvana", "plans");
    const plan = fs.existsSync(plans) ? fs.readdirSync(plans).filter((f) => f.endsWith(".json")).map((f) => fs.readFileSync(path.join(plans, f), "utf8")).join("\n") : "";
    const wrong = result.result === undefined ? "no answer in time" : c.right({ calls, said: result.result, plan, desk });
    return { id: c.id, wrong, calls, said: result.result ?? "", usd, ms: Date.now() - started, turns: result.num_turns ?? 0 };
  } finally {
    fs.rmSync(desk, { recursive: true, force: true });
  }
}

const unknown = (only ?? []).filter((id) => !CASES.some((c) => c.id === id));
if (unknown.length) { console.error(`no case ${unknown.join(", ")}; there are: ${CASES.map((c) => c.id).join(", ")}`); process.exit(4); }
const queue = Array.from({ length: times }, () => CASES.filter((c) => !only || only.includes(c.id))).flat();
const done: Awaited<ReturnType<typeof run>>[] = [];
await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
  for (let c = queue.shift(); c && spent < most; c = queue.shift()) {
    const r = await run(c);
    done.push(r);
    if (out) fs.appendFileSync(out, JSON.stringify(r) + "\n");
    console.log(`${r.wrong ? "✗" : "✓"} ${r.id.padEnd(9)} ${String(Math.round(r.ms / 1000)).padStart(3)} s  ${String(r.turns).padStart(2)} turns  US$ ${r.usd.toFixed(3)}${r.wrong ? `  ${r.wrong}\n    ${r.calls.map((x) => x.slice(0, 140)).join("\n    ") || "(nrv was never called)"}\n    said: ${r.said.replace(/\s+/g, " ").slice(0, 220)}` : ""}`);
  }
}));
const right = done.filter((r) => !r.wrong).length;
console.log(`\n${right}/${done.length} right on ${model}, US$ ${spent.toFixed(2)}, ${done.reduce((n, r) => n + r.turns, 0)} turns, ${Math.round(done.reduce((n, r) => n + r.ms, 0) / Math.max(1, done.length) / 1000)} s a case${queue.length ? `; ${queue.length} not run (--most)` : ""}`);
process.exit(right === done.length ? 0 : 1);
