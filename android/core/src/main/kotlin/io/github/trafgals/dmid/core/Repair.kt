package io.github.trafgals.dmid.core

/**
 * Rebuilds lost chunks: a Cauchy code over GF(2^64) with the polynomial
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
	private fun coefficient(groupData: Int, j: Int, r: Int): Long = inv((j xor (groupData + r)).toLong())

	/** out ^= c * block, one table lookup per byte. A short block counts as padded with zeros. */
	private fun mulAdd(out: LongArray, block: ByteArray, c: Long, t: LongArray) {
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
		val full = block.size / 8
		var p = 0
		for(w in 0 until full) {
			out[w] = out[w] xor t[block[p].toInt() and 255] xor t[256 + (block[p + 1].toInt() and 255)] xor
				t[512 + (block[p + 2].toInt() and 255)] xor t[768 + (block[p + 3].toInt() and 255)] xor
				t[1024 + (block[p + 4].toInt() and 255)] xor t[1280 + (block[p + 5].toInt() and 255)] xor
				t[1536 + (block[p + 6].toInt() and 255)] xor t[1792 + (block[p + 7].toInt() and 255)]
			p += 8
		}
		for(k in p until block.size) out[full] = out[full] xor t[(k - p) * 256 + (block[k].toInt() and 255)]
	}

	private fun bytes(words: LongArray): ByteArray {
		val b = ByteArray(words.size * 8)
		for(w in words.indices) {
			var v = words[w]
			for(i in 0 until 8) { b[w * 8 + i] = v.toByte(); v = v ushr 8 }
		}
		return b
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
		val t = LongArray(8 * 256)
		val inverse = invert(rows.map { r -> LongArray(missing.size) { coefficient(groupData, missing[it], r) } })
		val known = rows.map { r -> LongArray(blocks.size) { if(blocks[it] == null) 0 else coefficient(groupData, it, r) } }
		// Straight from the blocks at hand to each missing one: only the results take more memory.
		val s = LongArray(blockLength / 8)
		return missing.withIndex().associate { (i, j) ->
			s.fill(0)
			rows.forEachIndexed { k, r -> mulAdd(s, repairs.getValue(r), inverse[i][k], t) }
			blocks.forEachIndexed { n, b ->
				if(b != null) mulAdd(s, b, rows.indices.fold(0L) { c, k -> c xor mul(inverse[i][k], known[k][n]) }, t)
			}
			j to bytes(s)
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
