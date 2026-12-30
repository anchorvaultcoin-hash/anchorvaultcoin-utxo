package com.anchorvaultcoin.securewallet

import org.json.JSONArray
import org.json.JSONObject
import org.web3j.abi.DefaultFunctionEncoder
import org.web3j.abi.TypeEncoder
import org.web3j.abi.datatypes.*
import org.web3j.abi.datatypes.generated.Bytes32
import org.web3j.abi.datatypes.generated.Uint256
import org.web3j.crypto.Hash
import org.web3j.utils.Numeric
import java.math.BigInteger
import java.nio.charset.StandardCharsets

/**
 * EIP-712 utility for hashing typed structured data.
 *
 * Implements the standard:
 *   digest = keccak256("\x19\x01" || domainSeparator || hashStruct(primaryType, message))
 *
 * Supports types: address, uint256, string, bytes32, bool, bytes, uint8..uint128
 */
object EIP712Utils {

    /**
     * Encode the final digest that gets signed.
     */
    fun encodeDigest(domainHash: ByteArray, messageHash: ByteArray): ByteArray {
        val prefix = byteArrayOf(0x19.toByte(), 0x01.toByte())
        return Hash.sha3(prefix + domainHash + messageHash)
    }

    /**
     * Hash the EIP-712 domain separator.
     * Expects a JSONObject with: name, version, chainId, verifyingContract
     */
    fun hashDomain(domain: JSONObject): ByteArray {
        // EIP712Domain type hash
        val typeHash = keccak256(
            "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
        )

        val nameHash = keccak256(domain.getString("name"))
        val versionHash = keccak256(domain.getString("version"))
        val chainId = encodePadded256(BigInteger(domain.get("chainId").toString()))
        val verifyingContract = encodeAddress(domain.getString("verifyingContract"))

        return Hash.sha3(typeHash + nameHash + versionHash + chainId + verifyingContract)
    }

    /**
     * Hash a struct according to EIP-712.
     *
     * @param primaryType  e.g. "Withdraw"
     * @param message      the message data as JSONObject
     * @param types        all type definitions as JSONObject { "Withdraw": [...], ... }
     */
    fun hashStruct(primaryType: String, message: JSONObject, types: JSONObject): ByteArray {
        val typeString = encodeType(primaryType, types)
        val typeHash = keccak256(typeString)

        val fieldsArray = types.getJSONArray(primaryType)
        var encoded = typeHash

        for (i in 0 until fieldsArray.length()) {
            val field = fieldsArray.getJSONObject(i)
            val fieldName = field.getString("name")
            val fieldType = field.getString("type")
            val value = message.get(fieldName)

            encoded += encodeField(fieldType, value, types)
        }

        return Hash.sha3(encoded)
    }

    /**
     * Encode a single field value to 32-byte ABI encoding.
     */
    private fun encodeField(type: String, value: Any, types: JSONObject): ByteArray {
        return when {
            type == "string" -> keccak256(value.toString())
            type == "bytes" -> keccak256(Numeric.hexStringToByteArray(value.toString()))
            type == "address" -> encodeAddress(value.toString())
            type == "bool" -> {
                val b = when (value) {
                    is Boolean -> if (value) BigInteger.ONE else BigInteger.ZERO
                    is String -> if (value == "true") BigInteger.ONE else BigInteger.ZERO
                    else -> BigInteger.ZERO
                }
                encodePadded256(b)
            }
            type == "bytes32" -> {
                val hex = value.toString().removePrefix("0x")
                Numeric.hexStringToByteArray(hex.padEnd(64, '0'))
            }
            type.startsWith("uint") -> {
                encodePadded256(BigInteger(value.toString()))
            }
            type.startsWith("int") -> {
                val bi = BigInteger(value.toString())
                // Signed int — two's complement in 256 bits
                if (bi.signum() < 0) {
                    val twosComp = BigInteger.ONE.shiftLeft(256).add(bi)
                    encodePadded256(twosComp)
                } else {
                    encodePadded256(bi)
                }
            }
            // Struct type (recursive)
            types.has(type) -> {
                val innerMsg = if (value is JSONObject) value else JSONObject(value.toString())
                hashStruct(type, innerMsg, types)
            }
            // Array type (type[])
            type.endsWith("[]") -> {
                val baseType = type.removeSuffix("[]")
                val arr = value as JSONArray
                var concat = ByteArray(0)
                for (i in 0 until arr.length()) {
                    concat += encodeField(baseType, arr.get(i), types)
                }
                Hash.sha3(concat)
            }
            else -> throw IllegalArgumentException("Unsupported EIP-712 type: $type")
        }
    }

    /**
     * Build the full type string for EIP-712 (including referenced types, sorted).
     * e.g. "Withdraw(address owner,uint256 vaultId,uint256 amount,address to,uint256 nonce,uint256 deadline)"
     */
    private fun encodeType(primaryType: String, types: JSONObject): String {
        val deps = findTypeDependencies(primaryType, types, mutableSetOf())
        deps.remove(primaryType)
        val sortedDeps = deps.sorted()
        val allTypes = listOf(primaryType) + sortedDeps

        val sb = StringBuilder()
        for (typeName in allTypes) {
            val fields = types.getJSONArray(typeName)
            sb.append(typeName).append("(")
            for (i in 0 until fields.length()) {
                if (i > 0) sb.append(",")
                val field = fields.getJSONObject(i)
                sb.append(field.getString("type")).append(" ").append(field.getString("name"))
            }
            sb.append(")")
        }
        return sb.toString()
    }

    private fun findTypeDependencies(
        typeName: String,
        types: JSONObject,
        found: MutableSet<String>
    ): MutableSet<String> {
        if (found.contains(typeName)) return found
        if (!types.has(typeName)) return found

        found.add(typeName)
        val fields = types.getJSONArray(typeName)
        for (i in 0 until fields.length()) {
            val fieldType = fields.getJSONObject(i).getString("type")
                .removeSuffix("[]") // handle arrays
            findTypeDependencies(fieldType, types, found)
        }
        return found
    }

    // ──── Helpers ────

    private fun keccak256(input: String): ByteArray {
        return Hash.sha3(input.toByteArray(StandardCharsets.UTF_8))
    }

    private fun keccak256(input: ByteArray): ByteArray {
        return Hash.sha3(input)
    }

    private fun encodePadded256(value: BigInteger): ByteArray {
        val hex = value.toString(16).padStart(64, '0')
        return Numeric.hexStringToByteArray(hex)
    }

    private fun encodeAddress(addr: String): ByteArray {
        val clean = addr.removePrefix("0x").lowercase().padStart(64, '0')
        return Numeric.hexStringToByteArray(clean)
    }
}
