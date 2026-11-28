# StrataCoin

A Bitcoin-style cryptocurrency with UTXOs, proof of work, longest-chain consensus and a full node and wallet. The difference from Bitcoin is that **no single cryptographic primitive secures anything**. You choose signature schemes from a registry and stack them, and the chain's hash functions are stacked as well. If one scheme is completely broken, coins and chain data protected by a stack are still safe.

```
$ go run ./cmd/strata demo
...
== Q-Day: an attacker can now break ALL elliptic-curve cryptography
  steal from classic   -> STOLEN (single-assumption policy)
  steal from fortress  -> REJECTED by consensus: input 0: invalid ml-dsa-65 signature for leaf 1
  steal from resilient -> REJECTED by consensus: input 0: invalid ml-dsa-65 signature for leaf 1
  steal from quantum   -> REJECTED by consensus: input 0: invalid ml-dsa-87 signature for leaf 0

== Network soft-forks: secp256k1-ecdsa revoked from height 12
  owner of fortress  spends -> OK using surviving schemes [ml-dsa-65, slh-dsa-sha2-128s]
  owner of resilient spends -> OK using surviving schemes [ml-dsa-65, slh-dsa-sha2-128s]
  owner of classic   spends -> refused: all schemes in this policy are revoked; coins are frozen
```

> **Status: research prototype.** No one has audited this code. Don't use it for real value. See [Limitations](#limitations).

---

## 1. Stacked signatures: spending policies

In Bitcoin, coins are normally locked to one ECDSA or Schnorr key on secp256k1. In StrataCoin, each output is locked to the hash of a **policy tree**:

| node | meaning |
|---|---|
| `key(scheme, pubkey)` | a signature from this key under this scheme |
| `all(a, b, …)` | every child must be satisfied (this is **stacking**) |
| `thresh(k, a, b, …)` | at least *k* children must be satisfied |
| `after(h)` | satisfied once the chain reaches height *h* |

Trees can nest up to 6 levels deep and hold up to 24 keys. For example, `thresh(1, all(A, B), all(C, after(50000)))` means "A and B together, or C alone after height 50000".

### Registered schemes

| ID | scheme | class | assumption | quantum | pubkey | sig |
|---|---|---|---|---|---|---|
| 1 | secp256k1-ecdsa | elliptic-curve | ECDLP(secp256k1) | broken by Shor | 33 B | 64 B |
| 2 | ed25519 | elliptic-curve | ECDLP(Curve25519) | broken by Shor | 32 B | 64 B |
| 3 | ed448 | elliptic-curve | ECDLP(Curve448) | broken by Shor | 57 B | 114 B |
| 4 | ecdsa-p384 | elliptic-curve | ECDLP(P-384) | broken by Shor | 97 B | 96 B |
| 10–12 | ml-dsa-44/65/87 (FIPS 204) | lattice | Module-LWE/SIS | safe | 1.3–2.6 KB | 2.4–4.6 KB |
| 20,21,24 | slh-dsa-sha2-128s/128f/256s (FIPS 205) | hash-based | SHA-2 properties | safe | 32–64 B | 7.8–30 KB |
| 22,23,25 | slh-dsa-shake-128s/128f/256s (FIPS 205) | hash-based | SHA-3/SHAKE properties | safe | 32–64 B | 7.8–30 KB |

Each scheme is tagged with its **hardness assumption**, such as ECDLP on a particular curve, and with the broader **class** that assumption belongs to. Stacking two schemes that rest on the same assumption adds no independent security; ML-DSA-65 plus ML-DSA-87 is one example. The analyser reports this.

The ML-DSA and SLH-DSA implementations come from Cloudflare's [circl](https://github.com/cloudflare/circl), secp256k1 comes from decred's dcrd, and the remaining schemes use the Go standard library. To add a scheme, implement the `sigscheme.Scheme` interface and register it.

### Built-in profiles (`strata profiles`)

| profile | policy | assumption depth | quantum-safe |
|---|---|---|---|
| classic | secp256k1 | 1 | no |
| hybrid | all(secp256k1, ML-DSA-65) | 2 | yes |
| **fortress** (default) | all(secp256k1, ML-DSA-65, SLH-DSA-SHA2-128s) | 3 | yes |
| quantum | all(ML-DSA-87, SLH-DSA-SHAKE-128s) | 2 | yes |
| resilient | thresh(2, secp256k1, ML-DSA-65, SLH-DSA-SHA2-128s) | 2 | yes |
| paranoid | all of 6 schemes over 6 assumptions | 6 | yes |

You can also build a custom policy, for example `strata wallet new --schemes ed448,ml-dsa-87,slh-dsa-shake-256s --threshold 2`.

### Security analysis (`strata wallet analyze`)

For each policy, the analyser computes:

- **assumption depth**: the minimum number of distinct hardness assumptions an attacker must break to forge a spend. It searches every subset of assumptions exhaustively.
- **class depth**: the same count, but treating a whole class (elliptic-curve, lattice, hash-based) as one target. This is the conservative figure: for example, a large quantum computer breaks every curve at once.
- **quantum view**: whether breaking every quantum-vulnerable assumption is enough to forge a spend. If it isn't, the analyser reports how many more assumptions would have to fall.

### How signatures are bound

Every signature on an input signs a different message:

```
sighash = H("sighash", chain_id ‖ tx-without-witnesses ‖ input_index ‖ spent_value ‖ policy_hash)
leafmsg = H("leaf",    scheme_id ‖ leaf_index ‖ sighash)
```

This means a signature can't be moved to another leaf, another scheme, another input, another transaction or another chain. Schemes that support FIPS context strings also bind `STRATACOIN/v1`. Consensus rejects any invalid signature in a witness, even when the policy would be satisfied without it.

### Revoking a broken scheme

`Params.Revocations` maps a scheme to an activation height. It is a soft fork, because it only makes validation stricter. From that height:

- Signatures from the revoked scheme are ignored and never count.
- A subtree whose keys are *all* revoked is removed from the policy. In a `thresh` node, `k` is capped at the number of remaining children.
- If every key in a policy is revoked, the output is **frozen**. A timelock can't turn it into anyone-can-spend.

As a result, stacked coins stay spendable by their owner through the surviving schemes, while signatures an attacker can forge become worthless. Single-scheme coins freeze instead of becoming free for anyone to take.

## 2. Stacked hashes: the hash suite

Each chain picks a **suite** of 256-bit hash functions. The default is `sha256 + sha3-256 + blake2b-256`, three unrelated designs: Merkle–Damgård, sponge, and HAIFA with a ChaCha core. `sha512-256`, `blake2s-256` and `shake256` are also available. The suite combines its members in two ways, using well-studied "robust combiners":

| combiner | formula | holds if… | used for |
|---|---|---|---|
| concatenation (`Suite.Sum`) | H₁(x) ‖ H₂(x) ‖ H₃(x) | **any** member is collision / second-preimage resistant | txids, block ids, merkle roots, policy commitments (addresses), sighashes |
| XOR (`Suite.Mix`) | H₁(x) ⊕ H₂(x) ⊕ H₃(x) | **any** member behaves like a random function | proof of work |

To forge an address or a transaction id, an attacker has to find a *simultaneous* collision in all three functions. A shortcut in one hash also doesn't give a mining advantage. Every hash call is domain-separated by purpose and by member. The suite rejects duplicate members, because they would cancel out under XOR.

The cost is size: digests are 96 bytes, and addresses are about 140 characters.

## 3. Stacked encryption for wallet files

The wallet file applies the same idea to keys at rest:

```
key  = Argon2id(pw) XOR scrypt(pw)                          memory-hard if either KDF is
blob = XChaCha20-Poly1305_k2( AES-256-GCM_k1( wallet ) )    confidential unless both ciphers break
```

Set `STRATA_WALLET_PASSWORD` or pass `--password`. Without a password, the wallet is stored unencrypted and the CLI prints a warning.

## Other differences from Bitcoin

- **Segregated witnesses from day one.** The txid excludes signatures, so signatures can't malleate it. A coinbase txid commits to its height data, as in BIP34.
- **Merkle trees** use separate domains for leaves and inner nodes, promote an odd node instead of duplicating it, and commit the leaf count. This removes the ambiguity behind CVE-2012-2459. The header commits to both a txid root and a wtxid root.
- **Policy trees replace Script.** There is no general-purpose script.
- Block size is 16 MB and transaction size is 2 MB, because post-quantum signatures are large. A fortress spend is about 13.6 KB.
- The rest works like Bitcoin: compact `bits`, retargeting clamped to ×4/÷4, median-time-past, coinbase maturity, a 50-coin subsidy with halvings, and a 21M cap.

## Quick start

Requires Go 1.25. The toolchain is fetched automatically.

```sh
cd stratacoin
go test ./...                  # unit + integration tests
go run ./cmd/strata demo       # in-process walkthrough (about 3 s)
go build -o strata ./cmd/strata
./strata schemes
```

To run a two-node devnet:

```sh
export STRATA_WALLET_PASSWORD='a long passphrase'
./strata wallet new --profile fortress --name alice
./strata wallet new --profile quantum  --name bob
ALICE=$(./strata wallet list | awk '/^alice/{f=1} f&&/address:/{print $2;exit}')
BOB=$(./strata wallet list | awk '/^bob/{f=1} f&&/address:/{print $2;exit}')

./strata node --datadir /tmp/a --listen 127.0.0.1:8545 --mine --mine-to "$ALICE" &
./strata node --datadir /tmp/b --listen 127.0.0.1:8546 --peers http://127.0.0.1:8545 &

./strata wallet balance --node http://127.0.0.1:8546            # wait for coinbase maturity (10 blocks)
./strata wallet send --from alice --to "$BOB" --amount 12.5 --node http://127.0.0.1:8546
./strata wallet analyze --account alice
```

To try a revocation on a test network, start **every** node and wallet with the same `--revoke secp256k1-ecdsa@200`. Revocation is a consensus rule, so nodes that disagree on it will fork.

### HTTP API

| method & path | purpose |
|---|---|
| `GET /api/info` | height, tip, cumulative work, hash suite, peers, revocations |
| `GET /api/schemes` | the scheme registry |
| `GET /api/block/{hash}`, `GET /api/block-at/{height}` | decoded block, including the policy each input revealed |
| `GET /api/blocks?from=H&count=N` | raw main-chain blocks (sync) |
| `POST /api/locate {"locator":[…]}` | fork point for a block locator (sync) |
| `POST /api/block {"hex":…}`, `POST /api/tx {"hex":…}` | submit or relay |
| `GET /api/utxos?policy=h1,h2` | confirmed and unconfirmed outputs for policy hashes |
| `POST /api/peers {"url":…}` | add a peer (peering is bidirectional) |

## Code layout

| package | contents |
|---|---|
| `hashing` | member hashes, `Suite`, concatenation and XOR combiners |
| `sigscheme` | scheme interface and registry, with class and assumption tags |
| `policy` | policy trees, canonical encoding, verification with revocation, attack-depth analyser |
| `core` | transactions, blocks, encoding, merkle trees, sighash and leaf binding |
| `chain` | params, PoW and retargeting, validation, UTXO set, reorgs with undo data, orphans, mempool, block templates, addresses |
| `wallet` | profiles, key generation, cheapest-satisfying-leaf selection, coin selection and fees, encrypted wallet file |
| `node` | block store, HTTP API, gossip, locator-based sync, miner loop |
| `cmd/strata` | CLI and demo |

## Tests

`go test ./...` covers the following:

- Every scheme: sign and verify, plus rejection of tampered, truncated, wrong-key and wrong-message signatures.
- Policy encoding, threshold and timelock logic, all revocation edge cases, and the analyser's depths for a range of policies.
- Chain behaviour: mining and spending stacked policies; an attacker holding a fully broken scheme's key, or substituting their own policy, gets rejected; revocation keeps hybrid coins spendable and freezes classic ones; mempool double-spends, tampering and fees; immature or overpaying coinbases; reorgs restoring the UTXO set and returning transactions to the mempool; orphans; invalid PoW; alternative hash suites; addresses; retargeting.
- Node behaviour: syncing onto a heavier fork that diverges at genesis, and persisting blocks across a restart.
- Wallet encryption round-trip.

## Limitations

- **Not audited, not production-grade.** The consensus code is small and readable, but it hasn't been battle-tested.
- The **P2P layer** is plain JSON over HTTP, with no authentication, encryption, DoS scoring or rate limits. The best next step would be an encrypted transport with a hybrid X25519 + ML-KEM key exchange.
- **All blocks stay in memory**, and blocks are fully re-validated when a node starts. That is fine for test networks but won't scale.
- **Adding a new scheme is a hard fork.** Old nodes reject policies that use unknown scheme ids. Revoking a scheme is a soft fork.
- Keys are generated randomly, not derived from a seed, so **back up the wallet file**. Stacking also can't help if every key comes from the same compromised machine or RNG.
- Each scheme still hashes internally, for example ECDSA uses SHA-256 and SLH-DSA-SHA2 uses SHA-256. Within a single leaf, that is a single point of failure, which is exactly why leaves are stacked.
- Post-quantum signatures make transactions about 100–200× larger than Bitcoin's. Fees are charged per byte.
