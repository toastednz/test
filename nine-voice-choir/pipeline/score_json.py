"""Write the transcribed score (nine pitches per chord) as JSON for the site."""
import pickle, json, sys, numpy as np
D = pickle.load(open(sys.argv[1], "rb")); out = []
for s in D["segs"]:
    tr = s["track"]; notes = []
    for k in range(9):
        v = s["final"][k]
        if np.isnan(v): notes.append(None); continue
        hz = float(np.exp(np.mean(np.log(tr[k])))) if np.all(np.isfinite(tr[k])) else float(v)
        notes.append(round(float(69 + 12*np.log2(hz/440)), 2))
    out.append(dict(t0=round(float(s["t0"]), 2), t1=round(float(s["t1"]), 2), notes=notes))
json.dump(dict(tuningCents=33, segments=out), open(sys.argv[2], "w"), separators=(",", ":"))
