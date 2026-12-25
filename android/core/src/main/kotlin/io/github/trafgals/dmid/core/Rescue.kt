package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.util.TreeMap
import java.util.concurrent.atomic.AtomicInteger

// Bringing back what is missing of an upload, along its lines and down the columns of its extra rows.
// docs/dmid/PROTOCOL.md section 9.
//
// A line (see Layout) can be completed if it has lost no more than it has repair articles. A column of a set can be if no
// more is missing in it than the set has extra rows. One makes the other possible, until all is there or nothing helps.

/** Calculates articles from the others that they belong together with. Articles are known by their numbers. */
internal sealed class Step(val layout: Layout,
	/** Those that are missing. It can calculate all of them. */
	val lost: List<Int>,
	/** From 1 on. It needs nothing but what was there before or comes from steps of lower levels. */
	val level: Int
) {
	/** How many positions there are for data. Those of the repair blocks follow, see [Repair]. */
	abstract val size: Int
	abstract val block: Int
	protected abstract val positions: Int
	/** The article at a position, or -1 if there is none. */
	protected abstract fun at(position: Int): Int
	protected abstract fun position(number: Int): Int

	/** How many bytes have to be read for it, about. */
	val cost: Long get() = size.toLong() * block
	/**
	 * How many it calculates at once with so much [memory]. The rest comes one after the other, and it reads the same again
	 * for that.
	 */
	private fun portion(wanted: Int, memory: Long) = (memory / block / 2 - 3).coerceIn(1, wanted.toLong()).toInt()
	/** How many articles it fetches to calculate so many. */
	fun fetches(wanted: Int, memory: Long): Int = portion(wanted, memory).let { (wanted + it - 1) / it } * needs.size

	private val missing by lazy { lost.map(::position).filter { it < size } }
	private val here by lazy { lost.map(::position).toSet().let { gone -> (0 until positions).filter { it !in gone && at(it) >= 0 } } }
	/** Of the repair blocks, as many as data is missing, and one more to see whether the result is right. */
	private val repair by lazy { if(missing.isEmpty()) listOf() else here.filter { it >= size }.take(missing.size + 1) }
	/** The articles that it needs. */
	val needs: List<Int> get() = (here.filter { it < size } + repair).map(::at)

	/**
	 * Calculates those of the lost ones that are [wanted], and gives them to [put], one after the other. [fetch] is called
	 * by up to so many [threads] at once, if there is enough [memory]. It returns the content of an article: in the array
	 * that it gets, which is as long as a block, or in one of its own. The array that [put] gets is used again.
	 */
	fun take(wanted: List<Int>, memory: Long, threads: Int, hands: Hands, fetch: (number: Int, room: ByteArray) -> ByteArray, put: (number: Int, content: ByteArray) -> Unit) {
		for(some in wanted.chunked(portion(wanted.size, memory)))
			// An article is in memory as it came, decoded, and decrypted. And there is one more result, to compare.
			take(some, ((memory / block - some.size - 3) / 3).coerceIn(1, threads.toLong()).toInt(), hands, fetch, put)
	}
	private fun take(wanted: List<Int>, threads: Int, hands: Hands, fetch: (Int, ByteArray) -> ByteArray, put: (Int, ByteArray) -> Unit) {
		val using = repair.take(missing.size)
		// Whoever has the link could have put something else in their place.
		val spare = repair.getOrNull(using.size)
		val mixer = Repair.mixer(size, missing, using, wanted.map(::position) + listOfNotNull(spare), block)
		val todo = here.filter { it < size } + repair; val next = AtomicInteger()
		var there = ByteArray(0)
		// If this fails, there may be another way, so it must not be the end for all that these hands do.
		Hands(hands::going).run(minOf(threads, todo.size)) {
			val room = ByteArray(block)
			while(true) {
				val p = todo.getOrNull(next.getAndIncrement()) ?: break
				val n = at(p); val data = fetch(n, room)
				if(p == spare) there = data.copyOf(layout.articleLength(n)) else mixer.add(p, data, 0, layout.articleLength(n))
			}
		}
		val result = ByteArray(block)
		if(spare != null) {
			mixer.copy(wanted.size, result, 0)
			if(!there.contentEquals(result)) throw ForeignException()
		}
		wanted.forEachIndexed { i, n ->
			mixer.copy(i, result, 0)
			put(n, result)
		}
	}

	/** Completes a line with its own repair articles. */
	class Along(layout: Layout, val line: Int, lost: List<Int>, level: Int) : Step(layout, lost, level) {
		override val size get() = layout.groupData
		override val block get() = layout.blockLength(line)
		override val positions get() = size + layout.groupRepair
		override fun at(position: Int) = layout.at(line, position)
		override fun position(number: Int) = layout.column(number)
	}
	/** Calculates articles down a column of a set. */
	class Down(layout: Layout, val set: Int, val column: Int, lost: List<Int>, level: Int) : Step(layout, lost, level) {
		override val size get() = layout.setSize
		override val block get() = layout.blockLength(0)
		override val positions get() = size + layout.rows
		override fun at(position: Int) = layout.lineAt(set, position).let { if(it < 0) -1 else layout.at(it, column) }
		override fun position(number: Int) = layout.place(layout.line(number))
	}
}

/** The repair data was made from something else. */
internal class ForeignException : IOException("The repair data does not belong to this file")

/** An article cannot be read, although it seemed to be there. */
internal class MissingException(val number: Int) : IOException("An article of the upload cannot be read")

/** Keeps the content of articles in a [file] that is only there meanwhile. For one thread, but several can read. */
internal class Shelf(private val file: File, private val layout: Layout) : Closeable {
	private val room = layout.blockLength(0)
	private val places = HashMap<Int, Int>()
	private var out: FileTarget? = null

	operator fun contains(number: Int) = number in places
	fun put(number: Int, data: ByteArray) {
		val place = places.size
		(out ?: FileTarget(file).also { out = it }).write(place.toLong() * room, data, 0, layout.articleLength(number))
		places[number] = place
	}
	fun get(number: Int, to: ByteArray) {
		val at = places.getValue(number).toLong() * room
		if(!readAll(layout.articleLength(number)) { n, step -> out!!.read(at + n, to, n, step) }) throw IOException("$file became shorter")
	}
	fun clear() = places.clear()
	override fun close() {
		out?.close()
		file.delete()
	}
}

/** How the missing articles can be calculated, in this order. What is [left] stays missing. */
internal class Rescue(val steps: List<Step>, val left: List<Int>)

/**
 * Works out how to calculate what is [missing]. [needed]: which lines have to be complete in the end. The others are only
 * completed if [all] is set. [usable]: which columns of which sets can be used.
 */
internal fun rescue(layout: Layout, missing: Iterable<Int>, all: Boolean = true, needed: (Int) -> Boolean = { true }, usable: (set: Int, column: Int) -> Boolean = { _, _ -> true }): Rescue {
	val steps = ArrayList<Step>(); val left = ArrayList<Int>()
	for((set, some) in missing.groupByTo(TreeMap()) { layout.setOf(layout.line(it)) }) {
		val open = some.groupByTo(TreeMap()) { layout.line(it) }
		// The highest level that anything there has come from.
		val inLine = HashMap<Int, Int>(); val inColumn = HashMap<Int, Int>()
		fun take(step: Step) {
			steps.add(step)
			for(n in step.lost) {
				val line = layout.line(n)
				inLine.merge(line, step.level, ::maxOf)
				inColumn.merge(layout.column(n), step.level, ::maxOf)
				open.getValue(line).run { if(size == 1) open.remove(line) else remove(n) }
			}
		}
		fun alongLines() {
			for((line, lost) in open.toList()) if(lost.size <= layout.groupRepair && (all || needed(line)))
				take(Step.Along(layout, line, lost.toList(), 1 + (inLine[line] ?: 0)))
		}
		alongLines()
		while(open.keys.any(needed)) {
			// The column that helps the most. If several do, then one of chunks rather than of repair articles, because a
			// download has most of them already, and one that does not have to wait for others to be completed.
			val (column, lost) = open.values.flatten().groupBy(layout::column).toList().filter { (c, lost) -> lost.size <= layout.rows && usable(set, c) }.maxByOrNull { (c, lost) ->
				lost.count { needed(layout.line(it)) } * 100 + lost.size + (if(c < layout.groupData) .5 else 0.0) - minOf(.4, (inColumn[c] ?: 0) * .01)
			} ?: break
			take(Step.Down(layout, set, column, lost, 1 + (inColumn[column] ?: 0)))
			alongLines()
		}
		open.values.forEach(left::addAll)
	}
	return Rescue(steps, left)
}

/**
 * Picks the steps to take if no more than [limit] bytes may be read: first those that save groups that cannot repair
 * themselves any more, then the lines that have lost the most. Also returns how many bytes the others would need.
 */
internal fun choose(layout: Layout, steps: List<Step>, limit: Long): Pair<List<Step>, Long> {
	fun Collection<Step>.cost() = sumOf { it.cost }
	val all = steps.cost()
	if(all <= limit) return Pair(steps, 0)
	val along = steps.filterIsInstance<Step.Along>().toMutableSet()
	// The steps down the columns of a set, and what makes them possible or follows from them.
	val parts = steps.filterIsInstance<Step.Down>().groupBy { it.set }.map { (set, down) ->
		val columns = down.map { it.column }.toSet(); val lines = down.flatMap { it.lost }.map(layout::line).toSet()
		val more = along.filter { s -> layout.setOf(s.line) == set && (s.line in lines || s.lost.any { layout.column(it) in columns }) }
		along.removeAll(more.toSet())
		down + more
	}.sortedBy { it.cost() } + along.sortedByDescending { it.lost.size }.map { listOf(it) }
	val chosen = HashSet<Step>(); var sum = 0L
	for(part in parts) if(sum + part.cost() <= limit) {
		sum += part.cost()
		chosen.addAll(part)
	}
	return Pair(steps.filter { it in chosen }, all - sum)
}
