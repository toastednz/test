package chain

import (
	"context"
	"encoding/binary"
	"time"

	"stratacoin/core"
	"stratacoin/hashing"
)

// NewTemplate builds an unsolved block on the current tip paying the subsidy
// and fees to payTo.
func NewTemplate(c *Chain, m *Mempool, payTo hashing.Digest, extraNonce uint64) *core.Block {
	p := c.Params()
	tip := c.Tip()
	height := tip.Height + 1
	var txs []*core.Tx
	var fees uint64
	if m != nil {
		txs, fees = m.Select(p.MaxBlockSize - 4096)
	}
	data := make([]byte, 12)
	binary.BigEndian.PutUint32(data, height)
	binary.BigEndian.PutUint64(data[4:], extraNonce)
	data = append(data, "/strata/"...)
	cb := &core.Tx{
		Version:   1,
		Inputs:    []core.TxIn{{Prev: core.OutPoint{TxID: p.Suite.Zero(), Index: 0xffffffff}, Sequence: 0xffffffff}},
		Outputs:   []core.TxOut{{Value: p.Subsidy(height) + fees, PolicyHash: payTo}},
		Witnesses: []core.Witness{{Policy: data}},
	}
	now := c.Now().Unix()
	if mtp := MedianTimePast(tip); now <= mtp {
		now = mtp + 1
	}
	b := &core.Block{
		Header: core.Header{Version: 1, Prev: tip.Hash, Time: now, Bits: c.NextBits(tip)},
		Txs:    append([]*core.Tx{cb}, txs...),
	}
	b.Header.MerkleRoot, b.Header.WitnessRoot = b.Roots(p.Suite)
	return b
}

// Solve searches nonces until the block meets its target, ctx is cancelled
// or stale() reports the template is out of date. Returns true if solved.
func Solve(ctx context.Context, p *Params, b *core.Block, stale func() bool) bool {
	for i := uint64(0); ; i++ {
		b.Header.Nonce = i
		if CheckPoW(p, &b.Header) == nil {
			return true
		}
		if i&0x3fff == 0x3fff {
			if ctx.Err() != nil || (stale != nil && stale()) {
				return false
			}
		}
	}
}

// MineBlock builds and solves one block on the current tip and submits it.
// Intended for tests and the demo.
func MineBlock(c *Chain, m *Mempool, payTo hashing.Digest) (*core.Block, error) {
	for extra := uint64(time.Now().UnixNano()); ; extra++ {
		b := NewTemplate(c, m, payTo, extra)
		if Solve(context.Background(), c.Params(), b, nil) {
			return b, c.ProcessBlock(b)
		}
	}
}
