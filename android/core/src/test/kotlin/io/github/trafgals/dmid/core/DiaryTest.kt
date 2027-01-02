package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What was watched, and what the devices of one person tell each other. */
class DiaryTest {
	private val vectors = JSONObject(File("../../test/fixtures/dmid-vectors.json").readText())
	private val own = vectors.getJSONObject("note")
	private val quick = Times(retry = 10, visible = listOf(5, 20, 100), outage = 2000)
	private fun hash(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }
	private fun film(n: Int) = Link(ByteArray(32) { n.toByte() }, 5000, 1024, 2, 2, "film $n.mp4")
	private fun Diary.Way.sync(d: Diary) = d.sync(this)
	private fun way(pool: Pool, post: Boolean = true) = Diary.Way(pool, if(post) "a <a@b.invalid>" else null, quick)

	@Test fun notesAreTheSameAsInTheCommandLineTool() {
		val link = SyncLink.parse(own.getString("link")); val number = own.getInt("number"); val sealer = Sealer(link)
		assertEquals(own.getString("link"), link.canonical())
		assertEquals(listOf("alt.binaries.test", "alt.binaries.misc"), link.groups)
		for((attempt, id) in own.getJSONArray("messageIds").withIndex()) assertEquals(id, sealer.messageId('n', number, attempt))
		val start = own.getString("plainStart").chunked(2).map { it.toInt(16).toByte() }.toByteArray(); val plain = start.copyOf(own.getInt("plainLength"))
		assertEquals(own.getString("sealedSha256"), hash(sealer.seal('n', number, plain)))
		val note = Note.parse(plain, number)!!; val expected = own.getJSONArray("entries")
		assertEquals(expected.length(), note.entries.size)
		for((i, e) in note.entries.withIndex()) {
			val o = expected.getJSONObject(i)
			assertEquals(o.getString("id"), e.id)
			if(e.link != null) assertEquals(e.id, e.link!!.short)
			assertEquals(o.optString("link").ifEmpty { null }, e.link?.canonical())
			assertEquals(listOf(o.getLong("time"), o.optLong("at"), o.optLong("duration"), o.optString("title")), listOf(e.time, e.at, e.duration, e.title))
		}
		// There and back
		val again = Note.parse(note.format(), number)!!
		assertEquals(0, note.format().size % 8192)
		assertTrue(note.entries.zip(again.entries).all { (a, b) -> a.same(b) })
	}

	@Test fun linksBetweenDevicesAreToldApart() {
		val text = own.getString("link")
		assertTrue(SyncLink.isOne(text))
		for(other in listOf(vectors.getString("link"), vectors.getJSONObject("library").getString("link"))) {
			assertFalse(SyncLink.isOne(other))
			assertThrows(LinkException::class.java) { SyncLink.parse(other) }
		}
		assertThrows(LinkException::class.java) { Link.parseAny(text) }.let { assertTrue(it.message!!, "your own devices" in it.message!!) }
		assertThrows(LinkException::class.java) { Link.parse(text) }
		assertEquals(text, Link.find("This one: $text."))
		assertEquals(0, SyncLink.parse(text.replace("&n=5", "")).note)
		for(bad in listOf(text.replace("ng=", "ng=,"), text.replace(",alt", ",al t"), text.replace("n=5", "n=16777216"), text.replace("n=5", "n=05"), text.replace(Regex("&ng=[^&]*"), ""),
			text.replace(Regex("ng=[^&]*"), "ng=" + List(6) { "a.b" }.joinToString(",")), text.replace("v=1", "v=2"), text.replace(Regex("sync:..."), "sync:"),
			text.replace(",alt", ",,alt"), "$text&n=6", "$text&ng=a.b")) assertThrows(bad, LinkException::class.java) { SyncLink.parse(bad) }
		assertNotNull(SyncLink.create(listOf("alt.binaries.test")).canonical().let(SyncLink::parse))
		// cubic review 5057682344: a plus sign in a link can stand for a space.
		val plus = SyncLink.create(listOf("alt.binaries.c++", "a.b")).canonical()
		assertTrue(plus, "ng=alt.binaries.c%2B%2B,a.b&" in plus)
		assertEquals(listOf("alt.binaries.c++", "a.b"), SyncLink.parse(plus).groups)
		// 5057682296: other links have no such fields, and what they do not know they ignore.
		assertNotNull(Link.parse(vectors.getString("link") + "&n=1&n=2&ng=a&ng=b"))
	}

	@Test(timeout = 20000) fun oddNotesDoNoHarm() {
		fun note(text: String): Note? {
			val zipped = java.io.ByteArrayOutputStream().also { out -> java.util.zip.GZIPOutputStream(out).use { it.write(text.toByteArray()) } }.toByteArray()
			return Note.parse(java.nio.ByteBuffer.allocate(4 + zipped.size).putInt(zipped.size).put(zipped).array())
		}
		for(bad in listOf("", "5", "[]", "{}", "{\"entries\":5}", "{\"entries\":".repeat(20000))) assertNull(bad.take(30), note(bad))
		for(plain in listOf(ByteArray(0), ByteArray(4), ByteArray(8192), ByteArray(8192) { -1 }, ByteArray(300_000))) assertNull(Note.parse(plain))
		assertNull("too much text", note("{\"entries\":[],\"a\":\"" + "x".repeat(5 shl 20) + "\"}"))
		// cubic reviews 5058775935 and 5059592315: what could be read may still nest too deeply to be written again. The JSON of
		// this computer gives up long before, but that of Android 14 could read 8,000 levels, and not write them.
		for(n in 0..12) (50 shl n).let { levels ->
			val read = note("{\"entries\":[{\"id\":\"0123456789abcdef\",\"time\":5}],\"later\":" + "{\"a\":".repeat(levels) + "1" + "}".repeat(levels + 1))
			if(levels <= 400) assertNotNull("$levels levels", read)
			if(read != null) assertEquals(Pair(1, read.more.toString()), Note.parse(read.format())!!.let { Pair(it.entries.size, it.more.toString()) })
		}
		val good = film(1).canonical()
		fun one(what: String) = note("{\"entries\":[$what]}")!!.entries.singleOrNull()
		for(bad in listOf("5", "null", "{}", "{\"time\":5}", "{\"link\":\"$good\"}", "{\"time\":-1,\"link\":\"$good\"}", "{\"time\":1.5,\"link\":\"$good\"}", "{\"time\":5,\"link\":5}", "{\"time\":5,\"id\":\"xyz\"}")) assertNull(bad, one(bad))
		assertEquals(listOf(0L, 0L, false, null, null), one("{\"time\":5,\"link\":\"$good\",\"at\":-5,\"duration\":\"7\",\"done\":1,\"from\":\"..\",\"cover\":\"x\"}")!!.run { listOf(at, duration, done, from, cover) })
		assertEquals("film 1.mp4", one("{\"time\":5,\"link\":\"$good\",\"title\":\" \\u202e \"}")!!.title)
		assertEquals("cubic review 5057883449", "Library", one("{\"time\":5,\"link\":\"${LibraryLink(ByteArray(32), "").canonical()}\"}")!!.title)
		// cubic review 5057883472: what one device says besides that goes into all later notes of all devices.
		val move = SyncLink.create(listOf("a.b")).canonical(); val chars = java.util.Random(1).let { r -> String(CharArray(400_000) { 'a' + r.nextInt(26) }) }
		val huge = note("{\"entries\":[],\"move\":\"$move\",\"later\":\"$chars\"}")!!
		assertEquals(move, huge.move!!.canonical())
		assertEquals(8192, huge.format().size)
		assertEquals(0, note("{\"entries\":[],\"move\":\"$chars\"}")!!.more.length())
		assertEquals(5, note("{\"entries\":[],\"later\":5}")!!.more.getInt("later"))
		// A field of a later version stays, but not if it is huge.
		assertEquals(3, one("{\"time\":5,\"link\":\"$good\",\"rating\":3}")!!.write().getInt("rating"))
		assertEquals("cubic review 5057682252", "seen", one("{\"time\":5,\"id\":\"0123456789abcdef\",\"why\":\"seen\"}")!!.write().getString("why"))
		assertFalse(one("{\"time\":5,\"link\":\"$good\",\"rating\":\"" + "x".repeat(2000) + "\"}")!!.write().has("rating"))
	}

	@Test fun whatIsWatchedIsRemembered() {
		var now = 1000L; val changes = AtomicInteger()
		val d = Diary(null, { now }) { changes.incrementAndGet() }; val a = Opened(film(1), "One", from = "0123456789abcdef")
		assertNull("hardly begun", d.watched(a, 5.0, 600.0))
		assertNull("too short to go on in the middle of it", d.watched(a, 30.0, 50.0))
		assertEquals(120L, d.watched(a, 120.7, 600.2)!!.at)
		assertEquals("not for every second", 120L, d.watched(a, 123.0, 600.2)!!.at)
		assertEquals(1, changes.get())
		assertEquals(listOf(600L, "One", "0123456789abcdef"), d.get(film(1).short)!!.run { listOf(duration, title, from) })
		assertEquals(.2f, d.get(film(1).short)!!.share, .01f)
		now = 900 // the clock was put back
		assertEquals(1001L, d.watched(a, 200.0, 600.0)!!.time)
		assertTrue(d.watched(a, 590.0, 600.0)!!.run { done && at == 0L })
		assertTrue("begun again, but not far", d.watched(a, 10.0, 600.0)!!.done)
		// cubic review 5057883453: a player that has just begun does not know how long the film is.
		d.watched(a, 300.0, 600.0)
		for((at, duration) in listOf(0.0 to 0.0, 5.0 to -1.0, 5.0 to Double.NaN, Double.NaN to 600.0)) assertEquals(listOf(300L, 600L), d.watched(a, at, duration)!!.run { listOf(this.at, this.duration) })
		d.watched(a, 595.0, 600.0)
		assertFalse(d.watched(a, 100.0, 600.0)!!.done)
		assertTrue("a short one that was watched to the end is known if it was known before", d.watched(Opened(film(1)), 49.0, 50.0)!!.done)
		d.upNext(Opened(film(2), "Two"))
		assertEquals(listOf(0L, false), d.get(film(2).short)!!.run { listOf(at, done) })
		d.opened(Opened(LibraryLink(ByteArray(32), "Lib"), "The library"))
		assertEquals(3, d.list().size)
		d.remove(film(2).short)
		assertNull(d.get(film(2).short))
		assertEquals(2, d.list().size)
		// All of it is there after a restart, also what was taken out.
		val again = Diary(d.toString(), { now })
		assertEquals(d.toString(), again.toString())
		assertEquals(3, JSONObject(again.toString()).getJSONArray("entries").length())
		now += 200 * 86400L
		assertEquals(2, JSONObject(again.toString()).getJSONArray("entries").length())
		for(bad in listOf("", "x", "{\"entries\":5,\"link\":5,\"left\":7}")) assertEquals(0, Diary(bad).list().size)
	}

	@Test fun somethingIsSentToTheTv() {
		var now = 1000L; val d = Diary(null, { now }); val a = Opened(film(1), "One", from = "0123456789abcdef"); val id = film(1).short
		d.watched(a, 100.0, 600.0)
		now = 2000
		d.send(Opened(film(1)))
		assertEquals(listOf(2000L, 2000L, 100L, "One", "0123456789abcdef"), d.get(id)!!.run { listOf(sent, time, at, title, from) })
		assertEquals(2000L, Diary(d.toString(), { now }).get(id)!!.sent)
		assertEquals("going on with it here does not take it back", 2000L, d.watched(a, 200.0, 600.0)!!.sent)
		assertEquals("nobody waits for what was watched to the end", 0L, d.watched(a, 599.0, 600.0)!!.sent)
		d.send(Opened(LibraryLink(ByteArray(32), "Lib"), "The library"))
		assertEquals(2000L, d.get(LibraryLink(ByteArray(32), "").short)!!.sent)
		// cubic reviews 5120623638 and 5120623640: what was seen already is there to be watched again, until it was.
		d.send(a)
		assertEquals(listOf(2000L, false), d.get(id)!!.run { listOf(sent, done) })
		val both = Diary("{\"entries\":[{\"time\":5,\"link\":\"${film(1).canonical()}\",\"sent\":5,\"done\":true}]}", { now })
		assertEquals("its first seconds change nothing", 5L, both.watched(a, 3.0, 600.0)!!.sent)
		assertEquals(0L, both.watched(a, 599.0, 600.0)!!.sent)
		// cubic review 5120623633: it stays in sight, however much is newer.
		// cubic review 5120769271: what was sent last comes first, also if somebody went on with the other.
		d.send(Opened(film(15)))
		now++
		d.send(a)
		now++
		d.watched(Opened(film(15)), 100.0, 600.0)
		assertEquals(listOf(id, film(15).short), d.begun(12).map { it.id })
		d.remove(film(15).short)
		for(n in 2..14) { now++; d.watched(Opened(film(n), "$n"), 100.0, 600.0) }
		assertEquals(listOf(id) + (14 downTo 4).map { film(it).short }, d.begun(12).map { it.id })
		for(odd in listOf("-1", "1.5", "\"5\"", "null", "true", "1e12")) assertEquals(odd, 0L, Entry.parse(JSONObject("{\"time\":5,\"link\":\"${film(1).canonical()}\",\"sent\":$odd}"))!!.sent)
	}

	@Test fun whatIsSentIsPostedAtOnce() = Mock().use<Mock, Unit> { mock ->
		val line = Line(100) { mock.server() }; val link = SyncLink.create(listOf("alt.binaries.test")); fun stored() = mock.tell().getInt("stored")
		Keeper(File(mock.dir, "diary.json"), line, quiet = 60_000, apart = 60_000).use { keeper ->
			fun fails(what: Opened) = assertThrows(IOException::class.java) { keeper.send(what) }.message!!
			assertTrue("not connected" in fails(Opened(film(1))))
			keeper.connect(link)
			assertTrue("no link" in fails(Opened(film(1).part(5, 10, "a.mp4"))))
			assertEquals("nothing stays behind that would be sent much later", 0, keeper.diary.list().size)
			for(n in 1..2) {
				keeper.send(Opened(film(n), "Film $n"))
				assertEquals(n, stored())
			}
			assertFalse(keeper.due)
			val tv = Diary().also { it.connect(link) }
			Pool(mock.server(1)).use { tv.sync(way(it, false)) }
			assertTrue((1..2).all { tv.get(film(it).short)!!.sent > 0 })
			// Whoever may not post hears that every time, and not that it was sent.
			mock.tell("readOnly" to true)
			for(n in 1..2) fails(Opened(film(3), "Film 3"))
			assertNotNull(keeper.problem)
			mock.tell("readOnly" to false)
			keeper.send(Opened(film(3), "Film 3"))
			assertNull(keeper.problem)
			assertEquals(3, stored())
		}
		// cubic review 5120623616: disconnected while it is being sent
		var keeper: Keeper? = null
		Keeper(File(mock.dir, "left.json"), Line(100) { keeper!!.connect(null); mock.server() }).use {
			keeper = it
			it.connect(link)
			assertTrue("not connected" in assertThrows(IOException::class.java) { it.send(Opened(film(1))) }.message!!)
		}
		Keeper(File(mock.dir, "none.json"), Line(100) { null }).use { it.connect(link); assertThrows(IOException::class.java) { it.send(Opened(film(1))) } }
	}

	@Test fun nobodyGoesOnInTheMiddleOfASong() {
		val d = Diary(null, { 1000L }); fun sound(n: Int) = Opened(Link(ByteArray(32) { n.toByte() }, 5, 1024, 1, 1, "$n.mp3"))
		assertNull(d.watched(sound(1), 200.0, 599.0))
		assertNull(d.watched(sound(1), 598.0, 599.0))
		d.recall(listOf(Triple(sound(2), 100.0, 300.0)))
		assertEquals(listOf<Entry>(), d.list())
		assertEquals("but of a book that is read to them", 200L, d.watched(sound(1), 200.0, 600.0)!!.at)
	}

	@Test fun whatAnEarlierVersionHasRememberedIsTakenOver() {
		val d = Diary(null, { 5000L }); val library = LibraryLink(ByteArray(32), "Lib")
		d.watched(Opened(film(1), "Known"), 300.0, 600.0)
		d.recall(listOf(Triple(Opened(film(1), "Old"), 100.0, 600.0), Triple(Opened(library, "The library"), 0.0, 0.0), Triple(Opened(film(2), "Two"), 100.0, 600.0),
			Triple(Opened(film(3), "Seen"), 599.0, 600.0), Triple(Opened(film(4), "Hardly begun"), 3.0, 600.0), Triple(Opened(film(5), "Nobody knows how long"), 0.0, 0.0),
			// cubic review 5058286414: earlier versions went back to the start at the end.
			Triple(Opened(film(6), "At its start again"), 0.0, 600.0)))
		assertEquals("the latest first", listOf("Known", "The library", "Two", "Seen", "At its start again"), d.list().map { it.title })
		assertEquals(listOf(300L, 0L, 100L, 0L, 0L), d.list().map { it.at })
		assertEquals(listOf(false, false, false, true, true), d.list().map { it.done })
	}

	@Test fun devicesKnowTheSameInTheEnd() = Mock().use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			val link = SyncLink.create(listOf("alt.binaries.test")); val way = way(pool); var now = 5000L
			val a = Diary(null, { now }); val b = Diary(null, { now })
			assertEquals(0, a.sync(way).posted) // they are not connected
			a.connect(link)
			assertEquals("nothing to say", 0, a.sync(way).posted)
			a.watched(Opened(film(1), "One"), 100.0, 600.0)
			assertEquals(1, a.sync(way).posted)
			b.meet(SyncLink.parse(a.invitation!!.canonical()), way)
			assertEquals(100L, b.get(film(1).short)!!.at)
			now += 10
			b.watched(Opened(film(1), "One"), 300.0, 600.0)
			b.watched(Opened(film(2), "Two"), 100.0, 600.0)
			assertEquals(1, b.sync(way).posted)
			// Only reads. That is all an account needs that may not post.
			assertTrue(a.sync(way(pool, false)).changed)
			assertEquals(listOf(300L, 100L), listOf(1, 2).map { a.get(film(it).short)!!.at })
			assertEquals("nobody has anything to add", listOf(0, 0), listOf(a, b).map { it.sync(way).posted })
			now += 10
			a.remove(film(2).short)
			a.sync(way)
			b.sync(way)
			assertNull(b.get(film(2).short))

			// Both at the same time: nothing is lost, whoever is quicker.
			now += 10
			val ready = CountDownLatch(2)
			listOf(a, b).mapIndexed { i, d -> thread {
				d.watched(Opened(film(10 + i)), 100.0, 600.0)
				ready.countDown()
				ready.await()
				d.sync(way)
			} }.forEach { it.join() }
			for(d in listOf(a, b, a)) d.sync(way)
			for(d in listOf(a, b)) assertEquals("$d", listOf(100L, 100L), listOf(10, 11).map { d.get(film(it).short)?.at })
			assertEquals(a.list().map { it.id }, b.list().map { it.id })
			// Another one comes much later, and only knows the first note. There are no gaps between them.
			mock.tell("note" to mapOf("link" to link.canonical(), "entries" to JSONArray().put(JSONObject().put("link", film(3).canonical()).put("title", "Three").put("time", 9000)), "number" to (4..300).toList()))
			val c = Diary()
			c.connect(link)
			c.sync(way(pool, false))
			assertEquals("Three", c.get(film(3).short)!!.title)
		}
	}

	@Test fun itUnderstandsTheOtherApps() = Mock().use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			val link = SyncLink.create(listOf("alt.binaries.test")); val way = way(pool); val d = Diary()
			d.connect(link)
			d.watched(Opened(film(1), "Björk\u2019s \"reef\" \u2028"), 100.0, 600.0)
			d.sync(way)
			val other = mock.tell("device" to mapOf("meet" to d.invitation!!.canonical(), "watched" to listOf(listOf(film(2).canonical(), 250, 900))))
			val seen = JSONObject(other.getString("saved")).getJSONArray("entries").let { a -> List(a.length()) { a.getJSONObject(it) } }
			assertEquals(setOf("Björk\u2019s \"reef\"", "Seen elsewhere"), seen.map { it.getString("title") }.toSet())
			assertTrue(d.sync(way).changed)
			assertEquals(listOf(250L, 900L), d.get(film(2).short)!!.run { listOf(at, duration) })

			// It has a connection of its own, and reads the code of this one. This one has to go there.
			val saved = JSONObject(mock.tell("device" to mapOf("meet" to SyncLink.create(listOf("alt.binaries.test")).canonical(), "watched" to listOf(listOf(film(3).canonical(), 50, 900)))).getString("saved"))
			val theirs = SyncLink.parse(saved.getString("link"))
			mock.tell("device" to mapOf("saved" to saved.toString(), "meet" to d.invitation!!.canonical()))
			d.sync(way)
			assertTrue(theirs.same(d.link))
			assertEquals(50L, d.get(film(3).short)!!.at)
			// And the other way round
			val e = Diary()
			e.connect(SyncLink.create(listOf("alt.binaries.test")))
			e.watched(Opened(film(4)), 70.0, 900.0)
			val before = e.link!!
			d.meet(e.invitation!!, way)
			assertTrue("the one that reads stays", theirs.same(d.link))
			e.sync(way)
			assertTrue(theirs.same(e.link) && !before.same(e.link))
			d.sync(way)
			assertEquals(70L, d.get(film(4).short)!!.at)
			// Not back again, or they would never stop.
			mock.tell("note" to mapOf("link" to theirs.canonical(), "entries" to JSONArray(), "more" to mapOf("move" to before.canonical()), "number" to 90))
			e.sync(way)
			assertTrue(theirs.same(e.link))
			assertThrows(IOException::class.java) { d.meet(SyncLink.create(listOf("a.b")), way(pool, false)) }
		}
	}

	/** cubic review 5057682213: others tell it to come while it posts something itself. */
	@Test(timeout = 60000) fun nobodyStaysBehindWhenTheDevicesMove() = Mock().use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			val way = way(pool); val here = Diary(); val old = SyncLink.create(listOf("a.b")); val new = SyncLink.create(listOf("c.d"))
			here.connect(old)
			here.watched(Opened(film(30), "Film"), 100.0, 1000.0)
			mock.tell("rivalNote" to mapOf("link" to old.canonical(), "entries" to JSONArray(), "more" to mapOf("move" to new.canonical()), "number" to 0, "attempts" to 5))
			here.sync(way)
			here.sync(way)
			assertTrue(here.link!!.same(new))
			val there = Diary()
			there.connect(new)
			there.sync(way)
			assertEquals(100L, there.get(film(30).short)?.at)

			// The other way round: what tells the others to come is not lost behind a note that says nothing of it.
			val last = SyncLink.create(listOf("e.f")); val third = Diary()
			third.connect(last)
			mock.tell("rivalNote" to mapOf("link" to last.canonical(), "entries" to JSONArray(), "number" to 0))
			there.meet(SyncLink.parse(last.canonical()), way)
			third.sync(way)
			assertTrue(third.link!!.same(new))
		}
	}

	@Test fun aServerProblemIsNotAnEmptyDiary() = Mock().use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			val d = Diary()
			d.connect(SyncLink.create(listOf("alt.binaries.test")))
			d.watched(Opened(film(1)), 100.0, 600.0)
			mock.tell("refuse" to "400 out of order")
			assertThrows(NntpException::class.java) { d.sync(way(pool)) }
			mock.tell("refuse" to null, "readOnly" to true)
			assertEquals(NntpException.Kind.DENIED, assertThrows(NntpException::class.java) { d.sync(way(pool)) }.kind)
		}
	}

	/** cubic review 5057883406: if not all of it has room in a note, there was another one every time, until no number was left. */
	@Test(timeout = 60000) fun whatHasNoRoomDoesNotKeepTheDevicesBusy() = Mock().use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			val r = java.util.Random(5); fun noise() = String(CharArray(490) { (0x4e00 + r.nextInt(20000)).toChar() })
			val link = SyncLink.create(listOf("a.b")); val way = way(pool); val a = Diary(null, { 5000L }); val b = Diary(null, { 5000L })
			for(d in listOf(a, b)) d.connect(link)
			val films = List(500) { Link(ByteArray(32).also(r::nextBytes), 5000, 1024, 2, 2, "$it.mp4") }
			for((i, film) in films.withIndex()) (if(i % 2 == 0) a else b).upNext(Opened(film, noise()))
			assertEquals(1, a.sync(way).posted)
			assertEquals(1, b.sync(way).posted)
			a.sync(way)
			for(d in listOf(a, b, a, b)) assertEquals(0, d.sync(way).posted)
			val told = Diary().also { it.connect(link); it.sync(way(pool, false)) }.list().size
			assertTrue("$told", told in 50..499)
			assertTrue("each still knows its own", films.withIndex().all { (i, film) -> (if(i % 2 == 0) a else b).get(film.short) != null })
		}
	}

	private fun until(what: String, ms: Long = 5000, test: () -> Boolean) {
		val end = now() + ms
		while(!test()) {
			assertTrue(what, now() < end)
			Thread.sleep(10)
		}
	}

	@Test fun itIsKeptAndToldWhenSomebodyStops() = Mock().use<Mock, Unit> { mock ->
		val file = File(mock.dir, "diary.json"); val line = Line(100) { mock.server() }
		fun stored() = mock.tell().getInt("stored")
		val keeper = Keeper(file, line, quiet = 200, apart = 400); val link = SyncLink.create(listOf("alt.binaries.test")); val film = Opened(film(1), "One")
		keeper.watched(film, 100.0, 600.0, true)
		assertFalse("nobody to tell", keeper.due)
		keeper.connect(link)
		keeper.sync()
		assertEquals(1, stored())
		assertFalse(keeper.due)
		keeper.watched(film, 200.0, 600.0, false)
		assertTrue(keeper.due)
		Thread.sleep(500)
		assertEquals("not while they watch", 1, stored())
		keeper.watched(film, 210.0, 600.0, true)
		keeper.watched(film, 211.0, 600.0, false) // they go on at once
		Thread.sleep(500)
		assertEquals(1, stored())
		keeper.watched(film, 300.0, 600.0, true)
		until("a note") { stored() == 2 && !keeper.due }
		assertNull(keeper.problem)
		// Another device
		val other = Diary()
		Pool(mock.server(1)).use { pool ->
			other.connect(link)
			other.watched(Opened(film(2)), 90.0, 600.0)
			other.sync(way(pool))
		}
		assertEquals(0, keeper.heard)
		keeper.again()
		keeper.look()
		until("news") { keeper.heard == 1 }
		assertEquals(90L, keeper.diary.get(film(2).short)!!.at)
		// The account may not post. It can still read, and says so once.
		mock.tell("readOnly" to true)
		keeper.remove(film(2).short)
		until("a problem") { keeper.problem != null }
		assertFalse("trying again and again does not help", keeper.due)
		keeper.sync()
		assertNotNull(keeper.problem)
		keeper.close()
		val again = Keeper(file, line)
		assertEquals(keeper.diary.toString(), again.diary.toString())
		again.close()
		file.writeText("{ broken")
		Keeper(file, line).use { assertEquals(0, it.diary.list().size) }
	}

	@Test(timeout = 60000) fun aSlowServerDoesNotKeepItFromBeingWrittenDown() = Mock().use<Mock, Unit> { mock ->
		val file = File(mock.dir, "diary.json"); val line = Line(100) { mock.server() }; val link = SyncLink.create(listOf("alt.binaries.test"))
		fun written(title: String) = file.exists() && title in file.readText()
		val keeper = Keeper(file, line, quiet = 1, apart = 1)
		keeper.connect(link)
		// cubic review 5057883429: a stalled server must not keep what was watched from being saved.
		mock.tell("latency" to 3000)
		keeper.watched(Opened(film(1), "One"), 100.0, 600.0, true)
		Thread.sleep(300) // it is asking the server
		keeper.watched(Opened(film(2), "Two"), 100.0, 600.0, false)
		until("it is written down", 2000) { written("Two") }
		mock.tell("latency" to 0)
		keeper.watched(Opened(film(2), "Two"), 200.0, 600.0, true)
		until("the others know", 20_000) { !keeper.due }
		// 5058286321: what an earlier version knew is there when this returns, because nobody asks for it again.
		keeper.recall(listOf(Triple(Opened(film(3), "Three"), 100.0, 600.0)))
		assertTrue(written("Three"))
		// 5057883399: whoever closes it while something is on its way to the others does not lose it.
		until("the others know") { !keeper.due }
		val slow = Keeper(File(mock.dir, "other.json"), line, quiet = 60_000)
		slow.connect(link)
		slow.watched(Opened(film(4), "Four"), 100.0, 600.0, true)
		slow.close()
		assertFalse(slow.due)
		keeper.sync()
		assertEquals(100L, keeper.diary.get(film(4).short)?.at)
		// Not for good, if the server says nothing.
		mock.tell("latency" to 30000)
		keeper.watched(Opened(film(5), "Five"), 100.0, 600.0, true)
		val begun = now()
		keeper.close()
		assertTrue("${now() - begun}", now() - begun < 12000)
		assertTrue(written("Five"))
	}
}
