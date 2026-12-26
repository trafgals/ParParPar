package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.Random
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CancellationException
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class VersionsTest {
	private val vectors = JSONObject(File("../../test/fixtures/dmid-vectors.json").readText())
	private val original = Link.parse(vectors.getString("link"))
	private val text = vectors.getJSONObject("list").getString("text")

	@Test fun listsAreReadLikeInTheCommandLineTool() {
		assertEquals(vectors.getJSONObject("list").getString("id"), Sealer(original).messageId('m', 0, 0))
		val list = VersionList.parse(text, original)!!
		assertEquals(listOf("480p", "4320p"), list.all.map { it.label })
		assertEquals(listOf(921_000L, 400_000_000L), list.all.map { it.bitrate })
		assertEquals("test-480p.mp4", list.versions[0].link.name)
		assertSame(original, list.original.link)
		val s = list.stills!!
		assertEquals(listOf(10, 240, 136, 2), listOf(s.every, s.width, s.height, s.count))
		assertEquals(listOf(0..9119, 9120..18073), listOf(s.range(0), s.range(1)))
	}

	/** Review 6487791504 P2: readers do not look at a list that is too long. */
	@Test fun aListIsNotLongerThanReadersAllow() {
		fun list(name: Int) = VersionList(List(16) { Version(Link.create(1000, "x".repeat(name)), 640, 480 + it, 1000) }, null, Version(original, 1920, 1080, 5000))
		assertEquals(16, VersionList.parse(list(16000).format(10), original)!!.versions.size)
		assertThrows(IOException::class.java) { list(17000).format(10) }
	}

	@Test(timeout = 10000) fun oddListsDoNoHarm() {
		fun odd(change: (JSONObject) -> Unit) = VersionList.parse(JSONObject(text).also(change).toString(), original)
		fun JSONObject.first() = getJSONArray("versions").getJSONObject(0)
		assertEquals(0, odd { it.first().put("link", "https://example.com/") }!!.versions.size)
		for(bad in listOf("1", -1, 0, 1.5, 1e13, JSONObject.NULL)) assertEquals("$bad", 0, odd { it.first().put("bitrate", bad) }!!.versions.size)
		assertEquals(0, odd { it.put("versions", 5) }!!.versions.size)
		assertEquals(16, odd { o -> o.put("versions", JSONArray(List(1000) { o.first() })) }!!.versions.size)
		// cubic review 6471810380 P2: what is left out does not count.
		assertEquals(1, odd { o -> o.put("versions", JSONArray(List(40) { null } + o.first())) }!!.versions.size)
		for(sizes in listOf(JSONArray(), JSONArray(listOf(18075)), JSONArray(listOf(18074, 0)), JSONArray(listOf(-1, 18075)), JSONArray(listOf("9120", "8954")),
			JSONArray(listOf(9120.5, 8953.5)), JSONArray(List(5001) { 1 }), "x")) assertNull("$sizes", odd { it.getJSONObject("stills").put("sizes", sizes) }!!.stills)
		for(every in listOf(0, -1, "10", 1.5)) assertNull(odd { it.getJSONObject("stills").put("every", every) }!!.stills)
		assertEquals(0L, odd { it.remove("original") }!!.original.bitrate)
		assertNull(odd { it.remove("stills"); it.put("versions", JSONArray()) })
		for(t in listOf("", "null", "[]", "5", "{", "[".repeat(262144), "{\"a\":".repeat(50000))) assertNull(VersionList.parse(t, original))
	}

	@Test fun subtitlesAndSoundTracksAreKept() = Mock().use<Mock, Unit> { mock ->
		fun link(n: Int, size: Int = 500) = Link(ByteArray(32) { n.toByte() }, size.toLong(), 64000, 1, 2, "").canonical()
		val raw = JSONObject(text)
		raw.put("subtitles", JSONArray("""[{"language":"en","title":"With \"sounds\" / \\ \ud83d\ude00","link":"${link(1)}"},{"language":"de","forced":true,"link":"${link(2)}"},{"language":"<b>","forced":1,"link":"${link(3)}"},
			{"link":"${link(4, 5 shl 20)}"},{"link":5},null]"""))
		for(o in listOf(raw.getJSONObject("original"), raw.getJSONArray("versions").getJSONObject(0))) o.put("audio", JSONArray("""[{"language":"en"},{"language":"pt-BR","title":"${"x".repeat(199)}\ud83d\ude00"}]"""))
		val list = VersionList.parse(raw.toString(), original)!!
		assertEquals(listOf("en", "de", ""), list.subtitles.map { it.what.language })
		assertEquals(listOf(false, true, false), list.subtitles.map { it.forced })
		assertEquals("With \"sounds\" / \\ \ud83d\ude00", list.subtitles[0].what.title)
		assertEquals(listOf("en", "pt-BR"), list.sounds.map { it.language })
		// The same, to the last byte, as the command line tool writes: whoever adds a version must not lose any of this.
		assertEquals(mock.tell("format" to raw.toString()).getString("format"), list.format(20))
		assertEquals(3, VersionList.parse("""{"subtitles":${raw.getJSONArray("subtitles")}}""", original)!!.subtitles.size)
		fun sounds(n: Int, last: Any = JSONObject()) = VersionList.parse(JSONObject(text).also { it.getJSONObject("original").put("audio", JSONArray(List(n - 1) { JSONObject() } + last)) }.toString(), original)!!.sounds.size
		assertEquals(listOf(0, 2, 16, 0), listOf(1, 2, 16, 17).map(::sounds))
		for(bad in listOf(5, "x", JSONArray(), JSONObject.NULL)) assertEquals("cubic review 5057682270: $bad", 0, sounds(3, bad))
	}

	private fun Mock.post(index: Int, attempt: Int, text: String) =
		tell("post" to JSONObject(mapOf("type" to "m", "index" to index, "attempt" to attempt, "text" to text)))

	@Test(timeout = 30000) fun theNewestListIsFound(): Unit = Mock(ByteArray(5000), "{}").use { mock ->
		Pool(mock.server()).use { pool ->
			assertNull(VersionList.fetch(mock.link, pool) { true })
			fun find() = VersionList.fetch(mock.link, pool) { true }!!.versions[0].bitrate
			for(a in 0..2) mock.post(0, a, text)
			val before = mock.tell().getInt("BODY")
			assertEquals(921_000, find())
			assertEquals(8, mock.tell().getInt("BODY") - before)
			mock.tell("lose" to listOf("m0")) // the other copies are still there
			assertEquals(921_000, find())
			mock.post(0, 0, text)
			mock.post(3, 0, text.replace("921000", "800000"))
			mock.post(5, 0, "not a list")
			assertEquals(800_000, find())
			mock.tell("refuse" to "503 try again later")
			assertThrows(IOException::class.java) { find() } // which does not mean that there is none
			Unit
		}
	}

	@Test(timeout = 30000) fun aStillPictureIsReadFromTheMiddle() {
		val data = ByteArray(100_000).also { Random(3).nextBytes(it) }
		Mock(data, """{"cs":8192,"gs":1,"gp":2}""").use { mock ->
			mock.tell("lose" to listOf("d1"))
			Pool(mock.server()).use { pool -> Reader(mock.link, pool, 1L shl 20).use { r ->
				for((from, to) in listOf(Pair(0, 1), Pair(8000, 17000), Pair(8192, 16384), Pair(99_000, 100_000)))
					assertArrayEquals(data.copyOfRange(from, to), r.read(from.toLong(), to.toLong(), 2) { true })
			} }
		}
	}

	private fun version(bitrate: Long, link: Link = original) = Version(link, 100, 100, bitrate)
	private val small = version(1_000_000); private val medium = version(5_000_000); private val large = version(400_000_000)
	private val slow = 3_000_000L / 8; private val fast = 20_000_000L / 8; private val veryFast = 1_000_000_000L / 8

	@Test fun startsSmallAndGoesUpIfTheLineCanCarryIt() {
		val c = Chooser(listOf(small, medium, large))
		assertSame(small, c.wanted(0, null, 0, veryFast, false))
		assertSame(small, c.wanted(0, small, 3000, veryFast, false)) // first show something
		assertSame(small, c.wanted(0, small, 4000, slow, false))
		assertSame(medium, c.wanted(0, small, 4000, fast, false))
		assertSame(large, c.wanted(0, small, 4000, veryFast, false))
		assertSame(medium, c.wanted(0, medium, 9000, slow, false)) // it plays, so it can stay
		assertSame(small, c.wanted(0, medium, 9000, veryFast, true)) // mobile data costs money
		c.choice = large
		for(metered in listOf(true, false)) assertSame(large, c.wanted(0, null, 0, 0, metered)) // unless the viewer says so
		assertSame(large, Chooser(listOf(large)).wanted(0, null, 0, slow, true))
	}

	@Test fun goesDownWhenPlaybackStopsAndDoesNotReturnSoon() {
		val c = Chooser(listOf(small, medium, large))
		c.stalled(0, large)
		assertSame(large, c.wanted(1, large, 9000, veryFast, false)) // once can happen
		c.stalled(70_000, large)
		assertSame(large, c.wanted(70_001, large, 9000, veryFast, false))
		c.stalled(80_000, large)
		assertSame(medium, c.wanted(80_001, large, 9000, veryFast, false))
		assertSame(small, c.wanted(80_001, large, 9000, slow, false))
		assertSame(medium, c.wanted(379_000, medium, 9000, veryFast, false))
		assertSame(large, c.wanted(381_000, medium, 9000, veryFast, false))
		c.choice = large
		repeat(5) { c.stalled(400_000L + it, large) }
		assertSame(large, c.wanted(400_010, large, 9000, slow, false)) // the viewer wants it
	}

	@Test fun whatThePhoneCannotPlayIsNotChosenAgain() {
		val c = Chooser(listOf(small, large))
		c.choice = large
		assertTrue(c.cannotPlay(large))
		assertNull(c.choice)
		assertSame(small, c.wanted(0, null, 0, veryFast, false))
		assertSame(small, c.wanted(0, small, 9000, veryFast, false))
		assertNull(c.worthTrying(100_000, small, 9000, 10_000, 60_000, false))
		assertTrue(!c.cannotPlay(small))
	}

	@Test fun aVersionThatNeedsMoreThanTheOriginalIsOnlyForPhonesThatCannotPlayThat() {
		val original = version(3_000_000)
		val c = Chooser(listOf(small, medium, original))
		assertSame(small, c.wanted(0, null, 0, veryFast, false))
		assertSame(original, c.wanted(0, small, 9000, veryFast, false))
		assertSame(original, c.worthTrying(100_000, small, 9000, 10_000, 60_000, false))
		assertTrue(c.cannotPlay(original))
		assertSame(medium, c.wanted(0, small, 9000, veryFast, false))
		val d = Chooser(listOf(medium, original))
		assertSame(original, d.wanted(0, null, 0, veryFast, false))
		assertTrue(d.cannotPlay(original))
		assertSame(medium, d.wanted(0, null, 0, veryFast, false))
	}

	@Test fun anOriginalOfUnknownBitrateIsOnlyPlayedByChoice() {
		val c = Chooser(listOf(small, version(0)))
		assertSame(small, c.wanted(0, small, 9000, veryFast, false))
		assertNull(c.worthTrying(100_000, small, 9000, 10_000, 60_000, false))
		repeat(2) { c.stalled(0, small) } // nor when even the small version stops too often
		assertSame(small, c.wanted(1, small, 9000, veryFast, false))
		// It does not stay when the viewer goes back to Auto. Review 6472128926.
		val d = Chooser(listOf(small, medium, version(0)))
		val unknown = version(0)
		assertSame(small, d.wanted(0, unknown, 9000, slow, false))
		assertSame(medium, d.wanted(0, unknown, 9000, fast, false))
		assertSame(unknown, Chooser(listOf(unknown)).wanted(0, unknown, 9000, slow, false)) // there is nothing else
	}

	@Test fun triesABetterVersionOnlyWhenThatDoesNotDisturb() {
		val c = Chooser(listOf(small, medium, large))
		fun ask(now: Long, position: Long = 9000, buffered: Long = 10_000, left: Long = 60_000, metered: Boolean = false) =
			c.worthTrying(now, small, position, buffered, left, metered)
		assertNull(ask(0, position = 2000))
		assertNull(ask(0, buffered = 5000))
		assertNull(ask(0, metered = true))
		assertSame(medium, ask(0))
		assertNull(ask(29_000))
		assertSame(medium, ask(30_000, buffered = 4000, left = 5000)) // all there is
		assertNull(ask(89_000)) // less and less often
		assertNotNull(ask(90_000))
	}

	@Test(timeout = 30000) fun aTryMeasuresTheLineAndIsNotMadeWithoutHope() {
		val data = ByteArray(3_000_000)
		Mock(data, """{"cs":65536,"gs":16,"gp":1}""").use { mock ->
			val version = Version(mock.link, 100, 100, 20_000_000)
			fun fetched(work: () -> Unit): Int {
				val before = mock.tell().getInt("BODY")
				work()
				return mock.tell().getInt("BODY") - before
			}
			fun tried(pool: Pool): Int = Reader(mock.link, pool, 16L shl 20).use { r ->
				val n = fetched { VersionList.tryOut(version, r, 0.2) { true } }
				// What was fetched is there when it is played: the start, and where the viewer is.
				// Review 6472128926.
				if(n > 1) assertEquals(0, fetched { r.chunk(0, 0) { true }; r.chunk((0.2 * 45).toInt(), 0) { true } })
				n
			}
			Pool(mock.server()).use { pool ->
				// This file is so small that one try does not take long enough to measure.
				assertTrue("${pool.speed}", (1..30).any { tried(pool) > 0 && Chooser.carries(pool.speed, version) })
				assertEquals(0, tried(pool)) // known by now
			}
			mock.tell("rate" to 200_000) // bytes per second: 1.6 Mbit/s
			Pool(mock.server()).use { pool ->
				Reader(mock.link, pool, 1L shl 20).use { it.read(0, 400_000, 0) { true } }
				assertTrue("${pool.speed}", pool.speed in 100_000..300_000)
				assertEquals(0, tried(pool))
			}
		}
	}

	/** What a thread of the app does not expect ends the whole app. Review 6472639221. */
	@Test(timeout = 30000) fun closingAReaderWhileItIsUsedOnlyCancels() {
		Mock(ByteArray(400_000), """{"cs":65536,"gs":4,"gp":2}""").use { mock ->
			val version = Version(mock.link, 100, 100, 20_000_000)
			val unexpected = java.util.concurrent.ConcurrentLinkedQueue<Throwable>()
			fun use(r: Reader) = thread {
				try { r.chunk(1, 0) { true } } catch(e: IOException) { return@thread } catch(e: CancellationException) { return@thread } catch(e: Throwable) { unexpected.add(e) }
			}
			val before = Thread.getDefaultUncaughtExceptionHandler()
			Thread.setDefaultUncaughtExceptionHandler { _, e -> unexpected.add(e) }
			try {
				Pool(mock.server()).use { pool ->
					val closed = Reader(mock.link, pool, 1L shl 20).also { it.close() }
					use(closed).join()
					VersionList.tryOut(version, closed, 0.2) { true }
					mock.tell("rate" to 5000) // so that it is still being used
					val open = Reader(mock.link, pool, 1L shl 20)
					val waiting = use(open)
					Thread.sleep(500)
					waiting.interrupt() // as when the still pictures are no longer needed
					waiting.join()
					val other = use(open); val trying = thread { VersionList.tryOut(version, open, 0.2) { true } }
					Thread.sleep(500)
					open.close()
					val closing = System.nanoTime()
					other.join()
					trying.join()
					assertTrue(System.nanoTime() - closing < 3_000_000_000) // not only when the slow line is done
				}
			} finally { Thread.setDefaultUncaughtExceptionHandler(before) }
			assertEquals(listOf<Throwable>(), unexpected.toList())
		}
	}

	@Test(timeout = 30000) fun smallArticlesCountToo() { // they arrive together with the server's reply line
		Mock(ByteArray(200_000), """{"cs":4096,"gs":12,"gp":4}""").use { mock ->
			mock.tell("rate" to 80_000)
			Pool(mock.server()).use { pool -> Reader(mock.link, pool, 1L shl 20).use { r ->
				for(at in 0L until 190_000L step 8192) r.read(at, at + 8192, 0) { true }
				assertTrue("${pool.speed}", pool.speed in 50_000..110_000)
			} }
		}
	}

	@Test fun theSpeedIsNotFooledByAHiccup() { // the same as in test/dmid-unit.js
		var now = 0L
		val m = Meter { now }
		fun receive(ms: Long, bytes: Int) { now += ms * 1_000_000; m.add(bytes) }
		assertEquals(0, m.speed)
		m.start()
		repeat(50) { receive(100, 37500) }
		assertEquals(375_000, m.speed)
		m.stop()
		now += 30_000_000_000 // nothing was asked for: that says nothing about the line
		m.start()
		repeat(20) { receive(100, 37500) }
		assertEquals(375_000, m.speed)
		receive(900, 60000)
		receive(100, 375000 - 60000)
		repeat(9) { receive(100, 37500) }
		assertTrue("${m.speed}", m.speed < 375_000 * 1.3)
		receive(3000, 37500)
		repeat(29) { receive(1, 37500) }
		repeat(30) { receive(100, 37500) }
		assertTrue("${m.speed}", m.speed < 375_000 * 1.3)
		repeat(60) { receive(5, 65536) }
		assertEquals(65536L * 200, m.speed)
		now += 70_000_000_000
		assertEquals(0, m.speed) // cubic review 6471810380 P2
		repeat(50) { receive(100, 37500) }
		assertTrue("${m.speed}", m.speed < 380_000) // forgotten after a while
	}

	@Test fun onlyVersionsWithTheChosenSoundTrackArePlayed() {
		fun version(height: Int, bitrate: Long, sounds: Int) = Version(Link.create(1000, "$height"), height * 16 / 9, height, bitrate, List(sounds) { Spoken("", "") })
		val small = version(480, 1_000_000, 0); val middle = version(720, 3_000_000, 2); val original = version(2160, 40_000_000, 2)
		val c = Chooser(listOf(small, middle, original))
		assertSame(small, c.wanted(0, null, 0, 0, false))
		c.sound = 1
		assertSame(middle, c.wanted(0, null, 0, 0, false))
		assertSame("what plays does not have it", middle, c.wanted(0, small, 60_000, 200_000, false))
		assertSame(original, c.wanted(0, middle, 60_000, 20_000_000, false))
		assertTrue(c.cannotPlay(original))
		assertSame(middle, c.wanted(0, null, 0, 0, false))
		c.sound = 5
		assertSame("none has it", small, c.wanted(0, null, 0, 0, false))
		// cubic review 5058286331: if the original does not have it, one that needs more than the original is not in vain.
		val large = version(1440, 60_000_000, 2); val quiet = version(2160, 40_000_000, 0)
		val d = Chooser(listOf(small, middle, large, quiet))
		d.sound = 1
		assertSame(middle, d.wanted(0, null, 0, 0, false))
		assertTrue(d.cannotPlay(middle))
		assertSame(large, d.wanted(0, null, 0, 0, false))
	}
}
