package wallet

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/scrypt"
)

// The wallet file applies the same stacking idea to data at rest:
//
//   key  = Argon2id(password) XOR scrypt(password)   (memory-hard if either KDF is)
//   blob = XChaCha20-Poly1305_k2( AES-256-GCM_k1( wallet JSON ) )
//
// Recovering the plaintext requires breaking BOTH ciphers (or guessing the
// password). Note the cascade protects against a cipher break, not against
// a weak password: choose a strong one.

type fileFormat struct {
	Version   int      `json:"version"`
	Encrypted bool     `json:"encrypted"`
	Wallet    *Wallet  `json:"wallet,omitempty"`
	Salt      HexBytes `json:"salt,omitempty"`
	Nonce1    HexBytes `json:"nonce_aes_gcm,omitempty"`
	Nonce2    HexBytes `json:"nonce_xchacha,omitempty"`
	Blob      HexBytes `json:"ciphertext,omitempty"`
}

var aad = []byte("STRATACOIN-WALLET-v1")

func deriveKeys(password, salt []byte) (k1, k2 []byte) {
	a := argon2.IDKey(password, append(append([]byte{}, salt...), 'A'), 3, 64*1024, 4, 64)
	s, err := scrypt.Key(password, append(append([]byte{}, salt...), 'S'), 1<<15, 8, 1, 64)
	if err != nil {
		panic(err)
	}
	for i := range a {
		a[i] ^= s[i]
	}
	return a[:32], a[32:]
}

// Save writes the wallet, encrypting it if password is non-empty.
func (w *Wallet) Save(path string, password string) error {
	f := fileFormat{Version: 1}
	if password == "" {
		f.Wallet = w
	} else {
		plain, err := json.Marshal(w)
		if err != nil {
			return err
		}
		f.Encrypted = true
		f.Salt = make([]byte, 32)
		f.Nonce1 = make([]byte, 12)
		f.Nonce2 = make([]byte, chacha20poly1305.NonceSizeX)
		for _, b := range [][]byte{f.Salt, f.Nonce1, f.Nonce2} {
			if _, err := rand.Read(b); err != nil {
				return err
			}
		}
		k1, k2 := deriveKeys([]byte(password), f.Salt)
		blk, _ := aes.NewCipher(k1)
		gcm, _ := cipher.NewGCM(blk)
		inner := gcm.Seal(nil, f.Nonce1, plain, aad)
		x, _ := chacha20poly1305.NewX(k2)
		f.Blob = x.Seal(nil, f.Nonce2, inner, aad)
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Load reads a wallet file, decrypting it if needed.
func Load(path, password string) (*Wallet, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f fileFormat
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, err
	}
	if !f.Encrypted {
		if f.Wallet == nil {
			return nil, errors.New("wallet file is empty")
		}
		return f.Wallet, nil
	}
	if password == "" {
		return nil, errors.New("wallet is encrypted: set STRATA_WALLET_PASSWORD or pass --password")
	}
	k1, k2 := deriveKeys([]byte(password), f.Salt)
	x, _ := chacha20poly1305.NewX(k2)
	inner, err := x.Open(nil, f.Nonce2, f.Blob, aad)
	if err != nil {
		return nil, errors.New("wrong password or corrupted wallet")
	}
	blk, _ := aes.NewCipher(k1)
	gcm, _ := cipher.NewGCM(blk)
	plain, err := gcm.Open(nil, f.Nonce1, inner, aad)
	if err != nil {
		return nil, errors.New("wrong password or corrupted wallet")
	}
	var w Wallet
	if err := json.Unmarshal(plain, &w); err != nil {
		return nil, err
	}
	return &w, nil
}
