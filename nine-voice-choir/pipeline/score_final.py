"""Final score: automatic consensus voicings + hand-checked overrides for the non-repeating passages."""
import numpy as np, sys, pickle
sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0])
from common import *
V = pickle.load(open(sys.argv[1], "rb")); segs = V["segs"]
nan = float("nan")
OVERRIDES = [
    (8.76, 9.26,   [95.13, 142.7, 168.49, 190.0, 211.31, 238.36, 268.30, 318.48, 418.87], "F#13 passing"),
    (17.94, 18.48, [96.15, 143.63, 168.19, 190.0, 208.61, 238.96, 264.53, 319.57, 418.14], "F#13 passing"),
    (22.78, 23.38, [75.79, 113.23, 151.48, 187.79, 226.86, 253.14, 270.56, 387.60, 422.70], "D13 with upper neighbour"),
    (25.50, 26.73, [86.32, 95.97, 169.60, 190.52, 226.69, 300.86, 341.01, 376.30, 453.63], "Dadd9/F#"),
    (26.73, 27.63, [85.98, 108.24, 188.88, 214.49, 253.03, 339.50, 383.22, 428.88, 512.28], "Eadd9/G#"),
    (27.63, 32.24, [86.5, 114.5, 170.5, 190.0, 213.5, 255.3, 285.3, 340.8, 427.3], "Amaj13/E"),
    (32.24, 35.80, [86.2, 95.1, 168.9, 224.9, 251.8, 282.3, 336.9, 422.0, 503.0], "F#m11"),
    (35.80, 36.81, [84.0, 122.0, 151.4, 201.0, 226.0, 253.4, 301.0, 378.3, 452.1], "Em11"),
    (36.81, 37.18, [79.52, 118.77, 157.81, 188.81, 221.23, 239.37, 255.23, 354.80, 392.18], "slide into Ebm11"),
    (45.62, 46.27, [95.84, 143.86, 170.95, 191.40, 214.13, 239.13, 275.97, 318.80, 424.18], "F#13 passing"),
    (54.95, 55.35, [96.98, 141.54, 172.04, 211.58, 237.98, 266.77, 281.03, 316.60, 425.68], "F#13 cadence"),
    (55.35, 56.75, [nan, 141.16, nan, 212.25, 242.01, 270.87, 284.00, 307.75, 427.63], "final tail"),
]
out = []
for s in segs:
    hit = [o for o in OVERRIDES if o[0] - 0.02 <= s["t0"] and s["t1"] <= o[1] + 0.02]
    if hit: continue
    out.append(dict(t0=s["t0"], t1=s["t1"], final=np.array(s["final"], float), label="auto"))
for t0, t1, f, lab in OVERRIDES:
    out.append(dict(t0=t0, t1=t1, final=np.array(f, float), label=lab))
out.sort(key=lambda s: s["t0"])
# sanity: contiguous
for a, b in zip(out[:-1], out[1:]):
    assert abs(a["t1"] - b["t0"]) < 0.03, (a["t0"], a["t1"], b["t0"])
    b["t0"] = a["t1"]
for s in out:
    print(f"{s['t0']:6.2f}-{s['t1']:6.2f} " + " ".join(f"{nm(f):>7}" if not np.isnan(f) else "      ." for f in s["final"]) + "  " + s["label"])
pickle.dump(dict(segs=out), open(sys.argv[2], "wb"))
