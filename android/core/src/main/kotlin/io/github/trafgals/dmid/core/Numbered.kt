package io.github.trafgals.dmid.core

import java.io.IOException
import java.util.concurrent.atomic.AtomicReferenceArray

/**
 * Articles of one [type] with numbers that only go up, of which the newest counts. Nothing tells a reader how many there
 * are, so it looks ahead in larger and larger [steps]. All numbers are below [end]. [open] makes something of an article, or
 * null if it is not valid. docs/dmid/PROTOCOL.md section 8, "Finding the newest revision".
 */
internal class Numbered<T : Any>(private val sealer: Sealer, private val type: Char, private val steps: List<Int>, private val end: Int,
		private val number: (T) -> Int, private val open: (Int, ByteArray) -> T?) {
	/**
	 * Finds the newest one, beginning with number [from], which was the newest once. Null if there is none. An exception
	 * means that this is not certain.
	 */
	fun newest(pool: Pool, from: Int, priority: Int = 0, wanted: () -> Boolean): T? {
		var best: T? = null; var problem: IOException? = null
		fun ask(numbers: List<Int>, attempts: IntRange): Boolean {
			val asked = numbers.filter { it < end }.flatMap { n -> attempts.map { Pair(n, it) } }
			val found = AtomicReferenceArray<Any>(asked.size)
			inParallel(asked.size) { i ->
				val (n, attempt) = asked[i]
				val (body, size) = pool.body(sealer.messageId(type, n, attempt), 4096, priority, wanted) ?: return@inParallel
				YEnc.decode(body, size)?.let { sealer.open(type, n, it) }?.let { found.set(i, open(n, it)) }
			}?.let { problem = it }
			@Suppress("UNCHECKED_CAST")
			best = asked.indices.mapNotNull { found.get(it) as T? }.maxByOrNull(number) ?: return false
			return true
		}
		// Each round at least halves the way to the newest.
		var at = from - 1
		while(true) {
			// The first copy of the next one may be gone.
			if(!ask(steps.map { at + it }, 0..0) && !ask(steps.map { at + it }, 1 until MAX_ATTEMPTS)) break
			at = number(best!!)
		}
		// What was wrong with the server then may be why nothing is found now.
		if(best == null && from > 0) best = newest(pool, 0, priority, wanted)
		if(best == null) problem?.let { throw it }
		return best
	}

	companion object {
		/** How far ahead to look: at the next few, and then twice as far each time up to [most]. */
		fun steps(most: Int): List<Int> = (1..8).toList() + generateSequence(16) { it * 2 }.takeWhile { it <= most }
	}
}
