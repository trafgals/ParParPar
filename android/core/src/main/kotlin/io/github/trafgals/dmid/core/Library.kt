package io.github.trafgals.dmid.core

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.time.DateTimeException
import java.time.LocalDate
import java.util.zip.GZIPInputStream
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

private const val MAX_REVISIONS = 4096
private const val MAX_FILES = 10_000
private const val MAX_CATALOGUE = 8L shl 20
private const val MAX_TEXT = 16 shl 20
internal const val MAX_COVER = 1L shl 20
internal const val MAX_TITLE = 500
private const val MAX_DETAILS = 100
private const val MAX_DETAIL_NAME = 100
private const val MAX_DETAIL_VALUE = 10_000

private val STEPS = Numbered.steps(2048)

/** The library cannot be shown, for a reason that has nothing to do with the connection. */
class LibraryException(message: String) : IOException(message)

/** That a file is a version of a program, for which [system], and what the SHA-256 of it is. docs/dmid/PROTOCOL.md section 11. */
class Release(val system: String, val version: String, val sha256: String)

/**
 * One file of a library. [title] is empty if it has none, [duration] in seconds and 0 if it is not known. If it is part of
 * a [series], it can have a [season] and an [episode]. For a [sound] these are the album, the disc and the track, and
 * [artist] is who made it. [date] is when it was filmed, by the clock there: "2026-05-03" or "2026-05-03T14:22:05".
 * [place] is where: latitude and longitude in degrees.
 */
class LibraryFile(val link: Link, val title: String, val cover: Link?, val details: List<Pair<String, String>>, val duration: Long,
		val series: String? = null, val season: Int? = null, val episode: Int? = null, val date: String? = null, val place: Pair<Double, Double>? = null, val release: Release? = null, val artist: String? = null) {
	/** Whether there is only something to hear in it. */
	val sound = Names.isSound(link.name)
	private val text by lazy { (listOf(title, link.name, series.orEmpty(), artist.orEmpty(), number.orEmpty(), date.orEmpty()) + details.flatMap { it.toList() }).joinToString("\n").lowercase() }
	/** Whether all words of a search are in its title or details. */
	fun matches(words: List<String>) = words.all { it in text }
	/** For example "S1 E2", or "Disc 1, Track 2". Null if it has no number. */
	val number: String? get() = (if(sound) listOfNotNull(season?.let { "Disc $it" }, episode?.let { "Track $it" }).joinToString(", ") else listOfNotNull(season?.let { "S$it" }, episode?.let { "E$it" }).joinToString(" ")).ifEmpty { null }
}

/** Many files behind one link. [hash] stands for all that is in the list. docs/dmid/PROTOCOL.md section 8. */
class Library(val revision: Int, val title: String, val cover: Link?, val details: List<Pair<String, String>>, val files: List<LibraryFile>, val hash: String = "") {
	/** The files of a series in their order: by seasons, and in them by episodes. What is outside the seasons (0) comes last. */
	fun parts(series: String): List<LibraryFile> = files.filter { it.series == series }.sortedWith(compareBy({ if(it.season == 0) Int.MAX_VALUE else it.season ?: 1 }, { it.episode ?: Int.MAX_VALUE }))
	/** What begins by itself after a file: the next part of its series, or the next piece of music. Null if nothing does. */
	fun after(id: String): LibraryFile? = next(id)?.takeIf { if(files.any { f -> f.link.id == id && f.sound }) it.sound else it.series != null }
	/** What to offer after a file: the next part of its series, or if it is in none, what comes next in the library. */
	fun next(id: String): LibraryFile? {
		val file = files.firstOrNull { it.link.id == id } ?: return null; val all = if(file.series != null) parts(file.series) else files.filter { it.series == null }
		return all.getOrNull(all.indexOf(file) + 1)
	}

	/** What can be heard together with a file, in its order: the album, or all music that is in none. */
	fun songs(id: String): List<LibraryFile> {
		val file = files.firstOrNull { it.link.id == id } ?: return listOf()
		return (if(file.series != null) parts(file.series) else files.filter { it.series == null }).filter { it.sound }
	}

	/** What stands for something in the library: a [One] file, [All] parts of a series, or the beginning of a [Season], which is 0 for what is outside of them. */
	sealed class Card {
		class One(val file: LibraryFile) : Card()
		class All(val series: String, val parts: List<LibraryFile>) : Card()
		class Season(val number: Int) : Card()
	}
	/** What there is to see as long as nobody searches or sorts: all files, but only one card for each series. Or the parts of one [series], by their seasons. */
	fun cards(series: String? = null): List<Card> {
		val seasons = HashSet<Int>(); val met = HashSet<String>()
		if(series != null) return parts(series).flatMap { f -> listOfNotNull(f.season?.takeIf(seasons::add)?.let { Card.Season(it) }, Card.One(f)) }
		val several = files.groupingBy { it.series }.eachCount().filter { it.key != null && it.value > 1 }
		return files.mapNotNull { f -> if(f.series !in several) Card.One(f) else if(met.add(f.series!!)) Card.All(f.series, parts(f.series)) else null }
	}

	/** An article that leads to a list. */
	internal class Head(val revision: Int, val catalogue: Link, val hash: String)

	companion object {
		/** An album is a series of sounds. */
		fun isAlbum(parts: List<LibraryFile>) = parts.isNotEmpty() && parts.all { it.sound }
		/** Who made an album: the same for all of it, perhaps with a guest here and there. Empty if nobody says so, null for several. */
		fun artist(parts: List<LibraryFile>): String? {
			val all = parts.mapNotNull { it.artist }; val first = all.minByOrNull { it.length } ?: return ""
			return first.takeIf { all.all { a -> a == first || (a.startsWith(first) && a[first.length].let { it.isWhitespace() || it in ",;&/(" }) } }
		}
		/** What is true for all of them. */
		fun common(parts: List<LibraryFile>): List<Pair<String, String>> = parts.firstOrNull()?.details.orEmpty().filter { d -> parts.all { d in it.details } }

		private val POINT_PREFIX = "3059301306072a8648ce3d020106082a8648ce3d030107034200".chunked(2).map { it.toInt(16).toByte() }.toByteArray()
		private val HASH = Regex("[0-9a-f]{64}")
		private val DATE = Regex("(\\d{4}-\\d\\d-\\d\\d)(?:T([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?)?")
		private val SYSTEM = Regex("[a-z0-9-]{1,40}")
		// Nothing that could change how other text on the screen reads.
		private val ODD = Regex("[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]")
		private val LINE_END = Regex("\\r\\n?")
		private val SPACE = Regex("\\s+")

		fun clean(s: String): String = s.replace(LINE_END, "\n").replace(ODD, "").trim()
		fun oneLine(s: String): String = clean(s).replace(SPACE, " ")

		internal fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

		/** Reads what an article says. Null if it is not from the owner of the library, or not for this [revision]. */
		internal fun openHead(link: LibraryLink, revision: Int, plain: ByteArray): Head? {
			if(plain.size !in 67..4096) return null
			val point = plain.copyOf(65); val signed = 66 + (plain[65].toInt() and 255)
			if(signed >= plain.size || !sha256(point).contentEquals(link.key)) return null
			val json = plain.copyOfRange(signed, plain.size)
			try {
				val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(POINT_PREFIX + point))
				val right = Signature.getInstance("SHA256withECDSA").run {
					initVerify(key)
					update("dmid-library-v1:$revision:".toByteArray(Charsets.US_ASCII))
					update(json)
					verify(plain, 66, signed - 66)
				}
				if(!right) return null
				val raw = JSONObject(json.toString(Charsets.UTF_8))
				val catalogue = Link.parse(raw.opt("catalogue") as? String ?: return null)
				val hash = raw.opt("sha256") as? String ?: return null
				return if(HASH.matches(hash) && catalogue.length <= MAX_CATALOGUE) Head(revision, catalogue, hash) else null
			} catch(e: GeneralSecurityException) { return null } catch(e: JSONException) { return null } catch(e: LinkException) { return null }
		}

		/**
		 * Finds the newest list, beginning with revision [from], which was the newest once. Null if there is none.
		 * An exception means that this is not certain.
		 */
		internal fun newest(link: LibraryLink, pool: Pool, from: Int, wanted: () -> Boolean): Head? =
			Numbered(Sealer(link), 'h', STEPS, MAX_REVISIONS, { it.revision }) { revision, plain -> openHead(link, revision, plain) }.newest(pool, from, wanted = wanted)

		/** Reads all of a small upload. */
		fun readAll(link: Link, pool: Pool, priority: Int, wanted: () -> Boolean): ByteArray =
			Reader(link, pool, minOf(48L shl 20, Runtime.getRuntime().maxMemory() / 3)).use { reader ->
				val chunks = Layout(link).chunks; val out = ByteArray(link.length.toInt())
				val hands = minOf(chunks, pool.server.connections * 2)
				inParallel(hands) { hand ->
					for(i in hand until chunks step hands) reader.chunk(i, priority, wanted).copyInto(out, i * link.chunkSize)
				}?.let { throw it }
				out
			}

		internal fun unzip(data: ByteArray, most: Int = MAX_TEXT): String? = try {
			GZIPInputStream(ByteArrayInputStream(data)).use { zip ->
				val out = ByteArrayOutputStream(); val part = ByteArray(65536)
				while(true) {
					val n = zip.read(part)
					if(n < 0) break
					out.write(part, 0, n)
					if(out.size() > most) return null
				}
				out.toByteArray().toString(Charsets.UTF_8)
			}
		} catch(e: IOException) { null }

		/**
		 * The library as it is now. [known] is the newest revision seen so far. [current] is an earlier
		 * result, which is returned if nothing has changed. Gives up if [wanted] turns false.
		 */
		fun fetch(link: LibraryLink, pool: Pool, known: Int, current: Library?, wanted: () -> Boolean): Library {
			val head = newest(link, pool, known, wanted)
				?: throw LibraryException("Nothing was found for this library. It may not be published yet, or be gone from this news server")
			// The number alone is not enough: the owner can use it again, once the articles of an old list are gone.
			if(head.revision == current?.revision && head.hash == current.hash) return current
			val data = try { readAll(head.catalogue, pool, 0, wanted) } catch(e: LostDataException) {
				throw LibraryException("The list of this library is lost: too many of its articles are missing. Its owner can publish it again")
			}
			if(sha256(data).joinToString("") { "%02x".format(it) } != head.hash)
				throw LibraryException("The list of this library is damaged. Its owner can publish it again")
			return try { unzip(data)?.let { parse(it, head.revision, oneLine(link.name), head.hash) } } catch(e: OutOfMemoryError) { null }
				?: throw LibraryException("The list of this library cannot be read")
		}

		private fun isDate(s: String): Boolean {
			val day = DATE.matchEntire(s)?.groupValues?.get(1) ?: return false
			return try { LocalDate.parse(day); true } catch(e: DateTimeException) { false }
		}

		/** Reads a list. It is untrusted input, like a link: what does not make sense is left out. Null if it is not a list at all. */
		fun parse(text: String, revision: Int, name: String, hash: String = ""): Library? {
			val raw = try { JSONObject(text) } catch(e: JSONException) { return null } catch(e: StackOverflowError) { return null }
			val listed = raw.optJSONArray("files") ?: return null
			fun link(o: JSONObject, key: String): Link? = (o.opt(key) as? String)?.let { try { Link.parse(it) } catch(e: LinkException) { null } }
			fun cover(o: JSONObject) = link(o, "cover")?.takeIf { it.length <= MAX_COVER }
			fun title(o: JSONObject, other: String) = (o.opt("title") as? String)?.let { oneLine(it).take(MAX_TITLE) }?.ifEmpty { null } ?: other
			fun details(o: JSONObject): List<Pair<String, String>> {
				val all = o.optJSONArray("details") ?: JSONArray()
				return (0 until all.length()).asSequence().mapNotNull { all.optJSONArray(it) }.mapNotNull { d ->
					val key = (d.opt(0) as? String)?.let(::oneLine); val value = (d.opt(1) as? String)?.let(::clean)
					if(d.length() != 2 || key.isNullOrEmpty() || value.isNullOrEmpty() || key.length > MAX_DETAIL_NAME || value.length > MAX_DETAIL_VALUE) null
					else Pair(key, value)
				}.take(MAX_DETAILS).toList()
			}
			val files = (0 until listed.length()).asSequence().mapNotNull { listed.optJSONObject(it) }.mapNotNull { o ->
				val l = link(o, "link") ?: return@mapNotNull null
				val seconds = (o.opt("duration") as? Number)?.toDouble() ?: 0.0
				fun number(key: String) = (o.opt(key) as? Number)?.toDouble()?.takeIf { it in 0.0..100_000.0 && it % 1 == 0.0 }?.toInt()
				fun name(key: String) = (o.opt(key) as? String)?.let { oneLine(it).take(MAX_TITLE) }?.ifEmpty { null }
				val series = name("series")
				val place = o.optJSONArray("place")?.takeIf { it.length() == 2 }?.let { a -> List(2) { (a.opt(it) as? Number)?.toDouble() } }
				val release = o.optJSONObject("release")?.let { r ->
					fun said(key: String, how: Regex) = (r.opt(key) as? String)?.takeIf(how::matches)
					Release(said("for", SYSTEM) ?: return@let null, said("version", Updates.VERSION) ?: return@let null, said("sha256", HASH) ?: return@let null)
				}
				LibraryFile(l, title(o, oneLine(l.name)), cover(o), details(o), if(seconds in 1.0..1e8 && seconds % 1 == 0.0) seconds.toLong() else 0,
					series, series?.let { number("season") }, series?.let { number("episode") }, (o.opt("date") as? String)?.takeIf(::isDate),
					place?.let { (north, east) -> if(north != null && east != null && north in -90.0..90.0 && east in -180.0..180.0) Pair(north, east) else null }, release, name("artist"))
			}.distinctBy { it.link.id }.take(MAX_FILES).toList()
			return Library(revision, title(raw, name), cover(raw), details(raw), files, hash)
		}
	}
}
