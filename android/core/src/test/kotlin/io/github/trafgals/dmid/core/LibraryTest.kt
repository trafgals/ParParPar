package io.github.trafgals.dmid.core

import java.io.File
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
		fun details(d: Any) = odd { it.first().put("details", d) }!!.files[0].details
		for(bad in listOf(5, "x", JSONObject(), JSONArray(listOf(5)), JSONArray("[[\"a\"]]"), JSONArray("[[\"a\",5]]"), JSONArray("[[\"a\",\"b\",\"c\"]]"),
			JSONArray("[[\"\",\"b\"]]"), JSONArray("[[\"a\",\" \"]]"), JSONArray(listOf(listOf("x".repeat(101), "b"))), JSONArray(listOf(listOf("a", "x".repeat(10001)))))) assertEquals("$bad", 0, details(bad).size)
		assertEquals(100, details(JSONArray(List(200) { listOf("a", "b") })).size)
		for(bad in listOf(5, "x", vectors.getString("link").replace("xl=2500", "xl=1048577"), link.canonical())) assertNull(odd { it.first().put("cover", bad) }!!.files[0].cover)
		for(bad in listOf(-1, 0, 1.5, "5", 1e9)) assertEquals(0L, odd { it.first().put("duration", bad) }!!.files[0].duration)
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
		}
	}
}
