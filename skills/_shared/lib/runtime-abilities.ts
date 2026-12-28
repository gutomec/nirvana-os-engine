// runtime-abilities.ts: what each runtime makes with tools of its own.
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

/** What a worker is told of the runtime it runs on, after its directive. */
export function ownToolsDirective(runtime: string): string {
  const tools = ownToolsInWords(runtime);
  return tools
    ? `WHAT THIS PROGRAM MAKES ON ITS OWN: ${tools}. Use it where it makes this work better, beside all you can write and run, and any tool connected to this program. Your tool list has the last word: what else it makes is yours to use too.`
    : "WHAT THIS PROGRAM MAKES ON ITS OWN: text and code. It has no image, video or speech tool of its own, so draw and animate in code (SVG, CSS, canvas, WebGL), or with a tool connected to this program. Your tool list has the last word: what it makes is yours to use.";
}
