package io.github.trafgals.dmid.core

import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.Random
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
	private val vectors = JSONObject(File("../../test/fixtures/dmid-vectors.json").readText())
	private val text = vectors.getString("link")

	@Test fun messageIdsMatchTheTestVectors() {
		val sealer = Sealer(Link.parse(text))
		val ids = vectors.getJSONArray("messageIds")
		assertTrue(ids.length() > 0)
		for(i in 0 until ids.length()) ids.getJSONObject(i).run {
			assertEquals(getString("id"), sealer.messageId(getString("type")[0], getInt("index"), getInt("attempt")))
		}
	}

	private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

	@Test fun articlesMatchTheTestVectors() {
		val link = Link.parse(text); val layout = Layout(link); val sealer = Sealer(link)
		val file = vectors.getString("file").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
		fun chunk(i: Int) = file.copyOfRange(i * link.chunkSize, i * link.chunkSize + layout.chunkLength(i))
		val articles = vectors.getJSONArray("articles")
		assertEquals(layout.articles, articles.length())
		for(i in 0 until articles.length()) articles.getJSONObject(i).run {
			val type = getString("type")[0]; val index = getInt("index")
			val plain = if(type == 'd') chunk(index) else ByteArray(layout.blockLength(index / 2)).also { out ->
				val mixer = Repair.parity(link.groupData, link.groupRepair, out.size)
				// The order does not matter.
				for(j in layout.groupCount(index / 2) - 1 downTo 0) chunk(index / 2 * 2 + j).let { mixer.add(j, it, 0, it.size) }
				mixer.copy(index % 2, out, 0)
			}
			assertEquals(getInt("length"), plain.size)
			assertEquals(plain.size, layout.articleLength(type, index))
			assertEquals("$type$index", getString("plainSha256"), sha256(plain))
			val sealed = sealer.seal(type, index, plain)
			assertEquals("$type$index", getString("sealedSha256"), sha256(sealed))
			assertArrayEquals(plain, sealer.open(type, index, sealed))
			assertNull(sealer.open(type, index + 1, sealed))
		}
	}

	@Test fun versionListsMatchTheTestVector() {
		val link = Link.parse(text); val list = vectors.getJSONObject("list"); val expected = list.getString("text")
		assertEquals(expected, VersionList.parse(expected, link)!!.format(20))
		assertEquals(list.getString("sealedSha256"), sha256(Sealer(link).seal('m', 0, expected.toByteArray())))
		assertEquals(list.getString("id"), Sealer(link).messageId('m', 0, 0))
		val without = Regex(""""stills":\{.*?},""").replace(expected, "")
		assertEquals(without, VersionList.parse(without, link)!!.format(20))
	}

	@Test fun newLinksAreUniqueAndCanBeReadBack() {
		val link = Link.create(5_000_000_000, "W\u00e4l der & Co (1)+.mp4")
		assertEquals(listOf(768000, 64, 4), listOf(link.chunkSize, link.groupData, link.groupRepair))
		val again = Link.parse(link.canonical())
		assertEquals(link.name, again.name)
		assertEquals(link.canonical(), again.canonical())
		assertTrue(link.id != Link.create(5_000_000_000, "").id)
		for((length, shape) in listOf(0L to Shape.ORIGINAL, 1L to Shape(1000, 1, 1), 1L to Shape(1024, 257, 1), 1L to Shape(4 shl 20, 60, 5), (1L shl 53) - 1 to Shape(1024, 1, 1)))
			assertThrows("$length", IllegalArgumentException::class.java) { Link.create(length, "", shape) }
	}

	@Test fun layoutsNumberAllArticles() {
		val layout = Layout(Link.create(1024L * 21 + 5, "", Shape(1024, 8, 3))) // 22 parts, 3 groups
		assertEquals(22 + 9, layout.articles)
		for(n in 0 until layout.articles) assertEquals(n, layout.number(layout.type(n), layout.index(n)))
		assertEquals(5, layout.articleLength(21))
		assertEquals(listOf(0L..2047L, 5 * 1024L..21 * 1024L + 4), layout.ranges(listOf(21, 1, 0) + (5..20)))
		assertEquals(emptyList<LongRange>(), layout.ranges(emptyList()))
	}

	@Test fun rebuildsFromBlocksInAnyOrder() {
		val random = Random(3); val length = 8 * 1024
		// One is short, as the last of a file can be. And more than the largest group of an ordinary file.
		for((count, groupRepair) in listOf(1 to 2, 5 to 3, 200 to 64)) {
			val data = List(count) { ByteArray(if(it == count - 1) 1001 else length).also(random::nextBytes) }
			val parity = Repair.parity(256, groupRepair, length)
			data.indices.shuffled(random).forEach { parity.add(it, data[it], 0, data[it].size) }
			val repairs = List(groupRepair) { r -> ByteArray(length).also { parity.copy(r, it, 0) } }
			val missing = data.indices.shuffled(random).take(minOf(count, groupRepair)).sorted()
			val rows = repairs.indices.shuffled(random).take(missing.size)
			val rebuild = Repair.mixer(256, missing, rows.map { 256 + it }, missing, length)
			for(r in rows) rebuild.add(256 + r, repairs[r], 0, length)
			for(j in data.indices - missing.toSet()) rebuild.add(j, data[j], 0, data[j].size)
			missing.forEachIndexed { i, j ->
				val out = ByteArray(length + 3)
				rebuild.copy(i, out, 3)
				assertArrayEquals("$count: $j", data[j].copyOf(length), out.copyOfRange(3, length + 3))
			}
		}
	}

	@Test fun yEncEncodesWhatItDecodes() {
		val random = Random(5)
		// Every byte at every place that matters: the start and the end of a line, and the end of the article.
		for(n in listOf(1, 2, 127, 128, 129, 255, 256, 257, 40_000)) for(b in 0..256) {
			val data = ByteArray(n) { if(b == 256) random.nextInt().toByte() else b.toByte() }
			if(n == 40_000 && b % 32 != 0) continue
			val out = ByteArrayOutputStream(); val told = ArrayList<Int>()
			YEnc.encode(data, n, "name", out, told::add)
			val text = out.toByteArray()
			assertArrayEquals("$n times $b", data, YEnc.decode(text, text.size))
			assertEquals(n, told.last())
			assertEquals(told.sorted(), told)
			for(line in String(text, Charsets.ISO_8859_1).split("\r\n")) {
				assertTrue(line.length <= 129 || line.startsWith("=y"))
				assertTrue('\n' !in line && '\r' !in line && '\u0000' !in line && !line.startsWith("."))
			}
		}
	}

	@Test fun postingSettingsCannotCarryHeaders() {
		for(group in listOf("a b", "", "a,b", "a\r\nX: y", ".a", "-a")) assertThrows(group, IllegalArgumentException::class.java) { Posting(listOf("alt.ok", group)) }
		for(from in listOf("", "nobody", "a@b\r\nX: y", "a@b\u0000")) assertThrows(from, IllegalArgumentException::class.java) { Posting(listOf("alt.ok"), from) }
		assertThrows(IllegalArgumentException::class.java) { Posting(emptyList()) }
		Posting(listOf("alt.binaries.test", "a.b-c_d+e"), "W\u00e4l <a@b>")
	}

	@Test fun linksAreReadLikeInTheCommandLineTool() {
		val l = Link.parse("  $text\n")
		assertEquals(2500L, l.length)
		assertEquals(listOf(1024, 2, 2), listOf(l.chunkSize, l.groupData, l.groupRepair))
		assertEquals(l.canonical(), Link.parse(l.canonical()).canonical())
		// Parameters may come in any order, escaped or not, with unknown ones between.
		val (head, tail) = text.substringAfter("magnet:?").split("&", limit = 2)
		assertEquals(l.id, Link.parse("MAGNET:?x=1&$tail&" + head.replace(":", "%3A")).id)
		// The name is only for display, whatever is in it.
		assertEquals("W\u00e4l der.mp4", Link.parse(text.replace(Regex("dn=.*"), "dn=W%C3%A4l+der.mp4")).name)
		assertEquals("%zz%", Link.parse(text.replace(Regex("dn=.*"), "dn=%zz%")).name)
		assertEquals("\ud83d\udc0b%2", Link.parse(text.replace(Regex("dn=.*"), "dn=\ud83d\udc0b%2")).name)
	}

	@Test fun badLinksAreRefusedWithAReason() {
		fun bad(link: String, reason: String) {
			val e = assertThrows(link, LinkException::class.java) { Link.parse(link) }
			assertTrue(e.message!!, reason in e.message!!)
		}
		bad("hello", "not a DMID link")
		bad("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", "another kind")
		bad(text.replace("v=1", "v=2"), "newer version")
		bad(text.replace("&gp=2", ""), "\"gp\" is missing")
		bad("$text&xl=2500", "more than once")
		bad(text.replace("urn:dmid:A", "urn:dmid:"), "43 characters")
		bad(text.replace("Hh8&", "Hh9&"), "43 characters") // unused bits set
		for(p in listOf("xl=0", "xl=9007199254740992", "cs=1000", "cs=1023", "cs=1028", "cs=8388608", "gs=0", "gs=257", "gp=65")) {
			val key = p.substringBefore('=')
			bad(text.replace(Regex("([?&])$key=[0-9]+"), "$1$p"), "out of range")
		}
		for(p in listOf("xl=-1", "xl=01", "xl=1e3", "xl=", "cs=0x400"))
			bad(text.replace(Regex("([?&])${p.substringBefore('=')}=[0-9]+"), "$1$p"), "not a number")
		bad(text.replace("xl=2500", "xl=9007199254740991"), "too large")
	}

	@Test fun linksAreFoundInSharedText() {
		assertEquals(text, Link.find("Look at this:\n$text\nBye"))
		assertNull(Link.find("magnet:?xt=urn:btih:0123 and https://example.org"))
		// Punctuation after the link is not part of it (review 5025012166).
		val bare = text.substringBefore("&dn=")
		for(after in listOf(".", ",", ")", ").", "!", "'", "\u201d", "\">", ">")) {
			assertEquals(bare, Link.find("Look (at \"this: <$bare$after"))
			assertEquals(Link.parse(bare).id, Link.parse(Link.find("$bare$after Bye")!!).id)
		}
		// But it can be the end of a name.
		for(name in listOf("clip%20(1)", "Look!", "a.mp4")) for(after in listOf("", ".", ").", ")", "\u201d,"))
			assertEquals("$bare&dn=$name", Link.find("(See $bare&dn=$name$after"))
	}

	@Test(timeout = 5000) fun oddTextDoesNotTakeLong() { // review 5025425762
		val bare = text.substringBefore("&dn=")
		for(odd in listOf(")", ".", "().", "magnet:?", "urn:dmid:")) {
			Link.find(bare + odd.repeat(1_000_000 / odd.length))
			Link.find(odd.repeat(1_000_000 / odd.length))
		}
	}

	@Test fun repairNeedsLittleMoreMemoryThanItsResult() { // review 5025012026
		val threads = java.lang.management.ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
		fun used(length: Int): Double {
			val blocks = List(4) { if(it == 3) ByteArray(length) else null }
			val repairs = (0 until 3).associateWith { ByteArray(length) }
			val before = threads.currentThreadAllocatedBytes
			assertEquals(3, Repair.reconstruct(blocks, repairs, 4, length).size)
			return (threads.currentThreadAllocatedBytes - before).toDouble() / length
		}
		used(1024) // the first time, classes are loaded
		val used = used(1 shl 20)
		assertTrue("$used blocks", used < 4.5) // three results and one in the making
	}

	@Test fun yEncDecodesWhatServersSend() {
		fun decode(s: String) = s.toByteArray(Charsets.ISO_8859_1).let { YEnc.decode(it, it.size) }?.map { it.toInt() and 255 }
		// 4 is ".", which is doubled at the start of a line.
		assertEquals(listOf(4, 5, 214), decode("=ybegin line=128 size=3 name=a b\r\n../=@\r\n=yend size=3\r\n"))
		assertEquals(listOf(4), decode("text\r\n=ybegin line=128 size=1 name=x\r\n=ypart begin=1 end=1\r\n..\r\n=yend size=1\r\n"))
		assertNull(decode("=ybegin line=128 size=3 name=x\r\n../=@\r\n"))               // cut off
		assertNull(decode("=ybegin line=128 size=4 name=x\r\n../=@\r\n=yend size=4\r\n")) // too short
		assertNull(decode("=ybegin line=128 size=2 name=x\r\n../=@\r\n=yend size=2\r\n")) // too long
		assertNull(decode("=ybegin line=128 size=999999999 name=x\r\n"))
		assertNull(decode("nothing here\r\n"))
		assertNull(decode(""))
	}

	@Test fun fieldArithmetic() {
		val random = Random(1)
		repeat(50) {
			val a = random.nextLong(); val b = random.nextLong(); val c = random.nextLong()
			assertEquals(Repair.mul(a, b), Repair.mul(b, a))
			assertEquals(Repair.mul(a, b xor c), Repair.mul(a, b) xor Repair.mul(a, c))
			if(a != 0L) assertEquals(1L, Repair.mul(a, Repair.inv(a)))
		}
		assertEquals(0x1BL, Repair.mul(Long.MIN_VALUE, 2L)) // x^64 = x^4 + x^3 + x + 1
	}

	@Test fun serverSettingsCannotCarryCommands() {
		for(bad in listOf("a\r\nQUIT", "a\u0000")) {
			assertThrows(IllegalArgumentException::class.java) { Server("h", 563, true, bad, "", 4) }
			assertThrows(IllegalArgumentException::class.java) { Server("h", 563, true, "u", bad, 4) }
		}
		assertThrows(IllegalArgumentException::class.java) { Server("news example", 563, true, "", "", 4) }
		assertArrayEquals(intArrayOf(563), intArrayOf(Server("h", 563, true, "", "", 4).port))
	}
}
