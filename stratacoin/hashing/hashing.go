// Package hashing implements StrataCoin's stacked hash suites.
//
// Bitcoin hard-wires SHA-256 (and RIPEMD-160) everywhere. StrataCoin instead
// lets a chain choose a *suite* of independent 256-bit hash functions and
// combines them with two well-known "robust combiners":
//
//   - Sum (concatenation combiner):  H1(x) || H2(x) || ... || Hn(x)
//     A collision or second preimage for the combined digest requires a
//     simultaneous collision/second preimage in EVERY member function.
//     Used for anything that is an identity or commitment: txids, block
//     ids, merkle trees, policy (address) commitments and signature hashes.
//
//   - Mix (XOR combiner):  H1(x) XOR H2(x) XOR ... XOR Hn(x)
//     The output stays unpredictable as long as ANY member behaves like a
//     random function. Used for proof-of-work, where what matters is that
//     nobody can find low outputs faster than brute force.
//
// Every invocation is domain separated so the same bytes hashed for two
// different purposes never produce related values.
package hashing

import (
	"crypto/sha256"
	"crypto/sha3"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"strings"

	"golang.org/x/crypto/blake2b"
	"golang.org/x/crypto/blake2s"
)

// OutputSize is the output size in bytes of every member hash function.
const OutputSize = 32

// AlgID identifies a member hash function. Values are consensus-critical.
type AlgID uint8

const (
	SHA256      AlgID = 1
	SHA3_256    AlgID = 2
	BLAKE2b256  AlgID = 3
	SHA512_256  AlgID = 4
	BLAKE2s256  AlgID = 5
	SHAKE256_32 AlgID = 6
)

// Alg describes one member hash function.
type Alg struct {
	ID     AlgID
	Name   string
	Design string // construction family, useful when choosing independent members
	new    func() hash.Hash
}

type shakeHash struct{ s *sha3.SHAKE }

func (h shakeHash) Write(p []byte) (int, error) { return h.s.Write(p) }
func (h shakeHash) Sum(b []byte) []byte {
	out := make([]byte, OutputSize)
	// Read finalises the sponge; callers only ever Sum once.
	_, _ = h.s.Read(out)
	return append(b, out...)
}
func (h shakeHash) Reset()         { h.s.Reset() }
func (h shakeHash) Size() int      { return OutputSize }
func (h shakeHash) BlockSize() int { return h.s.BlockSize() }

var registry = map[AlgID]Alg{
	SHA256:      {SHA256, "sha256", "SHA-2 / Merkle-Damgard", sha256.New},
	SHA3_256:    {SHA3_256, "sha3-256", "Keccak sponge", func() hash.Hash { return sha3.New256() }},
	BLAKE2b256:  {BLAKE2b256, "blake2b-256", "BLAKE2 / HAIFA (ChaCha core)", func() hash.Hash { h, _ := blake2b.New256(nil); return h }},
	SHA512_256:  {SHA512_256, "sha512-256", "SHA-2 / Merkle-Damgard (64-bit)", sha512.New512_256},
	BLAKE2s256:  {BLAKE2s256, "blake2s-256", "BLAKE2 / HAIFA (ChaCha core, 32-bit)", func() hash.Hash { h, _ := blake2s.New256(nil); return h }},
	SHAKE256_32: {SHAKE256_32, "shake256-256", "Keccak sponge (XOF)", func() hash.Hash { return shakeHash{sha3.NewSHAKE256()} }},
}

// AllAlgs returns every registered member hash, ordered by ID.
func AllAlgs() []Alg {
	out := make([]Alg, 0, len(registry))
	for id := AlgID(1); int(id) <= len(registry); id++ {
		if a, ok := registry[id]; ok {
			out = append(out, a)
		}
	}
	return out
}

// AlgByName looks up a member hash by its name.
func AlgByName(name string) (Alg, bool) {
	for _, a := range registry {
		if strings.EqualFold(a.Name, name) {
			return a, true
		}
	}
	return Alg{}, false
}

// Digest is a combined (concatenated) digest. Its length is Suite.Size().
type Digest []byte

func (d Digest) String() string { return hex.EncodeToString(d) }

// Key returns a value usable as a map key.
func (d Digest) Key() string { return string(d) }

// Equal reports whether two digests are byte-identical.
func (d Digest) Equal(o Digest) bool { return string(d) == string(o) }

// IsZero reports whether every byte of the digest is zero.
func (d Digest) IsZero() bool {
	for _, b := range d {
		if b != 0 {
			return false
		}
	}
	return true
}

// ParseDigest decodes a hex digest.
func ParseDigest(s string) (Digest, error) {
	b, err := hex.DecodeString(s)
	return Digest(b), err
}

// Suite is an ordered set of distinct member hash functions.
type Suite struct {
	algs []Alg
}

// NewSuite builds a suite. Members must be distinct: duplicates would cancel
// out under the XOR combiner and add nothing under concatenation.
func NewSuite(ids ...AlgID) (*Suite, error) {
	if len(ids) == 0 {
		return nil, errors.New("hash suite needs at least one algorithm")
	}
	seen := map[AlgID]bool{}
	s := &Suite{}
	for _, id := range ids {
		a, ok := registry[id]
		if !ok {
			return nil, fmt.Errorf("unknown hash algorithm id %d", id)
		}
		if seen[id] {
			return nil, fmt.Errorf("duplicate hash algorithm %s", a.Name)
		}
		seen[id] = true
		s.algs = append(s.algs, a)
	}
	return s, nil
}

// MustSuite is NewSuite that panics on error (for static parameters).
func MustSuite(ids ...AlgID) *Suite {
	s, err := NewSuite(ids...)
	if err != nil {
		panic(err)
	}
	return s
}

// Size is the length in bytes of a combined Digest.
func (s *Suite) Size() int { return OutputSize * len(s.algs) }

// Algs returns the suite members.
func (s *Suite) Algs() []Alg { return append([]Alg(nil), s.algs...) }

// IDs returns the member ids in order.
func (s *Suite) IDs() []AlgID {
	out := make([]AlgID, len(s.algs))
	for i, a := range s.algs {
		out[i] = a.ID
	}
	return out
}

func (s *Suite) String() string {
	names := make([]string, len(s.algs))
	for i, a := range s.algs {
		names[i] = a.Name
	}
	return strings.Join(names, "+")
}

func (s *Suite) member(a Alg, domain string, parts [][]byte) []byte {
	h := a.new()
	// Prefix: "STRATA" | member id | len(domain) | domain. Distinct per
	// member and per purpose.
	h.Write([]byte("STRATA"))
	h.Write([]byte{byte(a.ID), byte(len(domain))})
	h.Write([]byte(domain))
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

// Sum is the concatenation combiner: collision resistant if ANY member is.
func (s *Suite) Sum(domain string, parts ...[]byte) Digest {
	out := make([]byte, 0, s.Size())
	for _, a := range s.algs {
		out = append(out, s.member(a, domain, parts)...)
	}
	return out
}

// Mix is the XOR combiner: pseudorandom if ANY member is.
func (s *Suite) Mix(domain string, parts ...[]byte) [OutputSize]byte {
	var out [OutputSize]byte
	for _, a := range s.algs {
		h := s.member(a, domain, parts)
		for i := range out {
			out[i] ^= h[i]
		}
	}
	return out
}

// Zero returns the all-zero digest of the suite's size.
func (s *Suite) Zero() Digest { return make(Digest, s.Size()) }
