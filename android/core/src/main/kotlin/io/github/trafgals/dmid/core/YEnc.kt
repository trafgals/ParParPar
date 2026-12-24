package io.github.trafgals.dmid.core

import java.io.OutputStream
import java.util.zip.CRC32

object YEnc {
	private val SIZE = Regex("(?:^| )size=(\\d{1,9})(?: |$)")
	private const val LF = '\n'.code.toByte()
	private const val CR = '\r'.code.toByte()
	private const val EQ = '='.code.toByte()
	private const val DOT = '.'.code.toByte()

	private const val LINE = 128
	// What to do with an encoded byte: 1 = always escape it (NUL, LF, CR, "="), 2 = escape it at the start or end of a
	// line (tab, space), 3 = escape it at the start of a line ("."), so that nothing has to be done about dots later.
	private val CLASS = ByteArray(256).also { c ->
		for(b in listOf(0, 10, 13, 61)) c[b] = 1
		for(b in listOf(9, 32)) c[b] = 2
		c[46] = 3
	}

	/**
	 * Writes the first [n] bytes of [data] as the body of an article. [onwritten] is told now and then how many
	 * of them are through.
	 */
	fun encode(data: ByteArray, n: Int, name: String, out: OutputStream, onwritten: (Int) -> Unit = {}) {
		val crc = CRC32().run { update(data, 0, n); value }
		out.write("=ybegin line=$LINE size=$n name=$name\r\n".toByteArray(Charsets.ISO_8859_1))
		// Two TLS records. Encoding goes piece by piece, so the encoded article never is in memory as a whole.
		val piece = ByteArray(32768)
		var i = 0; var p = 0
		while(i < n) {
			var col = 0
			while(col < LINE && i < n) {
				val c = data[i++].toInt() + 42 and 255
				val k = CLASS[c].toInt()
				if(k != 0 && (k == 1 || col == 0 || (k == 2 && (col == LINE - 1 || i == n)))) {
					piece[p++] = EQ
					piece[p++] = (c + 64).toByte()
					col += 2
				} else {
					piece[p++] = c.toByte()
					col++
				}
			}
			piece[p++] = CR
			piece[p++] = LF
			if(p > piece.size - (LINE + 3) || i == n) {
				out.write(piece, 0, p)
				onwritten(i)
				p = 0
			}
		}
		out.write("=yend size=$n crc32=${crc.toString(16).padStart(8, '0')}\r\n".toByteArray(Charsets.ISO_8859_1))
	}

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
