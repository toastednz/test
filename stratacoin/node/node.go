// Package node runs a StrataCoin full node: it persists blocks, serves a
// JSON HTTP API, gossips blocks and transactions to peers, syncs from them,
// and optionally mines.
package node

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"stratacoin/chain"
	"stratacoin/core"
	"stratacoin/hashing"
	"stratacoin/policy"
	"stratacoin/sigscheme"
)

// Node is a running full node.
type Node struct {
	P       *chain.Params
	Chain   *chain.Chain
	Mempool *chain.Mempool
	Log     *log.Logger

	store  *FileStore
	client *http.Client

	pmu   sync.Mutex
	peers map[string]bool
	self  string

	syncNow chan struct{}
}

// Config configures a node.
type Config struct {
	Params  *chain.Params
	DataDir string // empty for in-memory
	Peers   []string
	SelfURL string // our advertised URL, so peers can talk back
	Logger  *log.Logger
}

// New creates a node, replaying any stored blocks.
func New(cfg Config) (*Node, error) {
	n := &Node{
		P: cfg.Params, Log: cfg.Logger, peers: map[string]bool{}, self: cfg.SelfURL,
		client:  &http.Client{Timeout: 30 * time.Second},
		syncNow: make(chan struct{}, 1),
	}
	if n.Log == nil {
		n.Log = log.Default()
	}
	var blocks []*core.Block
	if cfg.DataDir != "" {
		st, err := OpenFileStore(filepath.Join(cfg.DataDir, "blocks.dat"))
		if err != nil {
			return nil, err
		}
		blocks, err = st.ReadAll()
		if err != nil {
			return nil, err
		}
		n.store = st
	}
	n.Chain = chain.New(cfg.Params, nil)
	for _, b := range blocks {
		_ = n.Chain.ProcessBlock(b)
	}
	if n.store != nil {
		n.Chain = rebindStore(n.Chain, n.store)
	}
	n.Mempool = chain.NewMempool(n.Chain)
	n.Chain.Subscribe(n.onTip)
	for _, p := range cfg.Peers {
		n.AddPeer(p)
	}
	n.Log.Printf("network=%s suite=%s height=%d tip=%s", n.P.Name, n.P.Suite, n.Chain.Height(), short(n.Chain.Tip().Hash))
	return n, nil
}

// rebindStore attaches the store after replay, so replayed blocks are not
// re-appended.
func rebindStore(c *chain.Chain, s chain.Store) *chain.Chain {
	c.SetStore(s)
	return c
}

func short(d hashing.Digest) string {
	s := d.String()
	if len(s) > 16 {
		return s[:16]
	}
	return s
}

// AddPeer registers a peer base URL. New peers are told about us so the
// connection is bidirectional, and a sync is triggered.
func (n *Node) AddPeer(url string) {
	url = strings.TrimRight(url, "/")
	if url == "" || url == n.self {
		return
	}
	n.pmu.Lock()
	known := n.peers[url]
	n.peers[url] = true
	n.pmu.Unlock()
	if known {
		return
	}
	n.requestSync()
	if n.self != "" {
		go func() {
			var out map[string]any
			_ = n.postJSON(url+"/api/peers", map[string]string{"url": n.self}, &out)
		}()
	}
}

// Peers lists known peers.
func (n *Node) Peers() []string {
	n.pmu.Lock()
	defer n.pmu.Unlock()
	var out []string
	for p := range n.peers {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func (n *Node) onTip(ev chain.TipEvent) {
	if ev.Tip == nil {
		return
	}
	if len(ev.Disconnected) > 0 {
		n.Log.Printf("REORG: disconnected %d, connected %d", len(ev.Disconnected), len(ev.Connected))
	}
	for _, b := range ev.Connected {
		n.Log.Printf("tip height=%d hash=%s txs=%d", n.Chain.Lookup(b.Header.Hash(n.P.Suite)).Height, short(b.Header.Hash(n.P.Suite)), len(b.Txs))
	}
	for _, b := range ev.Connected {
		go n.broadcast("/api/block", map[string]string{"hex": b.Hex()})
	}
}

func (n *Node) broadcast(path string, body any) {
	data, _ := json.Marshal(body)
	for _, p := range n.Peers() {
		req, _ := http.NewRequest(http.MethodPost, p+path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if n.self != "" {
			req.Header.Set("X-Strata-Peer", n.self)
		}
		resp, err := n.client.Do(req)
		if err == nil {
			resp.Body.Close()
		}
	}
}

// SubmitBlock processes a block from any source.
func (n *Node) SubmitBlock(b *core.Block) error {
	err := n.Chain.ProcessBlock(b)
	if errors.Is(err, chain.ErrOrphan) {
		n.requestSync()
	}
	return err
}

// SubmitTx adds a transaction to the mempool and relays it.
func (n *Node) SubmitTx(tx *core.Tx) (string, error) {
	id, err := n.Mempool.Accept(tx)
	if err != nil {
		return id, err
	}
	n.Log.Printf("mempool accepted tx %s (%d bytes, %d inputs)", id[:16], tx.Size(), len(tx.Inputs))
	go n.broadcast("/api/tx", map[string]string{"hex": tx.Hex()})
	return id, nil
}

func (n *Node) requestSync() {
	select {
	case n.syncNow <- struct{}{}:
	default:
	}
}

// ---------------------------------------------------------------- sync

// RunSync periodically pulls blocks from peers with more work.
func (n *Node) RunSync(ctx context.Context) {
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		for _, p := range n.Peers() {
			if err := n.syncFrom(p); err != nil {
				n.Log.Printf("sync %s: %v", p, err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-n.syncNow:
		}
	}
}

func (n *Node) getJSON(url string, out any) error {
	resp, err := n.client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("%s: %s", url, resp.Status)
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (n *Node) postJSON(url string, in, out any) error {
	data, _ := json.Marshal(in)
	resp, err := n.client.Post(url, "application/json", bytes.NewReader(data))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("%s: %s", url, resp.Status)
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func (n *Node) syncFrom(peer string) error {
	var info Info
	if err := n.getJSON(peer+"/api/info", &info); err != nil {
		return err
	}
	if info.Network != n.P.Name {
		return fmt.Errorf("peer is on network %q", info.Network)
	}
	theirs, _ := new(big.Int).SetString(info.Work, 10)
	if theirs == nil || theirs.Cmp(n.Chain.Tip().Work) <= 0 {
		return nil
	}
	// Find the last common main-chain block once, then page forward along
	// the peer's chain. (Re-locating each round would loop forever on a
	// long side chain that only overtakes ours after many blocks.)
	var loc []string
	for _, h := range n.Chain.Locator() {
		loc = append(loc, h.String())
	}
	var fork struct {
		Fork uint32 `json:"fork"`
	}
	if err := n.postJSON(peer+"/api/locate", map[string]any{"locator": loc}, &fork); err != nil {
		return err
	}
	next := fork.Fork + 1
	for theirs.Cmp(n.Chain.Tip().Work) > 0 {
		var blocks struct {
			Blocks []string `json:"blocks"`
		}
		if err := n.getJSON(fmt.Sprintf("%s/api/blocks?from=%d&count=100", peer, next), &blocks); err != nil {
			return err
		}
		if len(blocks.Blocks) == 0 {
			return nil
		}
		next += uint32(len(blocks.Blocks))
		for _, h := range blocks.Blocks {
			raw, err := hex.DecodeString(h)
			if err != nil {
				return err
			}
			b, err := core.DecodeBlock(raw)
			if err != nil {
				return err
			}
			if err := n.Chain.ProcessBlock(b); err != nil && !errors.Is(err, chain.ErrDuplicate) {
				return fmt.Errorf("block from peer rejected: %w", err)
			}
		}
	}
	return nil
}

// ---------------------------------------------------------------- mining

// RunMiner mines continuously, paying rewards to payTo.
func (n *Node) RunMiner(ctx context.Context, payTo hashing.Digest) {
	n.Log.Printf("mining to %s", n.P.EncodeAddress(payTo))
	extra := uint64(time.Now().UnixNano())
	for ctx.Err() == nil {
		extra++
		tip := n.Chain.Tip().Hash
		b := chain.NewTemplate(n.Chain, n.Mempool, payTo, extra)
		started := time.Now()
		stale := func() bool {
			return !n.Chain.Tip().Hash.Equal(tip) || time.Since(started) > 15*time.Second
		}
		if chain.Solve(ctx, n.P, b, stale) {
			if err := n.SubmitBlock(b); err != nil {
				n.Log.Printf("mined block rejected: %v", err)
			}
		}
	}
}

// ---------------------------------------------------------------- HTTP API

// Info is the /api/info response.
type Info struct {
	Network     string            `json:"network"`
	ChainID     string            `json:"chain_id"`
	HashSuite   string            `json:"hash_suite"`
	Height      uint32            `json:"height"`
	Tip         string            `json:"tip"`
	Work        string            `json:"work"`
	Bits        string            `json:"bits"`
	Mempool     int               `json:"mempool"`
	UTXOs       int               `json:"utxos"`
	Peers       []string          `json:"peers"`
	Revocations map[string]uint32 `json:"revocations"`
}

func (n *Node) info() Info {
	tip := n.Chain.Tip()
	rev := map[string]uint32{}
	for id, h := range n.P.Revocations {
		rev[sigscheme.Name(id)] = h
	}
	return Info{
		Network: n.P.Name, ChainID: n.P.ChainID, HashSuite: n.P.Suite.String(),
		Height: tip.Height, Tip: tip.Hash.String(), Work: tip.Work.String(),
		Bits: fmt.Sprintf("%08x", tip.Header.Bits), Mempool: n.Mempool.Size(),
		UTXOs: n.Chain.UTXOCount(), Peers: n.Peers(), Revocations: rev,
	}
}

// UTXOJSON is a JSON view of an unspent output.
type UTXOJSON struct {
	TxID     string `json:"txid"`
	Index    uint32 `json:"index"`
	Value    uint64 `json:"value"`
	Policy   string `json:"policy_hash"`
	Height   uint32 `json:"height"`
	Coinbase bool   `json:"coinbase"`
}

// UTXOResponse is the /api/utxos response.
type UTXOResponse struct {
	Height      uint32     `json:"height"`
	Confirmed   []UTXOJSON `json:"confirmed"`
	Unconfirmed []UTXOJSON `json:"unconfirmed"`
	// Confirmed outputs already being spent by mempool transactions.
	SpentInMempool []string `json:"spent_in_mempool"`
}

func toJSON(u *chain.UTXO) UTXOJSON {
	return UTXOJSON{u.OutPoint.TxID.String(), u.OutPoint.Index, u.Value, u.PolicyHash.String(), u.Height, u.Coinbase}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func (n *Node) blockJSON(bn *chain.BlockNode) map[string]any {
	b := bn.Block
	var txs []map[string]any
	for _, tx := range b.Txs {
		var outs []map[string]any
		for _, o := range tx.Outputs {
			outs = append(outs, map[string]any{"value": o.Value, "address": n.P.EncodeAddress(o.PolicyHash)})
		}
		var ins []map[string]any
		for i, in := range tx.Inputs {
			entry := map[string]any{"prev": in.Prev.String()}
			if !tx.IsCoinbase() {
				if pol, err := policy.Decode(tx.Witnesses[i].Policy); err == nil {
					entry["policy"] = pol.String()
					entry["signatures"] = len(tx.Witnesses[i].Sigs)
				}
			}
			ins = append(ins, entry)
		}
		txs = append(txs, map[string]any{
			"txid": tx.TxID(n.P.Suite).String(), "size": tx.Size(), "coinbase": tx.IsCoinbase(),
			"inputs": ins, "outputs": outs,
		})
	}
	return map[string]any{
		"hash": bn.Hash.String(), "height": bn.Height, "prev": b.Header.Prev.String(),
		"time": b.Header.Time, "bits": fmt.Sprintf("%08x", b.Header.Bits), "nonce": b.Header.Nonce,
		"size": len(b.Bytes()), "txs": txs,
	}
}

// Handler returns the HTTP API.
func (n *Node) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/info", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, n.info())
	})
	mux.HandleFunc("GET /api/schemes", func(w http.ResponseWriter, r *http.Request) {
		var out []map[string]any
		for _, s := range sigscheme.All() {
			rev, isRev := n.P.Revocations[s.ID()]
			out = append(out, map[string]any{
				"id": s.ID(), "name": s.Name(), "class": s.Class(), "assumption": s.Assumption(),
				"quantum_vulnerable": s.QuantumVulnerable(), "nist_level": s.SecurityLevel(),
				"pubkey_bytes": s.PublicKeySize(), "sig_bytes": s.MaxSignatureSize(),
				"revoked": isRev, "revoked_at": rev,
			})
		}
		writeJSON(w, 200, out)
	})
	mux.HandleFunc("GET /api/block/{hash}", func(w http.ResponseWriter, r *http.Request) {
		h, err := hashing.ParseDigest(r.PathValue("hash"))
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		bn := n.Chain.Lookup(h)
		if bn == nil {
			writeErr(w, 404, errors.New("block not found"))
			return
		}
		writeJSON(w, 200, n.blockJSON(bn))
	})
	mux.HandleFunc("GET /api/block-at/{height}", func(w http.ResponseWriter, r *http.Request) {
		h, err := strconv.ParseUint(r.PathValue("height"), 10, 32)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		bn := n.Chain.NodeAt(uint32(h))
		if bn == nil {
			writeErr(w, 404, errors.New("no block at that height"))
			return
		}
		writeJSON(w, 200, n.blockJSON(bn))
	})
	mux.HandleFunc("GET /api/blocks", func(w http.ResponseWriter, r *http.Request) {
		from, _ := strconv.ParseUint(r.URL.Query().Get("from"), 10, 32)
		count, _ := strconv.Atoi(r.URL.Query().Get("count"))
		if count <= 0 || count > 500 {
			count = 100
		}
		var out []string
		for h := uint32(from); len(out) < count; h++ {
			bn := n.Chain.NodeAt(h)
			if bn == nil {
				break
			}
			out = append(out, bn.Block.Hex())
		}
		writeJSON(w, 200, map[string]any{"blocks": out})
	})
	mux.HandleFunc("POST /api/locate", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Locator []string `json:"locator"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeErr(w, 400, err)
			return
		}
		var loc []hashing.Digest
		for _, s := range req.Locator {
			if d, err := hashing.ParseDigest(s); err == nil {
				loc = append(loc, d)
			}
		}
		writeJSON(w, 200, map[string]uint32{"fork": n.Chain.FindFork(loc)})
	})
	mux.HandleFunc("POST /api/block", func(w http.ResponseWriter, r *http.Request) {
		if p := r.Header.Get("X-Strata-Peer"); p != "" {
			n.AddPeer(p)
		}
		raw, err := readHexBody(r)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		b, err := core.DecodeBlock(raw)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		if err := n.SubmitBlock(b); err != nil && !errors.Is(err, chain.ErrDuplicate) {
			writeErr(w, 422, err)
			return
		}
		writeJSON(w, 200, map[string]string{"hash": b.Header.Hash(n.P.Suite).String()})
	})
	mux.HandleFunc("POST /api/tx", func(w http.ResponseWriter, r *http.Request) {
		if p := r.Header.Get("X-Strata-Peer"); p != "" {
			n.AddPeer(p)
		}
		raw, err := readHexBody(r)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		tx, err := core.DecodeTx(raw)
		if err != nil {
			writeErr(w, 400, err)
			return
		}
		id, err := n.SubmitTx(tx)
		if err != nil {
			writeErr(w, 422, err)
			return
		}
		writeJSON(w, 200, map[string]string{"txid": id})
	})
	mux.HandleFunc("GET /api/utxos", func(w http.ResponseWriter, r *http.Request) {
		var hashes []hashing.Digest
		keys := map[string]bool{}
		for _, s := range strings.Split(r.URL.Query().Get("policy"), ",") {
			if d, err := hashing.ParseDigest(s); err == nil && len(d) > 0 {
				hashes = append(hashes, d)
				keys[d.Key()] = true
			}
		}
		resp := UTXOResponse{Height: n.Chain.Height(), Confirmed: []UTXOJSON{}, Unconfirmed: []UTXOJSON{}, SpentInMempool: []string{}}
		unconf, spent := n.Mempool.Unconfirmed(keys)
		for _, u := range n.Chain.UTXOsFor(hashes...) {
			resp.Confirmed = append(resp.Confirmed, toJSON(u))
			if spent[u.OutPoint.Key()] {
				resp.SpentInMempool = append(resp.SpentInMempool, fmt.Sprintf("%s:%d", u.OutPoint.TxID, u.OutPoint.Index))
			}
		}
		for _, u := range unconf {
			resp.Unconfirmed = append(resp.Unconfirmed, toJSON(u))
		}
		writeJSON(w, 200, resp)
	})
	mux.HandleFunc("POST /api/peers", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			URL string `json:"url"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.URL == "" {
			writeErr(w, 400, errors.New("need {\"url\": ...}"))
			return
		}
		n.AddPeer(req.URL)
		n.requestSync()
		writeJSON(w, 200, map[string]any{"peers": n.Peers()})
	})
	return http.MaxBytesHandler(mux, 64<<20)
}

func readHexBody(r *http.Request) ([]byte, error) {
	var req struct {
		Hex string `json:"hex"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		return nil, err
	}
	return hex.DecodeString(req.Hex)
}
