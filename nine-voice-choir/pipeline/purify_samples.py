"""Clean every sampler note down to one voice.

The separated stems still carry faint traces of the neighbouring voices: a second
tone a few Hz from the note, which makes a held note shimmer in a way the singer
did not.  Each note's loop is exactly periodic, so its spectrum is a set of sharp
lines; this keeps only the lines within 2.6 Hz of the note (and proportionally of its overtones) (the
slow, natural movement of the voice lives there) and drops the rest.  Big slow
swells in level are evened out, overtones that leaked in from a voice an octave
above are held down, and the loop is written so that it closes exactly.

usage: purify_samples.py in.wav in.json out.wav out.json
"""
import numpy as np, json, sys, soundfile as sf
from scipy.signal import hilbert
inw, inj, outw, outj = sys.argv[1:5]
man = json.load(open(inj)); y, sr = sf.read(inw); TARGET = 10**(-19/20)
def keep_mask(fr, f0, width=2.6, edge=0.7):
    # an overtone moves h times as far as the note does when the pitch wanders, so its window is h times as wide
    h = np.maximum(1, np.round(fr/f0)); d = np.abs(fr - h*f0)
    return np.clip((width*h + edge - d)/edge, 0, 1)*(fr > 0.6*f0)
out, samples, pos, GAP = [], [], 0, int(0.04*sr)
for m in man["samples"]:
    a, ls, le = round(m["start"]*sr), round(m["loopStart"]*sr), round(m["loopEnd"]*sr)
    x = y[a + ls:a + le].astype(np.float64); n = len(x); fr = np.fft.rfftfreq(n, 1/sr)
    X = np.fft.rfft(x); mag = np.abs(X)
    # the note's own frequency: centre of gravity of the fundamental's line
    band = (fr > m["hz"]*0.94) & (fr < m["hz"]*1.06); k0 = np.argmax(np.where(band, mag, 0))
    w = slice(k0 - 2, k0 + 3); f0 = float((fr[w]*mag[w]**2).sum()/(mag[w]**2).sum())
    before = float((mag**2).sum())
    x1 = np.fft.irfft(X*keep_mask(fr, f0), n)
    # even out slow swells in level (periodic envelope, below 3 Hz)
    env = np.abs(hilbert(x1)); E = np.fft.rfft(env); E[fr > 3.0] = 0; env = np.maximum(np.fft.irfft(E, n), 1e-6)
    g = np.clip((np.median(env)/env)**0.75, 10**(-8/20), 10**(8/20)); swell = float(20*np.log10(env.max()/env.min()))
    X2c = np.fft.rfft(x1*g)*keep_mask(fr, f0)
    # where the note sat an octave under another voice, some of that voice came along as an
    # over-strong second or third overtone: hold overtones to what the cleanly separated notes show
    fund = np.sqrt((np.abs(X2c[np.abs(fr - f0) < 3.3])**2).sum())
    for h in range(2, int(fr[-1]//f0) + 1):
        mm = np.abs(fr - h*f0) < 2.6*h + 0.7; lv = np.sqrt((np.abs(X2c[mm])**2).sum())/fund; cap = 10**((-14 if h <= 3 else -24)/20)
        if lv > cap: X2c[mm] *= cap/lv
    x2 = np.fft.irfft(X2c, n)
    x2 *= TARGET/np.sqrt(np.mean(x2**2))
    removed = 10*np.log10(max(1e-12, 1 - (np.abs(np.fft.rfft(x1))**2).sum()/before))
    env2 = np.abs(hilbert(x2)); E2 = np.fft.rfft(env2); E2[fr > 3.0] = 0; env2 = np.fft.irfft(E2, n)
    X2 = np.abs(np.fft.rfft(x2)); hl = []
    for h in range(1, 7):
        mm = np.abs(fr - h*f0) < 2.6*h + 0.7; hl.append(float(np.sqrt((X2[mm]**2).sum())) if mm.any() else 0.0)
    harm = [round(20*np.log10(v/hl[0] + 1e-9), 1) for v in hl]
    midi = 69 + 12*np.log2(f0/440)
    # the loop is the whole sample now; 64 guard samples for the player's interpolation
    buf = np.concatenate([x2, x2[:64]])
    samples.append(dict(id=len(samples), midi=round(midi, 3), hz=round(f0, 3), start=round(pos/sr, 5), dur=round(len(buf)/sr, 5), loopStart=0.0, loopEnd=round(n/sr, 6), voice=m["voice"], t=m.get("t"), harm=harm))
    out += [buf, np.zeros(GAP)]; pos += len(buf) + GAP
    print(f"id {m['id']:2d} midi {m['midi']:6.2f} -> {midi:6.2f}  taken out {removed:6.1f} dB  swell {swell:4.1f} -> {20*np.log10(env2.max()/env2.min()):3.1f} dB  peak {np.abs(x2).max():.2f}  overtones {[float(v) for v in harm[1:4]]}")
yo = np.concatenate(out); sf.write(outw, yo, sr, subtype="PCM_16")
man2 = dict(man); man2["samples"] = samples
json.dump(man2, open(outj, "w"), separators=(",", ":"))
print(len(samples), "samples", round(len(yo)/sr, 1), "s", round(len(yo)*2/1e6, 2), "MB")
