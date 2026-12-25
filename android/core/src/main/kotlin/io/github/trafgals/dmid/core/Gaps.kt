package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.util.BitSet
import java.util.concurrent.atomic.AtomicInteger

/**
 * Brings back the parts of a file that a download could not get and its groups could not repair: with the extra rows of
 * the upload, and what was saved of the file. docs/dmid/PROTOCOL.md section 9.
 *
 * What is calculated on the way and does not belong to the file is kept in [shelf] meanwhile, a file that is deleted in
 * the end. [saved] says which parts are there. [threads]: how many there should be, if there is enough [memory].
 */
internal class Gaps(private val layout: Layout, private val saved: BooleanArray, shelf: File, private val threads: Int, private val memory: Long,
		private val hands: Hands, private val tell: Teller, private val from: From) : Closeable {
	interface From {
		/** Those of the articles that are not there. */
		fun gone(numbers: IntArray): IntArray
		/** The content of an article, or null if the server has no good copy of it. */
		fun article(number: Int): ByteArray?
		/** Reads a part of the file, or puts one there. */
		fun read(chunk: Int, to: ByteArray)
		fun write(chunk: Int, data: ByteArray)
	}

	private val shelf = Shelf(shelf, layout)

	fun fill() {
		val lost = saved.indices.filter { !saved[it] }
		tell.begin(Phase.RESCUING, 0, lost.sumOf { layout.chunkLength(it).toLong() })
		for((set, some) in lost.groupBy { layout.setOf(layout.line(it)) }) {
			shelf.clear() // sets have nothing to do with each other
			try { fill(set, some) } catch(e: ForeignException) { /* then the extra rows are of no use here */ }
		}
		tell.tellNow()
	}

	/** Brings back what is possible of the [parts], which belong to one set. */
	private fun fill(set: Int, parts: List<Int>) {
		val absent = BitSet(); val looked = HashSet<Int>()
		// First only with columns of the file itself, because that is there already. Then with everything that can help.
		var thorough = false
		while(true) {
			val lost = parts.filter { !saved[it] }; val open = lost.map(layout::line).toSet()
			if(lost.isEmpty()) return
			val lines = (0 until layout.setSize + layout.rows).map { layout.lineAt(set, it) }.filter { it >= 0 && (thorough || it >= layout.groups || it in open) }
			val new = lines.filter(looked::add).flatMap { line ->
				val first = if(line < layout.groups) layout.groupData else 0
				(first until layout.groupData + layout.groupRepair).map { layout.at(line, it) }.filter { it >= 0 }
			}
			from.gone(new.toIntArray()).forEach(absent::set)

			val missing = lost + absent.stream().toArray().filter { it !in shelf }
			val rescue = rescue(layout, missing, thorough, { it in open }, { _, column -> thorough || column < layout.groupData })
			if(!thorough && rescue.left.any { it < layout.chunks }) {
				thorough = true
				continue
			}
			// Only what leads to parts of the file. What is not among them is needed if a later step reads it.
			val needed = HashSet<Int>()
			val steps = rescue.steps.asReversed().mapNotNull { step ->
				val wanted = step.lost.filter { it < layout.chunks || it in needed }
				if(wanted.isNotEmpty()) needed.addAll(step.needs)
				if(wanted.isEmpty()) null else Pair(step, wanted)
			}.asReversed()
			if(steps.isEmpty()) return
			// If something is not as it seemed to be, there may be another way.
			try { for((step, wanted) in steps) take(step, wanted) } catch(e: MissingException) { absent.set(e.number) }
		}
	}

	private fun take(step: Step, wanted: List<Int>) {
		val count = step.fetches(wanted.size, memory); val done = AtomicInteger()
		val bytes = wanted.filter { it < layout.chunks }.sumOf { layout.chunkLength(it).toLong() }
		fun share(n: Int) = bytes * n / count
		try {
			step.take(wanted, memory, threads, hands, { number, to -> content(number, to).also { done.incrementAndGet().let { tell.add(share(it) - share(it - 1)) } } }) { number, data ->
				if(number < layout.chunks) from.write(number, data) else shelf.put(number, data)
			}
		} catch(e: Throwable) {
			// What this would have brought back is still missing, except for what is there already.
			val there = wanted.filter { it < layout.chunks && saved[it] }.sumOf { layout.chunkLength(it).toLong() }
			tell.add(there - share(done.get()))
			throw e
		}
	}
	private fun content(number: Int, to: ByteArray): ByteArray {
		hands.check()
		if(number < layout.chunks) from.read(number, to)
		else if(number in shelf) shelf.get(number, to)
		else return from.article(number) ?: throw MissingException(number)
		return to
	}
	override fun close() = shelf.close()
}
