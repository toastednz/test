"""Make repeated chords use one consensus voicing; write final per-segment nominal f0s (9 slots)."""
import numpy as np, sys, pickle
sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0])
from common import *
V = pickle.load(open(sys.argv[1], "rb")); segs = V["segs"]; K = 9
def notes_of(s): return [f for f in s["slots"] if not np.isnan(f)]
def sim(a, b):
    fa, fb = notes_of(a), notes_of(b)
    if len(fa) < 7 or len(fb) < 7: return 0
    return sum(any(abs(cents(x, y)) < 50 for y in fb) for x in fa)
# greedy grouping
groups = []
for i, s in enumerate(segs):
    for g in groups:
        if sim(segs[g[0]], s) >= 7 and s["t1"] - s["t0"] > 1.0: g.append(i); break
    else: groups.append([i])
for g in groups:
    if len(g) < 3:
        for i in g: segs[i]["final"] = np.array(segs[i]["slots"], float)
        continue
    # tuning offsets of each instance relative to the first, from common notes
    ref = notes_of(segs[g[0]])
    classes = []  # (midi mean, list of (inst, f))
    for i in g:
        pool = notes_of(segs[i]) + [q[1] for q in segs[i]["rest"] if q[0] > -30]
        for f in pool:
            m = 12*np.log2(f/440)+69
            for c in classes:
                if abs(c["m"] - m) < 0.5:
                    if i not in c["inst"]: c["inst"][i] = f; c["m"] = np.mean([12*np.log2(x/440)+69 for x in c["inst"].values()])
                    break
            else: classes.append(dict(m=m, inst={i: f}))
    for c in classes:
        c["picked"] = sum(any(abs(cents(c["inst"][i], f)) < 1 for f in notes_of(segs[i])) for i in c["inst"])
    top = sorted(classes, key=lambda c: (-c["picked"], -len(c["inst"])))[:K]
    top = sorted(top, key=lambda c: c["m"])
    print("group", [f"{segs[i]['t0']:.1f}" for i in g], "->", " ".join(f"{nm(440*2**((c['m']-69)/12))}[{c['picked']}/{len(g)}]" for c in top))
    for i in g:
        own = notes_of(segs[i])
        off = np.median([12*np.log2(c["inst"][i]/440)+69 - c["m"] for c in top if i in c["inst"]] or [0])
        segs[i]["final"] = np.array([c["inst"].get(i, 440*2**((c["m"]+off-69)/12)) for c in top])
pickle.dump(V, open(sys.argv[2], "wb"))
for s in segs:
    print(f"{s['t0']:6.2f}-{s['t1']:6.2f} " + " ".join(f"{nm(f):>7}" if not np.isnan(f) else "      ." for f in s["final"]))
