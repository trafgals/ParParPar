package io.github.trafgals.dmid.core

import java.io.File
import java.security.MessageDigest
import java.util.BitSet
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import org.json.JSONObject

/** The file that an upload is made from. It must not change on the way, nor before it is used to repair the upload. */
internal class Original(private val source: Source) {
	val length = source.length
	private val modified = source.modified
	private val sample by lazy(::sample)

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

	/** By what to know it again. */
	fun about(): JSONObject = JSONObject().put("size", length).put("mtimeMs", modified).put("sample", sample)
	/** Whether it is still the file that this was said [about]. */
	fun isThat(about: JSONObject): Boolean {
		val before = about.optDouble("mtimeMs", 0.0).toLong()
		return about.optLong("size") == length && (before == 0L || modified == 0L || before == modified) && about.optString("sample", sample) == sample
	}
	/** Makes sure that nobody has changed it since this object was made. Not [thorough]: only as far as that can be seen at once. */
	fun check(thorough: Boolean = true) {
		if(source.length != length || source.modified != modified || (thorough && sample() != sample))
			throw UploadException(UploadException.Kind.CHANGED, "The file was changed while it was being uploaded. It has to be uploaded again from the beginning")
	}

	fun read(at: Long, to: ByteArray, offset: Int, count: Int) {
		if(!readAll(count) { n, step -> source.read(at + n, to, offset + n, step) })
			throw UploadException(UploadException.Kind.CHANGED, "The file became shorter while it was being uploaded")
	}
}

/**
 * Posts articles of an upload, which it calculates from the [original].
 *
 * [attempts] says under which attempt each article is on the server. If it is not: -1 minus the next attempt to try. It
 * is kept up to date, and [onplaced] is told, by any thread. [onrefused] is told when the server does not take one, and can
 * go on without it. In [rowsFile] are the extra rows while they are needed. An earlier one is used again. [memory] is about
 * how many bytes this may use.
 */
internal class Sender(private val layout: Layout, private val original: Original, private val rowsFile: File, private val attempts: ByteArray, private val placer: Placer,
		private val memory: Long, private val onrefused: (number: Int, UploadException) -> Unit = { _, e -> throw e },
		private val onplaced: (type: Char, index: Int, attempt: Int) -> Unit = { _, _, _ -> }) {
	private val tell = placer.tell

	/** Posts those of the articles, by their [numbers], that are not there, and makes sure that all of them can be read back. */
	fun send(numbers: IntArray) {
		fun length(numbers: IntArray) = numbers.sumOf { layout.articleLength(it).toLong() }
		val total = length(numbers); var asked = numbers
		while(true) {
			tell.begin(Phase.SENDING, asked.sumOf { if(attempts[it] < 0) 0L else layout.articleLength(it).toLong() } + total - length(asked), total)
			Round(BitSet().also { todo -> asked.forEach { if(attempts[it] < 0) todo.set(it) } }).run()
			tell.tellNow()
			original.check()

			tell.begin(Phase.CHECKING, total - length(asked), total)
			val placed = asked.filter { attempts[it] >= 0 }.toIntArray()
			asked = placer.lost(placed, { placer.sealer.messageId(layout.type(it), layout.index(it), attempts[it].toInt()) }) { tell.add(layout.articleLength(it).toLong()) }
			if(asked.isEmpty()) break
			// The server took them, but they never appeared. Post them again, under the next number.
			for(n in asked) attempts[n] = (-2 - attempts[n]).toByte()
		}
	}

	/** Some repair blocks need all of a group, so it is dealt with as a whole. [data] and [repair] are the columns to read and to make. */
	private class Group(val line: Int, val data: ArrayDeque<Int>, val repair: List<Int>, val parity: Mixer?) {
		/** How much of the data is not in the repair blocks yet, and then how many of those were not taken out yet. */
		var left = data.size
	}
	private class Task(val group: Group, val column: Int)

	companion object {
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

	/** Posts the articles [todo], one group after the other, and then those of the extra rows. */
	private inner class Round(private val todo: BitSet) {
		private val hands = placer.hands
		private val room = layout.blockLength(0)
		/** The sets with something to post in their extra rows. These are calculated in the meantime. */
		private val sets = (layout.groups until layout.lines).filter { line -> lost(line, columns(line)).isNotEmpty() }.map(layout::setOf).distinct()
		private val forRows = if(sets.isEmpty()) 0 else memory / 4
		// A few threads more than connections, so that an article is always ready for the next connection that is free.
		private val limits = shares((memory - forRows) / room, minOf(placer.pool.server.connections + 4, todo.cardinality()), layout.groupData, layout.groupRepair)
		private val count = limits.first
		private val most = limits.second // groups whose repair blocks are in memory at once

		private val lock = ReentrantLock()
		private val changed = lock.newCondition()
		private var open = 0
		private var at = 0 // the next line
		private var current: Group? = null // some of its data was not given to a thread yet
		private val ready = ArrayDeque<Task>()
		private var idle = 0
		private var rows: RowsFile? = null // when all that is needed is in there

		/**
		 * What was read from a file that somebody is changing must neither be sent nor count as done. It could look the same
		 * again later, and then nobody would know. To be called after reading: the time changes before the content does.
		 */
		private fun unchanged() = original.check(thorough = false)
		private fun columns(line: Int) = (0 until layout.groupCount(line)) + (layout.groupData until layout.groupData + layout.groupRepair)
		private fun lost(line: Int, columns: Iterable<Int>) = columns.filter { todo[layout.at(line, it)] }

		fun run() {
			if(sets.isEmpty()) return hands.run(count, ::work)
			val first = AtomicBoolean(true)
			RowsFile(rowsFile, layout).use { file -> hands.run(count + 1) { if(first.getAndSet(false)) calculate(file) else work() } }
		}

		private fun calculate(file: RowsFile) {
			val left = sets.filter { !file.isMade(it) }
			var done = 0L; val total = left.size.toDouble() / layout.sets * original.length
			for(set in left) file.make(set, forRows, ::unchanged) { group, column, count, to ->
				hands.check()
				val from = (layout.groupFirst(group) + column).toLong() * layout.chunkSize
				val length = minOf(count.toLong() * layout.chunkSize, original.length - from).toInt()
				original.read(from, to, 0, length)
				done += length
				// It is only of interest when everyone waits for this.
				if(lock.withLock { idle == this.count && open == 0 }) tell.meanwhile((done / total).coerceAtMost(1.0))
				length
			}
			tell.meanwhile(null)
			lock.withLock {
				rows = file
				changed.signalAll()
			}
		}

		/** The next thing to do. Null if nothing is left. */
		private fun next(): Task? = lock.withLock {
			while(true) {
				hands.check()
				ready.removeFirstOrNull()?.let { return it }
				val group = current ?: advance()
				if(group != null) {
					val column = group.data.removeFirst()
					current = if(group.data.isEmpty()) null else group
					return Task(group, column)
				}
				if(open == 0 && at == layout.lines) return null
				idle++
				changed.await(200, TimeUnit.MILLISECONDS)
				idle--
			}
			@Suppress("UNREACHABLE_CODE") null
		}
		/** The next line with something to do. Null if there is none, or if it cannot be done yet. */
		private fun advance(): Group? {
			while(at < layout.lines) {
				val line = at; val lost = lost(line, columns(line)); val repair = lost.filter { it >= layout.groupData }
				if(line < layout.groups && repair.isNotEmpty()) {
					if(open == most) return null // there is no memory for it now
					at++
					open++
					return Group(line, ArrayDeque((0 until layout.groupCount(line)).toList()), repair, Repair.parity(layout.groupData, layout.groupRepair, layout.blockLength(line)))
				}
				if(line >= layout.groups && lost.isNotEmpty() && rows == null) return null
				at++
				if(lost.isNotEmpty()) return Group(line, ArrayDeque(lost), listOf(), null)
			}
			return null
		}

		private fun work() {
			val data = ByteArray(Sealer.BEFORE + room + Sealer.AFTER)
			while(true) {
				val task = next() ?: return
				val group = task.group; val parity = group.parity
				val n = layout.at(group.line, task.column); val length = layout.articleLength(n)
				if(group.line >= layout.groups) rows!!.read(n, data, Sealer.BEFORE)
				else if(task.column < layout.groupData) {
					original.read(n.toLong() * layout.chunkSize, data, Sealer.BEFORE, length)
					if(parity != null) {
						parity.add(task.column, data, Sealer.BEFORE, length)
						lock.withLock {
							if(--group.left == 0) {
								group.repair.forEach { ready.add(Task(group, it)) }
								group.left = group.repair.size
								changed.signalAll()
							}
						}
					}
				} else {
					parity!!.copy(task.column - layout.groupData, data, Sealer.BEFORE)
					lock.withLock {
						if(--group.left == 0) {
							open--
							changed.signalAll()
						}
					}
				}

				if(!todo[n]) continue // it was only needed for the repair blocks
				val type = layout.type(n); val index = layout.index(n)
				placer.sealer.seal(type, index, data, length)
				var told = 0
				fun sent(bytes: Int) {
					val now = minOf(bytes, length)
					tell.add((now - told).toLong())
					told = now
				}
				unchanged()
				val attempt = try { placer.place(type, index, -1 - attempts[n], data, Sealer.BEFORE + length + Sealer.AFTER, ::sent) } catch(e: UploadException) {
					if(e.kind != UploadException.Kind.REFUSED) throw e
					onrefused(n, e)
					continue
				}
				sent(length)
				attempts[n] = attempt.toByte()
				onplaced(type, index, attempt)
			}
		}
	}
}
