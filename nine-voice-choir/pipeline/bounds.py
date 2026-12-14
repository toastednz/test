import numpy as np, soundfile as sf, sys, librosa, pickle
from scipy.signal import find_peaks
x, sr = sf.read(sys.argv[1]); x = x[:int(57*sr)]
N, hop = 4096, 441
X = np.abs(librosa.stft(x, n_fft=N*2, win_length=N, hop_length=hop, window="hann"))
f = librosa.fft_frequencies(sr=sr, n_fft=N*2)
# log-frequency mapping, 25-cent bins 70..2500 Hz
edges = 70 * 2 ** (np.arange(0, int(np.log2(2500/70)*48)+1) / 48)
idx = np.searchsorted(f, edges)
Lf = np.stack([X[idx[i]:max(idx[i+1], idx[i]+1)].max(0) for i in range(len(edges)-1)])
Lf = np.log1p(300 * Lf / X.max())
lag = 7
nfr = Lf.shape[1]
nov = np.zeros(nfr)
for i in range(lag, nfr-lag):
    a = Lf[:, i-lag-2:i-lag+1].mean(1); b = Lf[:, i+lag:i+lag+3].mean(1)
    nov[i] = 1 - np.dot(a, b) / (np.linalg.norm(a)*np.linalg.norm(b) + 1e-9)
env = np.sqrt((X**2).sum(0)); env /= env.max()
pk, pr = find_peaks(nov, height=0.045, distance=int(0.14*sr/hop), prominence=0.02)
t = pk * hop / sr
print(len(pk), "boundaries; median nov", np.median(nov))
print(" ".join(f"{a:.2f}({nov[p]:.2f})" for a, p in zip(t, pk)))
pickle.dump(dict(t=t, nov=nov, hop=hop, sr=sr, env=env), open(sys.argv[2], "wb"))
