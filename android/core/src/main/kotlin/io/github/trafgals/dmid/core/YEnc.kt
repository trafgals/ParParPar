package io.github.trafgals.dmid.core

object YEnc {
	private val SIZE = Regex("(?:^| )size=(\\d{1,9})(?: |$)")
	private const val LF = '\n'.code.toByte()
	private const val CR = '\r'.code.toByte()
	private const val EQ = '='.code.toByte()
	private const val DOT = '.'.code.toByte()

	/**
	 * Decodes the first [n] bytes of an article body as received (dot-stuffed, without the
	 * final "."). Returns null if it is not a complete single-part yEnc body. The checksum is
	 * not verified: the decoded bytes are authenticated anyway.
	 */
	fun decode(body: ByteArray, n: Int): ByteArray? {
		var p = 0
		while(!startsWith(body, p, n, "=ybegin ")) {
			p = lineEnd(body, p, n) + 1
			if(p == 0) return null
		}
		var eol = lineEnd(body, p, n)
		if(eol < 0) return null
		val header = String(body, p, eol - p, Charsets.ISO_8859_1).trimEnd()
		val want = SIZE.find(header)?.groupValues?.get(1)?.toInt() ?: return null
		if(want > n) return null

		val out = ByteArray(want)
		var o = 0
		p = eol + 1
		var lineStart = true
		while(p < n) {
			var c = body[p++]
			if(lineStart) {
				lineStart = false
				if(c == DOT && p < n && body[p] == DOT) c = body[p++]
				else if(c == EQ && p < n && body[p] == 'y'.code.toByte()) {
					if(startsWith(body, p - 1, n, "=ypart ")) {
						eol = lineEnd(body, p, n)
						if(eol < 0) return null
						p = eol + 1
						lineStart = true
						continue
					}
					return if(startsWith(body, p - 1, n, "=yend ") && o == want) out else null
				}
			}
			if(c == LF) { lineStart = true; continue }
			if(c == CR) continue
			if(c == EQ) {
				if(p >= n) return null
				c = (body[p++] - 64).toByte()
			}
			if(o >= want) return null
			out[o++] = (c - 42).toByte()
		}
		return null // no =yend: truncated
	}

	private fun lineEnd(b: ByteArray, from: Int, n: Int): Int {
		for(i in from until n) if(b[i] == LF) return i
		return -1
	}
	private fun startsWith(b: ByteArray, at: Int, n: Int, s: String): Boolean {
		if(at + s.length > n) return false
		for(i in s.indices) if(b[at + i] != s[i].code.toByte()) return false
		return true
	}
}
