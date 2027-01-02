package io.github.trafgals.dmid.core

import java.io.File
import java.util.Collections
import java.util.concurrent.CancellationException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Test

/** Several kinds of work share the connections. */
class PoolTest {
	private val posting = Posting(listOf("alt.binaries.test"))
	private val sealer = Sealer(Link.create(1, ""))
	private fun article(size: Int) = ByteArray(size).let { Article(sealer, 'd', 0, 0, it, size, posting) }
	private fun text(body: Pair<ByteArray, Int>?) = body?.let { (b, n) -> String(b, 0, n).trim() }

	/** Review 6489758999 P2: whoever has the link can post anything in the place of an article. */
	@Test(timeout = 20000) fun anArticleThatIsTooLargeCountsAsDamaged() {
		var sent = 0L
		FakeServer(body = { id, out ->
			if("large" in id) ByteArray(65536) { 'x'.code.toByte() }.let { b -> while(sent < 1L shl 30) { out.write(b); sent += b.size } }
			hello(id, out)
		}).use { server -> Pool(server.server(1)).use { pool ->
			assertEquals("hello", text(pool.body("<a@b>", 1024, ASK) { true }))
			assertEquals(0, pool.body("<large@b>", 1024, ASK) { true }!!.second)
			assertEquals("the next one is right again", "hello", text(pool.body("<a@b>", 1024, ASK) { true }))
		} }
		assertTrue("$sent bytes", sent < 40L shl 20)
	}

	private val hello: (String, java.io.OutputStream) -> Boolean = { _, out -> out.write("hello\r\n".toByteArray()); true }
	private fun Pool.watch() = body("<a@b>", 1024, 0) { true }
	private fun soon(what: String, condition: () -> Boolean) {
		val end = System.nanoTime() + 3_000_000_000
		while(!condition()) {
			assertTrue(what, System.nanoTime() < end)
			Thread.sleep(5)
		}
	}

	@Test(timeout = 20000) fun uploadsLeaveRoomForAViewer() {
		val slow = CountDownLatch(1); var most = 0; val stop = AtomicBoolean()
		FakeServer(body = hello, onpost = { slow.await() }).use { server -> Pool(server.server(4)).use { pool ->
			val threads = List(12) { thread { try { pool.post(article(1000), TRANSFER, { !stop.get() }) } catch(e: CancellationException) { /* the end */ } catch(e: NntpException) { /* the same */ } } }
			soon("posting begins") { server.posting.get() == 3 }
			Thread.sleep(300)
			assertEquals(3, server.posting.get()) // one is always free
			val began = System.nanoTime()
			repeat(20) { pool.watch() }
			assertTrue(System.nanoTime() - began < 1e9)
			slow.countDown()
			// From now on somebody is watching.
			soon("they are done") { most = maxOf(most, server.posting.get()); server.posts.get() >= 3 }
			repeat(50) { pool.watch(); assertTrue(server.posting.get() <= 3) }
			soon("the others follow") { server.posts.get() == 12 }
			threads.forEach { it.join() }
		} }
	}

	/** Review 6487791504 P2: downloads had filled every connection before somebody began to watch. */
	@Test(timeout = 20000) fun soDoDownloads() {
		val slow = CountDownLatch(1)
		FakeServer(body = { id, out -> if("slow" in id) slow.await(); hello(id, out) }).use { server -> Pool(server.server(4)).use { pool ->
			val got = Collections.synchronizedList(ArrayList<String?>())
			val threads = List(12) { thread { got.add(text(pool.body("<slow@b>", 1024, TRANSFER) { true })) } }
			soon("downloads begin") { server.reading.get() == 3 }
			Thread.sleep(300)
			assertEquals(3, server.reading.get())
			pool.watch()
			slow.countDown()
			threads.forEach { it.join() }
			assertEquals(List(12) { "hello" }, got)
		}
			// Someone who may only have one connection gets a download all the same.
			Pool(server.server(1)).use { assertEquals("hello", text(it.body("<slow@b>", 1024, TRANSFER) { true })) }
		}
	}

	/** More are set than the account allows, and most of those that it allows are still logging in when it refuses the first one. */
	@Test(timeout = 20000) fun allConnectionsThatTheServerAllowsAreUsed() {
		val working = CountDownLatch(1); val refused = CountDownLatch(3); val gate = CountDownLatch(1); val asked = AtomicInteger()
		FakeServer(onconnect = { n ->
			if(n > 4) {
				// All three at once: after the first refusal the pool opens no more, so the others would never come.
				refused.countDown()
				refused.await()
				working.await()
			} else if(n > 1) {
				refused.await()
				working.await()
				Thread.sleep(300) // until that has arrived
			}
			n <= 4
		}, body = { id, out ->
			working.countDown()
			if(asked.incrementAndGet() > 4) gate.await()
			hello(id, out)
		}).use { server -> Pool(server.server(8)).use { pool ->
			// The last ones come later, as on a busy computer.
			val threads = List(12) { n -> if(n == 5) Thread.sleep(300); thread { pool.body("<a@b>", 1024, TRANSFER) { true } } }
			soon("the first four are there") { asked.get() > 4 }
			// One of the four is always free for a viewer.
			soon("three go on at a time") { server.reading.get() == 3 }
			gate.countDown()
			threads.forEach { it.join() }
		} }
	}

	@Test(timeout = 20000) fun halfOfTheConnectionsAreForAViewer() {
		val gate = java.util.concurrent.Semaphore(0, true) // whoever came first goes on first
		FakeServer(body = hello, onpost = { gate.acquire() }).use { server -> Pool(server.server(4)).use { pool ->
			pool.watch()
			val order = Collections.synchronizedList(ArrayList<Int>())
			/** Has its place in the queue when this returns. */
			fun post(priority: Int) = thread {
				var begun = false
				pool.post(article(1000), priority, { true }) { if(!begun) { begun = true; order.add(priority) } }
			}.also { t -> soon("it waits") { t.state == Thread.State.TIMED_WAITING || server.posting.get() < 2 } }
			val threads = List(8) { post(TRANSFER) }
			soon("posting begins") { server.posting.get() == 2 }
			Thread.sleep(300)
			assertEquals(2, server.posting.get())
			// What is there for a viewer goes first among them, whenever it comes.
			val more = listOf(TRANSFER, UPLOAD_FIRST, ASK).map(::post)
			for(n in 1..11) {
				gate.release()
				soon("it goes on") { server.posts.get() == n && (server.posting.get() == minOf(2, 11 - n)) }
			}
			(threads + more).forEach { it.join() }
			assertEquals(List(2) { TRANSFER } + listOf(ASK, UPLOAD_FIRST) + List(7) { TRANSFER }, order)
		} }
	}

	@Test(timeout = 20000) fun whatIsLoadedInTheBackgroundDoesNotCountAsSpeed() {
		val data = ByteArray(1 shl 20) { 65 }
		FakeServer(body = { _, out -> out.write(data); out.write("\r\n".toByteArray()); true }).use { server -> Pool(server.server(2)).use { pool ->
			repeat(3) { pool.body("<a@b>", data.size, TRANSFER) { true } }
			assertEquals(0L, pool.speed)
			val came = ArrayList<Int>()
			soon("the speed is known") { pool.body("<a@b>", data.size, 0, { came.add(it) }) { true }; pool.speed > 0 }
			assertTrue(came.last() >= data.size)
		} }
	}

	/** A server that stops reading in the middle of an article. Java has no timeout for that. */
	private fun stuck(tls: Boolean) {
		val released = CountDownLatch(1)
		FakeServer(tls, onpost = { released.await() }).use { server ->
			val article = article(8 shl 20) // more than any buffer holds
			Pool(server.server(2, "localhost", tls), 300).use { pool ->
				val began = System.nanoTime()
				val e = assertThrows(NntpException::class.java) { pool.post(article, TRANSFER, { true }) }
				assertEquals("localhost does not take any more data", e.message)
				assertTrue(e.uncertain)
				assertTrue("${(System.nanoTime() - began) / 1e9}", System.nanoTime() - began in 1_800_000_000..5_000_000_000)
			}
			Pool(server.server(2, "localhost", tls)).use { pool ->
				val stop = AtomicBoolean(); val began = System.nanoTime()
				thread { Thread.sleep(500); stop.set(true) }
				assertThrows(NntpException::class.java) { pool.post(article, TRANSFER, { !stop.get() }) }
				assertTrue("${(System.nanoTime() - began) / 1e9}", System.nanoTime() - began < 4_000_000_000)
			}
			released.countDown()
		}
	}
	@Test(timeout = 20000) fun aServerThatStopsReadingDoesNotHoldUpAnUpload() = stuck(false)
	@Test(timeout = 20000) fun norDoesItWithTls() {
		assumeNotNull(System.getProperty("javax.net.ssl.trustStorePassword")) // without Gradle there is no certificate
		stuck(true)
	}

	@Test(timeout = 20000) fun connectionsAreGivenBackWhenThereIsNothingToDo() = Mock().use { mock -> Pool(mock.server(), idling = 400).use { pool ->
		fun open() = mock.tell().getInt("open")
		mock.tell("latency" to 50)
		List(12) { thread { pool.check() } }.forEach { it.join() }
		mock.tell("latency" to 0)
		assertEquals(4, open())
		// One is still needed now and then.
		repeat(5) {
			Thread.sleep(200)
			pool.check()
		}
		assertEquals(1, open())
		Thread.sleep(800)
		assertEquals(0, open())
		repeat(2) { pool.check() } // a new one, without a problem
		assertEquals(5, mock.tell().getInt("connections"))
		Thread.sleep(800)
		assertEquals(0, open())
	} }

	@Test(timeout = 20000) fun answersToManyQuestionsKeepTheirOrder() = Mock(ByteArray(300_000), """{"cs":8192,"gs":16,"gp":4}""").use { mock -> // 37 parts
		mock.tell("lose" to listOf("d3", "d36"))
		val sealer = Sealer(mock.link)
		Pool(mock.server(1)).use { pool ->
			val there = pool.stat((0 until 50).map { sealer.messageId('d', it, 0) }, ASK) { true }
			assertEquals((0 until 37).toSet() - setOf(3, 36), there.indices.filter { there[it] }.toSet())
		}
	}

	@Test(timeout = 20000) fun waitingEndsWithAChangeOfNetwork() {
		Pool(Server("127.0.0.1", 1, false, "", "", 1)).use { pool ->
			val began = System.nanoTime()
			thread { Thread.sleep(200); pool.reset() }
			pool.rest(10_000) { true }
			assertTrue(System.nanoTime() - began < 3_000_000_000)
			assertThrows(CancellationException::class.java) { pool.rest(10_000) { false } }
			thread { Thread.sleep(200); pool.close() }
			assertEquals(NntpException.Kind.CLOSED, assertThrows(NntpException::class.java) { pool.rest(10_000) { true } }.kind)
		}
	}
}
