import numpy as np, soundfile as sf, sys, pickle
sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0])
from common import *
x, sr = sf.read(sys.argv[1]); x = x[:int(57*sr)]
hop = 441
P = {N: peak_frames(x, sr, N, hop) for N in (4096, 8192, 16384)}
pickle.dump(dict(P=P, hop=hop, sr=sr), open(sys.argv[2], "wb"))
print("ok", {N: len(v) for N, v in P.items()})
