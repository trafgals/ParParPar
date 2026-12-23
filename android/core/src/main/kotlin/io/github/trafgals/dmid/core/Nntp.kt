package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.UnknownHostException
import java.util.TreeSet
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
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
	enum class Kind { AUTH, LIMIT, NETWORK, PROTOCOL, CLOSED }
}

private val MISSING = setOf(420, 423, 430, 451)
private const val MAX_BODY = 12 * 1024 * 1024

/** One connection, used by one thread at a time. */
private class Connection(val server: Server, private val timeout: Int, private val onbytes: (Int) -> Unit) : Closeable {
	private var socket = Socket()
	private val buf = ByteArray(16384)
	private var pos = 0
	private var lim = 0
	@Volatile private var closed = false
	var idleSince = 0L

	fun open() {
		try {
			socket.connect(InetSocketAddress(server.host, server.port), timeout)
			socket.soTimeout = timeout
			socket.tcpNoDelay = true
			if(server.tls) {
				val s = (SSLSocketFactory.getDefault() as SSLSocketFactory).createSocket(socket, server.host, server.port, true) as SSLSocket
				// Without this, any valid certificate would do, whoever it belongs to.
				s.sslParameters = s.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
				socket = s
				if(closed) throw IOException("closed")
				s.startHandshake()
			}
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
	 * [worthwhile] is asked, with the number of bytes still to come, whether to go on.
	 */
	fun body(id: String, sizeHint: Int, worthwhile: (Int) -> Boolean): Pair<ByteArray, Int>? {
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
				if(n >= MAX_BODY) throw NntpException(NntpException.Kind.PROTOCOL, "${server.host} sent an article that is too large")
				out = out.copyOf(minOf(MAX_BODY, n * 2))
			}
			val r = try { socket.getInputStream().read(out, n, out.size - n) } catch(e: IOException) { throw network(e) }
			if(r < 0) throw NntpException(NntpException.Kind.NETWORK, "${server.host} closed the connection")
			onbytes(r)
			n += r
			if(!worthwhile(sizeHint - n)) throw CancellationException()
		}
		return Pair(out, n - 3)
	}

	private fun ends(b: ByteArray, n: Int): Boolean =
		n >= 3 && b[n - 1] == '\n'.code.toByte() && b[n - 2] == '\r'.code.toByte() && b[n - 3] == '.'.code.toByte() &&
			(n == 3 || b[n - 4] == '\n'.code.toByte())

	private fun command(line: String): Pair<Int, String> {
		try {
			socket.getOutputStream().run { write((line + "\r\n").toByteArray()); flush() }
		} catch(e: IOException) { throw network(e) }
		return reply()
	}

	private fun reply(): Pair<Int, String> {
		val line = StringBuilder()
		while(true) {
			if(pos == lim) {
				val r = try { socket.getInputStream().read(buf) } catch(e: IOException) { throw network(e) }
				if(r < 0) throw NntpException(NntpException.Kind.NETWORK, "${server.host} closed the connection")
				pos = 0
				lim = r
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
	private fun network(e: IOException) =
		NntpException(NntpException.Kind.NETWORK, when {
			closed -> "The connection was closed"
			e is UnknownHostException -> "Cannot find ${server.host}. Check its name and the internet connection"
			else -> "Cannot reach ${server.host}: ${e.message ?: e.javaClass.simpleName}"
		}, e)

	override fun close() {
		closed = true
		try { socket.close() } catch(e: IOException) { /* closed anyway */ }
	}
}

/** Up to [Server.connections] connections, shared by any number of threads. */
class Pool(val server: Server, private val timeout: Int = 20000) : Closeable {
	private class Waiter(val priority: Int, val number: Long)

	private val lock = ReentrantLock()
	private val changed = lock.newCondition()
	private val waiters = TreeSet<Waiter>(compareBy({ it.priority }, { it.number }))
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
	private val meter = Meter()

	/** Measured download speed in bytes per second, 0 if not known yet. */
	val speed: Long get() = meter.speed

	/**
	 * The raw body of an article and its length, or null if the server does not have it.
	 * Lower [priority] goes first. Gives up while still waiting if [wanted] turns false.
	 */
	fun body(id: String, sizeHint: Int, priority: Int, wanted: () -> Boolean): Pair<ByteArray, Int>? = use(priority, wanted) {
		meter.start()
		try {
			// Nobody waits for it any more, for example after a jump in the video. Finishing it
			// is still quicker than a new connection, unless the line is slow.
			it.body(id, sizeHint) { left -> wanted() || left <= 0 || speed == 0L || left.toLong() * meter.running < speed / 2 }
		} finally { meter.stop() }
	}

	/** Connects and logs in. Throws [NntpException] if that does not work. */
	fun check() { use(0, { true }) { it.body("<${System.nanoTime()}@dmid.invalid>", 1024) { true } } }

	private fun <T> use(priority: Int, wanted: () -> Boolean, work: (Connection) -> T): T {
		var tries = 0
		while(true) {
			val c = acquire(priority, wanted)
			try {
				val r = work(c)
				release(c)
				return r
			} catch(e: Throwable) {
				discard(c)
				if(e !is NntpException) throw e
				if(e.kind == NntpException.Kind.AUTH) lock.withLock { fatal = e; changed.signalAll() }
				if(e.kind == NntpException.Kind.AUTH || ++tries >= 4) throw e
			}
		}
	}

	private fun acquire(priority: Int, wanted: () -> Boolean): Connection {
		while(true) {
			var fresh: Connection? = null
			lock.withLock {
				val me = Waiter(priority, number++)
				waiters.add(me)
				try {
					while(fresh == null) {
						if(closed) throw NntpException(NntpException.Kind.CLOSED, "Closed")
						fatal?.let { throw it }
						if(!wanted()) throw CancellationException()
						val now = System.nanoTime() / 1_000_000
						down?.let { if(now < downUntil) throw it else down = null }
						if(now >= allowedUntil) allowed = server.connections
						if(waiters.first() === me) {
							// Servers drop idle connections, sometimes without a word.
							while(idle.isNotEmpty()) {
								val c = idle.removeLast()
								if(now - c.idleSince < 45000) return c
								all.remove(c)
								usable--
								c.close()
							}
							if(all.size < allowed && now >= retryAt)
								fresh = Connection(server, timeout, meter::add).also { all.add(it) }
						}
						if(fresh == null) changed.await(if(now < retryAt) retryAt - now else 500, TimeUnit.MILLISECONDS)
					}
				} finally {
					waiters.remove(me)
					changed.signalAll()
				}
			}
			val c = fresh!!
			try {
				c.open()
				lock.withLock {
					usable++
					failures = 0
				}
				return c
			} catch(e: Throwable) {
				c.close()
				lock.withLock { opened(c, e as? NntpException ?: throw e) }
			}
		}
	}

	/** Decides what a failed attempt to connect means. Throws if it is time to give up. */
	private fun opened(c: Connection, e: NntpException) {
		all.remove(c)
		changed.signalAll()
		if(closed) throw e
		val now = System.nanoTime() / 1_000_000
		if(e.kind == NntpException.Kind.AUTH) {
			fatal = e
			throw e
		}
		if(e.kind == NntpException.Kind.LIMIT && usable > 0) {
			// Work with the connections we were given, and try for more later.
			allowed = usable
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
		if(closed || c !in all) c.close()
		else {
			c.idleSince = System.nanoTime() / 1_000_000
			idle.addLast(c)
		}
		changed.signalAll()
	}
	private fun discard(c: Connection) {
		c.close()
		lock.withLock {
			if(all.remove(c)) usable--
			changed.signalAll()
		}
	}

	/** Drops all connections, for example because the phone changed networks. Requests are repeated. */
	fun reset() = lock.withLock {
		all.forEach { it.close() }
		idle.forEach { all.remove(it); usable-- }
		idle.clear()
		retryAt = 0
		down = null
		changed.signalAll()
	}

	override fun close() = lock.withLock {
		closed = true
		all.forEach { it.close() }
		changed.signalAll()
	}
}

/**
 * Download speed while something was being downloaded. When little is asked for the line is not
 * kept busy, so the best of the last minute counts, not the average. It takes two pieces in a row,
 * because after a moment in which the app was held up, what piled up arrives all at once.
 */
internal class Meter(private val clock: () -> Long = System::nanoTime) {
	private class Piece(val at: Long, val bytes: Long, val nanos: Long)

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
		if(nanos < 1_000_000_000 && (bytes < 512 * 1024 || nanos < 10_000_000)) return
		pieces.addLast(Piece(now, bytes, nanos))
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
			1 -> pieces.first().run { bytes * 1_000_000_000 / nanos }
			else -> pieces.zipWithNext { a, b -> (a.bytes + b.bytes) * 1_000_000_000 / (a.nanos + b.nanos) }.max()
		}
	}
}
