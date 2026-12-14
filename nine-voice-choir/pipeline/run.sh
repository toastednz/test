#!/usr/bin/env bash
# Rebuilds every media file of the site from the source clip.
# Usage: pipeline/run.sh /path/to/clip.mp4 /path/to/workdir
# Needs: ffmpeg, python3 with numpy scipy soundfile.
set -euo pipefail
CLIP="$1"; W="$2"; HERE="$(cd "$(dirname "$0")" && pwd)"; SITE="$HERE/../site/media"; PARTS="$SITE/parts"
mkdir -p "$W/stems" "$SITE/stems" "$SITE/samples" "$PARTS"

# 1. audio: the clip is mono in practice (L and R are the same take), 56.9 s of singing
ffmpeg -v error -y -i "$CLIP" -ac 1 -ar 44100 "$W/audio.wav"

# 2. what was sung: spectral peaks -> chord boundaries -> nine notes per chord -> repeated-chord consensus -> hand-checked score
python3 "$HERE/multi.py"       "$W/audio.wav" "$W/mpeaks.pkl"
python3 "$HERE/bounds.py"      "$W/audio.wav" "$W/bounds.pkl"
python3 "$HERE/voices.py"      "$W/mpeaks.pkl" "$W/bounds.pkl" "$W/voices.pkl"
python3 "$HERE/consensus.py"   "$W/voices.pkl" "$W/final.pkl"
python3 "$HERE/score_final.py" "$W/final.pkl" "$W/final2.pkl"

# 3. separation: harmonic least squares against that score, then nine stems that sum back to the mix
python3 "$HERE/separate.py" "$W/audio.wav" "$W/mpeaks.pkl" "$W/final2.pkl" "$W/sep.pkl" 57
python3 "$HERE/stems.py"    "$W/sep.pkl" "$W/stems"
for k in 1 2 3 4 5 6 7 8 9; do ffmpeg -v error -y -i "$W/stems/stem$k.wav" -ac 1 -b:a 80k "$SITE/stems/stem$k.mp3"; done
ffmpeg -v error -y -i "$W/stems/mix.wav" -ac 1 -b:a 128k "$SITE/stems/mix.mp3"

# 4. sampler notes for the playable choir
python3 "$HERE/harvest.py"       "$W/sep.pkl" "$W/harvest.pkl"
python3 "$HERE/build_samples.py" "$W/sep.pkl" "$W/harvest.pkl" "$W/choir_raw.wav" "$W/choir_raw.json"
#    ...each cleaned down to its one voice, and the recording's own air noise as a loop
python3 "$HERE/purify_samples.py" "$W/choir_raw.wav" "$W/choir_raw.json" "$SITE/samples/choir.wav" "$W/choir_pure.json"
python3 "$HERE/build_air.py"      "$W/sep.pkl" "$SITE/samples/air.wav" "$W/air.json"
python3 -c "import json,sys; m=json.load(open(sys.argv[1])); m['air']=json.load(open(sys.argv[2])); json.dump(m,open(sys.argv[3],'w'),separators=(',',':'))" "$W/choir_pure.json" "$W/air.json" "$SITE/samples/choir.json"

# 5. the score shown on the site
python3 "$HERE/score_json.py" "$W/sep.pkl" "$SITE/score.json"

# 6. video: nine label-free tiles in one 558x456 grid (each tile 186x152), no audio
XS="4 194 384"; YS="262 451 641"; FC=""; i=0
for y in $YS; do for x in $XS; do FC="${FC}[0:v]crop=186:152:${x}:${y}[c${i}];"; i=$((i+1)); done; done
FC="${FC}[c0][c1][c2][c3][c4][c5][c6][c7][c8]xstack=inputs=9:layout=0_0|186_0|372_0|0_152|186_152|372_152|0_304|186_304|372_304[v]"
ffmpeg -v error -y -t 56.9 -i "$CLIP" -filter_complex "$FC" -map "[v]" -an -c:v libx264 -preset slow -crf 25 -pix_fmt yuv420p -g 30 -keyint_min 15 -movflags +faststart -r 30 "$SITE/grid.mp4"
ffmpeg -v error -y -ss 3.2 -i "$SITE/grid.mp4" -frames:v 1 -q:v 5 "$SITE/poster.jpg"

# 7. one video per part: its tile (with the clip's own label) and its separated voice, +12 dB
#    tile (row by row) -> voice slot, 1 = lowest. Centre is labelled melody, bottom centre bass;
#    the seven "harmony" tiles are assigned by register, which is a guess (see README).
SLOTS=(8 7 6 5 9 4 3 1 2); XA=(4 194 384); YA=(229 418 608); t=0
for r in 0 1 2; do for c in 0 1 2; do
  k=${SLOTS[$t]}; role=harmony; [ "$k" = 1 ] && role=bass; [ "$k" = 9 ] && role=melody
  ffmpeg -v error -y -t 56.9 -i "$CLIP" -i "$W/stems/stem$k.wav" -filter_complex "[0:v]crop=186:184:${XA[$c]}:${YA[$r]},scale=372:368:flags=lanczos[v];[1:a]volume=12dB,alimiter=limit=0.9[a]" -map "[v]" -map "[a]" -c:v libx264 -preset slow -crf 23 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart -shortest "$PARTS/voice-$k-$role.mp4"
  t=$((t+1))
done; done
echo done
