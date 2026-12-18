---
name: video
display_name: "Video (reel, ad, explainer)"
type: harness_rubric
version: 2.0.0
target_model: inherit
pass_threshold: 70
applies_to_produces:
  - video
  - reel
  - explainer
  - ad-video
# PT/EN synonyms of the slugs above (rubric-selector.ts): the same artifact
# spelled the other way selects this rubric instead of the generic fallback.
aliases:
  - vídeo
  - reels
  - anuncio-em-video
  - roteiro-de-video
  - motion-graphic
  - shorts
description: |
  A video, or the script, storyboard or notes of one. Judges whether it is what
  was asked and whether it works. The opening, the pacing, captions, music and a
  call to action are the person's, and count only when the brief asks for them.
---

# Video Rubric

## Inputs
```json
{
  "artifact": "<the script, storyboard or description; a video file comes by its path>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **brief_fidelity** (weight 55)  
   Everything the brief asked for is there, as it asked, with nothing it ruled
   out. A format, length, tone, platform or style counts here only when the
   brief names it.

2. **correct_content** (weight 25)  
   What is said and what is written on screen is right and not invented, and
   the two do not contradict each other.

3. **it_works** (weight 20)  
   Nothing is broken: no part missing or cut short, no placeholder, no text or
   speech that cannot be read or understood, no frozen or black stretch the
   piece does not mean.

## Output schema
Default. `critique[]` cites timecodes (mm:ss) or the scene when there is one.
