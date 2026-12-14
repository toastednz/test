import numpy as np, librosa
REF = 0.33
def nm(f):
    m = librosa.hz_to_midi(f) - REF
    return f"{librosa.midi_to_note(int(round(m)), unicode=False)}{100*(m-round(m)):+.0f}"
def cents(a, b): return 1200*np.log2(np.asarray(a)/np.asarray(b))
def peak_frames(x, sr, N, hop, pad=2, fmax=6000, floor=-80):
    win = np.hanning(N)
    xp = np.concatenate([np.zeros(N//2), x, np.zeros(N//2)])
    nfr = len(x)//hop
    kmax = int(fmax/(sr/(N*pad)))
    out = []
    for i in range(nfr):
        X = np.fft.rfft(xp[i*hop:i*hop+N]*win, N*pad)
        db = 20*np.log10(np.abs(X[:kmax+2])/(N/4)+1e-12)
        k = np.where((db[1:-1] > db[:-2]) & (db[1:-1] >= db[2:]) & (db[1:-1] > floor))[0]+1
        a, b, c = db[k-1], db[k], db[k+1]
        p = 0.5*(a-c)/(a-2*b+c)
        out.append(np.stack([(k+p)*sr/(N*pad), b-0.25*(a-c)*p], 1))
    return out
def stable_peaks(frames, fmin=58, fmax=5200, binc=4.0, halfw=2, min_pres=0.55):
    """histogram-mode clustering of peaks across frames -> list of (freq, dB, presence)"""
    n = len(frames)
    nb = int(1200*np.log2(fmax/fmin)/binc)+1
    cnt = np.zeros(nb); 
    per = []
    for f in frames:
        m = (f[:,0] > fmin) & (f[:,0] < fmax)
        b = (1200*np.log2(f[m,0]/fmin)/binc).astype(int)
        per.append((b, f[m,0], f[m,1]))
        u = np.unique(b); cnt[u] += 1
    sm = np.convolve(cnt, np.ones(2*halfw+1), mode="same")
    out = []
    for i in range(halfw, nb-halfw):
        if sm[i] >= min_pres*n and sm[i] == sm[max(0,i-2*halfw):i+2*halfw+1].max():
            fs, as_ = [], []
            for b, ff, aa in per:
                mm = np.abs(b-i) <= halfw
                if mm.any():
                    j = np.argmax(np.where(mm, aa, -999)); fs.append(ff[j]); as_.append(aa[j])
            if len(fs) >= min_pres*n:
                out.append((float(np.median(fs)), float(np.median(as_)), len(fs)/n))
    # de-duplicate modes closer than 2*halfw bins
    res = []
    for o in out:
        if res and abs(cents(o[0], res[-1][0])) < binc*(2*halfw):
            if o[2] > res[-1][2] or (o[2] == res[-1][2] and o[1] > res[-1][1]): res[-1] = o
        else: res.append(o)
    return res
