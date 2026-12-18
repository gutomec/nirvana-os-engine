---
name: design
display_name: "Design (UI, landing page, design system, mockup)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 75
applies_to_produces:
  - landing-page
  - mockup
  - design-system
  - ui-component
  - figma-frame
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - design
  - pagina-de-vendas
  - página-de-vendas
  - landing
  - wireframe
  - prototipo
  - protótipo
  - identidade-visual
  - brand-kit
  - site
description: |
  A page, screen, mockup or design system. Judges whether it is what was asked
  and whether it works for whoever opens it. Layout, section order, palette,
  type and spacing are the person's. A named standard, such as WCAG 2.2 AA, is
  charged when the brief asks for it.
---

# Design Rubric

## Inputs
```json
{
  "artifact": "<HTML/CSS code or a description of the screen>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **brief_fidelity** (weight 50)  
   Everything the brief asked for is there, as it asked, with nothing it ruled
   out. A format, length, tone, platform or style counts here only when the
   brief names it.

2. **it_works** (weight 30)  
   Nothing is broken: no overlapping or cut-off content, no control that leads
   nowhere when the brief expects it to act, no missing image, no placeholder
   left behind.

3. **anyone_can_use_it** (weight 20)  
   Text can be read against its background, a field says what goes in it, and an
   image that carries information says it in words too. This is about a person
   who could not use the page, never about how it looks.

## Output schema
Default.
