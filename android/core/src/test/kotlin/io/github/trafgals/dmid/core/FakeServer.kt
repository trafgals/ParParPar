package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyStore
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import kotlin.concurrent.thread

/**
 * A news server in this process, for what the one of the command line tool is too slow or too well-behaved for. It
 * takes every article and forgets it. [body] writes articles, or returns false if there is none. [onpost] can do
 * something before an article is read. [onconnect] says whether to accept a connection. They are numbered from 1.
 */
class FakeServer(tls: Boolean = false, port: Int = 0, private val body: (String, OutputStream) -> Boolean = { _, _ -> false }, private val onpost: () -> Unit = {},
		private val onconnect: (Int) -> Boolean = { true }) : Closeable {
	private val socket: ServerSocket = if(tls) certified().serverSocketFactory.createServerSocket() else ServerSocket()
	private val open = Collections.synchronizedSet(HashSet<Socket>())
	val port: Int get() = socket.localPort
	val posts = AtomicInteger()
	val bytes = AtomicLong()
	/** Transfers at this moment. */
	val posting = AtomicInteger()
	val reading = AtomicInteger()
	private val connections = AtomicInteger()

	init {
		socket.receiveBufferSize = 8192 // so that a client soon notices when this stops reading
		socket.bind(java.net.InetSocketAddress(port))
		thread(isDaemon = true) {
			try { while(true) socket.accept().let { s -> open.add(s); thread(isDaemon = true) { try { serve(s) } catch(e: IOException) { /* gone */ } finally { s.close(); open.remove(s) } } } } catch(e: IOException) { /* closed */ }
		}
	}

	private fun serve(s: Socket) {
		val input = s.getInputStream(); val out = s.getOutputStream().buffered(65536)
		val buf = ByteArray(65536)
		fun say(text: String) { out.write((text + "\r\n").toByteArray()); if(input.available() == 0) out.flush() }
		if(!onconnect(connections.incrementAndGet())) {
			say("502 too many connections")
			return out.flush()
		}
		say("200 hello")
		out.flush()
		while(true) {
			val line = line(input) ?: return
			when(line.substringBefore(' ')) {
				"POST" -> {
					say("340 go on")
					posting.incrementAndGet()
					try {
						onpost()
						// The client waits after an article, so its end is always the end of what has arrived.
						var tail = 0L
						while(tail and 0xffffffffffL != 0x0d0a2e0d0aL) {
							val n = input.read(buf)
							if(n < 0) return
							bytes.addAndGet(n.toLong())
							for(i in maxOf(0, n - 5) until n) tail = tail shl 8 or (buf[i].toLong() and 255)
						}
					} finally { posting.decrementAndGet() }
					posts.incrementAndGet()
					say("240 thank you")
				}
				"STAT" -> say("223 yes")
				"AUTHINFO" -> say("281 welcome")
				"BODY" -> {
					reading.incrementAndGet()
					try {
						val text = object : OutputStream() { // says that it is there only when it is
							var begun = false
							fun begin() { if(!begun) { begun = true; say("222 here it is") } }
							override fun write(b: Int) { begin(); out.write(b) }
							override fun write(b: ByteArray, from: Int, n: Int) { begin(); out.write(b, from, n) }
						}
						say(if(body(line.substringAfter(' '), text)) "." else "430 no")
					} finally { reading.decrementAndGet() }
				}
				else -> say("500 what?")
			}
		}
	}
	private fun line(input: InputStream): String? {
		val line = StringBuilder()
		while(true) {
			val c = input.read()
			if(c < 0) return null
			if(c == '\n'.code) return line.trimEnd().toString()
			line.append(c.toChar())
		}
	}

	fun server(connections: Int, host: String = "127.0.0.1", tls: Boolean = false) = Server(host, port, tls, "", "", connections)

	override fun close() {
		socket.close()
		synchronized(open) { open.toList() }.forEach { it.close() }
	}

	companion object {
		/** build.gradle.kts makes this JVM trust the certificate. */
		fun certified(): SSLContext {
			val password = "password".toCharArray()
			val store = KeyStore.getInstance(File(System.getProperty("javax.net.ssl.trustStore")), password)
			val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store, password) }
			return SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) }
		}
	}
}
