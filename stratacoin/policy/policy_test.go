package policy

import (
	"bytes"
	"testing"

	"stratacoin/hashing"
	"stratacoin/sigscheme"
)

type kp struct {
	id   sigscheme.ID
	pub  []byte
	priv []byte
}

func gen(t *testing.T, id sigscheme.ID) kp {
	t.Helper()
	s, _ := sigscheme.ByID(id)
	pub, priv, err := s.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	return kp{id, pub, priv}
}

var suite = hashing.MustSuite(hashing.SHA256, hashing.SHA3_256, hashing.BLAKE2b256)

func msgFor(leaf uint32, id sigscheme.ID) []byte {
	return suite.Sum("test", []byte{byte(leaf), byte(id)})
}

func sign(t *testing.T, k kp, leaf uint32) Sig {
	s, _ := sigscheme.ByID(k.id)
	sig, err := s.Sign(k.priv, msgFor(leaf, k.id))
	if err != nil {
		t.Fatal(err)
	}
	return Sig{Leaf: leaf, Sig: sig}
}

func ctx(h uint32, revoked ...sigscheme.ID) *Context {
	return &Context{Height: h, Message: msgFor, Revoked: func(id sigscheme.ID) bool {
		for _, r := range revoked {
			if r == id {
				return true
			}
		}
		return false
	}}
}

func TestEncodeDecodeRoundTrip(t *testing.T) {
	a, b := gen(t, sigscheme.Secp256k1ECDSA), gen(t, sigscheme.MLDSA44)
	p := Threshold(1, All(Key(a.id, a.pub), Key(b.id, b.pub)), All(Key(b.id, b.pub), After(500)))
	enc := p.Encode()
	q, err := Decode(enc)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(q.Encode(), enc) || !q.Hash(suite).Equal(p.Hash(suite)) {
		t.Fatal("round trip changed policy")
	}
	if _, err := Decode(append(enc, 0)); err == nil {
		t.Fatal("trailing bytes accepted")
	}
	if _, err := Decode(After(5).Encode()); err == nil {
		t.Fatal("keyless policy accepted")
	}
	if _, err := Decode(Threshold(3, Key(a.id, a.pub), Key(b.id, b.pub)).Encode()); err == nil {
		t.Fatal("k > n accepted")
	}
	if _, err := Decode(Key(b.id, a.pub).Encode()); err == nil {
		t.Fatal("wrong pubkey size accepted")
	}
}

func TestStackedAllRequiresEverySignature(t *testing.T) {
	ec, lat, hb := gen(t, sigscheme.Secp256k1ECDSA), gen(t, sigscheme.MLDSA65), gen(t, sigscheme.SLHDSASHAKE_128f)
	p := All(Key(ec.id, ec.pub), Key(lat.id, lat.pub), Key(hb.id, hb.pub))
	all := []Sig{sign(t, ec, 0), sign(t, lat, 1), sign(t, hb, 2)}
	if err := Verify(p, all, ctx(1)); err != nil {
		t.Fatalf("full stack rejected: %v", err)
	}
	// An attacker who has completely broken ECDLP (holds the EC key) and
	// lattices (holds the ML-DSA key) still cannot spend without the hash key.
	if err := Verify(p, all[:2], ctx(1)); err == nil {
		t.Fatal("spend accepted with 2 of 3 stacked signatures")
	}
	// Forged (garbage) signature for the third leaf.
	junk := Sig{Leaf: 2, Sig: make([]byte, len(all[2].Sig))}
	if err := Verify(p, []Sig{all[0], all[1], junk}, ctx(1)); err == nil {
		t.Fatal("junk signature accepted")
	}
	// A signature moved to a different leaf index must fail (leaf binding).
	moved := sign(t, ec, 1)
	moved.Leaf = 0
	if err := Verify(p, []Sig{moved, all[1], all[2]}, ctx(1)); err == nil {
		t.Fatal("signature for another leaf accepted")
	}
	// Ordering and duplicates.
	if err := Verify(p, []Sig{all[1], all[0], all[2]}, ctx(1)); err == nil {
		t.Fatal("unordered signatures accepted")
	}
}

func TestThresholdAndTimelock(t *testing.T) {
	a, b, c := gen(t, sigscheme.Ed25519), gen(t, sigscheme.MLDSA44), gen(t, sigscheme.SLHDSASHA2_128f)
	p := Threshold(2, Key(a.id, a.pub), Key(b.id, b.pub), Key(c.id, c.pub))
	if Verify(p, []Sig{sign(t, a, 0)}, ctx(1)) == nil {
		t.Fatal("1-of-3 accepted for 2-of-3")
	}
	if err := Verify(p, []Sig{sign(t, a, 0), sign(t, c, 2)}, ctx(1)); err != nil {
		t.Fatal(err)
	}
	// Recovery path: a alone after height 100.
	r := Threshold(1, Key(a.id, a.pub), All(Key(b.id, b.pub), After(100)))
	if Verify(r, []Sig{sign(t, b, 1)}, ctx(99)) == nil {
		t.Fatal("timelock bypassed")
	}
	if err := Verify(r, []Sig{sign(t, b, 1)}, ctx(100)); err != nil {
		t.Fatal(err)
	}
}

func TestRevocation(t *testing.T) {
	ec, lat := gen(t, sigscheme.Secp256k1ECDSA), gen(t, sigscheme.MLDSA44)
	hybrid := All(Key(ec.id, ec.pub), Key(lat.id, lat.pub))
	// After secp256k1 is revoked, the hybrid output is protected by ML-DSA alone
	// and remains spendable by its owner...
	if err := Verify(hybrid, []Sig{sign(t, lat, 1)}, ctx(10, sigscheme.Secp256k1ECDSA)); err != nil {
		t.Fatalf("owner could not spend after revocation: %v", err)
	}
	// ...but a secp256k1 signature alone (what a quantum attacker can make)
	// no longer counts for anything.
	if Verify(hybrid, []Sig{sign(t, ec, 0)}, ctx(10, sigscheme.Secp256k1ECDSA)) == nil {
		t.Fatal("revoked signature counted")
	}
	// An output protected only by a revoked scheme is frozen.
	classic := Key(ec.id, ec.pub)
	if Verify(classic, []Sig{sign(t, ec, 0)}, ctx(10, sigscheme.Secp256k1ECDSA)) == nil {
		t.Fatal("classic output spendable after revocation")
	}
	// A timelock next to revoked keys must not become anyone-can-spend.
	tl := All(Key(ec.id, ec.pub), After(5))
	if Verify(tl, nil, ctx(10, sigscheme.Secp256k1ECDSA)) == nil {
		t.Fatal("revocation turned timelocked output into anyone-can-spend")
	}
	// Threshold capped: 2-of-2 with one revoked becomes 1-of-1.
	th := Threshold(2, Key(ec.id, ec.pub), Key(lat.id, lat.pub))
	if err := Verify(th, []Sig{sign(t, lat, 1)}, ctx(10, sigscheme.Secp256k1ECDSA)); err != nil {
		t.Fatal(err)
	}
}

func TestAnalyze(t *testing.T) {
	ec, ed, lat, lat2, sha2, shake := gen(t, sigscheme.Secp256k1ECDSA), gen(t, sigscheme.Ed25519),
		gen(t, sigscheme.MLDSA44), gen(t, sigscheme.MLDSA65), gen(t, sigscheme.SLHDSASHA2_128f), gen(t, sigscheme.SLHDSASHAKE_128f)
	k := func(x kp) *Node { return Key(x.id, x.pub) }

	cases := []struct {
		name              string
		p                 *Node
		depth, classDepth int
		quantumSafe       bool
		postQuantumDepth  int
	}{
		{"classic", k(ec), 1, 1, false, 0},
		{"two curves", All(k(ec), k(ed)), 2, 1, false, 0},
		{"two lattices", All(k(lat), k(lat2)), 1, 1, true, 1},
		{"fortress", All(k(ec), k(lat), k(sha2)), 3, 3, true, 2},
		{"resilient 2of3", Threshold(2, k(ec), k(lat), k(sha2)), 2, 2, true, 1},
		{"or", Threshold(1, k(ec), k(lat)), 1, 1, false, 0},
		{"two hashes", All(k(sha2), k(shake)), 2, 1, true, 2},
	}
	for _, c := range cases {
		a := Analyze(c.p)
		if a.AssumptionDepth != c.depth || a.ClassDepth != c.classDepth || a.QuantumSafe != c.quantumSafe || a.PostQuantumDepth != c.postQuantumDepth {
			t.Errorf("%s: got depth=%d class=%d qsafe=%v pq=%d\n%s", c.name, a.AssumptionDepth, a.ClassDepth, a.QuantumSafe, a.PostQuantumDepth, a.Report())
		}
	}
}
