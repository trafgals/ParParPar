package io.github.trafgals.dmid.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test

class LineTest {
	private fun kind(work: () -> Unit) = assertThrows(NntpException::class.java) { work() }.kind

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
		Thread.sleep(600)
		assertEquals(NntpException.Kind.CLOSED, kind { three.pool.check() })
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

	@Test(timeout = 30000) fun newSettingsEndWhatGoesOnWithTheOldOnes() = Mock().use { mock ->
		val line = Line(5000) { mock.server() }
		val one = line.take()!!
		one.pool.check()
		line.renew()
		val two = line.take()!!
		assertNotSame(one.pool, two.pool)
		Thread.sleep(200)
		assertEquals(NntpException.Kind.CLOSED, kind { one.pool.check() })
		one.close()
		two.pool.check()
		line.reset() // another network
		two.pool.check()
		assertEquals(3, mock.tell().getInt("connections"))
	}
}
