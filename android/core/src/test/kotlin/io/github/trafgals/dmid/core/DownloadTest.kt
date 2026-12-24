package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.Random
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Articles are made by the command line tool's own uploader. */
class DownloadTest {
	private val data = ByteArray(1_000_003).also { Random(8).nextBytes(it) }
	private val small = """{"cs":8192,"gs":16,"gp":4}""" // 123 parts, the last one short
	private val quick = Times(retry = 5, visible = listOf(5), outage = 10000)

	private inner class Case(val mock: Mock) {
		val file = File(mock.dir, "saved")
		val journal = File(mock.dir, "journal")
		fun <T> use(pool: Pool, memory: Long = 64 shl 20, target: (FileTarget) -> Target = { it }, work: (Download) -> T): T =
			FileTarget(file).use { work(Download(mock.link, target(it), journal, pool, quick, memory)) }
		fun save(pool: Pool, wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}) = use(pool) { it.save(wanted, progress) }
		fun saved() = if(journal.exists()) journal.readLines().count { it.startsWith("d ") } else 0
	}
	private fun with(data: ByteArray = this.data, options: String = small, work: (Case, Pool, Mock) -> Unit) =
		Mock(data, options).use { mock -> Pool(mock.server(), 2000).use { work(Case(mock), it, mock) } }

	@Test(timeout = 30000) fun savesFilesOfEveryAwkwardSize() {
		for(size in listOf(1, 7, 8191, 8192, 8193, 8192 * 16, 8192 * 16 + 1)) with(data.copyOf(size)) { case, pool, mock ->
			case.file.writeBytes(ByteArray(size + 100_000) { 1 }) // what was there before goes away
			assertEquals(emptyList<LongRange>(), case.save(pool))
			assertArrayEquals("$size", data.copyOf(size), case.file.readBytes())
			assertEquals((size + 8191) / 8192, mock.tell().getInt("BODY"))
			case.use(pool) {
				assertTrue(it.finished)
				assertEquals(emptyList<LongRange>(), it.save())
			}
		}
	}

	@Test(timeout = 30000) fun worksWithOddShapesAndAnyNumberOfConnections() {
		for((cs, gs, gp) in listOf(Triple(1024, 4, 0), Triple(1024, 1, 2), Triple(1032, 3, 64), Triple(1024, 256, 64))) Mock(data.copyOf(20_001), """{"cs":$cs,"gs":$gs,"gp":$gp}""").use { mock ->
			val case = Case(mock)
			for(connections in listOf(1, 20)) Pool(mock.server(connections)).use { pool -> // the mock allows 8
				case.journal.delete()
				assertEquals(emptyList<LongRange>(), case.save(pool))
				assertArrayEquals(data.copyOf(20_001), case.file.readBytes())
			}
			mock.tell("lose" to listOf("d1", "d2", "d19"))
			case.journal.delete()
			Pool(mock.server(1)).use { pool ->
				val lost = if(gp > 0) emptyList() else listOf(1024L..3 * 1024L - 1, 19 * 1024L..20_000L)
				assertEquals(lost, case.save(pool))
				val expected = data.copyOf(20_001).also { d -> for(r in lost) d.fill(0, r.first.toInt(), r.last.toInt() + 1) }
				assertArrayEquals(expected, case.file.readBytes())
			}
		}
	}

	@Test(timeout = 30000) fun rebuildsWhatIsMissingOrDamaged() = with { case, pool, mock ->
		val lose = ArrayList<String>(); val damage = ArrayList<String>()
		for(g in 0 until 8) { // four of each group, among them the first and the short last part
			lose.addAll(listOf("d${g * 16}", "d${g * 16 + 3}", if(g == 7) "d122" else "d${g * 16 + 15}"))
			damage.add("d${g * 16 + 5}")
		}
		mock.tell("lose" to lose, "damage" to damage)
		val told = ArrayList<Progress>()
		assertEquals(emptyList<LongRange>(), case.save(pool) { told.add(it) })
		assertArrayEquals(data, case.file.readBytes())
		// Only what is missing is fetched beyond the file itself: the rest of a group is read back from there.
		assertTrue("${mock.tell()}", mock.tell().getInt("BODY") <= 123 + 32)
		assertTrue(told.all { it.phase == Phase.RECEIVING && it.total == data.size.toLong() && it.done in 0..it.total })
		assertEquals(0L, told.first().done)
		assertEquals(data.size.toLong(), told.last().done)
	}

	@Test(timeout = 30000) fun saysWhatIsLostAndCompletesItLater() = with { case, pool, mock ->
		// Group 0: too much. Group 1: just enough. Group 7: too much, with the end of the file.
		mock.tell("lose" to listOf("d1", "d2", "d3", "d9", "d15", "d16", "d17", "p4", "p5", "d120", "d122", "p28", "p29", "p30"))
		val expected = listOf(8192L..4 * 8192L - 1, 9 * 8192L..10 * 8192L - 1, 15 * 8192L..16 * 8192L - 1, 120 * 8192L..121 * 8192L - 1, 122 * 8192L until data.size)
		val zeros = data.copyOf().also { for(r in expected) it.fill(0, r.first.toInt(), r.last.toInt() + 1) }
		for(again in 1..2) {
			assertEquals(expected, case.save(pool))
			assertArrayEquals(zeros, case.file.readBytes())
			case.use(pool) { assertFalse(it.finished) }
		}
		// Someone posts one of them again, under another number. That is enough for the others too.
		val before = mock.tell().getInt("BODY")
		mock.tell("post" to mapOf("type" to "d", "index" to 122, "attempt" to 3, "hex" to data.copyOfRange(122 * 8192, data.size).joinToString("") { "%02x".format(it) }),
			"postMore" to listOf(mapOf("type" to "d", "index" to 9, "attempt" to 1, "hex" to data.copyOfRange(9 * 8192, 10 * 8192).joinToString("") { "%02x".format(it) })))
		assertEquals(emptyList<LongRange>(), case.save(pool))
		assertArrayEquals(data, case.file.readBytes())
		assertTrue("${mock.tell().getInt("BODY") - before}", mock.tell().getInt("BODY") - before < 30)
	}

	@Test(timeout = 30000) fun doesNotGoThroughAFileThatIsGone() = with(ByteArray(3_000_000), """{"cs":1024,"gs":16,"gp":1}""") { case, pool, mock ->
		mock.tell("lose" to (0 until 2930).map { "d$it" } + (0 until 184).map { "p$it" })
		assertEquals(listOf(0L until 3_000_000), case.save(pool))
		assertTrue("${mock.tell()}", mock.tell().getInt("BODY") < 200)
		assertEquals(3_000_000L, case.file.length())
	}

	/** Review 6487791504 P1: a look at fifty articles cannot tell that none of the others is there. */
	@Test(timeout = 30000) fun findsWhatIsLeftOfAFileThatIsAlmostGone() {
		fun lost(vararg parts: IntRange) = parts.map { it.first * 1024L..it.last * 1024L - 1 }
		with(data = ByteArray(3_000_000).also { Random(5).nextBytes(it) }, """{"cs":1024,"gs":16,"gp":1}""") { case, pool, mock ->
			// One part, and all but one of a group, with its repair article
			val left = (1632 until 1648).filter { it != 1637 }.map { "d$it" } + listOf("d1000", "p102")
			mock.tell("lose" to ((0 until 2930).map { "d$it" } + (0 until 184).map { "p$it" }) - left.toSet())
			val lost = lost(0..1000, 1001..1632) + listOf(1648 * 1024L until 3_000_000)
			assertEquals(lost, case.save(pool))
			assertTrue("${mock.tell()}", mock.tell().getInt("BODY") < 200)
			val back = File(mock.dir, "video.mp4").readBytes().also { d -> for(r in lost) d.fill(0, r.first.toInt(), r.last.toInt() + 1) }
			assertArrayEquals(back, case.file.readBytes())
		}
		// Where there are more repair articles than parts in a group, they are enough.
		with(data.copyOf(100_000), """{"cs":1024,"gs":1,"gp":2}""") { case, pool, mock ->
			mock.tell("lose" to (0 until 98).map { "d$it" } + (0 until 196).filter { it != 155 }.map { "p$it" })
			assertEquals(lost(0..77) + listOf(78 * 1024L until 100_000), case.save(pool))
			assertArrayEquals(data.copyOfRange(77 * 1024, 78 * 1024), case.file.readBytes().copyOfRange(77 * 1024, 78 * 1024))
		}
	}

	/** Review 6487791504 P1: another file was taken for what had been saved, if it was not shorter. */
	@Test(timeout = 30000) fun anotherFileInItsPlaceStays() = with { case, pool, mock ->
		mock.tell("lose" to listOf("d0", "d1", "d2", "d3", "d4")) // so that it is not finished
		val expected = data.copyOf().also { it.fill(0, 0, 5 * 8192) }
		assertEquals(1, case.save(pool).size)
		for(other in listOf(ByteArray(data.size), ByteArray(data.size + 5) { 1 }, ByteArray(50_000), ByteArray(3), expected.copyOf().also { it[data.size - 1]++ })) {
			case.file.writeBytes(other)
			assertThrows(GoneException::class.java) { case.save(pool) }
			assertArrayEquals(other, case.file.readBytes())
		}
		// Ours again, but without its end. That is fetched once more.
		case.file.writeBytes(expected.copyOf(80 * 8192 + 100))
		case.use(pool) { assertTrue(it.resumed) }
		val before = mock.tell().getInt("BODY")
		assertEquals(1, case.save(pool).size)
		assertArrayEquals(expected, case.file.readBytes())
		assertEquals(5 + 43, mock.tell().getInt("BODY") - before)
		// Also when it had been finished.
		mock.tell("postMore" to (0..4).map { i -> mapOf("type" to "d", "index" to i, "attempt" to 1, "hex" to data.copyOfRange(i * 8192, (i + 1) * 8192).joinToString("") { "%02x".format(it) }) })
		assertEquals(emptyList<LongRange>(), case.save(pool))
		case.file.writeBytes(data.copyOf(80 * 8192))
		case.use(pool) { assertFalse(it.finished) }
		assertEquals(emptyList<LongRange>(), case.save(pool))
		assertArrayEquals(data, case.file.readBytes())
	}

	@Test(timeout = 60000) fun goesOnAfterTheProcessWasKilled() = with { case, pool, mock ->
		mock.tell("latency" to 100, "lose" to listOf("d3", "d64"))
		val process = child("download", mock.port, case.file, case.journal, mock.link.canonical())
		try {
			// The journal follows at some distance. Data has to be on the disk before the journal says so.
			while(case.saved() < 20) {
				assertTrue("it ended by itself", process.isAlive)
				Thread.sleep(5)
			}
		} finally { process.destroyForcibly().waitFor() }
		mock.tell("latency" to 0)
		val before = case.saved(); val bodies = mock.tell().getInt("BODY")
		assertTrue("$before", before in 20..122)
		case.use(pool) {
			assertTrue(it.resumed)
			val told = ArrayList<Progress>()
			assertEquals(emptyList<LongRange>(), it.save { told.add(it) })
			assertTrue(told.first().done >= (before - 1) * 8192L)
		}
		assertArrayEquals(data, case.file.readBytes())
		assertTrue(mock.tell().getInt("BODY") - bodies <= 123 - before + 2)
	}

	@Test(timeout = 30000) fun startsOverWhenTheFileIsGone() = with { case, pool, mock ->
		mock.tell("lose" to listOf("d0", "d1", "d2", "d3", "d4")) // so that it is not finished
		assertEquals(1, case.save(pool).size)
		case.file.delete()
		case.use(pool) { assertFalse(it.resumed) }
		assertEquals(1, case.save(pool).size)
		assertArrayEquals(data.copyOf().also { it.fill(0, 0, 5 * 8192) }, case.file.readBytes())
		// Not with the journal of something else
		case.journal.writeText(case.journal.readText().replace("xl=1000003", "xl=1000004"))
		assertTrue("another download" in assertThrows(IOException::class.java) { case.save(pool) }.message!!)
		case.journal.writeText("{\"dmid\":1,\"link\":\"${mock.link.canonical()}\"}\nd 0 0\n") // of an upload
		assertTrue("not the journal of a download" in assertThrows(IOException::class.java) { case.save(pool) }.message!!)
	}

	@Test(timeout = 30000) fun aServerThatCannotBeReachedHasLostNothing() = with { case, pool, mock ->
		val once = AtomicBoolean()
		mock.tell("latency" to 20, "lose" to listOf("d50"))
		assertEquals(emptyList<LongRange>(), case.save(pool) {
			if(it.done > 200_000 && once.compareAndSet(false, true)) thread { mock.tell("outage" to 1000, "latency" to 0) }
		})
		assertArrayEquals(data, case.file.readBytes())
		assertTrue(once.get())

		case.journal.delete()
		Pool(mock.server(pass = "wrong")).use { other -> assertEquals(NntpException.Kind.AUTH, assertThrows(NntpException::class.java) { case.save(other) }.kind) }
		mock.tell("outage" to 60000)
		Pool(mock.server(), 1000).use { other -> assertEquals(NntpException.Kind.NETWORK, assertThrows(NntpException::class.java) { case.save(other) }.kind) }
	}

	@Test(timeout = 30000) fun whatTheServerWillNotSayIsNotLostEither() = with { case, pool, mock ->
		mock.tell("refuseSome" to listOf("d1", "d20", "d21", "d22", "d23", "d24"))
		// The first group can be rebuilt. The second cannot, but that says nothing about its articles.
		val e = assertThrows(NntpException::class.java) { case.save(pool) }
		assertEquals(NntpException.Kind.PROTOCOL, e.kind)
		assertTrue(e.message!!, "503 try again later" in e.message!!)
		assertEquals(123 - 5, case.saved())
		mock.tell("refuse" to null)
		assertEquals(emptyList<LongRange>(), case.save(pool))
		assertArrayEquals(data, case.file.readBytes())
	}

	@Test(timeout = 30000) fun anAnswerThatIsNotNeededDoesNotMatter() = with { case, pool, mock ->
		mock.tell("refuseSome" to listOf("d1", "p0"))
		assertEquals(emptyList<LongRange>(), case.save(pool))
		assertArrayEquals(data, case.file.readBytes())
		assertEquals(123, case.saved())
		// What is lost for certain is reported, even if something else would have been a question.
		case.journal.delete()
		mock.tell("lose" to (16..20).map { "d$it" })
		assertEquals(listOf(16 * 8192L..21 * 8192L - 1), case.save(pool))
	}

	@Test(timeout = 30000) fun givesUpOnAServerThatAnswersNothing() = with { case, pool, mock ->
		mock.tell("refuse" to "503 try again later")
		FileTarget(case.file).use { target ->
			val e = assertThrows(NntpException::class.java) { Download(mock.link, target, case.journal, pool, Times(retry = 5, outage = 100)).save() }
			assertTrue(e.message!!, "503 try again later" in e.message!!)
		}
		assertTrue("${mock.tell()}", mock.tell().getInt("BODY") < 123 * 5) // it did not go through all parts first
	}

	@Test(timeout = 30000) fun stopsAndGoesOn() = with { case, pool, mock ->
		mock.tell("latency" to 20)
		val stop = AtomicBoolean()
		assertThrows(CancellationException::class.java) { case.use(pool) { it.save({ !stop.get() }) { p -> if(p.done > 300_000) stop.set(true) } } }
		val before = case.saved()
		assertTrue("$before", before in 20..100)
		mock.tell("latency" to 0)
		assertEquals(emptyList<LongRange>(), case.save(pool))
		assertArrayEquals(data, case.file.readBytes())
	}

	@Test(timeout = 30000) fun keepsWhatItHasWhenTheDiskIsFull() = with { case, pool, _ ->
		class Full(val target: Target) : Target by target {
			override fun write(at: Long, from: ByteArray, offset: Int, count: Int) {
				if(at >= 60 * 8192) throw IOException("No space left on device")
				target.write(at, from, offset, count)
			}
		}
		assertEquals("No space left on device", assertThrows(IOException::class.java) { case.use(pool, target = ::Full) { it.save() } }.message)
		assertTrue("${case.saved()}", case.saved() in 50..60)
		assertEquals(emptyList<LongRange>(), case.save(pool))
		assertArrayEquals(data, case.file.readBytes())
	}

	@Test(timeout = 30000) fun rebuildsWithLittleMemory() = with { case, pool, mock ->
		mock.tell("lose" to listOf("d1", "d2", "d3", "d4", "d40"))
		// Four repair blocks, four in the making, and one to read into
		val e = assertThrows(IOException::class.java) { case.use(pool, memory = 9 * 8192 - 1) { it.save() } }
		assertTrue(e.message!!, "memory" in e.message!!)
		assertEquals(123 - 4, case.saved()) // all the rest is there
		assertEquals(emptyList<LongRange>(), case.use(pool, memory = 9 * 8192) { it.save() })
		assertArrayEquals(data, case.file.readBytes())
	}

	@Test(timeout = 30000) fun knowsWhatIsLeftOfAnUpload() = with { _, pool, mock ->
		fun check(link: Link = mock.link) = Health.check(link, pool, quick)
		check().run { assertEquals(listOf(123 + 32, 0, emptyList<LongRange>()), listOf(articles, missing, lost)) }
		// Group 0 has lost as much as can be rebuilt, group 1 more, group 2 nothing but repair data.
		mock.tell("lose" to listOf("d1", "d2", "d3", "p0", "d16", "d17", "d18", "p4", "p5", "p8", "p9", "p10", "p11"))
		val told = ArrayList<Progress>()
		Health.check(mock.link, pool, quick) { told.add(it) }.run {
			assertEquals(13, missing)
			assertEquals(listOf(16 * 8192L..19 * 8192L - 1), lost)
		}
		assertEquals(told.last().total, told.last().done)
		mock.tell("post" to mapOf("type" to "d", "index" to 17, "attempt" to 4, "text" to "again"))
		check().run { assertEquals(listOf(12, emptyList<LongRange>()), listOf(missing, lost)) }
		assertEquals(0, mock.tell().getInt("BODY"))
		mock.tell("outage" to 60000)
		Pool(mock.server(), 1000).use { other -> assertThrows(NntpException::class.java) { Health.check(mock.link, other, quick) } }
	}
}
