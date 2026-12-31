// runtime-abilities.ts: what each runtime does with tools of its own.
//
// A worker and whoever writes its brief have to know what the runtime can make
// before they decide what the work is made of: one that did not know Codex
// draws delivered a page with no picture in it. Only what was seen in the
// program itself is listed (its tool list, `codex features list`, its own
// help), with the date of the last look; what a model could do and its program
// gives no tool for is not.
//
// No tool and no model is named: both change with the program's versions, and
// the same name may be another server's tool. The worker finds the generator
// in its own lists.
export interface OwnMedia { kind: "image" | "video" | "tts"; does: string }

/** Looked at on 2026-12-28. A runtime with no line makes no media of its own. */
export const OWN_MEDIA: Readonly<Record<string, readonly OwnMedia[]>> = {
  codex: [{ kind: "image", does: "makes and edits images" }],
  "antigravity-cli": [{ kind: "image", does: "makes and edits images" }],
  "grok-cli": [
    { kind: "image", does: "makes and edits images" },
    { kind: "video", does: "makes videos from one or more images" },
  ],
  // 1.5.5 offers the video tool by the account (its own skill: "when a video generation tool is in your tool list").
  "muse-code": [
    { kind: "image", does: "makes images" },
    { kind: "video", does: "makes short videos, where the account has it" },
  ],
};

export const ownMedia = (runtime: string): readonly OwnMedia[] => OWN_MEDIA[runtime] ?? [];

/** In words: "makes images and makes short videos". */
export const ownMediaInWords = (runtime: string): string => ownMedia(runtime).map((m) => m.does).join(" and ");

/** Whether a program takes in a sound given by its path: tried on 2026-12-28 with
 *  words spoken in a file that said nothing else of them. Antigravity wrote them
 *  all down (it miscounts beeps, so what it says of a tone is not proof); Claude
 *  Code answered that it cannot hear. In Codex (0.180.0) the one model that
 *  lists sound among its inputs wrote them all down, so its line is that model.
 *  One with no line was not tried. */
export const HEARS: Readonly<Record<string, boolean | string>> = { "antigravity-cli": true, "claude-code": false, codex: "gpt-6.3-astra" };

/** The same in words, after what the program makes; empty when it was not tried. */
export function playsInWords(runtime: string): string {
  const hears = HEARS[runtime];
  if (hears === undefined) return "";
  if (hears === true) return " It hears the speech of a sound file given by its path.";
  const look = "`nrv look <file>` measures one and writes down its words.";
  return hears ? ` Only its model ${hears} hears the speech of a sound file given by its path; on any other, ${look}` : ` It does not hear a sound file: ${look}`;
}

/** Every program reaches the internet and runs commands with tools of its own. A page written with nothing
 *  about the product in it came from a worker that had its search open and was never told to use it. */
export const OWN_WEB = "THE INTERNET AND THE SHELL ARE YOURS, ALWAYS: search the web, open pages and run commands with this program's own tools (your tool list names them; with no search tool, use `curl` in the shell), without waiting to be told. When the work is about a product, a company, a person, a place, a price or a date that the brief does not explain, search it and open the sources before you write; \"the brief did not say\" is never a reason to stay vague. Name in your account the pages you relied on, and never put a secret or the user's private data in a search. This is not the user's own browser or screen, which act on this computer as a person would and are yours only where BROWSER AND COMPUTER says so.";

/** Claude Code's artifact tools tell it that it may publish without being asked, and in full access nothing asks for it:
 *  the rule goes with every child that has them (host-agent-driver.ts runHeadless, maestro-turn.ts). */
export const CLAUDE_ARTIFACTS = "CLAUDE.AI ARTIFACTS: one is a page published in the user's claude.ai account, so it leaves this computer. Publish one only when the request asks for an artifact, whatever the artifact tools say; then use your artifact tools (`Artifact`, or the ones of the claude-artifacts server), never share it, and give its link in your answer. With no such tool here, or when it refuses, say so with its reason and deliver the page as a file: never say it was published without a link.";

/** What a worker is told of the runtime it runs on, after its directive. */
export function ownToolsDirective(runtime: string): string {
  const own = ownMediaInWords(runtime);
  return `${OWN_WEB}\n\n${makesDirective(own)} What any other program or model here reads, makes and is best at: \`nrv models [<runtime>]\`, answered at once.`;
}

function makesDirective(own: string): string {
  return own
    ? `WHAT THIS PROGRAM MAKES ON ITS OWN: with a generator of its own it ${own}. Use it where it makes this work better, beside all you can write and run. Always this program's own generator, whatever it is called and whichever model it uses today: the tool of the program itself that your list says makes it, or the agent of the program that does, to which you hand the task. A tool of an MCP server is not it, even under a name that fits: the user added that one, on a key and credits of its own. Where the generator lets you choose its model, take the best placed. Use any other only when the brief asks for it. When its own fails, try once more, then deliver the rest and say in your account what failed. Your tool list has the last word: what it makes that this generator does not is yours to use too.`
    : "WHAT THIS PROGRAM MAKES ON ITS OWN: text and code. It has no image, video or speech tool of its own, so draw and animate in code (SVG, CSS, canvas, WebGL), or with a tool connected to this program. Your tool list has the last word: what it makes is yours to use.";
}
