package io.github.trafgals.dmid.core

import java.io.File

/** Runs a transfer in a process of its own, which a test can kill, and which has only 40 MB of memory. */
fun main(args: Array<String>) {
	val (what, port, file, journal) = args
	val posting = Posting(listOf("alt.binaries.test"), "a@b.invalid")
	Pool(Server("127.0.0.1", port.toInt(), false, "user", "p\u00e4ss word", 4)).use { pool ->
		when(what) {
			"upload" -> Uploader(FileSource(File(file)), "made by the child.bin", File(journal), pool, posting, Shape(4096, 8, 3)).upload()
			"download" -> Download(Link.parse(args[4]), FileTarget(File(file)), File(journal), pool, Times(keep = 100)).save()
			"large upload" -> Uploader(FileSource(File(file)), "large", File(journal), pool, posting).upload()
			"large download" -> Link.parse(args[4]).let { check(Download(it, LargeTarget(it), File(journal), pool).save().isEmpty()) }
			else -> error("nobody knows how to do \"$what\"")
		}
	}
}

fun child(what: String, port: Int, vararg args: Any): Process = ProcessBuilder(
	listOf(System.getProperty("java.home") + "/bin/java", "-Xmx40m", "-cp", System.getProperty("java.class.path"), "io.github.trafgals.dmid.core.ChildKt", what, "$port") + args.map { "$it" }
).inheritIO().start()

/** The content of a file that is too large to store: each part of it has the same byte everywhere. */
fun largePart(i: Int, length: Int) = ByteArray(length).also { it.fill((i % 251).toByte()) }

/** Knows what has to be written to it, and so does not have to keep it. */
class LargeTarget(private val link: Link) : Target {
	override val length get() = link.length
	override fun write(at: Long, from: ByteArray, offset: Int, count: Int) {
		val i = (at / link.chunkSize).toInt()
		check(at % link.chunkSize == 0L && from.copyOfRange(offset, offset + count).contentEquals(largePart(i, count))) { "part $i is wrong" }
	}
	override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int {
		to.fill((at / link.chunkSize % 251).toInt().toByte(), offset, offset + count)
		return count
	}
	override fun clear() {}
	override fun sync() {}
}
