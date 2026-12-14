"""Pick nine notes per chord segment, then link them into nine voice lines by minimum-movement matching."""
import numpy as np, sys, pickle
from scipy.optimize import linear_sum_assignment
sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0])
from common import *
M = pickle.load(open(sys.argv[1], "rb")); P, hop, sr = M["P"], M["hop"], M["sr"]
B = pickle.load(open(sys.argv[2], "rb"))
dt = hop/sr
K = 9
extra = []
raw = sorted(set([0.0] + [round(float(t), 3) for t in B["t"] if t < 55.3] + extra + [55.35, 56.75]))
bt = [raw[0]]; i = 1
while i < len(raw) - 1:
    if raw[i+1] - raw[i] < 0.31 and i + 1 < len(raw) - 1:
        bt.append((raw[i] + raw[i+1]) / 2); i += 2
    else:
        bt.append(raw[i]); i += 1
bt.append(raw[-1])
def seg_peaks(t0, t1):
    d = t1 - t0
    if d >= 0.70: N, trim = 16384, 0.19
    elif d >= 0.33: N, trim = 8192, 0.10
    else: N, trim = 4096, 0.05
    a, b = int((t0+trim)/dt), max(int((t0+trim)/dt)+2, int((t1-trim)/dt))
    return N, stable_peaks(P[N][a:b], min_pres=0.5, binc=4.0 if N > 4096 else 6.0)
def pick(tracks, N):
    tol = {16384: 11.0, 8192: 13.0, 4096: 18.0}[N]
    low = [t for t in tracks if 62 < t[0] < 740]
    if not low: return [], []
    mx = max(t[1] for t in low)
    allf = np.array([t[0] for t in tracks]); alla = np.array([t[1] for t in tracks])
    voices, pool = [], []
    for (f, a, pres) in low:
        if a < mx - 34: continue
        is_h = False
        for vf in voices:
            h = int(round(f/vf))
            if h >= 2 and abs(cents(f, h*vf)) < tol: is_h = True
        sup = sum(abs(cents(allf[np.argmin(np.abs(cents(allf, h*f)))], h*f)) < tol for h in (2, 3, 4))
        if not is_h and (sup >= 1 or a > mx - 14):
            voices.append(f)
            if a > mx - 30: pool.append((a - mx, f, 'V'))
        elif is_h and sup >= 1 and a > mx - 26:
            pen = 8.0 if f < 262 else (12.0 if f < 430 else 16.0)
            pool.append((a - mx - pen, f, 'h'))
    out, rest = [], []
    for sc, f, tg in sorted(pool, reverse=True):
        if len(out) < K and all(abs(cents(f, g[1])) > 70 for g in out): out.append((sc, f, tg))
        else: rest.append((sc, f, tg))
    return sorted(out, key=lambda q: q[1]), rest
def build(bt):
    segs = []
    for t0, t1 in zip(bt[:-1], bt[1:]):
        N, tr = seg_peaks(t0, t1)
        ch, rest = pick(tr, N)
        segs.append(dict(t0=t0, t1=t1, N=N, picked=ch, rest=rest, tracks=tr))
    return segs
def similar(a, b):
    fa = [q[1] for q in a["picked"]]; fb = [q[1] for q in b["picked"]]
    if len(fa) < 7 or len(fb) < 7: return False
    common = sum(any(abs(cents(x, y)) < 45 for y in fb) for x in fa)
    return common >= max(len(fa), len(fb)) - 2
segs = build(bt)
changed = True
while changed:
    changed = False
    for i in range(len(segs) - 1):
        if similar(segs[i], segs[i+1]):
            bt = [t for t in bt if abs(t - segs[i]["t1"]) > 1e-6]
            segs = build(bt); changed = True
            break
# ---- rank-based slots, order-preserving alignment when a segment has fewer than K notes
def align(prev, notes):
    out = np.full(K, np.nan); n = len(notes)
    if n == 0: return out
    if n >= K: out[:] = notes[:K]; return out
    pm = 12*np.log2(prev); nmid = 12*np.log2(np.array(notes))
    INF = 1e9
    D = np.full((n+1, K+1), INF); D[0, :] = 0
    for i in range(1, n+1):
        for j in range(i, K+1):
            D[i, j] = min(D[i, j-1], D[i-1, j-1] + abs(pm[j-1] - nmid[i-1]))
    i, j = n, K
    while i > 0:
        if D[i, j] == D[i, j-1]: j -= 1
        else: out[j-1] = notes[i-1]; i -= 1; j -= 1
    return out
slots = np.full((len(segs), K), np.nan)
first = next(i for i, s in enumerate(segs) if len(s["picked"]) == K)
slots[first] = [q[1] for q in segs[first]["picked"]]
last = slots[first].copy()
for i in list(range(first + 1, len(segs))):
    slots[i] = align(last, [q[1] for q in segs[i]["picked"]]); last = np.where(np.isnan(slots[i]), last, slots[i])
last = slots[first].copy()
for i in range(first - 1, -1, -1):
    slots[i] = align(last, [q[1] for q in segs[i]["picked"]]); last = np.where(np.isnan(slots[i]), last, slots[i])
for s, sl in zip(segs, slots):
    s["slots"] = sl
    print(f"{s['t0']:6.2f}-{s['t1']:6.2f} {s['N']:5d} " + " ".join(f"{nm(f):>7}" if not np.isnan(f) else "      ." for f in sl) +
          "  | " + " ".join(f"{nm(q[1])}({q[0]:.0f}{q[2]})" for q in s["rest"][:4]))
pickle.dump(dict(segs=segs, bt=bt, slots=slots), open(sys.argv[3], "wb"))
