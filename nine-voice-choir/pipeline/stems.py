import numpy as np, pickle, sys, soundfile as sf
from scipy.signal import butter, sosfiltfilt
D = pickle.load(open(sys.argv[1], "rb")); sr = D["sr"]
H = D["stems"].astype(np.float64); r = D["resid"].astype(np.float64)
K = H.shape[0]
# energy-proportional residual shares, smoothed over ~60 ms
win = int(0.06*sr) | 1
ker = np.hanning(win); ker /= ker.sum()
E = np.stack([np.convolve(h*h, ker, "same") for h in H]) + 1e-10
share = E / E.sum(0, keepdims=True)
stems = H + share * r[None, :]
x = H.sum(0) + r
err = np.max(np.abs(stems.sum(0) - x))
print("sum check max err", err, " peak of stems", np.abs(stems).max(), "mix peak", np.abs(x).max())
end = int(56.9*sr); fade = int(0.05*sr)
for k in range(K):
    y = stems[k, :end].copy(); y[-fade:] *= np.linspace(1, 0, fade)
    sf.write(f"{sys.argv[2]}/stem{k+1}.wav", y, sr, subtype="PCM_16")
    print(f"stem {k+1}: rms {20*np.log10(np.sqrt(np.mean(y**2))):.1f} dB peak {20*np.log10(np.abs(y).max()):.1f} dB")
y = x[:end].copy(); y[-fade:] *= np.linspace(1, 0, fade)
sf.write(f"{sys.argv[2]}/mix.wav", y, sr, subtype="PCM_16")
np.save(f"{sys.argv[2]}/resid.npy", r.astype(np.float32))
