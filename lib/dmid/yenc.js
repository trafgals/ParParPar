"use strict";

// yEnc (http://www.yenc.org/yenc-draft.1.3.txt), the usual way to carry binary
// data in Usenet articles. The encoder also does NNTP dot-stuffing, by escaping
// a "." at the start of a line; the decoder undoes both forms.

const zlib = require('zlib');

const LINE = 128;
const CR = 13, LF = 10, EQ = 61, DOT = 46;

// Class of each encoded byte: 1 = always escape (NUL, LF, CR, "="),
// 2 = escape at the start or end of a line (TAB, space),
// 3 = escape at the start of a line (".").
const CLASS = new Uint8Array(256);
CLASS[0] = CLASS[LF] = CLASS[CR] = CLASS[EQ] = 1;
CLASS[9] = CLASS[32] = 2;
CLASS[DOT] = 3;

function encodeInto(src, dst, pos) {
	const n = src.length;
	let i = 0;
	while(i < n) {
		let col = 0;
		while(col < LINE && i < n) {
			const c = (src[i++] + 42) & 255;
			const k = CLASS[c];
			if(k !== 0 && (k === 1 || col === 0 || (k === 2 && (col === LINE - 1 || i === n)))) {
				dst[pos++] = EQ;
				dst[pos++] = (c + 64) & 255;
				col += 2;
			} else {
				dst[pos++] = c;
				col++;
			}
		}
		dst[pos++] = CR;
		dst[pos++] = LF;
	}
	return pos;
}

// Encodes a single-part yEnc body, "=ybegin" to "=yend", each line CRLF-ended.
function encode(data, name) {
	const head = Buffer.from(`=ybegin line=${LINE} size=${data.length} name=${name}\r\n`, 'latin1');
	const tail = Buffer.from(`=yend size=${data.length} crc32=${zlib.crc32(data).toString(16).padStart(8, '0')}\r\n`, 'latin1');
	const out = Buffer.allocUnsafe(head.length + data.length * 2 + Math.ceil(data.length / 64) * 2 + 2 + tail.length);
	head.copy(out, 0);
	const end = encodeInto(data, out, head.length);
	tail.copy(out, end);
	return out.subarray(0, end + tail.length);
}

// Decodes an article body as received (dot-stuffed, without the final ".").
// Returns null if it is not a complete single-part yEnc body. The checksum is
// not verified here: callers authenticate the decoded bytes.
function decode(body) {
	let p = body.indexOf('=ybegin ', 0, 'latin1');
	if(p !== 0 && !(p > 0 && body[p - 1] === LF)) return null;
	let eol = body.indexOf(LF, p);
	if(eol < 0) return null;
	const size = /(?:^| )size=(\d{1,10})(?: |$)/.exec(body.toString('latin1', p, eol).trimEnd());
	if(!size) return null;
	const want = Number(size[1]);
	if(want > body.length) return null;

	const out = Buffer.allocUnsafe(want);
	const n = body.length;
	let o = 0;
	p = eol + 1;
	let lineStart = true;
	while(p < n) {
		let c = body[p++];
		if(lineStart) {
			lineStart = false;
			if(c === DOT && body[p] === DOT) c = body[p++];
			else if(c === EQ && body[p] === 121 /* y */) {
				const line = body.toString('latin1', p - 1, Math.min(n, p + 200));
				if(line.startsWith('=ypart ')) {
					eol = body.indexOf(LF, p);
					if(eol < 0) return null;
					p = eol + 1;
					lineStart = true;
					continue;
				}
				return line.startsWith('=yend ') && o === want ? out : null;
			}
		}
		if(c === LF) { lineStart = true; continue; }
		if(c === CR) continue;
		if(c === EQ) {
			if(p >= n) return null;
			c = body[p++] - 64;
		}
		if(o >= want) return null;
		out[o++] = c - 42; // Buffer stores the low 8 bits
	}
	return null; // no =yend: truncated
}

module.exports = { encode, decode };
