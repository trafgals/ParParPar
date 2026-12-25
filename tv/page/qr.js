"use strict";

// Draws a QR code: always one of 37 x 37 dots (version 5, error correction M), which holds
// up to 84 bytes. That is enough for the address of a page on this TV, and one that many
// have used before: the format is ISO/IEC 18004.

const qr = (() => {
	const SIZE = 37, DATA = 43, BLOCKS = 2, EXTRA = 24; // bytes of text and of error correction in each block

	// Numbers of the field that the error correction calculates in.
	const power = [1], log = [];
	for(let i = 1; i < 255; i++) power[i] = power[i - 1] * 2 ^ (power[i - 1] > 127 ? 0x11d : 0);
	power.forEach((v, i) => { log[v] = i; });
	const times = (a, b) => a && b ? power[(log[a] + log[b]) % 255] : 0;
	let generator = [1];
	for(let i = 0; i < EXTRA; i++) generator = [...generator, 0].map((v, k) => v ^ (k ? times(generator[k - 1], power[i]) : 0));

	function correction(block) {
		const rest = [...block, ...new Array(EXTRA).fill(0)];
		for(let i = 0; i < DATA; i++) {
			const lead = rest[i];
			for(let k = 0; k <= EXTRA; k++) rest[i + k] ^= times(generator[k], lead);
		}
		return rest.slice(DATA);
	}
	// All bytes of the code, in the order in which they are drawn.
	function encode(text) {
		const bytes = Array.from(unescape(encodeURIComponent(text)), c => c.charCodeAt(0)), all = DATA * BLOCKS;
		if(bytes.length > all - 2) throw new RangeError('This is too long for the code');
		// 4 bits for the kind (bytes), 8 for the length, the text, 4 for its end
		const half = [4, bytes.length >> 4, bytes.length & 15, ...bytes.reduce((list, b) => list.concat(b >> 4, b & 15), []), 0];
		const data = [];
		for(let i = 0; i < half.length; i += 2) data.push(half[i] << 4 | half[i + 1]);
		for(let i = 0; data.length < all; i++) data.push(i % 2 ? 17 : 236);
		const blocks = [data.slice(0, DATA), data.slice(DATA)], more = blocks.map(correction), out = [];
		for(const list of [blocks, more]) for(let i = 0; i < list[0].length; i++) for(const b of list) out.push(b[i]);
		return out;
	}

	const MASKS = [
		(x, y) => (x + y) % 2, (x, y) => y % 2, x => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
		(x, y) => x * y % 2 + x * y % 3, (x, y) => (x * y % 2 + x * y % 3) % 2, (x, y) => ((x + y) % 2 + x * y % 3) % 2
	];
	// Rows of 0 and 1.
	function draw(bytes, mask) {
		const dots = Array.from({ length: SIZE }, () => new Array(SIZE).fill(null)), set = (x, y, v) => { if(y >= 0 && y < SIZE && x >= 0 && x < SIZE) dots[y][x] = v ? 1 : 0; };
		// The squares in three corners, with a border of white
		for(const [cx, cy] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]]) for(let y = -4; y <= 4; y++) for(let x = -4; x <= 4; x++) {
			const far = Math.max(Math.abs(x), Math.abs(y));
			set(cx + x, cy + y, far !== 2 && far !== 4);
		}
		for(let y = -2; y <= 2; y++) for(let x = -2; x <= 2; x++) set(30 + x, 30 + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
		for(let i = 8; i < SIZE - 8; i++) {
			set(i, 6, i % 2 === 0);
			set(6, i, i % 2 === 0);
		}
		// Which correction and mask, twice: 5 bits, and 10 that protect them
		let format = mask, rest = mask << 10; // "M" is 00
		for(let i = 14; i >= 10; i--) if(rest >> i & 1) rest ^= 0x537 << i - 10;
		format = (format << 10 | rest) ^ 0x5412;
		for(let i = 0; i < 15; i++) {
			const bit = format >> i & 1;
			if(i < 6) set(8, i, bit); else if(i < 8) set(8, i + 1, bit); else set(8, SIZE - 15 + i, bit);
			if(i < 8) set(SIZE - 1 - i, 8, bit); else set(i < 9 ? 7 : 14 - i, 8, bit);
		}
		set(8, SIZE - 8, 1);
		// The bytes, from the bottom right corner in columns two dots wide, up and down
		let n = 0;
		for(let right = SIZE - 1, up = true; right > 0; right -= 2, up = !up) {
			if(right === 6) right--;
			for(let i = 0; i < SIZE; i++) for(const x of [right, right - 1]) {
				const y = up ? SIZE - 1 - i : i;
				if(dots[y][x] !== null) continue;
				const bit = n < bytes.length * 8 ? bytes[n >> 3] >> 7 - n % 8 & 1 : 0;
				n++;
				dots[y][x] = bit ^ (MASKS[mask](x, y) ? 0 : 1);
			}
		}
		return dots;
	}
	// How hard it is to read: long lines, blocks, what looks like a corner, too dark or too light
	function trouble(dots) {
		let sum = 0, dark = 0;
		const columns = dots.map((_, x) => dots.map(row => row[x]));
		for(const lines of [dots, columns]) for(const line of lines) {
			const text = line.join('');
			for(const run of text.match(/0{5,}|1{5,}/g) || []) sum += run.length - 2;
			for(let i = 0; i + 11 <= SIZE; i++) if(/^(10111010000|00001011101)/.test(text.slice(i, i + 11))) sum += 40;
		}
		for(let y = 0; y < SIZE; y++) for(let x = 0; x < SIZE; x++) {
			dark += dots[y][x];
			if(x && y && dots[y][x] === dots[y - 1][x] && dots[y][x] === dots[y][x - 1] && dots[y][x] === dots[y - 1][x - 1]) sum += 3;
		}
		return sum + Math.floor(Math.abs(dark / SIZE / SIZE - .5) * 20) * 10;
	}
	function code(text) {
		const bytes = encode(text);
		return MASKS.map((_, mask) => draw(bytes, mask)).reduce((best, dots) => trouble(dots) < trouble(best) ? dots : best);
	}
	// On a canvas, one pixel for each dot
	function picture(text) {
		const dots = code(text), canvas = make('canvas', { width: SIZE, height: SIZE }), ctx = canvas.getContext('2d');
		ctx.fillStyle = '#fff';
		ctx.fillRect(0, 0, SIZE, SIZE);
		ctx.fillStyle = '#000';
		dots.forEach((row, y) => row.forEach((v, x) => { if(v) ctx.fillRect(x, y, 1, 1); }));
		return canvas;
	}
	return { code, picture };
})();
