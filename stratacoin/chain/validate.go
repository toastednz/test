package chain

import (
	"encoding/binary"
	"errors"
	"fmt"

	"stratacoin/core"
	"stratacoin/hashing"
	"stratacoin/policy"
	"stratacoin/sigscheme"
)

// UTXO is an unspent output.
type UTXO struct {
	OutPoint   core.OutPoint
	Value      uint64
	PolicyHash hashing.Digest
	Height     uint32
	Coinbase   bool
}

// UTXOView resolves outpoints to unspent outputs.
type UTXOView interface {
	GetUTXO(op core.OutPoint) *UTXO
}

// CheckTxSanity performs context-free transaction checks.
func CheckTxSanity(p *Params, tx *core.Tx) error {
	if len(tx.Inputs) == 0 || len(tx.Outputs) == 0 {
		return errors.New("transaction needs inputs and outputs")
	}
	if len(tx.Witnesses) != len(tx.Inputs) {
		return errors.New("witness count must equal input count")
	}
	if tx.Size() > p.MaxTxSize {
		return errors.New("transaction too large")
	}
	if _, err := tx.TotalOut(); err != nil {
		return err
	}
	ds := p.Suite.Size()
	for _, o := range tx.Outputs {
		if len(o.PolicyHash) != ds {
			return errors.New("output policy hash has wrong length")
		}
	}
	seen := map[string]bool{}
	for _, in := range tx.Inputs {
		if len(in.Prev.TxID) != ds {
			return errors.New("input txid has wrong length")
		}
		if seen[in.Prev.Key()] {
			return errors.New("duplicate input")
		}
		seen[in.Prev.Key()] = true
	}
	if tx.IsCoinbase() {
		w := tx.Witnesses[0]
		if len(w.Sigs) != 0 || len(w.Policy) < 4 || len(w.Policy) > 100 {
			return errors.New("bad coinbase data")
		}
	} else {
		for _, in := range tx.Inputs {
			if in.Prev.IsNull() {
				return errors.New("null input in non-coinbase transaction")
			}
		}
	}
	return nil
}

// CheckTxInputs validates a non-coinbase transaction's inputs against a view
// for inclusion at the given height and returns its fee. This is where the
// stacked signature policies are enforced.
func CheckTxInputs(p *Params, tx *core.Tx, view UTXOView, height uint32) (uint64, error) {
	if tx.LockTime != 0 && height < tx.LockTime {
		return 0, fmt.Errorf("transaction locked until height %d", tx.LockTime)
	}
	var in uint64
	revoked := p.RevokedAt(height)
	for i, txin := range tx.Inputs {
		u := view.GetUTXO(txin.Prev)
		if u == nil {
			return 0, fmt.Errorf("input %d: missing or spent output %s", i, txin.Prev)
		}
		if u.Coinbase && height-u.Height < p.CoinbaseMaturity {
			return 0, fmt.Errorf("input %d: immature coinbase", i)
		}
		w := tx.Witnesses[i]
		pol, err := policy.Decode(w.Policy)
		if err != nil {
			return 0, fmt.Errorf("input %d: %w", i, err)
		}
		ph := pol.Hash(p.Suite)
		if !ph.Equal(u.PolicyHash) {
			return 0, fmt.Errorf("input %d: revealed policy does not match output commitment", i)
		}
		sighash := core.SigHash(p.Suite, p.ChainID, tx, i, u.Value, ph)
		ctx := &policy.Context{
			Height:  height,
			Revoked: revoked,
			Message: func(leaf uint32, s sigscheme.ID) []byte {
				return core.LeafMessage(p.Suite, sighash, leaf, s)
			},
		}
		if err := policy.Verify(pol, w.Sigs, ctx); err != nil {
			return 0, fmt.Errorf("input %d: %w", i, err)
		}
		in += u.Value
		if in > core.MaxMoney {
			return 0, errors.New("input value overflow")
		}
	}
	out, err := tx.TotalOut()
	if err != nil {
		return 0, err
	}
	if out > in {
		return 0, fmt.Errorf("outputs (%d) exceed inputs (%d)", out, in)
	}
	return in - out, nil
}

// CheckBlockSanity performs context-free block checks, including PoW.
func CheckBlockSanity(p *Params, b *core.Block) error {
	if err := CheckPoW(p, &b.Header); err != nil {
		return err
	}
	return checkBlockBody(p, b)
}

func checkBlockBody(p *Params, b *core.Block) error {
	if len(b.Txs) == 0 {
		return errors.New("block has no transactions")
	}
	if len(b.Bytes()) > p.MaxBlockSize {
		return errors.New("block too large")
	}
	if !b.Txs[0].IsCoinbase() {
		return errors.New("first transaction must be coinbase")
	}
	seen := map[string]bool{}
	spent := map[string]bool{}
	for i, tx := range b.Txs {
		if i > 0 && tx.IsCoinbase() {
			return errors.New("multiple coinbase transactions")
		}
		if err := CheckTxSanity(p, tx); err != nil {
			return fmt.Errorf("tx %d: %w", i, err)
		}
		id := tx.TxID(p.Suite).Key()
		if seen[id] {
			return errors.New("duplicate transaction")
		}
		seen[id] = true
		if i > 0 {
			for _, in := range tx.Inputs {
				if spent[in.Prev.Key()] {
					return errors.New("double spend within block")
				}
				spent[in.Prev.Key()] = true
			}
		}
	}
	mr, wr := b.Roots(p.Suite)
	if !mr.Equal(b.Header.MerkleRoot) {
		return errors.New("bad merkle root")
	}
	if !wr.Equal(b.Header.WitnessRoot) {
		return errors.New("bad witness root")
	}
	return nil
}

// CoinbaseHeight extracts the height committed in coinbase data.
func CoinbaseHeight(tx *core.Tx) uint32 {
	return binary.BigEndian.Uint32(tx.Witnesses[0].Policy[:4])
}
