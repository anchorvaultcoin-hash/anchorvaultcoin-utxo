# Third-party notices

The code of AnchorVaultCoin is licensed under BUSL-1.1 (see `LICENSE`).
The components below belong to their authors and keep their own licenses.

## Included in this repository

| Component | Version | Files | License |
|---|---|---|---|
| ethers | 6.9.0 | `docs/ethers.min.js`, `docs/ethers.umd.min.js`, embedded in `tools/offline_wallet.html` | MIT — `licenses/ETHERS-MIT.md` |
| jsQR | 1.4.0 | `docs/jsqr.min.js` | Apache-2.0 — `licenses/JSQR-APACHE-2.0.txt` |
| @walletconnect/ethereum-provider | 2.23.0 | `docs/walletconnect-provider.min.js` (unmodified) | WalletConnect Community License — `licenses/WALLETCONNECT-COMMUNITY-LICENSE.md` |
| @noble/*, @scure/*, micro-packed | see `package-lock.json` | embedded in `tools/offline_wallet.html` | MIT — `licenses/NOBLE-SCURE-MIT.txt` |
| base64-js | see folder | `mobile/nm/base64-js/` | MIT — in the folder |
| buffer | see folder | `mobile/nm/buffer/` | MIT — in the folder |
| ieee754 | see folder | `mobile/nm/ieee754/` | BSD-3-Clause — in the folder |
| pako | see folder | `mobile/nm/pako/` | MIT and Zlib — in the folder |

Portions © 2025 Reown, Inc. All Rights Reserved

## Installed from npm

`@noble/curves`, `@noble/hashes`, `@scure/base`, `@scure/bip32`, `@scure/bip39`,
`@scure/btc-signer`, `micro-packed` — MIT, © Paul Miller
(`licenses/NOBLE-SCURE-MIT.txt`).
The desktop app is built with Electron (MIT), which ships its own license files.
