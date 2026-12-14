"""Score-informed harmonic least-squares separation into nine voice stems."""
import os
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"): os.environ[_v] = "1"
import numpy as np, sys, pickle, time
from scipy.signal import resample_poly
from multiprocessing import Pool
sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0])
from common import *
import soundfile as sf

K = 9; N = 2048; HOP = 512; FMAX = 9500.0; HCAP = 70; RAMP = 0.030; DELTA = 12.0; DEC = 2
audio_path, mpeaks_path, final_path, out_path = sys.argv[1:5]
T_LIMIT = float(sys.argv[5]) if len(sys.argv) > 5 else 57.0
x_full, sr_full = sf.read(audio_path); x_full = x_full[:int(T_LIMIT*sr_full)].astype(np.float64)
x = resample_poly(x_full, 1, DEC); sr = sr_full/DEC
M = pickle.load(open(mpeaks_path, "rb")); P8, hopf = M["P"][8192], M["hop"]
V = pickle.load(open(final_path, "rb")); segs = [dict(s) for s in V["segs"] if s["t0"] < T_LIMIT - 0.3]
for _s in segs: _s["t1"] = min(_s["t1"], len(x)/sr)
dtf = hopf/sr

# ---------- frame-level f0 tracks per segment/voice
def refine_tracks(seg):
    j0, j1 = int(round(seg["t0"]/dtf)), min(len(P8)-1, int(round(seg["t1"]/dtf)))
    nom = seg["final"]
    tr = np.tile(nom[:, None], (1, j1-j0+1)).astype(float)
    others = [(k, h*nom[k]) for k in range(K) if not np.isnan(nom[k]) for h in range(1, 13)]
    for k in range(K):
        if np.isnan(nom[k]): continue
        for jj, j in enumerate(range(j0, j1+1)):
            pk = P8[j]
            ests, wts = [], []
            for h in range(1, 7):
                tgt = h*nom[k]
                c = cents(pk[:, 0], tgt)
                m = np.abs(c) < 38
                if not m.any(): continue
                # skip partials that collide with another voice's partial
                if any(kk != k and abs(cents(fo, tgt)) < 45 for kk, fo in others): continue
                i = np.argmax(np.where(m, pk[:, 1], -999))
                ests.append(pk[i, 0]/h); wts.append(10**(pk[i, 1]/20)*np.sqrt(h))
            if ests:
                o = np.argsort(ests); cw = np.cumsum(np.array(wts)[o]); 
                tr[k, jj] = np.array(ests)[o][np.searchsorted(cw, cw[-1]/2)]
        # median smooth
        v = tr[k].copy(); w = 4
        tr[k] = np.array([np.median(v[max(0, i-w):i+w+1]) for i in range(len(v))])
    seg["j0"], seg["track"] = j0, tr
for s in segs: refine_tracks(s)

# ---------- per-frame atom construction
win = np.hanning(N); w2 = win**2
nfr = (len(x) - 1)//HOP + 1
xp = np.concatenate([np.zeros(N//2), x, np.zeros(N//2 + HOP)])
def frame_sets(i):
    """return list of (seg_idx, gate (N,) or None) for frame i"""
    a = i*HOP - N//2; b = a + N
    ta, tb = a/sr, b/sr
    out = []
    n = (np.arange(a, b))/sr
    for si, s in enumerate(segs):
        if s["t1"] <= ta or s["t0"] >= tb: continue
        g = np.ones(N)
        if si > 0 and s["t0"] > ta: g *= np.clip((n - s["t0"])/RAMP + 0.5, 0, 1)
        if si < len(segs)-1 and s["t1"] < tb: g *= np.clip((s["t1"] - n)/RAMP + 0.5, 0, 1)
        if g.max() < 0.05 or g.sum() < 0.04*N: continue
        out.append((si, None if g.min() > 0.999 else g))
    return out
def build(i):
    a = i*HOP - N//2
    n = np.arange(a, a + N)
    sets = frame_sets(i)
    cols, meta = [], []   # meta: (seg, voice, H, f0_center, start_col)
    freqs, owner = [], []
    col = 0
    for si, g in sets:
        s = segs[si]; tr = s["track"]; j0 = s["j0"]
        tgrid = (j0 + np.arange(tr.shape[1]))*dtf
        for k in range(K):
            if np.isnan(s["final"][k]): continue
            f = np.interp(n/sr, tgrid, tr[k])
            th = 2*np.pi*np.cumsum(f)/sr; th -= th[N//2]
            fc = f[N//2]; H = int(min(HCAP, FMAX//fc))
            ph = th[:, None]*np.arange(1, H+1)[None, :]
            C, Sn = np.cos(ph), np.sin(ph)
            if g is not None: C *= g[:, None]; Sn *= g[:, None]
            cols.append(C); cols.append(Sn)
            meta.append((si, k, H, fc, col)); col += 2*H
            freqs += list(fc*np.arange(1, H+1)); owner += [len(meta)-1]*H
    if not cols: return None, meta, None, None
    return np.concatenate(cols, axis=1), meta, np.array(freqs), np.array(owner)
def solve(A, xw, prior_diag=None, lam=2e-3):
    Aw = A*w2[:, None]
    G = Aw.T @ A; b = Aw.T @ xw
    d = np.diag(G).copy()
    if prior_diag is None: G[np.diag_indices_from(G)] += lam*d + 1e-9
    else: G[np.diag_indices_from(G)] += prior_diag + 1e-6*d
    return np.linalg.solve(G, b)
def amps_from(c, meta):
    out = []
    for (si, k, H, fc, c0) in meta:
        out.append(c[c0:c0+H] - 1j*c[c0+H:c0+2*H])
    return out

BETA = 2.5
def seg_atoms(si, c, NA):
    """atoms for one segment, window of NA samples centred at sample c (no gates)"""
    s = segs[si]; tr = s["track"]; j0 = s["j0"]
    tgrid = (j0 + np.arange(tr.shape[1]))*dtf
    n = np.arange(c - NA//2, c - NA//2 + NA)
    cols, meta, freqs, owner, hnum = [], [], [], [], []
    col = 0
    for k in range(K):
        if np.isnan(s["final"][k]): continue
        f = np.interp(n/sr, tgrid, tr[k])
        th = 2*np.pi*np.cumsum(f)/sr; th -= th[NA//2]
        fc = f[NA//2]; H = int(min(HCAP, FMAX//fc))
        ph = th[:, None]*np.arange(1, H+1)[None, :]
        cols.append(np.cos(ph)); cols.append(np.sin(ph))
        meta.append((si, k, H, fc, col)); col += 2*H
        freqs += list(fc*np.arange(1, H+1)); owner += [len(meta)-1]*H; hnum += list(range(1, H+1))
    return np.concatenate(cols, axis=1), meta, np.array(freqs), np.array(owner), np.array(hnum)
def passA(si):
    s = segs[si]
    d = s["t1"] - s["t0"]
    NA = 8192 if d >= 0.75 else (4096 if d >= 0.40 else 2048)
    deltaA = {8192: 3.6, 4096: 7.0, 2048: 12.0}[NA]
    c0, c1 = int(s["t0"]*sr) + NA//2, min(int(s["t1"]*sr), len(x)) - NA//2
    if c1 <= c0: centers = [int((s["t0"] + s["t1"])/2*sr)]
    else: centers = list(range(c0, c1 + 1, NA//8))
    wA = np.hanning(NA)**2
    xpad = np.concatenate([np.zeros(8192), x, np.zeros(8192)])
    out_t, out_p, out_res = [], [], []
    for c in centers:
        A, meta, freqs, owner, hnum = seg_atoms(si, c, NA)
        xw = xpad[c - NA//2 + 8192: c - NA//2 + 8192 + NA]
        Aw = A*wA[:, None]; G = Aw.T @ A; b = Aw.T @ xw
        G[np.diag_indices_from(G)] += 1e-3*np.diag(G) + 1e-9
        cf = np.linalg.solve(G, b)
        r = xw - A @ cf
        z = np.concatenate([cf[c0_:c0_+H] - 1j*cf[c0_+H:c0_+2*H] for (_, k, H, fc, c0_) in meta])
        order = np.argsort(freqs); fs = freqs[order]
        gid = np.concatenate([[0], np.cumsum(np.diff(fs) >= deltaA)])
        grp = np.zeros(len(fs), int); grp[order] = gid
        size = np.bincount(grp)[grp]
        E = (np.abs(np.bincount(grp, weights=z.real) + 1j*np.bincount(grp, weights=z.imag))**2)[grp]
        wgt = hnum.astype(float)**(-2*BETA)
        wsum = np.bincount(grp, weights=wgt)[grp]
        p = np.where(size == 1, np.abs(z), np.sqrt(E*wgt/wsum))
        pos = 0; pv = {}
        for (_, k, H, fc, c0_) in meta:
            pv[k] = p[pos:pos+H]; pos += H
        out_t.append(c/sr); out_p.append(pv); out_res.append(float(np.sum(wA*r*r)/np.sum(wA)))
    return si, dict(t=np.array(out_t), p=out_p, res=np.array(out_res), NA=NA)
PA = None
def prior_for(si, k, H, t):
    d = PA[si]
    j = int(np.argmin(np.abs(d["t"] - t)))
    p = d["p"][j].get(k)
    out = np.full(H, 1e-6)
    if p is not None:
        m = min(H, len(p)); out[:m] = p[:m]
    return np.maximum(out, 1e-6), d["res"][j]
def passB(i):
    A, meta, freqs, owner = build(i)
    if A is None: return i, None, None
    xw = xp[i*HOP:i*HOP+N]
    t = i*HOP/sr
    pd = np.zeros(A.shape[1]); sig2 = 0.0
    for (si, k, H, fc, c0) in meta:
        tt = min(max(t, segs[si]["t0"]), segs[si]["t1"])
        p, r = prior_for(si, k, H, tt); sig2 = max(sig2, r)
        pd[c0:c0+H] = 2.0/p**2; pd[c0+H:c0+2*H] = 2.0/p**2
    pd *= KAPPA*max(sig2, 1e-10)
    c = solve(A, xw, prior_diag=pd)
    r = xw - A @ c
    voices = np.zeros((K, N))
    for (si, k, H, fc, c0) in meta:
        voices[k] += A[:, c0:c0+2*H] @ c[c0:c0+2*H]
    return i, dict(meta=meta, amps=amps_from(c, meta), res=float(np.sum(w2*r*r)/np.sum(w2)), en=float(np.sum(w2*xw*xw)/np.sum(w2))), (voices*win[None, :]).astype(np.float32)
KAPPA = float(os.environ.get("KAPPA", "1.0"))
if __name__ == "__main__":
    t0 = time.time()
    with Pool(4) as pool: PA = dict(pool.map(passA, range(len(segs)), chunksize=1))
    print("passA %.0fs" % (time.time()-t0)); t0 = time.time()
    globals()["PA"] = PA
    with Pool(4) as pool: R2 = pool.map(passB, range(nfr), chunksize=16)
    print("passB %.0fs" % (time.time()-t0))
    stems = np.zeros((K, len(xp))); info = {}
    for i, d, v in R2:
        if d is None: continue
        stems[:, i*HOP:i*HOP+N] += v; info[i] = d
    stems = stems[:, N//2:N//2+len(x)] / 2.0
    stems = np.stack([resample_poly(st, DEC, 1)[:len(x_full)] for st in stems])
    resid = x_full - stems.sum(0)
    RES2 = np.array([info[i]["res"] if i in info else 0 for i in range(nfr)]); EN = np.array([info[i]["en"] if i in info else 0 for i in range(nfr)])
    print("residual %.1f dB overall; per-frame median %.1f dB" % (10*np.log10(np.sum(resid**2)/np.sum(x_full**2)), np.median(10*np.log10(RES2[EN > 1e-5]/EN[EN > 1e-5]))))
    for k in range(K): print(f"  voice {k+1}: rms {20*np.log10(np.sqrt(np.mean(stems[k]**2))+1e-9):.1f} dB")
    pickle.dump(dict(stems=stems.astype(np.float32), resid=resid.astype(np.float32), info=info, segs=segs, PA=PA, sr=sr_full, sr_an=sr, HOP=HOP, N=N, RES2=RES2, EN=EN), open(out_path, "wb"))
