"use strict";

// Erasure code for one group: a systematic Cauchy code over GF(2^64), the same
// field and coefficients as this repo's PAR3 engine. docs/dmid/PROTOCOL.md section 6.
//
// Blocks are read as little-endian 64-bit words. With data block j (0 .. k-1)
// and repair block r (0 .. gp-1):
//     repair[r] = XOR over j of data[j] / (j XOR (gs + r))
//
// The extra rows of section 9 use the same code down the columns of an upload. So
// `size` data blocks and the repair blocks for them are also known here by their
// positions: 0 to size - 1 for the data, and from `size` on for the repair blocks.

const wasm = require('./wasm');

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

// Sums of products: `count` of them, with `length` bytes each, in `blocks`. add() adds
// the product of each factor and of up to STEP bytes to one of them, from position `at`
// on. What is missing in the last word of `piece` counts as zeros. `factors` is what
// pack() returns. take() returns the sums when nothing is added any more.
const STEP = 64 << 10;

// This one does it in WebAssembly, in whose memory the sums are.
class FastSums {
	static room(count, length) { return rounded(count * 8) + STEP + count * rounded(length); }
	constructor(engine, count, length) {
		Object.assign(this, { engine, count, stride: rounded(length) });
		this.factors = engine.start;
		this.piece = this.factors + rounded(count * 8);
		this.first = this.piece + STEP;
		this.blocks = Array.from({ length: count }, (_, r) => engine.memory.subarray(this.first + r * this.stride, this.first + r * this.stride + length));
		this.clear();
	}
	clear() { this.engine.memory.fill(0, this.first, this.first + this.count * this.stride); }
	pack(factors) {
		const packed = Buffer.alloc(factors.length * 8);
		factors.forEach((f, r) => packed.writeBigUInt64LE(f, r * 8));
		return packed;
	}
	add(factors, piece, at) {
		const { memory, run } = this.engine, words = Math.ceil(piece.length / 8);
		factors.copy(memory, this.factors);
		piece.copy(memory, this.piece);
		memory.fill(0, this.piece + piece.length, this.piece + words * 8);
		run.mix(this.factors, this.count, this.piece, this.first + at, this.stride, words);
	}
	take() {
		// Each in memory of its own: one that is kept does not hold on to more than itself.
		const found = this.blocks.map(b => {
			const copy = Buffer.allocUnsafeSlow(b.length);
			b.copy(copy);
			return copy;
		});
		wasm.give(this.engine);
		return found;
	}
}
const rounded = n => Math.ceil(n / 64) * 64;

// The same in JavaScript, with one table of 256 entries for each byte of a word.
const tables = new Uint32Array(8 * 256 * 2);
const bigEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 0;
class SlowSums {
	constructor(count, length) {
		if(bigEndian) throw new Error('Repairs need WebAssembly on this machine');
		this.blocks = Array.from({ length: count }, () => Buffer.alloc(length));
	}
	clear() { for(const b of this.blocks) b.fill(0); }
	pack(factors) { return factors; }
	add(factors, piece, at) {
		if(piece.length % 8 || piece.byteOffset % 4) {
			const whole = Buffer.alloc(Math.ceil(piece.length / 8) * 8);
			piece.copy(whole);
			piece = whole;
		}
		const block = new Uint32Array(piece.buffer, piece.byteOffset, piece.length / 4), t = tables;
		for(const [r, sum] of this.blocks.entries()) {
			for(let byte = 0, bit = factors[r]; byte < 8; byte++) {
				const base = byte * 512;
				for(let i = 1; i < 256; i <<= 1) {
					const lo = Number(bit & 0xFFFFFFFFn), hi = Number(bit >> 32n);
					for(let j = 0; j < i; j++) {
						t[base + (i + j) * 2] = t[base + j * 2] ^ lo;
						t[base + (i + j) * 2 + 1] = t[base + j * 2 + 1] ^ hi;
					}
					bit <<= 1n;
					if(bit > MASK) bit ^= 0x1000000000000001Bn;
				}
			}
			const out = new Uint32Array(sum.buffer, sum.byteOffset + at, block.length);
			for(let w = 0; w < block.length; w += 2) {
				const lo = block[w], hi = block[w + 1];
				const a = (lo & 255) << 1, b = 512 | (lo >>> 7 & 510), d = 1024 | (lo >>> 15 & 510), e = 1536 | (lo >>> 23 & 510);
				const f = 2048 | (hi & 255) << 1, g = 2560 | (hi >>> 7 & 510), h = 3072 | (hi >>> 15 & 510), i = 3584 | (hi >>> 23 & 510);
				out[w] ^= t[a] ^ t[b] ^ t[d] ^ t[e] ^ t[f] ^ t[g] ^ t[h] ^ t[i];
				out[w + 1] ^= t[a + 1] ^ t[b + 1] ^ t[d + 1] ^ t[e + 1] ^ t[f + 1] ^ t[g + 1] ^ t[h + 1] ^ t[i + 1];
			}
		}
	}
	take() { return this.blocks; }
}
function sumsFor(count, length) {
	const engine = wasm.take(FastSums.room(count, length));
	return engine ? new FastSums(engine, count, length) : new SlowSums(count, length);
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

// Adds up blocks that come one or a few at a time, in any order, for what does not fit
// into memory at once. See recipe() for the lists. Add every data block that is not lost
// and the repair blocks in `using`, each once; a block of nothing but zeros can be left
// out. Then `blocks` holds the wanted ones, in the order of that list.
class Mixer {
	constructor(size, lost, using, wanted, blockLength) {
		this.weights = recipe(size, lost, using, wanted);
		this.sums = sumsFor(wanted.length, blockLength);
	}
	get blocks() { return this.sums.blocks; }
	// Begins again.
	clear() { this.sums.clear(); }
	// given: list of [position, block]. A block can be shorter than the others: the rest of
	// it counts as zeros.
	add(given) { for(const _ of this.steps(given)); }
	// The same in small steps, to do something else in between.
	*steps(given) {
		if(!this.blocks.length) return;
		const all = given.map(([position, block]) => [this.sums.pack(this.weights(position)), block]), length = Math.max(...given.map(([, block]) => block.length));
		// All blocks piece by piece: what a piece is added to stays in the processor's cache.
		for(let at = 0; at < length; at += STEP) for(const [factors, block] of all) {
			if(at >= block.length) continue;
			this.sums.add(factors, block.subarray(at, at + STEP), at);
			yield;
		}
	}
	// Returns the blocks. Nothing can be added any more then.
	take() { return this.sums.take(); }
}

// Returns the gp repair blocks for some data blocks, which can be shorter than
// blockLength: the rest counts as zeros.
function encode(blocks, gs, gp, blockLength) {
	const mixer = new Mixer(gs, [], [], Array.from({ length: gp }, (_, r) => gs + r), blockLength);
	mixer.add([...blocks.entries()]);
	return mixer.take();
}

// Rebuilds missing data blocks.
//   blocks:  array of k entries, a Buffer (up to blockLength) or null if missing
//   repairs: Map of r -> Buffer(blockLength), at least as many as are missing
// Resolves to a Map of j -> Buffer(blockLength). Rejects if signal says that nobody
// wants it any more.
async function rebuild(blocks, repairs, gs, blockLength, signal) {
	const missing = [], given = [];
	blocks.forEach((b, j) => { if(b) given.push([j, b]); else missing.push(j); });
	if(!missing.length) return new Map();
	const using = [...repairs.keys()].slice(0, missing.length).map(r => gs + r);
	if(using.length < missing.length) throw new Error('not enough repair blocks');
	for(const p of using) given.push([p, repairs.get(p - gs)]);
	const mixer = new Mixer(gs, missing, using, missing, blockLength);
	// This can take a second on a slow device, which has other things to do meanwhile.
	let since = Date.now();
	for(const _ of mixer.steps(given)) {
		if(signal && signal.aborted) throw signal.reason;
		if(Date.now() - since < 10) continue;
		await new Promise(setImmediate);
		since = Date.now();
	}
	const found = mixer.take();
	return new Map(missing.map((j, i) => [j, found[i]]));
}

module.exports = { encode, rebuild, Mixer, mul, inv };
