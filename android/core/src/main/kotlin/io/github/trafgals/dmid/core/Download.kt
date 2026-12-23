package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.util.TreeMap
import java.util.concurrent.atomic.AtomicBoolean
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

/**
 * Saves a file, or a smaller version of one, and rebuilds what the server has lost. Its parts are fetched from the
 * beginning on, several at once.
 *
 * What is done is kept in [journal], a small file that does not have to exist yet. If the download stops, for
 * whatever reason, one for the same link, target and journal goes on where it was. Without a journal it starts anew,
 * and what is in [target] is overwritten. The journal is never deleted here.
 *
 * Creating one only reads. [memory] is about how many bytes [save] may use.
 */
class Download(private val link: Link, private val target: Target, journal: File, private val pool: Pool,
		private val times: Times = Times(), private val memory: Long = Runtime.getRuntime().maxMemory() / 4) {
	private val layout = Layout(link)
	private val journal = Journal(journal, "download")
	private val saved = BooleanArray(layout.chunks)
	/** Whether an earlier download goes on. */
	val resumed: Boolean
	private var begun: Boolean
	/** Whether the whole file has been saved. */
	val finished: Boolean get() = begun && journal.finished

	init {
		val about = this.journal.about; var end = 0L
		if(about != null) {
			if(about.optString("link").substringBefore("&dn=") != link.id) throw IOException("$journal belongs to another download")
			this.journal.read { _, index, _ ->
				if(index < layout.chunks) {
					saved[index] = true
					end = maxOf(end, index.toLong() * layout.chunkSize + layout.chunkLength(index))
				}
			}
			// The file was deleted or replaced in the meantime.
			if(target.length < end) saved.fill(false)
		}
		resumed = saved.any { it }
		begun = resumed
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
			try { round.run() } catch(e: Throwable) {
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

	private class Group(val number: Int, var left: Int) {
		val missing = ArrayList<Int>()
		/** Why something that could not be had may not be lost after all. */
		@Volatile var problem: IOException? = null
	}

	private inner class Round(private val hands: Hands, private val tell: Teller) {
		private val sealer = Sealer(link)
		private val patience = Patience(pool, times, hands, tell)
		private var at = 0 // the next part of the file
		private var group: Group? = null
		private val written = ArrayList<Int>() // but perhaps not on the disk yet
		private var keptAt = now()
		private val keeping = Any()
		private val repairing = Any()
		private val looked = AtomicBoolean()
		/** That of a group that could not be completed. */
		@Volatile var problem: IOException? = null

		fun run() {
			val room = minOf(layout.chunkSize.toLong(), link.length)
			// An article is in memory as it came, decoded, and decrypted.
			hands.run(minOf(pool.server.connections + 2L, memory / (3 * room), layout.chunks.toLong()).toInt().coerceAtLeast(1)) {
				while(true) {
					hands.check()
					val (group, i) = next() ?: break
					val data = fetch(group, i)
					if(data != null) write(i, data, data.size)
					if(synchronized(group) {
						if(data == null) group.missing.add(i - layout.groupFirst(group.number))
						--group.left == 0 && group.missing.isNotEmpty()
					}) {
						// One at a time, because of the memory. The others can go on fetching.
						if(!synchronized(repairing) { repair(group) }) group.problem?.let { problem = it }
					}
				}
			}
		}

		@Synchronized private fun next(): Pair<Group, Int>? {
			while(at < layout.chunks) {
				val i = at++; val g = layout.groupOf(i)
				if(group?.number != g) group = Group(g, (i until layout.groupFirst(g) + layout.groupCount(g)).count { !saved[it] })
				if(!saved[i]) return Pair(group!!, i)
			}
			return null
		}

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
			val length = layout.articleLength(type, index)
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

		private fun write(i: Int, data: ByteArray, length: Int) {
			target.write(i.toLong() * layout.chunkSize, data, 0, length)
			saved[i] = true
			if(synchronized(written) {
				written.add(i)
				(written.size.toLong() * layout.chunkSize >= 64 shl 20 || now() - keptAt >= times.keep).also { if(it) keptAt = now() }
			}) keep()
		}
		/** Notes in the journal what was saved. First it has to be on the disk, or a power failure could leave holes. */
		fun keep() = synchronized(keeping) {
			val some = synchronized(written) { ArrayList(written).also { written.clear() } }
			if(some.isNotEmpty()) {
				target.sync()
				for(i in some) journal.add('d', i, 0)
			}
		}

		/**
		 * Rebuilds what is missing in a group, from the rest of it, which was saved already, and its repair articles.
		 * Returns whether that was possible.
		 */
		private fun repair(group: Group): Boolean {
			val g = group.number; val first = layout.groupFirst(g); val block = layout.blockLength(g); val missing = group.missing.sorted()
			if(missing.size == layout.groupCount(g) && looked.compareAndSet(false, true) && nothingLeft(group)) synchronized(this) { at = layout.chunks }
			if(missing.size > link.groupRepair) return false
			val need = (2L * missing.size + 1) * block
			if(need > memory) {
				group.problem = IOException("A part of the file is missing, and rebuilding it needs ${(need shr 20) + 1} MB of memory, more than there is")
				return false
			}

			val repairs = TreeMap<Int, ByteArray>()
			for(r in 0 until link.groupRepair) if(repairs.size < missing.size) article(group, 'p', g * link.groupRepair + r)?.let { repairs[r] = it }
			if(repairs.size < missing.size) return false
			val mixer = Repair.rebuild(missing, repairs.keys.toList(), link.groupData, block)
			for((r, data) in repairs) mixer.add(link.groupData + r, data, 0, data.size)
			repairs.clear()
			val data = ByteArray(block)
			for(j in 0 until layout.groupCount(g)) if(j !in missing) {
				hands.check()
				val from = (first + j).toLong() * layout.chunkSize; val length = layout.chunkLength(first + j)
				if(!readAll(length) { n, step -> target.read(from + n, data, n, step) }) throw IOException("The file became shorter while it was being saved")
				mixer.add(j, data, 0, length)
			}
			missing.forEachIndexed { i, j ->
				mixer.copy(i, data, 0)
				write(first + j, data, layout.chunkLength(first + j))
				tell.add(layout.chunkLength(first + j).toLong())
			}
			return true
		}

		/** Asks for articles from all over the file. If none is there, going through all of them would be a waste of time. */
		private fun nothingLeft(group: Group): Boolean {
			val some = (0L..49).map { ((layout.chunks - 1) * it / 49).toInt() }.distinct()
			return ask(group) { (0 until MAX_ATTEMPTS).none { a -> there(some.map { sealer.messageId('d', it, a) }).any { it } } } ?: false
		}
	}
}
