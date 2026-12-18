---
name: code
display_name: "Code (snippets, modules, scripts)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 75
applies_to_produces:
  - code
  - script
  - module
  - api-endpoint
  - migration
  - refactor
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - codigo
  - código
  - script-python
  - biblioteca
  - componente
  - patch
  - cli
  - test-suite
  - sdk
description: |
  Code artifacts. Judges whether the code does what was asked, whether it would
  run and whether it is safe. Style, comments and choice of libraries are the
  project's, and count only when the brief asks for them.
---

# Code Rubric

## Inputs
```json
{
  "artifact": "<full code>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **brief_fidelity** (weight 40)  
   Does what was asked, all of it, with nothing it ruled out. Tests,
   documentation, a style or a library count here only when the brief names
   them.

2. **correctness_static** (weight 40)  
   It would run and give the right result: complete imports, coherent types, no
   typo in a name, no await outside async, no case the request clearly includes
   left unhandled. We do not run it; static checks only.

3. **security_smells** (weight 20)  
   No command injection (shell=True with direct input), SQL injection (string
   concatenation in queries), hardcoded credential, or eval on external input.

## Output schema
Default.
