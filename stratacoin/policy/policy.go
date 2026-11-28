// Package policy implements StrataCoin's stacked spending policies.
//
// Bitcoin locks coins to a script that (normally) checks one ECDSA/Schnorr
// signature. StrataCoin locks coins to the hash of a *policy tree* whose
// leaves are public keys of any registered signature scheme and whose inner
// nodes combine them:
//
//	all(a, b, c)            every child must be satisfied  (stacking / AND)
//	thresh(k, a, b, c, ...) at least k children satisfied   (k-of-n)
//	after(h)                satisfied once the chain reaches height h
//
// Stacking keys from schemes with different hardness assumptions under all()
// means an attacker who completely breaks one scheme (say, ECDLP via a quantum
// computer) still cannot forge a spend. thresh() trades some of that depth for
// resilience against losing a key or a scheme being revoked.
package policy

import (
	"errors"
	"fmt"
	"strings"

	"stratacoin/hashing"
	"stratacoin/sigscheme"
)

// Kind is the type of a policy node.
type Kind uint8

const (
	KindKey       Kind = 1
	KindAll       Kind = 2
	KindThreshold Kind = 3
	KindAfter     Kind = 4
)

// Consensus limits on policy shape.
const (
	MaxDepth    = 6
	MaxLeaves   = 24
	MaxChildren = 24
)

// Node is one node of a policy tree.
type Node struct {
	Kind     Kind
	Scheme   sigscheme.ID // KindKey
	PubKey   []byte       // KindKey
	K        int          // KindThreshold
	Children []*Node      // KindAll / KindThreshold
	Height   uint32       // KindAfter
}

// Key returns a key leaf.
func Key(id sigscheme.ID, pub []byte) *Node {
	return &Node{Kind: KindKey, Scheme: id, PubKey: append([]byte(nil), pub...)}
}

// All returns an AND node.
func All(children ...*Node) *Node { return &Node{Kind: KindAll, Children: children} }

// Threshold returns a k-of-n node.
func Threshold(k int, children ...*Node) *Node {
	return &Node{Kind: KindThreshold, K: k, Children: children}
}

// After returns an absolute height lock.
func After(h uint32) *Node { return &Node{Kind: KindAfter, Height: h} }

// Leaves returns the key leaves in depth-first order. A leaf's position in
// this list is its leaf index, which signatures refer to.
func (n *Node) Leaves() []*Node {
	var out []*Node
	var walk func(*Node)
	walk = func(x *Node) {
		if x.Kind == KindKey {
			out = append(out, x)
		}
		for _, c := range x.Children {
			walk(c)
		}
	}
	walk(n)
	return out
}

// Hash is the policy commitment that outputs (addresses) lock to.
func (n *Node) Hash(s *hashing.Suite) hashing.Digest {
	return s.Sum("policy", n.Encode())
}

// String renders the policy in a compact human-readable form.
func (n *Node) String() string {
	switch n.Kind {
	case KindKey:
		pk := fmt.Sprintf("%x", n.PubKey)
		if len(pk) > 12 {
			pk = pk[:12] + "…"
		}
		return fmt.Sprintf("%s:%s", sigscheme.Name(n.Scheme), pk)
	case KindAfter:
		return fmt.Sprintf("after(%d)", n.Height)
	case KindAll, KindThreshold:
		parts := make([]string, len(n.Children))
		for i, c := range n.Children {
			parts[i] = c.String()
		}
		if n.Kind == KindAll {
			return "all(" + strings.Join(parts, ", ") + ")"
		}
		return fmt.Sprintf("thresh(%d, %s)", n.K, strings.Join(parts, ", "))
	}
	return "invalid"
}

// ---------------------------------------------------------------- encoding

// Encode produces the canonical binary encoding.
func (n *Node) Encode() []byte {
	var b []byte
	var enc func(*Node)
	enc = func(x *Node) {
		b = append(b, byte(x.Kind))
		switch x.Kind {
		case KindKey:
			b = append(b, byte(x.Scheme>>8), byte(x.Scheme))
			b = appendLen(b, len(x.PubKey))
			b = append(b, x.PubKey...)
		case KindAfter:
			b = append(b, byte(x.Height>>24), byte(x.Height>>16), byte(x.Height>>8), byte(x.Height))
		case KindAll:
			b = append(b, byte(len(x.Children)))
			for _, c := range x.Children {
				enc(c)
			}
		case KindThreshold:
			b = append(b, byte(x.K), byte(len(x.Children)))
			for _, c := range x.Children {
				enc(c)
			}
		}
	}
	enc(n)
	return b
}

func appendLen(b []byte, n int) []byte { return append(b, byte(n>>16), byte(n>>8), byte(n)) }

// Decode parses and validates a policy. It accepts only canonical encodings,
// so every policy has exactly one hash.
func Decode(b []byte) (*Node, error) {
	d := decoder{b: b}
	n, err := d.node(1)
	if err != nil {
		return nil, err
	}
	if d.p != len(b) {
		return nil, errors.New("policy: trailing bytes")
	}
	if err := n.Validate(); err != nil {
		return nil, err
	}
	return n, nil
}

type decoder struct {
	b []byte
	p int
}

func (d *decoder) take(n int) ([]byte, error) {
	if n < 0 || d.p+n > len(d.b) {
		return nil, errors.New("policy: truncated")
	}
	out := d.b[d.p : d.p+n]
	d.p += n
	return out, nil
}

func (d *decoder) node(depth int) (*Node, error) {
	if depth > MaxDepth {
		return nil, errors.New("policy: too deep")
	}
	t, err := d.take(1)
	if err != nil {
		return nil, err
	}
	n := &Node{Kind: Kind(t[0])}
	switch n.Kind {
	case KindKey:
		h, err := d.take(5)
		if err != nil {
			return nil, err
		}
		n.Scheme = sigscheme.ID(uint16(h[0])<<8 | uint16(h[1]))
		l := int(h[2])<<16 | int(h[3])<<8 | int(h[4])
		pk, err := d.take(l)
		if err != nil {
			return nil, err
		}
		n.PubKey = append([]byte(nil), pk...)
	case KindAfter:
		h, err := d.take(4)
		if err != nil {
			return nil, err
		}
		n.Height = uint32(h[0])<<24 | uint32(h[1])<<16 | uint32(h[2])<<8 | uint32(h[3])
	case KindAll, KindThreshold:
		if n.Kind == KindThreshold {
			k, err := d.take(1)
			if err != nil {
				return nil, err
			}
			n.K = int(k[0])
		}
		c, err := d.take(1)
		if err != nil {
			return nil, err
		}
		for i := 0; i < int(c[0]); i++ {
			child, err := d.node(depth + 1)
			if err != nil {
				return nil, err
			}
			n.Children = append(n.Children, child)
		}
	default:
		return nil, fmt.Errorf("policy: unknown node kind %d", n.Kind)
	}
	return n, nil
}

// Validate checks structural rules: known schemes, correct key sizes,
// sensible thresholds, size limits, and at least one key somewhere.
func (n *Node) Validate() error {
	leaves := 0
	var check func(*Node, int) error
	check = func(x *Node, depth int) error {
		if depth > MaxDepth {
			return errors.New("policy: too deep")
		}
		switch x.Kind {
		case KindKey:
			leaves++
			s, ok := sigscheme.ByID(x.Scheme)
			if !ok {
				return fmt.Errorf("policy: unknown signature scheme %d", x.Scheme)
			}
			if len(x.PubKey) != s.PublicKeySize() {
				return fmt.Errorf("policy: %s public key must be %d bytes", s.Name(), s.PublicKeySize())
			}
		case KindAfter:
		case KindAll, KindThreshold:
			if len(x.Children) == 0 || len(x.Children) > MaxChildren {
				return errors.New("policy: node needs 1..24 children")
			}
			if x.Kind == KindThreshold && (x.K < 1 || x.K > len(x.Children)) {
				return errors.New("policy: threshold k out of range")
			}
			if x.Kind == KindAll && x.K != 0 {
				return errors.New("policy: all() has no k")
			}
			for _, c := range x.Children {
				if err := check(c, depth+1); err != nil {
					return err
				}
			}
		default:
			return fmt.Errorf("policy: unknown node kind %d", x.Kind)
		}
		return nil
	}
	if err := check(n, 1); err != nil {
		return err
	}
	if leaves == 0 {
		return errors.New("policy: must contain at least one key")
	}
	if leaves > MaxLeaves {
		return errors.New("policy: too many keys")
	}
	return nil
}

// ---------------------------------------------------------------- evaluation

// Sig is a signature for the key leaf at index Leaf.
type Sig struct {
	Leaf uint32
	Sig  []byte
}

// Context supplies spend-time information to Verify.
type Context struct {
	// Height of the block the spending transaction is (or would be) in.
	Height uint32
	// Revoked reports whether a scheme has been revoked by consensus at
	// Height. May be nil.
	Revoked func(sigscheme.ID) bool
	// Message returns the bytes the signature for a given leaf must sign.
	Message func(leaf uint32, scheme sigscheme.ID) []byte
}

func (c *Context) revoked(id sigscheme.ID) bool { return c.Revoked != nil && c.Revoked(id) }

type state uint8

const (
	stFalse state = iota
	stTrue
	stAbsent // subtree contained keys and every one of them is revoked
)

// Verify checks that sigs satisfy the policy.
//
// Rules:
//   - signature leaf indexes must be strictly increasing and in range;
//   - every supplied signature for a non-revoked scheme must be valid
//     (no junk signatures);
//   - signatures for revoked schemes are ignored and never counted;
//   - a subtree all of whose keys are revoked is removed; a threshold node
//     with removed children has k capped at the number of remaining children;
//   - if the whole policy is removed the output is unspendable.
func Verify(root *Node, sigs []Sig, ctx *Context) error {
	leaves := root.Leaves()
	valid := make([]bool, len(leaves))
	last := int64(-1)
	for _, s := range sigs {
		if int64(s.Leaf) <= last {
			return errors.New("signatures not in strictly increasing leaf order")
		}
		last = int64(s.Leaf)
		if int(s.Leaf) >= len(leaves) {
			return fmt.Errorf("signature for nonexistent leaf %d", s.Leaf)
		}
		leaf := leaves[s.Leaf]
		if ctx.revoked(leaf.Scheme) {
			continue
		}
		sch, ok := sigscheme.ByID(leaf.Scheme)
		if !ok {
			return fmt.Errorf("unknown scheme %d", leaf.Scheme)
		}
		if !sch.Verify(leaf.PubKey, ctx.Message(s.Leaf, leaf.Scheme), s.Sig) {
			return fmt.Errorf("invalid %s signature for leaf %d", sch.Name(), s.Leaf)
		}
		valid[s.Leaf] = true
	}

	idx := 0
	var eval func(*Node) (st state, hadKeys bool)
	eval = func(n *Node) (state, bool) {
		switch n.Kind {
		case KindKey:
			i := idx
			idx++
			if ctx.revoked(n.Scheme) {
				return stAbsent, true
			}
			if valid[i] {
				return stTrue, true
			}
			return stFalse, true
		case KindAfter:
			if ctx.Height >= n.Height {
				return stTrue, false
			}
			return stFalse, false
		}
		var present, trues int
		hadKeys, liveKeys := false, false
		for _, c := range n.Children {
			st, hk := eval(c)
			hadKeys = hadKeys || hk
			if st == stAbsent {
				continue
			}
			if hk {
				liveKeys = true
			}
			present++
			if st == stTrue {
				trues++
			}
		}
		if hadKeys && !liveKeys {
			return stAbsent, true
		}
		need := present
		if n.Kind == KindThreshold {
			need = min(n.K, present)
		}
		if trues >= need {
			return stTrue, hadKeys
		}
		return stFalse, hadKeys
	}
	switch st, _ := eval(root); st {
	case stTrue:
		return nil
	case stAbsent:
		return errors.New("every scheme in this policy has been revoked; output is frozen")
	default:
		return errors.New("policy not satisfied")
	}
}
