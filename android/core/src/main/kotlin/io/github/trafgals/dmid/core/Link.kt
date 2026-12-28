package io.github.trafgals.dmid.core

import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

class LinkException(message: String) : Exception(message)

/** What the app can open: a file or a library. */
sealed interface AnyLink {
	/** What the link calls it. Only for display. */
	val name: String
	/** Identifies it, whatever name the link gives it. */
	val id: String get() = canonical().substringBefore("&dn=")
	/** What stands for [id] in notes between devices, and nobody can open. docs/dmid/PROTOCOL.md section 10. */
	val short: String get() = MessageDigest.getInstance("SHA-256").digest(id.toByteArray()).take(8).joinToString("") { "%02x".format(it) }
	fun canonical(): String
}

/** How a file is cut up: bytes of it in each article, data articles in each group, and repair articles for each group. */
class Shape(val chunkSize: Int, val groupData: Int, val groupRepair: Int) {
	companion object {
		/** For files of any kind. */
		val ORIGINAL = Shape(768000, 64, 4)
	}
}

/**
 * The link of a file. Format and limits: docs/dmid/PROTOCOL.md section 2.
 *
 * Small files from the folders of a library share an [upload], which is so many bytes long. Then this stands for [length]
 * bytes of it from [offset] on. No other program knows such a link, and it would lead to the files next to it, so it is
 * never shown or handed on: [shared] says whether it is one.
 */
class Link private constructor(val salt: ByteArray, val length: Long, val chunkSize: Int, val groupData: Int, val groupRepair: Int, override val name: String, val upload: Long, val offset: Long) : AnyLink {
	constructor(salt: ByteArray, length: Long, chunkSize: Int, groupData: Int, groupRepair: Int, name: String) : this(salt, length, chunkSize, groupData, groupRepair, name, length, 0)

	val shared: Boolean get() = length != upload
	/** The upload that the file is in, with everything else that is in there. */
	internal val whole: Link get() = if(shared) Link(salt, upload, chunkSize, groupData, groupRepair, "") else this
	/** One of the files in this upload, which is called [name]. */
	internal fun part(offset: Long, length: Long, name: String): Link {
		require(offset >= 0 && length > 0 && offset <= upload - length) { "a file is not in its upload" }
		return Link(salt, length, chunkSize, groupData, groupRepair, name, upload, offset)
	}
	override fun canonical(): String =
		(if(shared) "$PART$offset:$length:" else "") + "magnet:?xt=urn:dmid:" + Base64.getUrlEncoder().withoutPadding().encodeToString(salt) +
			"&xl=$upload&cs=$chunkSize&gs=$groupData&gp=$groupRepair&v=1" +
			(if(name.isEmpty()) "" else "&dn=" + encode(name))
	/** The parts of the upload that the file is in. */
	internal val chunks: IntRange get() = (offset / chunkSize).toInt()..((offset + length - 1) / chunkSize).toInt()
	/** Calls [take] with what belongs to the file of the [data] of part [i]: where in the file it goes, and where in the data it is. */
	internal inline fun within(i: Int, data: ByteArray, take: (at: Long, data: ByteArray, from: Int, count: Int) -> Unit) {
		val start = i.toLong() * chunkSize; val from = maxOf(offset, start); val to = minOf(offset + length, start + data.size)
		take(from - offset, data, (from - start).toInt(), (to - from).toInt())
	}
	/** Whether the app can count the articles even with all the extra rows that there can be. If not, it does without them. */
	internal val canHaveRows: Boolean get() = countable(upload, chunkSize.toLong(), groupData.toLong(), groupRepair.toLong(), MAX_ROWS)

	companion object {
		private val KNOWN = listOf("xt", "xl", "cs", "gs", "gp", "v", "dn")
		private val OF_SYNC = listOf("n", "ng") // which mean nothing in other links
		private val NUMBER = Regex("0|[1-9][0-9]{0,15}")
		private const val MAX_SAFE = 9007199254740991L // 2^53 - 1
		private const val MAX_TEXT = 16384
		private const val PART = "dmid-part:"
		private val IN_TEXT = Regex("magnet:\\?[^\\s<>\"]*urn(?::|%3A)dmid(?:-(?:library|sync))?(?::|%3A)[^\\s<>\"]+", RegexOption.IGNORE_CASE)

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
			if(isA(SyncLink.KIND, params)) throw LinkException("This link connects your own devices. It belongs in the settings, and does not stand for anything to watch")
			return if(isA(LibraryLink.KIND, params)) LibraryLink.from(params) else from(params)
		}
		fun parse(text: String): Link {
			val link = parseAny(text)
			return link as? Link ?: throw LinkException("This link stands for a library, not for a single file")
		}

		/** Reads what this app has written down itself, see [canonical]. That can also be a file that shares its upload. */
		fun recall(text: String): AnyLink {
			if(!text.startsWith(PART)) return parseAny(text)
			val said = text.substring(PART.length).split(':', limit = 3); val numbers = said.take(2).map { if(NUMBER.matches(it)) it.toLong() else -1 }
			val whole = parse(said.getOrElse(2) { "" })
			return try { whole.part(numbers[0], numbers[1], whole.name) } catch(e: IllegalArgumentException) { throw LinkException("The link is damaged") }
		}

		/** A link for a new upload. No other upload ever has the same. */
		fun create(length: Long, name: String, shape: Shape = Shape.ORIGINAL): Link = shape.run {
			require(allowed(length, chunkSize.toLong(), groupData.toLong(), groupRepair.toLong()) &&
				countable(length, chunkSize.toLong(), groupData.toLong(), groupRepair.toLong(), MAX_ROWS)) { "a size is out of range" }
			Link(ByteArray(32).also { SecureRandom().nextBytes(it) }, length, chunkSize, groupData, groupRepair, name)
		}

		private fun allowed(xl: Long, cs: Long, gs: Long, gp: Long) = xl in 1..MAX_SAFE && cs in 1024..4 * 1024 * 1024 && cs % 8 == 0L &&
			gs in 1..256 && gp in 0..64 && (gs + gp) * cs <= 256L * 1024 * 1024
		/** The number of articles has to fit an Int. Real uploads are far below this. */
		private fun countable(xl: Long, cs: Long, gs: Long, gp: Long, rows: Int = 0): Boolean {
			val chunks = (xl + cs - 1) / cs; val groups = (chunks + gs - 1) / gs
			return chunks + groups * gp + (groups + SET - 1) / SET * rows * (gs + gp) <= Int.MAX_VALUE
		}

		internal fun isA(kind: String, params: Map<String, String>) = params["xt"].orEmpty().startsWith(kind, ignoreCase = true)

		internal fun fields(text: String): Map<String, String> {
			val s = text.trim()
			if(!s.startsWith("magnet:?", ignoreCase = true))
				throw LinkException("This is not a DMID link. It should start with magnet:?xt=urn:dmid")
			val params = HashMap<String, String>()
			val all = s.substring(8).split('&').map { Pair(decode(it.substringBefore('=')), it.substringAfter('=', "")) }
			val sync = all.any { (key, value) -> key == "xt" && decode(value).startsWith(SyncLink.KIND, ignoreCase = true) }
			for((key, value) in all) {
				if(key !in KNOWN && !(sync && key in OF_SYNC)) continue
				if(params.put(key, decode(value)) != null)
					throw LinkException("The link has \"$key\" more than once")
			}
			return params
		}

		internal fun number(params: Map<String, String>, key: String): Long {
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

/**
 * What a person's own devices share: whoever has it reads and writes the notes between them. [note] is the number of
 * one that there was, and [groups] are the newsgroups for them. docs/dmid/PROTOCOL.md section 10.
 */
class SyncLink(val key: ByteArray, val groups: List<String>, val note: Int = 0) {
	init {
		require(groups.size in 1..MAX_GROUPS && groups.all(Posting.GROUP::matches)) { "the newsgroups for the notes are not right" }
	}
	fun canonical(): String = "magnet:?xt=$KIND" + Base64.getUrlEncoder().withoutPadding().encodeToString(key) + "&ng=" + groups.joinToString(",") { it.replace("+", "%2B") } + (if(note > 0) "&n=$note" else "") + "&v=1"
	/** Whether both lead to the same notes. */
	fun same(other: SyncLink?) = other != null && key.contentEquals(other.key)
	fun at(note: Int) = SyncLink(key, groups, note.coerceIn(0, MAX_NOTE))

	companion object {
		internal const val KIND = "urn:dmid-sync:"
		internal const val MAX_NOTE = (1 shl 24) - 1
		const val MAX_GROUPS = 5

		/** For devices that are not connected yet. */
		fun create(groups: List<String>) = SyncLink(ByteArray(32).also { SecureRandom().nextBytes(it) }, groups.take(MAX_GROUPS))
		/** Whether a text is meant to be such a link. */
		fun isOne(text: String): Boolean = try { Link.isA(KIND, Link.fields(text)) } catch(e: LinkException) { false }

		fun parse(text: String): SyncLink {
			val params = Link.fields(text)
			if(Link.isA(LibraryLink.KIND, params)) throw LinkException("This link stands for a library. It does not connect devices")
			if(Link.isA("urn:dmid:", params)) throw LinkException("This link stands for a file. It does not connect devices")
			val key = Link.key(params, KIND); val note = if("n" in params) Link.number(params, "n") else 0
			val groups = params["ng"].orEmpty().split(',')
			if(note > MAX_NOTE || groups.size !in 1..MAX_GROUPS || !groups.all(Posting.GROUP::matches)) throw LinkException("The link is damaged. Check that all of it was copied")
			return SyncLink(key, groups, note.toInt())
		}
	}
}

/** How many extra rows each set of groups can have at most. */
internal const val MAX_ROWS = 16
/** How many groups share their extra rows at most. */
private const val SET = 400

/**
 * Which bytes are in which article. docs/dmid/PROTOCOL.md section 3, and section 9 for the extra rows, of which there are
 * [rows] for each set of groups. The link does not tell how many.
 *
 * All articles are numbered from 0 on: the data, the repair articles, those of the extra rows, and the repair articles of
 * these. An upload can also be seen as a table. Each line of it is a group or, from [groups] on, an extra row. The columns
 * are its data and then, from [groupData] on, its repair articles. If a file shares its upload, all of this is about the
 * whole upload.
 */
class Layout(private val link: Link, val rows: Int = 0) {
	private val length = link.upload
	val chunkSize = link.chunkSize
	val groupData = link.groupData
	val groupRepair = link.groupRepair
	val chunks = ((length + chunkSize - 1) / chunkSize).toInt()
	val groups = ((chunks + groupData - 1L) / groupData).toInt()
	/** The groups are dealt out to the sets in turn, so that a gap in an upload hits all sets alike. */
	val sets = (groups - 1) / SET + 1
	/** How many groups the largest of them has. The others have as many, or one less. */
	val setSize = (groups - 1) / sets + 1
	val lines = groups + sets * rows
	/** Data in the longest line. */
	val columns = groupCount(0)
	private val extra = chunks + groups * groupRepair
	private val extraRepair = extra + sets * rows * columns
	val articles = extraRepair + sets * rows * groupRepair

	fun chunkLength(i: Int): Int = minOf(chunkSize.toLong(), length - i.toLong() * chunkSize).toInt()
	fun groupOf(chunk: Int): Int = chunk / groupData
	fun groupFirst(g: Int): Int = g * groupData
	fun groupCount(line: Int): Int = if(line < groups) minOf(groupData, chunks - line * groupData) else columns
	fun blockLength(line: Int): Int = (chunkLength(if(line < groups) groupFirst(line) else 0) + 7) / 8 * 8

	/** The number of an article among all [articles], and back. */
	fun number(type: Char, index: Int): Int = when(type) {
		'd' -> index
		'p' -> chunks + index
		'x' -> extra + index / groupData * columns + index % groupData
		else -> extraRepair + index
	}
	fun type(number: Int): Char = if(number < chunks) 'd' else if(number < extra) 'p' else if(number < extraRepair) 'x' else 'y'
	fun index(number: Int): Int = when {
		number < chunks -> number
		number < extra -> number - chunks
		number < extraRepair -> (number - extra).let { it / columns * groupData + it % columns }
		else -> number - extraRepair
	}
	/** Whether there is such an article. */
	fun has(type: Char, index: Int): Boolean = when(type) {
		'd' -> index < chunks
		'p' -> index < groups * groupRepair
		'x' -> index / groupData < sets * rows && index % groupData < columns
		else -> index < sets * rows * groupRepair
	}
	/** Its place in the table, and back: -1 where the last group has no more data. */
	fun line(number: Int): Int = when {
		number < chunks -> number / groupData
		number < extra -> (number - chunks) / groupRepair
		number < extraRepair -> groups + (number - extra) / columns
		else -> groups + (number - extraRepair) / groupRepair
	}
	fun column(number: Int): Int = when {
		number < chunks -> number % groupData
		number < extra -> groupData + (number - chunks) % groupRepair
		number < extraRepair -> (number - extra) % columns
		else -> groupData + (number - extraRepair) % groupRepair
	}
	fun at(line: Int, column: Int): Int = when {
		column >= groupData -> (if(line < groups) chunks + line * groupRepair else extraRepair + (line - groups) * groupRepair) + column - groupData
		column >= groupCount(line) -> -1
		line < groups -> line * groupData + column
		else -> extra + (line - groups) * columns + column
	}
	fun articleLength(number: Int): Int = if(number < chunks) chunkLength(number) else blockLength(line(number))
	fun articleLength(type: Char, index: Int): Int = articleLength(number(type, index))

	fun setOf(line: Int): Int = (if(line < groups) line else line - groups) % sets
	/** Where a line stands in its set, and back: -1 if this set has one group less. The extra rows have the places from [setSize] on. */
	fun place(line: Int): Int = if(line < groups) line / sets else setSize + (line - groups) / sets
	fun lineAt(set: Int, place: Int): Int =
		if(place >= setSize) groups + (place - setSize) * sets + set else (place * sets + set).let { if(it < groups) it else -1 }

	/** How many extra rows there should be: one for each hundred groups. A small upload gets none, because even one would be a lot. */
	val usualRows: Int get() = ((setSize + 99) / 100).let { if(it * 10 <= setSize && link.canHaveRows) it else 0 }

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
