// Package wallet manages StrataCoin keys, stacked spending policies, and
// transaction construction and signing.
package wallet

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"stratacoin/chain"
	"stratacoin/core"
	"stratacoin/hashing"
	"stratacoin/policy"
	"stratacoin/sigscheme"
)

// HexBytes marshals as a hex string in JSON.
type HexBytes []byte

func (h HexBytes) MarshalJSON() ([]byte, error) { return json.Marshal(hex.EncodeToString(h)) }
func (h *HexBytes) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	d, err := hex.DecodeString(s)
	*h = d
	return err
}

// Key is one keypair of one scheme.
type Key struct {
	Scheme sigscheme.ID `json:"scheme"`
	Name   string       `json:"scheme_name"`
	Pub    HexBytes     `json:"pub"`
	Priv   HexBytes     `json:"priv"`
}

// Account is a set of keys plus the policy that stacks them.
type Account struct {
	Name    string   `json:"name"`
	Profile string   `json:"profile"`
	Policy  HexBytes `json:"policy"`
	Keys    []Key    `json:"keys"`
}

// Wallet is a collection of accounts on one network.
type Wallet struct {
	Network  string     `json:"network"`
	Accounts []*Account `json:"accounts"`
}

// Profile is a named recipe for a stacked policy.
type Profile struct {
	Name        string
	Schemes     []sigscheme.ID
	Threshold   int // 0 means all()
	Description string
}

// Profiles are the built-in policy recipes.
var Profiles = []Profile{
	{"classic", []sigscheme.ID{sigscheme.Secp256k1ECDSA}, 0,
		"single secp256k1 key, like Bitcoin (no stacking)"},
	{"hybrid", []sigscheme.ID{sigscheme.Secp256k1ECDSA, sigscheme.MLDSA65}, 0,
		"secp256k1 AND ML-DSA-65: elliptic-curve + lattice"},
	{"fortress", []sigscheme.ID{sigscheme.Secp256k1ECDSA, sigscheme.MLDSA65, sigscheme.SLHDSASHA2_128s}, 0,
		"secp256k1 AND ML-DSA-65 AND SLH-DSA-SHA2-128s: three unrelated maths families (default)"},
	{"quantum", []sigscheme.ID{sigscheme.MLDSA87, sigscheme.SLHDSASHAKE_128s}, 0,
		"ML-DSA-87 AND SLH-DSA-SHAKE-128s: post-quantum only, lattice + hash"},
	{"resilient", []sigscheme.ID{sigscheme.Secp256k1ECDSA, sigscheme.MLDSA65, sigscheme.SLHDSASHA2_128s}, 2,
		"2-of-3 across EC/lattice/hash: survives one broken or revoked scheme, attacker must break two"},
	{"paranoid", []sigscheme.ID{sigscheme.Secp256k1ECDSA, sigscheme.Ed448, sigscheme.ECDSAP384, sigscheme.MLDSA87,
		sigscheme.SLHDSASHA2_128s, sigscheme.SLHDSASHAKE_128s}, 0,
		"six schemes over six independent assumptions, all required"},
}

// ProfileByName finds a built-in profile.
func ProfileByName(name string) (Profile, bool) {
	for _, p := range Profiles {
		if strings.EqualFold(p.Name, name) {
			return p, true
		}
	}
	return Profile{}, false
}

// NewAccount generates fresh keys for each scheme and stacks them.
func NewAccount(name, profile string, schemes []sigscheme.ID, threshold int) (*Account, error) {
	if len(schemes) == 0 {
		return nil, errors.New("need at least one scheme")
	}
	a := &Account{Name: name, Profile: profile}
	var leaves []*policy.Node
	for _, id := range schemes {
		s, ok := sigscheme.ByID(id)
		if !ok {
			return nil, fmt.Errorf("unknown scheme %d", id)
		}
		pub, priv, err := s.GenerateKey()
		if err != nil {
			return nil, err
		}
		a.Keys = append(a.Keys, Key{Scheme: id, Name: s.Name(), Pub: pub, Priv: priv})
		leaves = append(leaves, policy.Key(id, pub))
	}
	var root *policy.Node
	switch {
	case len(leaves) == 1:
		root = leaves[0]
	case threshold == 0 || threshold == len(leaves):
		root = policy.All(leaves...)
	default:
		root = policy.Threshold(threshold, leaves...)
	}
	if err := root.Validate(); err != nil {
		return nil, err
	}
	a.Policy = root.Encode()
	return a, nil
}

// PolicyNode decodes the account's policy.
func (a *Account) PolicyNode() (*policy.Node, error) { return policy.Decode(a.Policy) }

// PolicyHash is what outputs paying this account lock to.
func (a *Account) PolicyHash(p *chain.Params) hashing.Digest {
	return p.Suite.Sum("policy", a.Policy)
}

// Address is the account's receiving address.
func (a *Account) Address(p *chain.Params) string { return p.EncodeAddress(a.PolicyHash(p)) }

func (a *Account) privFor(id sigscheme.ID, pub []byte) []byte {
	for _, k := range a.Keys {
		if k.Scheme == id && string(k.Pub) == string(pub) {
			return k.Priv
		}
	}
	return nil
}

// Account finds an account by name.
func (w *Wallet) Account(name string) *Account {
	for _, a := range w.Accounts {
		if a.Name == name {
			return a
		}
	}
	return nil
}

// ------------------------------------------------------------------ signing

type sat struct {
	leaves  []uint32
	ok      bool
	absent  bool
	hadKeys bool
	cost    int
}

// chooseLeaves picks the cheapest set of leaves (by signature bytes) that the
// holder of `has` can sign to satisfy the policy at height, mirroring the
// revocation rules in policy.Verify.
func chooseLeaves(root *policy.Node, has func(*policy.Node) bool, height uint32, revoked func(sigscheme.ID) bool) ([]uint32, error) {
	idx := uint32(0)
	var walk func(*policy.Node) sat
	walk = func(n *policy.Node) sat {
		switch n.Kind {
		case policy.KindKey:
			i := idx
			idx++
			if revoked(n.Scheme) {
				return sat{absent: true, hadKeys: true}
			}
			if !has(n) {
				return sat{hadKeys: true}
			}
			s, _ := sigscheme.ByID(n.Scheme)
			return sat{leaves: []uint32{i}, ok: true, hadKeys: true, cost: s.MaxSignatureSize()}
		case policy.KindAfter:
			return sat{ok: height >= n.Height}
		}
		var kids []sat
		hadKeys, live := false, false
		for _, c := range n.Children {
			s := walk(c)
			hadKeys = hadKeys || s.hadKeys
			if s.absent {
				continue
			}
			live = live || s.hadKeys
			kids = append(kids, s)
		}
		if hadKeys && !live {
			return sat{absent: true, hadKeys: true}
		}
		need := len(kids)
		if n.Kind == policy.KindThreshold {
			need = min(n.K, len(kids))
		}
		var okKids []sat
		for _, k := range kids {
			if k.ok {
				okKids = append(okKids, k)
			}
		}
		if len(okKids) < need {
			return sat{hadKeys: hadKeys}
		}
		sort.SliceStable(okKids, func(i, j int) bool { return okKids[i].cost < okKids[j].cost })
		out := sat{ok: true, hadKeys: hadKeys}
		for _, k := range okKids[:need] {
			out.leaves = append(out.leaves, k.leaves...)
			out.cost += k.cost
		}
		return out
	}
	r := walk(root)
	if r.absent {
		return nil, errors.New("all schemes in this policy are revoked; coins are frozen")
	}
	if !r.ok {
		return nil, errors.New("wallet does not hold enough keys to satisfy this policy")
	}
	sort.Slice(r.leaves, func(i, j int) bool { return r.leaves[i] < r.leaves[j] })
	return r.leaves, nil
}

// SignInput fills in the witness for input idx, which spends u, using a's keys.
// If dummy is true, placeholder signatures of maximum size are used (for fee
// estimation).
func (a *Account) SignInput(p *chain.Params, tx *core.Tx, idx int, u *chain.UTXO, height uint32, dummy bool) error {
	root, err := a.PolicyNode()
	if err != nil {
		return err
	}
	ph := root.Hash(p.Suite)
	if !ph.Equal(u.PolicyHash) {
		return errors.New("output is not locked to this account")
	}
	leaves := root.Leaves()
	chosen, err := chooseLeaves(root, func(n *policy.Node) bool { return a.privFor(n.Scheme, n.PubKey) != nil },
		height, p.RevokedAt(height))
	if err != nil {
		return err
	}
	sighash := core.SigHash(p.Suite, p.ChainID, tx, idx, u.Value, ph)
	w := core.Witness{Policy: a.Policy}
	for _, li := range chosen {
		l := leaves[li]
		s, _ := sigscheme.ByID(l.Scheme)
		var sig []byte
		if dummy {
			sig = make([]byte, s.MaxSignatureSize())
		} else {
			sig, err = s.Sign(a.privFor(l.Scheme, l.PubKey), core.LeafMessage(p.Suite, sighash, li, l.Scheme))
			if err != nil {
				return fmt.Errorf("%s: %w", s.Name(), err)
			}
		}
		w.Sigs = append(w.Sigs, policy.Sig{Leaf: li, Sig: sig})
	}
	for len(tx.Witnesses) <= idx {
		tx.Witnesses = append(tx.Witnesses, core.Witness{})
	}
	tx.Witnesses[idx] = w
	return nil
}

// BuildSend creates and signs a transaction paying amount to `to` from the
// given spendable outputs, returning change to the account.
func (a *Account) BuildSend(p *chain.Params, utxos []*chain.UTXO, to hashing.Digest, amount, feeRate uint64, height uint32) (*core.Tx, uint64, error) {
	if amount == 0 {
		return nil, 0, errors.New("amount must be positive")
	}
	sort.Slice(utxos, func(i, j int) bool { return utxos[i].Value > utxos[j].Value })
	change := a.PolicyHash(p)
	var fee uint64
	for attempt := 0; attempt < 4; attempt++ {
		var sel []*chain.UTXO
		var total uint64
		for _, u := range utxos {
			if total >= amount+fee {
				break
			}
			sel = append(sel, u)
			total += u.Value
		}
		if total < amount+fee {
			return nil, 0, fmt.Errorf("insufficient funds: have %d, need %d", total, amount+fee)
		}
		tx := &core.Tx{Version: 1}
		for _, u := range sel {
			tx.Inputs = append(tx.Inputs, core.TxIn{Prev: u.OutPoint, Sequence: 0xffffffff})
		}
		tx.Outputs = []core.TxOut{{Value: amount, PolicyHash: to}}
		if total > amount+fee {
			tx.Outputs = append(tx.Outputs, core.TxOut{Value: total - amount - fee, PolicyHash: change})
		}
		for i, u := range sel {
			if err := a.SignInput(p, tx, i, u, height, true); err != nil {
				return nil, 0, err
			}
		}
		need := uint64(tx.Size()+64) * feeRate // +64 slack for a change output
		if need > fee {
			fee = need
			continue
		}
		for i, u := range sel {
			if err := a.SignInput(p, tx, i, u, height, false); err != nil {
				return nil, 0, err
			}
		}
		return tx, fee, nil
	}
	return nil, 0, errors.New("fee estimation did not converge")
}
