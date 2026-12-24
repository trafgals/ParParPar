package io.github.trafgals.dmid.core

import java.net.ServerSocket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class LineTest {
	private fun kind(work: () -> Unit) = assertThrows(NntpException::class.java) { work() }.kind
	/** Another thread closes them, and that can take a moment. */
	private fun closes(pool: Pool) {
		val end = System.nanoTime() + 5_000_000_000
		while(true) {
			try { pool.check() } catch(e: NntpException) { return assertEquals(NntpException.Kind.CLOSED, e.kind) }
			assertTrue("still open", System.nanoTime() < end)
			Thread.sleep(10)
		}
	}

	@Test(timeout = 30000) fun everyoneSharesTheSameConnections() = Mock().use { mock ->
		val line = Line(300) { mock.server() }
		val one = line.take()!!; val two = line.take()!!
		assertNotSame(one, two)
		assertSame(one.pool, two.pool)
		one.pool.check()
		one.close()
		one.close() // only counts once
		Thread.sleep(500)
		two.pool.check()
		two.close()
		// Whoever comes soon after the last one has left goes on with them.
		val three = line.take()!!
		assertSame(two.pool, three.pool)
		three.pool.check()
		assertEquals(1, mock.tell().getInt("connections"))
		three.close()
		closes(three.pool)
		val four = line.take()!!
		assertNotSame(three.pool, four.pool)
		four.pool.check()
		assertEquals(2, mock.tell().getInt("connections"))
	}

	@Test(timeout = 30000) fun aRejectedLoginIsTriedAgainByTheNextOne() = Mock().use { mock ->
		var server: Server? = null
		val line = Line(5000) { server }
		assertNull(line.take())
		server = mock.server(pass = "wrong")
		val one = line.take()!!
		repeat(2) { assertEquals(NntpException.Kind.AUTH, kind { one.pool.check() }) }
		assertEquals("not asked twice", 1, mock.tell().getInt("connections"))
		server = mock.server()
		val two = line.take()!!
		two.pool.check()
		one.close() // that of the first one says nothing about the others
		two.pool.check()
	}

	/** On a phone, a film did not come back after an outage: who returned within seconds was only told what had been before. */
	@Test(timeout = 30000) fun aNewTryDoesNotRememberAnOutage() {
		val port = ServerSocket(0).use { it.localPort }
		fun outage(line: Line): Line.Use {
			val use = line.take()!!
			assertEquals(NntpException.Kind.NETWORK, kind { use.pool.check() })
			return use
		}
		fun line() = Line(5000) { Server("127.0.0.1", port, false, "", "", 1) }
		val stays = outage(line()); val other = line(); val waits = outage(other); val line = line(); val before = outage(line)
		FakeServer(port = port).use {
			assertEquals("nobody has to wait for it again and again", NntpException.Kind.NETWORK, kind { before.pool.check() })
			before.close()
			val after = line.take()!!
			assertSame(before.pool, after.pool)
			after.pool.check()
			// "Try again", without going away
			stays.pool.retry()
			stays.pool.check()
			// … or the phone has found out that its network leads somewhere.
			other.retry()
			waits.pool.check()
		}
	}

	@Test(timeout = 30000) fun newSettingsEndWhatGoesOnWithTheOldOnes() = Mock().use { mock ->
		val line = Line(5000) { mock.server() }
		val one = line.take()!!
		one.pool.check()
		line.renew()
		val two = line.take()!!
		assertNotSame(one.pool, two.pool)
		closes(one.pool)
		one.close()
		two.pool.check()
		line.reset() // another network
		two.pool.check()
		assertEquals(3, mock.tell().getInt("connections"))
	}
}
