package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import org.json.JSONException
import org.json.JSONObject

// What uploads and downloads have in common.

/**
 * What a transfer is doing. PREPARING: nothing can be sent until some repair data has been calculated. CHECKING:
 * everything was sent, and now it is made sure that it can be read back. RESCUING: what the server has lost is
 * calculated from the rest and the extra repair data of the upload.
 */
enum class Phase { PREPARING, SENDING, CHECKING, RECEIVING, RESCUING }

/**
 * How far a transfer is in this [phase], in bytes, or for some of them just as a share. An upload counts its repair data
 * too, and can go back a little when something has to be sent again. [problem] says what is wrong while nothing moves.
 * The transfer goes on by itself when it can.
 */
class Progress(val phase: Phase, val done: Long, val total: Long, val problem: String?)

/** How long transfers wait, in milliseconds. */
class Times(
	/** Before another try. */
	val retry: Long = 1000,
	/** Between looking for articles that the server took, but does not show yet. Providers copy them from server to server first. */
	val visible: List<Long> = listOf(2000, 10000, 30000, 60000, 120000),
	/** How long it may be that nothing works at all, until a transfer gives up. */
	val outage: Long = 1_200_000,
	/** How often a download makes sure that its data is on the disk, and a list of transfers how far they are. What came since then is lost when the process ends. */
	val keep: Long = 5000
)

/** Priorities for [Pool]. Questions are answered at once, and the smaller versions of a video can be watched before the rest is there. Repairs can wait. */
internal const val ASK = BACKGROUND
internal const val UPLOAD_FIRST = BACKGROUND + 1
internal const val TRANSFER = BACKGROUND + 2
internal const val CARE = BACKGROUND + 3

/** Threads that work together. All stop when one of them has a problem, or when what they do is no longer [wanted]. */
internal class Hands(private val wanted: () -> Boolean) {
	@Volatile private var problem: Throwable? = null

	fun going(): Boolean = problem == null && wanted()
	fun check() { if(!going()) throw CancellationException() }

	/** Runs [work] on [count] threads, and returns when all are done. Throws the problem that one of them had. */
	fun run(count: Int, work: () -> Unit) {
		val threads = ArrayList<Thread>()
		try {
			repeat(count) {
				threads.add(Thread(null, { try { work() } catch(e: Throwable) { fail(e) } }, "dmid", 256 * 1024).apply {
					isDaemon = true
					start()
				})
			}
		} catch(e: Throwable) { fail(e) }
		for(t in threads) while(t.isAlive) {
			// Files can be closed by an interrupt while a thread reads them, so it must not reach the others.
			try { t.join() } catch(e: InterruptedException) { fail(CancellationException()) }
		}
		problem?.let { throw if(it is OutOfMemoryError) IOException("Not enough memory", it) else it }
		check()
	}
	private fun fail(e: Throwable) = synchronized(this) {
		// Why they stopped matters, not that they did.
		if(problem == null || (problem is CancellationException && e !is CancellationException)) problem = e
	}

	fun sleep(ms: Long) {
		val end = now() + ms
		while(true) {
			check()
			val left = end - now()
			if(left <= 0) return
			try { Thread.sleep(minOf(left, 200)) } catch(e: InterruptedException) { throw CancellationException() }
		}
	}
}

/** Passes on how far a transfer is, but not more often than anyone can look. */
internal class Teller(private val tell: (Progress) -> Unit) {
	private val lock = ReentrantLock()
	private val done = AtomicLong()
	@Volatile private var toldAt = 0L
	@Volatile private var movedAt = 0L
	@Volatile private var problem: String? = null
	private var phase = Phase.SENDING
	private var total = 0L
	private var before: Progress? = null

	fun begin(phase: Phase, done: Long, total: Long) {
		lock.lock()
		try {
			this.phase = phase
			this.total = total
			this.done.set(done)
			movedAt = now()
			problem = null // it was about what came before
			say()
		} finally { lock.unlock() }
	}
	fun add(bytes: Long) {
		done.addAndGet(bytes)
		if(bytes > 0) {
			movedAt = now()
			problem = null
		}
		// If another thread is about it, this one does not have to wait.
		if(now() - toldAt >= 100 && lock.tryLock()) try { say() } finally { lock.unlock() }
	}
	/** Something else has to be done first, and [share] of that is. Null when it is over. */
	fun meanwhile(share: Double?) {
		if(share != null && before != null && now() - toldAt < 100) return
		before = share?.let { Progress(Phase.PREPARING, (it * 1000).toLong(), 1000, null) }
		movedAt = now()
		tellNow()
	}
	fun trouble(message: String?) {
		if(now() - movedAt < 3000 || problem == message) return
		problem = message
		tellNow()
	}
	fun tellNow() {
		lock.lock()
		try { say() } finally { lock.unlock() }
	}
	private fun say() {
		toldAt = now()
		tell(before ?: Progress(phase, done.get(), total, problem))
	}
}

/** Keeps a transfer going through an outage. Shared by all its threads. */
internal class Patience(private val pool: Pool, private val times: Times, private val hands: Hands, private val tell: Teller) {
	@Volatile private var workedAt = 0L
	/** Since when nothing works. Null if the last thing did, however long ago: perhaps nothing was asked since then. */
	@Volatile private var brokenAt: Long? = null

	/** Whether nothing has worked for so long that it is time to give up. */
	val over: Boolean get() = brokenAt?.let { now() - it > times.outage } ?: false

	/** The server has given an answer. */
	fun worked() {
		workedAt = now()
		brokenAt = null
	}

	/** Does [work] again and again until it works, or until there is no point in it. */
	inline fun <T> insist(work: () -> T): T {
		var failures = 0; var alone = 0; var failedAt = now()
		while(true) {
			try { return work().also { worked() } } catch(e: NntpException) {
				if(workedAt > failedAt) alone++ // in the meantime something worked for others
				failedAt = now()
				rest(e, ++failures, alone)
			}
		}
	}
	/** Waits before another try, or throws [e] if there is no point in one. */
	fun rest(e: NntpException, failures: Int, alone: Int) {
		hands.check()
		if(brokenAt == null) brokenAt = now()
		if(when(e.kind) {
			NntpException.Kind.AUTH, NntpException.Kind.DENIED, NntpException.Kind.CLOSED -> true
			// After the app was ended, a server can take a while to notice that its old connections are gone.
			NntpException.Kind.LIMIT -> false
			// The server is there, but cannot or will not do this.
			NntpException.Kind.PROTOCOL -> failures >= 5
			// If it has never worked, the settings are probably wrong.
			NntpException.Kind.NETWORK -> !pool.connected
		} || alone >= 20 || over) throw e
		tell.trouble(e.message)
		pool.rest(minOf(30000, times.retry * failures), hands::going)
	}
}

/** Calls [read] until there are [count] bytes. False if there is an end before that. */
internal inline fun readAll(count: Int, read: (done: Int, step: Int) -> Int): Boolean {
	var n = 0
	while(n < count) {
		// Small steps, because Java keeps a buffer of that size for each thread.
		val r = read(n, minOf(count - n, 65536))
		if(r <= 0) return false
		n += r
	}
	return true
}

/**
 * A file that keeps what a transfer has done, so that it can go on after an interruption. The first line says what it
 * is about. The others are added one by one, and it does no harm to lose the last few. For uploads the format is that
 * of the command line tool. Those of downloads have a [kind], so that nobody takes one for the other.
 *
 * Each of these lines has a number of its own: the attempt under which an article was posted, or the checksum of a
 * part that was saved.
 */
internal class Journal(private val file: File, private val kind: String? = null) : Closeable {
	/** What the first line says. Null if there is none, or not all of it: then nothing has been done yet. */
	var about: JSONObject? = null
		private set
	/** Whether the transfer has come to its end. */
	var finished = false
		private set
	private var out: FileOutputStream? = null

	init {
		val text = StringBuilder()
		if(file.exists()) file.bufferedReader().use { r ->
			while(text.length < LIMIT) {
				val c = r.read()
				if(c < 0) break
				if(c != 0) text.append(c.toChar()) // some file systems put zeros where a power failure took something
				if(c == '\n'.code) break
			}
		}
		about = if(!text.endsWith("\n")) null else try { JSONObject(text.toString()) } catch(e: JSONException) { JSONObject() }
		// If the power fails at the very beginning, a part of the first line may be all there is, or nothing.
		// Everything else is not ours, and must not be overwritten.
		val ours = about?.let { it.optInt("dmid") == 1 && it.opt("kind") == kind } ?:
			(text.length < LIMIT && (text.startsWith(BEGINNING) || BEGINNING.startsWith(text)))
		if(!ours) throw IOException("$file is not the journal of ${if(kind == null) "an upload" else "a $kind"}")
	}

	/** Starts anew. When this returns it is on the disk. */
	fun begin(about: JSONObject) {
		close()
		file.createNewFile()
		// It holds the link, so it is nobody else's business.
		file.setReadable(false, false)
		file.setReadable(true, true)
		if(kind != null) about.put("kind", kind)
		FileOutputStream(file).use {
			it.write((BEGINNING + about.toString().substring(1) + "\n").toByteArray())
			it.fd.sync()
		}
		this.about = about
		finished = false
	}

	/** Goes through what was done. */
	fun read(each: (type: Char, index: Int, number: Long) -> Unit) {
		val whole = endsWithNewline()
		file.bufferedReader().use { r ->
			r.readLine()
			var line: String? = r.readLine()
			while(line != null) {
				val next = r.readLine()
				if(next == null && !whole) break // it was cut off
				if(line == FINISHED) finished = true
				LINE.matchEntire(line)?.destructured?.let { (type, index, number) -> each(type[0], index.toInt(), number.toLong()) }
				line = next
			}
		}
	}
	private fun endsWithNewline() = RandomAccessFile(file, "r").use { it.seek(it.length() - 1); it.read() == '\n'.code }

	fun add(type: Char, index: Int, number: Long) = write("$type $index $number\n")
	fun finish() {
		write("$FINISHED\n")
		synchronized(this) { out!!.fd.sync() }
		finished = true
	}
	@Synchronized private fun write(text: String) {
		val out = out ?: FileOutputStream(file, true).also {
			out = it
			if(!endsWithNewline()) it.write('\n'.code)
		}
		out.write(text.toByteArray(Charsets.US_ASCII))
	}
	@Synchronized override fun close() {
		out?.close()
		out = null
	}

	private companion object {
		const val BEGINNING = "{\"dmid\":1,"
		const val LIMIT = 1 shl 20
		const val FINISHED = "finished"
		val LINE = Regex("([dpxy]) (\\d{1,9}) (\\d{1,10})")
	}
}
