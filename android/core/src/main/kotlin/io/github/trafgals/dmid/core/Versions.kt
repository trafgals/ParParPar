package io.github.trafgals.dmid.core

import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReferenceArray
import kotlin.concurrent.thread
import kotlin.math.floor
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

internal const val MAX_LISTS = 8
internal const val MAX_VERSIONS = 16
internal const val MAX_STILLS = 5000
private const val MAX_LIST_BYTES = 256 * 1024
private const val MAX_SUBTITLES = 64
private const val MAX_SUBTITLE_BYTES = 4L shl 20
internal const val MAX_SOUNDS = 16

/** What tells a sound track or subtitles from others. Each is empty if nothing is known. */
class Spoken(val language: String, val title: String) {
	companion object {
		private val LANGUAGE = Regex("[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,4}")
		/** What a file or a list says of itself can be anything. */
		fun of(language: String?, title: String?) = Spoken(language?.takeIf(LANGUAGE::matches).orEmpty(), title?.let { Library.oneLine(it).take(200) }.orEmpty())
	}
}

/** Something that can be played: the original or a smaller version of it. [bitrate] is 0 if it is not known. [sounds] are its sound tracks, if there are several. */
class Version(val link: Link, val width: Int, val height: Int, val bitrate: Long, val sounds: List<Spoken> = listOf()) {
	/** For example "480p", or null if the size is not known. */
	val label: String? get() = if(width > 0 && height > 0) "${minOf(width, height)}p" else null
}

/** WebVTT. [forced]: only what is needed to understand a film whose sound is in that language. */
class Subtitles(val link: Link, val what: Spoken, val forced: Boolean) {
	/** The text of it. Something else than subtitles is the same as an empty one. */
	fun fetch(pool: Pool, wanted: () -> Boolean): String {
		val text = Library.readAll(link, pool, 1, wanted).toString(Charsets.UTF_8)
		return if(BEGINNING.containsMatchIn(text)) text else NONE
	}
	companion object {
		/** Subtitles that say nothing. */
		const val NONE = "WEBVTT\n\n"
		private val BEGINNING = Regex("^\ufeff?WEBVTT(?=[ \\t\\r\\n])")
	}
}

/** One small picture for every [every] seconds of the video. They are all in one upload, one after the other. */
class Stills(val link: Link, val every: Int, val width: Int, val height: Int, private val starts: IntArray) {
	val count: Int get() = starts.size - 1
	/** Where picture [n] is in the upload. */
	fun range(n: Int): IntRange = starts[n] until starts[n + 1]
}

/** What belongs to an upload besides itself. docs/dmid/PROTOCOL.md section 7. */
class VersionList(val versions: List<Version>, val stills: Stills?, val original: Version, val subtitles: List<Subtitles> = listOf()) {
	/** All that can be played, the smallest first and the original last. */
	val all: List<Version> get() = versions + original
	/** The sound tracks of all versions, or nothing if there is only one. */
	val sounds: List<Spoken> get() = all.maxByOrNull { it.sounds.size }!!.sounds

	/** The text of the list, byte for byte as the command line tool writes it. [duration] is in seconds. */
	internal fun format(duration: Long): String = buildString {
		fun said(s: Spoken) = listOfNotNull(s.language.ifEmpty { null }?.let { """"language":"$it"""" }, s.title.ifEmpty { null }?.let { """"title":${quote(it)}""" })
		fun sounds(v: Version) = if(v.sounds.size > 1) ""","audio":[""" + v.sounds.joinToString(",") { said(it).joinToString(",", "{", "}") } + "]" else ""
		// Nothing in a link needs to be escaped.
		append("{\"versions\":[")
		append(versions.joinToString(",") { """{"width":${it.width},"height":${it.height},"bitrate":${it.bitrate}${sounds(it)},"link":"${it.link.canonical()}"}""" })
		append("],")
		stills?.run {
			append(""""stills":{"every":$every,"width":$width,"height":$height,"sizes":[""")
			append((0 until count).joinToString(",") { range(it).count().toString() })
			append("""],"link":"${link.canonical()}"},""")
		}
		if(subtitles.isNotEmpty()) append(subtitles.joinToString(",", """"subtitles":[""", "],") { s ->
			(said(s.what) + listOfNotNull(""""forced":true""".takeIf { s.forced }, """"link":"${s.link.canonical()}"""")).joinToString(",", "{", "}")
		})
		append(""""original":{"width":${original.width},"height":${original.height},"bitrate":${original.bitrate},"duration":$duration${sounds(original)}}}""")
	}.also { if(it.toByteArray().size > MAX_LIST_BYTES) throw IOException("The list of smaller versions is too long") } // nobody would read it

	companion object {
		/** As JavaScript writes it, which leaves almost everything as it is. */
		private fun quote(s: String) = buildString {
			append('"')
			for((i, c) in s.withIndex()) {
				val half = (c.isHighSurrogate() && s.getOrNull(i + 1)?.isLowSurrogate() != true) || (c.isLowSurrogate() && s.getOrNull(i - 1)?.isHighSurrogate() != true)
				if(half || c < ' ') append("\\u%04x".format(c.code)) else if(c == '"' || c == '\\') append('\\').append(c) else append(c)
			}
			append('"')
		}
		private fun spoken(o: JSONObject?) = Spoken.of(o?.opt("language") as? String, o?.opt("title") as? String)

		/** Reads a list. Like a link it is untrusted input: what does not make sense is left out. Null if nothing is left. */
		fun parse(text: String, link: Link): VersionList? {
			val raw = try { JSONObject(text) } catch(e: JSONException) { return null } catch(e: StackOverflowError) { return null }
			fun number(o: JSONObject, key: String, max: Long): Long {
				val n = (o.opt(key) as? Number)?.toDouble() ?: return 0
				return if(n >= 1 && n <= max && n == floor(n)) n.toLong() else 0
			}
			fun own(o: JSONObject): Link? = (o.opt("link") as? String)?.let { try { Link.parse(it) } catch(e: LinkException) { null } }
			fun version(o: JSONObject, link: Link) =
				Version(link, number(o, "width", 100_000).toInt(), number(o, "height", 100_000).toInt(), number(o, "bitrate", 1_000_000_000_000),
					o.optJSONArray("audio")?.takeIf { it.length() in 2..MAX_SOUNDS }?.let { a -> List(a.length(), a::optJSONObject) }
						// They are chosen by number, so none can be left out.
						?.takeIf { null !in it }?.map(::spoken).orEmpty())

			val listed = raw.optJSONArray("versions") ?: JSONArray()
			val versions = (0 until listed.length()).asSequence().mapNotNull { listed.optJSONObject(it) }
				.mapNotNull { o -> own(o)?.let { version(o, it) } }
				.filter { it.label != null && it.bitrate > 0 }.take(MAX_VERSIONS).toList().sortedBy { it.bitrate }
			val stills = raw.optJSONObject("stills")?.let { o ->
				val l = own(o); val sizes = o.optJSONArray("sizes")
				val every = number(o, "every", 86400).toInt()
				val width = number(o, "width", 100_000).toInt(); val height = number(o, "height", 100_000).toInt()
				if(l == null || sizes == null || sizes.length() !in 1..MAX_STILLS || every == 0 || width == 0 || height == 0) return@let null
				val starts = LongArray(sizes.length() + 1)
				for(i in 0 until sizes.length()) {
					val n = sizes.opt(i) as? Int ?: 0
					if(n !in 1..(1 shl 20)) return@let null
					starts[i + 1] = starts[i] + n
				}
				if(starts.last() != l.length || l.length > Int.MAX_VALUE) return@let null
				Stills(l, every, width, height, IntArray(starts.size) { starts[it].toInt() })
			}
			val texts = raw.optJSONArray("subtitles") ?: JSONArray()
			val subtitles = (0 until texts.length()).asSequence().mapNotNull { texts.optJSONObject(it) }
				.mapNotNull { o -> own(o)?.takeIf { it.length <= MAX_SUBTITLE_BYTES }?.let { Subtitles(it, spoken(o), o.opt("forced") == true) } }.take(MAX_SUBTITLES).toList()
			if(versions.isEmpty() && stills == null && subtitles.isEmpty()) return null
			return VersionList(versions, stills, version(raw.optJSONObject("original") ?: JSONObject(), link), subtitles)
		}

		/** The text of one copy of a list, or null if the server does not have it, or if it is damaged. */
		internal fun copy(pool: Pool, sealer: Sealer, index: Int, attempt: Int, priority: Int, wanted: () -> Boolean): String? {
			val (body, n) = pool.body(sealer.messageId('m', index, attempt), 4096, priority, wanted) ?: return null
			return YEnc.decode(body, n)?.let { sealer.open('m', index, it) }?.takeIf { it.size <= MAX_LIST_BYTES }?.toString(Charsets.UTF_8)
		}

		/**
		 * Looks for the list of an upload. Null if it has none. An exception means that this is not certain.
		 * Gives up if [wanted] turns false.
		 */
		fun fetch(link: Link, pool: Pool, wanted: () -> Boolean): VersionList? {
			val sealer = Sealer(link)
			// The first copies answer in one round trip. Look further only if they are gone.
			for(attempts in listOf(0..0, 1 until MAX_ATTEMPTS)) {
				val asked = (MAX_LISTS - 1 downTo 0).flatMap { index -> attempts.map { Pair(index, it) } }
				val found = AtomicReferenceArray<VersionList>(asked.size)
				val problem = inParallel(asked.size) { i ->
					val (index, attempt) = asked[i]
					copy(pool, sealer, index, attempt, 0, wanted)?.let { found.set(i, parse(it, link)) }
				}
				// The highest number counts.
				for(i in asked.indices) found.get(i)?.let { return it }
				problem?.let { throw it }
			}
			return null
		}

		/**
		 * Fetches parts of [version] for up to two seconds, to learn whether the line can carry it: while
		 * something smaller plays, too little is fetched to tell. [reader] keeps them for when it is
		 * played. [at] is how far the viewer is, from 0 to 1.
		 */
		fun tryOut(version: Version, reader: Reader, at: Double, wanted: () -> Boolean) {
			val link = version.link; val chunks = Layout(link).chunks; val pool = reader.pool
			val end = System.nanoTime() + 2_000_000_000
			fun enough() = Chooser.carries(pool.speed, version)
			// Do not spend data where there is no hope.
			val speed = pool.speed
			if(enough() || (speed > 0 && (link.chunkSize > speed * 1.5 || speed * 80.0 < version.bitrate))) return
			// One part at first: on a slow line even that takes long. The first part of a file is needed
			// wherever playback begins.
			var batch = listOf(0)
			var next = (at.coerceIn(0.0, 1.0) * (chunks - 1)).toInt()
			var n = 1
			while(batch.isNotEmpty() && wanted()) {
				if(inParallel(batch.size) { reader.chunk(batch[it], 2, wanted) } != null) return
				if(enough() || System.nanoTime() > end) return
				batch = (next until minOf(chunks, next + n)).toList()
				next += batch.size
				n = minOf(n * 2, pool.server.connections * 2)
			}
		}
	}
}

/** A list as the server has it: the number of the list, and which copy of it this is. */
internal class ListCopy(val index: Int, val attempt: Int, val text: String, val list: VersionList)

/** Nothing else protects a list, so it is there several times. */
internal const val LIST_COPIES = 3

/**
 * All lists of the upload with this [link] that the server has, the newest first. What cannot be read does not count, or it could be in
 * the way for ever. An exception means that this is not certain.
 */
internal fun Placer.lists(link: Link): List<ListCopy> {
	val next = AtomicInteger(); val found = ConcurrentLinkedQueue<ListCopy>()
	hands.run(pool.server.connections) {
		while(true) {
			val n = next.getAndIncrement()
			if(n >= MAX_LISTS * MAX_ATTEMPTS) break
			val index = n / MAX_ATTEMPTS; val attempt = n % MAX_ATTEMPTS
			patience.insist { VersionList.copy(pool, sealer, index, attempt, ASK, hands::going) }
				?.let { text -> VersionList.parse(text, link)?.let { found.add(ListCopy(index, attempt, text, it)) } }
		}
	}
	return found.sortedWith(compareBy({ -it.index }, { it.attempt }))
}

/**
 * Changes the list of an upload. [change] gets the newest one, or null, and returns the text of the one that comes after
 * it. It is asked again if someone else posts a list in the meantime. If the list says that already, only the copies
 * are posted that have gone missing. Returns how many it were.
 */
internal fun Placer.postList(link: Link, change: (ListCopy?) -> String): Int {
	var tried = -1; var posted = 0
	while(true) {
		val found = lists(link); val newest = found.firstOrNull(); val text = change(newest)
		val have = found.filter { it.index == newest?.index && it.text == text }.map { it.attempt }.toSet()
		val index = maxOf(tried, newest?.index ?: -1) + 1
		// Readers look at the first copies first. They have to see this list there, not an older one, or that of
		// someone who was quicker. In that case both belong into the next one.
		val seen = found.find { it.attempt == 0 } ?: newest
		if(have.isNotEmpty() && (seen!!.text == text || (tried < 0 && index == MAX_LISTS)))
			return posted + copies('m', newest!!.index, text.toByteArray(), LIST_COPIES, have)
		if(index >= MAX_LISTS) throw UploadException(UploadException.Kind.FULL, "The smaller versions of a video can only be changed ${MAX_LISTS - 1} times")
		posted += copies('m', index, text.toByteArray(), LIST_COPIES, emptySet())
		tried = index
	}
}

/** Runs [work] for 0 until [count] at the same time. Returns a problem that one of them had. */
internal fun inParallel(count: Int, work: (Int) -> Unit): IOException? {
	var problem: IOException? = null
	val lock = Any()
	List(count) { i ->
		thread(isDaemon = true) {
			try { work(i) } catch(e: IOException) { synchronized(lock) { problem = e } } catch(e: CancellationException) {
				synchronized(lock) { problem = problem ?: IOException("Cancelled", e) }
			}
		}
	}.forEach { it.join() }
	return synchronized(lock) { problem }
}

/**
 * Decides which version to play, by the same rules as the web player. The caller asks often, and
 * then switches. Times are in milliseconds.
 */
class Chooser(private val versions: List<Version>) {
	/** What the viewer chose, or null to choose by the speed of the connection. */
	var choice: Version? = null
	/** The number of the sound track that the viewer wants to hear. Not all versions have more than the first. */
	var sound = 0
	private val unplayable = HashSet<Version>()
	private var stalls = listOf<Long>()
	private var tooMuch = Long.MAX_VALUE
	private var tooMuchUntil = 0L
	private var pause = 15000L
	private var nextTry = 0L

	private val heard get() = versions.filter { sound == 0 || it.sounds.size > sound }.ifEmpty { versions }
	/** Lowest bitrate first. A version that needs as much as the original, which is the last, is only for phones that cannot play that, and if the original does not have the sound track. */
	private val all get() = versions.last().let { original ->
		if(original.bitrate <= 0 || original in unplayable || original !in heard) heard else heard.filter { it === original || it.bitrate < original.bitrate }.ifEmpty { heard }
	}

	private fun allowed(v: Version, now: Long) = v !in unplayable && (v.bitrate < tooMuch || now >= tooMuchUntil)

	/**
	 * What to play. [current] is what plays now, if anything, and [position] how far it is. [speed] is in
	 * bytes per second. On a connection that is paid for by the amount, or [metered], only what the viewer
	 * chooses is larger than the smallest.
	 */
	fun wanted(now: Long, current: Version?, position: Long, speed: Long, metered: Boolean): Version {
		choice?.let { return it }
		val smallest = all.firstOrNull { it !in unplayable } ?: all.last()
		// Start with the smallest, so that something shows soon.
		if(current == null || metered) return smallest
		val best = if(position > 3000) all.lastOrNull { carries(speed, it) && allowed(it, now) } ?: smallest else smallest
		// What plays without stopping can stay, even if the line seems slower now. Not if its bitrate is
		// unknown (0): then the viewer had chosen it, and nothing tells whether the line can carry it.
		return if(allowed(current, now) && current in heard && current.bitrate >= best.bitrate) current else best
	}

	/** Playback of [current] had to wait for data. */
	fun stalled(now: Long, current: Version) {
		stalls = stalls.filter { now - it < 60000 } + now
		if(choice != null || stalls.size < 2) return
		tooMuch = if(current.bitrate > 0) current.bitrate else Long.MAX_VALUE
		tooMuchUntil = now + 300000
		stalls = listOf()
	}

	/** The phone cannot play [version]. Returns whether there is something else to play. */
	fun cannotPlay(version: Version): Boolean {
		unplayable.add(version)
		val other = versions.any { it !in unplayable }
		if(other && choice === version) choice = null
		return other
	}

	/** A larger version for which it is worth trying whether the line can carry it, or null. */
	fun worthTrying(now: Long, current: Version, position: Long, buffered: Long, left: Long, metered: Boolean): Version? {
		if(choice != null || metered || now < nextTry || position <= 3000 || buffered < minOf(6000, left - 1000)) return null
		val better = all.firstOrNull { it.bitrate > current.bitrate && allowed(it, now) } ?: return null
		pause = minOf(300000, pause * 2) // on a slow line this only costs data
		nextTry = now + pause
		return better
	}

	companion object {
		/** Whether a line of [speed] bytes per second can carry [v], with something to spare. */
		fun carries(speed: Long, v: Version): Boolean = v.bitrate > 0 && v.bitrate <= speed * 8 * 0.7
	}
}
