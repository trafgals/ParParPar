package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import org.json.JSONObject

/** Something to upload. Several threads read from it at the same time, at different places. */
interface Source : Closeable {
	/** Its length in bytes, as it is now. */
	val length: Long
	/** When it was last changed, in milliseconds since 1970. 0 if nobody knows. */
	val modified: Long
	/** Reads up to [count] bytes from position [at] on. Returns how many it were; 0 or less at the end. */
	fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int
	override fun close() {}
}

/** A file, or anything else that a channel can read from at any place. [changed] says when it was last changed. */
class FileSource(private val channel: FileChannel, private val changed: () -> Long = { 0 }) : Source {
	constructor(file: File) : this(RandomAccessFile(file, "r").channel, file::lastModified)

	override val length: Long get() = channel.size()
	override val modified: Long get() = changed()
	override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int = channel.read(ByteBuffer.wrap(to, offset, count), at)
	override fun close() = channel.close()
}

/**
 * Uploads a file: adds repair data, encrypts, posts, and then makes sure that every article can be read back.
 *
 * What is done is kept in [journal], a small file that does not have to exist yet. If the upload stops, for whatever
 * reason, an uploader for the same file and the same journal goes on where it was, and the link stays the same.
 * The journal is never deleted here. Delete it when the link is safe and [finished] is true, or to begin anew.
 *
 * Creating one reads and writes files, but does not need the network. It throws an [UploadException] if the file is
 * empty, or not the one that the journal is about. [memory] is about how many bytes [upload] may use.
 */
class Uploader internal constructor(private val source: Source, name: String, journal: File, private val pool: Pool, private val posting: Posting,
		shape: Shape, private val priority: Int, private val times: Times, private val memory: Long) {
	constructor(source: Source, name: String, journal: File, pool: Pool, posting: Posting, shape: Shape = Shape.ORIGINAL,
		times: Times = Times(), memory: Long = Runtime.getRuntime().maxMemory() / 4) : this(source, name, journal, pool, posting, shape, TRANSFER, times, memory)

	private val journal = Journal(journal)
	/** Known, and safe in the journal, before anything is posted. */
	val link: Link
	/** Whether an earlier upload goes on. */
	val resumed: Boolean
	/** Whether everything has been uploaded and can be read. */
	val finished: Boolean get() = journal.finished
	/** How much there is to send in total, with the repair data. */
	val size: Long

	private val layout: Layout
	// The attempt under which each article is on the server. If it is not: -1 minus the next attempt to try.
	private val attempts: ByteArray
	private val modified = source.modified
	private val sample: String

	init {
		val length = source.length
		if(length <= 0) throw UploadException(UploadException.Kind.EMPTY, "The file is empty")
		sample = sample()
		val about = this.journal.about
		resumed = about != null
		if(about == null) {
			link = Link.create(length, name, shape)
			this.journal.begin(JSONObject().put("link", link.canonical()).put("size", length).put("mtimeMs", modified).put("sample", sample))
		} else {
			val before = about.optDouble("mtimeMs", 0.0).toLong()
			if(about.optLong("size") != length || (before != 0L && modified != 0L && before != modified) || about.optString("sample", sample) != sample)
				throw UploadException(UploadException.Kind.CHANGED, "The file has changed since its upload began. It has to be uploaded again from the beginning")
			link = try { Link.parse(about.optString("link")) } catch(e: LinkException) { throw IOException("$journal is damaged: it has no usable link", e) }
			if(link.length != length) throw IOException("$journal is damaged: its link belongs to another file")
		}
		layout = Layout(link)
		size = (0 until layout.articles).sumOf { layout.articleLength(it).toLong() }
		attempts = ByteArray(layout.articles) { -1 }
		this.journal.read { type, index, attempt ->
			if(attempt < MAX_ATTEMPTS && ((type == 'd' && index < layout.chunks) || (type == 'p' && index < layout.articles - layout.chunks)))
				attempts[layout.number(type, index)] = attempt.toByte()
		}
	}

	/**
	 * A checksum of a few pieces of the file, for the case that somebody has changed it and then set the time back. If
	 * nobody knows when it was changed, only a checksum of all of it can tell.
	 */
	private fun sample(): String {
		val hash = MessageDigest.getInstance("SHA-256"); val length = source.length; val piece = ByteArray(if(modified == 0L) 65536 else 4096)
		fun add(at: Long) = hash.update(piece, 0, minOf(piece.size.toLong(), length - at).toInt().also { read(at, piece, 0, it) })
		val last = maxOf(0, length - piece.size)
		if(modified == 0L) for(at in 0 until length step piece.size.toLong()) add(at)
		else for(i in 0..15) add(last / 15 * i + last % 15 * i / 15)
		return hash.digest().joinToString("") { "%02x".format(it) }
	}
	private fun read(at: Long, to: ByteArray, offset: Int, count: Int) {
		if(!readAll(count) { n, step -> source.read(at + n, to, offset + n, step) })
			throw UploadException(UploadException.Kind.CHANGED, "The file became shorter while it was being uploaded")
	}
	private fun checkSource() {
		if(source.length != link.length || source.modified != modified || sample() != sample)
			throw UploadException(UploadException.Kind.CHANGED, "The file was changed while it was being uploaded. It has to be uploaded again from the beginning")
	}

	/**
	 * Uploads what is missing, and returns when everything can be read back. That can take some minutes longer than
	 * sending it. When [wanted] turns false it stops within a few seconds, with a [java.util.concurrent.CancellationException].
	 * Other exceptions say what is wrong: an [UploadException], or a [NntpException] whose kind is DENIED if the
	 * account may not post. After any of them, another call goes on from there.
	 *
	 * [progress] and [wanted] are called often and by different threads, but [progress] only by one at a time.
	 */
	fun upload(wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}) {
		val hands = Hands(wanted); val tell = Teller(progress)
		if(finished) return tell.begin(Phase.CHECKING, size, size)
		val placer = Placer(link, pool, posting, priority, times, hands, tell)
		fun length(numbers: IntArray) = numbers.sumOf { layout.articleLength(it).toLong() }
		try {
			var asked = IntArray(layout.articles) { it }
			while(true) {
				tell.begin(Phase.SENDING, asked.sumOf { if(attempts[it] < 0) 0L else layout.articleLength(it).toLong() } + size - length(asked), size)
				Round(placer).run()
				tell.tellNow()
				checkSource()

				tell.begin(Phase.CHECKING, size - length(asked), size)
				asked = placer.lost(asked, { placer.sealer.messageId(layout.type(it), layout.index(it), attempts[it].toInt()) }) { tell.add(layout.articleLength(it).toLong()) }
				if(asked.isEmpty()) break
				// The server took them, but they never appeared. Post them again, under the next number.
				for(n in asked) attempts[n] = (-2 - attempts[n]).toByte()
			}
			journal.finish()
			tell.tellNow()
		} finally { journal.close() }
	}

	/** Some repair blocks need all of a group, so it is dealt with as a whole. [data] and [repair] are what to read and what to make. */
	private class Group(val number: Int, val data: ArrayDeque<Int>, val repair: List<Int>, val parity: Mixer?) {
		/** How much of the data is not in the repair blocks yet, and then how many of those were not taken out yet. */
		var left = data.size
	}
	private class Task(val group: Group, val type: Char, val i: Int)

	internal companion object {
		/**
		 * How many threads there can be, up to [threads], and how many groups at once, if there is memory for [blocks]
		 * articles. Each thread has one of them, and each group all of its [repair] articles. At least one of each has to be.
		 */
		fun shares(blocks: Long, threads: Int, data: Int, repair: Int): Pair<Int, Int> {
			for(n in threads downTo 1) {
				// While the last ones are made for one group, the other threads need something to do.
				val groups = 1 + (n + data + repair - 1) / (data + repair)
				if(n + groups.toLong() * repair <= blocks) return Pair(n, groups)
			}
			return Pair(1, 1)
		}
	}

	/** Posts everything that is not on the server, one group after the other. */
	private inner class Round(private val placer: Placer) {
		private val hands = placer.hands
		private val room = minOf(layout.chunkSize.toLong(), (link.length + 7) / 8 * 8).toInt()
		// A few threads more than connections, so that an article is always ready for the next connection that is free.
		private val limits = shares(memory / room, minOf(pool.server.connections + 4, layout.articles), link.groupData, link.groupRepair)
		private val count = limits.first
		private val most = limits.second // groups whose repair blocks are in memory at once

		private val lock = ReentrantLock()
		private val changed = lock.newCondition()
		private var open = 0
		private var at = 0 // the next group
		private var current: Group? = null // some of its data was not given to a thread yet
		private val ready = ArrayDeque<Task>()

		fun run() = hands.run(count, ::work)

		/** The next thing to do. Null if nothing is left. */
		private fun next(): Task? = lock.withLock {
			while(true) {
				hands.check()
				ready.removeFirstOrNull()?.let { return it }
				val group = current ?: advance()
				if(group != null) {
					val i = group.data.removeFirst()
					current = if(group.data.isEmpty()) null else group
					return Task(group, 'd', i)
				}
				if(open == 0 && at == layout.groups) return null
				changed.await(200, TimeUnit.MILLISECONDS)
			}
			@Suppress("UNREACHABLE_CODE") null
		}
		/** The next group with something to do. Null if there is none, or if there is no memory for it now. */
		private fun advance(): Group? {
			while(at < layout.groups) {
				val first = layout.groupFirst(at); val size = layout.groupCount(at)
				val repair = (0 until link.groupRepair).filter { attempts[layout.number('p', at * link.groupRepair + it)] < 0 }
				if(repair.isNotEmpty()) {
					if(open == most) return null
					open++
					return Group(at, ArrayDeque((0 until size).toList()), repair, Repair.parity(link.groupData, link.groupRepair, layout.blockLength(at++)))
				}
				val data = (0 until size).filter { attempts[first + it] < 0 }
				at++
				if(data.isNotEmpty()) return Group(at - 1, ArrayDeque(data), repair, null)
			}
			return null
		}

		private fun work() {
			val data = ByteArray(Sealer.BEFORE + room + Sealer.AFTER)
			while(true) {
				val task = next() ?: return
				val group = task.group; val parity = group.parity
				val index = if(task.type == 'd') layout.groupFirst(group.number) + task.i else group.number * link.groupRepair + task.i
				val length = layout.articleLength(task.type, index)
				if(task.type == 'd') {
					read(index.toLong() * layout.chunkSize, data, Sealer.BEFORE, length)
					if(parity != null) {
						parity.add(task.i, data, Sealer.BEFORE, length)
						lock.withLock {
							if(--group.left == 0) {
								group.repair.forEach { ready.add(Task(group, 'p', it)) }
								group.left = group.repair.size
								changed.signalAll()
							}
						}
					}
				} else {
					parity!!.copy(task.i, data, Sealer.BEFORE)
					lock.withLock {
						if(--group.left == 0) {
							open--
							changed.signalAll()
						}
					}
				}

				val n = layout.number(task.type, index)
				if(attempts[n] >= 0) continue // it was only needed for the repair blocks
				placer.sealer.seal(task.type, index, data, length)
				var told = 0
				fun sent(bytes: Int) {
					val now = minOf(bytes, length)
					placer.tell.add((now - told).toLong())
					told = now
				}
				val attempt = placer.place(task.type, index, -1 - attempts[n], data, Sealer.BEFORE + length + Sealer.AFTER, ::sent)
				sent(length)
				attempts[n] = attempt.toByte()
				journal.add(task.type, index, attempt.toLong())
			}
		}
	}
}
