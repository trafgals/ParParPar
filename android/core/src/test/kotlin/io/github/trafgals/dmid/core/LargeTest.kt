package io.github.trafgals.dmid.core

import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** How much memory a transfer needs does not depend on the size of the file: here it may use 40 MB, whatever there is. */
class LargeTest {
	private fun inFolder(work: (File) -> Unit) = Files.createTempDirectory("dmid-large").toFile().let { try { work(it) } finally { it.deleteRecursively() } }

	@Test(timeout = 60000) fun uploadsOfLargeFilesNeedLittleMemory() = inFolder { dir ->
		val file = File(dir, "large")
		RandomAccessFile(file, "rw").use { it.setLength(1_000_000_000) } // takes no space on the disk
		FakeServer().use { server ->
			assertEquals(0, child("large upload", server.port, file, File(dir, "journal")).waitFor())
			assertEquals(Layout(Link.create(1_000_000_000, ""), 1).articles, server.posts.get())
			assertTrue(server.bytes.get() > 1_000_000_000)
		}
	}

	@Test(timeout = 60000) fun downloadsOfLargeFilesNeedLittleMemory() = inFolder { dir ->
		val link = Link.create(400_000_000, "large"); val layout = Layout(link); val sealer = Sealer(link)
		val lost = setOf(3, 63, 64, 65, 66, 67, layout.chunks - 1)
		val numbers = (0 until layout.articles).filter { it !in lost }.associateBy { sealer.messageId(layout.type(it), layout.index(it), 0) }
		FakeServer(body = body@{ id, out ->
			val n = numbers[id] ?: return@body false; val type = layout.type(n); val index = layout.index(n)
			val plain = if(type == 'd') largePart(index, layout.chunkLength(index)) else {
				val g = index / link.groupRepair; val mixer = Repair.parity(link.groupData, link.groupRepair, layout.blockLength(g))
				for(j in 0 until layout.groupCount(g)) (layout.groupFirst(g) + j).let { i -> mixer.add(j, largePart(i, layout.chunkLength(i)), 0, layout.chunkLength(i)) }
				ByteArray(mixer.blockLength).also { mixer.copy(index % link.groupRepair, it, 0) }
			}
			val sealed = sealer.seal(type, index, plain)
			YEnc.encode(sealed, sealed.size, "name", out)
			true
		}).use { server ->
			assertEquals(0, child("large download", server.port, "", File(dir, "journal"), link.canonical()).waitFor())
			assertEquals(layout.chunks + 1, File(dir, "journal").readLines().count { it.startsWith("d ") || it == "finished" })
		}
	}
}
