package io.github.trafgals.dmid.core

import java.io.OutputStream

/** Where to post, and the name to post under. Both can be read by anyone. */
class Posting(groups: List<String>, val from: String = "dmid <poster@dmid.invalid>") {
	val groups: List<String> = ArrayList(groups) // the caller may change its own
	init {
		require(this.groups.isNotEmpty()) { "The name of a newsgroup is missing" }
		// These become lines of an article, where a line break would start another one.
		for(g in this.groups) require(GROUP.matches(g)) { "\"$g\" is not the name of a newsgroup" }
		require('@' in from && from.none { it < ' ' || it == '\u007f' }) { "The sender should look like: name <address@example.com>" }
	}
	internal companion object { val GROUP = Regex("[A-Za-z0-9][A-Za-z0-9+_.-]{0,99}") }
}

/** An article as it goes to the server. [sealed] has its encrypted content in the first [size] bytes. */
class Article(sealer: Sealer, type: Char, index: Int, attempt: Int, private val sealed: ByteArray, private val size: Int, posting: Posting) {
	private val address = sealer.address(type, index, attempt)
	private val name = address.substring(0, 32) // says nothing that the Message-ID does not
	val id = Sealer.messageId(address)
	private val head = "From: ${posting.from}\r\nNewsgroups: ${posting.groups.joinToString(",")}\r\nSubject: $name\r\nMessage-ID: $id\r\n\r\n"

	/** [onwritten]: see [YEnc.encode]. */
	fun writeTo(out: OutputStream, onwritten: (Int) -> Unit = {}) {
		out.write(head.toByteArray())
		YEnc.encode(sealed, size, name, out, onwritten)
	}
}
