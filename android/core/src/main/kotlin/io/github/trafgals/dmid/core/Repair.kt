package io.github.trafgals.dmid.core

import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Makes repair blocks and rebuilds lost chunks: a Cauchy code over GF(2^64) with the polynomial
 * x^64 + x^4 + x^3 + x + 1. docs/dmid/PROTOCOL.md section 6.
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
	// A coefficient depends on nothing but j xor (gs + r), which is less than 512. Finding an inverse takes long.
	private val inverses by lazy { LongArray(512) { inv(it.toLong()) } }
	internal fun coefficient(groupData: Int, j: Int, r: Int): Long = inverses[j xor (groupData + r)]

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
		val part = parts(missing, rows, groupData)
		// Straight from the blocks at hand to each missing one: only the results take more memory.
		val s = LongArray(blockLength / 8)
		return missing.withIndex().associate { (i, j) ->
			s.fill(0)
			for(r in rows) repairs.getValue(r).let { mulAdd(s, it, 0, it.size, part(groupData + r, i)) }
			blocks.forEachIndexed { n, b -> if(b != null) mulAdd(s, b, 0, b.size, part(n, i)) }
			j to ByteArray(blockLength).also { bytes(s, it, 0) }
		}
	}

	/** Makes repair blocks. The blocks to add are the data of the group, numbered from 0 on. */
	fun parity(groupData: Int, count: Int, blockLength: Int) = Mixer(count, blockLength) { j, r -> coefficient(groupData, j, r) }

	/**
	 * Rebuilds the data blocks [missing] of a group with the repair blocks [rows], which are as many. The blocks to add
	 * are these repair blocks, numbered from [groupData] on, and all the data of the group that is not missing.
	 */
	fun rebuild(missing: List<Int>, rows: List<Int>, groupData: Int, blockLength: Int) = Mixer(missing.size, blockLength, parts(missing, rows, groupData))

	/** By what to multiply a block, numbered as in [rebuild], to get what it adds to a missing one. */
	private fun parts(missing: List<Int>, rows: List<Int>, groupData: Int): (Int, Int) -> Long {
		val inverse = invert(rows.map { r -> LongArray(missing.size) { coefficient(groupData, missing[it], r) } })
		return { block, i ->
			if(block >= groupData) inverse[i][rows.indexOf(block - groupData)]
			else rows.indices.fold(0L) { c, k -> c xor mul(inverse[i][k], coefficient(groupData, block, rows[k])) }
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
class Mixer internal constructor(count: Int, val blockLength: Int, private val part: (block: Int, result: Int) -> Long) {
	private val results = Array(count) { LongArray(blockLength / 8) }

	/** Adds a block: the [length] bytes of [data] from [offset] on. A short one counts as padded with zeros. */
	fun add(block: Int, data: ByteArray, offset: Int, length: Int) {
		// Threads that come at the same time begin at different results, and so seldom wait for each other.
		for(i in results.indices) {
			val r = (i + block) % results.size
			synchronized(results[r]) { Repair.mulAdd(results[r], data, offset, length, part(block, r)) }
		}
	}
	/** Copies a result, once all blocks were added. */
	fun copy(result: Int, to: ByteArray, offset: Int) = synchronized(results[result]) { Repair.bytes(results[result], to, offset) }
}
