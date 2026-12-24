package io.github.trafgals.dmid.core

import java.io.IOException
import java.util.Random
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Articles are made by the command line tool's own uploader, so these also prove that both agree. */
class ReaderTest {
	private val data = ByteArray(1_000_003).also { Random(7).nextBytes(it) }
	private val small = """{"cs":8192,"gs":16,"gp":4}""" // 123 parts, the last one short

	private fun Reader.read(from: Long = 0, count: Int = Int.MAX_VALUE): ByteArray = open(from).use { s ->
		val out = java.io.ByteArrayOutputStream()
		val b = ByteArray(5000)
		while(out.size() < count) {
			val n = s.read(b, 0, minOf(b.size, count - out.size()))
			if(n < 0) break
			out.write(b, 0, n)
		}
		out.toByteArray()
	}
	private fun <T> withReader(mock: Mock, server: Server = mock.server(), cache: Long = 32L shl 20, timeout: Int = 20000, work: (Reader, Pool) -> T): T =
		Pool(server, timeout).use { pool -> Reader(mock.link, pool, cache).use { work(it, pool) } }

	@Test(timeout = 30000) fun readsTheFileWithoutRepairWhenNothingIsMissing() = Mock(data, small).use { mock ->
		withReader(mock) { r, _ ->
			assertArrayEquals(data, r.read())
			assertEquals(0, r.repaired)
			assertEquals(123, mock.tell().getInt("BODY"))
			for(p in listOf(0, 1, 8191, 8192, 500_000, data.size - 1, data.size)) // from anywhere
				assertArrayEquals(data.copyOfRange(p, minOf(data.size, p + 20000)), r.read(p.toLong(), 20000))
		}
		withReader(mock) { r, _ -> // jumping close to the end does not fetch what is before it
			val before = mock.tell().getInt("BODY")
			r.read(900_000, 100)
			assertTrue(mock.tell().getInt("BODY") - before <= 3)
		}
	}

	@Test(timeout = 30000) fun repairsMissingAndDamagedArticles() = Mock(data, small).use { mock ->
		val lose = ArrayList<String>(); val damage = ArrayList<String>()
		for(g in 0 until 8) { // up to four of each group, among them the first and the short last part
			lose.addAll(listOf("d${g * 16}", "d${g * 16 + 3}"))
			damage.add("d${g * 16 + 5}")
			lose.add(if(g == 7) "d122" else "d${g * 16 + 15}")
		}
		mock.tell("lose" to lose, "damage" to damage)
		withReader(mock) { r, _ ->
			assertArrayEquals(data, r.read())
			assertEquals(32, r.repaired)
			assertEquals(0, r.unrecoverable)
		}
		// Repair articles can be missing too.
		mock.tell("lose" to (0 until 8).flatMap { listOf("p${it * 4}") })
		withReader(mock) { r, _ ->
			val out = r.read()
			assertEquals(data.size, out.size)
			assertEquals(32, r.unrecoverable)
			// What is left is right, and the rest is zeros.
			for(i in 0 until 123) {
				val from = i * 8192; val to = minOf(data.size, from + 8192)
				val expected = if("d$i" in lose || "d$i" in damage) ByteArray(to - from) else data.copyOfRange(from, to)
				assertArrayEquals("part $i", expected, out.copyOfRange(from, to))
			}
		}
	}

	@Test(timeout = 30000) fun worksWithALittleMemory() = Mock(data, small).use { mock ->
		mock.tell("lose" to listOf("d1", "d40"))
		withReader(mock, cache = 200_000) { r, _ ->
			for(i in 1..2) { // by the second time, the rebuilt parts have left the memory
				assertArrayEquals(data, r.read())
				assertEquals(2, r.repaired)
			}
		}
		withReader(mock, cache = 50_000) { r, _ ->
			assertArrayEquals(data.copyOfRange(20000, 40000), r.read(20000, 20000))
			assertTrue(assertThrows(IOException::class.java) { r.read(0, 20000) }.message!!.contains("memory"))
		}
	}

	@Test(timeout = 30000) fun repairsStayWithinTheirMemory() = Mock(data, small).use { mock -> // review 5025012033
		mock.tell("lose" to (0 until 8).flatMap { g -> (0 until 4).map { "d${g * 16 + it}" } })
		val needed = (16 + 4 + 2) * 8192L // the group, the rebuilt parts, and working space
		withReader(mock, cache = needed - 1024) { r, _ ->
			assertTrue(assertThrows(IOException::class.java) { r.read() }.message!!.contains("memory"))
		}
		withReader(mock, cache = needed) { r, _ -> // enough for one repair at a time, wanted by several threads
			val results = arrayOfNulls<ByteArray>(4)
			(0 until 4).map { i -> thread { results[i] = r.read(i * 200_000L, 200_000) } }.forEach { it.join() }
			for(i in 0 until 4) assertArrayEquals(data.copyOfRange(i * 200_000, (i + 1) * 200_000), results[i])
		}
	}

	@Test(timeout = 30000) fun readsToTheEndOfTheLargestFile() = Mock(ByteArray(1000), small).use { mock -> // review 5025012250
		// Nothing of it exists, so it reads as zeros.
		val link = Link(mock.link.salt, Int.MAX_VALUE * 1024L, 1024, 1, 0, "")
		assertEquals(link.length, Link.parse(link.canonical()).length)
		Pool(mock.server()).use { pool -> Reader(link, pool, 32L shl 20).use { r ->
			for(parts in 1..20) assertArrayEquals(ByteArray(parts * 1024), r.read(link.length - parts * 1024))
			assertEquals(20, r.unrecoverable)
		} }
	}

	@Test(timeout = 30000) fun anArticleOfUnknownSizeCanBeRead() = java.net.ServerSocket(0).use { server -> // review 5025012204
		thread {
			val s = server.accept()
			fun say(text: String) { s.getOutputStream().write(text.toByteArray()); Thread.sleep(200) } // so that each arrives alone
			s.getInputStream().bufferedReader().run {
				say("200 hello\r\n")
				repeat(2) {
					readLine()
					say("222 here it comes\r\n")
					say("text\r\n.\r\n")
				}
			}
		}
		Pool(Server("127.0.0.1", server.localPort, false, "", "", 1)).use { pool ->
			for(hint in listOf(0, -1)) assertEquals(6, pool.body("<a@b>", hint, 0) { true }!!.second)
		}
	}

	@Test(timeout = 30000) fun aMockThatDoesNotStartLeavesNothingBehind() { // review 5025012061
		fun folders() = java.io.File(System.getProperty("java.io.tmpdir")).list()!!.filter { it.startsWith("dmid-android") }.toSet()
		val before = folders()
		assertThrows(IllegalStateException::class.java) { Mock(data, "{}}") }
		assertEquals(before, folders())
	}

	@Test(timeout = 30000) fun usesNoMoreConnectionsThanTheServerAllows() = Mock(data, small).use { mock ->
		withReader(mock, mock.server(connections = 20)) { r, _ -> assertArrayEquals(data, r.read()) } // the mock allows 8
		assertTrue(mock.tell().getInt("peak") <= 8)
	}

	@Test(timeout = 30000) fun saysWhatIsWrong() = Mock(data, small).use { mock ->
		fun message(server: Server) = withReader(mock, server) { r, _ -> assertThrows(IOException::class.java) { r.read() }.message!! }
		val began = System.nanoTime()
		assertTrue(message(mock.server(pass = "wrong")).contains("rejected the user name or password"))
		assertTrue(System.nanoTime() - began < 3e9) // at once: trying again could lock the account
		assertEquals("Cannot reach 127.0.0.1. Check the port and the internet connection", message(Server("127.0.0.1", 1, false, "", "", 4)))
		val plain = mock.server()
		assertEquals("No encrypted connection to 127.0.0.1 is possible on port ${plain.port}. Check the port", message(Server(plain.host, plain.port, true, "", "", 4)))
		Pool(mock.server()).use { it.check() }
	}

	@Test(timeout = 30000) fun aServerFaultIsNotLostData() = Mock(data, small).use { mock ->
		withReader(mock) { r, _ ->
			mock.tell("refuse" to "503 try again later")
			assertThrows(NntpException::class.java) { r.read() }
			assertEquals(0, r.unrecoverable)
			mock.tell("refuse" to "")
			assertArrayEquals(data, r.read()) // and it works again afterwards
		}
	}

	@Test(timeout = 30000) fun survivesAChangeOfNetwork() = Mock(data, small).use { mock ->
		withReader(mock) { r, pool ->
			val stop = AtomicBoolean()
			val t = thread { while(!stop.get()) { Thread.sleep(20); pool.reset() } }
			try { assertArrayEquals(data, r.read()) } finally { stop.set(true); t.join() }
		}
	}

	@Test(timeout = 30000) fun interruptingEndsARead() = Mock(data, small).use { mock ->
		mock.tell("refuse" to "hang")
		withReader(mock) { r, _ ->
			var error: Throwable? = null
			val t = thread { try { r.read() } catch(e: Throwable) { error = e } }
			Thread.sleep(300)
			t.interrupt()
			t.join(2000)
			assertTrue("$error", error is java.io.InterruptedIOException)
		}
	}
}
