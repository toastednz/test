package node

import (
	"io"
	"log"
	"net/http/httptest"
	"testing"

	"stratacoin/chain"
	"stratacoin/wallet"
)

func newTestNode(t *testing.T, p *chain.Params) (*Node, *httptest.Server) {
	t.Helper()
	n, err := New(Config{Params: p, DataDir: t.TempDir(), Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(n.Handler())
	t.Cleanup(srv.Close)
	n.self = srv.URL
	return n, srv
}

// A node with a long, lighter chain must reorg onto a peer's heavier chain
// even when the fork point is far back (regression: sync used to loop).
func TestSyncReorgsOntoHeavierForkFromGenesis(t *testing.T) {
	p := chain.RegTest()
	a, srvA := newTestNode(t, p)
	b, _ := newTestNode(t, p)
	acct, err := wallet.NewAccount("m", "classic", wallet.Profiles[0].Schemes, 0)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 150; i++ {
		if _, err := chain.MineBlock(a.Chain, a.Mempool, acct.PolicyHash(p)); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 140; i++ {
		if _, err := chain.MineBlock(b.Chain, b.Mempool, acct.PolicyHash(p)); err != nil {
			t.Fatal(err)
		}
	}
	if err := b.syncFrom(srvA.URL); err != nil {
		t.Fatal(err)
	}
	if !b.Chain.Tip().Hash.Equal(a.Chain.Tip().Hash) {
		t.Fatalf("b at %d did not reorg onto a's chain at %d", b.Chain.Height(), a.Chain.Height())
	}
}

func TestBlocksPersistAcrossRestart(t *testing.T) {
	p := chain.RegTest()
	dir := t.TempDir()
	n, err := New(Config{Params: p, DataDir: dir, Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	acct, _ := wallet.NewAccount("m", "classic", wallet.Profiles[0].Schemes, 0)
	for i := 0; i < 5; i++ {
		if _, err := chain.MineBlock(n.Chain, n.Mempool, acct.PolicyHash(p)); err != nil {
			t.Fatal(err)
		}
	}
	n.store.Close()
	n2, err := New(Config{Params: p, DataDir: dir, Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatal(err)
	}
	if n2.Chain.Height() != 5 || !n2.Chain.Tip().Hash.Equal(n.Chain.Tip().Hash) {
		t.Fatalf("restart height %d", n2.Chain.Height())
	}
}
