// runtime-abilities.ts: what each runtime does with tools of its own.
//
// A worker and whoever writes its brief have to know what the runtime can make
// before they decide what the work is made of: one that did not know Codex
// draws delivered a page with no picture in it. Only what was seen in the
// program itself is listed (its tool list, `codex features list`, its own
// help), with the date of the last look; what a model could do and its program
// gives no tool for is not.
export type OwnMedia = "image" | "video" | "tts";
export interface OwnTool { kind: OwnMedia; tool: string; does: string }

/** Looked at on 2026-12-28. A runtime with no line has no media tool of its own. */
export const OWN_TOOLS: Readonly<Record<string, readonly OwnTool[]>> = {
  codex: [{ kind: "image", tool: "image_gen", does: "makes and edits images" }],
  "antigravity-cli": [{ kind: "image", tool: "generate_image", does: "makes and edits images" }],
  "grok-cli": [
    { kind: "image", tool: "image_gen", does: "makes images" },
    { kind: "image", tool: "image_edit", does: "edits images" },
    { kind: "video", tool: "image_to_video", does: "makes a video from an image" },
    { kind: "video", tool: "reference_to_video", does: "makes a video from several reference images" },
  ],
  // 1.5.5 offers the video tool by the account (its own skill: "when a video generation tool is in your tool list").
  "muse-code": [
    { kind: "image", tool: "image_generation", does: "makes images" },
    { kind: "video", tool: "video_generation", does: "makes short videos, where the account has it" },
  ],
};

export const ownTools = (runtime: string): readonly OwnTool[] => OWN_TOOLS[runtime] ?? [];

/** The tools in words: "image_gen (makes images), image_to_video (makes a video from an image)". */
export const ownToolsInWords = (runtime: string): string => ownTools(runtime).map((t) => `${t.tool} (${t.does})`).join(", ");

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

/** What a worker is told of the runtime it runs on, after its directive. */
export function ownToolsDirective(runtime: string): string {
  const tools = ownToolsInWords(runtime);
  return `${OWN_WEB}\n\n${makesDirective(tools)} What any other program or model here reads, makes and is best at: \`nrv models [<runtime>]\`, answered at once.`;
}

function makesDirective(tools: string): string {
  return tools
    ? `WHAT THIS PROGRAM MAKES ON ITS OWN: ${tools}. Use it where it makes this work better, beside all you can write and run, and any tool connected to this program. Your tool list has the last word: what else it makes is yours to use too.`
    : "WHAT THIS PROGRAM MAKES ON ITS OWN: text and code. It has no image, video or speech tool of its own, so draw and animate in code (SVG, CSS, canvas, WebGL), or with a tool connected to this program. Your tool list has the last word: what it makes is yours to use.";
}
