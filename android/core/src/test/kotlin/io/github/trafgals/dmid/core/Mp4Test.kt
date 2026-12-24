package io.github.trafgals.dmid.core

import io.github.trafgals.dmid.core.Camera.box
import io.github.trafgals.dmid.core.Camera.chunk
import io.github.trafgals.dmid.core.Camera.content
import io.github.trafgals.dmid.core.Camera.head
import io.github.trafgals.dmid.core.Camera.index
import io.github.trafgals.dmid.core.Camera.ints
import io.github.trafgals.dmid.core.Camera.join
import io.github.trafgals.dmid.core.Camera.movie
import io.github.trafgals.dmid.core.Camera.place
import io.github.trafgals.dmid.core.Camera.text
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.lang.management.ManagementFactory
import java.nio.ByteBuffer
import java.util.Random
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Makes a video like those of a phone: with a track that says where the camera was, and its index at the end. */
internal object Camera {
	fun join(parts: List<ByteArray>) = ByteArrayOutputStream().also { out -> parts.forEach(out::write) }.toByteArray()
	fun box(type: String, vararg parts: ByteArray) = join(listOf(ints(8 + parts.sumOf { it.size }), type.toByteArray(Charsets.ISO_8859_1)) + parts)
	fun ints(vararg n: Int) = ByteBuffer.allocate(4 * n.size).also { b -> n.forEach(b::putInt) }.array()
	fun text(s: String) = s.toByteArray(Charsets.ISO_8859_1)

	val place = "+51.5007-000.1246/"
	val head = join(listOf(box("ftyp", text("isomiso2")), box("free", text("made by a phone"))))
	fun chunk(track: Int, i: Int) = if(track == 2) text("$i at 51.5007 N, 0.1246 W") else ByteArray(100 + 37 * i + track) { (it * 7 + i * 31 + track).toByte() }

	/** Three tracks: picture, sound, and where the camera was. [at]: where the content is in the file. [third]: other tables for the third track. */
	fun index(at: Long, large: Boolean = false, more: List<ByteArray> = emptyList(), third: ((stco: ByteArray) -> List<ByteArray>)? = null): ByteArray {
		var next = at; val places = Array(3) { LongArray(4) }
		for(i in 0..3) for(t in 0..2) { places[t][i] = next; next += chunk(t, i).size }
		fun stco(t: Int) = box("stco", ints(0, 4), ints(*places[t].map { it.toInt() }.toIntArray()))
		fun track(t: Int) = box("trak",
			box("tkhd", ints(7, 1700000000, 1700000001, t + 1, 0), ByteArray(64)),
			box("tref", box("cdsc", ints(3))),
			box("udta", box("name", text("Unit 3"))),
			box("mdia",
				box("mdhd", ints(1 shl 24, 0, 1700000000, 0, 1700000001, 25, 0, 100, 0)),
				box("hdlr", ints(0, 0), text(listOf("vide", "soun", "meta")[t]), ByteArray(13)),
				if(t == 2 && third != null) join(third(stco(t))) else box("minf", box("dinf", ByteArray(5)), box("stbl",
					box("stsd", ints(0, 0)),
					// The first chunk has one sample, and the others two each.
					box("stsc", ints(0, 2, 1, 1, 1, 2, 2, 1)),
					box("stsz", ints(0, 0, 7), ints(*(0..3).flatMap { i -> chunk(t, i).size.let { if(i == 0) listOf(it) else listOf(it / 2, it - it / 2) } }.toIntArray())),
					if(large) box("co64", ints(0, 4), ByteBuffer.allocate(32).also { b -> places[t].forEach(b::putLong) }.array())
					else stco(t)))))
		return box("moov", box("mvhd", ints(0, 1700000000, 1700000001, 25, 100), ByteArray(80)), track(0), track(1), track(2),
			box("udta", box("\u00a9xyz", text(place))), box("meta", text("com.android.model")), *more.toTypedArray())
	}
	fun content() = join((0..3).flatMap { i -> (0..2).map { t -> chunk(t, i) } })
	fun movie(more: List<ByteArray> = emptyList()) = join(listOf(head, box("mdat", content()), index(head.size + 8L, false, more), box("sefd", text("more about the phone"))))
}

class Mp4Test {
	@get:Rule val temp = TemporaryFolder()

	/** Bytes in memory, or [read] for those of a file that is too large for that. */
	private class Data(override val length: Long, private val get: (Long) -> Byte) : Source {
		constructor(b: ByteArray) : this(b.size.toLong(), { b[it.toInt()] })
		override val modified get() = 5L
		override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int {
			if(at >= length) return -1
			val n = minOf(count.toLong(), length - at).toInt()
			for(i in 0 until n) to[offset + i] = get(at + i)
			return n
		}
	}
	private fun Source.all(from: Long = 0, count: Int = (length - from).toInt()) = ByteArray(count).also { b -> assertTrue(readAll(count) { n, step -> read(from + n, b, n, step) }) }
	private fun ByteArray.has(text: String) = String(this, Charsets.ISO_8859_1).contains(text)

	/** Where the chunks of each track are, by the tables of [file]. */
	private fun places(file: Source): List<LongArray> {
		val found = ArrayList<LongArray>()
		fun walk(from: Long, to: Long) {
			var at = from
			while(at < to) {
				val b = ByteBuffer.wrap(file.all(at, 8)); val length = b.getInt(0).toLong() and 0xffffffffL; val type = String(b.array(), 4, 4, Charsets.ISO_8859_1)
				if(type == "mdat" && length == 1L) at += ByteBuffer.wrap(file.all(at + 8, 8)).long
				else {
					if(type in listOf("moov", "trak", "mdia", "minf", "stbl")) walk(at + 8, at + length)
					if(type == "stco" || type == "co64") ByteBuffer.wrap(file.all(at + 12, length.toInt() - 12)).let { t -> found.add(LongArray(t.int) { if(type == "co64") t.long else t.int.toLong() and 0xffffffffL }) }
					at += length
				}
			}
			assertEquals(to, at)
		}
		walk(0, file.length)
		return found
	}

	@Test fun withoutWhereAndWhenItWasFilmed() {
		val file = Data(movie()); val about = Mp4.look(file)!!
		assertTrue(about.location && !about.indexFirst)
		val clean = Mp4.clean(file); val all = clean.all()
		Mp4.look(clean)!!.run { assertTrue(!location && indexFirst) }
		for(word in listOf(place, "51.5007", "phone", "Unit 3", "android", "meta", "cdsc", "\u00a9xyz", "tref")) assertFalse(word, all.has(word))
		assertFalse("the time", all.has(String(ints(1700000000), Charsets.ISO_8859_1)))
		// Picture and sound are where the index says, and as they were.
		val places = places(clean)
		assertEquals(2, places.size)
		for(t in 0..1) for(i in 0..3) assertArrayEquals("$t $i", chunk(t, i), clean.all(places[t][i], chunk(t, i).size))
		assertEquals(5L, clean.modified)
		assertEquals(-1, clean.read(clean.length, ByteArray(5), 0, 5))

		// The same in whatever pieces it is read, and every time: an upload can go on after an interruption.
		val r = Random(8); val again = Mp4.clean(file)
		repeat(500) {
			val at = r.nextInt(all.size); val n = 1 + r.nextInt(all.size - at)
			assertArrayEquals(all.copyOfRange(at, at + n), again.all(at.toLong(), n))
		}
	}

	@Test fun moreThanFourGigabytes() {
		// The content ends just below the limit, and moves beyond it when the index comes first.
		val content = content(); val before = (1L shl 32) - content.size; val index = index(before)
		val start = join(listOf(head, ints(1), text("mdat"), ByteBuffer.allocate(8).putLong(before - head.size + content.size).array())); val end = before + content.size
		val file = Data(end + index.size) { at -> if(at < start.size) start[at.toInt()] else if(at < before) 1 else if(at < end) content[(at - before).toInt()] else index[(at - end).toInt()] }
		val clean = Mp4.clean(file); val places = places(clean)
		assertTrue(places[1][3] > 1L shl 32)
		for(t in 0..1) for(i in 0..3) assertArrayEquals("$t $i", chunk(t, i), clean.all(places[t][i], chunk(t, i).size))
	}

	@Test fun whatCannotBeDoneIsNotDone() {
		fun fails(why: String, vararg file: ByteArray) = assertTrue(assertThrows(IOException::class.java) { Mp4.clean(Data(join(file.toList()))) }.message!!.contains(why))
		val content = box("mdat", content()); val at = head.size + 8L; val cut = movie().let { it.copyOf(it.size - 100) }
		fails("not an MP4", text("RIFF, for example"))
		fails("not an MP4", cut)
		fails("no index", head, content)
		fails("unusual", movie(listOf(box("mvex"))))
		fails("unusual", movie(), box("moof"))
		fails("somewhere else", head, content, index(at + 5000))
		fails("no picture", head, content, box("moov", box("mvhd", ByteArray(100))))
		for(other in listOf(ByteArray(0), text("RIFF, for example"), head, cut)) assertNull(Mp4.look(Data(other)))
	}

	/** Review 6488356338 P2: what is left out has to be found, whatever tables say where it is. */
	@Test fun whereACameraWasIsLeftOutCompletely() {
		fun file(minf: Boolean = true, tables: (stco: ByteArray) -> List<ByteArray>) = Data(join(listOf(head, box("mdat", content()),
			index(head.size + 8L) { stco -> if(minf) listOf(box("minf", box("stbl", *tables(stco).toTypedArray()))) else emptyList() })))
		fun small(bits: Int, count: Int, vararg sizes: Int) = box("stz2", ints(0, bits, count), ByteArray(sizes.size) { sizes[it].toByte() })
		assertTrue((0..3).all { chunk(2, it).size == 24 })
		val runs = box("stsc", ints(0, 2, 1, 1, 1, 2, 2, 1)); val pairs = box("stsc", ints(0, 1, 1, 2, 1))
		for((what, tables) in listOf<Pair<String, (ByteArray) -> List<ByteArray>>>(
			"four bits" to { listOf(pairs, small(4, 8, 0xcc, 0xcc, 0xcc, 0xcc), it) },
			"eight bits" to { listOf(runs, small(8, 7, 24, 12, 12, 12, 12, 12, 12), it) },
			"sixteen bits" to { listOf(runs, small(16, 7, 0, 24, 0, 12, 0, 12, 0, 12, 0, 12, 0, 12, 0, 12), it) },
			"all the same" to { listOf(pairs, box("stsz", ints(0, 12, 8)), it) }
		)) {
			val clean = Mp4.clean(file(tables = tables)).all()
			assertFalse(what, clean.has("51.5007"))
			assertTrue(what, String(clean, Charsets.ISO_8859_1).contains(String(chunk(1, 3), Charsets.ISO_8859_1)))
		}
		for((what, tables) in listOf<Pair<String, (ByteArray) -> List<ByteArray>>>(
			"one is not in the table" to { listOf(runs, box("stsz", ints(0, 0, 6, 24, 12, 12, 12, 12, 12)), it) },
			"one is nowhere" to { listOf(runs, box("stsz", ints(0, 0, 8, 24, 12, 12, 12, 12, 12, 12, 12)), it) },
			"nor here" to { listOf(runs, box("stsz", ints(0, 12, 6)), it) },
			"an unknown size" to { listOf(runs, small(7, 7, 24, 12, 12, 12, 12, 12, 12), it) },
			"cut off" to { listOf(pairs, small(4, 9, 0xcc, 0xcc, 0xcc, 0xcc), it) },
			"no places" to { listOf(runs, box("stsz", ints(0, 0, 7, 24, 12, 12, 12, 12, 12, 12))) },
			"no sizes" to { listOf(runs, it) },
			"no runs" to { listOf(box("stsz", ints(0, 12, 8)), it) },
			// Review 6489758999 P2: the first run has to begin with the first part, and none before the one above it.
			"a first run that begins later" to { listOf(box("stsc", ints(0, 2, 2, 1, 1, 3, 2, 1)), box("stsz", ints(0, 0, 7, 24, 12, 12, 12, 12, 12, 12)), it) },
			"runs that go backwards" to { listOf(box("stsc", ints(0, 3, 1, 1, 1, 3, 2, 1, 2, 2, 1)), box("stsz", ints(0, 0, 7, 24, 12, 12, 12, 12, 12, 12)), it) },
			"a run twice" to { listOf(box("stsc", ints(0, 3, 1, 2, 1, 1, 1, 1, 2, 2, 1)), box("stsz", ints(0, 0, 7, 24, 12, 12, 12, 12, 12, 12)), it) }
		)) assertTrue(what, assertThrows(what, IOException::class.java) { Mp4.clean(file(tables = tables)) }.message!!.contains("cannot be left out"))
		assertThrows(IOException::class.java) { Mp4.clean(file(minf = false) { emptyList() }) }
		// Some cameras have a track that nothing was written to.
		Mp4.clean(file { listOf(box("stsz", ints(0, 0, 0))) })
	}

	/** Review 6490016225 P2: tables can be large, and phones have little memory. */
	@Test fun largeTablesAreReadWhereTheyAre() {
		val runs = ByteBuffer.allocate(8 + 500_000 * 12).apply { putInt(0).putInt(500_000); for(i in 1..500_000) putInt(if(i < 500_000) i else 1).putInt(1).putInt(1) }.array()
		val movie = temp.newFile().apply { writeBytes(join(listOf(head, box("mdat", content()), index(head.size + 8L) { listOf(box("minf", box("stbl", box("stsc", runs), box("stsz", ints(0, 12, 8)), it))) }))) }
		val memory = ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
		fun used() = memory.getThreadAllocatedBytes(Thread.currentThread().id)
		FileSource(movie).use { file ->
			val before = used()
			assertTrue(assertThrows(IOException::class.java) { Mp4.clean(file) }.message!!.contains("damaged")) // by its last run
			// Once for the old index, once for the new one, and a little for other things.
			assertTrue("${used() - before} bytes for a file with ${file.length}", used() - before < file.length * 2.4)
		}
	}

	@Test fun closesTheFile() {
		var closed = 0
		Mp4.clean(object : Source by Data(movie()) { override fun close() { closed++ } }).close()
		assertEquals(1, closed)
	}

	@Test(timeout = 60000) fun damagedFilesDoNoHarm() {
		val r = Random(9); val good = movie(); var fine = 0
		repeat(3000) {
			val bad = good.copyOf()
			repeat(1 + r.nextInt(3)) { bad[r.nextInt(bad.size)] = listOf(0, 1, 127, -1, r.nextInt()).random(kotlin.random.Random(r.nextLong())).toByte() }
			try {
				Mp4.look(Data(bad))
				Mp4.clean(Data(bad)).all()
				fine++
			} catch(e: IOException) { /* that is what it is for */ }
		}
		assertTrue("$fine", fine in 300..2900)
	}

	@Test(timeout = 60000) fun videosPlayAsBefore() {
		fun run(vararg command: String): String? = try {
			ProcessBuilder(*command).redirectErrorStream(true).start().let { p -> p.inputStream.readBytes().toString(Charsets.UTF_8).also { assertEquals(it, 0, p.waitFor()) } }
		} catch(e: IOException) { null }
		assumeTrue("needs ffmpeg", run("ffmpeg", "-version") != null)
		val file = temp.newFile("camera.mp4"); val clean = temp.newFile("clean.mp4")
		run("ffmpeg", "-y", "-loglevel", "error", "-i", "../../test/fixtures/dmid-colours.mp4", "-c", "copy", "-metadata", "location=$place", "-metadata", "creation_time=2026-07-01T10:00:00Z", file.path)
		FileSource(file).use { source ->
			assertTrue(Mp4.look(source)!!.location)
			clean.writeBytes(Mp4.clean(source).all())
		}
		fun streams(f: File) = run("ffmpeg", "-loglevel", "error", "-i", f.path, "-map", "0", "-c", "copy", "-f", "streamhash", "-")
		assertEquals(streams(file), streams(clean))
		assertTrue(run("ffprobe", "-loglevel", "error", "-show_format", "-show_streams", file.path)!!.contains(place))
		run("ffprobe", "-loglevel", "error", "-show_format", "-show_streams", clean.path)!!.let { assertFalse(it, it.contains(place) || it.contains("2026-07-01")) }
	}
}
