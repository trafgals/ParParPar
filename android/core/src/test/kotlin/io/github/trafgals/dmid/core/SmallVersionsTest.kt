package io.github.trafgals.dmid.core

import java.io.File
import java.util.Random
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What is uploaded here has to be found by the command line tool, and the other way round. */
class SmallVersionsTest {
	private val quick = Times(retry = 5, visible = listOf(5, 10), outage = 10000)
	private val posting = Posting(listOf("alt.binaries.test"), "a@b.invalid")

	private inner class Case(val mock: Mock) {
		val folder = File(mock.dir, "small"); val open = ArrayList<Source>()
		// The list may well be there before the original.
		val link = Link.create(1_000_000, "My film (1).final.mkv")
		val original = source(File(mock.dir, "original").apply { writeBytes(ByteArray(1_000_000)) })
		fun source(file: File): Source = FileSource(file).also { open.add(it) }
		fun file(name: String, size: Int) = File(mock.dir, name).apply { if(!exists()) writeBytes(ByteArray(size).also { Random(size.toLong()).nextBytes(it) }) }
		fun video(size: Int, bytes: Int = 200_000 + size) = Video(size * 16 / 9, size, 10.0, source(file("$size.mp4", bytes)))
		val sizes = List(300) { 100 + it }
		fun stills() = Pictured(10, 240, 136, sizes, source(file("stills.jpgs", sizes.sum())))
		fun make(pool: Pool, videos: List<Video>, stills: Pictured? = null) =
			SmallVersions(link, Video(3840, 2160, 9.7, original), videos, stills, folder, pool, posting, quick)
		fun lists() = mock.tell("versions" to link.canonical()).optJSONObject("versions")
	}
	/** cubic review 5057883469: a player has to know that there is more to hear in the original. */
	@Test(timeout = 30000) fun theListSaysWhichSoundTracksTheOriginalHas() = with { case, pool, _ ->
		val sounds = listOf(Spoken("en", ""), Spoken("de", "With comments")); val small = case.video(480)
		// This has been kept between two starts of the app.
		val folder = File(case.folder, "made").apply { mkdirs() }
		File(folder, "480.mp4").writeText("something")
		Made(3840, 2160, 9.7, listOf(Made.Clip("480.mp4", 853, 480, 10.0)), null, sounds).keep(folder)
		val made = Made.kept(folder)!!
		// cubic review 5058775981: an earlier version of the app did not know that.
		val list = File(folder, Made.LIST); val said = list.readText()
		list.writeText(JSONObject(said).apply { remove("sounds") }.toString())
		assertNull(Made.kept(folder))
		list.writeText(said)
		SmallVersions(case.link, Video(made.width, made.height, made.duration, case.original, made.sounds), listOf(small), null, case.folder, pool, posting, quick).upload()
		fun told() = VersionList.fetch(case.link, pool) { true }!!.let { l -> listOf(l.original.sounds.map { "${it.language} ${it.title}" }, l.versions.flatMap { it.sounds }) }
		assertEquals(listOf(listOf("en ", "de With comments"), listOf()), told())
		// Whoever adds another version later may not know them.
		case.make(pool, listOf(case.video(1080))).upload()
		assertEquals(listOf(listOf("en ", "de With comments"), listOf()), told())
		// 5058775973: readers leave out a list of more than sixteen, so there are never more.
		val many = List(20) { Spoken("en", "$it") }; val v = case.video(720)
		case.make(pool, listOf(Video(v.width, v.height, v.duration, v.source, many))).upload()
		assertEquals(many.take(16).map { it.title }, VersionList.fetch(case.link, pool) { true }!!.versions.single { it.label == "720p" }.sounds.map { it.title })
	}

	private fun with(work: (Case, Pool, Mock) -> Unit) = Mock().use { mock -> Pool(mock.server()).use { pool -> Case(mock).run { try { work(this, pool, mock) } finally { open.forEach { it.close() } } } } }

	@Test(timeout = 30000) fun theCommandLineToolFindsThem() = with { case, pool, mock ->
		val told = ArrayList<Progress>()
		val made = case.make(pool, listOf(case.video(1080), case.video(480), case.video(1440)), case.stills()).upload { told.add(it) }
		val lists = case.lists()!!
		assertEquals(3, lists.getInt("copies"))
		val list = JSONObject(lists.getString("text"))
		val versions = list.getJSONArray("versions").let { a -> List(a.length()) { a.getJSONObject(it) } }
		assertEquals(listOf("853x480", "1920x1080", "2560x1440"), versions.map { "${it.getInt("width")}x${it.getInt("height")}" })
		assertEquals(listOf(480, 1080, 1440).map { (200_000 + it) * 8 / 10 }, versions.map { it.getInt("bitrate") })
		assertEquals("""{"width":3840,"height":2160,"bitrate":824742,"duration":10}""", lists.getString("text").substringAfter("\"original\":").dropLast(1))
		val links = versions.map { Link.parse(it.getString("link")) } + Link.parse(list.getJSONObject("stills").getString("link"))
		assertEquals(listOf("My film (1).final-480p.mp4", "My film (1).final-1080p.mp4", "My film (1).final-1440p.mp4", "My film (1).final-stills.jpgs"), links.map { it.name })
		// Short articles and small groups, as the command line tool makes them
		assertEquals(listOf("128000/1/2", "256000/8/3", "768000/16/4", "64000/1/2"), links.map { "${it.chunkSize}/${it.groupData}/${it.groupRepair}" })
		for((link, file) in links.zip(listOf("480.mp4", "1080.mp4", "1440.mp4", "stills.jpgs"))) {
			val to = File(mock.dir, "read")
			mock.tell("read" to mapOf("link" to link.canonical(), "to" to to.path))
			assertArrayEquals(File(mock.dir, file).readBytes(), to.readBytes())
		}

		// The reader of the app sees the same.
		val found = VersionList.fetch(case.link, pool) { true }!!
		assertEquals(made.all.map { it.link.canonical() }, found.all.map { it.link.canonical() })
		assertEquals(listOf("480p", "1080p", "1440p", "2160p"), found.all.map { it.label })
		assertEquals(case.sizes, List(found.stills!!.count) { found.stills!!.range(it).count() })
		assertEquals(10, found.stills!!.every)
		assertEquals(lists.getString("text"), found.format(10))

		assertTrue(told.zipWithNext().all { (a, b) -> a.done <= b.done && a.total == b.total })
		assertEquals(told.last().total, told.last().done)
	}

	@Test(timeout = 30000) fun doingItAgainPostsNothing() = with { case, pool, mock ->
		val links = case.make(pool, listOf(case.video(480)), case.stills()).upload().all.map { it.link.canonical() }
		val posts = mock.tell().getInt("POST")
		assertEquals(links, case.make(pool, listOf(case.video(480)), case.stills()).upload().all.map { it.link.canonical() })
		assertEquals(posts, mock.tell().getInt("POST"))
		// Except for copies of the list that are gone. The server does not take them under the same number again.
		mock.tell("loseOf" to listOf(listOf(case.link.canonical(), "m", 0, 1), listOf(case.link.canonical(), "m", 0, 2)))
		case.make(pool, listOf(case.video(480)), case.stills()).upload()
		assertEquals(3, case.lists()!!.getInt("copies"))
		assertEquals(1, JSONObject(case.lists()!!.getString("text")).getJSONArray("versions").length())
	}

	@Test(timeout = 60000) fun versionsOfOtherSizesStay() = with { case, pool, mock ->
		fun sizes() = JSONObject(case.lists()!!.getString("text")).getJSONArray("versions").let { a -> List(a.length()) { a.getJSONObject(it).getInt("height") } }
		// One of them comes from the command line tool.
		val added = mock.tell("addVersion" to mapOf("link" to case.link.canonical(), "file" to case.file("other", 50_000).path, "width" to 1280, "height" to 720, "bitrate" to 777)).getString("added")
		case.make(pool, listOf(case.video(480)), case.stills()).upload()
		assertEquals(listOf(720, 480), sizes()) // the smallest bitrate first
		assertTrue(added in case.lists()!!.getString("text"))
		case.folder.deleteRecursively()
		val list = case.make(pool, listOf(case.video(1080))).upload()
		assertEquals(listOf(720, 480, 1080), sizes())
		assertEquals(300, list.stills!!.count) // these too
		// The same size again replaces it.
		val before = list.versions.first { it.label == "480p" }.link.id
		File(mock.dir, "480.mp4").writeBytes(ByteArray(60_000))
		assertTrue(before != case.make(pool, listOf(case.video(480))).upload().versions.first { it.label == "480p" }.link.id)
		assertEquals(listOf(720, 480, 1080), sizes())
		// The numbers of lists end some time.
		val e = assertThrows(UploadException::class.java) {
			for(i in 1..8) {
				File(mock.dir, "480.mp4").writeBytes(ByteArray(60_000 + i))
				case.make(pool, listOf(case.video(480))).upload()
			}
		}
		assertEquals(UploadException.Kind.FULL, e.kind)
		assertTrue(e.message!!, "only be changed 7 times" in e.message!!)
		assertEquals(3, case.lists()!!.getInt("copies"))
	}

	/** Review 6487791504 P1: what someone else posts at the same time is not lost, and what cannot be read is not in the way. */
	@Test(timeout = 30000) fun severalPeopleCanAddVersions() = with { case, pool, mock ->
		fun sizes() = VersionList.fetch(case.link, pool) { true }!!.versions.map { it.height } // as a viewer sees it
		fun version(height: Int) = Version(Link.create(1000, "from somebody else"), height * 2, height, height * 1000L)
		val first = case.make(pool, listOf(case.video(480))).upload()
		mock.tell("rival" to mapOf("link" to case.link.canonical(), "index" to 1, "text" to VersionList(first.versions + version(720), null, first.original).format(10)))
		case.folder.deleteRecursively()
		val both = case.make(pool, listOf(case.video(1080))).upload()
		assertEquals(setOf(480, 720, 1080), sizes().toSet())
		assertEquals(sizes(), both.versions.map { it.height })

		mock.tell("trouble" to null, "postMore" to listOf(7, 3).map { mapOf("link" to case.link.canonical(), "type" to "m", "index" to it, "attempt" to 0, "text" to "nonsense") })
		case.folder.deleteRecursively()
		case.make(pool, listOf(case.video(1440))).upload()
		assertEquals(setOf(480, 720, 1080, 1440), sizes().toSet())
		// Nor is there anything to do now, before the first copy is gone. Then viewers would see the one before.
		val posts = mock.tell().getInt("POST")
		case.make(pool, listOf(case.video(1440))).upload()
		assertEquals(posts, mock.tell().getInt("POST"))
		mock.tell("loseOf" to listOf(listOf(case.link.canonical(), "m", 4, 0)))
		assertEquals(3, sizes().size)
		case.make(pool, listOf(case.video(1440))).upload()
		assertEquals(4, sizes().size)
	}

	/** Review 6487791504 P2 */
	@Test(timeout = 30000) fun aNewVersionIsAmongThoseThatCount() = with { case, pool, mock ->
		val many = List(MAX_VERSIONS) { Version(Link.create(1000, "$it"), 1280, 700 + it, 1000L + it) } // of small bitrates
		mock.tell("postMore" to listOf(mapOf("link" to case.link.canonical(), "type" to "m", "index" to 0, "attempt" to 0, "text" to VersionList(many, null, many[0]).format(10))))
		case.make(pool, listOf(case.video(1080))).upload()
		VersionList.fetch(case.link, pool) { true }!!.versions.run {
			assertEquals(MAX_VERSIONS, size)
			assertTrue(any { it.label == "1080p" })
		}
	}

	@Test(timeout = 30000) fun goesOnWithTheSameLinks() = with { case, pool, mock ->
		mock.tell("latency" to 5)
		val seen = HashSet<String>(); var stops = 0
		var list: VersionList? = null
		while(list == null) {
			val stop = AtomicBoolean(); val until = 150_000L * (stops + 1)
			try { list = case.make(pool, listOf(case.video(480), case.video(1080)), case.stills()).upload({ !stop.get() }) { if(it.done > until) stop.set(true) } } catch(e: CancellationException) { stops++ }
			case.folder.listFiles()!!.forEach { seen.add(it.name + JSONObject(it.readLines()[0]).getString("link")) }
			assertTrue(stops < 20)
		}
		assertTrue("$stops", stops > 1)
		assertEquals(3, seen.size)
		assertEquals(0, mock.tell("check" to list.versions[1].link.canonical()).getJSONObject("check").getInt("missing"))
		// A file that was made anew is not the same. It is uploaded again.
		File(mock.dir, "480.mp4").writeBytes(ByteArray(99_999))
		val again = case.make(pool, listOf(case.video(480), case.video(1080)), case.stills()).upload()
		assertEquals(1, again.versions.count { v -> list.versions.any { it.link.id == v.link.id } })
		assertEquals(99_999L, again.versions[0].link.length)
	}

	@Test(timeout = 30000) fun aListIsPostedUntilItAppears() = with { case, pool, mock ->
		// The files belong to the folder, not to the link. So from the second time on, only the list is new.
		fun list(name: String) = SmallVersions(Link.create(5, name), Video(640, 480, 1.0, case.original), listOf(case.video(480)), null, case.folder, pool, posting, quick)
		list("first").upload()
		mock.tell("trouble" to "mixed")
		for(i in 1..5) {
			val text = list("$i").upload().run { format(1) to original.link.canonical() }
			mock.tell("versions" to text.second).getJSONObject("versions").run {
				assertEquals(text.first, getString("text"))
				assertEquals(3, getInt("copies"))
			}
		}
		for((trouble, message) in listOf("swallow" to "never appeared", "refuse" to "441 posting failed")) {
			mock.tell("trouble" to trouble)
			val e = assertThrows(UploadException::class.java) { list(trouble).upload() }
			assertEquals(UploadException.Kind.REFUSED, e.kind)
			assertTrue(e.message!!, message in e.message!!)
		}
	}

	@Test fun checksWhatItIsGiven() = with { case, pool, mock ->
		val posts = mock.tell().getInt("POST")
		assertThrows(IllegalArgumentException::class.java) { case.make(pool, emptyList()) }
		assertThrows(IllegalArgumentException::class.java) { case.make(pool, listOf(case.video(480), Video(480, 640, 1.0, case.original))) }
		assertThrows(IllegalArgumentException::class.java) { Video(0, 480, 1.0, case.original) }
		assertThrows(IllegalArgumentException::class.java) { Video(640, 480, 0.0, case.original) }
		assertThrows(IllegalArgumentException::class.java) { Pictured(10, 240, 136, listOf(1000), case.original) }
		assertThrows(IllegalArgumentException::class.java) { Pictured(10, 240, 136, emptyList(), case.original) }
		// Readers count in numbers that end there: review 6487791504 P2
		fun huge(count: Int) = Pictured(10, 240, 136, List(count) { 1 shl 20 }, object : Source by case.original { override val length get() = count * (1L shl 20) })
		huge(2047)
		assertThrows(IllegalArgumentException::class.java) { huge(2048) }
		assertEquals(posts, mock.tell().getInt("POST"))
		assertNull(case.lists())
	}

	@Test fun namesFollowTheOriginal() = with { case, pool, _ ->
		for((name, expected) in listOf("a.b.mkv" to "a.b", ".hidden" to ".hidden", "" to "video", "plain" to "plain", "AC/DC.mkv" to "DC", "dir/" to "dir")) {
			val folder = File(case.folder, "$expected${name.length}")
			SmallVersions(Link.create(5, name), Video(640, 480, 1.0, case.original), listOf(case.video(480)), null, folder, pool, posting, quick)
			val link = Link.parse(JSONObject(folder.listFiles()!!.single().readLines()[0]).getString("link"))
			assertEquals("$expected-480p.mp4", link.name)
		}
	}
}
