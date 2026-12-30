# Vault password and the phone as a second device

Names used in the app: main phrase (formerly "vault phrase"), backup phrase (formerly "revault phrase"),
emergency address (formerly "reserve address"), recovery string (formerly "reserve string").

How the desktop app stores a BTC/LTC vault, and what each device can do on its own.

## What the computer keeps

| File | Contents | Opens with |
|---|---|---|
| `bundle.json` + copy | vault passport: addresses, scripts, cancels. Transition signatures are replaced by zeros | file key from the OS key store |
| `locked.json` + copy | main phrase of the vault, signed transitions, signed emergency transfers | vault password (scrypt, N = 2^17) or the main phrase |
| `paper.json` + copy | only after hand-over to a phone: transitions and emergency transfers sealed to the public key of the backup phrase | backup phrase from paper |

The watcher needs neither the password nor the phone: cancels are signed in advance and stay readable to it.
A stolen program folder, even with the OS key store open, contains no transaction that starts a withdrawal or closes the vault.

## Hand-over to the phone

1. The computer asks for the password and shows the vault as a series of QR codes. No network, no clipboard.
2. The phone checks every signature, the emergency address and the fee of every emergency transfer, saves the vault and shows six digits.
3. Only after the digits are typed on the computer (five tries) does the computer remove its signatures.

| Action | Computer alone | Phone alone | Both |
|---|---|---|---|
| Start a withdrawal | no | no | yes: the computer signs a permission, the phone publishes the transition |
| Finish a withdrawal | after the phone has started it | no (it holds no keys) | yes |
| Emergency withdrawal: close to the emergency address | no | yes | yes |
| Cancel someone else's withdrawal | yes, automatically | yes, automatically | yes |

Lost phone: the backup phrase from paper returns the signatures to the computer, under the password.

## What this does not cover

* Malware that is running while the password is typed can read it. With a phone it still cannot start a withdrawal or close the vault, but it can change the destination address when the owner finishes a withdrawal. Check the address in the window.
* Copies of the program folder made before the password was set still contain the old signatures. Delete them, or move the money to a new vault.
* The recovery string contains the signed transitions and is sealed: only a phrase of the vault opens it. Keep the phrases apart from it. After the
  hand-over the computer can no longer show it, so a vault whose string has not been saved is not handed over.
* If the phone, the backup phrase and the recovery string are all lost, the money stays locked.
