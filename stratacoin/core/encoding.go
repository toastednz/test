// Package core defines StrataCoin's transactions, blocks and their canonical
// binary encodings.
package core

import (
	"encoding/binary"
	"errors"
)

// MaxVarBytes bounds any single length-prefixed field.
const MaxVarBytes = 32 << 20

// Writer builds canonical encodings.
type Writer struct{ b []byte }

func (w *Writer) Bytes() []byte     { return w.b }
func (w *Writer) U8(v uint8)        { w.b = append(w.b, v) }
func (w *Writer) U16(v uint16)      { w.b = binary.BigEndian.AppendUint16(w.b, v) }
func (w *Writer) U32(v uint32)      { w.b = binary.BigEndian.AppendUint32(w.b, v) }
func (w *Writer) U64(v uint64)      { w.b = binary.BigEndian.AppendUint64(w.b, v) }
func (w *Writer) VarInt(v uint64)   { w.b = binary.AppendUvarint(w.b, v) }
func (w *Writer) Raw(p []byte)      { w.b = append(w.b, p...) }
func (w *Writer) VarBytes(p []byte) { w.VarInt(uint64(len(p))); w.Raw(p) }

// Reader parses canonical encodings. The first error sticks.
type Reader struct {
	b   []byte
	p   int
	Err error
}

func NewReader(b []byte) *Reader { return &Reader{b: b} }

var errTruncated = errors.New("encoding: truncated input")

func (r *Reader) take(n int) []byte {
	if r.Err != nil {
		return nil
	}
	if n < 0 || r.p+n > len(r.b) {
		r.Err = errTruncated
		return nil
	}
	out := r.b[r.p : r.p+n]
	r.p += n
	return out
}

func (r *Reader) U8() uint8 {
	if b := r.take(1); b != nil {
		return b[0]
	}
	return 0
}
func (r *Reader) U16() uint16 {
	if b := r.take(2); b != nil {
		return binary.BigEndian.Uint16(b)
	}
	return 0
}
func (r *Reader) U32() uint32 {
	if b := r.take(4); b != nil {
		return binary.BigEndian.Uint32(b)
	}
	return 0
}
func (r *Reader) U64() uint64 {
	if b := r.take(8); b != nil {
		return binary.BigEndian.Uint64(b)
	}
	return 0
}

// VarInt reads a minimally-encoded unsigned varint.
func (r *Reader) VarInt() uint64 {
	if r.Err != nil {
		return 0
	}
	v, n := binary.Uvarint(r.b[r.p:])
	if n <= 0 {
		r.Err = errors.New("encoding: bad varint")
		return 0
	}
	if len(binary.AppendUvarint(nil, v)) != n {
		r.Err = errors.New("encoding: non-minimal varint")
		return 0
	}
	r.p += n
	return v
}

// Count reads a varint used as an element count, bounded by max.
func (r *Reader) Count(max int) int {
	v := r.VarInt()
	if r.Err == nil && v > uint64(max) {
		r.Err = errors.New("encoding: count too large")
		return 0
	}
	return int(v)
}

func (r *Reader) VarBytes() []byte {
	n := r.VarInt()
	if r.Err == nil && n > MaxVarBytes {
		r.Err = errors.New("encoding: field too large")
		return nil
	}
	b := r.take(int(n))
	if b == nil {
		return nil
	}
	return append([]byte(nil), b...)
}

// Done returns an error if decoding failed or bytes remain.
func (r *Reader) Done() error {
	if r.Err != nil {
		return r.Err
	}
	if r.p != len(r.b) {
		return errors.New("encoding: trailing bytes")
	}
	return nil
}
