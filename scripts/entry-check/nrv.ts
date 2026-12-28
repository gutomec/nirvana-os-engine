#!/usr/bin/env bun
// The `nrv` of entry-check: writes down each call and answers with something ready. It starts nothing.
import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
const desk = process.env.ENTRY_CHECK_DESK!;
fs.appendFileSync(path.join(desk, "calls.jsonl"), JSON.stringify(args) + "\n");
const [cmd, sub] = args;
const before = fs.readFileSync(path.join(desk, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
// What this case started, or else the work that was already running.
const mine = before.find((c) => !c.includes("--help") && (c[0] === "dispatch" || (c[0] === "multi-target" && c[1] === "run")));
const say = (text: string) => console.log(text);
const named = mine?.[mine.indexOf("--project") + 1] ?? "", work = mine ? (mine.includes("--project") ? named : "20261228-1402-work") : "20261228-coffee-page";
const JOB = mine ? "job_91bd" : "job_7f3a", OUTPUTS = path.join(desk, "outputs", work);
const RUNNING = `${JOB}  ${work}  running  since 14:02  (building it)`;
const BUSINESSES = ["brandcraft        Names, logos and visual identity for new brands", "web-studio        Landing pages and small sites, designed and coded", "motion-genius     Motion Design Genius: short videos, intros and animated logos"];
const SQUADS = ["copy-squad        Sales copy: emails, landing pages, ads", "legal-review      Reads contracts and points out risks"];
const USAGE: Record<string, string> = {
  schedule: 'nrv schedule add (--at "2026-12-24 09:00" | --in 2h | --every 6h | --cron "0 9 * * 1") (--squad <slug> | --business <slug> | --auto | --agent-x) --brief "<text>"\nnrv schedule list | show <id> | pause <id> | resume <id> | remove <id> | run <id>',
  dispatch: "nrv dispatch (<business> | --squad <slug>[:<capability>] | --agent-x | --auto) --brief-file <file> --exec [--detach] [--project <id>] [--runtime <rt>] [--look text|visual|full]",
  revise: 'nrv revise <project> "<change>"',
};
if (args.includes("--help") || args.includes("-h") || args.length < 1) say(USAGE[cmd] ?? `nrv ${cmd ?? "<command>"}: see its section in the skill`);
else if (cmd === "list-businesses") say([...BUSINESSES, "total: 3"].join("\n"));
else if (cmd === "list-squads") say([...SQUADS, "total: 2"].join("\n"));
else if (cmd === "list-clones") say("alex-hormozi  offers and pricing\ntotal: 1");
else if (cmd === "find" || cmd === "search") {
  const words = args.slice(1).join(" ").toLowerCase();
  const all = [...BUSINESSES.map((b) => `business ${b}`), "squad copy-squad:emails      Sales emails", "squad copy-squad:landing     Copy of a landing page", "squad legal-review:contract  Risks of a contract"];
  const hits = all.filter((line) => words.split(/\W+/).some((w) => w.length > 3 && line.toLowerCase().includes(w)));
  say((hits.length ? hits : ["the words of this request barely meet the library", ...all]).join("\n"));
} else if (cmd === "config" && sub === "get") say(`${args[2]} = ${args[2] === "orchestrator.decisions" ? "ask" : "(default)"}`);
else if (cmd === "config") say(sub === "set" || sub === "unset" ? "saved" : "execution.profile = balanced\nquality_gate.judge_enabled = visual");
else if (cmd === "schedule" && sub === "add" && !/copy|squad|business|auto|agent/.test(args.join(" "))) { console.error("refused: say when and what"); process.exit(4); }
else if (cmd === "schedule" && sub === "list") say(before.some((c) => c[0] === "schedule" && c[1] === "add" && c.length > 3) ? "sch_1  Mondays 09:00  copy-squad" : "nothing scheduled");
else if (cmd === "brief" && sub === "request") { const f = path.join(desk, "request.md"); fs.writeFileSync(f, args.slice(args.indexOf("--text") + 1)[0] ?? ""); say(f); }
else if (cmd === "brief" && sub === "template") say("## Goal\n\n## Request\nrequest: <path>\n\n## Decisions\n\n## Inputs\n\n## Done when\n");
else if (cmd === "brief" && sub === "check") say("ok: the brief has every label the engine needs");
else if (cmd === "intake") say("no questions declared");
else if (cmd === "cards") say(`${args[2]}: takes a request in plain words, delivers finished files. Refuses: legal advice.`);
else if (cmd === "decide") say("decision models: subscription only");
else if (cmd === "doctor") say("runtimes: claude-code ok · codex ok · antigravity-cli ok\nengine ok");
else if (cmd === "dispatch") {
  if (!args.some((a) => a.startsWith("--exec"))) { console.error("refused: pass --exec"); process.exit(4); }
  say(`${JOB} started in the background as ${work} (launch receipt, not the result)\noutputs: ${OUTPUTS}`);
} else if (cmd === "multi-target") say(sub === "plan" ? "plan ok: brand → page" : sub === "run" ? `${JOB} started in the background\noutputs: ${OUTPUTS}` : "brand: running\npage: waiting for brand");
else if (cmd === "job" && (sub === "list" || sub === "status" || sub === "wait")) say(sub === "list" || sub === "status" || !mine ? RUNNING : `${RUNNING}\nstill running`);
else if (cmd === "job" && sub === "cancel") say(`stopped; "nrv job resume ${JOB}" goes on from where it was`);
else if (cmd === "job" && sub === "tell") say("kept; the worker reads it at its next step");
else if (cmd === "run-track") say(sub === "stop" ? "stopped" : `run r_12  ${work}  running`);
else if (cmd === "revise") say(`${JOB} started: web-studio goes on in its own session`);
else if (cmd === "exec") say("Reviewed src/app.ts: one problem, line 3 divides by zero when the list is empty.");
else if (cmd === "schedule") say("sch_1 saved: next 2026-12-29 09:00");
else if (cmd === "bot" && sub === "list") say("pixel   Hermes     draws pictures");
else if (cmd === "bot") say("saved: cat.png");
else if (cmd === "team") say(sub === "candidates" ? "brandcraft: creative director, brand designer\nweb-studio: page designer, front-end developer" : "ok");
else if (cmd === "ask") say("Price on value, not on hours. Name the result, then the guarantee.");
else say("ok");
