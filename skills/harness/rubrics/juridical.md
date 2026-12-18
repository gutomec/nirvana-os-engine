---
name: juridical
display_name: "Juridical (legal opinion, petition, contract, case law)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 80
applies_to_produces:
  - parecer
  - peticao
  - contrato
  - jurisprudencia
  - juridical-research
  - analise-contratual
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - parecer-juridico
  - parecer-jurídico
  - petição
  - peça-processual
  - contract
  - legal-opinion
  - legal-research
description: |
  High threshold (80) because legal errors are costly. Cites legislation and case
  law only when verifiable; no hallucinated case numbers, precedents or
  articles. The shape of the piece is the author's, except where the law itself
  requires a form.
---

# Juridical Rubric

## Inputs
```json
{
  "artifact": "<full text>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **citation_verifiability** (weight 35) **[HARD GATE]**  
   Cited statute articles exist and are pertinent. Cited precedents exist
   (labor, supreme and superior courts, state courts where applicable), with a
   real number. **An invented citation is severity high.**

2. **brief_fidelity** (weight 35)  
   Answers the question as it was put, or does the act that was asked for. A
   format, a section or a summary counts here only when the brief names it.

3. **legal_correctness** (weight 30)  
   Applies the right law for the declared jurisdiction (not the labor code to a
   civil partnership, nor the consumer code to B2B). Meets a form only where the
   law itself requires it for the act to be valid, never by custom.

## Output schema
Default. Severity HIGH is required for any citation_verifiability issue.
