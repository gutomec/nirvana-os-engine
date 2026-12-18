---
name: prose_shortform
display_name: "Prose — Shortform (post, copy, caption, comment)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 75
applies_to_produces:
  - blog-post
  - instagram-post
  - twitter-thread
  - linkedin-post
  - newsletter
  - copy
  - caption
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - post
  - post-instagram
  - post-blog
  - artigo
  - legenda
  - copy-de-anuncio
  - social-post
  - ad-copy
  - email
  - email-marketing
  - roteiro-de-post
description: |
  Short texts: a post, a caption, an e-mail, a note. Judges whether the text
  does what was asked and whether what it says is right. An opening hook, a
  call to action, hashtags or line breaks count only when the brief asks.
---

# Prose Shortform Rubric

## Inputs
```json
{
  "artifact": "<text>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **brief_fidelity** (weight 55)  
   Everything the brief asked for is there, as it asked, with nothing it ruled
   out. A format, length, tone, platform or style counts here only when the
   brief names it.

2. **factual_precision** (weight 25)  
   Facts, numbers, dates, names and quotes are right, and none is invented.

3. **complete_and_coherent** (weight 20)  
   The text is finished: no placeholder, nothing cut short. It does not
   contradict itself.

## Output schema
Same as prose-longform: `verdict`, `total_score`, `criteria_scores[]`, `critique[]`.
