"""Harvest sustained single-voice notes from the separated stems for the sampler."""
import numpy as np, pickle, sys, json, soundfile as sf
from scipy.signal import butter, sosfiltfilt, resample_poly
from fractions import Fraction
D = pickle.load(open(sys.argv[1], "rb")); sr = D["sr"]; segs = D["segs"]
H = D["stems"].astype(np.float64); r = D["resid"].astype(np.float64)
K = 9; dtf = 0.02
hp = butter(4, 2500, btype="high", fs=sr, output="sos")
air = sosfiltfilt(hp, r)
win = int(0.06*sr) | 1; ker = np.hanning(win); ker /= ker.sum()
E = np.stack([np.convolve(h*h, ker, "same") for h in H]) + 1e-10
share = E / E.sum(0, keepdims=True)
cands = []
for si, s in enumerate(segs):
    d = s["t1"] - s["t0"]
    if d < 1.15: continue
    if 'final' not in s or 'track' not in s: continue
    for k in range(K):
        if np.isnan(s["final"][k]): continue
        a, b = int((s["t0"] + 0.14)*sr), int((s["t1"] - 0.14)*sr)
        y = H[k, a:b]
        # choose the steadiest window of up to 2.6 s
        L = min(len(y), int(2.6*sr)); hop = int(0.05*sr)
        env = np.array([np.sqrt(np.mean(y[i:i+hop]**2)) for i in range(0, len(y)-hop, hop)])
        envdb = 20*np.log10(env + 1e-9)
        nwin = max(1, min(L//hop, len(env))); best = None
        for i0 in range(0, len(env) - nwin + 1):
            sc = np.std(envdb[i0:i0+nwin]) - 0.15*np.mean(envdb[i0:i0+nwin])
            if best is None or sc < best[0]: best = (sc, i0)
        i0 = best[1]; a2 = a + i0*hop; b2 = a2 + L
        y = H[k, a2:b2]
        tr = s["track"][k]; j0 = s["j0"]
        ja, jb = int(a2/sr/dtf) - j0, int(b2/sr/dtf) - j0
        f = tr[max(0, ja):max(1, jb)]
        f0 = float(np.exp(np.mean(np.log(f)))); pstd = float(np.std(1200*np.log2(f/f0)))
        # brightness: energy above 1.6*f0 relative to total
        X = np.abs(np.fft.rfft(y*np.hanning(len(y))))**2; fr = np.fft.rfftfreq(len(y), 1/sr)
        bright = float(10*np.log10(X[fr > 1.6*f0].sum()/X.sum() + 1e-12))
        lvl = float(20*np.log10(np.sqrt(np.mean(y**2)) + 1e-9))
        astd = float(np.std(envdb[i0:i0+nwin]))
        cands.append(dict(seg=si, k=k, a=a2, b=b2, f0=f0, midi=69 + 12*np.log2(f0/440), pstd=pstd, bright=bright, lvl=lvl, astd=astd, label=s.get("label", "")))
print(len(cands), "candidate notes")
import collections
byn = collections.defaultdict(list)
for c in cands: byn[int(round(c["midi"]-0.33))].append(c)
for n in sorted(byn):
    cs = byn[n]
    print(n, " | ".join(f"s{segs[c['seg']]['t0']:.0f} v{c['k']+1} L{c['lvl']:.0f} B{c['bright']:.0f} a{c['astd']:.1f} p{c['pstd']:.0f}" for c in cs)[:230])
pickle.dump(dict(cands=cands, air=air.astype(np.float32), share=share.astype(np.float32)), open(sys.argv[2], "wb"))
