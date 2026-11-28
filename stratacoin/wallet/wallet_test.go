package wallet

import (
	"path/filepath"
	"testing"
)

func TestEncryptedWalletRoundTrip(t *testing.T) {
	a, err := NewAccount("x", "hybrid", Profiles[1].Schemes, 0)
	if err != nil {
		t.Fatal(err)
	}
	w := &Wallet{Network: "regtest", Accounts: []*Account{a}}
	path := filepath.Join(t.TempDir(), "w.json")
	if err := w.Save(path, "pw"); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path, ""); err == nil {
		t.Fatal("encrypted wallet opened without password")
	}
	if _, err := Load(path, "nope"); err == nil {
		t.Fatal("wrong password accepted")
	}
	w2, err := Load(path, "pw")
	if err != nil {
		t.Fatal(err)
	}
	if string(w2.Accounts[0].Keys[1].Priv) != string(a.Keys[1].Priv) {
		t.Fatal("keys changed")
	}
}
