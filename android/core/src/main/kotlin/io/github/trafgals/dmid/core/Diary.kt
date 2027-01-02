package io.github.trafgals.dmid.core

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.locks.ReentrantLock
import java.util.zip.GZIPOutputStream
import kotlin.concurrent.withLock
import kotlin.math.abs
import kotlin.math.max
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

private const val MAX_ENTRIES = 500
private const val MAX_NOTE_BYTES = 256 * 1024
private const val MAX_NOTE_TEXT = 4 shl 20
private const val MAX_MORE = 10_000 // characters of what a note says besides its entries: it has to fit into every later one
private const val PAD = 8192 // notes are filled up to a multiple of this, so that their size says little
private const val FORGET = 180 * 86400L // for so many seconds a note says that something was taken out
private val STEPS = Numbered.steps(65536)

/** The library or file that somebody has opened, by whatever name it had there. [from]: [AnyLink.short] of the library it is from. */
class Opened(val link: AnyLink, val title: String = "", val from: String? = null, val cover: Link? = null)

/**
 * What is known of a file or library. Times are in seconds. [id] is what [AnyLink.short] says, and [time] when this was
 * last changed. [at]: where somebody has stopped in it. [sent]: when it was sent to the TV, until it is opened there, or 0. [link] is null if it was taken out of the list.
 */
class Entry internal constructor(val id: String, val time: Long, val link: AnyLink?, val title: String = "", val at: Long = 0, val duration: Long = 0, val done: Boolean = false,
		val from: String? = null, val cover: Link? = null, private val more: String = "", val sent: Long = 0) {
	/** How much of it was watched, from 0 to 1. */
	val share: Float get() = if(done) 1f else if(duration > 0) (at.toFloat() / duration).coerceIn(0f, 1f) else 0f

	internal fun write(): JSONObject {
		val out = if(more.isEmpty()) JSONObject() else JSONObject(more)
		if(link == null) return out.put("id", id).put("time", time)
		out.put("time", time).put("link", link.canonical()).put("title", title)
		if(at > 0) out.put("at", at)
		if(duration > 0) out.put("duration", duration)
		if(done) out.put("done", true)
		if(sent > 0) out.put("sent", sent)
		return out.put("from", from).put("cover", cover?.canonical())
	}
	internal fun same(o: Entry) = id == o.id && time == o.time && link?.canonical() == o.link?.canonical() && title == o.title && at == o.at && duration == o.duration && done == o.done &&
		from == o.from && cover?.canonical() == o.cover?.canonical() && more == o.more && sent == o.sent
	internal fun with(what: Opened, time: Long = this.time, at: Long = this.at, duration: Long = this.duration, done: Boolean = this.done, sent: Long = this.sent) =
		Entry(id, time, what.link, name(what.link, what.title.ifEmpty { title }), at, duration, done, what.from ?: from, what.cover ?: cover, more, sent)

	internal companion object {
		private val ID = Regex("[0-9a-f]{16}")
		private val KNOWN = setOf("time", "link", "id", "title", "at", "duration", "done", "sent", "from", "cover")

		fun name(link: AnyLink, title: String) = Library.oneLine(title).take(MAX_TITLE).ifEmpty { Library.oneLine(link.name).take(MAX_TITLE) }.ifEmpty { if(link is LibraryLink) "Library" else "" }

		/** Reads one of a note, which is untrusted input like a link. Null if it makes no sense. */
		fun parse(raw: JSONObject): Entry? {
			fun whole(key: String, most: Long) = (raw.opt(key) as? Number)?.toDouble()?.takeIf { it >= 0 && it <= most && it % 1 == 0.0 }?.toLong()
			val time = whole("time", 100_000_000_000) ?: return null
			fun id(key: String) = (raw.opt(key) as? String)?.takeIf(ID::matches)
			// What this version does not know stays in it, because newer ones on other devices may need it.
			val unknown = JSONObject()
			for(key in raw.keys()) if(key !in KNOWN) unknown.put(key, raw.get(key))
			val more = if(unknown.length() == 0) "" else unknown.toString().takeIf { it.length <= 1000 }.orEmpty()
			if(!raw.has("link")) return id("id")?.let { Entry(it, time, null, more = more) }
			val link = try { Link.parseAny(raw.opt("link") as? String ?: return null) } catch(e: LinkException) { return null }
			val cover = (raw.opt("cover") as? String)?.let { try { Link.parse(it) } catch(e: LinkException) { null } }?.takeIf { it.length <= MAX_COVER }
			return Entry(link.short, time, link, name(link, raw.opt("title") as? String ?: ""), whole("at", 100_000_000) ?: 0, whole("duration", 100_000_000) ?: 0, raw.opt("done") == true,
				id("from"), cover, more, whole("sent", 100_000_000_000) ?: 0)
		}
	}
}

/** What the devices tell each other with. [more] is what this version does not know. */
internal class Note(val entries: List<Entry>, val more: JSONObject, val number: Int = 0) {
	/** Where the devices have moved to, or null. */
	val move: SyncLink? get() = (more.opt("move") as? String)?.let { try { SyncLink.parse(it) } catch(e: LinkException) { null } }

	fun format(): ByteArray = pack().first
	/** The note, and which entries there was room for. */
	fun pack(): Pair<ByteArray, List<Entry>> {
		var list = entries
		while(true) {
			val text = JSONObject(more.toString()).put("entries", JSONArray(list.map { it.write() })).toString().toByteArray()
			val zipped = ByteArrayOutputStream().also { out -> GZIPOutputStream(out).use { it.write(text) } }.toByteArray()
			val length = (4 + zipped.size + PAD - 1) / PAD * PAD
			if(length <= MAX_NOTE_BYTES || list.isEmpty()) return Pair(ByteBuffer.allocate(length).putInt(zipped.size).put(zipped).array(), list)
			list = list.take(list.size * 9 / 10)
		}
	}

	companion object {
		fun parse(plain: ByteArray, number: Int = 0): Note? = try { read(plain, number) } catch(e: StackOverflowError) { null } // it nests too deeply
		private fun read(plain: ByteArray, number: Int): Note? {
			if(plain.size !in 5..MAX_NOTE_BYTES) return null
			val length = ByteBuffer.wrap(plain).int
			if(length !in 1..plain.size - 4) return null
			val raw = try { JSONObject(Library.unzip(plain.copyOfRange(4, 4 + length), MAX_NOTE_TEXT) ?: return null) } catch(e: JSONException) { return null }
			val all = raw.optJSONArray("entries") ?: return null
			raw.remove("entries")
			val more = if(raw.toString().length <= MAX_MORE) raw else JSONObject().put("move", (raw.opt("move") as? String)?.takeIf { it.length <= MAX_MORE })
			return Note((0 until minOf(all.length(), MAX_ENTRIES * 4)).mapNotNull { all.optJSONObject(it)?.let(Entry::parse) }, more, number)
		}
	}
}

/**
 * What somebody has watched, how far, and which libraries they have: kept on this phone and, if they want that, the same
 * on all of their devices. These tell each other with encrypted notes. docs/dmid/PROTOCOL.md section 10. The same as
 * lib/dmid/diary.js. For any number of threads. [saved] is what [toString] gave, or null. [onchange] is called after every
 * change, on the thread that made it.
 */
class Diary(saved: String? = null, private val clock: () -> Long = { System.currentTimeMillis() / 1000 }, private val onchange: () -> Unit = {}) {
	/** How the notes get to the server. [from]: the name to post them under, or null to only read. */
	class Way(val pool: Pool, val from: String?, val times: Times = Times(visible = listOf(1000, 3000, 10000, 20000), outage = 60_000), val wanted: () -> Boolean = { true })
	/** Whether something new came, and how many notes were posted. */
	class Result(val changed: Boolean, val posted: Int, val told: Boolean)

	private val entries = HashMap<String, Entry>()
	private var more = JSONObject()
	/** What this device shares with others, or null. */
	var link: SyncLink? = null
		@Synchronized get
		private set
	private var number = -1 // of the newest note that is known
	private var left = listOf<String>() // connections that were given up for another
	private val syncing = ReentrantLock()
	/** Goes up with every change that was made on this device. */
	@Volatile internal var own = 0
		private set

	init {
		val raw = try { JSONObject(saved ?: "{}") } catch(e: JSONException) { JSONObject() }
		val all = raw.optJSONArray("entries") ?: JSONArray()
		for(i in 0 until all.length()) all.optJSONObject(i)?.let(Entry::parse)?.let { entries[it.id] = it }
		raw.optJSONObject("more")?.let { more = it }
		link = (raw.opt("link") as? String)?.let { try { SyncLink.parse(it) } catch(e: LinkException) { null } }
		if(link != null) number = raw.optInt("number", -1)
		raw.optJSONArray("left")?.let { a -> left = List(a.length()) { a.optString(it) } }
	}
	@Synchronized override fun toString(): String = JSONObject().put("entries", JSONArray(all().map { it.write() })).put("more", more)
		.put("link", link?.canonical()).put("number", number).put("left", JSONArray(left)).toString()

	/** What there is to write down, the latest first. */
	private fun all(): List<Entry> {
		val since = clock() - FORGET
		return entries.values.filter { it.link != null || it.time > since }.sortedWith(compareBy({ -it.time }, { it.id })).take(MAX_ENTRIES)
	}
	/** The latest first. */
	@Synchronized fun list(): List<Entry> = all().filter { it.link != null }
	@Synchronized fun get(id: String): Entry? = entries[id]?.takeIf { it.link != null }

	private fun put(entry: (Long) -> Entry, id: String): Entry {
		// Also right if the clock of this phone is behind.
		val new = entry(max(clock(), entries[id]?.let { it.time + 1 } ?: 0))
		entries[id] = new
		own++
		return new
	}
	private fun about(what: Opened): Entry = (get(what.link.short) ?: Entry(what.link.short, 0, what.link)).with(what)

	/** Somebody has opened a library. */
	fun opened(what: Opened) {
		synchronized(this) {
			val old = get(what.link.short); val new = about(what)
			if(old != null && old.title == new.title && old.cover?.canonical() == new.cover?.canonical()) return
			put({ new.with(what, time = it) }, new.id)
		}
		onchange()
	}
	/** Somebody has got so far in a file, in seconds. Returns what is known of it then, or null if that is not worth remembering. */
	fun watched(what: Opened, at: Double, duration: Double): Entry? {
		if(isSong(what.link, duration)) return null
		val entry = synchronized(this) {
			val old = get(what.link.short); val progress = progressOf(at, duration)
			if(!(duration > 0) || !(at >= 0)) return old // it is not known yet
			if(progress == null && old == null) return null
			val (next, done) = progress ?: Pair(0L, old!!.done); val seen = progress?.second == true
			// Not for every second
			if(old != null && !(seen && old.sent > 0) && old.done == done && (if(old.at > 0) next > 0 && abs(old.at - next) < 5 else next == 0L)) return old
			val new = about(what)
			// Nobody waits any more for what was watched to the end.
			put({ new.with(what, it, next, max(1, Math.round(duration)), done, if(seen) 0 else new.sent) }, new.id)
		}
		onchange()
		return entry
	}
	/** The next part of a series: worth showing, although nobody has begun with it. */
	fun upNext(what: Opened) {
		synchronized(this) {
			if(get(what.link.short) != null) return
			val new = about(what)
			put({ new.with(what, time = it) }, new.id)
		}
		onchange()
	}
	/**
	 * What an earlier version of the app has remembered, the latest first: libraries, and files with how far somebody has got
	 * in them and how long they are, in seconds. Those that were watched to the end are at their start again. What is known
	 * already stays as it is.
	 */
	fun recall(all: List<Triple<Opened, Double, Double>>) {
		synchronized(this) {
			val now = clock()
			for((i, one) in all.withIndex()) {
				val (what, at, duration) = one; val id = what.link.short
				if(id in entries || isSong(what.link, duration)) continue
				val (stop, done) = if(what.link is LibraryLink) Pair(0L, false) else progressOf(if(at == 0.0) duration else at, duration) ?: continue
				// One second apart, so that their order stays.
				entries[id] = about(what).with(what, now - i, stop, if(duration > 0) max(1, Math.round(duration)) else 0, done)
				own++
			}
		}
		onchange()
	}
	/**
	 * Puts a file or a library at the top of the user's TV, until it is opened there. Whoever sends a film that they have
	 * seen wants to see it again, so it has to be among those to go on with there.
	 */
	fun send(what: Opened) {
		synchronized(this) {
			val new = about(what)
			put({ new.with(what, time = it, done = false, sent = max(1, clock())) }, new.id)
		}
		onchange()
	}
	/** The files that somebody can go on with, or that wait for them on the TV. Those are not pushed out by what is newer, and the last one comes first, as there. */
	fun begun(most: Int): List<Entry> = list().filter { it.link is Link && (!it.done || it.sent > 0) }.sortedByDescending { it.sent }.take(most)
	fun remove(id: String) {
		synchronized(this) {
			if(get(id) == null) return
			put({ Entry(id, it, null) }, id)
		}
		onchange()
	}

	/** Connects this phone with others, or begins to: [link] is theirs. Null: no longer. */
	fun connect(link: SyncLink?) {
		synchronized(this) {
			left = listOf()
			go(link)
		}
		onchange()
	}
	private fun go(to: SyncLink?) {
		if(to == null || !to.same(link)) number = if(to != null && to.note > 0) to.note else -1
		link = to
	}
	/** The link for the next device. */
	val invitation: SyncLink? @Synchronized get() = link?.at(number)

	/**
	 * Connects with the devices that have this [link]. If this one is connected with others already, it stays there, and
	 * tells those with the link to come there too. So it does not matter which of two devices reads the code of the other.
	 */
	fun meet(link: SyncLink, way: Way): Result {
		val own = invitation
		if(own == null || own.same(link)) {
			connect(link)
			return sync(way)
		}
		if(way.from == null) throw IOException("To connect two devices, this one needs a news account that may post")
		val there = Diary(null, clock)
		there.more = JSONObject().put("move", own.canonical())
		there.connect(link)
		there.syncing.withLock { there.run(way, true) }
		return sync(way)
	}

	/** Takes over what is in a note. Returns whether anything was new. */
	private fun take(note: Note, link: SyncLink): Boolean {
		var changed = false; val news: Boolean
		synchronized(this) {
			if(this.link !== link) return false
			for(e in note.entries) {
				val mine = entries[e.id]
				// Of two at the same time that in the note counts, so that all devices end up with the same.
				if(mine != null && (mine.time > e.time || mine.same(e))) continue
				entries[e.id] = e
				changed = true
			}
			news = changed || note.number > number
			if(news) {
				number = max(number, note.number)
				more = note.more
			}
		}
		if(news) onchange()
		return changed
	}
	/**
	 * Whether this device knows something that the note does not say. If there is no room for all of it, the oldest does not
	 * count, or there would be another note every time.
	 */
	@Synchronized private fun ahead(note: Note?): Boolean {
		val there = note?.entries.orEmpty().associate { it.id to it.time }
		return Note(all(), more).pack().second.any { e -> there[e.id].let { it == null || it < e.time } }
	}

	/** Reads the newest note, and posts one if this device has something to add. One after the other. */
	fun sync(way: Way): Result = syncing.withLock { run(way, false) }

	/** [say]: post even if it is no news. */
	private fun run(way: Way, say: Boolean): Result {
		val link = link ?: return Result(false, 0, false)
		val sealer = Sealer(link); val series = Numbered(sealer, 'n', STEPS, SyncLink.MAX_NOTE + 1, Note::number) { n, plain -> Note.parse(plain, n) }
		fun look(from: Int) = series.newest(way.pool, max(0, from), ASK, way.wanted)
		val (known, more) = synchronized(this) { Pair(number, more) } // `more` says where to go, if that is what has to be told
		var note = look(known); var changed = false; var posted = 0; var told = !say
		fun heard(n: Note) {
			note = n
			changed = take(n, link) || changed
			if(!say) return
			told = n.move?.canonical() == more.optString("move")
			synchronized(this) { this.more = more }
		}
		note?.let {
			heard(it)
			val to = it.move
			// Not back, or two that send each other away would never stop.
			if(to != null && !say && synchronized(this) { (this.link === link && !to.same(link) && to.short !in left).also { if(it) { left = (left + link.short).takeLast(20); go(to) } } }) {
				onchange()
				val there = run(way, false)
				return Result(changed || there.changed, there.posted, there.told)
			}
		}
		fun result() = Result(changed, posted, told && this.link === link && !ahead(note))
		if(way.from == null) return result()
		val placer = Placer(sealer, way.pool, Posting(link.groups, way.from), ASK, way.times, Hands(way.wanted), Teller {})
		var n = max(synchronized(this) { number }, note?.number ?: -1) + 1; var refused = 0
		while(this.link === link && (!told || ahead(note))) {
			if(say && posted >= 8) throw IOException("The other devices are too busy. Try again in a moment")
			if(n > SyncLink.MAX_NOTE) throw IOException("This connection between devices is used up. Begin a new one in the settings")
			val plain = synchronized(this) { Note(all(), this.more).format() }
			try { placer.copies('n', n, plain, 1, setOf()) } catch(e: UploadException) {
				// Another device was quicker, or its Message-IDs are used up. What it says must not get lost behind the
				// next one, above all not that the devices have moved.
				if(e.kind != UploadException.Kind.REFUSED || ++refused >= 8) throw e
				val theirs = look(n)
				if(this.link !== link) break
				if(theirs != null && theirs.number >= n) heard(theirs)
				n = max(n, theirs?.number ?: 0) + 1
				continue
			}
			refused = 0
			posted++
			// Two devices may have done so at the same time. What counts is what the others see.
			val seen = look(n)
			if(seen == null || seen.number < n) throw IOException("The note was posted, but cannot be read")
			if(this.link !== link) break
			heard(seen)
			n = seen.number + 1
		}
		return result()
	}
	private val SyncLink.short get() = Library.sha256(key).take(8).joinToString("") { "%02x".format(it) }

	companion object {
		private const val SONG = 600
		/** Nobody wants to go on in the middle of a song, but of a book that is read to them. [duration] in seconds. */
		fun isSong(link: AnyLink, duration: Double) = link is Link && Names.isSound(link.name) && !(duration >= SONG)
		/** How far somebody has got: where, in seconds, and whether it is over. Null if it is not worth remembering. */
		fun progressOf(at: Double, duration: Double): Pair<Long, Boolean>? {
			if(!(duration > 0) || !(at >= 0)) return null
			if(at >= duration - (if(duration > 60) max(15.0, duration * 0.03) else duration * 0.1)) return Pair(0, true)
			return if(duration > 60 && at > 20) Pair(at.toLong(), false) else null
		}
	}
}
