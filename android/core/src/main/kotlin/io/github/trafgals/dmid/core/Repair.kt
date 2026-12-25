package io.github.trafgals.dmid.core

import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Makes repair blocks and rebuilds what is lost: a Cauchy code over GF(2^64) with the polynomial
 * x^64 + x^4 + x^3 + x + 1. docs/dmid/PROTOCOL.md section 6.
 *
 * Extra rows use the same code down the columns of an upload (section 9). So blocks that belong together are known by
 * their positions here, whatever they are: the data from 0 on, and the repair blocks from the size of the group or set on.
 */
object Repair {
	fun mul(x: Long, y: Long): Long {
		var a = x; var b = y; var r = 0L
		while(b != 0L) {
			if(b and 1L != 0L) r = r xor a
			a = double(a)
			b = b ushr 1
		}
		return r
	}
	private fun double(a: Long): Long = (a shl 1) xor (if(a < 0) 0x1BL else 0L)

	/** a^(2^64 - 2) */
	fun inv(x: Long): Long {
		var a = x; var r = 1L
		repeat(63) { a = mul(a, a); r = mul(r, a) }
		return r
	}
	// All positions are below 512, so there are only that many. Finding an inverse takes long.
	private val inverses by lazy { LongArray(512) { inv(it.toLong()) } }
	/** By what the data at position [j] is multiplied in the repair block at position [r]. */
	private fun factor(j: Int, r: Int): Long = inverses[j xor r]

	private class Scratch { val table = LongArray(8 * 256); val words = LongArray(2048) }
	private val scratch = ThreadLocal.withInitial { Scratch() }

	/**
	 * out ^= c * block, one table lookup per byte. The block is the [length] bytes from [offset] on. A short one
	 * counts as padded with zeros.
	 */
	internal fun mulAdd(out: LongArray, block: ByteArray, offset: Int, length: Int, c: Long) {
		val (t, words) = scratch.get().run { Pair(table, words) }
		var bit = c
		for(byte in 0 until 8) {
			val base = byte * 256
			var i = 1
			while(i < 256) {
				for(j in 0 until i) t[base + i + j] = t[base + j] xor bit
				bit = double(bit)
				i = i shl 1
			}
		}
		val full = length / 8
		var at = 0
		while(at < full) {
			val n = minOf(words.size, full - at)
			ByteBuffer.wrap(block, offset + at * 8, n * 8).order(ByteOrder.LITTLE_ENDIAN).asLongBuffer().get(words, 0, n)
			add(out, at, words, n, t)
			at += n
		}
		for(k in 0 until length % 8) out[full] = out[full] xor t[k * 256 + (block[offset + full * 8 + k].toInt() and 255)]
	}
	private fun add(out: LongArray, at: Int, words: LongArray, n: Int, t: LongArray) {
		for(w in 0 until n) {
			val v = words[w]; val lo = v.toInt(); val hi = (v ushr 32).toInt()
			out[at + w] = out[at + w] xor
				t[lo and 255] xor t[256 + (lo ushr 8 and 255)] xor t[512 + (lo ushr 16 and 255)] xor t[768 + (lo ushr 24)] xor
				t[1024 + (hi and 255)] xor t[1280 + (hi ushr 8 and 255)] xor t[1536 + (hi ushr 16 and 255)] xor t[1792 + (hi ushr 24)]
		}
	}

	internal fun bytes(words: LongArray, to: ByteArray, offset: Int) {
		ByteBuffer.wrap(to, offset, words.size * 8).order(ByteOrder.LITTLE_ENDIAN).asLongBuffer().put(words)
	}

	/**
	 * [blocks] holds the data blocks of a group, null where one is missing; [repairs] maps
	 * repair block numbers to their content, at least as many as are missing. Returns the
	 * missing blocks by position, each [blockLength] bytes long.
	 */
	fun reconstruct(blocks: List<ByteArray?>, repairs: Map<Int, ByteArray>, groupData: Int, blockLength: Int): Map<Int, ByteArray> {
		val missing = blocks.indices.filter { blocks[it] == null }
		val rows = repairs.keys.take(missing.size)
		require(rows.size == missing.size) { "not enough repair blocks" }
		val part = parts(groupData, missing, rows.map { groupData + it }, missing)
		// Straight from the blocks at hand to each missing one: only the results take more memory.
		val s = LongArray(blockLength / 8)
		return missing.withIndex().associate { (i, j) ->
			s.fill(0)
			for(r in rows) repairs.getValue(r).let { mulAdd(s, it, 0, it.size, part(groupData + r, i)) }
			blocks.forEachIndexed { n, b -> if(b != null) mulAdd(s, b, 0, b.size, part(n, i)) }
			j to ByteArray(blockLength).also { bytes(s, it, 0) }
		}
	}

	/** Makes repair blocks from all the data of a group. */
	fun parity(groupData: Int, count: Int, blockLength: Int) = mixer(groupData, listOf(), listOf(), List(count) { groupData + it }, blockLength)

	/**
	 * Calculates the blocks at the positions [wanted], in a group or set of the given [size]: repair blocks, and data that
	 * is among the [missing]. The repair blocks [using], which are as many as those, take their place. To add are these, and
	 * all the data that is not missing.
	 */
	fun mixer(size: Int, missing: List<Int>, using: List<Int>, wanted: List<Int>, blockLength: Int): Mixer {
		require(using.size == missing.size && wanted.all { it >= size || it in missing }) { "cannot make $wanted from $using without $missing" }
		return Mixer(wanted.size, blockLength, parts(size, missing, using, wanted))
	}

	/** By what to multiply a block to get what it adds to one of those that are wanted. For the arguments see [mixer]. */
	private fun parts(size: Int, missing: List<Int>, using: List<Int>, wanted: List<Int>): (position: Int, result: Int) -> Long {
		fun sum(n: Int, one: (Int) -> Long) = (0 until n).fold(0L) { all, i -> all xor one(i) }
		// Each missing block is a sum of the repair blocks, without what the other data has put into them.
		val inverse = invert(using.map { r -> LongArray(missing.size) { factor(missing[it], r) } })
		val through = wanted.map { w ->
			if(w < size) inverse[missing.indexOf(w)] else LongArray(using.size) { i -> sum(missing.size) { mul(factor(missing[it], w), inverse[it][i]) } }
		}
		return { position, result ->
			val own = using.indexOf(position); val w = wanted[result]
			if(own >= 0) through[result][own]
			else sum(using.size) { mul(through[result][it], factor(position, using[it])) } xor (if(w < size) 0L else factor(position, w))
		}
	}

	/** Gauss-Jordan elimination. A Cauchy matrix always has an inverse. */
	private fun invert(a: List<LongArray>): List<LongArray> {
		val n = a.size
		val m = Array(n) { i -> LongArray(2 * n) { j -> if(j < n) a[i][j] else if(j - n == i) 1L else 0L } }
		for(c in 0 until n) {
			val p = (c until n).first { m[it][c] != 0L }
			m[c] = m[p].also { m[p] = m[c] }
			val s = inv(m[c][c])
			for(i in 0 until 2 * n) m[c][i] = mul(m[c][i], s)
			for(r in 0 until n) {
				val f = m[r][c]
				if(r != c && f != 0L) for(i in 0 until 2 * n) m[r][i] = m[r][i] xor mul(f, m[c][i])
			}
		}
		return m.map { it.copyOfRange(n, 2 * n) }
	}
}

/**
 * Makes blocks out of others while those come in: in any order, and from several threads. Only the results have to be
 * in memory. [part] says by what to multiply a block to get what it adds to a result.
 */
class Mixer internal constructor(count: Int, val blockLength: Int, private val part: (position: Int, result: Int) -> Long) {
	private val results = Array(count) { LongArray(blockLength / 8) }

	/** Adds a block: the [length] bytes of [data] from [offset] on. A short one counts as padded with zeros. */
	fun add(position: Int, data: ByteArray, offset: Int, length: Int) {
		// Threads that come at the same time begin at different results, and so seldom wait for each other.
		for(i in results.indices) {
			val r = (i + position) % results.size; val by = part(position, r)
			synchronized(results[r]) { Repair.mulAdd(results[r], data, offset, length, by) }
		}
	}
	/** Copies a result, once all blocks were added. */
	fun copy(result: Int, to: ByteArray, offset: Int) = synchronized(results[result]) { Repair.bytes(results[result], to, offset) }
	/** Starts anew, for the same positions. */
	fun clear() = results.forEach { synchronized(it) { it.fill(0) } }
}
