---
name: prose_longform
display_name: "Prose — Longform (book, report, essay, dossier)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 70
applies_to_produces:
  - book
  - longform-report
  - ensaio
  - dossie
  - market-research-report
  - board-memo
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - livro
  - relatorio
  - relatório
  - ebook
  - dossier
  - whitepaper
  - long-form-report
  - memorando
  - report
description: |
  Long texts. Judges whether the text does what was asked and whether what it
  says is right. Structure, length and style are the person's, and count only
  when the brief asks for them.
---

# Prose Longform Rubric

## Inputs
```json
{
  "artifact": "<full text>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria (each scored 0-10, weighted)

1. **brief_fidelity** (weight 50)  
   Everything the brief asked for is there, as it asked, with nothing it ruled
   out. A format, length, tone, platform or style counts here only when the
   brief names it.

2. **factual_precision** (weight 30)  
   Facts, numbers, dates, names and quotes are right, and none is invented. A
   claim the reader will act on is not made up to sound precise.

3. **complete_and_coherent** (weight 20)  
   The text is finished: no placeholder, no passage cut short, no part
   announced and missing. It does not contradict itself.

## Output schema (judge must return)
```json
{
  "verdict": "pass" | "fail",
  "total_score": <0-100>,
  "criteria_scores": [
    { "name": "<criterion>", "score": <0-10>, "weight": <number>,
      "rationale": "<short>", "severity": "low"|"medium"|"high"|null,
      "fixable": true|false }
  ],
  "critique": [
    { "id": "<c1>", "severity": "high|medium|low",
      "issue": "<concrete problem>", "suggested_fix": "<actionable>" }
  ]
}
```
