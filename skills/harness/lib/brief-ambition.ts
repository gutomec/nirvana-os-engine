// brief-ambition.ts — a "Done when" line that is a target, not a check.
//
// "10x faster" is a good thing to aim for and a poor thing to judge by: the
// judge reads every Done when line, so an honest 6x gain fails it, and the
// worker learns that a bigger number passes. The target belongs in Goal; Done
// when checks the measurement itself. `nrv brief check` warns, and never fails,
// on a line that names a big gain with nothing anyone can measure it by.

// i18n-user-facing: PT and ES phrases matched against briefs
const AMBITION = new RegExp([
  String.raw`\b\d+\s?x\b`,
  String.raw`\b\d+\s?(times|vezes|veces)\b`,
  String.raw`\b(much|far|way|vastly|dramatically|drastically|significantly|radically) (better|faster|smaller|cheaper|more)\b`,
  String.raw`\b(dramatically|drastically|significantly|radically)\b`,
  String.raw`\bmuito (melhor|mais|menor)\b`,
  String.raw`\bmucho (mejor|más|menor)\b`,
  String.raw`\b(drasticamente|significativamente|radicalmente|dramaticamente)\b`,
  String.raw`\b(orders? of magnitude|ordens? de grandeza|[oó]rdenes de magnitud)\b`,
].join("|"), "i");

// A number with the unit it is measured in.
// i18n-user-facing: PT and ES unit words matched against briefs
const MEASURED = /\b\d+(?:[.,]\d+)?\s?(ms|s|secs?|seconds?|segundos?|min|minutes?|minutos?|h|hours?|horas?|%|kb|mb|gb|px|fps|lines?|linhas?|l[ií]neas?|files?|arquivos?|archivos?|errors?|erros?|errores?|requests?|requisi[cç][oõ]es|usd|brl|eur)\b|\b\d+(?:[.,]\d+)?\s?%|(us\$|r\$|€|\$)\s?\d/i;

// Something the line is checked against: a test, a schema, a rubric, a file.
// i18n-user-facing: PT and ES words matched against briefs
const REFERENCE = /\b(tests?|testes?|pruebas?|schema|esquema|rubric|rubrica|r[uú]brica|benchmark|baseline|_MEASURES\.json|measured|medid[oa]s?)\b|`[^`]+`|\b[\w./-]+\.(ts|js|py|json|md|csv|yaml|yml|html|sh)\b/i;

/** Whether a Done when line names a big gain with no measure or reference to check it by. */
export function isUncheckedTarget(line: string): boolean {
  return AMBITION.test(line) && !MEASURED.test(line) && !REFERENCE.test(line);
}

/** One warning per such line of the brief's Done when. */
export function ambitionWarnings(criteria: Array<{ description: string }>): string[] {
  return criteria
    .filter((c) => isUncheckedTarget(c.description))
    .map((c) => `Done when: "${c.description}" is a target with no measure anyone can check. Put the target in Goal; under Done when, check the measurement (before and after taken the same way, the factor reached, written in _MEASURES.json).`);
}
