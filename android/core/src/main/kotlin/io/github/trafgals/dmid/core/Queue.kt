package io.github.trafgals.dmid.core

import kotlin.math.max
import kotlin.math.min

/**
 * Which part of a long list of songs is in the queue. Every song in there is told to whoever shows what plays, so a
 * library with thousands of them has to come bit by bit.
 */
object Queue {
	/** So many are there before what plays, and so many from there on. */
	const val BEHIND = 100
	const val AHEAD = 400

	/** What is in the queue if number [at] of a list of [size] is to play. */
	fun around(at: Int, size: Int) = max(0, at - BEHIND) until min(size, at + AHEAD)

	/** Whether it is time for more, if number [at] of the [size] songs in the queue plays. */
	fun ends(at: Int, size: Int) = size - at <= BEHIND

	/** [new]: which ones of the whole list come to the end of the queue, and [gone]: how many leave it at the beginning */
	class More(val new: IntRange, val gone: Int)

	/** [last]: which one of the whole list, with its [size] songs, is the last one in the queue. */
	fun more(at: Int, last: Int, size: Int) = More(last + 1 until min(size, last + 1 + AHEAD), max(0, at - BEHIND))
}
