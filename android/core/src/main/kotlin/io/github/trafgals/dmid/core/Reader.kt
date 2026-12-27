package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Future
import java.util.concurrent.FutureTask
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Too many articles of a group are gone to rebuild this part. */
class LostDataException(chunk: Int) : IOException("Part ${chunk + 1} of the file is lost: too many articles are missing")

/** One copy of an article with [length] bytes of content. Null if the server does not have it, or if it is damaged. */
internal fun Pool.article(sealer: Sealer, type: Char, index: Int, attempt: Int, length: Int, priority: Int, wanted: () -> Boolean, onread: (Int) -> Unit = {}): ByteArray? {
	val (body, n) = body(sealer.messageId(type, index, attempt), length + length / 32 + 1024, priority, onread, wanted) ?: return null
	val sealed = YEnc.decode(body, n) ?: return null
	return sealer.open(type, index, sealed)?.takeIf { it.size == length }
}

/** How long to believe that an article does not exist. They do appear later, for example when re-posted. */
private const val GONE_MS = 60000L

/**
 * Reads an upload, or the file in it that the [link] stands for: fetches, checks and repairs its parts. [cacheBytes] is how
 * much memory to use for keeping parts. Repairs may use as much again while they run.
 */
class Reader(private val link: Link, internal val pool: Pool, private val cacheBytes: Long) : Closeable {
	val length: Long get() = link.length
	private val layout = Layout(link)
	private val sealer = Sealer(link)
	private val threads = ThreadPoolExecutor(0, Int.MAX_VALUE, 5, TimeUnit.SECONDS, SynchronousQueue()) { r ->
		Thread(null, r, "dmid", 256 * 1024).apply { isDaemon = true }
	}
	private val gone = HashMap<String, Long>()
	private val tasks = HashMap<Any, Task<*>>()
	private val cache = object : LinkedHashMap<String, ByteArray>(64, 0.75f, true) {}
	private var cached = 0L
	private val maxAhead = minOf(maxOf(4, pool.server.connections * 2), maxOf(1L, cacheBytes / 3 / link.chunkSize).toInt())
	// What repairs may use at the same time, in kB. Large ones have to take turns.
	private val room = (cacheBytes shr 10).toInt()
	private val free = Semaphore(room, true)
	private val fixed = HashSet<Int>()
	private val lost = HashSet<Int>()

	/** Number of parts that were rebuilt. */
	val repaired: Int get() = synchronized(fixed) { fixed.size }
	/** Number of parts that were read as zeros because they cannot be rebuilt. */
	val unrecoverable: Int get() = synchronized(lost) { lost.size }

	private class Task<T>(work: (() -> Boolean) -> T) {
		@Volatile var waiters = 0
		val result = FutureTask { work { waiters > 0 } }
	}

	/** Shares one running operation between threads that want the same thing. It is told when none is left. */
	private fun <T> shared(key: Any, wanted: () -> Boolean, work: (() -> Boolean) -> T): T {
		val task = synchronized(tasks) {
			@Suppress("UNCHECKED_CAST")
			val running = tasks[key] as Task<T>?
			val t = running ?: Task(work).also { tasks[key] = it }
			t.waiters++ // before it starts, or it would find that nobody wants it
			if(running == null) try { threads.execute(t.result) } catch(e: RejectedExecutionException) {
				tasks.remove(key) // or the next one would wait for it
				throw e
			}
			t
		}
		try {
			while(true) {
				if(!wanted() || threads.isShutdown) throw CancellationException()
				try {
					return task.result.get(200, TimeUnit.MILLISECONDS)
				} catch(e: TimeoutException) { /* look at wanted() again */ }
			}
		} catch(e: ExecutionException) {
			throw e.cause!!
		} finally {
			synchronized(tasks) {
				if(--task.waiters == 0 && tasks[key] === task) tasks.remove(key)
			}
		}
	}

	private fun cacheGet(key: String): ByteArray? = synchronized(cache) { cache[key] }
	private fun cachePut(key: String, v: ByteArray) = synchronized(cache) {
		if(cache.put(key, v) == null) cached += v.size
		val i = cache.entries.iterator()
		while(cached > cacheBytes && cache.size > 1) {
			cached -= i.next().value.size
			i.remove()
		}
	}

	private fun fetch(type: Char, index: Int, attempt: Int, priority: Int, wanted: () -> Boolean): ByteArray? =
		pool.article(sealer, type, index, attempt, layout.articleLength(type, index), priority, wanted)

	/** The content of one article, or null if the server has no good copy. An exception means that is not certain. */
	private fun article(type: Char, index: Int, priority: Int, wanted: () -> Boolean): ByteArray? {
		val key = "$type$index"
		val known = synchronized(gone) { gone[key] }
		if(known != null && System.nanoTime() / 1_000_000 - known < GONE_MS) return null
		cacheGet(key)?.let { return it }
		return shared(key, wanted) { still ->
			var plain = fetch(type, index, 0, priority, still)
			if(plain == null) {
				// Look for re-posts under the other attempt numbers all at once: one round trip, not four.
				val others = (1 until MAX_ATTEMPTS).map { a -> threads.submit<ByteArray?> { fetch(type, index, a, 0, still) } }
				var error: Throwable? = null
				for(f in others) try { plain = f.get() ?: plain } catch(e: ExecutionException) { error = e.cause }
				if(plain == null && error != null) throw error
			}
			synchronized(gone) { if(plain == null) gone[key] = System.nanoTime() / 1_000_000 else gone.remove(key) }
			plain?.also { cachePut(key, it) }
		}
	}

	/**
	 * The content of a part of the upload, rebuilt if necessary. Throws an [IOException], or a [CancellationException]
	 * if it is no longer [wanted], this reader was closed, or the thread was told to stop.
	 */
	fun chunk(i: Int, priority: Int, wanted: () -> Boolean): ByteArray = try { find(i, priority, wanted) } catch(e: Throwable) {
		throw when(e) {
			is InterruptedException, is RejectedExecutionException -> CancellationException()
			is OutOfMemoryError -> IOException("Not enough memory", e)
			else -> e
		}
	}

	private fun find(i: Int, priority: Int, wanted: () -> Boolean): ByteArray {
		cacheGet("d$i")?.let { return it }
		try {
			article('d', i, priority, wanted)?.let { return it }
		} catch(e: NntpException) {
			// The server is there but will not hand over this article: rebuild it.
			if(e.kind != NntpException.Kind.PROTOCOL) throw e
		}
		val g = layout.groupOf(i)
		return shared(g, wanted) { still -> repair(g, priority, still) }[i] ?: throw LostDataException(i)
	}

	/** Bytes [from] to [to] (not included) of the file. For small pieces: all parts they are in are fetched one by one. */
	fun read(from: Long, to: Long, priority: Int, wanted: () -> Boolean): ByteArray {
		val out = ByteArray((to - from).toInt())
		val first = link.offset + from; val end = link.offset + to; var at = first
		while(at < end) {
			val i = (at / link.chunkSize).toInt(); val skip = (at % link.chunkSize).toInt()
			val part = chunk(i, priority, wanted)
			val n = minOf((end - at).toInt(), part.size - skip)
			System.arraycopy(part, skip, out, (at - first).toInt(), n)
			at += n
		}
		return out
	}

	/** The parts of group [g] by number, without those that cannot be rebuilt. */
	private fun repair(g: Int, priority: Int, wanted: () -> Boolean): Map<Int, ByteArray> {
		// At worst: the group, with repair blocks in place of what is missing, the rebuilt blocks,
		// one in the making, and a shortened copy of the last.
		val blocks = layout.groupCount(g) + minOf(layout.groupCount(g), layout.groupRepair) + 2L
		val size = (blocks * layout.blockLength(g) + 1023) shr 10
		if(size > room) throw IOException("A part of the file is missing, and rebuilding it needs ${(size + 1023) shr 10} MB of memory, more than this app may use")
		while(!free.tryAcquire(size.toInt(), 200, TimeUnit.MILLISECONDS)) if(!wanted()) throw CancellationException()
		try { return rebuild(g, priority, wanted) } finally { free.release(size.toInt()) }
	}

	private fun rebuild(g: Int, priority: Int, wanted: () -> Boolean): Map<Int, ByteArray> {
		val first = layout.groupFirst(g)
		val count = layout.groupCount(g)

		var error: IOException? = null
		fun start(type: Char, index: Int): Future<ByteArray?> = threads.submit<ByteArray?> {
			cacheGet("$type$index") ?: article(type, index, priority, wanted) // may have just been rebuilt
		}
		fun finish(f: Future<ByteArray?>): ByteArray? = try { f.get() } catch(e: ExecutionException) {
			error = e.cause as? IOException ?: throw e.cause!!
			null
		}
		// At least one repair article is certainly needed, so ask for it straight away.
		val repairs = HashMap<Int, ByteArray>()
		val base = g * layout.groupRepair
		var next = 0
		var asked = ArrayList<Pair<Int, Future<ByteArray?>>>()
		if(layout.groupRepair > 0) asked.add(Pair(next, start('p', base + next++)))
		val blocks = (0 until count).map { start('d', first + it) }.map { finish(it) }
		val missing = blocks.count { it == null }
		while(true) {
			while(repairs.size + asked.size < missing && next < layout.groupRepair) asked.add(Pair(next, start('p', base + next++)))
			if(asked.isEmpty()) break
			val now = asked
			asked = ArrayList()
			for((r, f) in now) finish(f)?.let { repairs[r] = it }
		}

		val all = HashMap<Int, ByteArray>()
		blocks.forEachIndexed { j, b -> if(b != null) all[first + j] = b }
		if(repairs.size < missing) {
			// Only certain to be lost if the server could be asked about everything.
			error?.let { throw it }
			return all
		}
		for((j, block) in Repair.reconstruct(blocks, repairs, link.groupData, layout.blockLength(g))) {
			val length = layout.chunkLength(first + j)
			val plain = if(length == block.size) block else block.copyOf(length)
			cachePut("d${first + j}", plain)
			all[first + j] = plain
			synchronized(fixed) { fixed.add(first + j) }
		}
		return all
	}

	/**
	 * Reads the file from [position] on. For one thread; interrupting it ends a read. Lost parts read as zeros, which a
	 * player can live with, or if it has to be [exact] they are a [LostDataException].
	 */
	fun open(position: Long, exact: Boolean = false): Stream = Stream(position, exact)

	inner class Stream internal constructor(position: Long, private val exact: Boolean) : Closeable {
		private var at = link.offset + position // in the upload
		private val end = link.offset + link.length
		private val last = link.chunks.last
		@Volatile private var open = true
		private val window = HashMap<Int, Future<ByteArray>>()
		// Start narrow and widen: on a slow line everything requested at once shares it, and
		// the first part would arrive last.
		private var ahead = 1
		private var zeros = -1 // the last part that zeros were returned for

		/** Returns the number of bytes read, or -1 at the end of the file. */
		fun read(target: ByteArray, offset: Int, length: Int): Int {
			if(at >= end) return -1
			val i = (at / link.chunkSize).toInt()
			for(j in i..i + minOf(ahead, maxAhead, last - i)) window.getOrPut(j) {
				FutureTask { chunk(j, if(j == i) 0 else 1) { open } }.also {
					try { threads.execute(it) } catch(e: RejectedExecutionException) { throw IOException("Closed", e) }
				}
			}
			val data = try {
				window.getValue(i).get().also { if(i != zeros) synchronized(lost) { lost.remove(i) } }
			} catch(e: InterruptedException) {
				throw InterruptedIOException()
			} catch(e: ExecutionException) {
				window.remove(i) // so that reading again tries again
				val cause = e.cause!!
				if(cause is IOException && (exact || cause !is LostDataException)) throw cause
				if(cause !is LostDataException) throw IOException(cause.toString(), cause)
				synchronized(lost) { lost.add(i) }
				zeros = i
				ByteArray(layout.chunkLength(i)).also { window[i] = FutureTask { it }.apply { run() } }
			}
			val from = (at - i.toLong() * link.chunkSize).toInt()
			val n = minOf(length.toLong(), data.size - from.toLong(), end - at).toInt()
			System.arraycopy(data, from, target, offset, n)
			at += n
			if(from + n == data.size) {
				window.remove(i)
				ahead = minOf(maxAhead, ahead * 2 + 1)
			}
			return n
		}

		override fun close() { open = false }
	}

	override fun close() {
		threads.shutdownNow()
		synchronized(cache) { cache.clear(); cached = 0 }
	}
}
