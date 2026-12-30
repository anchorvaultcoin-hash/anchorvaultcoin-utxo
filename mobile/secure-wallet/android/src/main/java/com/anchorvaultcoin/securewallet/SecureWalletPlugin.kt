package com.anchorvaultcoin.securewallet

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import org.json.JSONObject
import org.web3j.crypto.*
import org.web3j.utils.Numeric
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * SecureWallet — Capacitor plugin for native Ethereum wallet management.
 *
 * Architecture:
 * 1. BIP-39 mnemonic → HD key derivation → Ethereum private key (via web3j)
 * 2. Private key encrypted with AES-256-GCM, master key stored in Android Keystore
 * 3. Encrypted blob saved in app's SharedPreferences (private, no backup)
 * 4. Перед каждой подписью — окно «это вы?» (IdentityCheck): палец, лицо или код телефона.
 *    Его открывает само хранилище, уже получив данные операции: обойти его со страницы нельзя.
 *
 * Keys NEVER leave the native layer in plaintext.
 */
@CapacitorPlugin(name = "SecureWallet")
class SecureWalletPlugin : Plugin() {

    companion object {
        private const val TAG = "SecureWallet"
        private const val KEYSTORE_ALIAS_PREFIX = "AV45_WALLET_"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val AES_MODE = "AES/GCM/NoPadding"
        private const val GCM_TAG_LENGTH = 128
        private const val PREFS_NAME = "av45_secure_wallet"
        // BIP-44 derivation path for Ethereum: m/44'/60'/0'/0/0
        private const val ETH_DERIVATION = "m/44'/60'/0'/0/0"
    }

    // ──────────────────────────────────────────────
    //  Plugin Methods (called from JavaScript)
    // ──────────────────────────────────────────────

    /**
     * getAddress({ walletId: 'main' }) → { address: '0x...' | null }
     */
    @PluginMethod
    fun getAddress(call: PluginCall) {
        val walletId = call.getString("walletId", "main")!!
        try {
            val privateKey = loadPrivateKey(walletId)
            if (privateKey == null) {
                val result = JSObject()
                result.put("address", JSONObject.NULL)
                call.resolve(result)
                return
            }
            val credentials = Credentials.create(privateKey)
            val result = JSObject()
            result.put("address", credentials.address)
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "getAddress error", e)
            call.reject("Failed to get address: ${e.message}")
        }
    }

    /**
     * createWallet({ walletId: 'main', wordCount: 12 | 24 }) → { address, mnemonic }
     * Generates BIP-39 mnemonic, derives ETH key, encrypts and stores.
     * Mnemonic is returned ONCE — caller must show it to user for backup.
     */
    @PluginMethod
    fun createWallet(call: PluginCall) {
        val walletId = call.getString("walletId", "main")!!
        try {
            // BIP-39: 128 bits of entropy = 12 words, 256 bits = 24 words.
            // Anything other than 24 falls back to 12 — the usual choice.
            val wordCount = call.getInt("wordCount") ?: 12
            val entropyBytes = if (wordCount == 24) 32 else 16
            val initialEntropy = ByteArray(entropyBytes)
            java.security.SecureRandom().nextBytes(initialEntropy)
            val mnemonic = MnemonicUtils.generateMnemonic(initialEntropy)

            // Derive Ethereum private key via BIP-44
            val seed = MnemonicUtils.generateSeed(mnemonic, "")
            val masterKeypair = Bip32ECKeyPair.generateKeyPair(seed)
            // m/44'/60'/0'/0/0
            val path = intArrayOf(
                44 or Bip32ECKeyPair.HARDENED_BIT,
                60 or Bip32ECKeyPair.HARDENED_BIT,
                0 or Bip32ECKeyPair.HARDENED_BIT,
                0,
                0
            )
            val childKeypair = Bip32ECKeyPair.deriveKeyPair(masterKeypair, path)
            val privateKeyHex = Numeric.toHexStringNoPrefixZeroPadded(childKeypair.privateKey, 64)

            // Encrypt and store
            ensureKeystoreKey(walletId)
            encryptAndSave(walletId, privateKeyHex)

            val credentials = Credentials.create("0x$privateKeyHex")
            val result = JSObject()
            result.put("address", credentials.address)
            result.put("mnemonic", mnemonic)
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "createWallet error", e)
            call.reject("Failed to create wallet: ${e.message}")
        }
    }

    /**
     * importWallet({ walletId, mnemonic }) → { address }
     */
    @PluginMethod
    fun importWallet(call: PluginCall) {
        val walletId = call.getString("walletId", "main")!!
        val mnemonic = call.getString("mnemonic")
        if (mnemonic.isNullOrBlank()) {
            call.reject("mnemonic is required")
            return
        }
        try {
            // Validate mnemonic
            if (!MnemonicUtils.validateMnemonic(mnemonic.trim())) {
                call.reject("Invalid mnemonic phrase")
                return
            }

            val seed = MnemonicUtils.generateSeed(mnemonic.trim(), "")
            val masterKeypair = Bip32ECKeyPair.generateKeyPair(seed)
            val path = intArrayOf(
                44 or Bip32ECKeyPair.HARDENED_BIT,
                60 or Bip32ECKeyPair.HARDENED_BIT,
                0 or Bip32ECKeyPair.HARDENED_BIT,
                0,
                0
            )
            val childKeypair = Bip32ECKeyPair.deriveKeyPair(masterKeypair, path)
            val privateKeyHex = Numeric.toHexStringNoPrefixZeroPadded(childKeypair.privateKey, 64)

            ensureKeystoreKey(walletId)
            encryptAndSave(walletId, privateKeyHex)

            val credentials = Credentials.create("0x$privateKeyHex")
            val result = JSObject()
            result.put("address", credentials.address)
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "importWallet error", e)
            call.reject("Failed to import wallet: ${e.message}")
        }
    }

    /**
     * listWallets() → { wallets: [{ walletId, address }] }
     */
    @PluginMethod
    fun listWallets(call: PluginCall) {
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, 0)
            val allKeys = prefs.all.keys.filter { it.endsWith("_enc") }
            val arr = JSONArray()
            for (key in allKeys) {
                val walletId = key.removeSuffix("_enc")
                val pk = loadPrivateKey(walletId)
                if (pk != null) {
                    val cred = Credentials.create(pk)
                    val obj = JSONObject()
                    obj.put("walletId", walletId)
                    obj.put("address", cred.address)
                    arr.put(obj)
                }
            }
            val result = JSObject()
            result.put("wallets", arr)
            call.resolve(result)
        } catch (e: Exception) {
            Log.e(TAG, "listWallets error", e)
            call.reject("Failed to list wallets: ${e.message}")
        }
    }

    /**
     * signTypedData({ walletId, domain, primaryType, types, message })
     *   → { signature: '0x...' }
     *
     * Performs EIP-712 structured data signing.
     * Отказ в окне «это вы?» — код CANCELLED, ошибка проверки — код IDENTITY с причиной.
     */
    @PluginMethod
    fun signTypedData(call: PluginCall) {
        val walletId = call.getString("walletId", "main")!!
        val domain = call.getObject("domain")
        val primaryType = call.getString("primaryType")
        val types = call.getObject("types")
        val message = call.getObject("message")

        if (domain == null || primaryType == null || types == null || message == null) {
            call.reject("domain, primaryType, types, message are all required")
            return
        }

        val lang = call.getString("lang")
        confirmed(call, SignWords.title(lang), SignWords.op(lang, primaryType), SignWords.to(lang, message.optString("to"), null)) { asked ->
            try {
                val privateKey = loadPrivateKey(walletId)
                    ?: throw Exception("Wallet '$walletId' not found")

                val credentials = Credentials.create(privateKey)

                // Build EIP-712 hash
                val domainHash = EIP712Utils.hashDomain(domain)
                val messageHash = EIP712Utils.hashStruct(primaryType, message, types)
                val digest = EIP712Utils.encodeDigest(domainHash, messageHash)

                // Sign with secp256k1
                val keyPair = credentials.ecKeyPair
                val sigData = Sign.signMessage(digest, keyPair, false)

                // Encode as 0x{r}{s}{v}
                val r = Numeric.toHexStringNoPrefixZeroPadded(BigInteger(1, sigData.r), 64)
                val s = Numeric.toHexStringNoPrefixZeroPadded(BigInteger(1, sigData.s), 64)
                val v = Numeric.toHexStringNoPrefix(BigInteger(sigData.v))

                val signature = "0x$r$s$v"

                val result = JSObject()
                result.put("signature", signature)
                result.put("asked", asked)
                call.resolve(result)
            } catch (e: Exception) {
                Log.e(TAG, "signTypedData error", e)
                call.reject("Signing failed: ${e.message}")
            }
        }
    }

    /**
     * signTransaction({ walletId, to, value, data, chainId, ... })
     *   → { rawTransaction: '0x...' }
     *
     * Signs a raw Ethereum transaction (EIP-1559 type 2).
     */
    @PluginMethod
    fun signTransaction(call: PluginCall) {
        val walletId = call.getString("walletId", "main")!!
        val lang = call.getString("lang")
        confirmed(call, SignWords.title(lang), SignWords.tx(lang), SignWords.to(lang, call.getString("to"), call.getString("value"))) { asked ->
            try {
                Log.d(TAG, "signTransaction: start")
                val privateKey = loadPrivateKey(walletId)
                    ?: throw Exception("Wallet '$walletId' not found")
                val credentials = Credentials.create(privateKey)

                val to = call.getString("to", "")!!
                val value = call.getString("value", "0")!!
                val data = call.getString("data", "0x")!!
                val chainId = call.getString("chainId", "0xaa36a7")!!
                val gasLimit = call.getString("gasLimit", "200000")!!
                val maxFeePerGas = call.getString("maxFeePerGas", "20000000000")!!
                val maxPriorityFeePerGas = call.getString("maxPriorityFeePerGas", "1500000000")!!
                val nonce = call.getString("nonce", "0")!!

                Log.d(TAG, "signTransaction: to=$to nonce=$nonce chainId=$chainId")

                val rawTx = RawTransaction.createTransaction(
                    java.lang.Long.parseLong(chainId.removePrefix("0x"), 16),
                    BigInteger(nonce),
                    BigInteger(gasLimit),
                    to,
                    BigInteger(value),
                    data,
                    BigInteger(maxPriorityFeePerGas),
                    BigInteger(maxFeePerGas)
                )

                val signedMsg = TransactionEncoder.signMessage(
                    rawTx,
                    java.lang.Long.parseLong(chainId.removePrefix("0x"), 16),
                    credentials
                )
                val hexValue = Numeric.toHexString(signedMsg)
                Log.d(TAG, "signTransaction: OK hex=${hexValue.take(20)}")

                val result = JSObject()
                result.put("rawTransaction", hexValue)
                result.put("asked", asked)
                call.resolve(result)
            } catch (e: Exception) {
                Log.e(TAG, "signTransaction error", e)
                call.reject("Transaction signing failed: ${e.message}")
            }
        }
    }

    /**
     * deleteWallet({ walletId }) → {}
     */
    @PluginMethod
    fun deleteWallet(call: PluginCall) {
        val walletId = call.getString("walletId", "main")!!
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, 0)
            prefs.edit()
                .remove("${walletId}_enc")
                .remove("${walletId}_iv")
                .apply()

            // Remove Keystore key
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE)
            ks.load(null)
            val alias = "$KEYSTORE_ALIAS_PREFIX$walletId"
            if (ks.containsAlias(alias)) {
                ks.deleteEntry(alias)
            }

            call.resolve(JSObject())
        } catch (e: Exception) {
            Log.e(TAG, "deleteWallet error", e)
            call.reject("Failed to delete wallet: ${e.message}")
        }
    }

    // ──────────────────────────────────────────────
    //  Android Keystore — AES-GCM encryption
    // ──────────────────────────────────────────────

    private fun ensureKeystoreKey(walletId: String) {
        val alias = "$KEYSTORE_ALIAS_PREFIX$walletId"
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE)
        ks.load(null)
        if (ks.containsAlias(alias)) return

        val spec = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            // Require user authentication for extra security (optional)
            // .setUserAuthenticationRequired(true)
            // .setUserAuthenticationValidityDurationSeconds(300)
            .build()

        val keyGen = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            ANDROID_KEYSTORE
        )
        keyGen.init(spec)
        keyGen.generateKey()
    }

    private fun getKeystoreKey(walletId: String): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE)
        ks.load(null)
        val alias = "$KEYSTORE_ALIAS_PREFIX$walletId"
        return (ks.getEntry(alias, null) as KeyStore.SecretKeyEntry).secretKey
    }

    private fun encryptAndSave(walletId: String, privateKeyHex: String) {
        val secretKey = getKeystoreKey(walletId)
        val cipher = Cipher.getInstance(AES_MODE)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey)
        val iv = cipher.iv
        val encrypted = cipher.doFinal(privateKeyHex.toByteArray(StandardCharsets.UTF_8))

        val prefs = context.getSharedPreferences(PREFS_NAME, 0)
        prefs.edit()
            .putString("${walletId}_enc", Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .putString("${walletId}_iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            .apply()
    }

    private fun loadPrivateKey(walletId: String): String? {
        val prefs = context.getSharedPreferences(PREFS_NAME, 0)
        val encB64 = prefs.getString("${walletId}_enc", null) ?: return null
        val ivB64 = prefs.getString("${walletId}_iv", null) ?: return null

        val secretKey = getKeystoreKey(walletId)
        val cipher = Cipher.getInstance(AES_MODE)
        val iv = Base64.decode(ivB64, Base64.NO_WRAP)
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_LENGTH, iv))
        val decrypted = cipher.doFinal(Base64.decode(encB64, Base64.NO_WRAP))
        return String(decrypted, StandardCharsets.UTF_8)
    }

    // ──────────────────────────────────────────────
    //  «Это вы?» перед подписью
    // ──────────────────────────────────────────────

    /** Ключ читается и подпись ставится только в sign — после «да»; до него ни одна строка подписи не выполняется. */
    private fun confirmed(call: PluginCall, title: String, what: String, details: String, sign: (Boolean) -> Unit) {
        IdentityCheck.ask(activity, title, what, details, object : IdentityCheck.Done {
            override fun yes(asked: Boolean) { Thread { sign(asked) }.start() }
            override fun no(byPerson: Boolean, why: String) { call.reject(why, if (byPerson) "CANCELLED" else "IDENTITY") }
        })
    }
}
