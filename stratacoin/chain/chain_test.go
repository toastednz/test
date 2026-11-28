package chain_test

import (
	"strings"
	"testing"

	"stratacoin/chain"
	"stratacoin/core"
	"stratacoin/hashing"
	"stratacoin/policy"
	"stratacoin/sigscheme"
	"stratacoin/wallet"
)

func newAcct(t *testing.T, profile string) *wallet.Account {
	t.Helper()
	pr, ok := wallet.ProfileByName(profile)
	if !ok {
		t.Fatalf("no profile %s", profile)
	}
	a, err := wallet.NewAccount(profile, profile, pr.Schemes, pr.Threshold)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func mine(t *testing.T, c *chain.Chain, m *chain.Mempool, to hashing.Digest, n int) {
	t.Helper()
	for i := 0; i < n; i++ {
		if _, err := chain.MineBlock(c, m, to); err != nil {
			t.Fatal(err)
		}
	}
}

func balance(c *chain.Chain, p *chain.Params, a *wallet.Account) uint64 {
	var s uint64
	for _, u := range c.UTXOsFor(a.PolicyHash(p)) {
		s += u.Value
	}
	return s
}

func spendable(c *chain.Chain, p *chain.Params, a *wallet.Account) []*chain.UTXO {
	var out []*chain.UTXO
	h := c.Height() + 1
	for _, u := range c.UTXOsFor(a.PolicyHash(p)) {
		if !u.Coinbase || h-u.Height >= p.CoinbaseMaturity {
			out = append(out, u)
		}
	}
	return out
}

func TestMineSendStackedPolicy(t *testing.T) {
	p := chain.RegTest()
	c := chain.New(p, nil)
	m := chain.NewMempool(c)
	alice, bob := newAcct(t, "fortress"), newAcct(t, "quantum")

	mine(t, c, m, alice.PolicyHash(p), 3)
	if got := balance(c, p, alice); got != 3*p.InitialSubsidy {
		t.Fatalf("alice balance %d", got)
	}
	tx, fee, err := alice.BuildSend(p, spendable(c, p, alice), bob.PolicyHash(p), 7*core.Coin, 2, c.Height()+1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Accept(tx); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Accept(tx); err == nil {
		t.Fatal("duplicate accepted")
	}
	mine(t, c, m, alice.PolicyHash(p), 1)
	if m.Size() != 0 {
		t.Fatal("mempool not cleared")
	}
	if got := balance(c, p, bob); got != 7*core.Coin {
		t.Fatalf("bob balance %d", got)
	}
	if got := balance(c, p, alice); got != 4*p.InitialSubsidy-7*core.Coin {
		t.Fatalf("alice balance %d (fee %d)", got, fee)
	}
	// Bob (pure post-quantum policy) can spend onward.
	tx2, _, err := bob.BuildSend(p, spendable(c, p, bob), alice.PolicyHash(p), core.Coin, 1, c.Height()+1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Accept(tx2); err != nil {
		t.Fatal(err)
	}
	mine(t, c, m, alice.PolicyHash(p), 1)
	if got := balance(c, p, bob); got >= 6*core.Coin || got < 5*core.Coin {
		t.Fatalf("bob balance after spend %d", got)
	}
}

// An attacker who completely breaks ECDLP (modelled by handing them the
// victim's secp256k1 private key) cannot steal coins under a fortress policy.
func TestBrokenSchemeCannotStealStackedCoins(t *testing.T) {
	p := chain.RegTest()
	c := chain.New(p, nil)
	m := chain.NewMempool(c)
	victim := newAcct(t, "fortress")
	mine(t, c, m, victim.PolicyHash(p), 3)

	thief := &wallet.Account{Policy: victim.Policy}
	for _, k := range victim.Keys {
		if k.Scheme == sigscheme.Secp256k1ECDSA {
			thief.Keys = append(thief.Keys, k) // "broken" scheme
		}
	}
	attacker := newAcct(t, "classic")
	u := spendable(c, p, victim)[0]
	_, _, err := thief.BuildSend(p, []*chain.UTXO{u}, attacker.PolicyHash(p), core.Coin, 1, c.Height()+1)
	if err == nil || !strings.Contains(err.Error(), "not hold enough keys") {
		t.Fatalf("wallet should refuse: %v", err)
	}
	// Hand-craft the theft: valid secp256k1 signature, garbage for the rest.
	tx := &core.Tx{Version: 1, Inputs: []core.TxIn{{Prev: u.OutPoint}},
		Outputs: []core.TxOut{{Value: u.Value - 100_000, PolicyHash: attacker.PolicyHash(p)}}}
	root, _ := victim.PolicyNode()
	sh := core.SigHash(p.Suite, p.ChainID, tx, 0, u.Value, root.Hash(p.Suite))
	w := core.Witness{Policy: victim.Policy}
	for i, leaf := range root.Leaves() {
		s, _ := sigscheme.ByID(leaf.Scheme)
		if leaf.Scheme == sigscheme.Secp256k1ECDSA {
			sig, _ := s.Sign(thief.Keys[0].Priv, core.LeafMessage(p.Suite, sh, uint32(i), leaf.Scheme))
			w.Sigs = append(w.Sigs, policy.Sig{Leaf: uint32(i), Sig: sig})
		} else {
			w.Sigs = append(w.Sigs, policy.Sig{Leaf: uint32(i), Sig: make([]byte, s.MaxSignatureSize())})
		}
	}
	tx.Witnesses = []core.Witness{w}
	if _, err := m.Accept(tx); err == nil {
		t.Fatal("theft with one broken scheme was accepted")
	}
	tx.Witnesses[0].Sigs = tx.Witnesses[0].Sigs[:1] // only the forgeable signature
	if _, err := m.Accept(tx); err == nil {
		t.Fatal("theft with partial witness was accepted")
	}
	// The attacker also cannot substitute a policy they control.
	evil := policy.Key(sigscheme.Secp256k1ECDSA, thief.Keys[0].Pub).Encode()
	tx.Witnesses[0].Policy = evil
	if _, err := m.Accept(tx); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatalf("policy substitution not caught: %v", err)
	}
}

// Soft-fork revocation of a broken scheme: stacked coins stay spendable by
// their owner through the surviving schemes, while classic coins freeze.
func TestSchemeRevocation(t *testing.T) {
	p := chain.RegTest()
	p.Revocations = map[sigscheme.ID]uint32{sigscheme.Secp256k1ECDSA: 10}
	c := chain.New(p, nil)
	m := chain.NewMempool(c)
	hybrid, classic, dest := newAcct(t, "hybrid"), newAcct(t, "classic"), newAcct(t, "quantum")
	mine(t, c, m, hybrid.PolicyHash(p), 2)
	mine(t, c, m, classic.PolicyHash(p), 2)
	mine(t, c, m, dest.PolicyHash(p), 8) // now at height 12 > 10

	tx, _, err := hybrid.BuildSend(p, spendable(c, p, hybrid), dest.PolicyHash(p), core.Coin, 1, c.Height()+1)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(tx.Witnesses[0].Sigs); n != 1 {
		t.Fatalf("expected only the ML-DSA signature after revocation, got %d sigs", n)
	}
	if _, err := m.Accept(tx); err != nil {
		t.Fatalf("hybrid owner could not spend after revocation: %v", err)
	}
	if _, _, err := classic.BuildSend(p, spendable(c, p, classic), dest.PolicyHash(p), core.Coin, 1, c.Height()+1); err == nil {
		t.Fatal("classic coins should be frozen after revocation")
	}
	mine(t, c, m, dest.PolicyHash(p), 1)
	if m.Size() != 0 {
		t.Fatal("tx not mined")
	}
}

func TestMempoolDoubleSpendAndBadSignature(t *testing.T) {
	p := chain.RegTest()
	c := chain.New(p, nil)
	m := chain.NewMempool(c)
	a, b := newAcct(t, "hybrid"), newAcct(t, "classic")
	mine(t, c, m, a.PolicyHash(p), 3)
	u := spendable(c, p, a)[:1]
	tx1, _, err := a.BuildSend(p, u, b.PolicyHash(p), core.Coin, 1, c.Height()+1)
	if err != nil {
		t.Fatal(err)
	}
	tx2, _, _ := a.BuildSend(p, u, a.PolicyHash(p), 2*core.Coin, 1, c.Height()+1)
	if _, err := m.Accept(tx1); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Accept(tx2); err == nil {
		t.Fatal("double spend accepted")
	}
	// Tampering with an output after signing invalidates every stacked sig.
	tx3, _, _ := a.BuildSend(p, spendable(c, p, a)[1:2], b.PolicyHash(p), core.Coin, 1, c.Height()+1)
	tx3.Outputs[0].PolicyHash = a.PolicyHash(p)
	if _, err := m.Accept(tx3); err == nil {
		t.Fatal("tampered transaction accepted")
	}
	// Insufficient fee.
	tx4, _, _ := a.BuildSend(p, spendable(c, p, a)[1:2], b.PolicyHash(p), core.Coin, 0, c.Height()+1)
	if _, err := m.Accept(tx4); err == nil {
		t.Fatal("zero-fee transaction accepted")
	}
}

func TestImmatureCoinbaseAndOverpayingCoinbase(t *testing.T) {
	p := chain.RegTest()
	c := chain.New(p, nil)
	m := chain.NewMempool(c)
	a := newAcct(t, "classic")
	mine(t, c, m, a.PolicyHash(p), 1)
	all := c.UTXOsFor(a.PolicyHash(p))
	tx, _, err := a.BuildSend(p, all, a.PolicyHash(p), core.Coin, 1, c.Height()+1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Accept(tx); err == nil || !strings.Contains(err.Error(), "immature") {
		t.Fatalf("immature coinbase spend: %v", err)
	}
	b := chain.NewTemplate(c, m, a.PolicyHash(p), 1)
	b.Txs[0].Outputs[0].Value++
	b.Header.MerkleRoot, b.Header.WitnessRoot = b.Roots(p.Suite)
	for !chainSolve(p, b) {
	}
	if err := c.ProcessBlock(b); err == nil {
		t.Fatal("overpaying coinbase accepted")
	}
}

func chainSolve(p *chain.Params, b *core.Block) bool {
	for i := uint64(0); i < 1<<20; i++ {
		b.Header.Nonce = i
		if chain.CheckPoW(p, &b.Header) == nil {
			return true
		}
	}
	return false
}

func TestReorgRestoresUTXOAndMempool(t *testing.T) {
	p := chain.RegTest()
	c1 := chain.New(p, nil)
	m1 := chain.NewMempool(c1)
	a, b := newAcct(t, "hybrid"), newAcct(t, "classic")
	mine(t, c1, m1, a.PolicyHash(p), 3)

	// Fork: c2 shares the first 3 blocks.
	c2 := chain.New(p, nil)
	for h := uint32(1); h <= 3; h++ {
		if err := c2.ProcessBlock(c1.NodeAt(h).Block); err != nil {
			t.Fatal(err)
		}
	}
	m2 := chain.NewMempool(c2)

	tx, _, err := a.BuildSend(p, spendable(c1, p, a), b.PolicyHash(p), core.Coin, 1, c1.Height()+1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m1.Accept(tx); err != nil {
		t.Fatal(err)
	}
	mine(t, c1, m1, a.PolicyHash(p), 1) // c1: tx confirmed at height 4
	if balance(c1, p, b) != core.Coin {
		t.Fatal("tx not confirmed on c1")
	}
	mine(t, c2, m2, b.PolicyHash(p), 3) // c2: heavier branch without tx

	for h := uint32(4); h <= c2.Height(); h++ {
		if err := c1.ProcessBlock(c2.NodeAt(h).Block); err != nil {
			t.Fatalf("height %d: %v", h, err)
		}
	}
	if !c1.Tip().Hash.Equal(c2.Tip().Hash) {
		t.Fatal("c1 did not reorg to heavier chain")
	}
	if got, want := balance(c1, p, b), 3*p.InitialSubsidy; got != want {
		t.Fatalf("after reorg b has %d want %d", got, want)
	}
	if m1.Size() != 1 {
		t.Fatalf("reorged-out transaction not returned to mempool (size %d)", m1.Size())
	}
	if c1.UTXOCount() != c2.UTXOCount() {
		t.Fatalf("utxo sets differ: %d vs %d", c1.UTXOCount(), c2.UTXOCount())
	}
}

func TestOrphanBlocksAndInvalidPoW(t *testing.T) {
	p := chain.RegTest()
	src := chain.New(p, nil)
	a := newAcct(t, "classic")
	mine(t, src, nil, a.PolicyHash(p), 3)
	dst := chain.New(p, nil)
	if err := dst.ProcessBlock(src.NodeAt(3).Block); err != chain.ErrOrphan {
		t.Fatalf("expected orphan, got %v", err)
	}
	_ = dst.ProcessBlock(src.NodeAt(2).Block)
	if err := dst.ProcessBlock(src.NodeAt(1).Block); err != nil {
		t.Fatal(err)
	}
	if dst.Height() != 3 {
		t.Fatalf("orphans not connected, height %d", dst.Height())
	}

	b := chain.NewTemplate(src, nil, a.PolicyHash(p), 0)
	for b.Header.Nonce = 0; chain.CheckPoW(p, &b.Header) == nil; b.Header.Nonce++ {
	}
	if err := src.ProcessBlock(b); err == nil {
		t.Fatal("block with invalid proof of work accepted")
	}
}

func TestHashSuiteCombiners(t *testing.T) {
	s := chain.DefaultSuite()
	d := s.Sum("x", []byte("abc"))
	if len(d) != 96 {
		t.Fatalf("concat digest length %d", len(d))
	}
	if s.Sum("y", []byte("abc")).Equal(d) {
		t.Fatal("domain separation failed")
	}
	if _, err := hashing.NewSuite(hashing.SHA256, hashing.SHA256); err == nil {
		t.Fatal("duplicate member accepted")
	}
	// A different suite yields a different, incompatible chain.
	p := chain.RegTest()
	p2 := chain.RegTest()
	p2.Suite = hashing.MustSuite(hashing.SHA512_256, hashing.SHAKE256_32, hashing.BLAKE2s256, hashing.SHA3_256)
	g1, g2 := p.Genesis().Header.Hash(p.Suite), p2.Genesis().Header.Hash(p2.Suite)
	if len(g2) != 128 || g1.Equal(g2) {
		t.Fatal("suite change not reflected")
	}
	c := chain.New(p2, nil)
	a := newAcct(t, "classic")
	mine(t, c, nil, a.PolicyHash(p2), 2)
	if c.Height() != 2 {
		t.Fatal("mining with alternate suite failed")
	}
}

func TestAddressRoundTrip(t *testing.T) {
	p := chain.DevNet()
	a := newAcct(t, "classic")
	addr := a.Address(p)
	h, err := p.DecodeAddress(addr)
	if err != nil || !h.Equal(a.PolicyHash(p)) {
		t.Fatalf("decode: %v", err)
	}
	bad := []byte(addr)
	bad[len(bad)-3] ^= 1
	if _, err := p.DecodeAddress(string(bad)); err == nil {
		t.Fatal("corrupted address accepted")
	}
	if _, err := chain.RegTest().DecodeAddress(addr); err == nil {
		t.Fatal("cross-network address accepted")
	}
}

func TestDifficultyRetarget(t *testing.T) {
	p := chain.RegTest()
	p.NoRetarget = false
	p.RetargetInterval = 5
	p.TargetSpacing = 600 // blocks arrive "too fast" -> difficulty rises
	c := chain.New(p, nil)
	a := newAcct(t, "classic")
	// The first window spans the (old) genesis timestamp, so it eases to the
	// limit; the second window is mined instantly, so difficulty must rise.
	mine(t, c, nil, a.PolicyHash(p), 10)
	if c.NodeAt(10).Header.Bits == c.NodeAt(9).Header.Bits {
		t.Fatal("difficulty did not adjust")
	}
	if chain.CompactToBig(c.NodeAt(10).Header.Bits).Cmp(chain.CompactToBig(c.NodeAt(9).Header.Bits)) >= 0 {
		t.Fatal("target should have decreased")
	}
}
