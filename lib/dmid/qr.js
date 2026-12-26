"use strict";

// QR codes (ISO/IEC 18004) for links that go from one screen to another device: text as
// bytes, with error correction level M, which still reads with 15 % of the code hidden.

const PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26]; // bytes for error correction in each block, by version
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17];
const LEVEL = 0; // M, as it is written in the code

// Multiplication in GF(2^8) with the polynomial of QR codes.
const times = (a, b) => {
	let r = 0;
	for(let i = 7; i >= 0; i--) r = (r << 1 ^ (r >> 7) * 0x11d) ^ (b >> i & 1) * a;
	return r;
};
// Reed-Solomon: the rest of dividing the data by (x - 1)(x - 2)(x - 4)…
function correction(data, count) {
	const by = Array(count - 1).fill(0).concat(1), rest = Array(count).fill(0);
	for(let i = 0, root = 1; i < count; i++, root = times(root, 2))
		for(let j = 0; j < count; j++) by[j] = times(by[j], root) ^ (by[j + 1] || 0);
	for(const b of data) {
		const factor = b ^ rest.shift();
		rest.push(0);
		by.forEach((c, i) => { rest[i] ^= times(c, factor); });
	}
	return rest;
}

const alignments = v => {
	if(v === 1) return [];
	const count = Math.floor(v / 7) + 2, step = Math.floor((v * 8 + count * 3 + 5) / (count * 4 - 4)) * 2, all = [6];
	for(let i = 0; i < count - 1; i++) all.splice(1, 0, v * 4 + 10 - i * step);
	return all;
};
// How many bytes fit in, those for correction included.
function capacity(v) {
	const n = v === 1 ? 0 : Math.floor(v / 7) + 2;
	return Math.floor(((16 * v + 128) * v + 64 - (n ? (25 * n - 10) * n - 55 : 0) - (v >= 7 ? 36 : 0)) / 8);
}
const room = v => capacity(v) - PER_BLOCK[v - 1] * BLOCKS[v - 1];

// The bytes of the code: length, text, filling, and what corrects errors, block by block.
function codewords(text, v) {
	const bits = [0, 1, 0, 0], put = (n, count) => { for(let i = count - 1; i >= 0; i--) bits.push(n >> i & 1); };
	put(text.length, v < 10 ? 8 : 16);
	for(const b of text) put(b, 8);
	const all = room(v);
	for(let i = 0; i < 4 && bits.length < all * 8; i++) bits.push(0);
	while(bits.length % 8) bits.push(0);
	const data = [];
	for(let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
	for(let fill = 0xec; data.length < all; fill ^= 0xec ^ 0x11) data.push(fill);

	const count = BLOCKS[v - 1], short = Math.floor(all / count), long = all % count, blocks = [];
	for(let i = 0, at = 0; i < count; i++) {
		const end = at + short + (i >= count - long ? 1 : 0);
		blocks.push(data.slice(at, end));
		at = end;
	}
	const extra = blocks.map(b => correction(b, PER_BLOCK[v - 1])), out = [];
	for(let i = 0; i <= short; i++) for(const b of blocks) if(i < b.length) out.push(b[i]);
	for(let i = 0; i < PER_BLOCK[v - 1]; i++) for(const e of extra) out.push(e[i]);
	return out;
}

const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, x => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
	(x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2];

// Checks for what is hard to read: long lines, squares, what looks like a corner, and too much of one colour.
function badness(dark) {
	const size = dark.length;
	let bad = 0, count = 0;
	for(const line of [...dark, ...dark.map((_, x) => dark.map(row => row[x]))]) {
		const text = line.map(d => d ? 1 : 0).join('');
		for(const run of text.match(/0+|1+/g)) if(run.length >= 5) bad += run.length - 2;
		for(let i = 0; i + 11 <= size; i++) if(/^(10111010000|00001011101)$/.test(text.slice(i, i + 11))) bad += 40;
	}
	for(let y = 0; y < size; y++) for(let x = 0; x < size; x++) {
		count += dark[y][x] ? 1 : 0;
		if(y && x && dark[y][x] === dark[y - 1][x] && dark[y][x] === dark[y][x - 1] && dark[y][x] === dark[y - 1][x - 1]) bad += 3;
	}
	return bad + Math.floor(Math.abs(count * 20 - size * size * 10) / (size * size)) * 10;
}

// Returns the code as rows of true (dark) and false, without the light border of 4 that it needs.
function encode(string) {
	const text = Buffer.from(string, 'utf8');
	let v = 1;
	while(v <= BLOCKS.length && (text.length + (v < 10 ? 2 : 3)) > room(v)) v++;
	if(v > BLOCKS.length) throw new RangeError('This is too much text for a QR code');
	const size = v * 4 + 17, grid = () => Array.from({ length: size }, () => Array(size).fill(false)), dark = grid(), fixed = grid();
	const set = (x, y, on) => { if(x >= 0 && y >= 0 && x < size && y < size) { dark[y][x] = !!on; fixed[y][x] = true; } };
	for(let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
	for(const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]])
		for(let y = -4; y <= 4; y++) for(let x = -4; x <= 4; x++) { const d = Math.max(Math.abs(x), Math.abs(y)); set(cx + x, cy + y, d !== 2 && d !== 4); }
	const spots = alignments(v), last = spots.length - 1;
	spots.forEach((cx, i) => spots.forEach((cy, j) => {
		if((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
		for(let y = -2; y <= 2; y++) for(let x = -2; x <= 2; x++) set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
	}));
	const format = mask => {
		const data = LEVEL << 3 | mask;
		let rest = data;
		for(let i = 0; i < 10; i++) rest = rest << 1 ^ (rest >> 9) * 0x537;
		const bits = (data << 10 | rest) ^ 0x5412, bit = i => bits >> i & 1;
		for(let i = 0; i < 6; i++) set(8, i, bit(i));
		set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
		for(let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
		for(let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
		for(let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
		set(8, size - 8, true);
	};
	format(0); // keeps the place free
	if(v >= 7) {
		let rest = v;
		for(let i = 0; i < 12; i++) rest = rest << 1 ^ (rest >> 11) * 0x1f25;
		const bits = v << 12 | rest;
		for(let i = 0; i < 18; i++) { const a = size - 11 + i % 3, b = Math.floor(i / 3); set(a, b, bits >> i & 1); set(b, a, bits >> i & 1); }
	}
	// In columns of two from the right, up and down in turn.
	const words = codewords(text, v);
	let n = 0;
	for(let right = size - 1; right >= 1; right -= 2) {
		if(right === 6) right = 5;
		for(let i = 0; i < size; i++) for(let j = 0; j < 2; j++) {
			const x = right - j, y = (right + 1 & 2) === 0 ? size - 1 - i : i;
			if(!fixed[y][x] && n < words.length * 8) { dark[y][x] = !!(words[n >> 3] >> 7 - (n & 7) & 1); n++; }
		}
	}
	const flip = mask => { for(let y = 0; y < size; y++) for(let x = 0; x < size; x++) if(!fixed[y][x] && !MASKS[mask](x, y)) dark[y][x] = !dark[y][x]; };
	let best = 0, least = Infinity;
	for(let mask = 0; mask < 8; mask++) {
		flip(mask); format(mask);
		const bad = badness(dark);
		if(bad < least) { least = bad; best = mask; }
		flip(mask);
	}
	flip(best); format(best);
	return dark;
}

const BORDER = 4;
// For the attribute `d` of an SVG path: every dark row is a line of squares of 1 by 1.
function path(rows) {
	const line = (row, x, y) => { const end = row.indexOf(false, x); return `M${x + BORDER} ${y + BORDER}h${(end < 0 ? row.length : end) - x}v1H${x + BORDER}z`; };
	return rows.map((row, y) => row.map((on, x) => on && !row[x - 1] ? line(row, x, y) : '').join('')).join('');
}
// For a terminal, with two rows in each line. The colours are set, because a light code on a
// dark background cannot be read by every camera.
function terminal(rows) {
	const at = (x, y) => (rows[y] || [])[x] || false, lines = [];
	for(let y = -BORDER; y < rows.length + BORDER; y += 2) {
		let line = '';
		for(let x = -BORDER; x < rows.length + BORDER; x++) line += at(x, y) ? at(x, y + 1) ? '\u2588' : '\u2580' : at(x, y + 1) ? '\u2584' : ' ';
		lines.push(`\x1b[30;107m${line}\x1b[0m`);
	}
	return lines.join('\n');
}

module.exports = { encode, path, terminal, BORDER };
