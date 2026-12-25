"use strict";

// yEnc (http://www.yenc.org/yenc-draft.1.3.txt), the usual way to carry binary
// data in Usenet articles. The encoder also does NNTP dot-stuffing, by escaping
// a "." at the start of a line; the decoder undoes both forms.

const zlib = require('zlib');
const wasm = require('./wasm');

const LINE = 128;
const CR = 13, LF = 10, EQ = 61, DOT = 46;

// Class of each encoded byte: 1 = always escape (NUL, LF, CR, "="),
// 2 = escape at the start or end of a line (TAB, space),
// 3 = escape at the start of a line (".").
const CLASS = new Uint8Array(256);
CLASS[0] = CLASS[LF] = CLASS[CR] = CLASS[EQ] = 1;
CLASS[9] = CLASS[32] = 2;
CLASS[DOT] = 3;

const rounded = n => Math.ceil(n / 64) * 64;

// The lines for n bytes of data in several parts. Only valid until the next call.
function lines(parts, n) {
	const most = n * 2 + Math.ceil(n / 64) * 2 + 2, engine = wasm.take(rounded(n) + most);
	if(engine) {
		const { memory, run, start } = engine, to = start + rounded(n);
		parts.reduce((at, part) => at + part.copy(memory, at), start);
		const length = run.encode(start, n, to);
		wasm.give(engine);
		return memory.subarray(to, to + length);
	}
	const out = Buffer.allocUnsafe(most), data = Buffer.concat(parts);
	let pos = 0, i = 0;
	while(i < n) {
		let col = 0;
		while(col < LINE && i < n) {
			const c = (data[i++] + 42) & 255;
			const k = CLASS[c];
			if(k !== 0 && (k === 1 || col === 0 || (k === 2 && (col === LINE - 1 || i === n)))) {
				out[pos++] = EQ;
				out[pos++] = (c + 64) & 255;
				col += 2;
			} else {
				out[pos++] = c;
				col++;
			}
		}
		out[pos++] = CR;
		out[pos++] = LF;
	}
	return out.subarray(0, pos);
}

// Encodes a single-part yEnc body, "=ybegin" to "=yend", each line CRLF-ended.
//   parts:  the data, as a list of Buffers that follow each other
//   before: text to put in front of it
function encode(parts, name, before = '') {
	const size = parts.reduce((sum, part) => sum + part.length, 0);
	// With an empty part, zlib would forget those before it.
	const crc = parts.reduce((sum, part) => (part.length ? zlib.crc32(part, sum) : sum), 0);
	const head = Buffer.from(`${before}=ybegin line=${LINE} size=${size} name=${name}\r\n`, 'utf8');
	const tail = Buffer.from(`=yend size=${size} crc32=${crc.toString(16).padStart(8, '0')}\r\n`, 'utf8');
	return Buffer.concat([head, lines(parts, size), tail]);
}

// Decodes lines step by step: goOn(p) begins at position p, which is the start of a line,
// and stops at the next one that begins with "=y". It returns where that is, or -1 if
// there is none or if that would become more than `want` bytes. `done` of them are in
// `out` then.
class FastLines {
	constructor(engine, body, want) {
		this.engine = engine;
		this.from = engine.start + 64; // before that: `done`
		this.to = this.from + rounded(body.length);
		this.length = body.length;
		this.want = want;
		body.copy(engine.memory, this.from);
		engine.memory.writeInt32LE(0, engine.start);
	}
	goOn(p) { return this.engine.run.decode(this.from, p, this.length, this.to, this.want, this.engine.start); }
	get done() { return this.engine.memory.readInt32LE(this.engine.start); }
	get out() { return this.engine.memory.subarray(this.to, this.to + this.want); }
}
class SlowLines {
	constructor(body, want) {
		this.body = body;
		this.want = want;
		this.done = 0;
		this.out = Buffer.allocUnsafe(want);
	}
	goOn(p) {
		const { body, want, out } = this, n = body.length;
		let o = this.done, lineStart = true;
		while(p < n) {
			let c = body[p++];
			if(lineStart) {
				lineStart = false;
				if(c === DOT && body[p] === DOT) c = body[p++];
				else if(c === EQ && body[p] === 121 /* y */) {
					this.done = o;
					return p - 1;
				}
			}
			if(c === LF) { lineStart = true; continue; }
			if(c === CR) continue;
			if(c === EQ) {
				if(p >= n) return -1;
				c = body[p++] - 64;
			}
			if(o >= want) return -1;
			out[o++] = c - 42; // Buffer stores the low 8 bits
		}
		return -1;
	}
}

// Decodes an article body as received (dot-stuffed, without the final ".").
// Returns null if it is not a complete single-part yEnc body. The checksum is
// not verified here: callers authenticate the decoded bytes. The result is only
// valid until the next call.
function decode(body) {
	let p = body.indexOf('=ybegin ', 0, 'latin1');
	if(p !== 0 && !(p > 0 && body[p - 1] === LF)) return null;
	const eol = body.indexOf(LF, p);
	if(eol < 0) return null;
	const size = /(?:^| )size=(\d{1,10})(?: |$)/.exec(body.toString('latin1', p, eol).trimEnd());
	if(!size) return null;
	const want = Number(size[1]);
	if(want > body.length) return null;

	const engine = wasm.take(64 + rounded(body.length) + want), work = engine ? new FastLines(engine, body, want) : new SlowLines(body, want);
	let found = null;
	for(p = work.goOn(eol + 1); p >= 0; p = work.goOn(p + 1)) {
		const line = body.toString('latin1', p, Math.min(body.length, p + 200));
		if(!line.startsWith('=ypart ')) {
			if(line.startsWith('=yend ') && work.done === want) found = work.out;
			break;
		}
		p = body.indexOf(LF, p);
		if(p < 0) break;
	}
	if(engine) wasm.give(engine);
	return found;
}

module.exports = { encode, decode };
