package chain

import (
	"errors"
	"fmt"
	"sync"

	"stratacoin/core"
	"stratacoin/policy"
)

type mpEntry struct {
	tx   *core.Tx
	id   string
	fee  uint64
	size int
}

// Mempool holds valid unconfirmed transactions. Transactions may spend
// outputs of earlier mempool transactions.
type Mempool struct {
	mu     sync.Mutex
	chain  *Chain
	byID   map[string]*mpEntry
	order  []*mpEntry
	spends map[string]string // outpoint key -> spending txid key
}

// NewMempool creates a mempool that tracks the chain tip.
func NewMempool(c *Chain) *Mempool {
	m := &Mempool{chain: c, byID: map[string]*mpEntry{}, spends: map[string]string{}}
	c.Subscribe(m.onTip)
	return m
}

type mpView struct {
	m *Mempool
	c *Chain
}

func (v mpView) GetUTXO(op core.OutPoint) *UTXO {
	if e, ok := v.m.byID[op.TxID.Key()]; ok {
		if int(op.Index) >= len(e.tx.Outputs) || v.m.spends[op.Key()] != "" {
			return nil
		}
		o := e.tx.Outputs[op.Index]
		return &UTXO{OutPoint: op, Value: o.Value, PolicyHash: o.PolicyHash, Height: v.c.Height() + 1}
	}
	if v.m.spends[op.Key()] != "" {
		return nil
	}
	return v.c.GetUTXO(op)
}

// Accept validates and adds a transaction. It returns the txid.
func (m *Mempool) Accept(tx *core.Tx) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.accept(tx)
}

func (m *Mempool) accept(tx *core.Tx) (string, error) {
	p := m.chain.Params()
	txid := tx.TxID(p.Suite)
	if _, ok := m.byID[txid.Key()]; ok {
		return txid.String(), errors.New("transaction already in mempool")
	}
	if tx.IsCoinbase() {
		return "", errors.New("coinbase transactions are not relayed")
	}
	if err := CheckTxSanity(p, tx); err != nil {
		return "", err
	}
	for _, in := range tx.Inputs {
		if other := m.spends[in.Prev.Key()]; other != "" {
			return "", fmt.Errorf("double spend: %s already spent by a mempool transaction", in.Prev)
		}
	}
	// Relay policy: refuse spends of policies weaker than the configured depth.
	if p.MinAssumptionDepth > 1 {
		for i, w := range tx.Witnesses {
			pol, err := policy.Decode(w.Policy)
			if err != nil {
				return "", fmt.Errorf("input %d: %w", i, err)
			}
			if d := policy.Analyze(pol).AssumptionDepth; d < p.MinAssumptionDepth {
				return "", fmt.Errorf("input %d: policy assumption depth %d below relay minimum %d", i, d, p.MinAssumptionDepth)
			}
		}
	}
	fee, err := CheckTxInputs(p, tx, mpView{m, m.chain}, m.chain.Height()+1)
	if err != nil {
		return "", err
	}
	size := tx.Size()
	if fee < uint64(size)*p.MinRelayFeeRate {
		return "", fmt.Errorf("fee %d below minimum relay fee %d for %d bytes", fee, uint64(size)*p.MinRelayFeeRate, size)
	}
	e := &mpEntry{tx: tx, id: txid.Key(), fee: fee, size: size}
	m.byID[e.id] = e
	m.order = append(m.order, e)
	for _, in := range tx.Inputs {
		m.spends[in.Prev.Key()] = e.id
	}
	return txid.String(), nil
}

// onTip re-validates the mempool after the best chain changes: confirmed and
// conflicting transactions are dropped, and transactions from disconnected
// blocks are returned to the pool.
func (m *Mempool) onTip(ev TipEvent) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var cands []*core.Tx
	for i := len(ev.Disconnected) - 1; i >= 0; i-- {
		cands = append(cands, ev.Disconnected[i].Txs[1:]...)
	}
	for _, e := range m.order {
		cands = append(cands, e.tx)
	}
	m.byID, m.order, m.spends = map[string]*mpEntry{}, nil, map[string]string{}
	for _, tx := range cands {
		_, _ = m.accept(tx)
	}
}

// Select returns transactions for a block template, parents before
// children, up to maxBytes, plus their total fee.
func (m *Mempool) Select(maxBytes int) ([]*core.Tx, uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []*core.Tx
	var fees uint64
	used := 0
	included := map[string]bool{}
	for _, e := range m.order {
		if used+e.size > maxBytes {
			continue
		}
		ok := true
		for _, in := range e.tx.Inputs {
			if _, parentInPool := m.byID[in.Prev.TxID.Key()]; parentInPool && !included[in.Prev.TxID.Key()] {
				ok = false
			}
		}
		if !ok {
			continue
		}
		out = append(out, e.tx)
		included[e.id] = true
		used += e.size
		fees += e.fee
	}
	return out, fees
}

// Size returns the number of transactions in the pool.
func (m *Mempool) Size() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.order)
}

// Has reports whether a txid (key form) is in the pool.
func (m *Mempool) Has(txidKey string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.byID[txidKey]
	return ok
}

// Unconfirmed returns pool outputs locked to the given policy hashes and the
// set of confirmed outpoints the pool already spends.
func (m *Mempool) Unconfirmed(hashKeys map[string]bool) (outs []*UTXO, spent map[string]bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	spent = map[string]bool{}
	for k := range m.spends {
		spent[k] = true
	}
	for _, e := range m.order {
		txid := e.tx.TxID(m.chain.Params().Suite)
		for i, o := range e.tx.Outputs {
			op := core.OutPoint{TxID: txid, Index: uint32(i)}
			if hashKeys[o.PolicyHash.Key()] && !spent[op.Key()] {
				outs = append(outs, &UTXO{OutPoint: op, Value: o.Value, PolicyHash: o.PolicyHash})
			}
		}
	}
	return outs, spent
}
