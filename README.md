# AnchorVaultCoin UTXO — Bitcoin & Litecoin vaults

**Official website:** https://anchorvaultcoin.com · **Ethereum contract:** [anchor-vault-v45](https://github.com/anchorvaultcoin-hash/anchor-vault-v45) · **Verified on Etherscan:** [0xAc36…E929](https://etherscan.io/address/0xAc362D7bFCe7a4475873C37A0A96F2CE5C00E929#code)

Non-custodial vaults for **Bitcoin and Litecoin** built from ordinary scripts (P2WSH), plus the
AnchorVaultCoin desktop app (Windows · macOS · Linux). A stolen seed phrase is not enough to take the coins: every
withdrawal goes through a waiting period, and a **keyless watcher** cancels any withdrawal
you did not start, sending the coins back to the vault. No soft fork, no custodian, no server —
it works on Bitcoin Core and Litecoin Core as deployed today.

## Why it matters

Most crypto is lost the same way: one seed phrase, one phishing page, an empty wallet in minutes.
Here a single compromised key is not a single point of failure:

* **Two owner keys** (`main` + `pult`) are needed for a normal withdrawal; a separate cold
  **`revault`** key comes from its own seed and is meant to be stored offline.
* **Every withdrawal waits** N blocks in an intermediate state (relative timelock). During that
  window the watcher can cancel it — and cancelling needs **no key at all**: the cancel
  transactions are pre-signed in advance (a chain of depth K, so K attacks in a row are stopped).
* **Device lost?** After P blocks a separate key of the same main phrase (`late`) recovers the funds alone.
* **Own keys on every level.** A cancelled withdrawal moves the coins to the next level of the chain, where
  different keys wait: keys that the network has already seen open nothing further.
* **Backup is one string** (~2 KB bech32m, fits one QR code) that restores the whole vault
  bundle without exposing private keys.

```
VAULT ──T (pre-signed, ephemeral key)──► UNVAULT ──┬── after N blocks: main + pult   (normal withdrawal)
                                                   ├── any time:       revault       (cancel → next VAULT)
                                                   └── after P blocks: late          (device loss)
```

Scripts, keys and derivation paths: `docs/VAULT_P2WSH.md`. Vaults opened by versions up to 1.5.0 use
Taproot scripts; the app keeps serving them, new vaults are opened in the P2WSH form only.

## Desktop app

The desktop app (`desktop/`) brings it together for everyday use:

* BTC and LTC wallets and vaults, the watcher running in the app. A wallet comes back from its phrase; a vault comes
  back from its **recovery string and main phrase**, the phrases alone are not enough (`docs/VAULT_P2WSH.md`);
* the AnchorVaultCoin Ethereum vault console (multi-asset ERC-20 vaults, EIP-712 with two separate keys);
* **anti-phishing code** shown in every confirmation window;
* keys stored in the OS keyring, never sent anywhere; the browser console never generates keys;
* **signed updates**: an update installs only if the release file list is signed with the
  project's Ed25519 key (`docs/RELEASE_PUBKEY.txt`) and every SHA-256 matches. Fake files,
  swapped installers and downgrades are rejected.

Download only from **https://anchorvaultcoin.com**. Verify a release yourself:
`node scripts/release_verify.js` (see `docs/RELEASE_SIGNING.md`).

## Security work

* Pre-signed cancel chain with **keyed anchors** (closes anchor pinning), CPFP fee bumping,
  fee floors per network, reorg handling.
* Every finding has a proof of concept before and after the fix: `audit-poc/`.
* Unit, integration (regtest), property, fuzz, differential (BIP-341, BIP-352 reference) and
  **mutation testing** — a mutant that survives is treated as a hole.
* End-to-end rehearsals on Bitcoin signet and Litecoin testnet4: `docs/signet_rehearsal/`,
  `docs/ltc_testnet4_rehearsal/`.
* Design and reasoning: `docs/STATE_MACHINE.md`, `docs/WATCHER.md`, `docs/RELAY_RBF_DECISION.md`;
  review rounds and findings: `docs/REPORT_*.md`.

Found a problem? Write to info@anchorvaultcoin.com. Use amounts you are comfortable with:
no software is free of risk, and this is not financial advice.

## Run the tests

Requires Node 22 and Bitcoin Core in `bin/` (`bitcoind`, `bitcoin-cli`; v31 used).

```
npm ci
./scripts/fetch_bip352_reference.sh    # BIP-352 reference for the differential test
npm test
npm run test:mutation
./scripts/fetch_litecoin.sh && npm run test:ltc   # Litecoin
```

Live rehearsal on a public test network (needs a synced node and test coins):

```
AV_NETKEY=btc-signet   node scripts/live_rehearsal.js
AV_NETKEY=ltc-testnet4 node scripts/live_rehearsal.js
```

## Layout

```
src/vault/covenant/       scripts, transitions, pre-signed chain, lifecycle (bundle), change vault
src/vault/watcher/        keyless watcher with CPFP bump
src/vault/recovery/       backup core (bech32m)
src/vault/signer/         one-shot ephemeral signer (separate process)
src/vault/keys/           key derivation and domain separation
src/vault/network_rules/  network cards (BTC, LTC, signet, testnets)
src/bip352/               silent payments (differentially tested against the reference)
desktop/                  desktop app (Electron): wallets, vaults, watcher, signed updates
test/                     unit, integration (regtest), property, fuzz, differential
audit-poc/                proofs of concept for every finding, before and after the fix
docs/                     design notes, review reports, release signing, rehearsal artefacts
```

## License

Business Source License 1.1 — see `LICENSE` (changes to GPL-2.0-or-later on 2030-01-01).

Third-party components keep their own licenses — see `THIRD_PARTY_NOTICES.md`.
Portions © 2025 Reown, Inc. All Rights Reserved.
