package io.github.trafgals.dmid.core

import java.io.IOException
import java.nio.ByteBuffer

/** What an MP4 or MOV file says about itself. */
class Mp4 private constructor(
	/** Whether it says where it was filmed, or could: cameras and drones have tracks of their own for that. */
	val location: Boolean,
	/** Whether its index comes before the content, so that playing can begin without looking at its end first. */
	val indexFirst: Boolean
) {
	/** A box: everything in these files is in one. */
	private class Box(val type: String, val at: Long, val head: Int, val length: Long) { val end get() = at + length }

	/** Bytes that are put together. Room for them grows as needed. */
	private class Bytes(room: Int) {
		var data = ByteArray(room)
			private set
		var size = 0
			private set

		fun room(count: Int) { if(data.size - size < count) data = data.copyOf(maxOf(data.size / 8 * 9, size + count)) }
		fun add(from: ByteArray, at: Int = 0, count: Int = from.size) {
			room(count)
			from.copyInto(data, size, at, at + count)
			size += count
		}
		fun add(n: Int) {
			room(4)
			size += 4
			set(size - 4, n)
		}
		fun set(at: Int, n: Int) { for(k in 0..3) data[at + k] = (n shr 24 - 8 * k).toByte() }
	}

	/** A file that is put together from its beginning, which is in memory, and parts of another file, some of which are blank. */
	private class Rebuilt(private val file: Source, private val start: Bytes, private val parts: List<LongRange>, private val blank: List<LongRange>) : Source {
		private val starts = LongArray(parts.size + 1).also { s -> parts.forEachIndexed { i, p -> s[i + 1] = s[i] + p.last - p.first + 1 } }
		override val length get() = start.size + starts.last()
		override val modified get() = file.modified
		override fun close() = file.close()

		override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int {
			if(at < start.size) {
				val n = minOf(count, start.size - at.toInt())
				start.data.copyInto(to, offset, at.toInt(), at.toInt() + n)
				return n
			}
			val i = starts.indexOfLast { it <= at - start.size }
			if(i !in parts.indices) return -1
			val from = parts[i].first + at - start.size - starts[i]
			val n = file.read(from, to, offset, minOf(count.toLong(), parts[i].last - from + 1).toInt())
			// The first one that ends in here or later.
			var b = blank.binarySearch { if(it.last < from) -1 else 1 }.inv()
			while(b < blank.size && blank[b].first < from + n) {
				val r = blank[b++]
				to.fill(0, offset + (maxOf(r.first, from) - from).toInt(), offset + (minOf(r.last + 1, from + n) - from).toInt())
			}
			return n
		}
	}

	/** Writes the index anew, after [start]. [moved]: where something is that was at a place in the old file. */
	private class Index(start: ByteArray, private val old: ByteArray, private val wide: Boolean, private val moved: (Long) -> Long) {
		val out = Bytes(start.size + old.size).apply { add(start) }
		/** Where the content of tracks is that are left out. */
		val dropped = ArrayList<LongRange>()
		var pictures = false
			private set
		private val b = ByteBuffer.wrap(old)

		private fun boxes(from: Int, to: Int): List<Box> {
			val all = ArrayList<Box>(); var at = from
			while(to - at >= 8) {
				val small = b.getInt(at).toLong() and 0xffffffffL
				val box = Box(String(old, at + 4, 4, Charsets.ISO_8859_1), at.toLong(), if(small == 1L) 16 else 8, if(small == 1L && to - at >= 16) b.getLong(at + 8) else if(small == 0L) (to - at).toLong() else small)
				if(box.length < box.head || box.length > to - at) throw Unsuitable("its index is damaged")
				all.add(box)
				at += box.length.toInt()
			}
			return all // some writers end a list with four zeros
		}
		private fun inside(box: Box) = boxes(box.at.toInt() + box.head, box.end.toInt())
		private fun List<Box>.one(type: String) = find { it.type == type }

		/** Writes a box that has others in it: those that [write] writes. */
		private fun list(type: String, write: () -> Unit) {
			val at = out.size
			out.add(0)
			out.add(type.toByteArray(Charsets.ISO_8859_1))
			write()
			out.set(at, out.size - at)
		}
		private fun copy(box: Box) = out.add(old, box.at.toInt(), box.length.toInt())
		/** Without when it was made: two times in seconds, 4 or 8 bytes each. */
		private fun undated(box: Box) {
			val data = old.copyOfRange(box.at.toInt(), box.end.toInt()); val at = box.head + 4
			if(data.size < at + 16) throw Unsuitable("its index is damaged")
			data.fill(0, at, at + if(data[box.head] == 1.toByte()) 16 else 8)
			out.add(data)
		}

		fun movie(moov: Box) = list("moov") {
			for(box in inside(moov)) when(box.type) {
				"mvhd" -> undated(box)
				"trak" -> track(box)
				// Fragments have places of their own in the file. That is for streams, not for what a camera writes.
				"mvex", "cmov" -> throw Unsuitable("its index is of an unusual kind")
				in ABOUT -> {}
				else -> copy(box)
			}
		}
		private fun track(trak: Box) {
			val media = inside(trak).one("mdia")?.let(::inside) ?: throw Unsuitable("a track is damaged")
			val kind = media.one("hdlr")?.let { if(it.length >= it.head + 12) String(old, it.at.toInt() + it.head + 8, 4, Charsets.ISO_8859_1) else null }
			if(kind != "vide" && kind != "soun") {
				dropped.addAll(content(media.one("minf")?.let(::inside)?.one("stbl")?.let(::inside) ?: throw Unsuitable("a table in its index is missing")))
				return
			}
			if(kind == "vide") pictures = true
			list("trak") {
				for(box in inside(trak)) when(box.type) {
					"tkhd" -> undated(box)
					"mdia" -> list("mdia") {
						for(m in media) when(m.type) {
							"mdhd" -> undated(m)
							"minf" -> list("minf") { for(i in inside(m)) if(i.type == "stbl") list("stbl") { inside(i).forEach(::table) } else if(i.type !in ABOUT) copy(i) }
							in ABOUT -> {}
							else -> copy(m)
						}
					}
					in ABOUT, "tref" -> {} // the latter leads to tracks that may not be there any more
					else -> copy(box)
				}
			}
		}
		private fun table(box: Box) { when(box.type) {
			"stco", "co64" -> {
				val all = places(box); val large = wide || box.type == "co64"
				val length = 16 + all.size * if(large) 8 else 4
				out.room(length)
				out.add(length)
				out.add((if(large) "co64" else "stco").toByteArray())
				out.add(0)
				out.add(all.size)
				for(p in all) moved(p).let {
					if(large) out.add((it shr 32).toInt())
					out.add(it.toInt())
				}
			}
			"saio" -> throw Unsuitable("it is encrypted")
			in ABOUT -> {}
			else -> copy(box)
		} }
		/** Checks that a table with entries of [bits] bits is all there, and returns how many it has and where they begin. */
		private fun entries(box: Box, bits: Int, skip: Int = 0): Pair<Int, Int> {
			val at = box.at.toInt() + box.head + 4 + skip
			val count = if(at + 4 <= box.end) b.getInt(at) else -1
			if(count < 0 || at + 4 + (count.toLong() * bits + 7) / 8 > box.end) throw Unsuitable("a table in its index is damaged")
			return Pair(count, at + 4)
		}
		private fun places(box: Box): LongArray {
			val large = box.type == "co64"; val (count, at) = entries(box, if(large) 64 else 32)
			return LongArray(count) { if(large) b.getLong(at + it * 8) else b.getInt(at + it * 4).toLong() and 0xffffffffL }
		}
		/** How many samples a track has, and a function that says how many bytes some of them have together. */
		private fun samples(stbl: List<Box>): Pair<Int, (first: Int, count: Int) -> Long> {
			fun count(box: Box) = if(box.length >= box.head + 12) b.getInt(box.at.toInt() + box.head + 8) else -1
			stbl.one("stsz")?.let { box ->
				val count = count(box); val same = if(count < 0) 0 else b.getInt(box.at.toInt() + box.head + 4).toLong() and 0xffffffffL
				if(count >= 0 && same > 0) return Pair(count) { _, n -> n * same }
				val (_, at) = entries(box, 32, 4)
				return Pair(count) { first, n -> (first until first + n).sumOf { b.getInt(at + it * 4).toLong() and 0xffffffffL } }
			}
			// The same in little: 4, 8 or 16 bits each
			val box = stbl.one("stz2") ?: throw Unsuitable("a table in its index is missing"); val bits = if(count(box) < 0) 0 else b.get(box.at.toInt() + box.head + 7).toInt()
			if(bits != 4 && bits != 8 && bits != 16) throw Unsuitable("a table in its index is damaged")
			val (count, at) = entries(box, bits, 4)
			return Pair(count) { first, n -> (first until first + n).sumOf { i ->
				if(bits == 16) b.getShort(at + i * 2).toLong() and 0xffff
				else if(bits == 8) b.get(at + i).toLong() and 255
				else b.get(at + i / 2).toLong() shr (if(i % 2 == 0) 4 else 0) and 15
			} }
		}
		/** Where the content of a track is, from the tables in [stbl]. If that is not certain, some of it could stay. */
		private fun content(stbl: List<Box>): List<LongRange> {
			val (count, size) = samples(stbl)
			if(count == 0) return emptyList()
			val places = (stbl.one("stco") ?: stbl.one("co64"))?.let(::places) ?: throw Unsuitable("a table in its index is missing")
			val (runs, at) = entries(stbl.one("stsc") ?: throw Unsuitable("a table in its index is missing"), 96)
			// Which part of the track a run begins with
			val begins = IntArray(runs) { b.getInt(at + it * 12) }
			if(runs == 0 || begins[0] != 1 || (1 until runs).any { begins[it] <= begins[it - 1] }) throw Unsuitable("a table in its index is damaged")
			val all = ArrayList<LongRange>(); var run = 0; var sample = 0
			for((i, place) in places.withIndex()) {
				while(run + 1 < runs && begins[run + 1] <= i + 1) run++
				val here = b.getInt(at + run * 12 + 4)
				if(here < 0 || here > count - sample) throw Unsuitable("a table in its index is damaged")
				val length = size(sample, here)
				sample += here
				if(length > 0) all.add(place until place + length)
			}
			if(sample < count) throw Unsuitable("a table in its index is damaged")
			return all
		}
	}
	private class Unsuitable(why: String) : IOException("The location cannot be left out: $why")

	companion object {
		private const val LARGEST = 32 shl 20
		private val LOCATION = listOf("\u00a9xyz", "com.apple.quicktime.location", "loci", "djmd", "gpmd", "camm").map { it.toByteArray(Charsets.ISO_8859_1) }
		/** Boxes that say something about the video that nobody needs to play it, and unused room. */
		private val ABOUT = setOf("udta", "meta", "uuid", "free", "skip", "wide")

		private fun Source.bytes(at: Long, count: Int): ByteArray {
			val b = ByteArray(count)
			if(!readAll(count) { n, step -> read(at + n, b, n, step) }) throw IOException("The file ended too early")
			return b
		}
		/** The boxes on the outside. Null if it is another kind of file, or a part is missing. */
		private fun outline(file: Source): List<Box>? {
			val all = ArrayList<Box>(); val length = file.length; var at = 0L
			while(at < length) {
				if(length - at < 8 || all.size > 100_000) return null
				val head = ByteBuffer.wrap(file.bytes(at, minOf(16, length - at).toInt())); val small = head.getInt(0).toLong() and 0xffffffffL
				val box = Box(String(head.array(), 4, 4, Charsets.ISO_8859_1), at, if(small == 1L) 16 else 8, if(small == 1L && head.capacity() == 16) head.getLong(8) else if(small == 0L) length - at else small)
				if(box.length < box.head || box.length > length - at || (all.isEmpty() && box.type != "ftyp")) return null
				all.add(box)
				at = box.end
			}
			return all
		}

		/** Null if it is another kind of file. */
		fun look(file: Source): Mp4? {
			val all = outline(file) ?: return null; val moov = all.find { it.type == "moov" } ?: return null
			return Mp4(mentions(file, moov), all.none { it.type == "mdat" && it.at < moov.at })
		}
		/** Looks for the marks of a location, in pieces that overlap a little. */
		private fun mentions(file: Source, moov: Box): Boolean {
			var at = moov.at
			while(at < moov.end) {
				val piece = file.bytes(at, minOf(moov.end - at, 1L shl 18).toInt())
				if(LOCATION.any { mark -> (0..piece.size - mark.size).any { i -> piece[i] == mark[0] && mark.indices.all { piece[i + it] == mark[it] } } }) return true
				if(at + piece.size == moov.end) break
				at += piece.size - 32
			}
			return false
		}

		/**
		 * The same video without where, when and with what it was filmed, and with its index first. Picture and sound stay
		 * exactly as they are. Nothing is copied for that: the new index is in memory, everything else is read from
		 * [file]. An exception means that it cannot be done.
		 */
		fun clean(file: Source): Source {
			val all = outline(file) ?: throw Unsuitable("it is not an MP4 file")
			val moov = all.singleOrNull { it.type == "moov" } ?: throw Unsuitable("it has no index")
			if(moov.length > LARGEST) throw Unsuitable("its index is too large")
			if(all.any { it.type == "moof" }) throw Unsuitable("its index is of an unusual kind")
			val parts = all.filter { it.type == "mdat" }; val old = file.bytes(moov.at, moov.length.toInt()); val inside = Box("moov", 0, moov.head, moov.length)
			val start = file.bytes(0, all[0].length.coerceAtMost(4096).toInt()).also { if(it.size.toLong() != all[0].length) throw Unsuitable("it is damaged") }

			// How long it gets has to be known first, because everything else moves by that much.
			fun size(wide: Boolean) = Index(start, old, wide) { it }.apply { movie(inside) }.out.size.toLong()
			fun write(wide: Boolean): Index? {
				var at = size(wide); val moves = parts.map { p -> (at - p.at).also { at += p.length } }; var fits = true
				val made = Index(start, old, wide) { place ->
					val i = parts.indexOfFirst { place >= it.at + it.head && place <= it.end }
					if(i < 0) throw Unsuitable("its content is somewhere else")
					(place + moves[i]).also { if(it > 0xffffffffL) fits = false }
				}.apply { movie(inside) }
				return if(fits || wide) made else null
			}
			// Beyond 4 GB places need more room.
			val index = write(false) ?: write(true)!!
			if(!index.pictures) throw Unsuitable("there is no picture in it")
			return Rebuilt(file, index.out, parts.map { it.at until it.end }, joined(index.dropped))
		}
		private fun joined(ranges: List<LongRange>): List<LongRange> {
			val all = ArrayList<LongRange>()
			for(r in ranges.sortedBy { it.first }) if(all.isNotEmpty() && r.first <= all.last().last + 1) all[all.size - 1] = all.last().first..maxOf(all.last().last, r.last) else all.add(r)
			return all
		}
	}
}
