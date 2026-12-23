package io.github.trafgals.dmid.core

import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

const val MAX_ATTEMPTS = 5

/** Keys, Message-IDs and decryption. docs/dmid/PROTOCOL.md sections 4 and 5. */
class Sealer(private val link: Link) {
	private val addressKey: ByteArray
	private val encryptionKey: SecretKeySpec

	init {
		// HKDF-SHA256 with an empty salt, which HMAC treats like zeros.
		val prk = hmac(ByteArray(32), link.salt)
		fun sub(info: String) = hmac(prk, info.toByteArray(Charsets.US_ASCII) + 1)
		addressKey = sub("dmid-addressing-v1")
		encryptionKey = SecretKeySpec(sub("dmid-encryption-v1"), "AES")
	}

	fun messageId(type: Char, index: Int, attempt: Int): String {
		val h = hmac(addressKey, "$type:$index:$attempt".toByteArray(Charsets.US_ASCII)).joinToString("") { "%02x".format(it) }
		return "<${h.substring(0, 32)}@${h.substring(32)}.invalid>"
	}

	/** The content of an article, or null if it is not authentic. */
	fun open(type: Char, index: Int, sealed: ByteArray): ByteArray? {
		if(sealed.size < 28) return null
		val c = Cipher.getInstance("AES/GCM/NoPadding")
		c.init(Cipher.DECRYPT_MODE, encryptionKey, GCMParameterSpec(128, sealed, 0, 12))
		c.updateAAD("dmid-v1:$type:$index:${link.length}:${link.chunkSize}:${link.groupData}:${link.groupRepair}".toByteArray(Charsets.US_ASCII))
		return try { c.doFinal(sealed, 12, sealed.size - 12) } catch(e: GeneralSecurityException) { null }
	}

	private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
		Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }
}
