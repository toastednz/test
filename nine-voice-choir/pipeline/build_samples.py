"""Turn harvested notes into a looped, tuned, level-matched sample sprite + manifest."""
import numpy as np, pickle, sys, json, soundfile as sf, collections
from scipy.signal import butter, sosfiltfilt, hilbert, resample_poly
sep, harv, outwav, outjson = sys.argv[1:5]
D = pickle.load(open(sep, "rb")); sr = D["sr"]; segs = D["segs"]; H = D["stems"].astype(np.float64)
cands = pickle.load(open(harv, "rb"))["cands"]
SR = 22050; TARGET = 10**(-19/20)
def timbre(c): return "aah" if 25.4 <= segs[c["seg"]]["t0"] < 37.1 else "ooh"
def score(c): return c["astd"] + 0.25*c["pstd"] + max(0, -33 - c["lvl"])*0.8 + (3 if c["b"]-c["a"] < 1.6*sr else 0)
groups = collections.defaultdict(list)
for c in cands:
    if not np.isfinite(c["midi"]) or c["lvl"] < -40: continue
    groups[(timbre(c), int(round(c["midi"] - 0.33)))].append(c)
chosen = []
for (tb, n), cs in sorted(groups.items()):
    cs = sorted(cs, key=score)
    for c in cs[:5]: chosen.append((tb, n, c))
def smooth(x, n):
    n |= 1; k = np.hanning(n); k /= k.sum(); return np.convolve(np.pad(x, n//2, mode="reflect"), k, "valid")
proc = []
for tb, n, c in chosen:
    y = H[c["k"], c["a"]:c["b"]].copy(); f0 = c["f0"]
    # ---- instantaneous frequency of the fundamental
    bp = butter(4, [f0*0.8, f0*1.25], btype="band", fs=sr, output="sos")
    z = hilbert(sosfiltfilt(bp, y)); ph = np.unwrap(np.angle(z))
    fi = np.gradient(ph)*sr/(2*np.pi); fi = smooth(fi, int(0.12*sr))
    core = slice(int(0.1*sr), len(y) - int(0.1*sr))
    fm = float(np.median(fi[core])); fi = np.clip(fi, fm*0.97, fm*1.03)
    # ---- flatten 75% of the pitch drift by time-warping
    rate = (fi/fm)**0.75
    tw = np.concatenate([[0], np.cumsum(rate)[:-1]])
    grid = np.arange(0, tw[-1])
    y = np.interp(grid, tw, y)
    # ---- flatten most of the amplitude wobble
    env = np.sqrt(smooth(y*y, int(max(0.09, 2.5/f0)*sr))) + 1e-9
    g = (np.median(env)/env)**0.85; g = np.clip(g, 10**(-9/20), 10**(9/20)); y *= g
    y = resample_poly(y, 1, 2); f0 = fm
    # ---- loop with phase-aligned crossfade
    X = int(0.14*SR); ls = int(0.22*SR) + X; per = SR/f0
    le0 = len(y) - int(0.03*SR); best = None
    ref = y[ls-X:ls]
    for le in range(int(le0 - 3*per), le0):
        seg = y[le-X:le]; cc = float(np.dot(ref, seg)/np.sqrt(np.dot(ref, ref)*np.dot(seg, seg) + 1e-20))
        if best is None or cc > best[0]: best = (cc, le)
    cc, le = best
    w = np.linspace(0, 1, X); y[le-X:le] = y[le-X:le]*(1-w) + ref*w
    y = y[:le + 64]; y[le:le+64] = y[ls:ls+64]          # guard samples for interpolation
    y[:int(0.008*SR)] *= np.linspace(0, 1, int(0.008*SR))
    rms = np.sqrt(np.mean(y[ls:le]**2)); y *= TARGET/rms
    pk = float(np.abs(y).max())
    if pk > 0.95: y *= 0.95/pk
    # ---- harmonic profile (dB re fundamental) for the record
    seg = y[ls:le]; Xf = np.abs(np.fft.rfft(seg*np.hanning(len(seg)))); fr = np.fft.rfftfreq(len(seg), 1/SR)
    hl = []
    for h in range(1, 7):
        m = (fr > h*f0*0.97) & (fr < h*f0*1.03); hl.append(float(Xf[m].max()) if m.any() else 0.0)
    hdb = [round(20*np.log10(v/hl[0] + 1e-9), 1) for v in hl]
    midi = 69 + 12*np.log2(f0/440)
    proc.append(dict(tb=tb, n=n, c=c, y=y, ls=ls, le=le, cc=cc, hdb=hdb, midi=midi, f0=f0, rms=rms, hmax=max(hdb[1:])))
# ---- selection: clean loops only; the middle-passage notes only where they fill a gap
keep = []
by = collections.defaultdict(list)
for p in proc: by[(p["tb"], p["n"])].append(p)
for (tb, n), ps in sorted(by.items()):
    if tb != "ooh": continue
    good = sorted([p for p in ps if p["cc"] >= 0.9 and p["hmax"] < -3], key=lambda p: -p["cc"])
    if not good: good = sorted(ps, key=lambda p: -p["cc"])[:1]
    keep += good[:2]
# (notes from the brighter middle passage separate less cleanly and are left out)
keep.sort(key=lambda p: p["midi"])
out = []; man = []; pos = 0; GAP = int(0.04*SR)
for p in keep:
    y = p["y"]; c = p["c"]
    man.append(dict(id=len(man), midi=round(p["midi"], 3), hz=round(p["f0"], 3), start=round(pos/SR, 5), dur=round(len(y)/SR, 5),
                    loopStart=round(p["ls"]/SR, 5), loopEnd=round(p["le"]/SR, 5), voice=c["k"]+1, t=round(c["a"]/sr, 2),
                    loopCorr=round(p["cc"], 3), harm=[float(v) for v in p["hdb"]]))
    out.append(y); out.append(np.zeros(GAP)); pos += len(y) + GAP
    print(f"{p['tb']} midi {p['midi']:6.2f} v{c['k']+1} t{c['a']/sr:5.1f} dur {len(y)/SR:4.2f} corr {p['cc']:5.3f} harm {[float(v) for v in p['hdb']]}")
y = np.concatenate(out); sf.write(outwav, y, SR, subtype="PCM_16")
json.dump(dict(sampleRate=SR, tuningNote="midi values are relative to A4=440", samples=man), open(outjson, "w"), separators=(",", ":"))
print(len(man), "samples", round(len(y)/SR, 1), "s", round(len(y)*2/1e6, 2), "MB")
