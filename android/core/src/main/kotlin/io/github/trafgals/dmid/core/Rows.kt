package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile

// Extra rows: repair data across the groups of an upload, for when a group has lost more than its own repair articles
// make up for. docs/dmid/PROTOCOL.md section 9.

/**
 * The extra rows of an upload, in a [file] until they are posted. They are calculated one set after the other. If they
 * were posted like that, a gap could take all the rows of a set.
 *
 * At its end the file has a byte for each set, which says whether that is complete. So this can go on after an
 * interruption. A file for another upload has to be deleted before.
 */
internal class RowsFile(file: File, private val layout: Layout) : Closeable {
	private val block = layout.blockLength(0)
	private val width = layout.columns + layout.groupRepair // articles in a row
	private val size = (layout.lines - layout.groups).toLong() * width * block
	private val content: FileTarget

	init {
		RandomAccessFile(file, "rw").use {
			if(it.length() != size + layout.sets) {
				it.setLength(0)
				it.setLength(size + layout.sets) // zeros
			}
		}
		content = FileTarget(file)
	}

	private fun at(line: Int, column: Int): Long =
		((line - layout.groups).toLong() * width + if(column < layout.groupData) column else layout.columns + column - layout.groupData) * block
	private fun get(at: Long, to: ByteArray, offset: Int, count: Int) {
		if(!readAll(count) { n, step -> content.read(at + n, to, offset + n, step) }) throw IOException("The file with the extra repair data became shorter")
	}

	/** Reads an article of an extra row. */
	fun read(number: Int, to: ByteArray, offset: Int) = get(at(layout.line(number), layout.column(number)), to, offset, block)
	fun isMade(set: Int): Boolean = ByteArray(1).also { get(size + set, it, 0, 1) }[0].toInt() == 1

	/**
	 * Calculates the rows of a [set] with about so much [memory]. [read] puts chunks of a group to the beginning of an
	 * array, so many from a column on, and returns how many bytes that are. [check] is called after all of that, and can
	 * keep them from counting as made with an exception.
	 */
	fun make(set: Int, memory: Long, check: () -> Unit = {}, read: (group: Int, column: Int, count: Int, to: ByteArray) -> Int) {
		val columns = layout.columns; val repair = layout.groupRepair
		// Chunks of a group that follow each other are read together. Each of them needs room, and as much for each row.
		val most = (memory / block / (layout.rows + 1)).coerceIn(1, columns.toLong()).toInt()
		val passes = (columns + most - 1) / most; val wide = (columns + passes - 1) / passes
		val lines = List(layout.rows) { layout.lineAt(set, layout.setSize + it) }
		val data = ByteArray(wide * block)
		var mixer = Repair.mixer(layout.setSize, listOf(), listOf(), lines.map(layout::place), wide * block)
		for(column in 0 until columns step wide) {
			for(place in 0 until layout.setSize) {
				val group = layout.lineAt(set, place); val count = if(group < 0) 0 else minOf(wide, layout.groupCount(group) - column)
				if(count > 0) mixer.add(place, data, 0, read(group, column, count, data))
			}
			lines.forEachIndexed { k, line ->
				mixer.copy(k, data, 0)
				content.write(at(line, column), data, 0, minOf(wide, columns - column) * block)
			}
			mixer.clear()
		}
		// Their own repair articles. The rows are small, so there is no harm in reading them again.
		val some = (memory / block - 1).coerceIn(1, maxOf(1, repair).toLong()).toInt()
		for(line in lines) for(from in 0 until repair step some) {
			val positions = (from until minOf(repair, from + some)).map { layout.groupData + it }
			mixer = Repair.mixer(layout.groupData, listOf(), listOf(), positions, block)
			for(c in 0 until columns) {
				get(at(line, c), data, 0, block)
				mixer.add(c, data, 0, block)
			}
			positions.forEachIndexed { i, p ->
				mixer.copy(i, data, 0)
				content.write(at(line, p), data, 0, block)
			}
		}
		check()
		content.sync() // before it says that they are there
		content.write(size + set, byteArrayOf(1), 0, 1)
	}

	override fun close() = content.close()
}

/**
 * Finds out how many extra rows each set of an upload has, by looking for some of their articles. [gone] returns those
 * that do not exist, by their numbers in this layout.
 */
internal fun findRows(link: Link, gone: (Layout, IntArray) -> IntArray): Int {
	if(!link.canHaveRows) return 0
	val l = Layout(link, MAX_ROWS); val asked = 6
	val some = List(MAX_ROWS) { k ->
		// Far from each other, because what goes missing goes missing together.
		(List(asked) { i -> l.at(l.groups + k * l.sets + i * l.sets / asked, i * l.columns / asked) } +
			if(l.groupRepair > 0) listOf(l.at(l.groups + (k + 1) * l.sets - 1, l.groupData)) else listOf()).distinct()
	}
	val none = gone(l, some.flatten().toIntArray()).toHashSet()
	val last = some.indexOfLast { all -> all.any { it !in none } }
	// If all that was found belongs to the first of them, the others are missing.
	return if(last < 0) 0 else maxOf(last + 1, l.usualRows)
}
