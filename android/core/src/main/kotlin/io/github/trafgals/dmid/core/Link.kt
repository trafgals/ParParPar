package io.github.trafgals.dmid.core

import java.io.ByteArrayOutputStream
import java.security.SecureRandom
import java.util.Base64

class LinkException(message: String) : Exception(message)

/** What the app can open: a file or a library. */
sealed interface AnyLink {
	/** What the link calls it. Only for display. */
	val name: String
	/** Identifies it, whatever name the link gives it. */
	val id: String get() = canonical().substringBefore("&dn=")
	fun canonical(): String
}

/** How a file is cut up: bytes of it in each article, data articles in each group, and repair articles for each group. */
class Shape(val chunkSize: Int, val groupData: Int, val groupRepair: Int) {
	companion object {
		/** For files of any kind. */
		val ORIGINAL = Shape(768000, 64, 4)
	}
}

/** The link of a file. Format and limits: docs/dmid/PROTOCOL.md section 2. */
class Link(val salt: ByteArray, val length: Long, val chunkSize: Int, val groupData: Int, val groupRepair: Int, override val name: String) : AnyLink {
	override fun canonical(): String =
		"magnet:?xt=urn:dmid:" + Base64.getUrlEncoder().withoutPadding().encodeToString(salt) +
			"&xl=$length&cs=$chunkSize&gs=$groupData&gp=$groupRepair&v=1" +
			(if(name.isEmpty()) "" else "&dn=" + encode(name))

	companion object {
		private val KNOWN = listOf("xt", "xl", "cs", "gs", "gp", "v", "dn")
		private val NUMBER = Regex("0|[1-9][0-9]{0,15}")
		private const val MAX_SAFE = 9007199254740991L // 2^53 - 1
		private const val MAX_TEXT = 16384
		private val IN_TEXT = Regex("magnet:\\?[^\\s<>\"]*urn(?::|%3A)dmid(?:-library)?(?::|%3A)[^\\s<>\"]+", RegexOption.IGNORE_CASE)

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

		/** Reads the link of a file or of a library. */
		fun parseAny(text: String): AnyLink {
			val params = fields(text)
			return if(isLibrary(params)) LibraryLink.from(params) else from(params)
		}
		fun parse(text: String): Link {
			val params = fields(text)
			if(isLibrary(params)) throw LinkException("This link stands for a library, not for a single file")
			return from(params)
		}

		/** A link for a new upload. No other upload ever has the same. */
		fun create(length: Long, name: String, shape: Shape = Shape.ORIGINAL): Link = shape.run {
			require(allowed(length, chunkSize.toLong(), groupData.toLong(), groupRepair.toLong()) &&
				countable(length, chunkSize.toLong(), groupData.toLong(), groupRepair.toLong())) { "a size is out of range" }
			Link(ByteArray(32).also { SecureRandom().nextBytes(it) }, length, chunkSize, groupData, groupRepair, name)
		}

		private fun allowed(xl: Long, cs: Long, gs: Long, gp: Long) = xl in 1..MAX_SAFE && cs in 1024..4 * 1024 * 1024 && cs % 8 == 0L &&
			gs in 1..256 && gp in 0..64 && (gs + gp) * cs <= 256L * 1024 * 1024
		/** The number of articles has to fit an Int. Real uploads are far below this. */
		private fun countable(xl: Long, cs: Long, gs: Long, gp: Long) = ((xl + cs - 1) / cs).let { it + (it + gs - 1) / gs * gp } <= Int.MAX_VALUE

		private fun isLibrary(params: Map<String, String>) = params["xt"].orEmpty().startsWith(LibraryLink.KIND, ignoreCase = true)

		private fun fields(text: String): Map<String, String> {
			val s = text.trim()
			if(!s.startsWith("magnet:?", ignoreCase = true))
				throw LinkException("This is not a DMID link. It should start with magnet:?xt=urn:dmid")
			val params = HashMap<String, String>()
			for(part in s.substring(8).split('&')) {
				val key = decode(part.substringBefore('='))
				if(key !in KNOWN) continue
				if(params.put(key, decode(part.substringAfter('=', ""))) != null)
					throw LinkException("The link has \"$key\" more than once")
			}
			return params
		}

		private fun number(params: Map<String, String>, key: String): Long {
			val v = params[key] ?: throw LinkException("The link is incomplete: \"$key\" is missing. Check that all of it was copied")
			if(!NUMBER.matches(v)) throw LinkException("The link is damaged: \"$key\" is not a number")
			return v.toLong()
		}

		/** The 32 bytes that follow [kind] in the link. */
		internal fun key(params: Map<String, String>, kind: String): ByteArray {
			val xt = params["xt"] ?: ""
			if(!xt.startsWith(kind, ignoreCase = true)) throw LinkException("This is a magnet link of another kind, not a DMID link")
			if(number(params, "v") != 1L) throw LinkException("This link needs a newer version of the app")
			val text = xt.substring(kind.length)
			val key = try { Base64.getUrlDecoder().decode(text) } catch(e: IllegalArgumentException) { ByteArray(0) }
			if(key.size != 32 || Base64.getUrlEncoder().withoutPadding().encodeToString(key) != text)
				throw LinkException("The link is damaged: its key should be 43 characters. Check that all of it was copied")
			return key
		}

		private fun from(params: Map<String, String>): Link {
			val salt = key(params, "urn:dmid:")
			fun number(key: String) = number(params, key)
			val xl = number("xl"); val cs = number("cs"); val gs = number("gs"); val gp = number("gp")
			if(!allowed(xl, cs, gs, gp)) throw LinkException("The link is damaged: a number in it is out of range")
			if(!countable(xl, cs, gs, gp)) throw LinkException("This file is too large for the app")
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

		internal fun encode(s: String): String = buildString {
			for(b in s.toByteArray()) {
				val c = b.toInt() and 255
				if(c < 128 && (c.toChar().isLetterOrDigit() || c.toChar() in "-_.!~*'()")) append(c.toChar())
				else append('%').append("%02X".format(c))
			}
		}
	}
}

/** The link of a library. docs/dmid/PROTOCOL.md section 8. */
class LibraryLink(val key: ByteArray, override val name: String) : AnyLink {
	override fun canonical(): String =
		"magnet:?xt=$KIND" + Base64.getUrlEncoder().withoutPadding().encodeToString(key) + "&v=1" + (if(name.isEmpty()) "" else "&dn=" + Link.encode(name))

	companion object {
		internal const val KIND = "urn:dmid-library:"
		internal fun from(params: Map<String, String>) = LibraryLink(Link.key(params, KIND), params["dn"] ?: "")
	}
}

/** Which bytes are in which article. docs/dmid/PROTOCOL.md section 3. */
class Layout(link: Link) {
	private val length = link.length
	val chunkSize = link.chunkSize
	private val groupData = link.groupData
	val groupRepair = link.groupRepair
	val chunks = ((length + chunkSize - 1) / chunkSize).toInt()
	val groups = ((chunks + groupData - 1L) / groupData).toInt()
	/** The data articles, and after them the repair articles. */
	val articles = chunks + groups * groupRepair

	fun chunkLength(i: Int): Int = minOf(chunkSize.toLong(), length - i.toLong() * chunkSize).toInt()
	fun groupOf(chunk: Int): Int = chunk / groupData
	fun groupFirst(g: Int): Int = g * groupData
	fun groupCount(g: Int): Int = minOf(groupData, chunks - g * groupData)
	fun blockLength(g: Int): Int = (chunkLength(groupFirst(g)) + 7) / 8 * 8
	fun articleLength(type: Char, index: Int): Int = if(type == 'd') chunkLength(index) else blockLength(index / groupRepair)
	/** The number of an article among all [articles], and back. */
	fun number(type: Char, index: Int): Int = if(type == 'd') index else chunks + index
	fun type(number: Int): Char = if(number < chunks) 'd' else 'p'
	fun index(number: Int): Int = if(number < chunks) number else number - chunks
	fun articleLength(number: Int): Int = articleLength(type(number), index(number))

	/** The bytes that these chunks are, as few ranges as possible. */
	fun ranges(chunks: Collection<Int>): List<LongRange> {
		val out = ArrayList<LongRange>()
		for(i in chunks.sorted()) {
			val from = i.toLong() * chunkSize; val to = from + chunkLength(i) - 1
			if(out.isNotEmpty() && out.last().last == from - 1) out[out.size - 1] = out.last().first..to
			else out.add(from..to)
		}
		return out
	}
}
