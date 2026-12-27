package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.Random
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The folders of a library, as this repository's own tool publishes them. */
class FoldersTest {
	private val always = { true }
	private fun random(size: Int) = ByteArray(size).also { Random(size.toLong()).nextBytes(it) }
	private fun open(link: String, pool: Pool, before: Library? = null) = Library.fetch(Link.parseAny(link) as LibraryLink, pool, before?.revision ?: 0, before, always)
	private fun Folders.all(path: String, pool: Pool, step: Int = 7): List<Folders.Item> {
		val out = ArrayList<Folders.Item>(); var from: Long? = null
		do {
			val some = list(path, from, step, pool, always)
			out.addAll(some.items)
			from = some.next
		} while(from != null)
		return out
	}

	@Test(timeout = 60000) fun wholeFoldersAreReadAsTheirOwnerPublishedThem() = Mock().use { mock ->
		val dir = File(mock.dir, "archive"); val files = mapOf("read me.txt" to random(300), "photos/a.jpg" to random(120_000), "photos/B.jpg" to random(70_001), "photos/empty.txt" to ByteArray(0), "photos/2026/c.jpg" to random(5), "film.mkv" to random(900_000), "sounds/one.mp3" to random(40_000))
		for((name, data) in files) File(dir, name).apply { parentFile!!.mkdirs() }.writeBytes(data)
		for(f in dir.walk()) f.setLastModified(1_767_225_600_000)
		val link = mock.tell("folder" to mapOf("dir" to dir.path, "as" to "Archive")).getString("library")
		Pool(mock.server()).use { pool ->
			val library = open(link, pool); val folders = library.folders!!
			assertEquals("the files in them are none of its sections", 0, library.size)
			assertEquals(files.size.toLong(), folders.files)
			assertEquals(files.values.sumOf { it.size.toLong() }, folders.bytes)
			assertEquals(listOf("Archive"), folders.all("", pool).map { it.name })
			assertEquals(listOf("film.mkv", "photos", "read me.txt", "sounds"), folders.all("Archive", pool).map { it.name })
			assertEquals(listOf("2026", "a.jpg", "B.jpg", "empty.txt"), folders.all("Archive/photos", pool, 1).map { it.name })
			assertEquals(0, folders.all("Archive/nowhere", pool).size)
			val seen = HashMap<String, Folders.Item>()
			fun look(path: String) { for(i in folders.all(path, pool)) if(i.folder) look(i.inside) else seen[i.inside.removePrefix("Archive/")] = i }
			look("")
			assertEquals(files.keys, seen.keys)
			for((name, item) in seen) {
				val data = files.getValue(name)
				assertEquals(name, data.size.toLong(), item.length)
				assertEquals(1_767_225_600, item.time)
				if(data.isEmpty()) {
					assertNull("nothing is nowhere", item.link)
					continue
				}
				val l = item.link!!
				assertEquals(name.substringAfterLast('/'), l.name)
				assertArrayEquals(name, data, Library.readAll(l, pool, 0, always))
				Reader(l, pool, 8L shl 20).use { r ->
					assertEquals(data.size.toLong(), r.length)
					r.open(0).use { s ->
						val out = ByteArray(data.size + 10); var n = 0
						while(true) n += s.read(out, n, minOf(5000, out.size - n)).also { if(it < 0) return@use }
					}
					val from = data.size / 3; val to = data.size / 2 + 1
					assertArrayEquals(data.copyOfRange(from, to), r.read(from.toLong(), to.toLong(), 0, always))
					r.open(from.toLong()).use { s ->
						val out = ByteArray(data.size); var n = 0
						while(true) n += s.read(out, n, out.size - n).also { if(it < 1) return@use }
						assertArrayEquals("nothing of its neighbour", data.copyOfRange(from, data.size), out.copyOf(n))
					}
				}
			}
			// A large file has an upload of its own, so its link is one like any other.
			val own = seen.getValue("film.mkv").link!!; val shared = seen.getValue("photos/a.jpg").link!!
			assertTrue(!own.shared && shared.shared)
			assertEquals(own.id, Link.parse(own.canonical()).id)
			assertEquals("both are in the same upload, and that says nothing about which is which", 2, setOf(shared.id, seen.getValue("photos/B.jpg").link!!.id).size)
		}
	}

	@Test fun whereAFileIsInItsUploadIsNeverPartOfALink() {
		val upload = Link.create(1_000_000, "pack"); val file = upload.part(5000, 70_000, "a & b.jpg"); val text = file.canonical()
		assertThrows("nobody can hand it to this app", LinkException::class.java) { Link.parseAny(text) }
		val again = Link.recall(text) as Link
		assertEquals(listOf(5000L, 70_000L, 1_000_000L, "a & b.jpg", file.id, file.short), listOf(again.offset, again.length, again.upload, again.name, again.id, again.short))
		assertTrue(file.id != upload.id && again.shared)
		assertEquals("a link of any other kind is read as always", upload.id, Link.recall(upload.canonical()).id)
		assertFalse("the whole upload is just that", upload.part(0, 1_000_000, "x").shared)
		for(bad in listOf("dmid-part:", "dmid-part:1:2", "dmid-part:-1:5:${upload.canonical()}", "dmid-part:0:0:${upload.canonical()}", "dmid-part:999999:2:${upload.canonical()}", "dmid-part:1:9223372036854775807:${upload.canonical()}", "dmid-part:5:5:$text"))
			assertThrows(bad, LinkException::class.java) { Link.recall(bad) }
		// Other devices of the same person do not know what to do with it.
		val dir = File.createTempFile("dmid", "").apply { delete(); mkdirs() }
		try {
			Keeper(File(dir, "diary"), Line { null }).use { keeper ->
				keeper.opened(Opened(file, "Shared"))
				assertNull(keeper.watched(Opened(file, "Shared"), 10.0, 100.0, true))
				keeper.upNext(Opened(file, "Shared"))
				keeper.recall(listOf(Triple(Opened(file, "Shared"), 10.0, 100.0))) // cubic review 5065156443
				assertEquals(0, keeper.diary.list().size)
			}
		} finally { dir.deleteRecursively() }
	}

	/** Many folders with many files, in pages of a few entries, and one of them with more than all others. */
	private val entries: List<List<Any?>> = run {
		val folders = listOf("") + List(12) { "Folder %02d".format(it) }; val all = ArrayList<List<Any?>>()
		for(f in folders) {
			if(f.isEmpty()) for(name in folders.drop(1)) all.add(listOf(f, name, null, 1000))
			for(i in 0 until if(f == "Folder 07") 200 else 5) all.add(listOf(f, "${if(i % 2 == 0) "File" else "file"} %03d of $f.txt".format(i), i * 10, 1000 + i))
		}
		val order = Comparator<List<Any?>> { a, b -> Folders.compare(a[0] as String, a[1] as String, b[0] as String, b[1] as String) }
		all.sortedWith(order)
	}
	private fun <T> withTree(work: (Mock, Pool, Library, JSONObject) -> T): T = Mock().use { mock ->
		val said = mock.tell("tree" to mapOf("revision" to 0, "entries" to entries))
		Pool(mock.server()).use { pool -> work(mock, pool, open(said.getString("library"), pool), said) }
	}

	@Test(timeout = 60000) fun onlyThePagesThatAreNeededAreRead() = withTree { mock, pool, library, _ ->
		val folders = library.folders!!; val before = mock.tell().getInt("BODY")
		val some = folders.list("Folder 11", null, 3, pool, always)
		assertEquals(listOf("File 000 of Folder 11.txt", "file 001 of Folder 11.txt", "File 002 of Folder 11.txt"), some.items.map { it.name })
		val asked = mock.tell().getInt("BODY") - before
		assertTrue("$asked of about 60 pages", asked in 3..16)
		folders.list("Folder 11", null, 3, pool, always)
		assertEquals("they are remembered", asked, mock.tell().getInt("BODY") - before)

		val at = HashMap<String, Int>(); var offset = 0
		for(e in entries) { at["${e[0]}/${e[1]}"] = offset; offset += (e[2] as Int? ?: 0) }
		for(f in entries.map { it[0] as String }.distinct()) for(step in listOf(1, 6, 1000)) {
			val found = folders.all(f, pool, step)
			assertEquals(entries.filter { it[0] == f }.map { it[1] }, found.map { it.name })
			for(i in found) i.link?.let { assertEquals(i.name, at["$f/${i.name}"]!!.toLong(), it.offset) }
		}
		val file = folders.all("Folder 07", pool).last(); val from = at["Folder 07/${file.name}"]!!
		assertArrayEquals(ByteArray(1990) { ((from + it) * 7).toByte() }, Library.readAll(file.link!!, pool, 0, always))
	}

	@Test(timeout = 60000) fun searchingLooksInAllFoldersBelow() = withTree { _, pool, library, _ ->
		val folders = library.folders!!
		fun search(path: String, words: String, most: Int = 1000, time: Long = 60000): List<Folders.Item> {
			val out = ArrayList<Folders.Item>(); var from: Long? = null
			do {
				val some = folders.search(path, words.split(' '), from, most, time, pool, always)
				assertTrue(some.items.size <= most)
				out.addAll(some.items)
				from = some.next
			} while(from != null)
			return out
		}
		assertEquals(13, search("", "003").count { it.name.startsWith("file 003") })
		assertEquals("one of them has to be in its name", listOf("Folder 03", "file 003 of Folder 03.txt"), search("", "03 folder 03").filter { "03" in it.path + it.name && "Folder 03" in it.name && (it.folder || "003" in it.name) }.map { it.name })
		assertEquals(listOf("file 151 of Folder 07.txt"), search("Folder 07", "151").map { it.name })
		assertEquals(0, search("Folder 06", "151").size)
		assertEquals("in steps", search("", "file").map { it.inside }, search("", "file", 9).map { it.inside })
		assertEquals("without much time", 200, search("Folder 07", "file", 1000, 0).size)
	}

	@Test(timeout = 60000) fun aNewerListOnlyTakesThePagesThatHaveChanged() = Mock().use { mock ->
		val dir = File(mock.dir, "archive")
		for(f in 0 until 3) for(i in 0 until 2000) File(dir, "$f/%04d.txt".format(i)).apply { parentFile!!.mkdirs() }.writeText("$f $i")
		for(f in dir.walk()) f.setLastModified(1_767_225_600_000)
		fun publish() = mock.tell("folder" to mapOf("dir" to dir.path, "as" to "Many")).getString("library")
		val link = publish()
		Pool(mock.server()).use { pool ->
			val first = open(link, pool)
			assertEquals(2000, first.folders!!.all("Many/1", pool, 500).size)
			File(dir, "1/0500b.txt").apply { writeText("new"); setLastModified(1_767_225_600_000) }
			publish()
			val second = open(link, pool, first)
			assertTrue(second.revision > first.revision)
			val before = mock.tell().getInt("BODY"); val names = second.folders!!.all("Many/1", pool, 500).map { it.name }
			assertEquals(2001, names.size)
			assertTrue("0500b.txt" in names)
			assertTrue("the page with the change, and what is above it", mock.tell().getInt("BODY") - before <= 6)
			assertEquals("the old one can still be read", 2000, first.folders!!.all("Many/1", pool, 500).size)
		}
	}

	@Test(timeout = 60000) fun aLostPageIsNoEmptyFolder() = withTree { mock, pool, library, said ->
		val top = Link.parse(said.getString("page"))
		mock.tell("loseOf" to listOf("d", "p").flatMap { kind -> (0..3).flatMap { i -> (0 until MAX_ATTEMPTS).map { listOf(top.canonical(), kind, i, it) } } })
		assertThrows(LibraryException::class.java) { library.folders!!.list("", null, 10, pool, always) }.let { assertTrue(it.message!!, "lost" in it.message!!) }
		assertThrows(LibraryException::class.java) { library.folders!!.search("", listOf("a"), null, 10, 1000, pool, always) }
		Unit
	}

	@Test(timeout = 60000) fun whoeverStopsWaitingDoesNotStopTheOthers() = withTree { mock, pool, library, _ ->
		mock.tell("latency" to 300)
		val wanted = AtomicInteger(1); val folders = library.folders!!; var first: Throwable? = null
		val impatient = thread { try { folders.list("Folder 05", null, 10, pool) { wanted.get() > 0 } } catch(e: Throwable) { first = e } }
		Thread.sleep(100)
		var found: Any? = null
		val patient = thread { found = try { folders.list("Folder 05", null, 10, pool, always).items.size } catch(e: Throwable) { e } }
		Thread.sleep(50)
		wanted.set(0)
		impatient.join()
		patient.join()
		assertTrue("$first", first is CancellationException)
		assertEquals(5, found)
	}

	@Test(timeout = 60000) fun filesThatShareTheirUploadCanBeSaved() = withTree { mock, pool, library, said ->
		val folders = library.folders!!; val item = folders.all("Folder 07", pool).last(); val link = item.link!!; val target = File(mock.dir, "out"); val whole = Library.readAll(link, pool, 0, always)
		target.writeBytes(random(5000)) // of something else
		val told = ArrayList<Progress>(); val times = Times(retry = 5); val journal = File(mock.dir, "journal")
		assertEquals(0, FileTarget(target).use { savePart(link, it, journal, pool, times, 8L shl 20, always) { p -> told.add(p) } }.size)
		assertArrayEquals(whole, target.readBytes())
		assertEquals(link.length, told.last().done)
		// It is the end of the upload that is lost, and the group cannot be repaired.
		val upload = Link.parse(said.getString("upload")); val layout = Layout(upload); val last = layout.groups - 1; val start = layout.groupFirst(last)
		mock.tell("loseOf" to ((start until layout.chunks).map { "d" to it } + (last * upload.groupRepair until (last + 1) * upload.groupRepair).map { "p" to it }).flatMap { (kind, i) -> (0 until MAX_ATTEMPTS).map { listOf(upload.canonical(), kind, i, it) } })
		val from = maxOf(0, start.toLong() * upload.chunkSize - link.offset)
		told.clear()
		val lost = FileTarget(target).use { savePart(link, it, journal, pool, times, 8L shl 20, always) { p -> told.add(p) } }
		assertTrue(lost.isNotEmpty() && lost.first().first == from && lost.last().last == link.length - 1)
		assertArrayEquals("what is lost reads as zeros", whole.copyOf(from.toInt()) + ByteArray(whole.size - from.toInt()), target.readBytes())
		assertEquals("cubic review 5065118037: what is lost was not received", from, told.last().done)
		assertThrows(CancellationException::class.java) { FileTarget(target).use { savePart(link, it, journal, pool, times, 8L shl 20, { false }) {} } }

		// The list of transfers keeps what it needs for that.
		val phone = TestPhone(mock); val place = File(mock.dir, "film.txt"); val other = folders.all("Folder 07", pool)[50].link!!
		Transfers(File(mock.dir, "list"), phone).use { t ->
			t.open = true
			t.download(other, "film.txt", place.path)
			val end = now() + 20000
			while(t.all.single().state != Transfer.State.DONE && now() < end) Thread.sleep(20)
			assertEquals(Transfer.State.DONE, t.all.single().state)
		}
		assertArrayEquals(Library.readAll(other, pool, 0, always), place.readBytes())
		Transfers(File(mock.dir, "list"), phone).use { t -> assertEquals(other.canonical(), t.all.single().link!!.canonical()) }
	}

	/** cubic review 5065117974 */
	@Test(timeout = 60000) fun aLibraryWithoutFoldersHasNone() = Mock().use { mock ->
		val said = mock.tell("tree" to mapOf("revision" to 0, "entries" to listOf<Any>()))
		assertTrue(said.isNull("page"))
		Pool(mock.server()).use { pool -> assertNull(open(said.getString("library"), pool).folders) }
	}

	/** cubic review 5065117984 */
	@Test(timeout = 60000) fun whatIsLeftOfOneThatWasRemovedIsDeleted() = Mock().use { mock ->
		// It takes some seconds, in fifty parts.
		val said = mock.tell("tree" to mapOf("revision" to 0, "entries" to listOf(listOf("", "a", 1000, 5), listOf("", "long", 200_000, 5))))
		val link = Pool(mock.server()).use { pool -> open(said.getString("library"), pool).folders!!.all("", pool).last().link!! }
		mock.tell("latency" to 150)
		val phone = TestPhone(mock); val place = File(mock.dir, "place")
		for(replaced in listOf(false, true)) Transfers(File(mock.dir, "list $replaced"), phone).use { t ->
			t.open = true
			val id = t.download(link, "long", place.path); val end = now() + 20_000
			while(place.length() == 0L && now() < end) Thread.sleep(5)
			assertTrue("${place.length()}", place.length() in 1 until link.length)
			t.pause(id)
			Thread.sleep(400)
			val own = random(5000)
			if(replaced) place.writeBytes(own)
			t.remove(id)
			while(File(mock.dir, "list $replaced/$id").exists() && now() < end) Thread.sleep(5)
			if(replaced) assertArrayEquals("somebody else's file stays", own, place.readBytes()) else assertFalse("a part of a file is of no use", place.exists())
		}
	}

	/** cubic review 5065117999: after what had been read of a folder it was over. */
	@Test(timeout = 60000) fun aLongFolderPlaysToItsEnd() = Mock().use { mock ->
		val names = List(12) { "%02d.mp3".format(it) } + List(1500) { "2%04d.txt".format(it) } + listOf("3.mkv", "4.txt", "5.mp3", "6"); val order = names.filter { it.endsWith("mp3") || it.endsWith("mkv") }
		val link = mock.tell("tree" to mapOf("revision" to 0, "entries" to names.map { listOf("a", it, 10, 5) })).getString("library")
		Pool(mock.server()).use { pool ->
			val folders = open(link, pool).folders!!; val first = folders.list("a", null, 10, pool, always)
			var beside = Folders.Beside.of(first.items, folders, "a", first.next, "Folder", "File")
			assertEquals(order.take(10), beside.files.map { it.title })
			assertEquals(listOf(Pair("Folder", "a")), beside.files[0].details)
			var at = beside.files[0]; val heard = arrayListOf(at.title)
			while(true) {
				if(beside.after(at.link) == null && beside.next != null) beside = beside.further(20_000, pool, always)
				at = beside.after(at.link) ?: break
				heard.add(at.title)
			}
			assertEquals(order, heard)
			assertNull(beside.next)
			// It does not look for the next one without an end.
			val some = Folders.Beside.of(first.items, folders, "a", 12, "Folder", "File").further(1000, pool, always)
			assertEquals(10, some.files.size)
			assertEquals(1012L, some.next)
			assertNull(Folders.Beside.NONE.after(at.link))
			// cubic review 5065156382: the phone has ended the app, and all that is known is the file and its folder.
			for(i in listOf(0, 3, order.size / 2, order.size - 1)) {
				val link = Link.recall(beside.files[i].link.canonical()) as Link; val folder = beside.folderOf(beside.files[i].link)!!
				assertEquals("a", folder)
				var found = Folders.Beside.around(link, folders, folder, "Folder", "File", pool, always)
				if(found.after(link) == null && found.next != null) found = found.further(20_000, pool, always)
				assertEquals(order.getOrNull(i + 1), found.after(link)?.title)
				if(i > 0) assertEquals("what is before it is there too", order[i - 1], found.files[found.files.indexOfFirst { it.link.id == link.id } - 1].title)
				assertEquals("a", found.folderOf(link))
			}
			val other = beside.files[1].link
			for((link, folder) in listOf(other to "b", other to "", (Link.recall(other.canonical().replace(order[1], order[2])) as Link) to "a"))
				assertNull(Folders.Beside.around(link, folders, folder, "Folder", "File", pool, always).folderOf(link))
		}
	}

	@Test fun pagesThatMakeNoSenseAreErrorsAsAWhole() {
		val pack = Link.create(100, "").canonical(); val hash = "ab".repeat(32)
		fun page(folders: String, links: String = "\"$pack\"") = Folders.Page(JSONObject("{\"links\":[$links],\"folders\":$folders}"))
		fun entries(vararg e: String, path: String = "a") = page("[{\"path\":\"$path\",\"entries\":[${e.joinToString(",")}]}]")
		entries("[\"b\",null,5]", "[\"c\",60,5,0,10]", "[\"d\",30]", "[\"e\",0]", "[\"f\",1,7,0]", "[\"g\",1e1,7]").let { p ->
			val all = (0..5).map { p.item(it, 100, p.folderOf(it)) }
			assertEquals(listOf(true, false, false, false, false, false), all.map { it.folder })
			assertEquals(listOf(null, 10L, 70L, null, 0L, 1L), all.map { it.link?.offset })
			assertEquals(listOf("a/b", 100L, 5L), listOf(all[0].inside, all[0].ordinal, all[0].time))
			assertEquals(10, all[5].length)
		}
		// cubic review 5065118009: uploads can be larger than 1 TB.
		val huge = Link.parse(Link.create(3L shl 40, "").canonical())
		page("[{\"path\":\"a\",\"entries\":[[\"b\",${2L shl 40},7,0,${1L shl 40}]]}]", "\"${huge.canonical()}\"").item(0, 0, "a").let {
			assertEquals(listOf(2L shl 40, 1L shl 40), listOf(it.length, it.link!!.offset))
		}
		val bad = listOf<() -> Any>(
			{ page("[]") }, { page("5") }, { page("[5]") }, { page("[{\"path\":\"a\",\"entries\":[]}]") }, { page("[{\"entries\":[[\"b\",null]]}]") }, { page("[{\"path\":\"a\",\"entries\":[[\"b\",null]]}]", "5") },
			{ entries("[\"b\",null]", "[\"a\",null]") }, { entries("[\"b\",null]", "[\"b\",null]") }, { entries("[\"B\",null]", "[\"a\",null]") }, { entries("5") }, { entries("[]") }, { entries("[\"b\"]") },
			{ entries("[\"b\",101,0,0]") }, { entries("[\"b\",50,0,0,51]") }, { entries("[\"b\",60,0,0]", "[\"c\",41]") }, { entries("[\"b\",5]") }, { entries("[\"b\",5,0,1]") }, { entries("[\"b\",5,0,-1]") }, { entries("[\"b\",5,0,0,1.5]") }, { entries("[\"b\",-5,0,0]") },
			{ entries("[\"b\",\"5\",0,0]") }, { entries("[\"b\",null,-1]") }, { entries("[\"b\",null,\"x\"]") }, { entries("[\"b\",9007199254740993,0,0]") },
			{ entries("[\"..\",null]") }, { entries("[\"b/c\",null]") }, { entries("[\"\",null]") }, { entries("[\"b\\u0001\",null]") }, { entries("[\"\\ud800\",null]") }, { entries("[\"${"\u00e9".repeat(128)}\",null]") },
			{ entries("[\"b\",null]", path = "a//b") }, { entries("[\"b\",null]", path = "/a") }, { entries("[\"b\",null]", path = "../a") },
			{ page("[{\"path\":\"b\",\"entries\":[[\"b\",null]]},{\"path\":\"a\",\"entries\":[[\"b\",null]]}]") }, { page("[{\"path\":\"b\",\"entries\":[[\"b\",null]]},{\"path\":\"b\",\"entries\":[[\"b\",null]]}]") })
		for((i, make) in bad.withIndex()) assertThrows("$i", LibraryException::class.java) { make() }
		assertEquals("\u00e9".repeat(127), entries("[\"${"\u00e9".repeat(127)}\",null]").names[0])

		fun index(vararg p: String) = Folders.Page(JSONObject("{\"pages\":[${p.joinToString(",")}]}"))
		fun one(path: String, name: String, n: Any = 5, link: String = pack, sum: String = hash) = JSONArray(listOf(path, name, n, link, sum)).toString()
		assertEquals(listOf(0L, 5L, 10L), index(one("a", "b"), one("a", "c"), one("b", "a")).starts.toList())
		for((i, make) in listOf<() -> Any>({ index() }, { index("5") }, { index(one("a", "b", 0)) }, { index(one("a", "b", 1.5)) }, { index(one("a", "c"), one("a", "b")) }, { index(one("a", "b"), one("a", "b")) },
			{ index(one("a", "")) }, { index(one("a", "b", 5, "x")) }, { index(one("a", "b", 5, pack.replace("xl=100", "xl=2097153"))) }, { index(one("a", "b", 5, pack, "AB".repeat(32))) }).withIndex()) assertThrows("index $i", LibraryException::class.java) { make() }

		// What a catalogue says about them
		fun top(text: String) = Folders.parse(JSONObject(text), null)
		assertNotNull(top("{\"link\":\"$pack\",\"sha256\":\"$hash\",\"entries\":5,\"files\":9,\"bytes\":-1}")!!.let { assertEquals(listOf(5L, 0L), listOf(it.files, it.bytes)); it })
		for(t in listOf("{}", "{\"link\":\"$pack\",\"sha256\":\"$hash\",\"entries\":0}", "{\"link\":\"$pack\",\"sha256\":\"x\",\"entries\":5}", "{\"link\":\"x\",\"sha256\":\"$hash\",\"entries\":5}")) assertNull(top(t))
		assertNull(Library.parse("{\"files\":[],\"folders\":5}", 0, "")!!.folders)
	}
}
