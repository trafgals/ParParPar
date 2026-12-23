package io.github.trafgals.dmid.core

import java.io.ByteArrayOutputStream
import java.util.Base64

class LinkException(message: String) : Exception(message)

/** A DMID link. Format and limits: docs/dmid/PROTOCOL.md section 2. */
class Link(val salt: ByteArray, val length: Long, val chunkSize: Int, val groupData: Int, val groupRepair: Int, val name: String) {
	/** Identifies the upload, whatever name the link gives it. */
	val id: String get() = canonical().substringBefore("&dn=")

	fun canonical(): String =
		"magnet:?xt=urn:dmid:" + Base64.getUrlEncoder().withoutPadding().encodeToString(salt) +
			"&xl=$length&cs=$chunkSize&gs=$groupData&gp=$groupRepair&v=1" +
			(if(name.isEmpty()) "" else "&dn=" + encode(name))

	companion object {
		private val KNOWN = listOf("xt", "xl", "cs", "gs", "gp", "v", "dn")
		private val NUMBER = Regex("0|[1-9][0-9]{0,15}")
		private const val MAX_SAFE = 9007199254740991L // 2^53 - 1
		private const val MAX_TEXT = 16384
		private val IN_TEXT = Regex("magnet:\\?[^\\s<>\"]*urn(?::|%3A)dmid(?::|%3A)[^\\s<>\"]+", RegexOption.IGNORE_CASE)

		/** Finds a link in shared or pasted text, which may hold other words too, and punctuation right after the link. */
		fun find(text: String): String? {
			// The limit keeps text that was made to take long from doing so.
			val s = IN_TEXT.find(text.take(MAX_TEXT))?.value ?: return null
			// A name can end the link, and itself end like "Look!" or "clip (1)".
			val named = s.substringAfterLast('&').startsWith("dn=")
			var unopened = s.count { it == ')' } - s.count { it == '(' }
			return s.dropLastWhile { c ->
				c in ".,;:?]}\u2019\u201d\u00bb" || (!named && c in "!'") || (c == ')' && unopened-- > 0)
			}
		}

		fun parse(text: String): Link {
			val s = text.trim()
			if(!s.startsWith("magnet:?", ignoreCase = true))
				throw LinkException("This is not a DMID link. It should start with magnet:?xt=urn:dmid:")
			val params = HashMap<String, String>()
			for(part in s.substring(8).split('&')) {
				val key = decode(part.substringBefore('='))
				if(key !in KNOWN) continue
				if(params.put(key, decode(part.substringAfter('=', ""))) != null)
					throw LinkException("The link has \"$key\" more than once")
			}
			val xt = params["xt"] ?: ""
			if(!xt.startsWith("urn:dmid:", ignoreCase = true))
				throw LinkException("This is a magnet link of another kind, not a DMID link")
			fun number(key: String): Long {
				val v = params[key] ?: throw LinkException("The link is incomplete: \"$key\" is missing. Check that all of it was copied")
				if(!NUMBER.matches(v)) throw LinkException("The link is damaged: \"$key\" is not a number")
				return v.toLong()
			}
			if(number("v") != 1L) throw LinkException("This link needs a newer version of the app")
			val key = xt.substring(9)
			val salt = try { Base64.getUrlDecoder().decode(key) } catch(e: IllegalArgumentException) { ByteArray(0) }
			if(salt.size != 32 || Base64.getUrlEncoder().withoutPadding().encodeToString(salt) != key)
				throw LinkException("The link is damaged: its key should be 43 characters. Check that all of it was copied")

			val xl = number("xl"); val cs = number("cs"); val gs = number("gs"); val gp = number("gp")
			if(xl < 1 || xl > MAX_SAFE || cs < 1024 || cs > 4 * 1024 * 1024 || cs % 8 != 0L || gs < 1 || gs > 256 || gp > 64 ||
				(gs + gp) * cs > 256L * 1024 * 1024) throw LinkException("The link is damaged: a number in it is out of range")
			// The number of articles has to fit an Int. Real uploads are far below this.
			if((xl + cs - 1) / cs * (gs + gp) / gs > Int.MAX_VALUE) throw LinkException("This file is too large for the app")
			return Link(salt, xl, cs.toInt(), gs.toInt(), gp.toInt(), params["dn"] ?: "")
		}

		/** Lenient on purpose: only the name can hold odd bytes, and it is just for display. */
		private fun decode(s: String): String {
			val out = ByteArrayOutputStream()
			var i = 0
			while(i < s.length) {
				val hex = if(s[i] == '%' && i + 2 < s.length && s[i + 1].digitToIntOrNull(16) != null) s[i + 2].digitToIntOrNull(16)?.plus(s[i + 1].digitToInt(16) * 16) else null
				if(hex != null) {
					out.write(hex)
					i += 3
				} else {
					val cp = s.codePointAt(i)
					if(cp == '+'.code) out.write(' '.code) else out.write(String(Character.toChars(cp)).toByteArray())
					i += Character.charCount(cp)
				}
			}
			return out.toByteArray().toString(Charsets.UTF_8)
		}

		private fun encode(s: String): String = buildString {
			for(b in s.toByteArray()) {
				val c = b.toInt() and 255
				if(c < 128 && (c.toChar().isLetterOrDigit() || c.toChar() in "-_.!~*'()")) append(c.toChar())
				else append('%').append("%02X".format(c))
			}
		}
	}
}

/** Which bytes are in which article. docs/dmid/PROTOCOL.md section 3. */
class Layout(link: Link) {
	private val length = link.length
	val chunkSize = link.chunkSize
	private val groupData = link.groupData
	val groupRepair = link.groupRepair
	val chunks = ((length + chunkSize - 1) / chunkSize).toInt()

	fun chunkLength(i: Int): Int = minOf(chunkSize.toLong(), length - i.toLong() * chunkSize).toInt()
	fun groupOf(chunk: Int): Int = chunk / groupData
	fun groupFirst(g: Int): Int = g * groupData
	fun groupCount(g: Int): Int = minOf(groupData, chunks - g * groupData)
	fun blockLength(g: Int): Int = (chunkLength(groupFirst(g)) + 7) / 8 * 8
	fun articleLength(type: Char, index: Int): Int = if(type == 'd') chunkLength(index) else blockLength(index / groupRepair)
}
