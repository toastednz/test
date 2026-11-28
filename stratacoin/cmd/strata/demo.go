package main

import (
	"fmt"
	"strings"
	"time"

	"stratacoin/chain"
	"stratacoin/core"
	"stratacoin/policy"
	"stratacoin/sigscheme"
	"stratacoin/wallet"
)

func step(format string, a ...any) {
	fmt.Printf("\n\033[1m== "+format+"\033[0m\n", a...)
}

func runDemo() error {
	p := chain.RegTest()
	c := chain.New(p, nil)
	m := chain.NewMempool(c)

	step("Chain parameters")
	fmt.Printf("network %s, hash suite %s\n", p.Name, p.Suite)
	fmt.Printf("ids/merkle/addresses use the concatenation combiner (%d-byte digests): a collision needs ALL %d hashes to collide\n", p.Suite.Size(), len(p.Suite.Algs()))
	fmt.Printf("proof of work uses the XOR combiner: unpredictable while ANY member hash is sound\n")
	fmt.Printf("%d signature schemes registered\n", len(sigscheme.All()))

	step("Creating accounts with different stacked policies")
	accts := map[string]*wallet.Account{}
	for _, name := range []string{"classic", "fortress", "resilient", "quantum"} {
		pr, _ := wallet.ProfileByName(name)
		start := time.Now()
		a, err := wallet.NewAccount(name, name, pr.Schemes, pr.Threshold)
		if err != nil {
			return err
		}
		accts[name] = a
		root, _ := a.PolicyNode()
		an := policy.Analyze(root)
		q := "VULNERABLE"
		if an.QuantumSafe {
			q = "safe"
		}
		fmt.Printf("%-10s %-80s depth=%d classes=%d quantum=%s (%v)\n", name, root, an.AssumptionDepth, an.ClassDepth, q, time.Since(start).Round(time.Millisecond))
	}
	short := func(s string) string { return s[:24] + "…" }
	fmt.Printf("fortress address: %s (%d chars)\n", short(accts["fortress"].Address(p)), len(accts["fortress"].Address(p)))

	mineN := func(to *wallet.Account, n int) error {
		for i := 0; i < n; i++ {
			if _, err := chain.MineBlock(c, m, to.PolicyHash(p)); err != nil {
				return err
			}
		}
		return nil
	}
	spendable := func(a *wallet.Account) []*chain.UTXO {
		var out []*chain.UTXO
		for _, u := range c.UTXOsFor(a.PolicyHash(p)) {
			if !u.Coinbase || c.Height()+1-u.Height >= p.CoinbaseMaturity {
				out = append(out, u)
			}
		}
		return out
	}
	bal := func(a *wallet.Account) string {
		var s uint64
		for _, u := range c.UTXOsFor(a.PolicyHash(p)) {
			s += u.Value
		}
		return fmtAmount(s)
	}

	step("Mining")
	for _, n := range []string{"classic", "fortress", "resilient"} {
		if err := mineN(accts[n], 2); err != nil {
			return err
		}
	}
	if err := mineN(accts["quantum"], 3); err != nil {
		return err
	}
	fmt.Printf("height %d; classic %s, fortress %s, resilient %s STRAT\n", c.Height(), bal(accts["classic"]), bal(accts["fortress"]), bal(accts["resilient"]))

	step("Fortress pays 10 STRAT to the quantum account (3 stacked signatures per input)")
	start := time.Now()
	tx, fee, err := accts["fortress"].BuildSend(p, spendable(accts["fortress"]), accts["quantum"].PolicyHash(p), 10*core.Coin, 2, c.Height()+1)
	if err != nil {
		return err
	}
	signT := time.Since(start)
	start = time.Now()
	if _, err := m.Accept(tx); err != nil {
		return err
	}
	root, _ := accts["fortress"].PolicyNode()
	leaves := root.Leaves()
	var parts []string
	for _, s := range tx.Witnesses[0].Sigs {
		parts = append(parts, fmt.Sprintf("%s=%dB", sigscheme.Name(leaves[s.Leaf].Scheme), len(s.Sig)))
	}
	fmt.Printf("tx %d bytes, fee %s, sigs [%s]; signed in %v, verified in %v\n", tx.Size(), fmtAmount(fee), strings.Join(parts, " "), signT.Round(time.Millisecond), time.Since(start).Round(time.Millisecond))
	if err := mineN(accts["quantum"], 1); err != nil {
		return err
	}
	fmt.Printf("confirmed at height %d; quantum account now %s STRAT\n", c.Height(), bal(accts["quantum"]))

	step("Q-Day: an attacker can now break ALL elliptic-curve cryptography")
	thief, _ := wallet.ProfileByName("quantum")
	attacker, _ := wallet.NewAccount("attacker", "attacker", thief.Schemes, 0)
	steal := func(victim *wallet.Account) error {
		// Model the break by giving the attacker every EC private key. The
		// attacker signs every leaf they can and forges the rest with
		// well-formed but bogus signatures, then submits to the network.
		u := spendable(victim)
		if len(u) == 0 {
			return fmt.Errorf("nothing to steal")
		}
		tx := &core.Tx{Version: 1, Inputs: []core.TxIn{{Prev: u[0].OutPoint, Sequence: 0xffffffff}},
			Outputs: []core.TxOut{{Value: u[0].Value - 50_000, PolicyHash: attacker.PolicyHash(p)}}}
		root, _ := victim.PolicyNode()
		sh := core.SigHash(p.Suite, p.ChainID, tx, 0, u[0].Value, root.Hash(p.Suite))
		w := core.Witness{Policy: victim.Policy}
		for i, leaf := range root.Leaves() {
			s, _ := sigscheme.ByID(leaf.Scheme)
			sig := make([]byte, s.MaxSignatureSize()) // forgery attempt
			if s.QuantumVulnerable() {
				for _, k := range victim.Keys {
					if k.Scheme == leaf.Scheme {
						sig, _ = s.Sign(k.Priv, core.LeafMessage(p.Suite, sh, uint32(i), leaf.Scheme))
					}
				}
			}
			w.Sigs = append(w.Sigs, policy.Sig{Leaf: uint32(i), Sig: sig})
		}
		tx.Witnesses = []core.Witness{w}
		_, err := m.Accept(tx)
		return err
	}
	for _, n := range []string{"classic", "fortress", "resilient", "quantum"} {
		if err := steal(accts[n]); err != nil {
			fmt.Printf("  steal from %-9s -> REJECTED by consensus: %v\n", n, err)
		} else {
			fmt.Printf("  steal from %-9s -> \033[31mSTOLEN\033[0m (single-assumption policy)\n", n)
		}
	}
	if err := mineN(accts["quantum"], 1); err != nil {
		return err
	}
	fmt.Printf("attacker balance: %s STRAT\n", bal(attacker))

	revokeAt := c.Height() + 1
	step("Network soft-forks: secp256k1-ecdsa revoked from height %d", revokeAt)
	p.Revocations[sigscheme.Secp256k1ECDSA] = revokeAt
	if err := mineN(accts["quantum"], 1); err != nil {
		return err
	}
	for _, n := range []string{"fortress", "resilient", "classic"} {
		a := accts[n]
		tx, _, err := a.BuildSend(p, spendable(a), accts["quantum"].PolicyHash(p), core.Coin, 2, c.Height()+1)
		if err == nil {
			_, err = m.Accept(tx)
		}
		if err != nil {
			fmt.Printf("  owner of %-9s spends -> refused: %v\n", n, err)
			continue
		}
		var names []string
		r, _ := a.PolicyNode()
		for _, s := range tx.Witnesses[0].Sigs {
			names = append(names, sigscheme.Name(r.Leaves()[s.Leaf].Scheme))
		}
		fmt.Printf("  owner of %-9s spends -> OK using surviving schemes [%s]\n", n, strings.Join(names, ", "))
	}
	if err := mineN(accts["quantum"], 1); err != nil {
		return err
	}
	fmt.Printf("height %d, mempool %d, utxos %d\n", c.Height(), m.Size(), c.UTXOCount())

	step("Summary")
	fmt.Println(`- Coins locked to one scheme fall with that scheme (classic was stolen, then frozen).
- Coins locked to stacked schemes survived a total break of elliptic curves, and
  their owners kept spending through the lattice and hash-based keys.
- Hashes are stacked too: txids, block ids and addresses need every member hash
  broken at once; PoW stays fair while any member hash is sound.`)
	return nil
}
