package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.Random
import java.util.concurrent.CancellationException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdatesTest {
	private val data = ByteArray(300_000).also { Random(5).nextBytes(it) }
	private fun hash(b: ByteArray) = Library.sha256(b).joinToString("") { "%02x".format(it) }

	@Test(timeout = 60000) fun aNewVersionIsDownloadedAndProved() = Mock(data, """{"cs":10000}""").use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			val folder = File(mock.dir, "updates").apply { mkdirs() }; val old = File(folder, "0123").apply { writeText("an earlier version") }
			val update = Update("2.3", hash(data), mock.link, "", listOf())
			// It stops in the middle, and later goes on there.
			mock.tell("latency" to 30)
			assertThrows(CancellationException::class.java) { Updates.fetch(update, folder, pool, { File(folder, update.sha256).length() < 100_000 }) }
			mock.tell("latency" to 0)
			assertFalse(old.exists())
			val before = mock.tell().getInt("BODY")
			assertArrayEquals(data, Updates.fetch(update, folder, pool).readBytes())
			assertTrue("${mock.tell().getInt("BODY") - before} articles", mock.tell().getInt("BODY") - before < 30)
			val all = mock.tell().getInt("BODY")
			assertArrayEquals("nothing is fetched twice", data, Updates.fetch(update, folder, pool).readBytes())
			assertEquals(all, mock.tell().getInt("BODY"))
			// Something has happened to the file in the meantime.
			folder.listFiles()!!.single { it.name == update.sha256 }.writeBytes(ByteArray(300_000))
			assertArrayEquals(data, Updates.fetch(update, folder, pool).readBytes())
			// Somebody else has posted something in its place.
			val other = Update("2.3", hash("app".toByteArray()), mock.link, "", listOf())
			assertThrows(IOException::class.java) { Updates.fetch(other, folder, pool) }.let { assertTrue(it.message!!, "signed" in it.message!!) }
			assertEquals("nothing of it stays", listOf<String>(), folder.list()!!.toList())
		}
	}
}
