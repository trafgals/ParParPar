package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The password must only go to the server that was asked for. build.gradle.kts makes this JVM trust the test certificate. */
class TlsTest {
	private val seen = StringBuffer()
	private val server = FakeServer.certified().serverSocketFactory.createServerSocket(0)

	init {
		thread(isDaemon = true) {
			while(true) {
				val s = server.accept()
				thread(isDaemon = true) {
					try {
						val out = s.getOutputStream()
						out.write("200 hello\r\n".toByteArray())
						for(line in s.getInputStream().bufferedReader().lineSequence()) {
							seen.append(line).append('\n')
							out.write((if("USER" in line) "381 go on\r\n" else if("PASS" in line) "281 welcome\r\n" else "430 no\r\n").toByteArray())
						}
					} catch(e: java.io.IOException) { /* refused by the client */ }
				}
			}
		}
	}

	@Test(timeout = 20000) fun theCertificateMustBelongToTheServer() {
		// The certificate is for localhost, not for this address.
		val e = assertThrows(NntpException::class.java) {
			Pool(Server("127.0.0.1", server.localPort, true, "me", "secret", 1)).use { it.check() }
		}
		assertTrue(e.message, e.kind == NntpException.Kind.NETWORK)
		assertTrue(seen.toString(), seen.isEmpty())
		Pool(Server("localhost", server.localPort, true, "me", "secret", 1)).use { it.check() }
		assertTrue("PASS secret" in seen)
	}

	/** Every connection works at first, and is garbled later. Then the port is not to blame. Review 6490821420. */
	@Test(timeout = 20000) fun aLineThatGarblesIsNotAWrongPort() {
		class Line(val client: Socket) { @Volatile var bad = false }
		val lines = CopyOnWriteArrayList<Line>()
		FakeServer(tls = true, body = { _, out -> lines.forEach { it.bad = true }; out.write(ByteArray(1000)); true }).use { server ->
			ServerSocket(0).use { between ->
				thread(isDaemon = true) {
					try {
						while(true) {
							val line = Line(between.accept()).also(lines::add); val far = Socket("localhost", server.port)
							fun pass(from: Socket, to: Socket, back: Boolean) = thread(isDaemon = true) {
								val buf = ByteArray(65536)
								try {
									while(true) {
										val n = from.getInputStream().read(buf)
										if(n < 0) break
										if(back && line.bad) buf[n - 1] = (buf[n - 1].toInt() xor 1).toByte()
										to.getOutputStream().write(buf, 0, n)
									}
								} catch(e: IOException) { /* over */ } finally { from.close(); to.close() }
							}
							pass(line.client, far, false)
							pass(far, line.client, true)
						}
					} catch(e: IOException) { /* over */ }
				}
				Pool(Server("localhost", between.localPort, true, "", "", 1)).use { pool ->
					val e = assertThrows(NntpException::class.java) { pool.body("<a@x>", 1000, 0) { true } }
					assertEquals("The connection to localhost broke off", e.message)
				}
			}
		}
		assertTrue("it was tried again", lines.size > 1)
	}

	@Test(timeout = 20000) fun uploadsWork() = FakeServer(tls = true).use { server ->
		val file = File.createTempFile("dmid", null); val journal = File(file.path + ".journal")
		try {
			file.writeBytes(ByteArray(3_000_000))
			Pool(server.server(3, "localhost", true)).use { pool ->
				FileSource(file).use { Uploader(it, "", journal, pool, Posting(listOf("a.b"))).upload() }
			}
			assertEquals(8, server.posts.get()) // four parts, and four repair articles
			assertTrue(server.bytes.get() > 8 * 750_000)
		} finally {
			file.delete()
			journal.delete()
		}
	}
}
