package io.github.trafgals.dmid.core

import java.io.File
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
