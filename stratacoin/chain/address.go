package chain

import (
	"errors"
	"math/big"
	"strings"

	"stratacoin/hashing"
)

const b58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

func base58Encode(b []byte) string {
	x := new(big.Int).SetBytes(b)
	mod, base := new(big.Int), big.NewInt(58)
	var out []byte
	for x.Sign() > 0 {
		x.DivMod(x, base, mod)
		out = append(out, b58Alphabet[mod.Int64()])
	}
	for _, c := range b {
		if c != 0 {
			break
		}
		out = append(out, '1')
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return string(out)
}

func base58Decode(s string) ([]byte, error) {
	x := new(big.Int)
	base := big.NewInt(58)
	for _, r := range s {
		i := strings.IndexRune(b58Alphabet, r)
		if i < 0 {
			return nil, errors.New("invalid base58 character")
		}
		x.Mul(x, base).Add(x, big.NewInt(int64(i)))
	}
	out := x.Bytes()
	for _, r := range s {
		if r != '1' {
			break
		}
		out = append([]byte{0}, out...)
	}
	return out, nil
}

const addrVersion = 1

func (p *Params) addrPrefix() string {
	switch p.Name {
	case "main":
		return "st1"
	case "dev":
		return "sd1"
	default:
		return "sr1"
	}
}

func (p *Params) addrChecksum(payload []byte) []byte {
	return p.Suite.Sum("address-checksum", []byte(p.ChainID), payload)[:4]
}

// EncodeAddress turns a policy hash into a human-shareable address.
func (p *Params) EncodeAddress(policyHash hashing.Digest) string {
	payload := append([]byte{addrVersion}, policyHash...)
	return p.addrPrefix() + base58Encode(append(payload, p.addrChecksum(payload)...))
}

// DecodeAddress validates an address and returns its policy hash.
func (p *Params) DecodeAddress(addr string) (hashing.Digest, error) {
	if !strings.HasPrefix(addr, p.addrPrefix()) {
		return nil, errors.New("address is for a different network")
	}
	raw, err := base58Decode(addr[len(p.addrPrefix()):])
	if err != nil {
		return nil, err
	}
	if len(raw) != 1+p.Suite.Size()+4 || raw[0] != addrVersion {
		return nil, errors.New("malformed address")
	}
	payload, sum := raw[:len(raw)-4], raw[len(raw)-4:]
	if string(p.addrChecksum(payload)) != string(sum) {
		return nil, errors.New("address checksum mismatch")
	}
	return hashing.Digest(payload[1:]), nil
}
