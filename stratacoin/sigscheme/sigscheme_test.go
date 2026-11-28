package sigscheme

import (
	"bytes"
	"testing"
)

func TestAllSchemesSignVerify(t *testing.T) {
	msg := []byte("stratacoin test message")
	for _, s := range All() {
		s := s
		t.Run(s.Name(), func(t *testing.T) {
			pub, priv, err := s.GenerateKey()
			if err != nil {
				t.Fatal(err)
			}
			if len(pub) != s.PublicKeySize() {
				t.Fatalf("pub size %d, want %d", len(pub), s.PublicKeySize())
			}
			derived, err := s.PublicFromPrivate(priv)
			if err != nil || !bytes.Equal(derived, pub) {
				t.Fatalf("PublicFromPrivate mismatch: %v", err)
			}
			sig, err := s.Sign(priv, msg)
			if err != nil {
				t.Fatal(err)
			}
			if len(sig) > s.MaxSignatureSize() {
				t.Fatalf("sig size %d > max %d", len(sig), s.MaxSignatureSize())
			}
			if !s.Verify(pub, msg, sig) {
				t.Fatal("valid signature rejected")
			}
			if s.Verify(pub, append(msg, '!'), sig) {
				t.Fatal("signature accepted for wrong message")
			}
			bad := append([]byte(nil), sig...)
			bad[len(bad)/2] ^= 1
			if s.Verify(pub, msg, bad) {
				t.Fatal("tampered signature accepted")
			}
			pub2, _, _ := s.GenerateKey()
			if s.Verify(pub2, msg, sig) {
				t.Fatal("signature accepted under wrong key")
			}
			if s.Verify(pub, msg, sig[:len(sig)-1]) {
				t.Fatal("truncated signature accepted")
			}
		})
	}
}

func TestRegistryLookups(t *testing.T) {
	if s, ok := ByName("ML-DSA-65"); !ok || s.ID() != MLDSA65 {
		t.Fatal("ByName failed")
	}
	if _, ok := ByID(9999); ok {
		t.Fatal("unexpected scheme")
	}
}
