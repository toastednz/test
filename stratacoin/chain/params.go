// Package chain implements StrataCoin consensus: parameters, proof of work,
// block and transaction validation, the UTXO set, chain selection with
// reorganisations, the mempool and block templates.
package chain

import (
	"encoding/binary"
	"fmt"
	"math/big"
	"strings"

	"stratacoin/core"
	"stratacoin/hashing"
	"stratacoin/sigscheme"
)

// Params are the consensus parameters of a network.
type Params struct {
	Name    string
	ChainID string // bound into every signature hash
	Suite   *hashing.Suite

	PowLimit         *big.Int
	TargetSpacing    int64 // seconds
	RetargetInterval uint32
	NoRetarget       bool

	InitialSubsidy   uint64
	HalvingInterval  uint32
	CoinbaseMaturity uint32

	MaxBlockSize int
	MaxTxSize    int

	// Revocations maps a signature scheme to the height from which its
	// signatures no longer count (see policy.Verify). This is how the
	// network soft-forks out a scheme that has been publicly broken while
	// coins locked with stacked policies remain spendable through their
	// surviving schemes.
	Revocations map[sigscheme.ID]uint32

	// Relay (non-consensus) policy.
	MinRelayFeeRate    uint64 // grains per byte
	MinAssumptionDepth int    // reject spends of weaker policies from the mempool

	GenesisTime    int64
	GenesisMessage string

	genesis *core.Block
}

// RevokedAt returns a predicate reporting which schemes are revoked at height.
func (p *Params) RevokedAt(height uint32) func(sigscheme.ID) bool {
	return func(id sigscheme.ID) bool {
		h, ok := p.Revocations[id]
		return ok && height >= h
	}
}

// Subsidy is the block reward at a height.
func (p *Params) Subsidy(height uint32) uint64 {
	halvings := height / p.HalvingInterval
	if halvings >= 64 {
		return 0
	}
	return p.InitialSubsidy >> halvings
}

// PowLimitBits is the compact encoding of PowLimit.
func (p *Params) PowLimitBits() uint32 { return BigToCompact(p.PowLimit) }

// Genesis returns the network's genesis block.
func (p *Params) Genesis() *core.Block {
	if p.genesis != nil {
		return p.genesis
	}
	data := make([]byte, 4)
	binary.BigEndian.PutUint32(data, 0)
	data = append(data, []byte(p.GenesisMessage)...)
	cb := &core.Tx{
		Version:   1,
		Inputs:    []core.TxIn{{Prev: core.OutPoint{TxID: p.Suite.Zero(), Index: 0xffffffff}, Sequence: 0xffffffff}},
		Outputs:   []core.TxOut{{Value: 0, PolicyHash: p.Suite.Sum("unspendable", []byte(p.GenesisMessage))}},
		Witnesses: []core.Witness{{Policy: data}},
	}
	b := &core.Block{
		Header: core.Header{Version: 1, Prev: p.Suite.Zero(), Time: p.GenesisTime, Bits: p.PowLimitBits()},
		Txs:    []*core.Tx{cb},
	}
	b.Header.MerkleRoot, b.Header.WitnessRoot = b.Roots(p.Suite)
	p.genesis = b
	return b
}

func pow2(n uint) *big.Int { return new(big.Int).Lsh(big.NewInt(1), n) }
func limit(n uint) *big.Int {
	return new(big.Int).Sub(pow2(n), big.NewInt(1))
}

// DefaultSuite is SHA-256 + SHA3-256 + BLAKE2b-256: three unrelated designs
// (Merkle-Damgard, sponge, HAIFA/ChaCha).
func DefaultSuite() *hashing.Suite {
	return hashing.MustSuite(hashing.SHA256, hashing.SHA3_256, hashing.BLAKE2b256)
}

// MainNet parameters.
func MainNet() *Params {
	return &Params{
		Name: "main", ChainID: "stratacoin-main", Suite: DefaultSuite(),
		PowLimit: limit(232), TargetSpacing: 120, RetargetInterval: 720,
		InitialSubsidy: 50 * core.Coin, HalvingInterval: 420_000, CoinbaseMaturity: 100,
		MaxBlockSize: 16 << 20, MaxTxSize: 2 << 20,
		Revocations:     map[sigscheme.ID]uint32{},
		MinRelayFeeRate: 1, MinAssumptionDepth: 1,
		GenesisTime: 1795000000, GenesisMessage: "StrataCoin genesis: no single assumption holds the keys",
	}
}

// DevNet is a CPU-friendly public test network.
func DevNet() *Params {
	p := MainNet()
	p.Name, p.ChainID = "dev", "stratacoin-dev"
	p.PowLimit, p.TargetSpacing, p.RetargetInterval = limit(242), 10, 30
	p.CoinbaseMaturity = 10
	return p
}

// RegTest has trivial proof of work for tests and local experiments.
func RegTest() *Params {
	p := MainNet()
	p.Name, p.ChainID = "regtest", "stratacoin-regtest"
	p.PowLimit, p.TargetSpacing, p.NoRetarget = limit(254), 1, true
	p.RetargetInterval = 1
	p.CoinbaseMaturity = 2
	p.HalvingInterval = 150
	return p
}

// ByName returns parameters for a named network.
func ByName(name string) (*Params, error) {
	switch strings.ToLower(name) {
	case "main", "mainnet":
		return MainNet(), nil
	case "dev", "devnet":
		return DevNet(), nil
	case "regtest":
		return RegTest(), nil
	}
	return nil, fmt.Errorf("unknown network %q", name)
}

// ---------------------------------------------------------------- PoW maths

// CompactToBig converts Bitcoin-style compact "bits" to a target.
func CompactToBig(c uint32) *big.Int {
	mant := int64(c & 0x007fffff)
	neg := c&0x00800000 != 0
	exp := uint(c >> 24)
	var n *big.Int
	if exp <= 3 {
		n = big.NewInt(mant >> (8 * (3 - exp)))
	} else {
		n = new(big.Int).Lsh(big.NewInt(mant), 8*(exp-3))
	}
	if neg {
		n.Neg(n)
	}
	return n
}

// BigToCompact converts a target to compact form.
func BigToCompact(n *big.Int) uint32 {
	if n.Sign() == 0 {
		return 0
	}
	var mant uint32
	exp := uint(len(n.Bytes()))
	if exp <= 3 {
		mant = uint32(n.Bits()[0]) << (8 * (3 - exp))
	} else {
		mant = uint32(new(big.Int).Rsh(n, 8*(exp-3)).Bits()[0])
	}
	if mant&0x00800000 != 0 {
		mant >>= 8
		exp++
	}
	c := uint32(exp<<24) | mant
	if n.Sign() < 0 {
		c |= 0x00800000
	}
	return c
}

// Work is the expected number of hashes to meet a target.
func Work(bits uint32) *big.Int {
	t := CompactToBig(bits)
	if t.Sign() <= 0 {
		return big.NewInt(0)
	}
	return new(big.Int).Div(pow2(256), new(big.Int).Add(t, big.NewInt(1)))
}

// CheckPoW verifies a header's XOR-combined PoW hash against its bits.
func CheckPoW(p *Params, h *core.Header) error {
	t := CompactToBig(h.Bits)
	if t.Sign() <= 0 || t.Cmp(p.PowLimit) > 0 {
		return fmt.Errorf("target out of range")
	}
	pw := h.PoWHash(p.Suite)
	if new(big.Int).SetBytes(pw[:]).Cmp(t) > 0 {
		return fmt.Errorf("proof of work does not meet target")
	}
	return nil
}
