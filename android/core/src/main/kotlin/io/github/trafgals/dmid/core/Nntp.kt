package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertificateException
import java.util.TreeSet
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.concurrent.thread
import kotlin.concurrent.withLock

class Server(val host: String, val port: Int, val tls: Boolean, val user: String, val pass: String, val connections: Int) {
	init {
		require(host.isNotEmpty() && host.none { it <= ' ' }) { "The server name is missing or has a space in it" }
		require(port in 1..65535) { "The port should be a number from 1 to 65535" }
		require(connections in 1..50) { "Connections should be a number from 1 to 50" }
		// These become part of a command line, where a line break would start another command.
		require((user + pass).none { it < ' ' || it == '\u007f' }) { "The user name or password has a character that cannot be used" }
	}
}

/** [kind] says what went wrong; [message] is meant for the user. */
class NntpException(val kind: Kind, message: String, cause: Throwable? = null) : IOException(message, cause) {
	/** DENIED: the account may not post. */
	enum class Kind { AUTH, DENIED, LIMIT, NETWORK, PROTOCOL, CLOSED }
	/** This happened while an article was on its way. It may have arrived nevertheless. */
	internal var uncertain = false
}

private val MISSING = setOf(420, 423, 430, 451)
private const val MAX_BODY = 12 * 1024 * 1024

/** From this priority on, work is done in the background: it does not get in the way of someone who is watching. */
const val BACKGROUND = 3

/** Work for a connection, done or waiting for one. */
private class Job(val priority: Int, val number: Long, val post: Boolean, val wanted: () -> Boolean) {
	val background get() = priority >= BACKGROUND
	var dropped = 0L // when it was first seen that nobody wants it any more
}
internal fun now() = System.nanoTime() / 1_000_000

/** One connection, used by one thread at a time. */
private class Connection(val server: Server, private val timeout: Int, private val meter: Meter) : Closeable {
	private val tcp = Socket()
	private var socket = tcp // or TLS over it
	/** Whether it was ever established, and encrypted if it should be. */
	private var worked = false
	private val buf = ByteArray(16384)
	private var pos = 0
	private var lim = 0
	@Volatile private var closed = false
	var idleSince = 0L
	var job: Job? = null
	/** When a part of an article was last sent, and whether that is too long ago. */
	@Volatile var movedAt = 0L
	@Volatile private var stuck = false
	/** Something is still to come that nobody wants to read. */
	var spoilt = false
		private set
	/** Taking an article can take a server a while. */
	val postTimeout = timeout * 6

	fun open() {
		try {
			tcp.connect(InetSocketAddress(server.host, server.port), timeout)
			tcp.soTimeout = timeout
			tcp.tcpNoDelay = true
			if(server.tls) {
				val s = (SSLSocketFactory.getDefault() as SSLSocketFactory).createSocket(tcp, server.host, server.port, true) as SSLSocket
				// Without this, any valid certificate would do, whoever it belongs to.
				s.sslParameters = s.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
				socket = s
				if(closed) throw IOException("closed")
				s.startHandshake()
			}
			worked = true
		} catch(e: IOException) { throw network(e) }
		val hello = reply()
		if(hello.first != 200 && hello.first != 201) throw refused(hello.second, "refused the connection", NntpException.Kind.AUTH)
		if(server.user.isNotEmpty()) {
			var r = command("AUTHINFO USER ${server.user}")
			if(r.first == 381) r = command("AUTHINFO PASS ${server.pass}")
			if(r.first != 281) throw refused(r.second, "rejected the user name or password", NntpException.Kind.AUTH)
		}
	}

	/**
	 * The raw body of an article, as an array and the number of bytes used in it, or null.
	 * [worthwhile] is asked, with the number of bytes that came and that are still to come, whether to go on.
	 */
	fun body(id: String, sizeHint: Int, worthwhile: (Int, Int) -> Boolean): Pair<ByteArray, Int>? {
		val (code, line) = command("BODY $id")
		if(code in MISSING) return null
		if(code == 480) throw refused(line, "needs a user name and password", NntpException.Kind.AUTH)
		if(code != 222) throw refused(line, "had a problem", NntpException.Kind.PROTOCOL)
		var n = lim - pos
		var out = ByteArray(maxOf(sizeHint, n, 1024))
		System.arraycopy(buf, pos, out, 0, n)
		pos = lim
		// Nothing follows the end mark, because only one request is ever outstanding.
		while(!ends(out, n)) {
			if(n == out.size) {
				if(n >= MAX_BODY) {
					// None of ours is that large, so it counts as damaged.
					spoilt = true
					return Pair(ByteArray(0), 0)
				}
				out = out.copyOf(minOf(MAX_BODY, n * 2))
			}
			val r = try { socket.getInputStream().read(out, n, out.size - n) } catch(e: IOException) { throw network(e) }
			if(r < 0) throw NntpException(NntpException.Kind.NETWORK, "${server.host} closed the connection")
			count(r)
			n += r
			if(!worthwhile(n, sizeHint - n)) throw CancellationException()
		}
		return Pair(out, n - 3)
	}

	/** Which of these articles the server has. Asks for all of them at once, which takes no longer than one. */
	fun stat(ids: List<String>): BooleanArray {
		send(ids.joinToString("") { "STAT $it\r\n" })
		return BooleanArray(ids.size) {
			val (code, line) = reply()
			if(code != 223 && code !in MISSING) throw unexpected(code, line)
			code == 223
		}
	}

	/** Whether the server took the article, and what it said. [onwritten]: see [Article.writeTo]. */
	fun post(article: Article, onwritten: (Int) -> Unit): Pair<Boolean, String> {
		movedAt = now()
		val (go, why) = command("POST")
		if(go != 340) throw unexpected(go, why)
		try {
			try {
				val out = socket.getOutputStream()
				article.writeTo(out) { movedAt = now(); onwritten(it) }
				out.write(".\r\n".toByteArray())
				out.flush()
				socket.soTimeout = postTimeout
			} catch(e: IOException) { throw network(e) }
			val (code, line) = reply()
			try { socket.soTimeout = timeout } catch(e: IOException) { throw network(e) }
			if(code != 240 && code != 441) throw unexpected(code, line)
			return Pair(code == 240, line)
		} catch(e: NntpException) {
			e.uncertain = true
			throw e
		}
	}

	/** What is loaded in the background says nothing about how fast a video would load. */
	private fun count(bytes: Int) { if(job?.background == false) meter.add(bytes) }

	private fun ends(b: ByteArray, n: Int): Boolean =
		n >= 3 && b[n - 1] == '\n'.code.toByte() && b[n - 2] == '\r'.code.toByte() && b[n - 3] == '.'.code.toByte() &&
			(n == 3 || b[n - 4] == '\n'.code.toByte())

	private fun command(line: String): Pair<Int, String> {
		send(line + "\r\n")
		return reply()
	}
	private fun send(text: String) =
		try { socket.getOutputStream().run { write(text.toByteArray()); flush() } } catch(e: IOException) { throw network(e) }

	private fun reply(): Pair<Int, String> {
		val line = StringBuilder()
		while(true) {
			if(pos == lim) {
				val r = try { socket.getInputStream().read(buf) } catch(e: IOException) { throw network(e) }
				if(r < 0) throw NntpException(NntpException.Kind.NETWORK, "${server.host} closed the connection")
				pos = 0
				lim = r
				count(r)
			}
			val c = buf[pos++].toInt().toChar()
			if(c == '\n') break
			line.append(c)
			if(line.length > 4096) throw NntpException(NntpException.Kind.PROTOCOL, "${server.host} is not a news server")
		}
		val text = line.trimEnd().toString()
		val code = text.take(3).toIntOrNull()
		if(code == null || code !in 100..599) throw NntpException(NntpException.Kind.PROTOCOL, "${server.host} is not a news server")
		return Pair(code, text)
	}

	private fun refused(line: String, what: String, kind: NntpException.Kind): NntpException {
		// Providers report a full connection quota with various codes, some of them the
		// same as for a wrong password, so go by the wording.
		val limit = Regex("too many|limit|exceed|max(imum)?\\b.*conn|connections", RegexOption.IGNORE_CASE).containsMatchIn(line)
		return NntpException(if(limit || line.startsWith("400")) NntpException.Kind.LIMIT else kind, "${server.host} $what: $line")
	}
	private fun unexpected(code: Int, line: String) = when(code) {
		440 -> NntpException(NntpException.Kind.DENIED, "${server.host} does not allow this account to post: $line")
		480 -> refused(line, "needs a user name and password", NntpException.Kind.AUTH)
		502 -> refused(line, "refused the request", NntpException.Kind.DENIED)
		else -> refused(line, "had a problem", NntpException.Kind.PROTOCOL)
	}
	private fun network(e: IOException) =
		NntpException(NntpException.Kind.NETWORK, when {
			stuck -> "${server.host} does not take any more data"
			closed -> "The connection was closed"
			// What the system says about these is long, and of no help to most people.
			e is UnknownHostException -> "Cannot find ${server.host}. Check its name and the internet connection"
			e is SocketTimeoutException -> "${server.host} does not answer"
			worked && (e is SocketException || e is SSLException) -> "The connection to ${server.host} broke off"
			e is SSLException && generateSequence(e as Throwable) { it.cause }.none { it is CertificateException } -> "No encrypted connection to ${server.host} is possible on port ${server.port}. Check the port"
			!tcp.isConnected -> "Cannot reach ${server.host}. Check the port and the internet connection"
			e is SocketException -> "The connection to ${server.host} broke off"
			else -> "${server.host}: ${e.message ?: e.javaClass.simpleName}"
		}, e)

	fun giveUp() {
		stuck = true
		close()
	}
	override fun close() {
		closed = true
		// TLS wants to say goodbye, and would wait for a thread that is stuck while it sends. This ends that.
		try { tcp.close() } catch(e: IOException) { /* closed anyway */ }
		try { socket.close() } catch(e: IOException) { /* closed anyway */ }
	}
}

/**
 * Up to [Server.connections] connections, shared by any number of threads. Those that had nothing to do for [idling]
 * milliseconds are closed: an account only allows so many, and its owner may be using it somewhere else too.
 */
class Pool(val server: Server, private val timeout: Int = 20000, private val idling: Long = 45000) : Closeable {
	private val lock = ReentrantLock()
	private val changed = lock.newCondition()
	private val over = lock.newCondition()
	private val waiting = TreeSet<Job>(compareBy({ it.priority }, { it.number }))
	private val idle = ArrayDeque<Connection>()
	private val all = HashSet<Connection>()
	private var usable = 0 // members of `all` that are open and logged in
	private var number = 0L
	private var closed = false
	private var fatal: NntpException? = null
	private var allowed = server.connections
	private var allowedUntil = 0L
	private var failures = 0
	private var retryAt = 0L
	private var down: NntpException? = null
	private var downUntil = 0L
	private var watchedAt = now() - WATCHING // when something was last fetched for a viewer
	private var resets = 0
	private var guard: Thread? = null
	private var keeper: Thread? = null
	private val meter = Meter()
	/** Whether a connection has ever worked. */
	@Volatile internal var connected = false
		private set

	/** Whether there is any point in asking it for something. Not if the server has rejected the login. */
	internal val hopeful: Boolean get() = lock.withLock { !closed && fatal == null }

	/** Measured download speed in bytes per second, 0 if not known yet. */
	val speed: Long get() = meter.speed

	/**
	 * The raw body of an article and its length, or null if the server does not have it.
	 * Lower [priority] goes first. Gives up while still waiting if [wanted] turns false.
	 */
	fun body(id: String, sizeHint: Int, priority: Int, wanted: () -> Boolean): Pair<ByteArray, Int>? = body(id, sizeHint, priority, {}, wanted)
	/** [onread] is told now and then how many bytes came. */
	internal fun body(id: String, sizeHint: Int, priority: Int, onread: (Int) -> Unit, wanted: () -> Boolean): Pair<ByteArray, Int>? = use(priority, wanted) {
		if(priority >= BACKGROUND) return@use it.body(id, sizeHint) { came, _ -> onread(came); wanted() }
		meter.start()
		try {
			// Nobody waits for it any more, for example after a jump in the video. Finishing it
			// is still quicker than a new connection, unless the line is slow.
			it.body(id, sizeHint) { came, left ->
				onread(came)
				wanted() || left <= 0 || speed == 0L || left.toLong() * meter.running < speed / 2
			}
		} finally { meter.stop() }
	}

	/** Which of these articles the server has. There should not be more than about fifty. */
	fun stat(ids: List<String>, priority: Int, wanted: () -> Boolean): BooleanArray = use(priority, wanted) { it.stat(ids) }

	/**
	 * Posts an article. Returns whether the server took it, and what it said. It can refuse one because it already
	 * has it. After a problem on the way it is not repeated, because the article may have arrived.
	 * If [wanted] turns false, it has two more seconds.
	 */
	fun post(article: Article, priority: Int, wanted: () -> Boolean, onwritten: (Int) -> Unit = {}): Pair<Boolean, String> =
		use(priority, wanted, true) { it.post(article, onwritten) }

	/** Connects and logs in. Throws [NntpException] if that does not work. */
	fun check() { use(0, { true }) { it.body("<${System.nanoTime()}@dmid.invalid>", 1024) { _, _ -> true } } }

	private fun <T> use(priority: Int, wanted: () -> Boolean, post: Boolean = false, work: (Connection) -> T): T {
		var tries = 0
		while(true) {
			val c = acquire(priority, wanted, post)
			try {
				val r = work(c)
				release(c)
				return r
			} catch(e: Throwable) {
				discard(c)
				if(e !is NntpException) throw e
				// Some servers let anyone read, but not post. That is no reason to stop reading.
				if(e.kind == NntpException.Kind.AUTH && !post) lock.withLock { fatal = e; changed.signalAll() }
				// Nobody waits for what is done in the background, so it can ask again later instead of at once.
				if(e.kind == NntpException.Kind.AUTH || e.kind == NntpException.Kind.DENIED || e.uncertain || ++tries >= 4 ||
					(priority >= BACKGROUND && e.kind != NntpException.Kind.NETWORK)) throw e
			}
		}
	}

	/**
	 * The next job that may have a connection. Someone who is watching goes first, and work in the background
	 * leaves half of the connections to them. It always leaves one free, if there is more than one: on a slow line an
	 * article takes so long that a video could not begin before that.
	 */
	private fun next(now: Long): Job? {
		val first = waiting.first()
		if(!first.background) return first
		val watched = now - watchedAt < WATCHING || all.any { it.job?.background == false }
		val most = if(watched) allowed / 2 else allowed
		val busy = all.count { it.job?.background == true }
		return if(busy < minOf(most, maxOf(1, allowed - 1))) first else null
	}

	private fun acquire(priority: Int, wanted: () -> Boolean, post: Boolean): Connection {
		while(true) {
			var fresh: Connection? = null
			lock.withLock {
				val me = Job(priority, number++, post, wanted)
				waiting.add(me)
				try {
					while(fresh == null) {
						if(closed) throw NntpException(NntpException.Kind.CLOSED, "Closed")
						fatal?.let { throw it }
						if(!wanted()) throw CancellationException()
						val now = now()
						down?.let { if(now < downUntil) throw it else down = null }
						if(now >= allowedUntil) allowed = server.connections
						if(next(now) === me) {
							// Servers drop idle connections, sometimes without a word.
							while(idle.isNotEmpty()) {
								val c = idle.removeLast()
								if(now - c.idleSince < idling) return c.also { give(it, me) }
								drop(c)
							}
							if(all.size < allowed && now >= retryAt)
								fresh = Connection(server, timeout, meter).also { all.add(it); give(it, me) }
						}
						if(fresh == null) changed.await(if(now < retryAt) retryAt - now else 500, TimeUnit.MILLISECONDS)
					}
				} finally {
					waiting.remove(me)
					changed.signalAll()
				}
			}
			val c = fresh!!
			try {
				c.open()
				lock.withLock {
					usable++
					failures = 0
					connected = true
				}
				return c
			} catch(e: Throwable) {
				c.close()
				lock.withLock {
					all.remove(c)
					changed.signalAll()
					opened(e as? NntpException ?: throw e)
				}
			}
		}
	}

	private fun give(c: Connection, job: Job) {
		c.job = job
		c.movedAt = now()
		if(job.background && guard == null) guard = thread(isDaemon = true, name = "dmid") { watchOver() }
	}

	/**
	 * Ends work in the background that nobody wants any more or that does not get anywhere. A thread that is
	 * blocked while it sends cannot see to that itself, and might stay so for a quarter of an hour.
	 */
	private fun watchOver() {
		while(true) {
			Thread.sleep(200)
			lock.withLock {
				val now = now(); val busy = all.filter { it.job?.background == true }
				if(busy.isEmpty()) {
					guard = null
					return
				}
				for(c in busy) {
					val job = c.job!!
					if(job.dropped == 0L && !job.wanted()) job.dropped = now
					if(job.dropped != 0L && now - job.dropped > 2000) c.close()
					// A little later than the time for the server's answer, which ends the wait with a better message.
					else if(job.post && now - c.movedAt > c.postTimeout + 1000) c.giveUp()
				}
			}
		}
	}

	/** Waits before another try. Not after [reset]: then things may be better. Gives up if [wanted] turns false. */
	internal fun rest(ms: Long, wanted: () -> Boolean) = lock.withLock {
		val end = now() + ms; val before = resets
		while(now() < end && resets == before) {
			if(closed) throw NntpException(NntpException.Kind.CLOSED, "Closed")
			if(!wanted()) throw CancellationException()
			changed.await(minOf(200, end - now()), TimeUnit.MILLISECONDS)
		}
	}

	/** Decides what a failed attempt to connect means. Throws if it is time to give up. */
	private fun opened(e: NntpException) {
		if(closed) throw e
		val now = now()
		if(e.kind == NntpException.Kind.AUTH) {
			fatal = e
			throw e
		}
		if(e.kind == NntpException.Kind.LIMIT && usable > 0) {
			// Work with the connections we were given, and try for more later. Some of them may still be logging in. Each that
			// is refused as well comes by here, so in the end this is right.
			allowed = all.size
			allowedUntil = now + 60000
			return
		}
		retryAt = now + (500L shl minOf(failures, 4))
		if(usable > 0 || all.isNotEmpty()) return // others are still working or trying
		if(++failures >= 4) {
			failures = 0
			down = e
			downUntil = now + 5000
			throw e
		}
	}

	private fun release(c: Connection) = lock.withLock {
		done(c)
		if(closed || c !in all) c.close()
		else if(c.spoilt) drop(c)
		else {
			c.idleSince = now()
			idle.addLast(c)
			if(keeper == null) keeper = thread(isDaemon = true, name = "dmid") { tidyUp() }
		}
	}
	private fun drop(c: Connection) {
		all.remove(c)
		usable--
		c.close()
	}
	private fun tidyUp() = lock.withLock {
		while(!closed && idle.isNotEmpty()) {
			val left = idle.first().idleSince + idling - now()
			if(left > 0) over.await(left, TimeUnit.MILLISECONDS) else drop(idle.removeFirst())
		}
		keeper = null
	}
	private fun discard(c: Connection) {
		c.close()
		lock.withLock {
			done(c)
			if(all.remove(c)) usable--
		}
	}
	private fun done(c: Connection) {
		if(c.job?.background == false) watchedAt = now()
		c.job = null
		changed.signalAll()
	}

	/** Drops all connections, for example because the phone changed networks. Requests are repeated. */
	fun reset() = lock.withLock {
		all.forEach { it.close() }
		idle.forEach { all.remove(it); usable-- }
		idle.clear()
		resets++
		retry()
	}

	/** Forgets that the server could not be reached. Otherwise it is only asked again a few seconds later. */
	fun retry() = lock.withLock {
		failures = 0
		retryAt = 0
		down = null
		changed.signalAll()
	}

	override fun close() = lock.withLock {
		closed = true
		all.forEach { it.close() }
		changed.signalAll()
		over.signalAll()
	}

	private companion object { const val WATCHING = 30000L }
}

/**
 * Download speed while something was being downloaded. When little is asked for the line is not
 * kept busy, so the best of the last minute counts, not the average. A speed counts only if two pieces
 * in a row reached it: after a stall, what was held up on the way arrives all at once.
 */
internal class Meter(private val clock: () -> Long = System::nanoTime) {
	private class Piece(val at: Long, val speed: Long)

	private var active = 0
	val running: Int @Synchronized get() = active
	private var since = 0L
	private var bytes = 0L
	private var nanos = 0L
	private val pieces = ArrayDeque<Piece>()

	@Synchronized fun start() {
		if(active++ == 0) since = clock()
	}
	@Synchronized fun stop() {
		tick()
		active--
	}
	@Synchronized fun add(n: Int) {
		if(active == 0) return
		bytes += n
		tick()
	}
	private fun tick() {
		val now = clock()
		nanos += now - since
		since = now
		if(nanos < 1_000_000_000 && (bytes < 512 * 1024 || nanos < 100_000_000)) return
		pieces.addLast(Piece(now, bytes * 1_000_000_000 / nanos))
		bytes = 0
		nanos = 0
		forget()
	}
	private fun forget() {
		val now = clock()
		while(pieces.isNotEmpty() && now - pieces.first().at > 60_000_000_000) pieces.removeFirst()
	}
	/** Bytes per second, or 0 if not known: nothing was loaded in the last minute. */
	val speed: Long @Synchronized get() {
		forget()
		return when(pieces.size) {
			0 -> 0
			1 -> pieces.first().speed
			else -> pieces.zipWithNext { a, b -> minOf(a.speed, b.speed) }.max()
		}
	}
}
