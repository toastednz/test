# Choir of one

A study of one TikTok clip by **@officialjukenn2**: nine takes of one singer, stacked into a
nine-part a cappella harmony. This folder holds

- the nine takes, separated from the mono mix (`site/media/parts/`, one video per part: its tile
  with that take's voice alone),
- a website (`site/`) where each take can be soloed, the nine faces can be given new chords, and
  an uploaded song or video gets six or nine of him harmonising along,
- the scripts that produced all of it (`pipeline/`), and tests (`tests/`).

The source clip itself is not in the repository.

## Run the site

It is plain files, no build step. Serve `site/` with any static server that supports range
requests (the tile video needs them to seek), for example `npx http-server site`.

| View | What it does |
|---|---|
| The original | Plays the nine separated stems in sync with the nine video tiles. Tap a face to solo it. The score is the transcription the separation used. |
| Chord lab | A sampler built from the separated voice sings any of 53 chord types in several voicing styles, random chords, and generated progressions (gospel, neo-soul, Collier-style, negative harmony, Coltrane changes, planing, chromatic mediants, lydian ladder, one-note reharmonisation, random walk, microtonal). Equal temperament or just intonation. |
| Harmonise a song | Decodes an uploaded audio or video file in the browser, finds tempo, beats, key, chords and melody, writes parts for 6 or 9 voices and plays them with the recording. Nothing is uploaded anywhere. |

## How the voices were separated

The clip has no stereo separation, and the nine takes are the same voice, so the parts can only be
told apart by pitch:

1. Find spectral peaks at three window lengths and the moments the harmony changes.
2. Pick the nine sung notes for each chord (harmonic sieve), enforce one voicing across repeats of
   the same chord, and fix the passages that never repeat by hand (`score_final.py`).
3. Fit every voice's harmonics to the mix by least squares, frame by frame, with a long-window
   pass supplying priors. Where two voices share a partial exactly, the split favours the voice
   whose fundamental it is.
4. Share what is left over (breath, room) between the stems in proportion to their energy, so the
   nine stems add up to the original mix exactly.

`pipeline/run.sh clip.mp4 workdir` documents the full chain. The steps were run one at a time
while this was built; the script as a whole has not been re-run end to end.

## How the sampled choir is made to sound sung

The Chord lab and the harmoniser sing with a sampler, not with the recording itself. Measured
against the clip, three things separate a sampled chord from the real one, and each is put back:

- **Tone.** The singer's soft "ooh" is close to a pure tone. Each sampler note is a held note from
  one separated take, cleaned of traces of the other voices (`purify_samples.py`). By default it
  is played as recorded; Vowel and Warmth add overtones only when turned up.
- **Air.** Under the voices the clip has a steady bed of noise, about 22 dB below the singing,
  most of it above 1 kHz. `build_air.py` measures its spectrum between the sung partials and
  writes a loop of noise with that spectrum; the sampler puts it under every voice at the
  measured level.
- **Movement.** In the clip the voices of a chord sit about 11 cents apart, a held note wanders
  by about 9 cents and 1 to 2 dB, and chord changes are slides of 150 to 300 ms that the nine
  takes do not make at the same moment. The sampler staggers entries, scoops into notes, lands
  each note a few cents off, lets pitch and level drift, slides between chords, and has a voice
  take a breath after 7 to 13 seconds of singing (`site/js/choir.js`, the Human feel control).

"Sing the clip's own chords" in the Chord lab has the sampler sing the opening of the clip note
for note, for comparison with the first tab.

## What is and is not known

- The parts are separated by pitch alone. When two takes sing an octave or a twelfth apart, their
  overtones coincide and the split between them is an estimate.
- The clip labels one tile "melody" and one "bass". Which of the seven "harmony" tiles sang which
  line cannot be recovered from the audio; they are assigned from low to high.
- Residual energy not explained by the nine voices is about -11 dB overall (about -13 to -17 dB
  on the main chords, about -7 to -9 dB in the brighter middle passage).
- He sings a soft "ooh" that is close to a pure tone. The sampler's Vowel and Warmth controls add
  overtones that are not in the recording.
- Everything the choir sings outside "The original" is his recorded voice re-pitched, not a
  performance by him.

## Tests

```
node tests/analyze/run-all.js   # song analysis (tempo, key, chords, melody) on synthetic songs
node tests/harmony/run.js       # chords, voicings, progressions, arranger
```

## Credits

Voice and video: @officialjukenn2. MP3 export uses the LAME encoder through lamejs (LGPL), loaded
from a CDN when a mix is saved.
