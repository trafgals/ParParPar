package io.github.trafgals.dmid.core

import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

const val MAX_ATTEMPTS = 5

/** Keys, Message-IDs and encryption. docs/dmid/PROTOCOL.md sections 4 and 5, 8 for libraries, and 10 for notes. */
class Sealer private constructor(secret: ByteArray, private val scheme: String, private val layout: String) {
	constructor(link: Link) : this(link.salt, "dmid", ":${link.length}:${link.chunkSize}:${link.groupData}:${link.groupRepair}")
	constructor(link: LibraryLink) : this(link.key, "dmid-library", "")
	constructor(link: SyncLink) : this(link.key, "dmid-sync", "")

	private val addressKey: ByteArray
	private val encryptionKey: SecretKeySpec
	private val nonceKey: SecretKeySpec

	init {
		// HKDF-SHA256 with an empty salt, which HMAC treats like zeros.
		val prk = hmac(ByteArray(32), secret)
		fun sub(info: String) = hmac(prk, info.toByteArray(Charsets.US_ASCII) + 1)
		addressKey = sub("$scheme-addressing-v1")
		encryptionKey = SecretKeySpec(sub("$scheme-encryption-v1"), "AES")
		nonceKey = SecretKeySpec(sub("$scheme-nonce-v1"), "HmacSHA256")
	}

	/** 64 hex digits. The Message-ID is made from the two halves. */
	fun address(type: Char, index: Int, attempt: Int): String {
		val h = hmac(addressKey, "$type:$index:$attempt".toByteArray(Charsets.US_ASCII))
		return buildString(64) { for(b in h) append(HEX[b.toInt() shr 4 and 15]).append(HEX[b.toInt() and 15]) }
	}
	fun messageId(type: Char, index: Int, attempt: Int): String = messageId(address(type, index, attempt))

	private fun context(type: Char, index: Int) = "$scheme-v1:$type:$index$layout".toByteArray(Charsets.US_ASCII)

	/**
	 * Encrypts in place, to save memory: [data] has [length] bytes of content after the first [BEFORE], and
	 * room for [AFTER] more behind them.
	 */
	fun seal(type: Char, index: Int, data: ByteArray, length: Int) {
		val context = context(type, index)
		// The nonce comes from the content. Posting the same again makes the same bytes, and other content under
		// the same number, from a file that has changed, gets another nonce.
		val nonce = Mac.getInstance("HmacSHA256").run {
			init(nonceKey)
			update(context)
			update(0)
			update(data, BEFORE, length)
			doFinal().copyOf(BEFORE)
		}
		nonce.copyInto(data)
		// A new one each time: one that was used before refuses to make the same article again.
		val c = Cipher.getInstance("AES/GCM/NoPadding")
		c.init(Cipher.ENCRYPT_MODE, encryptionKey, GCMParameterSpec(AFTER * 8, nonce))
		c.updateAAD(context)
		c.doFinal(data, BEFORE, length, data, BEFORE)
	}
	fun seal(type: Char, index: Int, plain: ByteArray): ByteArray =
		ByteArray(BEFORE + plain.size + AFTER).also { plain.copyInto(it, BEFORE); seal(type, index, it, plain.size) }

	/** The content of an article, or null if it is not authentic. */
	fun open(type: Char, index: Int, sealed: ByteArray): ByteArray? {
		if(sealed.size < BEFORE + AFTER) return null
		val c = Cipher.getInstance("AES/GCM/NoPadding")
		c.init(Cipher.DECRYPT_MODE, encryptionKey, GCMParameterSpec(AFTER * 8, sealed, 0, BEFORE))
		c.updateAAD(context(type, index))
		return try { c.doFinal(sealed, BEFORE, sealed.size - BEFORE) } catch(e: GeneralSecurityException) { null }
	}

	private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
		Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }

	companion object {
		private const val HEX = "0123456789abcdef"
		/** What encryption puts around the content: the nonce, and the authentication tag. */
		const val BEFORE = 12
		const val AFTER = 16

		fun messageId(address: String) = "<${address.substring(0, 32)}@${address.substring(32)}.invalid>"
	}
}
