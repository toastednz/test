// Command strata is the StrataCoin node, wallet and analysis tool.
package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"stratacoin/chain"
	"stratacoin/core"
	"stratacoin/hashing"
	"stratacoin/node"
	"stratacoin/policy"
	"stratacoin/sigscheme"
	"stratacoin/wallet"
)

const usage = `strata - StrataCoin: a Bitcoin-style cryptocurrency with stackable cryptography

usage:
  strata schemes                         list signature schemes and hash functions
  strata profiles                        list built-in stacked policy profiles
  strata demo                            run an end-to-end in-process demonstration
  strata node   [flags]                  run a full node (see strata node -h)
  strata wallet new     [flags]          create an account (a stacked policy + keys)
  strata wallet list    [flags]          list accounts and addresses
  strata wallet analyze --account NAME   show what an attacker must break
  strata wallet balance [flags]          query a node for balances
  strata wallet send    [flags]          build, sign and submit a payment

common flags: --network dev|regtest|main  --wallet FILE  --node URL
wallet password: --password or STRATA_WALLET_PASSWORD (encrypts with AES-GCM + XChaCha20 cascade)
`

func main() {
	if len(os.Args) < 2 {
		fmt.Print(usage)
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "schemes":
		cmdSchemes()
	case "profiles":
		cmdProfiles()
	case "demo":
		err = runDemo()
	case "node":
		err = cmdNode(os.Args[2:])
	case "wallet":
		err = cmdWallet(os.Args[2:])
	case "help", "-h", "--help":
		fmt.Print(usage)
	default:
		fmt.Print(usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func cmdSchemes() {
	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tSCHEME\tCLASS\tASSUMPTION\tQUANTUM\tNIST\tPUBKEY\tSIG")
	for _, s := range sigscheme.All() {
		q := "safe"
		if s.QuantumVulnerable() {
			q = "BROKEN by Shor"
		}
		fmt.Fprintf(tw, "%d\t%s\t%s\t%s\t%s\t%d\t%dB\t%dB\n", s.ID(), s.Name(), s.Class(), s.Assumption(), q,
			s.SecurityLevel(), s.PublicKeySize(), s.MaxSignatureSize())
	}
	tw.Flush()
	fmt.Println("\nHash functions (stacked into a chain's hash suite):")
	for _, a := range hashing.AllAlgs() {
		fmt.Printf("  %-14s %s\n", a.Name, a.Design)
	}
}

func cmdProfiles() {
	for _, p := range wallet.Profiles {
		var names []string
		for _, id := range p.Schemes {
			names = append(names, sigscheme.Name(id))
		}
		mode := "all"
		if p.Threshold > 0 {
			mode = fmt.Sprintf("%d-of-%d", p.Threshold, len(p.Schemes))
		}
		fmt.Printf("%-10s %-6s %s\n           %s\n", p.Name, mode, strings.Join(names, " + "), p.Description)
	}
}

// ---------------------------------------------------------------- node

func cmdNode(args []string) error {
	fs := flag.NewFlagSet("node", flag.ExitOnError)
	network := fs.String("network", "dev", "network: dev, regtest or main")
	datadir := fs.String("datadir", "", "data directory (default ~/.stratacoin/<network>)")
	listen := fs.String("listen", "127.0.0.1:8545", "HTTP listen address")
	public := fs.String("public-url", "", "URL peers should use to reach this node (default http://<listen>)")
	peers := fs.String("peers", "", "comma-separated peer URLs")
	mine := fs.Bool("mine", false, "mine blocks")
	mineTo := fs.String("mine-to", "", "address to pay block rewards to")
	revoke := fs.String("revoke", "", "testing only: revoke schemes, e.g. secp256k1-ecdsa@100,ed25519@200 (must match on every node)")
	fs.Parse(args)

	p, err := chain.ByName(*network)
	if err != nil {
		return err
	}
	if err := applyRevocations(p, *revoke); err != nil {
		return err
	}
	if *datadir == "" {
		home, _ := os.UserHomeDir()
		*datadir = filepath.Join(home, ".stratacoin", p.Name)
	}
	if err := os.MkdirAll(*datadir, 0o755); err != nil {
		return err
	}
	self := *public
	if self == "" {
		self = "http://" + *listen
	}
	var peerList []string
	if *peers != "" {
		peerList = strings.Split(*peers, ",")
	}
	n, err := node.New(node.Config{Params: p, DataDir: *datadir, Peers: peerList, SelfURL: self,
		Logger: log.New(os.Stderr, "[strata] ", log.LstdFlags)})
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	go n.RunSync(ctx)
	if *mine {
		if *mineTo == "" {
			return errors.New("--mine requires --mine-to ADDRESS")
		}
		payTo, err := p.DecodeAddress(*mineTo)
		if err != nil {
			return err
		}
		go n.RunMiner(ctx, payTo)
	}
	srv := &http.Server{Addr: *listen, Handler: n.Handler()}
	go func() {
		<-ctx.Done()
		sctx, c := context.WithTimeout(context.Background(), 2*time.Second)
		defer c()
		srv.Shutdown(sctx)
	}()
	n.Log.Printf("listening on http://%s (datadir %s)", *listen, *datadir)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func applyRevocations(p *chain.Params, spec string) error {
	if spec == "" {
		return nil
	}
	for _, item := range strings.Split(spec, ",") {
		name, h, ok := strings.Cut(item, "@")
		if !ok {
			return fmt.Errorf("bad revocation %q (want scheme@height)", item)
		}
		s, found := sigscheme.ByName(name)
		if !found {
			return fmt.Errorf("unknown scheme %q", name)
		}
		height, err := strconv.ParseUint(h, 10, 32)
		if err != nil {
			return err
		}
		p.Revocations[s.ID()] = uint32(height)
	}
	return nil
}

// ---------------------------------------------------------------- wallet

type walletFlags struct {
	fs       *flag.FlagSet
	network  *string
	file     *string
	nodeURL  *string
	password *string
	revoke   *string
}

func newWalletFlags(name string) *walletFlags {
	fs := flag.NewFlagSet("wallet "+name, flag.ExitOnError)
	home, _ := os.UserHomeDir()
	return &walletFlags{
		fs:       fs,
		network:  fs.String("network", "dev", "network: dev, regtest or main"),
		file:     fs.String("wallet", filepath.Join(home, ".stratacoin", "wallet.json"), "wallet file"),
		nodeURL:  fs.String("node", "http://127.0.0.1:8545", "node URL"),
		password: fs.String("password", os.Getenv("STRATA_WALLET_PASSWORD"), "wallet encryption password"),
		revoke:   fs.String("revoke", "", "testing only: revocations matching the node's --revoke"),
	}
}

func (f *walletFlags) params() (*chain.Params, error) {
	p, err := chain.ByName(*f.network)
	if err != nil {
		return nil, err
	}
	return p, applyRevocations(p, *f.revoke)
}

func (f *walletFlags) load(create bool) (*wallet.Wallet, *chain.Params, error) {
	p, err := f.params()
	if err != nil {
		return nil, nil, err
	}
	w, err := wallet.Load(*f.file, *f.password)
	if errors.Is(err, os.ErrNotExist) && create {
		return &wallet.Wallet{Network: p.Name}, p, nil
	}
	if err != nil {
		return nil, nil, err
	}
	if w.Network != p.Name {
		return nil, nil, fmt.Errorf("wallet is for network %q, not %q (use --network)", w.Network, p.Name)
	}
	return w, p, nil
}

func cmdWallet(args []string) error {
	if len(args) == 0 {
		fmt.Print(usage)
		return nil
	}
	sub, args := args[0], args[1:]
	f := newWalletFlags(sub)
	switch sub {
	case "new":
		name := f.fs.String("name", "", "account name (default: profile name)")
		profile := f.fs.String("profile", "fortress", "built-in profile (see strata profiles)")
		schemes := f.fs.String("schemes", "", "custom: comma-separated scheme names (overrides --profile)")
		threshold := f.fs.Int("threshold", 0, "custom: k for k-of-n (0 = all)")
		f.fs.Parse(args)
		return walletNew(f, *name, *profile, *schemes, *threshold)
	case "list":
		f.fs.Parse(args)
		return walletList(f)
	case "analyze":
		acct := f.fs.String("account", "", "account name")
		f.fs.Parse(args)
		return walletAnalyze(f, *acct)
	case "balance":
		f.fs.Parse(args)
		return walletBalance(f)
	case "send":
		from := f.fs.String("from", "", "account to spend from")
		to := f.fs.String("to", "", "destination address")
		amount := f.fs.String("amount", "", "amount in STRAT, e.g. 1.25")
		feeRate := f.fs.Uint64("fee-rate", 2, "fee rate in grains per byte")
		f.fs.Parse(args)
		return walletSend(f, *from, *to, *amount, *feeRate)
	}
	return fmt.Errorf("unknown wallet command %q", sub)
}

func walletNew(f *walletFlags, name, profile, schemes string, threshold int) error {
	w, p, err := f.load(true)
	if err != nil {
		return err
	}
	var ids []sigscheme.ID
	if schemes != "" {
		profile = "custom"
		for _, s := range strings.Split(schemes, ",") {
			sc, ok := sigscheme.ByName(strings.TrimSpace(s))
			if !ok {
				return fmt.Errorf("unknown scheme %q (see strata schemes)", s)
			}
			ids = append(ids, sc.ID())
		}
	} else {
		pr, ok := wallet.ProfileByName(profile)
		if !ok {
			return fmt.Errorf("unknown profile %q (see strata profiles)", profile)
		}
		ids, threshold = pr.Schemes, pr.Threshold
	}
	if name == "" {
		name = profile
	}
	if w.Account(name) != nil {
		return fmt.Errorf("account %q already exists", name)
	}
	fmt.Fprintf(os.Stderr, "generating %d keypairs...\n", len(ids))
	a, err := wallet.NewAccount(name, profile, ids, threshold)
	if err != nil {
		return err
	}
	w.Accounts = append(w.Accounts, a)
	if err := os.MkdirAll(filepath.Dir(*f.file), 0o700); err != nil {
		return err
	}
	if err := w.Save(*f.file, *f.password); err != nil {
		return err
	}
	root, _ := a.PolicyNode()
	fmt.Printf("account:  %s\npolicy:   %s\naddress:  %s\n\n%s", name, root, a.Address(p), policy.Analyze(root).Report())
	if *f.password == "" {
		fmt.Fprintln(os.Stderr, "\nwarning: wallet saved UNENCRYPTED; set STRATA_WALLET_PASSWORD to encrypt it")
	}
	return nil
}

func walletList(f *walletFlags) error {
	w, p, err := f.load(false)
	if err != nil {
		return err
	}
	for _, a := range w.Accounts {
		root, _ := a.PolicyNode()
		an := policy.Analyze(root)
		q := "quantum-vulnerable"
		if an.QuantumSafe {
			q = "quantum-safe"
		}
		fmt.Printf("%s  [%s, depth %d, %s]\n  policy:  %s\n  address: %s\n\n", a.Name, a.Profile, an.AssumptionDepth, q, root, a.Address(p))
	}
	return nil
}

func walletAnalyze(f *walletFlags, name string) error {
	w, _, err := f.load(false)
	if err != nil {
		return err
	}
	a := w.Account(name)
	if a == nil {
		return fmt.Errorf("no account %q", name)
	}
	root, _ := a.PolicyNode()
	fmt.Printf("policy: %s\n\n%s", root, policy.Analyze(root).Report())
	return nil
}

func fetchUTXOs(nodeURL string, hashes []hashing.Digest) (*node.UTXOResponse, error) {
	var hs []string
	for _, h := range hashes {
		hs = append(hs, h.String())
	}
	resp, err := http.Get(nodeURL + "/api/utxos?policy=" + strings.Join(hs, ","))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var out node.UTXOResponse
	return &out, json.NewDecoder(resp.Body).Decode(&out)
}

func fmtAmount(v uint64) string {
	return fmt.Sprintf("%d.%08d", v/core.Coin, v%core.Coin)
}

func parseAmount(s string) (uint64, error) {
	whole, frac, _ := strings.Cut(s, ".")
	if len(frac) > 8 {
		return 0, errors.New("too many decimal places")
	}
	frac += strings.Repeat("0", 8-len(frac))
	w, err := strconv.ParseUint(whole, 10, 64)
	if err != nil {
		return 0, err
	}
	fr, err := strconv.ParseUint(frac, 10, 64)
	if err != nil {
		return 0, err
	}
	return w*core.Coin + fr, nil
}

func walletBalance(f *walletFlags) error {
	w, p, err := f.load(false)
	if err != nil {
		return err
	}
	for _, a := range w.Accounts {
		r, err := fetchUTXOs(*f.nodeURL, []hashing.Digest{a.PolicyHash(p)})
		if err != nil {
			return err
		}
		var conf, immature, unconf uint64
		for _, u := range r.Confirmed {
			if u.Coinbase && r.Height+1-u.Height < p.CoinbaseMaturity {
				immature += u.Value
			} else {
				conf += u.Value
			}
		}
		for _, u := range r.Unconfirmed {
			unconf += u.Value
		}
		fmt.Printf("%-12s spendable %s  immature %s  unconfirmed %s\n", a.Name, fmtAmount(conf), fmtAmount(immature), fmtAmount(unconf))
	}
	return nil
}

func walletSend(f *walletFlags, from, to, amountStr string, feeRate uint64) error {
	w, p, err := f.load(false)
	if err != nil {
		return err
	}
	a := w.Account(from)
	if a == nil {
		return fmt.Errorf("no account %q (use --from)", from)
	}
	dest, err := p.DecodeAddress(to)
	if err != nil {
		return fmt.Errorf("--to: %w", err)
	}
	amount, err := parseAmount(amountStr)
	if err != nil {
		return fmt.Errorf("--amount: %w", err)
	}
	r, err := fetchUTXOs(*f.nodeURL, []hashing.Digest{a.PolicyHash(p)})
	if err != nil {
		return err
	}
	spent := map[string]bool{}
	for _, s := range r.SpentInMempool {
		spent[s] = true
	}
	var utxos []*chain.UTXO
	conv := func(u node.UTXOJSON) *chain.UTXO {
		txid, _ := hashing.ParseDigest(u.TxID)
		ph, _ := hashing.ParseDigest(u.Policy)
		return &chain.UTXO{OutPoint: core.OutPoint{TxID: txid, Index: u.Index}, Value: u.Value, PolicyHash: ph, Height: u.Height, Coinbase: u.Coinbase}
	}
	for _, u := range r.Confirmed {
		if spent[fmt.Sprintf("%s:%d", u.TxID, u.Index)] || (u.Coinbase && r.Height+1-u.Height < p.CoinbaseMaturity) {
			continue
		}
		utxos = append(utxos, conv(u))
	}
	for _, u := range r.Unconfirmed {
		utxos = append(utxos, conv(u))
	}
	fmt.Fprintln(os.Stderr, "signing with stacked keys...")
	tx, fee, err := a.BuildSend(p, utxos, dest, amount, feeRate, r.Height+1)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]string{"hex": hex.EncodeToString(tx.Bytes())})
	resp, err := http.Post(*f.nodeURL+"/api/tx", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var out map[string]string
	json.NewDecoder(resp.Body).Decode(&out)
	if resp.StatusCode != 200 {
		return fmt.Errorf("node rejected transaction: %s", out["error"])
	}
	sigs := 0
	for _, wt := range tx.Witnesses {
		sigs += len(wt.Sigs)
	}
	fmt.Printf("sent %s STRAT, fee %s, %d bytes, %d signatures\ntxid %s\n", fmtAmount(amount), fmtAmount(fee), tx.Size(), sigs, out["txid"])
	return nil
}
