"use strict";

// Erasure code for one group: a systematic Cauchy code over GF(2^64), the same
// field and coefficients as this repo's PAR3 engine, so the native kernels do
// the work when they are available. docs/dmid/PROTOCOL.md section 6.
//
// Blocks are read as little-endian 64-bit words. With data block j (0 .. k-1)
// and repair block r (0 .. gp-1):
//     repair[r] = XOR over j of data[j] / (j XOR (gs + r))
//
// The extra rows of section 9 use the same code down the columns of an upload. So
// `size` data blocks and the repair blocks for them are also known here by their
// positions: 0 to size - 1 for the data, and from `size` on for the repair blocks.

const MASK = 0xFFFFFFFFFFFFFFFFn;

function mul(a, b) {
	let r = 0n;
	while(b !== 0n) {
		if(b & 1n) r ^= a;
		a <<= 1n;
		if(a > MASK) a ^= 0x1000000000000001Bn;
		b >>= 1n;
	}
	return r;
}
// a^(2^64 - 2)
function inv(a) {
	if(a === 0n) throw new RangeError('no inverse of 0');
	let r = 1n;
	for(let i = 0; i < 63; i++) {
		a = mul(a, a);
		r = mul(r, a);
	}
	return r;
}
const inverses = []; // positions are below 512, so there are only that many
// How much the data block at position j counts in the repair block at position r.
const factor = (j, r) => inverses[j ^ r] || (inverses[j ^ r] = inv(BigInt(j ^ r)));
const coefficient = (gs, j, r) => factor(j, gs + r);

let native;
function getNative() {
	if(native === undefined) {
		native = null;
		if(process.env.DMID_FORCE_JS !== '1') {
			try {
				const b = require('../../build/Release/parpar_gf64.node');
				if(typeof b.compute_recovery_with_coeff === 'function') native = b;
			} catch(e) { /* not built: use the JavaScript code below */ }
		}
	}
	return native;
}

// out ^= c * block, using one 256-entry table per byte of the word.
const tables = new Uint32Array(8 * 256 * 2);
function mulAdd(out, block, words, c) {
	for(let byte = 0, bit = c; byte < 8; byte++) {
		const base = byte * 512;
		for(let i = 1; i < 256; i <<= 1) {
			const lo = Number(bit & 0xFFFFFFFFn), hi = Number(bit >> 32n);
			for(let j = 0; j < i; j++) {
				tables[base + (i + j) * 2] = tables[base + j * 2] ^ lo;
				tables[base + (i + j) * 2 + 1] = tables[base + j * 2 + 1] ^ hi;
			}
			bit <<= 1n;
			if(bit > MASK) bit ^= 0x1000000000000001Bn;
		}
	}
	const t = tables;
	for(let w = 0; w < words * 2; w += 2) {
		const lo = block[w], hi = block[w + 1];
		const a = (lo & 255) << 1, b = 512 | (lo >>> 7 & 510), d = 1024 | (lo >>> 15 & 510), e = 1536 | (lo >>> 23 & 510);
		const f = 2048 | (hi & 255) << 1, g = 2560 | (hi >>> 7 & 510), h = 3072 | (hi >>> 15 & 510), i = 3584 | (hi >>> 23 & 510);
		out[w] ^= t[a] ^ t[b] ^ t[d] ^ t[e] ^ t[f] ^ t[g] ^ t[h] ^ t[i];
		out[w + 1] ^= t[a + 1] ^ t[b + 1] ^ t[d + 1] ^ t[e + 1] ^ t[f + 1] ^ t[g + 1] ^ t[h + 1] ^ t[i + 1];
	}
}

const bigEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 0;

// Multiplies a rows x cols matrix (array of rows of BigInt) by cols blocks.
// input: cols * blockLength bytes, blocks back to back. Returns rows blocks.
function apply(matrix, input, blockLength) {
	const rows = matrix.length, cols = matrix[0].length;
	const out = Buffer.alloc(rows * blockLength);
	const n = getNative();
	if(n) {
		const m = Buffer.alloc(rows * cols * 8);
		matrix.forEach((row, r) => row.forEach((c, j) => m.writeBigUInt64LE(c, (r * cols + j) * 8)));
		n.compute_recovery_with_coeff(m, input, out, cols, rows, blockLength, 0, 0, 0);
		return out;
	}
	if(bigEndian) throw new Error('Repair is not supported on big-endian machines without the native addon');
	if(input.byteOffset % 4) input = Buffer.from(new Uint8Array(input).buffer);
	const words = blockLength / 8;
	for(let r = 0; r < rows; r++) {
		const o = new Uint32Array(out.buffer, out.byteOffset + r * blockLength, words * 2);
		for(let j = 0; j < cols; j++)
			if(matrix[r][j] !== 0n)
				mulAdd(o, new Uint32Array(input.buffer, input.byteOffset + j * blockLength, words * 2), words, matrix[r][j]);
	}
	return out;
}

const encodeCache = new Map();
function encodeMatrix(k, gs, gp) {
	const key = `${k}:${gs}:${gp}`;
	let m = encodeCache.get(key);
	if(!m) {
		m = [];
		for(let r = 0; r < gp; r++) {
			m.push([]);
			for(let j = 0; j < k; j++) m[r].push(coefficient(gs, j, r));
		}
		if(encodeCache.size > 8) encodeCache.clear();
		encodeCache.set(key, m);
	}
	return m;
}

// data: k blocks back to back, the last one zero-padded. Returns gp blocks.
function encode(data, k, gs, gp, blockLength) {
	if(gp === 0) return Buffer.alloc(0);
	return apply(encodeMatrix(k, gs, gp), data, blockLength);
}

// Gauss-Jordan inverse of a small matrix. A Cauchy submatrix always has one.
function invert(a) {
	const n = a.length;
	const m = a.map((row, i) => row.concat(row.map((_, j) => i === j ? 1n : 0n)));
	for(let c = 0; c < n; c++) {
		let p = c;
		while(p < n && m[p][c] === 0n) p++;
		if(p === n) throw new Error('singular repair matrix');
		[m[c], m[p]] = [m[p], m[c]];
		const s = inv(m[c][c]);
		m[c] = m[c].map(x => x === 0n ? 0n : mul(x, s));
		for(let r = 0; r < n; r++) {
			const f = m[r][c];
			if(r !== c && f !== 0n) m[r] = m[r].map((x, i) => m[c][i] === 0n ? x : x ^ mul(f, m[c][i]));
		}
	}
	return m.map(row => row.slice(n));
}

// How to calculate blocks from others. All arguments are lists of positions:
//   lost:   the data blocks that are missing
//   using:  as many repair blocks, to take their place
//   wanted: the blocks to calculate, missing data as well as repair blocks
// Returns a function that tells how much a given block counts in each wanted one.
function recipe(size, lost, using, wanted) {
	// Each missing data block is a sum of the repair blocks, less what the other
	// data has put into them.
	const inverse = invert(using.map(r => lost.map(j => factor(j, r))));
	const through = wanted.map(w => w < size ? inverse[lost.indexOf(w)]
		: using.map((_, i) => lost.reduce((sum, j, l) => sum ^ mul(factor(j, w), inverse[l][i]), 0n)));
	return given => {
		const own = using.indexOf(given);
		return wanted.map((w, n) => own >= 0 ? through[n][own]
			: using.reduce((sum, r, i) => sum ^ mul(through[n][i], factor(given, r)), w < size ? 0n : factor(given, w)));
	};
}

// Rebuilds missing data blocks.
//   blocks:  array of k entries, a Buffer (up to blockLength) or null if missing
//   repairs: Map of r -> Buffer(blockLength), at least as many as are missing
// Resolves to a Map of j -> Buffer(blockLength). Rejects if signal says that nobody
// wants it any more.
async function rebuild(blocks, repairs, gs, blockLength, signal) {
	const missing = [];
	blocks.forEach((b, j) => { if(!b) missing.push(j); });
	if(!missing.length) return new Map();
	const rows = Array.from(repairs.keys()).slice(0, missing.length), using = rows.map(r => gs + r);
	if(rows.length < missing.length) throw new Error('not enough repair blocks');

	if(!getNative()) {
		// This takes seconds on a slow device, which has other things to do meanwhile.
		const mixer = new Mixer(gs, missing, using, missing, blockLength), pause = pauses(signal);
		for(const [j, b] of blocks.entries()) if(b) for(const _ of mixer.steps(j, b)) await pause();
		for(const r of rows) for(const _ of mixer.steps(gs + r, repairs.get(r))) await pause();
		return new Map(missing.map((j, i) => [j, mixer.blocks[i]]));
	}

	// What survived keeps its place in the input, and a repair block goes where
	// something is missing.
	const weights = recipe(gs, missing, using, missing), slot = new Map(missing.map((j, i) => [j, rows[i]]));
	const columns = blocks.map((b, j) => weights(b ? j : gs + slot.get(j)));
	const input = Buffer.alloc(blocks.length * blockLength);
	blocks.forEach((b, j) => (b || repairs.get(slot.get(j))).copy(input, j * blockLength));
	const out = apply(missing.map((_, i) => columns.map(c => c[i])), input, blockLength);
	// Copies, so a cached block does not keep the whole group's buffer alive.
	return new Map(missing.map((j, i) => [j, Buffer.from(out.subarray(i * blockLength, (i + 1) * blockLength))]));
}
// For work in many small steps: a function to call after each of them. It lets others have
// a turn when 10 ms have passed since the last time.
function pauses(signal) {
	let since = Date.now();
	return async () => {
		if(Date.now() - since < 10) return;
		await new Promise(setImmediate);
		if(signal && signal.aborted) throw signal.reason;
		since = Date.now();
	};
}

// Adds up blocks that come one at a time, in any order, for what does not fit into
// memory at once. See recipe() for the lists. Add every data block that is not lost
// and the repair blocks in `using`, each once; a block of nothing but zeros can be
// left out. Then `blocks` holds the wanted ones, in the order of that list.
const PIECE = 2 << 20;
const STEP = 64 << 10; // in JavaScript
const FEW = 256 << 10; // below that, starting the native code takes longer than the work itself
class Mixer {
	constructor(size, lost, using, wanted, blockLength) {
		this.weights = recipe(size, lost, using, wanted);
		this.blocks = wanted.map(() => Buffer.alloc(blockLength));
	}
	// block: can be shorter than the others. The rest of it counts as zeros.
	add(position, block) { for(const _ of this.steps(position, block)); }
	// The same in steps, to do something else in between.
	*steps(position, block) {
		if(!this.blocks.length) return;
		const factors = this.weights(position), rows = factors.length;
		const n = bigEndian || rows * block.length >= FEW ? getNative() : null;
		if(!n && bigEndian) throw new Error('Repair is not supported on big-endian machines without the native addon');
		if(block.length % 8 || block.byteOffset % 8) {
			const whole = Buffer.alloc(Math.ceil(block.length / 8) * 8);
			block.copy(whole);
			block = whole;
		}
		const matrix = Buffer.alloc(rows * 8);
		factors.forEach((f, r) => matrix.writeBigUInt64LE(f, r * 8));
		const size = n ? PIECE : STEP;
		for(let at = 0; at < block.length; at += size) {
			const piece = block.subarray(at, at + size), { length } = piece;
			if(!n) {
				const from = new Uint32Array(piece.buffer, piece.byteOffset, length / 4);
				for(const [r, b] of this.blocks.entries()) {
					if(factors[r] !== 0n) mulAdd(new Uint32Array(b.buffer, b.byteOffset + at, length / 4), from, length / 8, factors[r]);
					yield;
				}
				continue;
			}
			this.part = this.part || Buffer.alloc(rows * Math.min(PIECE, this.blocks[0].length));
			n.compute_recovery_with_coeff(matrix, piece, this.part, 1, rows, length, 0, 0, 0);
			this.blocks.forEach((b, r) => {
				const sum = new BigUint64Array(b.buffer, b.byteOffset + at, length / 8), more = new BigUint64Array(this.part.buffer, this.part.byteOffset + r * length, length / 8);
				for(let i = 0; i < sum.length; i++) sum[i] ^= more[i];
			});
			yield;
		}
	}
}

module.exports = {
	encode, rebuild, Mixer, mul, inv, coefficient,
	usingNative: () => !!getNative(),
	_reset() { native = undefined; }
};
