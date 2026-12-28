// What a list command (`nrv list-squads`, `list-businesses`, `list-clones`) does with the
// words after it, and what it tells a person whose library is empty.
//
//   nrv list-squads video edit    only the squads whose name or description has every word
//
// Matching ignores case and accents, so "video" finds "vídeo" and "Video".

/** Lower case, with accents taken off: what two spellings of a word share. */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The filter words a list was given: its positional arguments, folded; none means the whole list. */
export function filterWords(positional: string[]): string[] {
  return positional.flatMap((word) => foldText(word).split(/\s+/)).filter(Boolean);
}

/** Whether every word is in one of the texts. No words: every entry matches. */
export function matchesWords(words: string[], ...texts: (string | undefined | null)[]): boolean {
  if (!words.length) return true;
  const haystack = foldText(texts.filter(Boolean).join(" "));
  return words.every((word) => haystack.includes(word));
}

/** The line under a filtered total: which words, and how to see all again. */
export function filterNote(words: string[], kind: string, shown?: number): string {
  if (!words.length) return "";
  // No word matched: the same need may be written another way, and find looks by what an entry does.
  if (shown === 0) return `  (none of the ${kind} has: ${words.join(" ")} · nrv find "${words.join(" ").replace(/"/g, "")}" looks by what they do · without the words, all of them)`;
  return `  (only the ${kind} with: ${words.join(" ")} · without the words, all of them)`;
}

/** What a person with an empty library can do next, for stderr so a script reading stdout sees the same list. */
export function emptyLibraryHint(kind: "businesses" | "squads" | "mind-clones"): string {
  return [
    `  Your library has no ${kind} yet. Ways forward:`,
    `    nrv dispatch --agent-x "<request>" --exec   the generalist does the work with no library at all`,
    `    install a pack from https://squads.sh       ready-made businesses, squads and mind-clones`,
    `    ask your AI agent to "create a ${kind === "mind-clones" ? "mind-clone of <author>" : kind === "squads" ? "squad for <work>" : "business for <work>"}"`,
  ].join("\n");
}
