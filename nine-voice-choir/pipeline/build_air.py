"""The recording's own air: the breath-and-room noise that sits under the nine voices.

Between the sung partials the recording has a steady bed of noise with a shape of
its own (most of it above 1 kHz, a hump around 7 kHz).  This measures that bed
without the singing: at every frequency the quietest moments of the clip are the
ones with no partial passing through, so a low percentile over time gives the
noise floor (below 800 Hz, where the voices never leave a gap, it is continued
downwards with a gentle rise).  A seamless loop of noise with exactly that spectrum is written out,
together with its level relative to the singing, so the sampler can put the same
amount of air under every voice.

usage: build_air.py sep.pkl air.wav air.json
"""
import numpy as np, pickle, sys, json, soundfile as sf
from scipy.signal import stft
from scipy.ndimage import median_filter, gaussian_filter1d
sep, outwav, outjson = sys.argv[1:4]
D = pickle.load(open(sep, "rb")); sr = D["sr"]; segs = D["segs"]
H = D["stems"].astype(np.float64).sum(0); r = D["resid"].astype(np.float64); x = H + r
N, HOP = 4096, 1024
win = np.hanning(N)
f, t, X = stft(x, sr, window=win, nperseg=N, noverlap=N - HOP, scaling="psd")
_, _, R = stft(r, sr, window=win, nperseg=N, noverlap=N - HOP, scaling="psd")
P = np.abs(X)**2; PR = np.abs(R)**2
# steady stretches of the main chords, away from chord changes
ok = np.zeros(len(t), bool); oks = np.zeros(len(x), bool)
for s in segs:
    if s["t1"] - s["t0"] >= 1.8 and not (25.4 <= s["t0"] < 37.1):
        ok |= (t > s["t0"] + 0.35) & (t < s["t1"] - 0.3); oks[int((s["t0"] + 0.35)*sr):int((s["t1"] - 0.3)*sr)] = True
# noise floor: 10th percentile over time (bin power of noise is exponentially distributed: P10 = 0.105 x mean)
p10 = np.percentile(P[:, ok], 10, axis=1)/0.1054
floor = median_filter(p10, size=21, mode="nearest")            # ~225 Hz: steps over any partial that never moves
floor = np.exp(gaussian_filter1d(np.log(floor + 1e-30), 4))
# above 3 kHz the leftover of the separation is all noise: use it to set the absolute level
hb = (f >= 3000) & (f < 10000)
cal = PR[hb][:, ok].mean(1).sum()/floor[hb].sum()
print("floor against the separation leftover, 3-10 kHz: %.1f dB (corrected)" % (-10*np.log10(cal)))
floor *= cal
# below 800 Hz the voices never leave a gap to measure in, and whatever noise is there is hidden
# under them anyway: continue the floor downwards with a gentle (pink) rise instead
ref = float(np.exp(np.mean(np.log(floor[(f >= 800) & (f < 1100)]))))
low = f < 800
floor[low] = np.minimum(floor[low], ref*(800.0/np.maximum(f[low], 100.0)))
edges = [0, 180, 355, 710, 1400, 2800, 5600, 11200, 22050]
df = f[1] - f[0]
print("band        mix    floor   floor-mix")
for lo, hi in zip(edges[:-1], edges[1:]):
    m = (f >= lo) & (f < hi)
    a, b = 10*np.log10(P[m][:, ok].mean(1).sum()*df + 1e-30), 10*np.log10(floor[m].sum()*df + 1e-30)
    print(f"{lo:5d}-{hi:5d} {a:7.1f} {b:7.1f} {b-a:7.1f}")
air_rms = float(np.sqrt(floor.sum()*df)); voice_rms = float(np.sqrt(np.mean(H[oks]**2)))
rel = air_rms/voice_rms
print("air %.1f dB, singing %.1f dB: air against the singing %.1f dB" % (20*np.log10(air_rms), 20*np.log10(voice_rms), 20*np.log10(rel)))
# a loop of noise with that spectrum: built in the frequency domain, so it is exactly periodic
L = int(6.0*sr); rng = np.random.default_rng(9)
fy = np.fft.rfftfreq(L, 1/sr)
psd = np.exp(np.interp(fy, f, np.log(floor + 1e-30)))
psd[fy < 60] *= (fy[fy < 60]/60.0)**4                          # no rumble
spec = np.sqrt(psd)*(rng.standard_normal(len(fy)) + 1j*rng.standard_normal(len(fy)))
y = np.fft.irfft(spec, L); y *= 0.1/np.sqrt(np.mean(y**2))
print("loop %.1f s, peak %.2f" % (L/sr, np.abs(y).max()))
sf.write(outwav, y, sr, subtype="PCM_16")
Y = np.abs(np.fft.rfft(y))**2
prof = [round(float(10*np.log10(Y[(fy >= lo) & (fy < hi)].sum()/Y.sum() + 1e-12)), 1) for lo, hi in zip(edges[:-1], edges[1:])]
json.dump(dict(file="air.wav", sampleRate=sr, seconds=L/sr, rms=0.1, relToVoice=round(rel, 5), bandsDb=prof), open(outjson, "w"))
print("air bands dB re total:", prof)
