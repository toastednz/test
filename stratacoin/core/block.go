package core

import (
	"encoding/hex"

	"stratacoin/hashing"
)

// Header is a block header.
type Header struct {
	Version     uint32
	Prev        hashing.Digest
	MerkleRoot  hashing.Digest // over txids
	WitnessRoot hashing.Digest // over wtxids
	Time        int64
	Bits        uint32
	Nonce       uint64
}

// Bytes is the canonical header encoding.
func (h *Header) Bytes() []byte {
	var w Writer
	h.Encode(&w)
	return w.Bytes()
}

func (h *Header) Encode(w *Writer) {
	w.U32(h.Version)
	w.VarBytes(h.Prev)
	w.VarBytes(h.MerkleRoot)
	w.VarBytes(h.WitnessRoot)
	w.U64(uint64(h.Time))
	w.U32(h.Bits)
	w.U64(h.Nonce)
}

func decodeHeader(r *Reader) Header {
	return Header{
		Version:     r.U32(),
		Prev:        r.VarBytes(),
		MerkleRoot:  r.VarBytes(),
		WitnessRoot: r.VarBytes(),
		Time:        int64(r.U64()),
		Bits:        r.U32(),
		Nonce:       r.U64(),
	}
}

// Hash is the block id: the concatenation-combined digest of the header.
func (h *Header) Hash(s *hashing.Suite) hashing.Digest { return s.Sum("block", h.Bytes()) }

// PoWHash is the XOR-combined digest checked against the target.
func (h *Header) PoWHash(s *hashing.Suite) [hashing.OutputSize]byte { return s.Mix("pow", h.Bytes()) }

// Block is a header plus transactions.
type Block struct {
	Header Header
	Txs    []*Tx
}

// Bytes is the full block encoding.
func (b *Block) Bytes() []byte {
	var w Writer
	b.Header.Encode(&w)
	w.VarInt(uint64(len(b.Txs)))
	for _, tx := range b.Txs {
		tx.Encode(&w)
	}
	return w.Bytes()
}

func (b *Block) Hex() string { return hex.EncodeToString(b.Bytes()) }

// DecodeBlock parses a full block.
func DecodeBlock(data []byte) (*Block, error) {
	r := NewReader(data)
	b := &Block{Header: decodeHeader(r)}
	n := r.Count(maxElems)
	for i := 0; i < n && r.Err == nil; i++ {
		b.Txs = append(b.Txs, DecodeTxFrom(r))
	}
	if err := r.Done(); err != nil {
		return nil, err
	}
	return b, nil
}

// Roots computes the txid and wtxid merkle roots.
func (b *Block) Roots(s *hashing.Suite) (txRoot, witRoot hashing.Digest) {
	ids := make([]hashing.Digest, len(b.Txs))
	wids := make([]hashing.Digest, len(b.Txs))
	for i, tx := range b.Txs {
		ids[i] = tx.TxID(s)
		wids[i] = tx.WTxID(s)
	}
	return MerkleRoot(s, ids), MerkleRoot(s, wids)
}

// MerkleRoot computes a domain-separated merkle root. Leaves and inner nodes
// use different domains and an odd node is promoted rather than duplicated,
// which avoids Bitcoin's CVE-2012-2459 duplicate-transaction ambiguity. The
// leaf count is committed at the root.
func MerkleRoot(s *hashing.Suite, leaves []hashing.Digest) hashing.Digest {
	level := make([]hashing.Digest, len(leaves))
	for i, l := range leaves {
		level[i] = s.Sum("merkle-leaf", l)
	}
	for len(level) > 1 {
		var next []hashing.Digest
		for i := 0; i < len(level); i += 2 {
			if i+1 == len(level) {
				next = append(next, level[i])
				continue
			}
			next = append(next, s.Sum("merkle-node", level[i], level[i+1]))
		}
		level = next
	}
	var w Writer
	w.U32(uint32(len(leaves)))
	if len(level) == 1 {
		w.Raw(level[0])
	}
	return s.Sum("merkle-root", w.Bytes())
}
