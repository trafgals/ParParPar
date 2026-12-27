package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.Random
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Libraries as other apps see them. */
class ShelvesTest {
	private fun random(size: Int) = ByteArray(size).also { Random(size.toLong()).nextBytes(it) }
	private fun <T> shelves(mock: Mock, vararg links: String, work: (Shelves) -> T): T =
		Shelves(Line(50, 2000) { mock.server() }, { it.name }, { 0 }).use { s -> s.links = links.map { Link.parseAny(it) as LibraryLink }; work(s) }
	private fun Shelves.all(id: String = Shelves.TOP, path: String = ""): List<List<Any?>> = list(id).nodes.flatMap { n -> listOf(listOf(path + n.name, if(n.folder) null else n.length)) + if(n.folder) all(n.id, path + n.name + "/") else listOf() }
	private fun file(name: String, vararg more: Pair<String, Any?>) = mapOf("link" to Link.create(5000, name).canonical(), *more)

	@Test(timeout = 60000) fun theyLookLikeOnTheDrive() = Mock().use { mock ->
		val files = listOf(
			file("one.mkv", "series" to "Reef", "season" to 1, "episode" to 1), file("two.mkv", "series" to "Reef", "season" to 1, "episode" to 2), file("extra.mkv", "series" to "REEF", "season" to 0), file("loose.mkv", "series" to "Reef"),
			file("same.mkv"), file("same.mkv"), file("SAME.mkv"), file("a:b?.mkv"), file("..."), file("Bjo\u0308rk.mkv", "date" to "2026-05-03T14:22:05"),
			file("song.mp3", "artist" to "Ibis", "series" to "Dawn", "season" to 2), file("song.mp3", "artist" to "Ibis"), file("noise.flac"), file("song.mp3", "series" to "Dawn. "),
			// cubic review 5065118056: what is no name for a folder, or not on Windows
			*listOf("CON", "nul.x", "Com1 .y", "download.bin", "...", "_CON", "Contra").mapIndexed { i, name -> file("$i.mkv", "series" to name) }.toTypedArray(), file("CON.mp4"), file("aux"), file("LPT\u00b9.txt"), file("_CON.mp4"),
			file("song.mp3", "artist" to "prn"), file("report.pdf"), file("report.pdf", "series" to "2026/27"))
		// The owner's folders have the names of two sections.
		val folders = listOf(listOf("", "MUSIC", null, 5), listOf("", "other.txt", 7, 5), listOf("", "tv", 3, 5), listOf("", "TV (2)", 4, 5), listOf("MUSIC", "score.pdf", 10, 5), listOf("MUSIC", "x", null, 5))
		val link = mock.tell("tree" to mapOf("revision" to 0, "entries" to folders, "files" to files)).getString("library")
		val drive = mock.tell("drive" to JSONArray(listOf(link))).getJSONArray("drive").let { a -> List(a.length()) { i -> a.getJSONArray(i).let { listOf(it.getString(0), if(it.isNull(1)) null else it.getLong(1)) } } }
		assertTrue("$drive", drive.size > 25)
		shelves(mock, link) { s ->
			val all = s.all()
			assertEquals(drive.sortedBy { "$it" }.joinToString("\n"), all.sortedBy { "$it" }.joinToString("\n"))
			// cubic reviews 5065156445 and 5065156451: the owner can also have a folder with the number that a section would get.
			assertEquals("no name is there twice", all.size, all.map { "${it[0]}".uppercase() }.toSet().size)
			assertTrue("$all", all.any { "${it[0]}".endsWith("/TV (3)") })
			// Each of them can be found again by its id.
			fun look(id: String) { for(n in s.list(id).nodes) {
				val again = s.node(n.id)
				assertEquals(listOf(n.id, n.name, n.folder, n.length, n.time, n.link?.id), listOf(again.id, again.name, again.folder, again.length, again.time, again.link?.id))
				assertTrue(s.isIn(id, n.id) && s.isIn(Shelves.TOP, n.id) && !s.isIn(n.id, id))
				if(n.folder) look(n.id) else assertThrows("a file is no folder", GoneException::class.java) { s.list(n.id) }
			} }
			look(Shelves.TOP)
			val top = s.list(Shelves.TOP).nodes.single().id
			assertTrue("only what is really in it", !s.isIn("$top/Movies", "$top/Movies (2)/x"))
			for(gone in listOf("$top/nothing", "$top/Movies/nothing", "$top/TV/Reef/nothing", "$top/MUSIC/x/y", "/0011223344556677", "/0011223344556677/x", "x")) {
				assertThrows(gone, GoneException::class.java) { s.node(gone) }
				assertThrows(gone, GoneException::class.java) { s.list(gone) }
			}
			assertEquals("an empty folder is one", 0, s.list("$top/MUSIC/x").nodes.size)
			assertEquals(1777818125000, s.search("rk.mkv", 10, 5000).nodes.single().time)
			assertEquals(setOf("score.pdf", "report.pdf"), s.search("PDF", 10, 5000).nodes.map { it.name }.toSet())
			// cubic review 5065156439: it says so if there may be more.
			assertEquals(listOf(2, true), s.search("pdf", 2, 5000).let { listOf(it.nodes.size, it.cut) })
			assertEquals(listOf(3, false), s.search("pdf", 10, 5000).let { listOf(it.nodes.size, it.cut) })
			assertEquals(listOf(0, true), s.search("pdf", 10, 0).let { listOf(it.nodes.size, it.cut) })
			assertEquals(listOf(0, false), s.search(" ", 10, 5000).let { listOf(it.nodes.size, it.cut) })
			// Somebody does not want to see it here any more.
			s.links = listOf()
			assertThrows(GoneException::class.java) { s.list(top) }
			assertEquals(0, s.list(Shelves.TOP).nodes.size)
		}
	}

	@Test(timeout = 60000) fun severalLibrariesAreNextToEachOther() = Mock().use { mock ->
		val one = mock.tell("publish" to mapOf("revision" to 0, "text" to """{"files":[]}""")).getString("library"); val key = ByteArray(32) { 5 }
		val other = LibraryLink(key, "name IN the link").canonical()
		val before = mock.tell().getInt("BODY")
		shelves(mock, one, other) { s ->
			assertEquals(listOf("Name in the link", "name IN the link (2)"), s.list(Shelves.TOP).nodes.map { it.name })
			val (first, second) = s.list(Shelves.TOP).nodes
			assertEquals("nothing was read yet", before, mock.tell().getInt("BODY"))
			assertEquals(0, s.list(first.id).nodes.size)
			assertThrows("that is not there, which is not the same as empty", LibraryException::class.java) { s.list(second.id) }
			assertEquals("name IN the link (2)", s.node(second.id).name)
		}
		Shelves(Line(50) { null }, { it.name }, { 0 }).use { s ->
			s.links = listOf(Link.parseAny(one) as LibraryLink)
			assertEquals(1, s.list(Shelves.TOP).nodes.size)
			assertThrows(NntpException::class.java) { s.list(s.list(Shelves.TOP).nodes[0].id) }.let { assertEquals(NntpException.Kind.AUTH, it.kind) }
		}
	}

	@Test(timeout = 60000) fun filesCanBeReadFromAnywhere() = Mock().use { mock ->
		val dir = File(mock.dir, "archive"); val film = random(3_000_000); val small = random(80_000)
		for((name, data) in listOf("film.mkv" to film, "a.bin" to small, "b.bin" to random(90_000), "empty" to ByteArray(0))) File(dir, name).apply { parentFile!!.mkdirs() }.writeBytes(data)
		val link = mock.tell("folder" to mapOf("dir" to dir.path, "as" to "Archive")).getString("library")
		shelves(mock, link) { s ->
			val top = s.list(Shelves.TOP).nodes.single().id; val nodes = s.list("$top/Archive").nodes.associateBy { it.name }
			assertNull(nodes.getValue("empty").link)
			s.open(nodes.getValue("film.mkv").link!!).use { f ->
				assertEquals(film.size.toLong(), f.length)
				// Like a player: from the front, and between that from its end.
				val to = ByteArray(131072); var at = 0; var end = film.size - 200_000
				while(at < film.size) {
					val n = f.read(at.toLong(), to, to.size)
					assertArrayEquals(film.copyOfRange(at, minOf(film.size, at + to.size)), to.copyOf(n))
					at += n
					if(end < film.size) f.read(end.toLong(), to, 5000).let { assertArrayEquals(film.copyOfRange(end, end + it), to.copyOf(it)); end += it }
				}
				assertEquals(0, f.read(film.size.toLong(), to, 10))
				assertEquals(0, f.read(film.size + 5000L, to, 10))
				assertEquals(3, f.read(film.size - 3L, to, 10))
			}
			val before = mock.tell().getInt("BODY")
			s.open(nodes.getValue("a.bin").link!!).use { f -> ByteArray(100_000).let { assertEquals(80_000, f.read(0, it, it.size)); assertArrayEquals("nothing of its neighbour", small, it.copyOf(80_000)) } }
			val between = mock.tell().getInt("BODY")
			s.open(nodes.getValue("b.bin").link!!).use { f -> ByteArray(100_000).let { assertEquals(90_000, f.read(0, it, it.size)) } }
			assertTrue(between > before)
			assertEquals("it is in the same article", between, mock.tell().getInt("BODY"))

		}
		shelves(mock, link) { s ->
			// A short outage is only a delay. cubic review 5065117972: not one of a file that was read before
			val l = s.node(s.list(Shelves.TOP).nodes.single().id + "/Archive/film.mkv").link!!; val before = mock.tell("outage" to 1500).getInt("BODY"); val begin = now()
			s.open(l).use { f -> ByteArray(50_000).let { assertEquals(50_000, f.read(1_000_000, it, it.size)); assertArrayEquals(film.copyOfRange(1_000_000, 1_050_000), it) } }
			assertTrue("${now() - begin} ms", now() - begin >= 1000 && mock.tell().getInt("BODY") > before)
		}
		shelves(mock, link) { s ->
			// What is lost is an error, and what is not can still be read.
			val top = s.list(Shelves.TOP).nodes.single().id; val l = s.node("$top/Archive/film.mkv").link!!; val layout = Layout(l)
			val last = layout.chunks - 1
			mock.tell("loseOf" to ((0..layout.groups * l.groupRepair).map { "p" to it } + ("d" to last)).flatMap { (kind, i) -> (0 until MAX_ATTEMPTS).map { listOf(l.canonical(), kind, i, it) } })
			s.open(l).use { f ->
				val to = ByteArray(1000)
				assertThrows(LostDataException::class.java) { f.read(film.size - 500L, to, 500) }
				assertEquals(1000, f.read(0, to, 1000))
				assertArrayEquals(film.copyOf(1000), to)
			}
		}
		shelves(mock, link) { s ->
			// Whoever closes a file ends a read of it.
			val l = s.node(s.list(Shelves.TOP).nodes.single().id + "/Archive/film.mkv").link!!
			mock.tell("latency" to 3000)
			val f = s.open(l); val ended = AtomicInteger()
			val reads = thread { try { f.read(film.size / 2L, ByteArray(1000), 1000) } catch(e: IOException) { ended.incrementAndGet() } catch(e: CancellationException) { ended.incrementAndGet() } }
			Thread.sleep(200)
			f.close()
			reads.join(10_000)
			assertEquals(1, ended.get())
		}
	}

	/** cubic review 5065118060: it read all sections, even if it had found enough. */
	@Test(timeout = 60000) fun aSearchThatHasFoundEnoughIsOver() = Mock().use { mock ->
		val lists = listOf("one.mkv", "one.pdf").map { "{\"files\":[${org.json.JSONObject(file(it))}]}" }; val parts = mock.tell("lists" to JSONArray(lists)).getJSONArray("lists")
		val said = listOf("movies", "other").mapIndexed { i, c -> parts.getJSONObject(i).let { "{\"category\":\"$c\",\"files\":1,\"link\":\"${it.getString("link")}\",\"sha256\":\"${it.getString("sha256")}\"}" } }
		val link = mock.tell("publish" to mapOf("revision" to 0, "text" to "{\"title\":\"In parts\",\"files\":[],\"parts\":[${said.joinToString(",")}]}")).getString("library")
		mock.tell("loseOf" to listOf("d", "p").flatMap { kind -> (0..3).flatMap { i -> (0 until MAX_ATTEMPTS).map { listOf(parts.getJSONObject(1).getString("link"), kind, i, it) } } })
		shelves(mock, link) { s ->
			assertEquals(listOf("one.mkv"), s.search("one", 1, 5000).nodes.map { it.name })
			assertThrows(LibraryException::class.java) { s.search("one", 2, 5000) }
			Unit
		}
	}

	/** cubic review 5065156395: a newer list is found between looking for a section and reading it. */
	@Test(timeout = 60000) fun aSectionThatIsGoneMeanwhileIsJustGone() = Mock().use { mock ->
		fun publish(revision: Int, name: String) = mock.tell("publish" to mapOf("revision" to revision, "text" to "{\"files\":[${org.json.JSONObject(file(name))}]}")).getString("library")
		val link = publish(0, "one.mkv"); var looks = 0
		Shelves(Line(50, 2000) { mock.server() }, { it.name }, { if(++looks == 3) publish(1, "one.pdf"); 0 }, lookAgain = 0).use { s ->
			s.links = listOf(Link.parseAny(link) as LibraryLink)
			val top = s.list(Shelves.TOP).nodes.single().id
			assertEquals(listOf("Movies"), s.list(top).nodes.map { it.name })
			assertThrows(GoneException::class.java) { s.list("$top/Movies") }
			assertEquals(listOf("Other"), s.list(top).nodes.map { it.name })
		}
	}

	/** cubic reviews 5065156406 and 5065156449 */
	@Test(timeout = 60000) fun whatIsNotShownAnyMoreIsForgotten() = Mock().use { mock ->
		val link = mock.tell("publish" to mapOf("revision" to 0, "text" to "{\"files\":[${org.json.JSONObject(file("one.mkv"))}]}")).getString("library")
		shelves(mock, link) { s ->
			val top = s.list(Shelves.TOP).nodes.single().id; val all = s.links
			s.list(top)
			val before = mock.tell().getInt("BODY")
			s.links = all.toList()
			s.list(top)
			assertEquals("it is still known", before, mock.tell().getInt("BODY"))
			s.links = listOf()
			s.links = all
			assertEquals(listOf("Movies"), s.list(top).nodes.map { it.name })
			assertTrue("it is read again", mock.tell().getInt("BODY") > before)
		}
	}

	@Test(timeout = 60000) fun lostListsAreNoEmptyFolders() = Mock().use { mock ->
		val list = "{\"files\":[${org.json.JSONObject(file("one.mkv"))}]}"; val part = mock.tell("lists" to JSONArray(listOf(list))).getJSONArray("lists").getJSONObject(0)
		val catalogue = """{"title":"In parts","files":[],"parts":[{"category":"movies","files":1,"link":"${part.getString("link")}","sha256":"${part.getString("sha256")}"}]}"""
		val link = mock.tell("publish" to mapOf("revision" to 0, "text" to catalogue)).getString("library")
		shelves(mock, link) { s -> assertEquals(listOf("one.mkv"), s.list(s.list(Shelves.TOP).nodes.single().id + "/Movies").nodes.map { it.name }) }
		mock.tell("loseOf" to listOf("d", "p").flatMap { kind -> (0..3).flatMap { i -> (0 until MAX_ATTEMPTS).map { listOf(part.getString("link"), kind, i, it) } } })
		shelves(mock, link) { s ->
			val top = s.list(Shelves.TOP).nodes.single().id
			assertEquals(listOf("Movies"), s.list(top).nodes.map { it.name })
			assertThrows(LibraryException::class.java) { s.list("$top/Movies") }
			Unit
		}
	}
}
