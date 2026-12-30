# The P2WSH vault (bundle version 2)

New vaults are opened in this form. Vaults of bundle version 1 (Taproot) are still served exactly as before;
to move from one form to the other, withdraw and open a new vault.

## Scripts

A vault is a chain of levels `0 … DEPTH` (the app uses `DEPTH = 2`, three levels). Each level has two outputs.

`VAULT_i` holds the coins. Its key `auth_i` is created for one signature, signs the transition to `UNVAULT_i`
before the vault is funded, and is destroyed:

```
wsh(pk(auth_i))
<auth_i> CHECKSIG
```

`UNVAULT_i` is where a withdrawal waits:

```
wsh(or_i(pkh(revault_i),
     or_i(and_v(v:older(N),and_v(v:pk(main_i),pk(pult_i))),
          and_v(v:older(P),pkh(late_i)))))

IF   DUP HASH160 <h160(revault_i)> EQUALVERIFY CHECKSIG
ELSE IF   <N> CSV VERIFY <main_i> CHECKSIGVERIFY <pult_i> CHECKSIG
     ELSE <P> CSV VERIFY DUP HASH160 <h160(late_i)> EQUALVERIFY CHECKSIG
     ENDIF
ENDIF
```

| Path | Who signs | Wait | Witness, bottom to top |
| --- | --- | --- | --- |
| cancel, emergency transfer | `revault_i` | none | `sig, revault_i, 01, script` |
| normal withdrawal | `main_i` and `pult_i` | N blocks | `sig pult, sig main, 01, <>, script` |
| device loss | `late_i` | P blocks | `sig, late_i, <>, <>, script` |

The cancel transactions are signed in advance: `UNVAULT_i → VAULT_{i+1}`. Publishing one needs no key.

| Level name | N | P | Litecoin |
| --- | --- | --- | --- |
| SAFE | 144 (1 day) | 432 | ×4 blocks |
| VAULT | 432 (3 days) | 1008 | ×4 blocks |
| FORTRESS | 1008 (7 days) | 2016 | ×4 blocks |

Signatures are ECDSA over the BIP-143 digest, `SIGHASH_ALL`, low S, always 71 bytes with the type byte.

## Keys

Two phrases, one vault each. The app never stores the backup phrase.

| Key | Phrase | Path (level `i`) |
| --- | --- | --- |
| `main_i` | main | `m/48'/coin'/0'/2'/0/i` |
| `late_i` | main | `m/48'/coin'/0'/2'/2/i` |
| `pult_i` | main | `m/48'/coin'/1'/2'/0/i` |
| `revault_i` | backup | `m/48'/coin'/0'/2'/0/i` |

`coin'` is `0'` for Bitcoin, `2'` for Litecoin and `1'` for test networks.

Every level has its own keys, and no key is ever used in two scripts. Until an output is spent the chain shows only
the hash of its script. Spending shows the script and with it the keys of that level, so they are visible from the
moment the spend is broadcast; the coins of a cancelled withdrawal are by then on the next level under other keys.

The bundle is accepted as one's own only if the keys of **all** levels match. The app keeps a SHA-256 mark of them
next to the vault's secrets and refuses a bundle whose deeper levels carry somebody else's keys.

## Sizes

| Transaction | vB (with the anchor output) |
| --- | --- |
| transition | 165 |
| cancel | 199 |
| normal withdrawal | 209 |
| device loss | 199 |
| emergency transfer with the project fee | up to 254 |

Only the whole amount can be withdrawn; to keep a part in a vault, open a new one with it.

## Restoring

It takes the recovery string (`AVCORE1…`) **and** the main phrase. The phrases alone bring nothing back: the keys `auth_i`
that signed the transitions no longer exist, so the signatures in the string are the only way out of the vault. The app
shows the string before any coin is sent and keeps reminding until it is saved. Keep it where it will not disappear
together with the device.

* **In the app**, on a computer or a phone: "Restore a vault", then the saved file or the string itself, then the main
  phrase. Withdrawal, cancellation and the watcher work as before. The signed emergency transfers and the key for topping
  up the fee live only in the app's own files, a vault brought back from the string has neither. Use a vault on one device
  only: another copy does not know about the withdrawal you started and cancels it.
* **With the scripts:** `scripts/vault_restore.js` takes the string and both phrases and writes the vault files,
  `scripts/vault_withdraw.js` starts and finishes a withdrawal, `scripts/watcher.js` guards the vault. The short form of the
  string leaves out the cancel signatures and needs the backup phrase to sign them again.
* **Without the project's programs:** the string, once opened with a phrase, is enough to rebuild every transition and every cancellation byte for
  byte, without another key (see the format below), and any node or explorer will broadcast them. Only the last step, the
  withdrawal from `UNVAULT_i`, needs signatures of the main phrase.
  Bitcoin Core 26 or newer: compose the descriptor from the template above, put the private keys of the path you need in
  place of the public ones and import it into an empty wallet; `walletcreatefundedpsbt` with the right `sequence` and
  `walletprocesspsbt` do the rest. `test/integration/wsh_vault.regtest.js` does this for all three paths.
  Litecoin Core 0.21 does not import such descriptors: sign the BIP-143 digest with any library and broadcast the finished
  transaction, which is what the tests do on a private network.

The string holds no private keys, but the signed transitions in it are not harmless: whoever publishes them uses up the
cancellations, and when they run out the watcher sends the coins to the emergency address, with its fee. That is why the
string leaves the app **sealed**: only the main phrase or the backup phrase of the same vault opens it. Without a phrase it
shows the network and the last eight characters of the address and is useless, so it may lie in a mailbox or a cloud. Keep
the phrases away from it. Strings saved by versions up to 1.5.0 (Android: up to 1.3.1) are not sealed; they still work, but show them to nobody.

## Recovery string format

bech32m (BIP-350) with the prefix `avcore`, in upper case and without the 90-character limit. The data is a raw DEFLATE
stream (RFC 1951) of: one version byte, then JSON (UTF-8, sorted keys, no spaces), then the first 4 bytes of the SHA-256 of
that JSON. A string is at most 20,000 characters long and unpacks to at most 65,536 bytes.

A sealed string has the version byte `3`, and in place of the JSON:

| Bytes | Meaning |
| --- | --- |
| 1 | version of the vault inside: `2`, or `1` for a Taproot vault |
| 1 + n | length and name of the network |
| 8 | the last characters of the vault address |
| 33 | `R`, a one-time public key |
| 32 + 32 | the content key, covered once for `main_0` and once for `revault_0` |
| the rest but 16 | the JSON described below, raw DEFLATE, covered |
| 16 | the tag |

`HKDF` is HKDF-SHA256 with the salt `R` and 32 bytes of output, every label starts with `AnchorVaultCoin recovery string v3: `.
The content key is XORed with `HKDF(x, "slot 1")` for the main key and `HKDF(x, "slot 2")` for the backup key, where `x` is the
x-coordinate of the shared point (the private key times `R`). The JSON is XORed with the blocks `HMAC-SHA256(HKDF(content key, "body"), i)`,
`i` = 0, 1, … as four bytes, most significant first. The tag is the first 16 bytes of `HMAC-SHA256(HKDF(content key, "tag"), everything
before the tag, starting with the version of the vault)`. The content key and the one-time key are hashes of the content itself, so the
same vault always gives the same string.

| Field | Meaning |
| --- | --- |
| `v` | `2`, the same as the version byte. `1` is a Taproot vault of versions up to 1.5.0 |
| `net` | `btc-mainnet`, `ltc-mainnet`, `btc-signet`, `ltc-testnet4` |
| `level` | `SAFE`, `VAULT` or `FORTRESS`: gives `N` and `P` |
| `depth` | how many cancellations there are; the levels are `0 … depth` |
| `keys.sets[i]` | `[main_i, pult_i, late_i, revault_i]`, compressed. In version 1: `keys.main`, `keys.pult`, `keys.revault`, x-only, the same on every level |
| `keys.anchor`, `ak` | the anchor key, compressed, and the kind of anchor (`p2wsh-key`) |
| `auth[i]` | the public key `auth_i` |
| `funding` | the coin in `VAULT_0`: `txid`, `vout`, `amount` |
| `fees.t`, `fees.c` | the fee of each transition and of each cancellation |
| `tsigs[i]` | the signature of transition `i` |
| `csigs[i]` | the signature of cancellation `i`, `null` on the last level. `csigs` is `null` in the short form |
| `origins`, `dv`, `dsd`, `created` | notes about the creation, not needed to move the coins |

Amounts are in the smallest units, written as strings. Keys, signatures and `txid` are hex.

Every presigned transaction has version 2, lock time 0, one input with sequence `fffffffd` and two outputs. Output 1 is the
anchor: P2WSH of `<anchor> CHECKSIG IFDUP NOTIF 16 CSV ENDIF`, worth 462 satoshi on Bitcoin and 4,620 litoshi on Litecoin. Output 0 gets
the rest: the input minus the fee minus the anchor.

| Transaction | Input | Output 0 | Witness, bottom to top |
| --- | --- | --- | --- |
| transition `i` | `funding` for `i = 0`, otherwise output 0 of cancellation `i-1` | `UNVAULT_i` | `tsigs[i], script of VAULT_i` |
| cancellation `i` | output 0 of transition `i` | `VAULT_{i+1}` | `csigs[i], revault_i, 01, script of UNVAULT_i` |

Reading a string with nothing but the Python standard library. The input is the string on the first line and the main phrase on
the second one. Run it on a computer without a network connection: the phrase is a secret.

```python
import hashlib, hmac, json, sys, zlib
ABC = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
P = 2**256 - 2**32 - 977
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
     0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)
def mac(key, data, h="sha256"): return hmac.new(key, data, h).digest()
def number(b): return int.from_bytes(b, "big")

def add(a, b):                                           # secp256k1
    if a is None or b is None: return a or b
    if a[0] == b[0] and (a[1] + b[1]) % P == 0: return None
    m = 3 * a[0] ** 2 * pow(2 * a[1], -1, P) if a == b else (b[1] - a[1]) * pow(b[0] - a[0], -1, P)
    x = (m * m - a[0] - b[0]) % P
    return x, (m * (a[0] - x) - a[1]) % P
def mul(k, p):
    r = None
    while k:
        if k & 1: r = add(r, p)
        p, k = add(p, p), k >> 1
    return r

def main_key(phrase, vault, net):                        # main_0 from the main phrase: BIP-39, BIP-32
    seed = hashlib.pbkdf2_hmac("sha512", " ".join(phrase.lower().split()).encode(), b"mnemonic", 2048)
    node, hard = mac(b"Bitcoin seed", seed, "sha512"), 1 << 31
    coin = (2 if net.startswith("ltc") else 0) if net.endswith("mainnet") else 1
    path = [48 + hard, coin + hard, hard, 2 + hard, 0, 0] if vault == 2 else [86 + hard, coin + hard, hard, 0, 0]
    for i in path:
        k = number(node[:32]); x, y = mul(k, G)
        data = b"\0" + node[:32] if i >= hard else bytes([2 + y % 2]) + x.to_bytes(32, "big")
        node = mac(node[32:], data + i.to_bytes(4, "big"), "sha512")
        node = ((number(node[:32]) + k) % N).to_bytes(32, "big") + node[32:]
    return number(node[:32])

def unseal(data, phrase):
    at = 2 + data[1] + 8
    R, slot, body, tag = data[at:at + 33], data[at + 33:at + 65], data[at + 97:-16], data[-16:]
    def derive(key, what): return mac(mac(R, key), b"AnchorVaultCoin recovery string v3: " + what + b"\1")
    def xor(a, b): return bytes(x ^ y for x, y in zip(a, b))
    x = number(R[1:]); y = pow(x ** 3 + 7, (P + 1) // 4, P)
    shared = mul(main_key(phrase, data[0], data[2:2 + data[1]].decode()), (x, y))[0].to_bytes(32, "big")
    key = xor(slot, derive(shared, b"slot 1"))
    assert mac(derive(key, b"tag"), data[:-16])[:16] == tag, "this is not the main phrase of the vault"
    cover = derive(key, b"body")
    return zlib.decompress(xor(body, b"".join(mac(cover, i.to_bytes(4, "big")) for i in range(len(body) // 32 + 1))), -15)

def read(text, phrase):
    prefix, data = "avcore", [ABC.index(c) for c in "".join(text.split()).lower()[7:]]
    check = 1
    for v in [ord(c) >> 5 for c in prefix] + [0] + [ord(c) & 31 for c in prefix] + data:
        top, check = check >> 25, (check & 0x1FFFFFF) << 5 ^ v
        for i, g in enumerate((0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)):
            check ^= g if top >> i & 1 else 0
    assert check == 0x2BC830A3, "a character is wrong or missing"
    bits = "".join(f"{v:05b}" for v in data[:-6])
    raw = zlib.decompress(bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits) - 7, 8)), -15)
    assert hashlib.sha256(raw[1:-4]).digest()[:4] == raw[-4:], "the contents are damaged"
    return json.loads(unseal(raw[1:-4], phrase) if raw[0] == 3 else raw[1:-4])

string, _, phrase = sys.stdin.read().strip().partition("\n")
print(json.dumps(read(string, phrase), indent=1))
```

## Tests

`test/unit/wsh_vault.test.js`, `test/unit/vault_levels.test.js`, `npm run test:wsh`, `npm run test:wsh:ltc`. The tests of the
vault service run for both forms (`test/both_kinds.js`).
