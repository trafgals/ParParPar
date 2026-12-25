package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.Random
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Uploads from here are read, checked and compared by the tools of this repository. */
class UploaderTest {
	private val cs = 4096
	private val shape = Shape(cs, 8, 3)
	private val posting = Posting(listOf("alt.binaries.test"), "a@b.invalid")
	private val quick = Times(retry = 5, visible = listOf(5, 10, 20), outage = 10000)

	/** A file for a test, and its upload. */
	private inner class Case(val mock: Mock, size: Int, val name: String = "a b.bin", val shape: Shape = this@UploaderTest.shape) {
		val file = File(mock.dir, "up${number.incrementAndGet()}")
		val journal = File(file.path + ".journal")
		var data = ByteArray(size).also { Random(size.toLong()).nextBytes(it) }
		init { file.writeBytes(data) }

		fun upload(pool: Pool, times: Times = quick, memory: Long = 64 shl 20, wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}): Link =
			FileSource(file).use { Uploader(it, name, journal, pool, posting, shape, times, memory).run { upload(wanted, progress); link } }
		fun checkWith(link: Link) {
			val read = File(file.path + ".read")
			assertEquals(0, mock.tell("read" to mapOf("link" to link.canonical(), "to" to read.path)).getInt("repaired"))
			assertArrayEquals(data, read.readBytes())
		}
		fun posted() = if(journal.exists()) journal.readLines().count { it[0] in "dpxy" } else 0
	}
	private val number = AtomicInteger()
	private fun layout(link: Link) = Layout(link, Layout(link).usualRows)
	private fun articles(size: Int) = layout(Link.create(size.toLong(), "", shape)).articles

	@Test(timeout = 30000) fun articlesAreThoseOfTheCommandLineTool() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		// From ten groups on there is an extra row, and more than 400 need two sets of them.
		for(size in listOf(1, 7, cs - 1, cs, cs + 1, cs * 8, cs * 8 + 1, cs * 8 * 3 + 1234, cs * 8 * 9 + 1, cs * 8 * 400 + 5)) {
			val case = Case(mock, size)
			val link = case.upload(pool)
			assertEquals("a b.bin", link.name)
			val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
			assertEquals("[]", same.getJSONArray("different").toString())
			assertEquals(articles(size), same.getInt("same"))
			assertEquals("""{"0":${articles(size)}}""", same.getJSONObject("attempts").toString())
			case.checkWith(link)
			val check = mock.tell("check" to link.canonical()).getJSONObject("check")
			assertEquals(0, check.getInt("missing"))
			// The same first line as in a journal of the command line tool
			assertTrue(case.journal.readLines()[0].startsWith("{\"dmid\":1,"))
		}
	} }

	@Test(timeout = 30000) fun worksWithOddShapesAndAnyNumberOfConnections() = Mock().use { mock ->
		// No repair data at all, only one article in a group, more repair data than content, and the largest groups there can be
		val shapes = listOf(Shape(1024, 4, 0), Shape(1024, 1, 2), Shape(1032, 3, 64), Shape(1024, 256, 64))
		for(connections in listOf(1, 20)) for(shape in shapes) { // the mock allows 8
			val case = Case(mock, 20_001, shape = shape)
			val link = Pool(mock.server(connections)).use { case.upload(it) }
			val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
			assertEquals("[]", same.getJSONArray("different").toString())
			assertEquals(layout(link).articles, same.getInt("same"))
			case.checkWith(link)
		}
		assertTrue(mock.tell().getInt("peak") <= 8)
	}

	@Test(timeout = 30000) fun theCommandLineToolCanRepairIt() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 20 + 5) // groups of 8, 8 and 5 parts, the last one very short
		val link = case.upload(pool).canonical()
		fun lose(vararg articles: String) = mock.tell("loseOf" to articles.map { listOf(link, it.take(1), it.drop(1).toInt(), 0) })
		fun check() = mock.tell("check" to link).getJSONObject("check")
		lose("d0", "d3", "d7", "d8", "p3", "p5", "d20", "p6", "p7") // three of each group, which is as many as can be
		assertEquals(9, check().getInt("missing"))
		assertEquals(0, check().getInt("lost"))
		val read = File(case.file.path + ".read")
		assertEquals(5, mock.tell("read" to mapOf("link" to link, "to" to read.path)).getInt("repaired"))
		assertArrayEquals(case.data, read.readBytes())
		lose("d1")
		assertTrue(check().getInt("lost") > 0)
	} }

	@Test(timeout = 30000) fun survivesDroppedConnectionsRefusalsAndVanishingArticles() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		mock.tell("trouble" to "mixed")
		val case = Case(mock, cs * 40)
		val link = case.upload(pool)
		// Everything was posted again, under the next number where the first is used up. Nothing is left to repair.
		case.checkWith(link)
		val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
		assertEquals("[]", same.getJSONArray("different").toString())
		assertEquals(articles(cs * 40), same.getInt("same"))
		assertTrue(same.toString(), same.getJSONObject("attempts").getInt("1") >= 4)
	} }

	@Test(timeout = 30000) fun nothingIsStoredTwiceAfterAConnectionBroke() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		mock.tell("trouble" to "drop-after-once")
		val case = Case(mock, cs * 12)
		case.checkWith(case.upload(pool))
		assertEquals(articles(cs * 12), mock.tell().getInt("stored"))
		assertEquals(articles(cs * 12), mock.tell().getInt("POST")) // it looked, instead of sending them again
	} }

	/** Review 6487791504 P1: whoever has the link can post something else in the place of an article. */
	@Test(timeout = 30000) fun onlyItsOwnArticlesCount() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 20)
		FileSource(case.file).use { source ->
			val uploader = Uploader(source, "", case.journal, pool, posting, shape, quick, 64 shl 20); val link = uploader.link
			fun theirs(type: String, index: Int, attempt: Int, hex: String) = mapOf("link" to link.canonical(), "type" to type, "index" to index, "attempt" to attempt, "hex" to hex)
			val other = "00".repeat(cs)
			mock.tell("postMore" to listOf(theirs("d", 0, 0, other), theirs("d", 5, 0, other), theirs("d", 5, 1, "0a"), theirs("p", 2, 0, other)))
			uploader.upload()
			val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
			assertEquals(articles(cs * 20), same.getInt("same"))
			assertEquals(listOf("d0", "d5", "d5", "p2"), same.getJSONArray("different").map { it.toString() }.sorted())
			assertTrue(case.journal.readLines().containsAll(listOf("d 0 1", "d 5 2", "p 2 1")))
		}
	} }

	@Test fun theGroupsStayAsTheyWere() {
		val groups = arrayListOf("alt.binaries.test"); val posting = Posting(groups)
		groups[0] = "a\r\nControl: cancel" // that would be another line of the article
		assertEquals(listOf("alt.binaries.test"), posting.groups)
	}

	/** Review 6487791504 P2: the repair blocks need memory too. */
	@Test fun everythingFitsIntoTheMemory() {
		for(blocks in listOf(0L, 1L, 10L, 33L, 34L, 100L, 10_000L)) for(threads in listOf(1, 4, 12, 54)) for((data, repair) in listOf(1 to 0, 1 to 2, 8 to 3, 50 to 5, 256 to 64, 4 to 64)) {
			val (n, groups) = Sender.shares(blocks, threads, data, repair); val what = "$blocks $threads $data $repair: $n $groups"
			assertTrue(what, n in 1..threads && groups >= 1)
			assertTrue(what, n + groups * repair <= blocks || (n == 1 && groups == 1))
			if(blocks == 10_000L) assertTrue(what, n == threads && groups * (data + repair) >= n) // there is something to do for all of them
		}
		assertEquals(12 to 2, Sender.shares(69, 12, 50, 5)) // an ordinary phone
	}

	/** Review 6487791504 P2 */
	@Test fun aProblemEndsWithWhatItWasAbout() {
		val told = ArrayList<String?>(); val tell = Teller { told.add(it.problem) }
		tell.begin(Phase.SENDING, 0, 10)
		Thread.sleep(3100) // nothing moves for so long that somebody wants to know why
		tell.trouble("the server is gone")
		tell.begin(Phase.CHECKING, 0, 10)
		assertEquals(listOf(null, "the server is gone", null), told)
	}

	@Test(timeout = 60000) fun goesOnAfterTheProcessWasKilled() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 400)
		mock.tell("latency" to 10)
		val process = child("upload", mock.port, case.file, case.journal)
		try {
			while(case.posted() < 60) {
				assertTrue("it ended by itself", process.isAlive)
				Thread.sleep(5)
			}
		} finally { process.destroyForcibly().waitFor() }
		val before = case.posted(); val stored = mock.tell("latency" to 0).getInt("stored"); val all = articles(cs * 400)
		assertTrue("$before of $all", before in 60 until all)
		val first = case.journal.readLines()[0]
		case.journal.appendText("d 1") // it can also be cut off in the middle of a line

		val posts = mock.tell().getInt("POST")
		FileSource(case.file).use { source ->
			val upload = Uploader(source, "another name", case.journal, pool, posting, shape, quick)
			assertTrue(upload.resumed)
			assertFalse(upload.finished)
			upload.upload()
			assertTrue(upload.finished)
			case.checkWith(upload.link)
			assertEquals("made by the child.bin", upload.link.name)
			assertTrue(upload.link.canonical() in first)
			// Only what was on its way when it was killed is sent again.
			assertTrue(mock.tell().getInt("POST") - posts <= all - before)
			assertTrue(stored - before in 0..8)
			assertEquals(all, mock.tell().getInt("stored"))
		}
		// Now it is done, and there is nothing to do any more, whoever asks.
		mock.tell("outage" to 1000)
		FileSource(case.file).use { source ->
			val upload = Uploader(source, "", case.journal, pool, posting, shape, quick); val told = ArrayList<Progress>()
			assertTrue(upload.finished)
			upload.upload { told.add(it) }
			assertEquals(upload.size, told.single().done)
		}
	} }

	@Test(timeout = 30000) fun anAccountThatMayNotPostCanStillRead() = Mock(ByteArray(100_000), """{"cs":8192,"gs":16,"gp":4}""").use { mock ->
		mock.tell("readOnly" to true)
		Pool(mock.server()).use { pool ->
			val case = Case(mock, cs * 20)
			val e = assertThrows(NntpException::class.java) { case.upload(pool) }
			assertEquals(NntpException.Kind.DENIED, e.kind)
			assertTrue(e.message!!, "does not allow this account to post" in e.message!!)
			Reader(mock.link, pool, 1 shl 20).use { assertArrayEquals(ByteArray(100_000), it.read(0, 100_000, 0) { true }) }
			// As soon as it may, the upload goes on.
			mock.tell("readOnly" to false)
			case.checkWith(case.upload(pool))
		}
	}

	@Test(timeout = 30000) fun problemsWithTheLoginEndAnUploadAtOnce() = Mock().use { mock ->
		val case = Case(mock, cs * 20)
		Pool(mock.server(pass = "wrong")).use { pool ->
			assertEquals(NntpException.Kind.AUTH, assertThrows(NntpException::class.java) { case.upload(pool, Times()) }.kind)
		}
		val port = java.net.ServerSocket(0).use { it.localPort } // nothing is there any more
		Pool(Server("127.0.0.1", port, false, "", "", 4)).use { pool ->
			assertEquals(NntpException.Kind.NETWORK, assertThrows(NntpException::class.java) { case.upload(pool, Times()) }.kind)
		}
		Pool(mock.server()).use { case.checkWith(case.upload(it)) }
	}

	@Test(timeout = 30000) fun twoVersionsOfAFileAreNeverMixed() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		fun changed(work: () -> Unit) {
			val e = assertThrows(UploadException::class.java) { work() }
			assertEquals(UploadException.Kind.CHANGED, e.kind)
			assertTrue(e.message!!, "changed" in e.message!! || "shorter" in e.message!!)
		}
		fun stopped(case: Case) { // an upload that did a part of its work
			val stop = AtomicBoolean()
			assertThrows(CancellationException::class.java) { case.upload(pool, wanted = { !stop.get() }) { if(it.done > cs * 3) stop.set(true) } }
			assertTrue(case.posted() > 0)
		}
		val later = Case(mock, cs * 20).also(::stopped)
		later.file.setLastModified(later.file.lastModified() + 5000)
		changed { later.upload(pool) }
		val longer = Case(mock, cs * 20 + 1).also(::stopped)
		longer.file.appendBytes(ByteArray(1))
		changed { longer.upload(pool) }
		// Where nobody knows when it was changed, its content tells.
		val other = Case(mock, cs * 20 + 2).also(::stopped)
		other.data[0]++
		other.file.writeBytes(other.data)
		java.io.RandomAccessFile(other.file, "r").use { f -> changed { Uploader(FileSource(f.channel), "", other.journal, pool, posting) } }
		// Wherever it is different: review 6487791504 P1
		val timeless = Case(mock, cs * 40).also { case ->
			fun again(wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}) = java.io.RandomAccessFile(case.file, "r").use { f ->
				Uploader(FileSource(f.channel), "", case.journal, pool, posting, shape, quick, 64 shl 20).run { upload(wanted, progress); link }
			}
			val stop = AtomicBoolean()
			assertThrows(CancellationException::class.java) { again({ !stop.get() }) { if(it.done > cs * 3) stop.set(true) } }
			fun change() { case.data[cs * 2]++; case.file.writeBytes(case.data) }
			change()
			changed { again() }
			case.journal.delete()
			val once = AtomicBoolean()
			mock.tell("latency" to 5)
			changed { again { if(it.done > cs * 8 && once.compareAndSet(false, true)) change() } }
			mock.tell("latency" to 0)
			case.journal.delete()
			case.checkWith(again())
		}
		assertTrue(timeless.journal.exists())
		// Its journal holds the only copy of a link, so it stays until somebody decides otherwise.
		assertTrue(other.journal.length() > 0)
		other.journal.delete()
		other.checkWith(other.upload(pool))

		// While it is being uploaded
		for(change in listOf<(Case) -> Unit>({ it.file.setLastModified(it.file.lastModified() + 9000) }, { java.io.RandomAccessFile(it.file, "rw").use { f -> f.setLength(cs * 10L) } })) {
			val case = Case(mock, cs * 100 + number.get()); val once = AtomicBoolean()
			mock.tell("latency" to 5)
			changed { case.upload(pool) { if(it.done > cs && once.compareAndSet(false, true)) change(case) } }
			mock.tell("latency" to 0)
		}
	} }

	/** Then the file is as it was, also its time, and the upload can go on. Review 6502566386 P1 */
	@Test(timeout = 60000) fun whatWasReadWhileTheFileWasChangedDoesNotCount() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		// Before the extra rows are made from it, and in the middle of it.
		for(from in listOf(0, cs * 60)) {
			val case = Case(mock, cs * 160 + 1 + from); val time = case.file.lastModified() - 60_000; val once = AtomicBoolean()
			fun write(data: ByteArray) = java.io.RandomAccessFile(case.file, "rw").use { it.write(data) }
			case.file.setLastModified(time)
			mock.tell("latency" to 5)
			val e = assertThrows(UploadException::class.java) { case.upload(pool) { if(it.done >= from && once.compareAndSet(false, true)) write(ByteArray(case.data.size) { 1 }) } }
			assertEquals(UploadException.Kind.CHANGED, e.kind)
			assertTrue("${case.posted()}", case.posted() < 160) // it ends at once
			mock.tell("latency" to 0)
			write(case.data)
			case.file.setLastModified(time)
			val link = case.upload(pool)
			val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
			assertEquals(listOf("[]", layout(link).articles), listOf(same.getJSONArray("different").toString(), same.getInt("same")))
			assertTrue(layout(link).rows > 0)
		}
	} }

	@Test(timeout = 30000) fun saysWhyTheServerCannotBeUsed() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		fun fails(kind: UploadException.Kind, text: String) {
			val e = assertThrows(UploadException::class.java) { Case(mock, cs * 20).upload(pool) }
			assertEquals(kind, e.kind)
			assertTrue(e.message!!, text in e.message!!)
		}
		mock.tell("rewrite" to true)
		fails(UploadException.Kind.UNSUITABLE, "replaced the Message-ID")
		mock.tell("rewrite" to false, "trouble" to "refuse")
		fails(UploadException.Kind.REFUSED, "441 posting failed")
		mock.tell("trouble" to "swallow") // takes everything, and shows nothing of it
		fails(UploadException.Kind.REFUSED, "all 5 Message-IDs")
		mock.tell("trouble" to null)
		val empty = File(mock.dir, "empty").apply { writeBytes(ByteArray(0)) }; val journal = File(mock.dir, "journal")
		assertEquals(UploadException.Kind.EMPTY, assertThrows(UploadException::class.java) { Uploader(FileSource(empty), "", journal, pool, posting) }.kind)
		assertFalse(journal.exists())
	} }

	@Test(timeout = 30000) fun waitsForTheEndOfAnOutage() = Mock().use { mock -> Pool(mock.server(), 2000).use { pool ->
		val case = Case(mock, cs * 200); val once = AtomicBoolean()
		val problems = Collections.synchronizedSet(HashSet<String?>())
		mock.tell("latency" to 3)
		val link = case.upload(pool) {
			problems.add(it.problem)
			if(it.done > cs * 50 && once.compareAndSet(false, true)) thread { mock.tell("outage" to 5000, "latency" to 0) }
		}
		case.checkWith(link)
		assertTrue("$problems", problems.any { it != null && "Cannot reach" in it })
		assertTrue(null in problems)
	} }

	@Test(timeout = 30000) fun aLongPauseIsNotAnOutage() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		mock.tell("trouble" to "drop-after-once")
		val case = Case(mock, cs * 20)
		FileSource(case.file).use { file ->
			// Nothing can be read for longer than an outage may last, and right after that connections break.
			var ready = System.nanoTime()
			val slow = object : Source by file {
				override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int {
					while(System.nanoTime() < ready) Thread.sleep(5)
					return file.read(at, to, offset, count)
				}
			}
			val uploader = Uploader(slow, "", case.journal, pool, posting, shape, Times(retry = 5, visible = listOf(5), outage = 300))
			ready += 600_000_000
			uploader.upload()
			case.checkWith(uploader.link)
		}
	} }

	@Test(timeout = 30000) fun givesUpWhenAnOutageDoesNotEnd() = Mock().use { mock -> Pool(mock.server(), 2000).use { pool ->
		val case = Case(mock, cs * 200); val once = AtomicBoolean()
		mock.tell("latency" to 3)
		val e = assertThrows(NntpException::class.java) {
			case.upload(pool, Times(retry = 5, outage = 1500)) { if(it.done > cs * 20 && once.compareAndSet(false, true)) thread { mock.tell("outage" to 60000) } }
		}
		assertEquals(NntpException.Kind.NETWORK, e.kind)
		assertTrue(case.posted() > 0)
	} }

	@Test(timeout = 30000) fun stopsWhenNobodyWantsItAndGoesOnLater() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 100); val link = HashSet<String>(); val all = articles(cs * 100); var times = 0; var sent = 0
		mock.tell("latency" to 5)
		while(!case.journal.exists() || "finished" !in case.journal.readLines()) {
			val stop = AtomicBoolean(); val before = case.posted()
			try {
				link.add(case.upload(pool, wanted = { !stop.get() }) {
					// Once also when all is sent, and only the check is left. A busy phone may not hear of it before.
					if(case.posted() > before + 40 || (it.phase != Phase.SENDING && sent++ == 0)) stop.set(true)
				}.id)
			} catch(e: CancellationException) { times++ }
			assertTrue("nothing is sent twice, and nothing forgotten", if(before == all) case.posted() == all else case.posted() > before)
		}
		assertTrue("$times", times in 1..5)
		mock.tell("latency" to 0)
		assertEquals(1, link.size)
		assertEquals(articles(cs * 100), mock.tell().getInt("stored"))
		case.checkWith(Link.parse(org.json.JSONObject(case.journal.readLines()[0]).getString("link")))
	} }

	private fun Case.kinds() = journal.readLines().drop(1).map { it[0] }.filter { it in "dpxy" }
	private val Case.rows get() = File(journal.path + ".tmp")

	@Test(timeout = 30000) fun extraRowsComeLastAndGoOnWhereTheyWere() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 8 * 401 + 5); val all = articles(case.data.size); val stop = AtomicBoolean() // two sets with 3 rows each
		mock.tell("slowFrom" to listOf(all - 40, 200))
		assertThrows(CancellationException::class.java) { case.upload(pool, wanted = { !stop.get() }) { if(case.journal.length() > 1000 && 'x' in case.kinds()) stop.set(true) } }
		val before = case.kinds()
		assertTrue("${before.size} of $all", before.size < all)
		// A few articles of the last groups may still have been on their way when the first row began.
		assertTrue("${before.indexOf('x')}", before.indexOf('x') >= 402 * 11 - 7 - 20)
		assertTrue(case.rows.length() > 6 * 11 * cs)
		mock.tell("latency" to 0, "trouble" to null)
		val changed = case.rows.lastModified()
		case.rows.setLastModified(changed - 60_000)
		val posts = mock.tell().getInt("POST")
		val link = FileSource(case.file).use { file ->
			val uploader = Uploader(file, "", case.journal, pool, posting, case.shape, quick, 64 shl 20)
			uploader.upload { p -> assertTrue(p.phase != Phase.PREPARING); if(case.rows.exists()) assertTrue("they are not calculated again", case.rows.lastModified() < changed) }
			uploader.link
		}
		assertTrue(mock.tell().getInt("POST") - posts <= all - before.size)
		assertFalse(case.rows.exists())
		val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
		assertEquals(listOf("[]", all), listOf(same.getJSONArray("different").toString(), same.getInt("same")))
	} }

	/** The app was updated while an upload was paused. Its journal says nothing about extra rows. */
	@Test(timeout = 30000) fun anUploadFromBeforeThereWereExtraRowsGetsThemToo() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 8 * 20); val link = case.upload(pool); val lines = case.journal.readLines()
		assertTrue(lines[0], "\"rows\":1" in lines[0])
		// Everything but the extra row is there already, and reading the file takes some time.
		case.journal.writeText((listOf(lines[0].replace(Regex(",\"rows\":1|\"rows\":1,"), "")) + lines.filter { it[0] in "dp" }).joinToString("") { it + "\n" })
		File(case.rows.path).writeText("something else")
		val told = ArrayList<Progress>()
		assertEquals(20 * 11 + 3, mock.tell("loseOf" to (0..7).map { listOf(link.canonical(), "x", it, 0) }).getInt("stored"))
		FileSource(case.file).use { file ->
			val slow = object : Source by file {
				override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int = file.read(at, to, offset, count).also { Thread.sleep(20) }
			}
			Uploader(slow, "", case.journal, pool, posting, case.shape, quick, 1L).upload { told.add(it) }
		}
		val same = mock.tell("compare" to mapOf("link" to link.canonical(), "file" to case.file.path)).getJSONObject("compare")
		assertEquals(listOf("[]", 20 * 11 + 11), listOf(same.getJSONArray("different").toString(), same.getInt("same")))
		// While there is nothing to send yet, it says how far that is.
		val calculating = told.filter { it.phase == Phase.PREPARING }.map { it.done.toDouble() / it.total }
		assertTrue("$calculating", calculating.size > 5 && calculating == calculating.sorted() && calculating.first() < .3 && calculating.last() in .7..1.0)
		val phases = told.map { it.phase }.zipWithNext().filter { (a, b) -> a != b }
		assertTrue("$phases", phases.last() == Pair(Phase.SENDING, Phase.CHECKING) && Pair(Phase.PREPARING, Phase.SENDING) in phases)

		// The journal says how many there are to be: none, or more than usual.
		for((rows, more) in listOf(0 to 0, 2 to 11)) {
			val other = Case(mock, cs * 8 * 10 + rows); other.upload(pool); val journal = other.journal.readLines()
			other.journal.writeText(journal[0].replace("\"rows\":1", "\"rows\":$rows") + "\n")
			val stored = mock.tell().getInt("stored"); other.upload(pool)
			assertEquals(more, mock.tell().getInt("stored") - stored)
		}
	} }

	@Test(timeout = 30000) fun tellsHowFarItIs() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 60 + 5); val told = ArrayList<Progress>(); val busy = AtomicBoolean()
		mock.tell("latency" to 20)
		val link = case.upload(pool) {
			assertTrue("two at once", busy.compareAndSet(false, true))
			told.add(it)
			busy.set(false)
		}
		val size = layout(link).run { (0 until articles).sumOf { articleLength(it).toLong() } }
		assertTrue(told.all { it.total == size && it.done in 0..size && it.problem == null })
		val (sending, checking) = told.partition { it.phase == Phase.SENDING }
		assertEquals(told, sending + checking)
		for(part in listOf(sending, checking)) {
			assertEquals(0L, part.first().done)
			assertEquals(size, part.last().done)
			assertEquals(part.map { it.done }.sorted(), part.map { it.done })
		}
		assertTrue("${sending.size}", sending.size in 4..60)
	} }

	@Test(timeout = 30000) fun nothingIsMistakenForAJournal() = Mock().use { mock -> Pool(mock.server()).use { pool ->
		val case = Case(mock, cs * 3)
		// The power can fail while it is being made. Then nothing was posted yet.
		for(begun in listOf("", "{\"dm", "{\"dmid\":1,\"link\":\"magnet:?xt=", "\u0000\u0000\u0000")) {
			case.journal.writeText(begun)
			assertNotNull(case.upload(pool))
			assertTrue("finished" in case.journal.readLines())
		}
		for(other in listOf("Dear diary", "{}\n", "{\"dmid\":2,\"link\":\"\"}\n", "text\nmore", "{\"dmid\":1,\"kind\":\"download\"}\n")) {
			case.journal.writeText(other)
			assertThrows(other, IOException::class.java) { case.upload(pool) }
			assertEquals(other, case.journal.readText())
		}
		case.journal.writeText("{\"dmid\":1,\"link\":\"nonsense\",\"size\":${cs * 3},\"mtimeMs\":0}\n")
		assertTrue("damaged" in assertThrows(IOException::class.java) { case.upload(pool) }.message!!)
	} }
}
