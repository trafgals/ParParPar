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
		assertEquals("x".repeat(196) + ".mp4", Names.safe("x".repeat(300) + ".mp4"))
	}

	/** Review 6492710611 P2: phones count bytes, and Windows has devices that no file can be called after. */
	@Test fun namesCanBeUsedAnywhereInAnyLanguage() {
		assertEquals("\u6f6e".repeat(65) + ".mp4", Names.safe("\u6f6e".repeat(120) + ".mp4"))
		assertEquals("\uD83D\uDC0B".repeat(50), Names.safe("\uD83D\uDC0B".repeat(120)))
		assertEquals("\u6f6e\u3060\u307e\u308a.mp4", Names.safe("\u6f6e\u3060\u307e\u308a.mp4"))
		for(name in listOf("CON.mp4", "nul", "Com1.tar.gz", "lpt9 .txt", "COM\u00b9.txt")) assertEquals("_$name", Names.safe(name))
		for(name in listOf("Contest.mp4", "com10.mp4", "aux files.zip")) assertEquals(name, Names.safe(name))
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
	/** Review 6492710611 P2. */
	@Test fun aFileWithAShortNameCanBeReplaced() {
		val folder = Files.createTempDirectory("dmid").toFile(); val file = File(folder, "a")
		try {
			for(i in 1..2) file.replace { it.write(i) }
			assertArrayEquals(byteArrayOf(2), file.readBytes())
			assertArrayEquals(arrayOf("a"), folder.list())
			// Without a folder in its name, it is in the current one.
			val here = File("dmid-${System.nanoTime()}")
			try {
				here.replace { it.write(3) }
				assertArrayEquals(byteArrayOf(3), here.absoluteFile.readBytes())
			} finally { here.delete() }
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
