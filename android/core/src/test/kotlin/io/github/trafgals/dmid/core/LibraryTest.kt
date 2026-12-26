package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class LibraryTest {
	private val vectors = JSONObject(File("../../test/fixtures/dmid-vectors.json").readText())
	private val own = vectors.getJSONObject("library")
	private val link = Link.parseAny(own.getString("link")) as LibraryLink
	private val revision = own.getInt("revision")
	private fun bytes(key: String) = own.getString(key).chunked(2).map { it.toInt(16).toByte() }.toByteArray()

	@Test fun librariesAreReadLikeInTheCommandLineTool() {
		assertEquals(own.getString("link"), link.canonical())
		val sealer = Sealer(link)
		for((attempt, id) in own.getJSONArray("messageIds").withIndex()) assertEquals(id, sealer.messageId('h', revision, attempt))
		val head = Library.openHead(link, revision, bytes("head"))!!
		assertEquals(bytes("catalogueGzip").size.toLong(), head.catalogue.length)

		val list = Library.parse(own.getString("catalogue"), revision, "")!!
		assertEquals("Test library", list.title)
		assertEquals(listOf("Owner" to "Field unit 3"), list.details)
		assertEquals(listOf("Cassowary, Bj\u00f6rk\u2019s site", "Reef"), list.files.map { it.title })
		assertEquals(listOf("DJI_0231.mp4", "reef.mov"), list.files.map { it.link.name })
		assertEquals(listOf("Species" to "Southern cassowary", "Species" to "Musky rat-kangaroo", "Note" to "First line\nsecond line"), list.files[0].details)
		assertEquals(listOf(1834L, 0L), list.files.map { it.duration })
		assertNotNull(list.files[0].cover)
		assertNull(list.files[1].cover)
		assertTrue(list.files[0].matches(listOf("bj\u00f6rk", "musky", "0231")))
		assertTrue(!list.files[0].matches(listOf("cassowary", "reef")))
	}

	@Test fun linksOfLibrariesAreToldApart() {
		val text = own.getString("link"); val file = vectors.getString("link")
		assertTrue(Link.parseAny(file) is Link)
		assertThrows(LinkException::class.java) { Link.parse(text) }.let { assertTrue(it.message!!, "library" in it.message!!) }
		assertEquals(link.id, Link.parseAny(text.substringBefore("&dn=")).id)
		assertEquals(text, Link.find("Look ($text)."))
		assertThrows(LinkException::class.java) { Link.parseAny(text.replace("v=1", "v=2")) }.let { assertTrue(it.message!!, "newer version" in it.message!!) }
		assertThrows(LinkException::class.java) { Link.parseAny(text.replace(Regex("library:..."), "library:")) }.let { assertTrue(it.message!!, "43 characters" in it.message!!) }
	}

	@Test fun onlyTheOwnerCanSayWhatIsInIt() {
		val good = bytes("head")
		assertNull("an old one cannot be passed off as a newer one", Library.openHead(link, revision + 1, good))
		for(i in good.indices) assertNull("byte $i changed", Library.openHead(link, revision, good.clone().also { it[i] = (it[i].toInt() xor 1).toByte() }))
		for(n in listOf(0, 1, 65, 66, 67, 100, good.size - 1)) assertNull(Library.openHead(link, revision, good.copyOf(n)))
		assertNull("another library", Library.openHead(LibraryLink(ByteArray(32), ""), revision, good))
	}

	@Test(timeout = 20000) fun oddListsDoNoHarm() {
		fun odd(change: (JSONObject) -> Unit) = Library.parse(JSONObject(own.getString("catalogue")).also(change).toString(), 0, "")
		fun JSONObject.first() = getJSONArray("files").getJSONObject(0)
		for(t in listOf("", "null", "[]", "5", "{", "{}", "{\"files\":5}", "[".repeat(1 shl 20), "{\"a\":".repeat(50000))) assertNull(Library.parse(t, 0, ""))
		assertEquals(0, Library.parse("{\"files\":[null,5,\"x\",{},{\"link\":5},{\"link\":\"https://example.com\"}]}", 0, "")!!.files.size)
		for(bad in listOf(5, JSONObject.NULL, "", "  ", JSONObject())) assertEquals("DJI_0231.mp4", odd { it.first().put("title", bad) }!!.files[0].title)
		assertEquals("abc d" + "x".repeat(495), odd { it.first().put("title", "a\u202eb\u0000c\n d" + "x".repeat(1000)) }!!.files[0].title)
		assertEquals(2, odd { it.getJSONArray("files").put(it.first()) }!!.files.size)
		// cubic review 5058776022: what makes no sense, or is there twice, does not take the place of a file.
		assertEquals(2, odd { o -> o.put("files", JSONArray(List(9000) { JSONObject.NULL } + List(9000) { o.first() } + o.getJSONArray("files").let { all -> List(all.length(), all::get) })) }!!.files.size)
		fun details(d: Any) = odd { it.first().put("details", d) }!!.files[0].details
		for(bad in listOf(5, "x", JSONObject(), JSONArray(listOf(5)), JSONArray("[[\"a\"]]"), JSONArray("[[\"a\",5]]"), JSONArray("[[\"a\",\"b\",\"c\"]]"),
			JSONArray("[[\"\",\"b\"]]"), JSONArray("[[\"a\",\" \"]]"), JSONArray(listOf(listOf("x".repeat(101), "b"))), JSONArray(listOf(listOf("a", "x".repeat(10001)))))) assertEquals("$bad", 0, details(bad).size)
		assertEquals(100, details(JSONArray(List(200) { listOf("a", "b") })).size)
		for(bad in listOf(5, "x", vectors.getString("link").replace("xl=2500", "xl=1048577"), link.canonical())) assertNull(odd { it.first().put("cover", bad) }!!.files[0].cover)
		for(bad in listOf(-1, 0, 1.5, "5", 1e9)) assertEquals(0L, odd { it.first().put("duration", bad) }!!.files[0].duration)
	}

	@Test fun seriesDatesAndPlaces() {
		fun files(vararg what: String) = Library.parse("{\"files\":[" + what.withIndex().joinToString(",") { (i, w) -> "{\"link\":\"${Link(ByteArray(32) { i.toByte() }, 5, 1024, 1, 1, "$i").canonical()}\",$w}" } + "]}", 0, "")!!
		val all = files(""""series":"Reef","season":2,"episode":1""", """"series":"Reef","season":1,"episode":10""", """"series":"Reef","season":1,"episode":9""", """"series":"Reef","season":0,"episode":1""", """"series":"Forest","episode":1""", """"title":"Alone"""")
		assertEquals(listOf("2", "1", "0", "3"), all.parts(Category.OTHER, "Reef").map { it.link.name })
		assertEquals(listOf("1", null, null, null), listOf(2, 3, 4, 5).map { all.after(all.files[it].link.id)?.link?.name })
		// What is in no series is followed by the next such file, but that does not begin by itself.
		val loose = all.files.filter { it.series == null }
		for((i, f) in loose.withIndex()) {
			assertNull(all.after(f.link.id))
			assertSame(loose.getOrNull(i + 1), all.next(f.link.id))
		}
		for(f in all.files) if(f.series != null) assertSame(all.after(f.link.id), all.next(f.link.id))
		assertNull(all.next("another file"))
		assertTrue("found by its number", all.files.filter { it.number != null }.all { it.matches(listOf(it.number!!.lowercase())) })
		assertEquals(listOf("S2 E1", "E1", null), listOf(0, 4, 5).map { all.files[it].number })
		fun said(cards: List<Library.Card>) = cards.map { c -> when(c) {
			is Library.Card.One -> c.file.link.name
			is Library.Card.All -> c.series + c.parts.size
			is Library.Card.Season -> "S" + c.number
		} }
		assertEquals("a series of one part is no series yet", listOf("Reef4", "4", "5"), said(all.cards(Category.OTHER)))
		assertEquals(listOf("S1", "2", "1", "S2", "0", "S0", "3"), said(all.cards(Category.OTHER, "Reef")))
		assertEquals(listOf("4"), said(all.cards(Category.OTHER, "Forest")))
		assertEquals(listOf<String>(), said(all.cards(Category.OTHER, "Gone")))
		assertTrue(all.files[0].matches(listOf("reef")))
		fun one(what: String) = files(what).files.single()
		assertNull(one(""""season":2,"episode":3""").number)
		for(bad in listOf("-1", "1.5", "\"1\"", "100001", "null")) assertNull(one(""""series":"A","season":$bad""").season)
		for(good in listOf("2026-05-03", "2026-05-03T14:22", "2026-05-03T14:22:05")) assertEquals(good, one(""""date":"$good"""").date)
		for(bad in listOf("2026-02-30", "2026-5-3", "2026-05-03T24:00", "2026-05-03 14:22", "")) assertNull(one(""""date":"$bad"""").date)
		assertEquals(Pair(-16.5, 145.0), one(""""place":[-16.5,145]""").place)
		for(bad in listOf("[91,0]", "[0,181]", "[0]", "[0,0,0]", "[\"1\",2]", "5")) assertNull(one(""""place":$bad""").place)
		val sha = "ab".repeat(32)
		assertEquals("2.10", one(""""release":{"for":"android","version":"2.10","sha256":"$sha"}""").release!!.version)
		for(bad in listOf("5", "{}", """{"for":"Android","version":"1","sha256":"$sha"}""", """{"for":"android","version":"1-2","sha256":"$sha"}""", """{"for":"android","version":"1","sha256":"x"}""")) assertNull(one(""""release":$bad""").release)
	}

	private fun entry(name: String, more: String = "") = "{\"link\":\"${Link(Library.sha256(name.toByteArray()), 5, 1024, 1, 1, name).canonical()}\"$more}"
	private fun entries(vararg all: String) = "{\"files\":[${all.joinToString(",")}]}"

	@Test fun everyFileIsInASection() {
		val videos = listOf("mp4", "m4v", "mov", "webm", "mkv", "ts", "mts", "m2ts", "avi", "mpg", "mpeg", "ogv", "mxf", "wmv", "asf", "flv", "3gp", "dv", "vob", "insv", "lrv", "mjpg", "mjpeg", "h264", "h265", "hevc")
		val sounds = listOf("mp3", "m4a", "m4b", "aac", "wav", "flac", "ogg", "oga", "opus")
		// The protocol says so, and readers of all kinds have to agree.
		val said = File("../../docs/dmid/PROTOCOL.md").readText().substringAfter("### Sections").substringBefore("Everything else").split("are music")
		fun named(s: String) = Regex("`(\\w+)`").findAll(s).map { it.groupValues[1] }.filter { it != "category" }.toList()
		assertEquals(listOf(sounds, videos), listOf(named(said[0]), named(said[1]) - "series"))
		for(v in videos) assertEquals(v, listOf(Category.TV, Category.MOVIES), listOf(Category.usual("a.$v", "Reef"), Category.usual("a.${v.uppercase()}", null)))
		for(s in sounds) for(series in listOf("Reef", null)) assertEquals(s, Category.MUSIC, Category.usual("a.$s", series))
		for(o in listOf("a.pdf", "mp4", "", "a.mp4.zip", "a.srt", "a.jpg")) assertEquals(o, Category.OTHER, Category.usual(o, "Reef"))

		val all = Library.parse(entries(entry("1.mp4"), entry("2.mp3", ",\"series\":\"Reef\""), entry("3.mp4", ",\"series\":\"Reef\""), entry("4.mp4", ",\"series\":\"Reef\""), entry("5.pdf"),
			entry("6.mp4", ",\"category\":\"other\""), entry("7.pdf", ",\"category\":\"tv\",\"series\":\"Reef\""), entry("8.mp4", ",\"category\":\"Music\""), entry("9.mp4", ",\"category\":5")), 0, "")!!
		fun names(files: List<LibraryFile>) = files.joinToString("") { it.link.name.take(1) }
		assertEquals(listOf("TV 3", "MOVIES 3", "MUSIC 1", "OTHER 2"), all.sections.map { "${it.category} ${it.size}" })
		assertTrue(all.sections.all { it.read && it.problem == null })
		assertEquals(listOf("347", "189", "2", "56"), Category.entries.map { names(all.files(it)) })
		assertEquals("an album is not a part of the series with the same name", listOf("347", "2"), listOf(Category.TV, Category.MUSIC).map { names(all.parts(it, "Reef")) })
		assertEquals("8", names(listOf(all.next(all.files[0].link.id)!!)))
	}

	@Test fun oddPartsOfALongListAreLeftOut() {
		val good = JSONObject().put("category", "music").put("files", 10000).put("link", vectors.getString("link")).put("sha256", "ab".repeat(32))
		fun parts(vararg all: Any?) = Library.parse(JSONObject().put("files", JSONArray()).put("parts", JSONArray(all.toList())).toString(), 0, "")!!.sections.map { Pair(it.category, it.size) }
		fun with(key: String, value: Any?) = JSONObject(good.toString()).put(key, value ?: JSONObject.NULL)
		assertEquals(listOf(Pair(Category.MUSIC, 10000)), parts(good))
		for(bad in listOf(null, 5, "x", JSONArray(), JSONObject(), with("category", "Music"), with("category", "books"), with("files", 0), with("files", 10001), with("files", 1.5), with("files", "5"), with("link", "x"),
			with("link", link.canonical()), with("link", vectors.getString("link").replace(Regex("xl=\\d+"), "xl=8388609")), with("sha256", "x"), with("sha256", null))) assertEquals("$bad", listOf<Any>(), parts(bad))
		assertEquals("no more than there may be", listOf(Pair(Category.MUSIC, 50000)), parts(*Array(9) { good }))
		// cubic review 5058286448: those in the list itself count as well.
		val own = JSONObject().put("files", JSONArray(entries(entry("1.mp3"), entry("2.mp4")).let(::JSONObject).getJSONArray("files"))).put("parts", JSONArray(List(5) { good } + List(5) { with("category", "other") })).toString()
		assertEquals(listOf(Pair(Category.MOVIES, 1), Pair(Category.MUSIC, 40001), Pair(Category.OTHER, 50000)), Library.parse(own, 0, "")!!.sections.map { Pair(it.category, it.size) })
		assertEquals(listOf(Pair(Category.OTHER, 200)), parts(*Array(300) { with("files", 1).put("category", "other") }))
		assertEquals(0, Library.parse("{\"files\":[],\"parts\":5}", 0, "")!!.size)
	}

	@Test fun ofALongListOnlyWhatIsNeededIsRead() = Mock(ByteArray(1000), "{}").use<Mock, Unit> { mock ->
		fun publish(revision: Int, vararg parts: Pair<String, String>): List<JSONObject> {
			val posted = mock.tell("lists" to JSONArray(parts.map { it.second })).getJSONArray("lists")
			val named = parts.mapIndexed { i, (category, text) -> posted.getJSONObject(i).put("category", category).put("files", JSONObject(text).getJSONArray("files").length()) }
			shared = mock.tell("publish" to JSONObject().put("revision", revision).put("text", JSONObject().put("title", "Everything").put("files", JSONArray()).put("parts", JSONArray(named)).toString())).getString("library")
			return named
		}
		val films = entries(entry("a.mp4"), entry("b.mp4", ",\"category\":\"music\"")); val more = entries(entry("c.mp4"), entry("a.mp4")); val songs = entries(entry("d.mp3"), entry("e.mp3"))
		val posted = publish(0, "movies" to films, "movies" to more, "music" to songs)
		val library = Link.parseAny(shared!!) as LibraryLink
		fun Library.said() = sections.joinToString { "${it.category} ${it.size}" + if(it.read) "" else "?" } + files.joinToString("") { " " + it.link.name.take(1) }
		Pool(mock.server()).use { pool ->
			val first = Library.fetch(library, pool, 0, null) { true }
			assertEquals("MOVIES 4?, MUSIC 2?", first.said())
			assertEquals(6, first.size)
			val seen = first.with(Category.MOVIES, pool) { true }
			assertEquals("in the section of their list, and none of them twice", "MOVIES 3, MUSIC 2? a b c", seen.said())
			assertSame(seen, seen.with(Category.MOVIES, pool) { true })
			assertSame("there is no such section", seen, seen.with(Category.TV, pool) { true })
			// Nothing has to be read again, whatever was looked at in between.
			mock.tell("loseOf" to JSONArray(posted.take(2).flatMap { p -> (0..7).map { listOf(p.getString("link"), "d", it, 0) } }))
			val song = Link.parse(JSONObject(songs).getJSONArray("files").getJSONObject(1).getString("link"))
			val heard = seen.around(song, pool) { true }
			assertEquals("MOVIES 4?, MUSIC 2 d e", heard.said())
			assertSame(heard, heard.around(song, pool) { true })
			assertEquals("MOVIES 3, MUSIC 2? a b c", heard.with(Category.MOVIES, pool) { true }.said())
			assertSame("no such file", heard, heard.around(Link(ByteArray(32), 5, 1024, 1, 1, "x.mp4"), pool) { true })
			// Not after a change either, except for what is new.
			publish(1, "movies" to entries(entry("n.mp4")), "music" to songs)
			val now = Library.fetch(library, pool, 0, heard) { true }
			assertEquals("MOVIES 1?, MUSIC 2 d e", now.said())
			assertEquals("MOVIES 1, MUSIC 2? n", now.with(Category.MOVIES, pool) { true }.said())

			// A lost part is no reason to hide the others.
			val again = publish(2, "tv" to films, "tv" to more, "other" to "[]".let { entries(entry("x.pdf")) })
			mock.tell("loseOf" to JSONArray((0..7).map { listOf(again[0].getString("link"), "d", it, 0) } + (0..3).map { listOf(again[0].getString("link"), "p", it, 0) }))
			val hurt = Library.fetch(library, pool, 0, null) { true }.with(Category.TV, pool) { true }
			assertEquals("TV 4, OTHER 1? c a", hurt.said())
			assertTrue(hurt.sections[0].problem!!, "lost" in hurt.sections[0].problem!!)
			// No more than what was said: otherwise it would not matter how many there may be.
			val sum = mock.tell("lists" to JSONArray(listOf(films))).getJSONArray("lists").getJSONObject(0).put("category", "movies").put("files", 1)
			mock.tell("publish" to JSONObject().put("revision", 3).put("text", JSONObject().put("files", JSONArray()).put("parts", JSONArray(listOf(sum))).toString()))
			assertEquals("MOVIES 1 a", Library.fetch(library, pool, 0, null) { true }.with(Category.MOVIES, pool) { true }.said())
			// cubic review 5058504349: what comes later does not take the place of something that does not count.
			val same = JSONArray(JSONObject(films).getJSONArray("files").let { all -> listOf(all[0], all[0], all[1]) })
			val twice = mock.tell("lists" to JSONArray(listOf(JSONObject().put("files", same).toString()))).getJSONArray("lists").getJSONObject(0).put("category", "movies").put("files", 2)
			mock.tell("publish" to JSONObject().put("revision", 4).put("text", JSONObject().put("files", JSONArray()).put("parts", JSONArray(listOf(twice))).toString()))
			assertEquals("MOVIES 1 a", Library.fetch(library, pool, 0, null) { true }.with(Category.MOVIES, pool) { true }.said())
			// 5058776004: the same part again, of which more counts now.
			val short = Library.fetch(library, pool, 0, null) { true }.with(Category.MOVIES, pool) { true }
			mock.tell("publish" to JSONObject().put("revision", 5).put("text", JSONObject().put("files", JSONArray()).put("parts", JSONArray(listOf(JSONObject(twice.toString()).put("files", 3)))).toString()))
			assertEquals("MOVIES 2 a b", Library.fetch(library, pool, 0, short) { true }.with(Category.MOVIES, pool) { true }.said())
			// 5058504353: a new version of the app can be in any section.
			fun apk(version: String, n: Int) = JSONObject().put("files", JSONArray(listOf(JSONObject().put("link", Link(ByteArray(32) { n.toByte() }, 5, 1024, 1, 1, "dmid.apk").canonical())
				.put("release", JSONObject().put("for", "android").put("version", version).put("sha256", "ab".repeat(32)))))).toString()
			val lists = mock.tell("lists" to JSONArray(listOf(apk("3.1", 1), apk("3.2", 2), apk("3.0", 3)))).getJSONArray("lists")
			val anywhere = listOf("movies", "tv", "other").mapIndexed { i, c -> lists.getJSONObject(i).put("category", c).put("files", 1) }
			mock.tell("publish" to JSONObject().put("revision", 6).put("text", JSONObject().put("files", JSONArray()).put("parts", JSONArray(anywhere)).toString()))
			assertEquals("3.2", Updates.find(library, pool, "android", "2.2")!!.version)
			assertNull(Updates.find(library, pool, "android", "3.2"))
			// 5058775991: if a section is lost, there could be one in it.
			mock.tell("loseOf" to JSONArray((0..7).map { listOf(lists.getJSONObject(1).getString("link"), "d", it, 0) } + (0..3).map { listOf(lists.getJSONObject(1).getString("link"), "p", it, 0) }))
			assertEquals("3.1", Updates.find(library, pool, "android", "2.2")!!.version)
			assertThrows(IOException::class.java) { Updates.find(library, pool, "android", "3.2") }.let { assertTrue(it.message!!, "lost" in it.message!!) }
			// But a server that does not answer says nothing about it.
			mock.tell("refuse" to "400 out of order")
			assertThrows(NntpException::class.java) { hurt.with(Category.OTHER, pool) { true } }
		}
	}
	private var shared: String? = null

	/** docs/dmid/PROTOCOL.md section 11 */
	@Test fun albums() {
		fun song(name: String, more: String) = "{\"link\":\"${Link(ByteArray(32) { name.hashCode().toByte() }, 5, 1024, 1, 1, name).canonical()}\",\"title\":\"${name.substringBefore('.')}\"$more}"
		val all = Library.parse("{\"files\":[" + listOf(song("b.mp3", ",\"series\":\"Reef\",\"season\":2,\"episode\":1,\"artist\":\" The  Herons \",\"details\":[[\"Year\",\"1929\"],[\"Key\",\"C\"]]"),
			song("a.FLAC", ",\"series\":\"Reef\",\"season\":1,\"episode\":1,\"artist\":\"The Herons feat. Ibis\",\"details\":[[\"Year\",\"1929\"]]"), song("film.mp4", ""), song("x.ogg", ""), song("photo.jpg", ""), song("y.opus", ",\"artist\":5")).joinToString(",") + "]}", 0, "")!!
		fun id(title: String) = all.files.first { it.title == title }.link.id
		val album = all.parts(Category.MUSIC, "Reef")
		assertEquals(listOf("Disc 1, Track 1", "Disc 2, Track 1"), album.map { it.number })
		assertEquals(listOf("The Herons feat. Ibis", "The Herons", null, null), (album + all.files.takeLast(1) + all.files[2]).map { it.artist })
		assertEquals("The Herons", Library.artist(album))
		fun by(vararg names: String?) = Library.artist(names.map { LibraryFile(album[0].link, "", null, listOf(), 0, artist = it) })
		assertEquals(listOf("", "A", "A", null, null), listOf(by(null, null), by("A", null), by("A & B", "A"), by("Ab", "A"), by("A", "B")))
		assertEquals(listOf("Year" to "1929"), Library.common(album))
		assertTrue(Library.isAlbum(album) && !Library.isAlbum(all.files) && !Library.isAlbum(listOf()))
		// One after the other without asking, but a film does not follow a song.
		assertEquals("b", all.after(id("a"))!!.title)
		assertNull(all.after(id("b")))
		assertEquals(listOf(null, "y", null), listOf("film", "x", "y").map { all.next(id(it))?.title })
		assertNull(all.after(id("film")))
		assertEquals("y", all.after(id("x"))!!.title)
		assertEquals(listOf("a", "b"), all.songs(id("b")).map { it.title })
		assertEquals(listOf("x", "y"), all.songs(id("x")).map { it.title })
		assertEquals(listOf<LibraryFile>(), all.songs("nothing"))
		// cubic review 5058286312: a series with a film in it is no album, so its songs are no queue.
		val mixed = Library.parse("{\"files\":[" + listOf("c.mp3", "d.mp3", "e.mp4").joinToString(",") { song(it, ",\"series\":\"Reef\",\"category\":\"tv\"") } + "]}", 0, "")!!
		assertEquals(listOf(listOf("c"), listOf()), listOf("c", "e").map { t -> mixed.songs(mixed.files.first { it.title == t }.link.id).map { it.title } })
		assertTrue(all.files.first { it.title == "b" }.matches(listOf("herons")))
		assertEquals(listOf(true, true, true, false, false, false), listOf("a.MP3", "b.m4b", "c.oga ", "mp3", "a.mp3.mp4", "").map(Names::isSound))
		// cubic review 5058286251: such a name has no ending, as in lib/dmid.
		assertEquals(listOf(false, false, false, true), listOf(".mp3", " ..mp3", ".mp4", ".a.mp3.").map(Names::isSound))
		assertEquals(listOf(Category.OTHER, Category.OTHER, Category.MOVIES), listOf(".mp3", ".wmv", ".a.wmv").map { Category.usual(it, null) })
	}

	@Test fun newVersionsOfTheAppAreFound() {
		fun release(system: String, version: String, n: Int) = LibraryFile(Link(ByteArray(32) { n.toByte() }, 5, 1024, 1, 1, ""), "", null, listOf("New" to version), 0, release = Release(system, version, Library.sha256("app".toByteArray()).joinToString("") { "%02x".format(it) }))
		val all = Library(0, "", null, listOf(), listOf(release("android", "2.9", 1), release("tv", "9.0", 2), release("android", "2.10", 3), release("android", "2.2", 4)))
		assertEquals("2.10", Updates.newest(all, "android", "2.2")!!.version)
		assertNull(Updates.newest(all, "android", "2.10"))
		assertNull(Updates.newest(all, "android", "2.10.0"))
		assertNull(Updates.newest(all, "win-x64", "1.0"))
		val file = File.createTempFile("dmid", ".apk"); val found = Updates.newest(all, "android", "1")!!
		file.writeText("app")
		Updates.prove(found, file)
		file.writeText("something else")
		assertThrows(java.io.IOException::class.java) { Updates.prove(found, file) }
		assertTrue("nobody can install it", !file.exists())
	}

	@Test fun theNewestListIsFoundAndRepaired() = Mock(ByteArray(1000), "{}").use<Mock, Unit> { mock ->
		fun publish(revision: Int, title: String) = mock.tell("publish" to JSONObject().put("revision", revision)
			.put("text", JSONObject().put("title", title).put("files", JSONArray().put(JSONObject().put("title", "A").put("link", mock.link.canonical()))).toString()))
		val shared = publish(0, "First").getString("library")
		val library = Link.parseAny(shared) as LibraryLink
		Pool(mock.server()).use { pool ->
			val first = Library.fetch(library, pool, 0, null) { true }
			assertEquals(listOf(0, "First", "A"), listOf(first.revision, first.title, first.files[0].title))
			assertEquals(mock.link.id, first.files[0].link.id)
			assertSame("nothing has changed", first, Library.fetch(library, pool, 0, first) { true })

			publish(1, "")
			assertEquals("Name in the link", Library.fetch(library, pool, 0, first) { true }.title)
			// A long way ahead, and only the last copy is left.
			for(n in listOf(257, 289, 293, 297)) publish(n, "On the way")
			val catalogue = publish(301, "Later").getString("catalogue")
			mock.tell("loseOf" to JSONArray((0..1).map { listOf(shared, "h", 301, it) } + listOf(listOf(catalogue, "d", 0, 0), listOf(catalogue, "p", 0, 0))))
			for(known in listOf(0, 1, 301)) assertEquals("Later", Library.fetch(library, pool, known, null) { true }.title)
			// What was known is gone: that is no reason to give up.
			assertEquals("Later", Library.fetch(library, pool, 4000, null) { true }.title)

			mock.tell("loseOf" to JSONArray((1..3).map { listOf(catalogue, "p", it, 0) }))
			assertThrows(LibraryException::class.java) { Library.fetch(library, pool, 0, null) { true } }.let { assertTrue(it.message!!, "lost" in it.message!!) }
		}
	}

	/** Review 6486064016: the number was all that was compared, so viewers kept the old list. */
	@Test fun anotherListUnderTheSameNumberIsSeen() = Mock(ByteArray(1000), "{}").use<Mock, Unit> { mock ->
		fun publish(title: String) = mock.tell("publish" to JSONObject().put("revision", 0).put("text", """{"title":"$title","files":[]}""")).getString("library")
		val shared = publish("First"); val library = Link.parseAny(shared) as LibraryLink
		Pool(mock.server()).use { pool ->
			val first = Library.fetch(library, pool, 0, null) { true }
			assertEquals("First", first.title)
			// The articles of the first one are gone, so its owner can use the number again.
			mock.tell("loseOf" to JSONArray((0 until MAX_ATTEMPTS).map { listOf(shared, "h", 0, it) }))
			publish("Second")
			val second = Library.fetch(library, pool, 0, first) { true }
			assertEquals(listOf(0, "Second"), listOf(second.revision, second.title))
			assertSame(second, Library.fetch(library, pool, 0, second) { true })
		}
	}

	@Test fun anEmptyServerIsNotTheSameAsAServerProblem() = Mock(ByteArray(1000), "{}").use<Mock, Unit> { mock ->
		Pool(mock.server()).use { pool ->
			assertThrows(LibraryException::class.java) { Library.fetch(link, pool, 0, null) { true } }.let { assertTrue(it.message!!, "Nothing was found" in it.message!!) }
			mock.tell("refuse" to "400 out of order")
			assertThrows(NntpException::class.java) { Library.fetch(link, pool, 0, null) { true } }
			// cubic review 5057883424: what was wrong while it looked near the number that it knew counts too.
			mock.tell("refuse" to null, "refuseSome" to mapOf("of" to listOf(listOf(link.canonical(), "h", 7, 0)), "line" to "400 out of order"))
			assertThrows(NntpException::class.java) { Library.fetch(link, pool, 7, null) { true } }
			mock.tell("refuse" to null)
			assertThrows(LibraryException::class.java) { Library.fetch(link, pool, 7, null) { true } }
		}
	}
}
