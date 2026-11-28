// Package sigscheme is StrataCoin's registry of pluggable signature schemes.
//
// Each scheme is tagged with the hardness assumption it rests on and the
// broader class of mathematics that assumption belongs to. Spending policies
// (package policy) stack several schemes, and the analyser uses these tags to
// report how many *independent* assumptions an attacker must break.
package sigscheme

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"sync"

	"github.com/cloudflare/circl/sign"
	"github.com/cloudflare/circl/sign/ed448"
	"github.com/cloudflare/circl/sign/mldsa/mldsa44"
	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
	"github.com/cloudflare/circl/sign/mldsa/mldsa87"
	"github.com/cloudflare/circl/sign/slhdsa"
	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	secpecdsa "github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
)

// ID is the consensus identifier of a signature scheme.
type ID uint16

const (
	Secp256k1ECDSA ID = 1
	Ed25519        ID = 2
	Ed448          ID = 3
	ECDSAP384      ID = 4

	MLDSA44 ID = 10
	MLDSA65 ID = 11
	MLDSA87 ID = 12

	SLHDSASHA2_128s  ID = 20
	SLHDSASHA2_128f  ID = 21
	SLHDSASHAKE_128s ID = 22
	SLHDSASHAKE_128f ID = 23
	SLHDSASHA2_256s  ID = 24
	SLHDSASHAKE_256s ID = 25
)

// Class is the broad family of mathematics a scheme's security rests on.
type Class string

const (
	ClassEllipticCurve Class = "elliptic-curve"
	ClassLattice       Class = "lattice"
	ClassHashBased     Class = "hash-based"
)

// Assumption is the specific hardness assumption. Two schemes sharing an
// assumption fall together; stacking them adds no independent security.
type Assumption string

const (
	AssumpECDLPsecp256k1 Assumption = "ECDLP(secp256k1)"
	AssumpECDLP25519     Assumption = "ECDLP(Curve25519)"
	AssumpECDLP448       Assumption = "ECDLP(Curve448)"
	AssumpECDLPP384      Assumption = "ECDLP(P-384)"
	AssumpMLWE           Assumption = "Module-LWE/SIS"
	AssumpSHA2           Assumption = "SHA-2 properties"
	AssumpSHAKE          Assumption = "SHA-3/SHAKE properties"
)

// SigContext is bound into every signature from schemes that support
// FIPS-style context strings.
const SigContext = "STRATACOIN/v1"

// Scheme is a pluggable signature algorithm. Keys and signatures are opaque
// byte strings so that new schemes can be added without touching consensus
// encoding.
type Scheme interface {
	ID() ID
	Name() string
	Class() Class
	Assumption() Assumption
	// QuantumVulnerable is true when Shor's algorithm breaks the assumption.
	QuantumVulnerable() bool
	// SecurityLevel is the NIST category (1, 3 or 5) or equivalent.
	SecurityLevel() int
	PublicKeySize() int
	MaxSignatureSize() int
	GenerateKey() (pub, priv []byte, err error)
	PublicFromPrivate(priv []byte) ([]byte, error)
	Sign(priv, msg []byte) ([]byte, error)
	Verify(pub, msg, sig []byte) bool
}

type meta struct {
	id      ID
	name    string
	class   Class
	assump  Assumption
	quantum bool
	level   int
}

func (m meta) ID() ID                  { return m.id }
func (m meta) Name() string            { return m.name }
func (m meta) Class() Class            { return m.class }
func (m meta) Assumption() Assumption  { return m.assump }
func (m meta) QuantumVulnerable() bool { return m.quantum }
func (m meta) SecurityLevel() int      { return m.level }

var (
	mu       sync.RWMutex
	registry = map[ID]Scheme{}
)

// Register adds a scheme to the registry. It panics on a duplicate id.
func Register(s Scheme) {
	mu.Lock()
	defer mu.Unlock()
	if _, ok := registry[s.ID()]; ok {
		panic(fmt.Sprintf("signature scheme id %d registered twice", s.ID()))
	}
	registry[s.ID()] = s
}

// ByID returns the scheme with the given id.
func ByID(id ID) (Scheme, bool) {
	mu.RLock()
	defer mu.RUnlock()
	s, ok := registry[id]
	return s, ok
}

// ByName looks up a scheme by case-insensitive name.
func ByName(name string) (Scheme, bool) {
	mu.RLock()
	defer mu.RUnlock()
	for _, s := range registry {
		if strings.EqualFold(s.Name(), name) {
			return s, true
		}
	}
	return nil, false
}

// All returns every registered scheme, ordered by id.
func All() []Scheme {
	mu.RLock()
	defer mu.RUnlock()
	out := make([]Scheme, 0, len(registry))
	for _, s := range registry {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID() < out[j].ID() })
	return out
}

// Name returns a scheme's name or a placeholder for unknown ids.
func Name(id ID) string {
	if s, ok := ByID(id); ok {
		return s.Name()
	}
	return fmt.Sprintf("unknown-scheme-%d", id)
}

// ---------------------------------------------------------------- secp256k1

type secp256k1ECDSA struct{ meta }

func (secp256k1ECDSA) PublicKeySize() int    { return 33 }
func (secp256k1ECDSA) MaxSignatureSize() int { return 64 }

func (secp256k1ECDSA) GenerateKey() ([]byte, []byte, error) {
	k, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		return nil, nil, err
	}
	return k.PubKey().SerializeCompressed(), k.Serialize(), nil
}

func (secp256k1ECDSA) PublicFromPrivate(priv []byte) ([]byte, error) {
	if len(priv) != 32 {
		return nil, errors.New("secp256k1: bad private key length")
	}
	return secp256k1.PrivKeyFromBytes(priv).PubKey().SerializeCompressed(), nil
}

func (secp256k1ECDSA) Sign(priv, msg []byte) ([]byte, error) {
	if len(priv) != 32 {
		return nil, errors.New("secp256k1: bad private key length")
	}
	h := sha256.Sum256(msg)
	sig := secpecdsa.Sign(secp256k1.PrivKeyFromBytes(priv), h[:]) // RFC 6979, low-S
	r, s := sig.R(), sig.S()
	out := make([]byte, 64)
	r.PutBytesUnchecked(out[:32])
	s.PutBytesUnchecked(out[32:])
	return out, nil
}

func (secp256k1ECDSA) Verify(pub, msg, sig []byte) bool {
	if len(sig) != 64 {
		return false
	}
	pk, err := secp256k1.ParsePubKey(pub)
	if err != nil || len(pub) != 33 {
		return false
	}
	var r, s secp256k1.ModNScalar
	if r.SetByteSlice(sig[:32]) || s.SetByteSlice(sig[32:]) { // overflow
		return false
	}
	if r.IsZero() || s.IsZero() || s.IsOverHalfOrder() { // enforce canonical low-S
		return false
	}
	h := sha256.Sum256(msg)
	return secpecdsa.NewSignature(&r, &s).Verify(h[:], pk)
}

// ------------------------------------------------------------------ Ed25519

type ed25519Scheme struct{ meta }

func (ed25519Scheme) PublicKeySize() int    { return ed25519.PublicKeySize }
func (ed25519Scheme) MaxSignatureSize() int { return ed25519.SignatureSize }
func (ed25519Scheme) GenerateKey() ([]byte, []byte, error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	return pub, priv.Seed(), err
}
func (ed25519Scheme) PublicFromPrivate(priv []byte) ([]byte, error) {
	if len(priv) != ed25519.SeedSize {
		return nil, errors.New("ed25519: bad seed length")
	}
	return ed25519.NewKeyFromSeed(priv).Public().(ed25519.PublicKey), nil
}
func (ed25519Scheme) Sign(priv, msg []byte) ([]byte, error) {
	if len(priv) != ed25519.SeedSize {
		return nil, errors.New("ed25519: bad seed length")
	}
	return ed25519.Sign(ed25519.NewKeyFromSeed(priv), msg), nil
}
func (ed25519Scheme) Verify(pub, msg, sig []byte) bool {
	if len(pub) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(pub, msg, sig)
}

// ---------------------------------------------------------------- ECDSA P-384

type p384Scheme struct{ meta }

func (p384Scheme) PublicKeySize() int    { return 97 }
func (p384Scheme) MaxSignatureSize() int { return 96 }
func (p384Scheme) GenerateKey() ([]byte, []byte, error) {
	k, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	pub, err := k.PublicKey.Bytes()
	if err != nil {
		return nil, nil, err
	}
	priv, err := k.Bytes()
	return pub, priv, err
}
func (p384Scheme) PublicFromPrivate(priv []byte) ([]byte, error) {
	k, err := ecdsa.ParseRawPrivateKey(elliptic.P384(), priv)
	if err != nil {
		return nil, err
	}
	return k.PublicKey.Bytes()
}
func (p384Scheme) Sign(priv, msg []byte) ([]byte, error) {
	k, err := ecdsa.ParseRawPrivateKey(elliptic.P384(), priv)
	if err != nil {
		return nil, err
	}
	h := sha512.Sum384(msg)
	r, s, err := ecdsa.Sign(rand.Reader, k, h[:])
	if err != nil {
		return nil, err
	}
	// Normalise to low-S for a canonical encoding.
	n := elliptic.P384().Params().N
	if s.Cmp(new(big.Int).Rsh(n, 1)) > 0 {
		s.Sub(n, s)
	}
	out := make([]byte, 96)
	r.FillBytes(out[:48])
	s.FillBytes(out[48:])
	return out, nil
}
func (p384Scheme) Verify(pub, msg, sig []byte) bool {
	if len(sig) != 96 {
		return false
	}
	pk, err := ecdsa.ParseUncompressedPublicKey(elliptic.P384(), pub)
	if err != nil {
		return false
	}
	r := new(big.Int).SetBytes(sig[:48])
	s := new(big.Int).SetBytes(sig[48:])
	n := elliptic.P384().Params().N
	if s.Cmp(new(big.Int).Rsh(n, 1)) > 0 {
		return false
	}
	h := sha512.Sum384(msg)
	return ecdsa.Verify(pk, h[:], r, s)
}

// ------------------------------------------- circl-backed (Ed448, ML-DSA, SLH-DSA)

type circlScheme struct {
	meta
	s sign.Scheme
}

func (c circlScheme) PublicKeySize() int    { return c.s.PublicKeySize() }
func (c circlScheme) MaxSignatureSize() int { return c.s.SignatureSize() }
func (c circlScheme) opts() *sign.SignatureOpts {
	if c.s.SupportsContext() {
		return &sign.SignatureOpts{Context: SigContext}
	}
	return nil
}
func (c circlScheme) GenerateKey() ([]byte, []byte, error) {
	pk, sk, err := c.s.GenerateKey()
	if err != nil {
		return nil, nil, err
	}
	pub, err := pk.MarshalBinary()
	if err != nil {
		return nil, nil, err
	}
	priv, err := sk.MarshalBinary()
	return pub, priv, err
}
func (c circlScheme) PublicFromPrivate(priv []byte) ([]byte, error) {
	sk, err := c.s.UnmarshalBinaryPrivateKey(priv)
	if err != nil {
		return nil, err
	}
	pk, ok := sk.Public().(sign.PublicKey)
	if !ok {
		return nil, errors.New("unexpected public key type")
	}
	return pk.MarshalBinary()
}
func (c circlScheme) Sign(priv, msg []byte) (sig []byte, err error) {
	sk, err := c.s.UnmarshalBinaryPrivateKey(priv)
	if err != nil {
		return nil, err
	}
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%s sign: %v", c.name, r)
		}
	}()
	return c.s.Sign(sk, msg, c.opts()), nil
}
func (c circlScheme) Verify(pub, msg, sig []byte) (ok bool) {
	if len(pub) != c.s.PublicKeySize() || len(sig) != c.s.SignatureSize() {
		return false
	}
	pk, err := c.s.UnmarshalBinaryPublicKey(pub)
	if err != nil {
		return false
	}
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	return c.s.Verify(pk, msg, sig, c.opts())
}

func init() {
	Register(secp256k1ECDSA{meta{Secp256k1ECDSA, "secp256k1-ecdsa", ClassEllipticCurve, AssumpECDLPsecp256k1, true, 1}})
	Register(ed25519Scheme{meta{Ed25519, "ed25519", ClassEllipticCurve, AssumpECDLP25519, true, 1}})
	Register(circlScheme{meta{Ed448, "ed448", ClassEllipticCurve, AssumpECDLP448, true, 3}, ed448.Scheme()})
	Register(p384Scheme{meta{ECDSAP384, "ecdsa-p384", ClassEllipticCurve, AssumpECDLPP384, true, 3}})

	Register(circlScheme{meta{MLDSA44, "ml-dsa-44", ClassLattice, AssumpMLWE, false, 2}, mldsa44.Scheme()})
	Register(circlScheme{meta{MLDSA65, "ml-dsa-65", ClassLattice, AssumpMLWE, false, 3}, mldsa65.Scheme()})
	Register(circlScheme{meta{MLDSA87, "ml-dsa-87", ClassLattice, AssumpMLWE, false, 5}, mldsa87.Scheme()})

	Register(circlScheme{meta{SLHDSASHA2_128s, "slh-dsa-sha2-128s", ClassHashBased, AssumpSHA2, false, 1}, slhdsa.SHA2_128s.Scheme()})
	Register(circlScheme{meta{SLHDSASHA2_128f, "slh-dsa-sha2-128f", ClassHashBased, AssumpSHA2, false, 1}, slhdsa.SHA2_128f.Scheme()})
	Register(circlScheme{meta{SLHDSASHAKE_128s, "slh-dsa-shake-128s", ClassHashBased, AssumpSHAKE, false, 1}, slhdsa.SHAKE_128s.Scheme()})
	Register(circlScheme{meta{SLHDSASHAKE_128f, "slh-dsa-shake-128f", ClassHashBased, AssumpSHAKE, false, 1}, slhdsa.SHAKE_128f.Scheme()})
	Register(circlScheme{meta{SLHDSASHA2_256s, "slh-dsa-sha2-256s", ClassHashBased, AssumpSHA2, false, 5}, slhdsa.SHA2_256s.Scheme()})
	Register(circlScheme{meta{SLHDSASHAKE_256s, "slh-dsa-shake-256s", ClassHashBased, AssumpSHAKE, false, 5}, slhdsa.SHAKE_256s.Scheme()})
}
