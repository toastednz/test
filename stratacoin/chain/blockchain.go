package chain

import (
	"errors"
	"fmt"
	"math/big"
	"sort"
	"sync"
	"time"

	"stratacoin/core"
	"stratacoin/hashing"
)

// Errors returned by ProcessBlock that are not validation failures.
var (
	ErrDuplicate = errors.New("block already known")
	ErrOrphan    = errors.New("orphan block: parent unknown")
)

const maxOrphans = 512

// BlockNode is an entry in the block index.
type BlockNode struct {
	Hash    hashing.Digest
	Header  core.Header
	Height  uint32
	Work    *big.Int // cumulative chain work up to and including this block
	Parent  *BlockNode
	Block   *core.Block
	Invalid bool
}

// TipEvent describes a change of the best chain.
type TipEvent struct {
	Disconnected []*core.Block // in order from old tip downwards
	Connected    []*core.Block // in order from fork point upwards
	Tip          *BlockNode
}

// Store persists accepted blocks.
type Store interface {
	Append(b *core.Block) error
}

// Chain is the block index, best chain and UTXO set.
type Chain struct {
	mu      sync.RWMutex
	p       *Params
	index   map[string]*BlockNode
	main    []*BlockNode
	utxo    map[string]*UTXO
	undo    map[string][]*UTXO
	orphans map[string][]*core.Block
	nOrphan int
	store   Store

	lmu       sync.Mutex
	listeners []func(TipEvent)

	// Now is the clock used for the future-timestamp rule.
	Now func() time.Time
}

// New creates a chain containing only the genesis block.
func New(p *Params, store Store) *Chain {
	g := p.Genesis()
	gn := &BlockNode{Hash: g.Header.Hash(p.Suite), Header: g.Header, Work: Work(g.Header.Bits), Block: g}
	return &Chain{
		p: p, store: store,
		index:   map[string]*BlockNode{gn.Hash.Key(): gn},
		main:    []*BlockNode{gn},
		utxo:    map[string]*UTXO{},
		undo:    map[string][]*UTXO{},
		orphans: map[string][]*core.Block{},
		Now:     time.Now,
	}
}

// SetStore attaches (or replaces) the block store for future blocks.
func (c *Chain) SetStore(s Store) {
	c.mu.Lock()
	c.store = s
	c.mu.Unlock()
}

// Params returns the consensus parameters.
func (c *Chain) Params() *Params { return c.p }

// Subscribe registers a callback for best-chain changes. Callbacks run
// synchronously after the chain lock is released.
func (c *Chain) Subscribe(f func(TipEvent)) {
	c.lmu.Lock()
	c.listeners = append(c.listeners, f)
	c.lmu.Unlock()
}

// Tip returns the best block node.
func (c *Chain) Tip() *BlockNode {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.main[len(c.main)-1]
}

// Height returns the best chain height.
func (c *Chain) Height() uint32 { return c.Tip().Height }

// NodeAt returns the main-chain node at a height.
func (c *Chain) NodeAt(h uint32) *BlockNode {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if int(h) >= len(c.main) {
		return nil
	}
	return c.main[h]
}

// Lookup returns a node from the block index.
func (c *Chain) Lookup(hash hashing.Digest) *BlockNode {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.index[hash.Key()]
}

// InMainChain reports whether hash is on the best chain.
func (c *Chain) InMainChain(hash hashing.Digest) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	n := c.index[hash.Key()]
	return n != nil && int(n.Height) < len(c.main) && c.main[n.Height] == n
}

// GetUTXO implements UTXOView over the confirmed UTXO set.
func (c *Chain) GetUTXO(op core.OutPoint) *UTXO {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.utxo[op.Key()]
}

// UTXOsFor returns confirmed unspent outputs locked to any of the hashes.
func (c *Chain) UTXOsFor(hashes ...hashing.Digest) []*UTXO {
	want := map[string]bool{}
	for _, h := range hashes {
		want[h.Key()] = true
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	var out []*UTXO
	for _, u := range c.utxo {
		if want[u.PolicyHash.Key()] {
			cp := *u
			out = append(out, &cp)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Height < out[j].Height })
	return out
}

// UTXOCount returns the size of the UTXO set.
func (c *Chain) UTXOCount() int {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return len(c.utxo)
}

// Locator returns main-chain hashes from the tip backwards with
// exponentially growing gaps, ending at genesis.
func (c *Chain) Locator() []hashing.Digest {
	c.mu.RLock()
	defer c.mu.RUnlock()
	var out []hashing.Digest
	step := 1
	for h := len(c.main) - 1; h > 0; h -= step {
		out = append(out, c.main[h].Hash)
		if len(out) > 10 {
			step *= 2
		}
	}
	return append(out, c.main[0].Hash)
}

// FindFork returns the height of the highest locator entry on our main chain.
func (c *Chain) FindFork(locator []hashing.Digest) uint32 {
	c.mu.RLock()
	defer c.mu.RUnlock()
	for _, h := range locator {
		if n := c.index[h.Key()]; n != nil && int(n.Height) < len(c.main) && c.main[n.Height] == n {
			return n.Height
		}
	}
	return 0
}

// MedianTimePast returns the median timestamp of the 11 blocks ending at n.
func MedianTimePast(n *BlockNode) int64 {
	var ts []int64
	for i := 0; i < 11 && n != nil; i++ {
		ts = append(ts, n.Header.Time)
		n = n.Parent
	}
	sort.Slice(ts, func(i, j int) bool { return ts[i] < ts[j] })
	return ts[len(ts)/2]
}

// NextBits returns the required difficulty for a child of parent.
func (c *Chain) NextBits(parent *BlockNode) uint32 {
	p := c.p
	height := parent.Height + 1
	if p.NoRetarget || height%p.RetargetInterval != 0 {
		return parent.Header.Bits
	}
	first := parent
	for i := uint32(0); i < p.RetargetInterval-1 && first.Parent != nil; i++ {
		first = first.Parent
	}
	expected := p.TargetSpacing * int64(p.RetargetInterval)
	actual := parent.Header.Time - first.Header.Time
	actual = max(expected/4, min(actual, expected*4))
	t := CompactToBig(parent.Header.Bits)
	t.Mul(t, big.NewInt(actual))
	t.Div(t, big.NewInt(expected))
	if t.Cmp(p.PowLimit) > 0 {
		t.Set(p.PowLimit)
	}
	return BigToCompact(t)
}

// ProcessBlock validates a block, adds it to the index and, if it creates a
// chain with more work, makes it the new tip (reorganising if necessary).
// Orphans are held until their parent arrives.
func (c *Chain) ProcessBlock(b *core.Block) error {
	var events []TipEvent
	err := c.processBlock(b, &events)
	c.notify(events)
	return err
}

func (c *Chain) notify(events []TipEvent) {
	if len(events) == 0 {
		return
	}
	c.lmu.Lock()
	ls := append([]func(TipEvent){}, c.listeners...)
	c.lmu.Unlock()
	for _, e := range events {
		for _, f := range ls {
			f(e)
		}
	}
}

func (c *Chain) processBlock(b *core.Block, events *[]TipEvent) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	hash := b.Header.Hash(c.p.Suite)
	if _, ok := c.index[hash.Key()]; ok {
		return ErrDuplicate
	}
	if err := CheckBlockSanity(c.p, b); err != nil {
		return err
	}
	parent := c.index[b.Header.Prev.Key()]
	if parent == nil {
		if c.nOrphan < maxOrphans {
			k := b.Header.Prev.Key()
			c.orphans[k] = append(c.orphans[k], b)
			c.nOrphan++
		}
		return ErrOrphan
	}
	if err := c.acceptBlock(parent, b, hash, events); err != nil {
		return err
	}
	// Adopt orphans whose ancestry is now complete.
	queue := []hashing.Digest{hash}
	for len(queue) > 0 {
		h := queue[0]
		queue = queue[1:]
		kids := c.orphans[h.Key()]
		delete(c.orphans, h.Key())
		c.nOrphan -= len(kids)
		for _, kid := range kids {
			kh := kid.Header.Hash(c.p.Suite)
			if _, ok := c.index[kh.Key()]; ok {
				continue
			}
			if c.acceptBlock(c.index[h.Key()], kid, kh, events) == nil {
				queue = append(queue, kh)
			}
		}
	}
	return nil
}

func (c *Chain) acceptBlock(parent *BlockNode, b *core.Block, hash hashing.Digest, events *[]TipEvent) error {
	if parent.Invalid {
		return errors.New("parent block is invalid")
	}
	if b.Header.Bits != c.NextBits(parent) {
		return errors.New("incorrect difficulty bits")
	}
	if b.Header.Time <= MedianTimePast(parent) {
		return errors.New("timestamp not after median time past")
	}
	if b.Header.Time > c.Now().Add(2*time.Hour).Unix() {
		return errors.New("timestamp too far in the future")
	}
	if CoinbaseHeight(b.Txs[0]) != parent.Height+1 {
		return errors.New("coinbase does not commit to block height")
	}
	n := &BlockNode{
		Hash: hash, Header: b.Header, Height: parent.Height + 1, Parent: parent, Block: b,
		Work: new(big.Int).Add(parent.Work, Work(b.Header.Bits)),
	}
	c.index[hash.Key()] = n
	if c.store != nil {
		if err := c.store.Append(b); err != nil {
			return fmt.Errorf("store: %w", err)
		}
	}
	tip := c.main[len(c.main)-1]
	if n.Work.Cmp(tip.Work) <= 0 {
		return nil // side chain with less work; kept for possible reorg
	}
	ev, err := c.reorganize(n)
	if err != nil {
		return err
	}
	*events = append(*events, ev)
	return nil
}

// reorganize makes target the new tip. On failure the old chain is restored.
func (c *Chain) reorganize(target *BlockNode) (TipEvent, error) {
	var path []*BlockNode
	fork := target
	for !(int(fork.Height) < len(c.main) && c.main[fork.Height] == fork) {
		path = append(path, fork)
		fork = fork.Parent
	}
	var ev TipEvent
	oldMain := append([]*BlockNode(nil), c.main[fork.Height+1:]...)
	for i := len(c.main) - 1; i > int(fork.Height); i-- {
		c.disconnect(c.main[i])
		ev.Disconnected = append(ev.Disconnected, c.main[i].Block)
	}
	c.main = c.main[:fork.Height+1]

	for i := len(path) - 1; i >= 0; i-- {
		n := path[i]
		if err := c.connect(n); err != nil {
			// Mark n and its descendants on this path invalid, roll back.
			for j := i; j >= 0; j-- {
				path[j].Invalid = true
			}
			for k := len(c.main) - 1; k > int(fork.Height); k-- {
				c.disconnect(c.main[k])
			}
			c.main = c.main[:fork.Height+1]
			for _, o := range oldMain {
				if e := c.connect(o); e != nil {
					panic("failed to restore previous chain: " + e.Error())
				}
				c.main = append(c.main, o)
			}
			return TipEvent{}, fmt.Errorf("block %d invalid: %w", n.Height, err)
		}
		c.main = append(c.main, n)
		ev.Connected = append(ev.Connected, n.Block)
	}
	ev.Tip = target
	return ev, nil
}

// view layers pending changes over the UTXO set.
type view struct {
	base  map[string]*UTXO
	added map[string]*UTXO
	spent map[string]*UTXO
}

func (v *view) GetUTXO(op core.OutPoint) *UTXO {
	k := op.Key()
	if _, ok := v.spent[k]; ok {
		return nil
	}
	if u, ok := v.added[k]; ok {
		return u
	}
	return v.base[k]
}

func (c *Chain) connect(n *BlockNode) error {
	b := n.Block
	v := &view{base: c.utxo, added: map[string]*UTXO{}, spent: map[string]*UTXO{}}
	var fees uint64
	for i, tx := range b.Txs {
		txid := tx.TxID(c.p.Suite)
		if i > 0 {
			fee, err := CheckTxInputs(c.p, tx, v, n.Height)
			if err != nil {
				return fmt.Errorf("tx %s: %w", txid, err)
			}
			fees += fee
			for _, in := range tx.Inputs {
				k := in.Prev.Key()
				v.spent[k] = v.GetUTXO(in.Prev)
				delete(v.added, k)
			}
		}
		for j, o := range tx.Outputs {
			op := core.OutPoint{TxID: txid, Index: uint32(j)}
			if c.utxo[op.Key()] != nil {
				return errors.New("transaction overwrites unspent output")
			}
			v.added[op.Key()] = &UTXO{OutPoint: op, Value: o.Value, PolicyHash: o.PolicyHash, Height: n.Height, Coinbase: i == 0}
		}
	}
	cbOut, _ := b.Txs[0].TotalOut()
	if cbOut > c.p.Subsidy(n.Height)+fees {
		return fmt.Errorf("coinbase pays %d, more than subsidy+fees %d", cbOut, c.p.Subsidy(n.Height)+fees)
	}
	var undo []*UTXO
	for k, u := range v.spent {
		if _, inBase := c.utxo[k]; inBase {
			undo = append(undo, u)
			delete(c.utxo, k)
		}
	}
	for k, u := range v.added {
		c.utxo[k] = u
	}
	c.undo[n.Hash.Key()] = undo
	return nil
}

func (c *Chain) disconnect(n *BlockNode) {
	for _, tx := range n.Block.Txs {
		txid := tx.TxID(c.p.Suite)
		for j := range tx.Outputs {
			delete(c.utxo, core.OutPoint{TxID: txid, Index: uint32(j)}.Key())
		}
	}
	for _, u := range c.undo[n.Hash.Key()] {
		c.utxo[u.OutPoint.Key()] = u
	}
	delete(c.undo, n.Hash.Key())
}
