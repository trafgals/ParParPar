package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.TreeMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.CRC32
import org.json.JSONObject

/** Where a download goes to. Several threads use it at the same time, at different places. */
interface Target : Closeable {
	/** Its length in bytes, as it is now. */
	val length: Long
	/** Writes [count] bytes at position [at], which can be beyond the end. What is between reads as zeros. */
	fun write(at: Long, from: ByteArray, offset: Int, count: Int)
	/** Reads back up to [count] bytes, which repairs need. Returns how many it were; 0 or less at the end. */
	fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int
	/** Removes all that is in it. */
	fun clear()
	/** Returns when all that was written is safe, even if the power fails. */
	fun sync()
	override fun close() {}
}

/**
 * A file, or anything else that channels can write to and read from at any place. A file descriptor on Android
 * has to be opened for both ("rw") and gives a channel for each: FileOutputStream(it).channel and
 * FileInputStream(it).channel.
 */
class FileTarget(private val out: FileChannel, private val back: FileChannel = out) : Target {
	constructor(file: File) : this(RandomAccessFile(file, "rw").channel)

	override val length: Long get() = out.size()
	override fun write(at: Long, from: ByteArray, offset: Int, count: Int) {
		var n = 0
		while(n < count) n += out.write(ByteBuffer.wrap(from, offset + n, minOf(count - n, 65536)), at + n)
	}
	override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int = back.read(ByteBuffer.wrap(to, offset, count), at)
	override fun clear() { out.truncate(0) }
	override fun sync() = out.force(false)
	override fun close() {
		out.close()
		back.close()
	}
}

/** What a download has saved in [target], as its journal says. */
internal class Kept(link: Link, private val target: Target, file: File) {
	val layout = Layout(link)
	val journal = Journal(file, "download")
	val saved = BooleanArray(layout.chunks)
	private val sums = IntArray(layout.chunks) // checksums of what was saved
	/** Whether something else is in the target by now. */
	val replaced: Boolean

	init {
		journal.about?.let {
			if(it.optString("link").substringBefore("&dn=") != link.id) throw IOException("$file belongs to another download")
			journal.read { _, i, sum ->
				if(i < saved.size) {
					saved[i] = true
					sums[i] = sum.toInt()
				}
			}
		}
		if(target.length == 0L) saved.fill(false) // the file was deleted, and there is a new one
		replaced = saved.any { it } && !ours()
	}

	/** Looks at sixteen parts of what was saved, from the first to the last. */
	private fun ours(): Boolean {
		val length = target.length; val data = ByteArray(layout.chunkLength(0))
		for(i in saved.indices) if(at(i) + layout.chunkLength(i) > length) saved[i] = false // the end of the file is gone
		val count = saved.count { it }; val step = maxOf(1, (count + 13) / 15); var n = 0
		for(i in saved.indices) if(saved[i] && (n++ % step == 0 || n == count) && (!read(i, data) || sum(i, data) != sums[i])) return false
		return count > 0
	}
	private fun at(i: Int) = i.toLong() * layout.chunkSize
	private fun sum(i: Int, data: ByteArray) = CRC32().run { update(data, 0, layout.chunkLength(i)); value.toInt() }

	/** Reads back part [i] of the file. Returns false if the file is too short for that. */
	fun read(i: Int, to: ByteArray): Boolean = readAll(layout.chunkLength(i)) { n, step -> target.read(at(i) + n, to, n, step) }
	fun write(i: Int, data: ByteArray) {
		target.write(at(i), data, 0, layout.chunkLength(i))
		sums[i] = sum(i, data)
		saved[i] = true
	}
	/** Notes in the journal that these parts were saved. First they have to be on the disk, or a power failure could leave holes. */
	fun note(parts: List<Int>) {
		target.sync()
		for(i in parts) journal.add('d', i, sums[i].toLong() and 0xffffffffL)
	}
}

/**
 * Saves a file, or a smaller version of one, and rebuilds what the server has lost. Its parts are fetched from the
 * beginning on, several at once. If more is lost than the groups can repair, the extra rows of the upload are used in the
 * end, because that reads much of the file.
 *
 * What is done is kept in [journal], a small file that does not have to exist yet. If the download stops, for
 * whatever reason, one for the same link, target and journal goes on where it was. Without a journal, or with an empty
 * target, it starts anew, and what is in [target] is overwritten. The journal is never deleted here.
 *
 * Creating one only reads. It throws a [GoneException] if something else is in the target by now, which then stays as
 * it is. [memory] is about how many bytes [save] may use.
 */
class Download(private val link: Link, private val target: Target, private val journalFile: File, private val pool: Pool,
		private val times: Times = Times(), private val memory: Long = Runtime.getRuntime().maxMemory() / 4) {
	private val kept = Kept(link, target, journalFile)
	private val layout = kept.layout
	private val journal = kept.journal
	private val saved = kept.saved
	/** Whether an earlier download goes on. */
	val resumed: Boolean = saved.any { it }
	private var begun = resumed
	/** Whether the whole file has been saved. */
	val finished: Boolean get() = begun && journal.finished && saved.all { it }

	init {
		if(kept.replaced) throw GoneException("Another file is in the place of this download now. It was not touched. Choose another place for the download")
	}

	/**
	 * Fetches what is not there yet. Returns the parts of the file that cannot be rebuilt because too much is gone, as
	 * ranges of bytes. They read as zeros, and another call tries them again. If the list is empty, the file is complete.
	 *
	 * When [wanted] turns false it stops soon, with a [java.util.concurrent.CancellationException]. An [IOException]
	 * means that something else is in the way, for example the server or a full disk. What was fetched is kept.
	 *
	 * [progress] and [wanted] are called often and by different threads, but [progress] only by one at a time.
	 */
	fun save(wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}): List<LongRange> {
		val hands = Hands(wanted); val tell = Teller(progress)
		if(!begun) {
			target.clear()
			journal.begin(JSONObject().put("link", link.canonical()))
			begun = true
		}
		tell.begin(Phase.RECEIVING, saved.indices.sumOf { if(saved[it]) layout.chunkLength(it).toLong() else 0L }, link.length)
		if(finished) return emptyList()
		val round = Round(hands, tell)
		try {
			try {
				round.run()
				if(saved.any { !it }) {
					tell.tellNow() // so far it has come before that
					round.rescue()
				}
			} catch(e: Throwable) {
				try { round.keep() } catch(other: IOException) { e.addSuppressed(other) }
				throw e
			}
			round.keep()
			tell.tellNow()
			val lost = saved.indices.filter { !saved[it] }
			if(lost.isEmpty()) journal.finish()
			else {
				// Everything that could be had is there now. The rest is only lost if that is certain.
				round.problem?.let { throw it }
				if(target.length < link.length) target.write(link.length - 1, ByteArray(1), 0, 1)
			}
			return layout.ranges(lost)
		} finally { journal.close() }
	}

	private inner class Group(val number: Int) {
		/** What was not saved yet, and not given to a thread yet. */
		val parts = layout.groupFirst(number).let { first -> (first until first + layout.groupCount(number)).filterTo(ArrayDeque()) { !saved[it] } }
		val size = parts.size
		/** How many a thread still has to deal with. */
		var left = size
		val missing = ArrayList<Int>()
		/** Why something that could not be had may not be lost after all. */
		@Volatile var problem: IOException? = null
	}

	private inner class Round(private val hands: Hands, private val tell: Teller) {
		private val sealer = Sealer(link)
		private val patience = Patience(pool, times, hands, tell)
		private var next = 0 // the next group
		private val open = ArrayDeque<Group>() // some of their parts were not given to a thread yet
		/** Nothing was there of the last group. Then that is likely for the next ones too, and it is quicker to ask first. */
		private var gone = false
		private val written = ArrayList<Int>() // but perhaps not on the disk yet
		private var keptAt = now()
		private val keeping = Any()
		private val repairing = Any()
		/** That of a group that could not be completed. */
		@Volatile var problem: IOException? = null

		fun run() {
			val room = minOf(layout.chunkSize.toLong(), link.length)
			// An article is in memory as it came, decoded, and decrypted.
			hands.run(minOf(pool.server.connections + 2L, memory / (3 * room), layout.chunks.toLong()).toInt().coerceAtLeast(1)) {
				while(true) {
					hands.check()
					val (group, i) = next() ?: break
					if(i == null) {
						if(useful(group)) synchronized(this) {
							gone = false
							open.add(group)
						}
						continue
					}
					val data = fetch(group, i)
					if(data != null) write(i, data)
					if(synchronized(group) {
						if(data == null) group.missing.add(i - layout.groupFirst(group.number))
						--group.left == 0 && group.missing.isNotEmpty()
					}) {
						// One at a time, because of the memory. The others can go on fetching.
						if(!synchronized(repairing) { repair(group) }) {
							if(group.missing.size == group.size) synchronized(this) { gone = true }
							group.problem?.let { problem = it }
						}
					}
				}
			}
		}

		/** Brings back what is still missing with the extra rows, if there are any. */
		fun rescue() {
			val placer = Placer(link, pool, null, TRANSFER, times, hands, tell)
			val rows = findRows(link) { layout, numbers -> placer.gone(layout, numbers) }
			if(rows == 0) return
			val all = Layout(link, rows); val group = Group(0)
			Gaps(all, saved, File(journalFile.path + ".tmp"), pool.server.connections + 2, memory, hands, tell, object : Gaps.From {
				override fun gone(numbers: IntArray) = placer.gone(all, numbers)
				override fun article(number: Int) = article(group, all.type(number), all.index(number))
				override fun read(chunk: Int, to: ByteArray) = this@Round.read(chunk, to)
				override fun write(chunk: Int, data: ByteArray) = this@Round.write(chunk, data)
			}).use { it.fill() }
			group.problem?.let { problem = it }
		}

		/** The next part to fetch. Without its number: first find out whether there is any use in fetching this group. */
		@Synchronized private fun next(): Pair<Group, Int?>? {
			while(open.isEmpty()) {
				if(next == layout.groups) return null
				val group = Group(next++)
				if(group.size == 0) continue
				if(gone) return Pair(group, null)
				open.add(group)
			}
			val group = open.first(); val i = group.parts.removeFirst()
			if(group.parts.isEmpty()) open.removeFirst()
			return Pair(group, i)
		}

		/** Whether the server has something that is missing of a group, or enough to rebuild it. */
		private fun useful(group: Group): Boolean = ask(group) {
			val repairs = (0 until link.groupRepair).map { group.number * link.groupRepair + it }
			fun copies(type: Char, indexes: List<Int>, attempts: IntRange) = there(indexes.flatMap { i -> attempts.map { sealer.messageId(type, i, it) } })
			// Forty or fifty with each question
			(0 until MAX_ATTEMPTS).any { a -> group.parts.chunked(50).any { some -> copies('d', some, a..a).any { it } } } || (repairs.size >= group.size &&
				repairs.chunked(8).sumOf { some -> copies('p', some, 0 until MAX_ATTEMPTS).toList().chunked(MAX_ATTEMPTS).count { true in it } } >= group.size)
		} ?: true.also { group.problem = null } // it would not say, so ask for each of them

		/** A part of the file, or null if it has to be rebuilt. */
		private fun fetch(group: Group, i: Int): ByteArray? {
			val length = layout.chunkLength(i); var told = 0
			fun came(bytes: Int) {
				val now = minOf(bytes, length)
				tell.add((now - told).toLong())
				told = now
			}
			return article(group, 'd', i, ::came).also { came(if(it == null) 0 else length) }
		}

		/** The content of an article, or null if the server has no good copy of it. */
		private fun article(group: Group, type: Char, index: Int, onread: (Int) -> Unit = {}): ByteArray? = ask(group) {
			val length = if(type == 'd') layout.chunkLength(index) else layout.blockLength(if(type == 'p') index / link.groupRepair else 0)
			fun get(attempt: Int) = patience.insist { pool.article(sealer, type, index, attempt, length, TRANSFER, hands::going, onread) }
			// It may have been posted again, under one of the other numbers.
			get(0) ?: there((1 until MAX_ATTEMPTS).map { sealer.messageId(type, index, it) }).withIndex()
				.firstNotNullOfOrNull { (i, there) -> if(there) get(i + 1) else null }
		}
		private fun there(ids: List<String>) = patience.insist { pool.stat(ids, TRANSFER, hands::going) }
		/** Null if the server is there, but will not answer this question. It may answer others. */
		private inline fun <T> ask(group: Group, question: () -> T): T? = try { question() } catch(e: NntpException) {
			if(e.kind != NntpException.Kind.PROTOCOL || patience.over) throw e
			group.problem = e
			null
		}

		private fun read(i: Int, to: ByteArray) {
			if(!kept.read(i, to)) throw IOException("The file became shorter while it was being saved")
		}
		private fun write(i: Int, data: ByteArray) {
			kept.write(i, data)
			if(synchronized(written) {
				written.add(i)
				(written.size.toLong() * layout.chunkSize >= 64 shl 20 || now() - keptAt >= times.keep).also { if(it) keptAt = now() }
			}) keep()
		}
		/** Makes sure that what was saved is not fetched again. */
		fun keep() = synchronized(keeping) {
			val some = synchronized(written) { ArrayList(written).also { written.clear() } }
			if(some.isNotEmpty()) kept.note(some)
		}

		/**
		 * Rebuilds what is missing in a group, from the rest of it, which was saved already, and its repair articles.
		 * Returns whether that was possible.
		 */
		private fun repair(group: Group): Boolean {
			val g = group.number; val first = layout.groupFirst(g); val block = layout.blockLength(g); val missing = group.missing.sorted()
			if(missing.size > link.groupRepair) return false
			val need = (2L * missing.size + 1) * block
			if(need > memory) {
				group.problem = IOException("A part of the file is missing, and rebuilding it needs ${(need shr 20) + 1} MB of memory, more than there is")
				return false
			}

			val repairs = TreeMap<Int, ByteArray>()
			for(r in 0 until link.groupRepair) if(repairs.size < missing.size) article(group, 'p', g * link.groupRepair + r)?.let { repairs[r] = it }
			if(repairs.size < missing.size) return false
			val mixer = Repair.mixer(link.groupData, missing, repairs.keys.map { link.groupData + it }, missing, block)
			for((r, data) in repairs) mixer.add(link.groupData + r, data, 0, data.size)
			repairs.clear()
			val data = ByteArray(block)
			for(j in 0 until layout.groupCount(g)) if(j !in missing) {
				hands.check()
				read(first + j, data)
				mixer.add(j, data, 0, layout.chunkLength(first + j))
			}
			missing.forEachIndexed { i, j ->
				mixer.copy(i, data, 0)
				write(first + j, data)
				tell.add(layout.chunkLength(first + j).toLong())
			}
			return true
		}
	}
}

/**
 * Saves a file that shares its upload with others. Those are small, so it always begins anew, and overwrites what is in
 * the [target]. The [journal] is only there for [isPart]. Otherwise the same as [Download.save].
 */
internal fun savePart(link: Link, target: Target, journal: File, pool: Pool, times: Times, memory: Long, wanted: () -> Boolean, progress: (Progress) -> Unit): List<LongRange> {
	val hands = Hands(wanted); val tell = Teller(progress); val patience = Patience(pool, times, hands, tell); val next = AtomicInteger(link.chunks.first); val lost = ArrayList<LongRange>()
	val done = Journal(journal, PART).apply { begin(JSONObject().put("link", link.id)) }
	target.clear()
	tell.begin(Phase.RECEIVING, 0, link.length)
	done.use { Reader(link, pool, memory).use { reader ->
		hands.run(minOf(pool.server.connections, link.chunks.last - link.chunks.first + 1)) {
			while(true) {
				hands.check()
				val i = next.getAndIncrement()
				if(i > link.chunks.last) break
				val data = try { patience.insist { reader.chunk(i, TRANSFER, hands::going) } } catch(e: LostDataException) { null }
				link.within(i, data ?: ByteArray(minOf(link.chunkSize.toLong(), link.upload - i.toLong() * link.chunkSize).toInt())) { at, part, from, count ->
					val sum = CRC32().apply { update(part, from, count) }.value
					synchronized(target) {
						target.write(at, part, from, count)
						done.add('d', i - link.chunks.first, sum)
					}
					// What is lost was not received.
					if(data == null) synchronized(lost) { lost.add(at until at + count) } else tell.add(count.toLong())
				}
			}
		}
	} }
	target.sync()
	tell.tellNow()
	return lost.sortedBy { it.first }
}
private const val PART = "part"
/** Whether all that is in the [target] is what [savePart] has put there, as its [journal] says. If not, it is somebody else's. */
internal fun isPart(link: Link, target: Target, journal: File): Boolean {
	val sums = HashMap<Int, Long>()
	Journal(journal, PART).use {
		if(it.about?.optString("link") != link.id) return false
		it.read { _, i, sum -> sums[i] = sum }
	}
	val data = ByteArray(link.chunkSize)
	return sums.isNotEmpty() && target.length <= link.length && sums.all { (n, sum) ->
		val i = n + link.chunks.first.toLong(); val from = maxOf(0, i * link.chunkSize - link.offset); val count = (minOf(link.length, (i + 1) * link.chunkSize - link.offset) - from).toInt()
		count > 0 && readAll(count) { at, step -> target.read(from + at, data, at, step) } && CRC32().apply { update(data, 0, count) }.value == sum
	}
}
