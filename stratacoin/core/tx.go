package core

import (
	"encoding/hex"
	"fmt"
	"math"

	"stratacoin/hashing"
	"stratacoin/policy"
	"stratacoin/sigscheme"
)

// Units: 1 STRAT = 100,000,000 grains.
const (
	Coin     = 100_000_000
	MaxMoney = 21_000_000 * Coin
)

// OutPoint references an output of a previous transaction.
type OutPoint struct {
	TxID  hashing.Digest
	Index uint32
}

// Key returns a value usable as a map key.
func (o OutPoint) Key() string { return fmt.Sprintf("%s:%d", o.TxID.Key(), o.Index) }

func (o OutPoint) String() string { return fmt.Sprintf("%s:%d", o.TxID, o.Index) }

// IsNull reports whether this is the coinbase null outpoint.
func (o OutPoint) IsNull() bool { return o.Index == math.MaxUint32 && o.TxID.IsZero() }

// TxIn spends an outpoint.
type TxIn struct {
	Prev     OutPoint
	Sequence uint32
}

// TxOut locks Value to the policy whose hash is PolicyHash.
type TxOut struct {
	Value      uint64
	PolicyHash hashing.Digest
}

// Witness reveals the spent output's policy and carries its signatures.
// For a coinbase input, Policy holds arbitrary coinbase data (which must
// begin with the 4-byte block height) and Sigs is empty.
type Witness struct {
	Policy []byte
	Sigs   []policy.Sig
}

// Tx is a StrataCoin transaction. Witnesses are segregated: the txid commits
// only to the base data, so signatures cannot malleate it.
type Tx struct {
	Version   uint32
	Inputs    []TxIn
	Outputs   []TxOut
	LockTime  uint32
	Witnesses []Witness
}

const maxElems = 100_000

func (tx *Tx) encodeBase(w *Writer) {
	w.U32(tx.Version)
	w.VarInt(uint64(len(tx.Inputs)))
	for _, in := range tx.Inputs {
		w.VarBytes(in.Prev.TxID)
		w.U32(in.Prev.Index)
		w.U32(in.Sequence)
	}
	w.VarInt(uint64(len(tx.Outputs)))
	for _, out := range tx.Outputs {
		w.U64(out.Value)
		w.VarBytes(out.PolicyHash)
	}
	w.U32(tx.LockTime)
}

func (tx *Tx) encodeWitnesses(w *Writer) {
	w.VarInt(uint64(len(tx.Witnesses)))
	for _, wt := range tx.Witnesses {
		w.VarBytes(wt.Policy)
		w.VarInt(uint64(len(wt.Sigs)))
		for _, s := range wt.Sigs {
			w.VarInt(uint64(s.Leaf))
			w.VarBytes(s.Sig)
		}
	}
}

// BaseBytes is the encoding without witnesses (what the txid commits to).
func (tx *Tx) BaseBytes() []byte {
	var w Writer
	tx.encodeBase(&w)
	return w.Bytes()
}

// Bytes is the full encoding including witnesses.
func (tx *Tx) Bytes() []byte {
	var w Writer
	tx.Encode(&w)
	return w.Bytes()
}

// Encode writes the full encoding.
func (tx *Tx) Encode(w *Writer) {
	tx.encodeBase(w)
	tx.encodeWitnesses(w)
}

// DecodeTxFrom reads a transaction from r.
func DecodeTxFrom(r *Reader) *Tx {
	tx := &Tx{Version: r.U32()}
	n := r.Count(maxElems)
	for i := 0; i < n && r.Err == nil; i++ {
		tx.Inputs = append(tx.Inputs, TxIn{Prev: OutPoint{TxID: r.VarBytes(), Index: r.U32()}, Sequence: r.U32()})
	}
	n = r.Count(maxElems)
	for i := 0; i < n && r.Err == nil; i++ {
		tx.Outputs = append(tx.Outputs, TxOut{Value: r.U64(), PolicyHash: r.VarBytes()})
	}
	tx.LockTime = r.U32()
	n = r.Count(maxElems)
	for i := 0; i < n && r.Err == nil; i++ {
		wt := Witness{Policy: r.VarBytes()}
		m := r.Count(policy.MaxLeaves)
		for j := 0; j < m && r.Err == nil; j++ {
			leaf := r.VarInt()
			if leaf > math.MaxUint32 {
				r.Err = fmt.Errorf("leaf index overflow")
			}
			wt.Sigs = append(wt.Sigs, policy.Sig{Leaf: uint32(leaf), Sig: r.VarBytes()})
		}
		tx.Witnesses = append(tx.Witnesses, wt)
	}
	return tx
}

// DecodeTx parses a complete transaction.
func DecodeTx(b []byte) (*Tx, error) {
	r := NewReader(b)
	tx := DecodeTxFrom(r)
	if err := r.Done(); err != nil {
		return nil, err
	}
	return tx, nil
}

// TxID commits to the transaction without witnesses, so signatures cannot
// malleate it. A coinbase has no signatures and carries its block height in
// its witness data, so its txid commits to the full encoding (keeping
// coinbase txids unique, as BIP34 does for Bitcoin).
func (tx *Tx) TxID(s *hashing.Suite) hashing.Digest {
	if tx.IsCoinbase() {
		return s.Sum("txid", tx.Bytes())
	}
	return s.Sum("txid", tx.BaseBytes())
}

// WTxID commits to the full transaction including witnesses.
func (tx *Tx) WTxID(s *hashing.Suite) hashing.Digest { return s.Sum("wtxid", tx.Bytes()) }

// Size is the full serialized size in bytes.
func (tx *Tx) Size() int { return len(tx.Bytes()) }

// Hex returns the hex encoding of the full transaction.
func (tx *Tx) Hex() string { return hex.EncodeToString(tx.Bytes()) }

// IsCoinbase reports whether tx is a coinbase transaction.
func (tx *Tx) IsCoinbase() bool { return len(tx.Inputs) == 1 && tx.Inputs[0].Prev.IsNull() }

// TotalOut sums output values, reporting overflow beyond MaxMoney.
func (tx *Tx) TotalOut() (uint64, error) {
	var sum uint64
	for _, o := range tx.Outputs {
		if o.Value > MaxMoney {
			return 0, fmt.Errorf("output value too large")
		}
		sum += o.Value
		if sum > MaxMoney {
			return 0, fmt.Errorf("total output too large")
		}
	}
	return sum, nil
}

// SigHash is the digest every signature on input idx ultimately commits to:
// the chain id, the whole transaction body (all inputs and outputs), the
// input index, the value being spent and the policy being satisfied.
func SigHash(s *hashing.Suite, chainID string, tx *Tx, idx int, spentValue uint64, policyHash hashing.Digest) hashing.Digest {
	var w Writer
	w.VarBytes([]byte(chainID))
	w.VarBytes(tx.BaseBytes())
	w.U32(uint32(idx))
	w.U64(spentValue)
	w.VarBytes(policyHash)
	return s.Sum("sighash", w.Bytes())
}

// LeafMessage binds a sighash to one leaf of the policy and to that leaf's
// scheme, so a signature can never be lifted onto a different leaf, moved
// between schemes, or replayed on another input.
func LeafMessage(s *hashing.Suite, sighash hashing.Digest, leaf uint32, scheme sigscheme.ID) []byte {
	var w Writer
	w.U16(uint16(scheme))
	w.U32(leaf)
	w.Raw(sighash)
	return s.Sum("leaf", w.Bytes())
}
