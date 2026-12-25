package io.github.trafgals.dmid.core

import java.io.File
import java.io.FileNotFoundException
import java.util.Random
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What uploads have lost is found, and posted again as it was. The tools of this repository say whether it is right. */
class CareTest {
	private val quick = Times(retry = 5, visible = listOf(5, 10), outage = 5000)
	private val posting = Posting(listOf("alt.binaries.test"), "a@b.invalid")
	private val random = Random(12)

	/** An upload from here. */
	private inner class Case(val mock: Mock, val pool: Pool, size: Int) {
		val file = File(mock.dir, "file").apply { writeBytes(ByteArray(size).also { Random(size.toLong()).nextBytes(it) }) }
		val journal = File(mock.dir, "journal")
		val rows = File(mock.dir, "journal.tmp")
		val link = FileSource(file).use { Uploader(it, "a.bin", journal, pool, posting, Shape(1024, 4, 2), quick).run { upload({ true }); link } }
		val layout = Layout(link, Layout(link).usualRows)
		val all = (0 until layout.articles).toList()
		/** How many bytes a group has, without its repair data. */
		val group = 4096L

		fun name(n: Int) = "${layout.type(n)}${layout.index(n)}"
		fun number(name: String) = layout.number(name[0], name.drop(1).toInt())
		fun names(numbers: Iterable<Int>) = articles(link, *numbers.map(::name).toTypedArray())
		fun lines(vararg lines: Int) = all.filter { layout.line(it) in lines }
		/** Takes these away, and returns how many of them there were. */
		fun lose(numbers: Iterable<Int>): Int = numbers.toList().also { mock.tell("loseOf" to names(it)) }.size
		fun lose(vararg names: String) = lose(names.map(::number))

		fun look(mine: Boolean = false, limit: Long = 1 shl 30, samples: Int = 0, posting: Posting? = this@CareTest.posting, link: Link = this.link, memory: Long = 64 shl 20,
				open: () -> Source = { FileSource(file) }, wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}): Condition =
			Care(link, pool, posting, quick, memory).look(if(mine) journal else File(mock.dir, "nothing"), open, limit, samples, wanted, progress)

		/** Everything is there, as the command line tool posts it, and nothing else. */
		fun complete() {
			assertEquals(0, mock.tell("check" to link.canonical()).getJSONObject("check").getInt("missing"))
			nothingWrong()
			assertFalse(rows.exists())
		}
		fun nothingWrong() = assertEquals("[]", mock.tell("compare" to mapOf("link" to link.canonical(), "file" to file.path)).getJSONObject("compare").getJSONArray("different").toString())
	}
	private fun with(size: Int, work: Case.() -> Unit) = Mock().use { mock -> Pool(mock.server(), 2000).use { Case(mock, it, size).work() } }
	private fun Condition.says(missing: Int, restored: Int, unread: Int = 0, lost: Long = 0, skipped: Long = 0, problem: String? = null) {
		fun text(missing: Int, restored: Int, unread: Int, lost: Long, skipped: Long) = "$missing missing, $restored restored, $unread unread, $lost lost, $skipped skipped"
		assertEquals(text(missing, restored, unread, lost, skipped), text(this.missing, this.restored, this.unread, this.lost, this.skipped))
		if(problem == null) assertNull(this.problem) else assertTrue("${this.problem}", problem in this.problem!!)
	}
	private fun some(share: Double) = { _: Int -> random.nextDouble() < share }

	@Test(timeout = 60000) fun bringsBackWhatIsMissing() = with(4096 * 449 + 300) { // the last group is a short one
		assertEquals(listOf(450, 2, 3), listOf(layout.groups, layout.sets, layout.rows))
		assertEquals(all.size, look().apply { says(0, 0) }.articles)
		val phases = LinkedHashSet<Phase>()
		for(gone in listOf(lines(10, 20, 30, 449), lines(450, 451, 452, 5), all.filter(some(.02)), listOf("p0", "p1", "d1", "x0", "y3").map(::number))) {
			lose(gone)
			look(posting = null).says(gone.size, 0)
			look {
				assertTrue(it.done <= it.total)
				phases.add(it.phase)
			}.says(gone.size, gone.size)
			complete()
		}
		assertEquals(setOf(Phase.CHECKING, Phase.RESCUING), phases)
		// The articles of extra rows are right only if everything was right that they were made from.
		assertEquals(0, look(memory = 20 * 1024).missing)
		lose(lines(7, 9, 11))
		assertEquals(3 * 6, look(memory = 20 * 1024).restored)
		complete()
	}

	@Test(timeout = 60000) fun tooMuchCanOnlyComeFromTheOriginal() = with(4096 * 150 + 17) {
		assertEquals(2, layout.rows)
		val gone = all.filter(some(.5)); lose(gone)
		// Nobody can calculate that from the rest.
		look(posting = null).run {
			says(gone.size, 0, lost = lost)
			assertTrue("$lost", lost in 1..gone.count { it < layout.chunks } * 1024L)
		}
		val opened = AtomicInteger()
		fun mine() = look(true, open = { opened.incrementAndGet(); FileSource(file) })
		mine().says(gone.size, gone.size)
		complete()
		assertEquals(1, opened.get())
		assertEquals(0, mine().missing)
		assertEquals(1, opened.get()) // it is not needed now
		// The extra rows are all gone too, and only the journal knows how many there were.
		val extra = lose(lines(151, 152))
		assertEquals(listOf(0, extra), listOf(look(), mine()).map { it.restored })
		complete()
	}

	/** Something else that has got the place and the name of the original would make bad repair data. */
	@Test(timeout = 60000) fun aFileThatHasChangedIsNotUsed() = with(4096 * 150) {
		val before = file.readBytes(); val time = file.lastModified()
		val gone = lose(lines(3, 4, 5)); var stored = mock.tell().getInt("stored")
		fun kept(open: () -> Source = { FileSource(file) }) {
			look(true, open = open).says(gone, 0, lost = 3 * group)
			assertEquals(stored, mock.tell().getInt("stored"))
		}
		file.writeBytes(before.copyOf().also { it[5]++ })
		file.setLastModified(time + 5000)
		kept()
		file.writeBytes(ByteArray(before.size)) // and someone has set the time back
		file.setLastModified(time)
		kept()
		file.writeBytes(before.copyOf(99))
		file.setLastModified(time)
		kept()
		kept { throw FileNotFoundException("it is gone") }
		// What can be done without it is done.
		lose("d50")
		look(true, open = { throw FileNotFoundException("it is gone") }).says(gone + 1, 1, lost = 3 * group)
		file.writeBytes(before)
		file.setLastModified(time)
		// The journal of something else is no proof.
		val own = journal.readText()
		journal.writeText(own.replace(Regex("dmid:.{43}"), "dmid:" + "A".repeat(43)))
		kept()
		journal.writeText(own)
		look(true).says(gone, gone)
		complete()
		// Somebody changes it when some articles have been sent. The others have to come from the rest of the upload, and
		// nobody can say which they are, so it must not matter: no column has lost more than there are extra rows.
		lose(lines(3, 4))
		val asked = AtomicInteger()
		look(true, open = { object : Source by FileSource(file) {
			override val modified get() = if(asked.incrementAndGet() > 10) time + 1 else time
			override fun read(at: Long, to: ByteArray, offset: Int, count: Int) = FileSource(file).use { it.read(at, to, offset, count) }.also { if(asked.get() > 10) to.fill(1, offset, offset + it) }
		} }).run {
			says(12, 12)
			assertTrue("it could have helped", stranded) // review 6502566386 P2
		}
		complete()
	}

	@Test(timeout = 60000) fun theMostUrgentComesFirst() = with(4096 * 150) {
		lose("d40", "p40", "p41", "d100") // groups 10, 20 and 25
		look(limit = group - 1).says(4, 0, skipped = 3 * group)
		look(limit = group).says(4, 2, skipped = 2 * group)
		look(posting = null).says(2, 0)
		// A group that needs the extra rows is more urgent than any other, and costs more.
		lose("d200", "d201", "p100")
		look(limit = 150 * 1024 + group).run {
			assertEquals(listOf(5, 3), listOf(missing, restored))
			assertTrue(skipped > 0)
		}
		look(limit = 0).says(2, 0, skipped = 2 * group)
		look().says(2, 2)
		complete()
	}

	@Test(timeout = 60000) fun findsOutWhatCannotBeRead() = with(4096 * 30) {
		// They are there according to the server. Articles that it has damaged are no better.
		val bad = (lines(4, 5).drop(1) + lines(30).take(3)); val all = all.size * 5
		mock.tell("refuseSome" to mapOf("line" to "430 no such article", "of" to names(bad).filter { it[3] == 0 }))
		look().says(0, 0)
		look(samples = all, posting = null).run { says(bad.size, 0, bad.size, lost) }
		// What is found is posted anew, under the next number.
		look(true, samples = all).says(bad.size, bad.size, bad.size)
		look(samples = all).says(0, 0)
		nothingWrong()
		// Usually a check reads only a few.
		val before = mock.tell().getInt("BODY")
		look(samples = 16)
		assertTrue(mock.tell().getInt("BODY") - before <= 16 * 2 + 40) // each has two numbers now, and there could be 40 copies of a list of small versions
	}

	/** It says to have something, and when asked for it neither hands it over nor says that it is gone. Review 6502566386 P2 */
	@Test(timeout = 60000) fun whatCannotBeTriedIsNotKnownToBeFine() = with(4096 * 30) {
		mock.tell("refuseSome" to mapOf("line" to "503 try again later", "of" to names(listOf("d1", "p4", "x2").map(::number))))
		for(posting in listOf(posting, null)) look(samples = all.size, posting = posting).run {
			says(0, 0, problem = "503 try again later")
			assertEquals(3, unknown)
		}
		lose("d9")
		look(samples = all.size).run {
			says(1, 1, problem = "503 try again later")
			assertEquals(3, unknown)
		}
		mock.tell("refuseSome" to mapOf("line" to "", "of" to listOf<Any>()))
		look(samples = all.size).run {
			says(0, 0)
			assertEquals(0, unknown)
		}
	}

	/** An article that is only found to be unreadable while something else is calculated from it. */
	@Test(timeout = 60000) fun findsAnotherWayIfSomethingCannotBeRead() = with(4096 * 150) {
		lose("d0", "d400")
		mock.tell("refuseSome" to mapOf("line" to "430 no such article", "of" to names(listOf("p0", "p1", "d401").map(::number)).filter { it[3] == 0 }))
		look().says(5, 5, 3)
		look(samples = all.size).says(0, 0)
		nothingWrong()
	}

	@Test(timeout = 60000) fun aServerThatTakesNothingEndsIt() = with(4096 * 150) {
		val gone = lose(lines(9, 151) + (0 until 12).map { number("d${200 + 4 * it}") }); val stored = mock.tell("trouble" to "refuse").getInt("stored")
		for(mine in listOf(true, false)) look(mine).says(gone, 0, problem = "refused an article")
		mock.tell("trouble" to null, "readOnly" to true)
		for(mine in listOf(true, false)) look(mine).says(gone, 0, problem = "does not allow this account to post")
		assertEquals(stored, mock.tell("readOnly" to false).getInt("stored"))
		look(true).says(gone, gone)
		// A single one that cannot be posted does not keep the others from being saved.
		for(mine in listOf(false, true)) {
			val never = number(if(mine) "d12" else "p18")
			val gone = lose(lines(3, 9))
			mock.tell("troubleWith" to mapOf("what" to "refuse", "of" to names(listOf(never))))
			look(mine).says(gone, gone - 1, problem = "refused an article")
			look(posting = null).says(1, 0)
			mock.tell("trouble" to null)
			look(mine).says(1, 1)
			complete()
		}
	}

	@Test(timeout = 60000) fun whatNeverAppearsIsPostedAgain() = with(4096 * 150) {
		for(mine in listOf(true, false)) {
			val gone = lose("d1", "d40", "d41", "p20", "x1")
			mock.tell("troubleWith" to mapOf("what" to "swallow", "of" to names(listOf("d1", "d41", "x1").map(::number)).filter { it[3] == 0 }))
			look(mine).says(gone, gone)
			complete()
			mock.tell("trouble" to null)
			lose("d1", "d40", "d41", "p20", "x1")
			assertEquals(gone, look(mine).restored)
		}
	}

	/** Whoever has the link can put something in the place of what is missing. */
	@Test(timeout = 60000) fun repairDataOfSomethingElseIsNotUsed() = with(4096 * 150) {
		lose("d20", "p10", "d80")
		mock.tell("postMore" to listOf(mapOf("link" to link.canonical(), "type" to "p", "index" to 10, "attempt" to 0, "hex" to "00".repeat(1024))))
		look().says(2, 1, problem = "does not belong to this file")
		look(true).says(1, 1)
	}

	@Test(timeout = 60000) fun aServerThatCannotBeReachedHasLostNothing() = with(4096 * 150) {
		// If there are a few that it will not hand over, there can be another way. Many of them are a reason to stop.
		lose(lines(3))
		mock.tell("refuseSome" to mapOf("line" to "503 try again later", "of" to names(listOf("d0", "d599").map(::number))))
		look().says(6, 6)
		complete()
		val gone = lose(lines(0, 1, 2) - number("d0"))
		look().says(gone, 0, lost = 9 * 1024, problem = "503 try again later")
		look(true).says(gone, gone)
		mock.tell("refuse" to "503 try again later")
		assertEquals(NntpException.Kind.PROTOCOL, assertThrows(NntpException::class.java) { look() }.kind)
		mock.tell("refuse" to null)
		// A short outage is waited for, a long one is a reason to try again another time.
		val once = AtomicBoolean(); val told = ArrayList<String>()
		lose(lines(5, 6))
		assertEquals(12, look {
			it.problem?.let(told::add)
			if(it.phase == Phase.RESCUING && once.compareAndSet(false, true)) mock.tell("outage" to 500)
		}.restored)
		complete()
		mock.tell("outage" to 60000)
		Pool(mock.server(), 1000).use { other -> assertEquals(NntpException.Kind.NETWORK, assertThrows(NntpException::class.java) { Care(link, other, posting, quick).look(journal, { FileSource(file) }) }.kind) }
	}

	@Test(timeout = 60000) fun canBeStoppedAndGoesOn() = with(4096 * 150) {
		for(mine in listOf(true, false)) for(phase in listOf(Phase.CHECKING, if(mine) Phase.SENDING else Phase.RESCUING)) {
			val gone = lose(lines(20, 21) + (0 until 20).map { number("d${200 + 4 * it}") }); val stop = AtomicBoolean()
			mock.tell("latency" to 20)
			assertThrows(CancellationException::class.java) { look(mine, wanted = { !stop.get() }) { if(it.phase == phase && it.done > it.total / 3) stop.set(true) } }
			mock.tell("latency" to 0)
			val left = look(posting = null).missing
			assertTrue("$left", if(phase == Phase.CHECKING) left == gone else left in 1 until gone)
			assertEquals(left, look(mine).restored)
			complete()
		}
	}

	@Test(timeout = 60000) fun everythingThatBelongsToItIsLookedAfter() = with(4096 * 150) {
		val small = File(mock.dir, "small").apply { writeBytes(ByteArray(300_000).also(random::nextBytes)) }
		val added = Link.parse(mock.tell("addVersion" to mapOf("link" to link.canonical(), "file" to small.path, "width" to 640, "height" to 360, "bitrate" to 9)).getString("added"))
		val articles = all.size + Layout(added).articles + 3
		fun list(vararg copies: Int) = copies.map { listOf(link.canonical(), "m", 0, it) }
		val told = ArrayList<Progress>()
		assertEquals(articles, look(progress = told::add).apply { says(0, 0) }.articles)
		assertEquals(listOf(link.length + added.length, 0L), told.last().run { listOf(total, total - done) })
		assertEquals(told.map { it.done }.sorted(), told.map { it.done })
		mock.tell("loseOf" to articles(added, "d0", "d2") + list(0, 2) + names(lines(8)))
		for((posting, restored) in listOf(null to 0, posting to 10)) look(posting = posting).says(10, restored)
		look().says(0, 0)
		complete()
		assertEquals(3, mock.tell("versions" to link.canonical()).getJSONObject("versions").getInt("copies"))
		// Too much of the small version is gone: the original cannot help with that.
		mock.tell("loseOf" to articles(added, "d1", "p2", "p3"))
		look(true).says(3, 0, lost = 128_000)
		// Without the list nobody knows that there are any.
		mock.tell("loseOf" to list(0, 1, 2, 3, 4))
		assertEquals(all.size, look().articles)
	}

	/** Versions of the app before 2.1 have uploaded without extra rows, and kept nothing. */
	@Test(timeout = 60000) fun earlierUploadsAreLookedAfterToo() = Mock(ByteArray(50 * 4096).also(random::nextBytes), """{"cs":1024,"gs":4,"gp":2,"rows":0}""").use { mock -> Pool(mock.server(), 2000).use { pool ->
		fun look(journal: File = File(mock.dir, "none")) = Care(mock.link, pool, posting, quick).look(journal, { throw AssertionError("nobody has a file") }, samples = 0)
		assertEquals(50 * 6, look().articles)
		mock.tell("lose" to listOf("d1", "d2", "p9", "d20", "d21", "d22"))
		look().says(6, 3, lost = 3072)
		// Neither does it matter what else is in place of the journal.
		for(text in listOf("", "something\n", "{\"dmid\":1,\"link\":5}\n")) look(File(mock.dir, "odd").apply { writeText(text) }).says(3, 0, lost = 3072)
		assertNull(File(mock.dir, "odd.tmp").takeIf { it.exists() })
	} }
}
