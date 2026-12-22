package io.github.trafgals.dmid.core

import java.io.IOException
import java.util.Random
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

	@Test(timeout = 30000) fun usesNoMoreConnectionsThanTheServerAllows() = Mock(data, small).use { mock ->
		withReader(mock, mock.server(connections = 20)) { r, _ -> assertArrayEquals(data, r.read()) } // the mock allows 8
		assertTrue(mock.tell().getInt("peak") <= 8)
	}

	@Test(timeout = 30000) fun saysWhatIsWrong() = Mock(data, small).use { mock ->
		fun message(server: Server) = withReader(mock, server) { r, _ -> assertThrows(IOException::class.java) { r.read() }.message!! }
		val began = System.nanoTime()
		assertTrue(message(mock.server(pass = "wrong")).contains("rejected the user name or password"))
		assertTrue(System.nanoTime() - began < 3e9) // at once: trying again could lock the account
		assertTrue(message(Server("127.0.0.1", 1, false, "", "", 4)).contains("Cannot reach 127.0.0.1"))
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
			var stop = false
			val t = thread { while(!stop) { Thread.sleep(20); pool.reset() } }
			try { assertArrayEquals(data, r.read()) } finally { stop = true; t.join() }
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
