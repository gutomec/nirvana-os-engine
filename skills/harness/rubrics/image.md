---
name: image
display_name: "Image / Visual (photo, illustration, banner, logo)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 70
applies_to_produces:
  - image
  - illustration
  - banner
  - logo
  - infographic
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - imagem
  - ilustracao
  - ilustração
  - logotipo
  - capa
  - thumbnail
  - poster
  - infografico
  - infográfico
description: |
  Evaluates images descriptively. The judge is given the image's absolute
  path, type and size, never its bytes, and opens that one file itself. Judges
  whether it is the image that was asked for and whether anything in it is
  broken. Composition, palette and typography are the person's.
---

# Image Rubric

## Inputs
```json
{
  "artifact": "<the image, given by its path>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **brief_fidelity** (weight 60)  
   Everything the brief asked for is there, as it asked, with nothing it ruled
   out. A format, length, tone, platform or style counts here only when the
   brief names it.

2. **no_artifacts** (weight 30)  
   Nothing is broken by accident: a hand with six fingers, wrong anatomy,
   garbled or misspelled text, an object cut or fused with another. A
   distortion the brief or the chosen style means is not one.

3. **readable** (weight 10)  
   Text that is meant to be read can be read: not cut off, not covered, not
   lost against its background.

## Output schema
Default. `critique[]` cites the region of the image when relevant.
