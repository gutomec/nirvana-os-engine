/**
 * What a mistyped word most likely meant, among the words a command knows: its commands, flags or setting keys.
 * Shared so every "did you mean" in the engine answers the same way.
 */

/** Edits from one word to the other: a letter added, removed, changed, or two side by side swapped. */
export function typoDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** The words `typed` most likely meant: one or two letters off (one per four letters typed), or a word it starts. Best first. */
export function closestWords(typed: string, words: Iterable<string>, limit = 4): string[] {
  const word = typed.trim().toLowerCase();
  if (!word) return [];
  const near = Math.max(1, Math.floor(word.length / 4));
  return [...new Set(words)]
    .map((name) => ({ name, distance: typoDistance(word, name.toLowerCase()), starts: word.length >= 3 && name.toLowerCase().startsWith(word) }))
    .filter((c) => c.distance <= near || c.starts)
    .sort((x, y) => x.distance - y.distance || x.name.length - y.name.length)
    .slice(0, limit)
    .map((c) => c.name);
}
