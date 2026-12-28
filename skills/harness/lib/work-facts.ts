// work-facts.ts — the numbers and facts every part of a work shares.
//
// Parts that run at the same time each worked out their own numbers: one screen
// of a book said 560 kg lasts 346 days and another that it is 47 kg a month, a
// number that supposes 365. Six of the serious points a judge found in December
// 2026 were a part contradicting another, all of them after the whole was
// ready, when a correction costs a round. The sheet is one file of the work:
// the plan writes what it knows, a part reads it before it writes a number and
// adds the ones it settles, and the judge reads it with the files.
import * as fs from "node:fs";
import * as path from "node:path";

export const FACTS_FILE = "FACTS.md";
export const factsFile = (folder: string): string => path.join(folder, FACTS_FILE);

const HEADER = `# Numbers and facts of this work

One line each: what it is, its value with the unit, how it comes out, and the part that wrote it.
`;
const line = (fact: string): string => `- ${fact.replace(/\s+/g, " ").replace(/^[-*]\s+/, "").trim()}`;
/** The lines that state a fact, without the heading. */
const lines = (text: string): string[] => text.split("\n").filter((l) => /^\s*[-*]\s+\S/.test(l));

/** Makes the sheet of a work, once, with what is known before any part starts. What a part wrote is never lost. */
export function openFacts(folder: string, given: readonly string[] = []): string {
  const file = factsFile(folder);
  fs.mkdirSync(folder, { recursive: true });
  try { fs.writeFileSync(file, HEADER, { encoding: "utf8", flag: "wx" }); } catch { /* a part of this work made it already */ }
  const held = new Set(lines(fs.readFileSync(file, "utf8")));
  const missing = given.map(line).filter((l) => l !== "- " && !held.has(l));
  if (missing.length) fs.appendFileSync(file, `${held.size ? "" : "\n"}${missing.join("\n")}\n`, "utf8");
  return file;
}

/** What the sheet states, or "" when nothing was written in it. */
export function readFacts(folder: string): string {
  try { return lines(fs.readFileSync(factsFile(folder), "utf8")).join("\n"); } catch { return ""; }
}

/** What a part is told of the sheet. */
export function workFactsDirective(folder: string): string {
  const now = readFacts(folder);
  return [
    "", "",
    "NUMBERS AND FACTS SHARED BY THE PARTS OF THIS WORK:",
    `Other parts of this work are being made by others, some at this moment. ${factsFile(folder)} holds the numbers, names, prices and dates they share. It is the one file outside your folder you write in, and only by adding lines.`,
    ...(now ? ["What it says now:", now] : ["It is still empty."]),
    "- Read it before you write a number, name, price or date another part may also give, and use it as it is there.",
    "- When you settle one others may need, add a line at once: what it is, the value with its unit, how it comes out, your part. Add it with a command that appends, and never change or remove a line.",
    "- When one is wrong, leave it, add the right one below saying which it replaces and why, and use the right one: the last line about a thing is the one that counts.",
    "- Read it again before you finish, and make your files agree with it and with each other.",
  ].join("\n");
}
