---
name: audio
display_name: "Audio (narration, podcast, music, effects)"
type: harness_rubric
version: 1.0.0
target_model: inherit
pass_threshold: 70
applies_to_produces:
  - audio
  - podcast
  - narration
  - voiceover
  - music
# PT/EN synonyms of the slugs above (rubric-selector.ts).
aliases:
  - áudio
  - narracao
  - locucao
  - musica
  - jingle
  - sound-effect
  - audiobook
description: |
  A sound file: a narration, a podcast, a song, an effect. Judges whether it is
  what was asked and whether it works. The voice, the pacing, the loudness and
  the music are the person's, and count only when the brief asks for them.
---

# Audio Rubric

## Inputs
```json
{
  "artifact": "<a sound file, given by its path, with what a program measured on it and the words heard in it>",
  "brief": "<the brief, with the person's own words when it carries them>"
}
```

## Criteria

1. **brief_fidelity** (weight 55)  
   Everything the brief asked for is there, as it asked, with nothing it ruled
   out. A length, a language, a voice, a loudness or a style counts here only
   when the brief names it.

2. **correct_content** (weight 25)  
   What is said is right and not invented. A transcriber can mishear a word or
   a name: a small difference between the words heard and the script is no
   item, a sentence that is missing or that says another thing is.

3. **it_works** (weight 20)  
   Nothing is broken: no part missing or cut short, no silence the piece does
   not mean, no clipping, no side without sound.

## Output schema
Default. `critique[]` cites timecodes (mm:ss) when there is one.
