package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.Collections
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NamesTest {
	@Test fun namesCanBeUsedAnywhere() {
		assertEquals("Low tide, no. 2.mp4", Names.safe("Low tide, no. 2.mp4"))
		assertEquals("a_b_c_.._etc.mp4", Names.safe("a/b:c\\../etc.mp4"))
		assertEquals("two lines.mkv", Names.safe("two\nlines.mkv"))
		assertEquals("hidden", Names.safe("..hidden. "))
		assertEquals("", Names.safe(" ... "))
		val long = Names.safe("x".repeat(300) + ".mp4")
		assertEquals(124, long.length)
		assertTrue(long.endsWith("x.mp4"))
	}

	/** Review 6490821420. */
	@Test fun aNameSaysWhatIsInTheFile() {
		val known = { name: String -> name.substringAfterLast('.', "").lowercase() in setOf("mp4", "mov") }
		assertEquals("clip.mp4", Names.complete("clip", "mp4", known))
		assertEquals("clip.MP4", Names.complete("clip.MP4", "mp4", known))
		assertEquals("clip.mov", Names.complete("clip.mov", "mp4", known))
		assertEquals("dive 2.12.mp4", Names.complete("dive 2.12", "mp4", known))
		assertEquals("notes", Names.complete("notes", null, known))
	}

	/** Review 6490821420. */
	@Test(timeout = 30000) fun severalThreadsCanReplaceAFile() {
		val folder = Files.createTempDirectory("dmid").toFile(); val file = File(folder, "picture.jpg"); val wrong = Collections.synchronizedList(ArrayList<String>())
		try {
			val all = (0 until 6).map { i ->
				thread {
					repeat(150) { n ->
						val text = ByteArray(20000 + 1000 * i) { ('a'.code + i).toByte() }
						try { file.replace { it.write(text, 0, 9000); it.write(text, 9000, text.size - 9000) } } catch(e: IOException) { wrong.add("$e") }
						val now = file.readBytes()
						if(now.isEmpty() || now.any { it != now[0] } || now.size != 20000 + 1000 * (now[0] - 'a'.code)) wrong.add("$i, $n: ${now.size} bytes")
					}
				}
			}
			all.forEach { it.join() }
			assertEquals(listOf<String>(), wrong.distinct().take(3))
			assertArrayEquals(arrayOf("picture.jpg"), folder.list())
		} finally { folder.deleteRecursively() }
	}
	@Test fun whatCannotBeWrittenLeavesTheOldFile() {
		val folder = Files.createTempDirectory("dmid").toFile(); val file = File(folder, "list.json")
		try {
			file.replace(safe = true) { it.write(1) }
			assertThrows(IOException::class.java) { file.replace { it.write(2); throw IOException("no room") } }
			assertArrayEquals(byteArrayOf(1), file.readBytes())
			assertArrayEquals(arrayOf("list.json"), folder.list())
		} finally { folder.deleteRecursively() }
	}
}
