---
name: data_research
display_name: "Data / Research (research report, data analysis, dataset)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 75
applies_to_produces:
  - market-research
  - competitive-analysis
  - dataset
  - data-analysis
  - benchmark
  - audit-report
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - pesquisa
  - pesquisa-de-mercado
  - analise-de-dados
  - análise-de-dados
  - analise-competitiva
  - análise-competitiva
  - relatorio-de-pesquisa
  - auditoria
  - research
  - planilha
description: |
  Research and data. Judges whether it answers what was asked and whether what it
  states is true and can be checked. The sections and their order are the
  person's, and count only when the brief asks for them.
---

# Data / Research Rubric

## Inputs
```json
{
  "artifact": "<full report or dataset>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **source_grounding** (weight 30) **[HARD GATE]**  
   A figure or fact the reader will rely on can be traced: to a source, to the
   data delivered with it, or to what the brief gave. Where the source is cited
   is the author's choice. **A conclusion resting on a figure nobody can trace
   is severity high.**

2. **no_fabrication** (weight 30)  
   Names, dates, studies and quotes exist as cited. Beware of invented
   "executives of company X" and papers that do not exist.

3. **brief_fidelity** (weight 30)  
   Covers the requested scope, as it was asked. A format, a section or a method
   counts here only when the brief names it.

4. **calibration** (weight 10)  
   Does not state as certain what is uncertain, nor opinion as data.

## Output schema
Default. `critique[]` must cite evidence for each item.
