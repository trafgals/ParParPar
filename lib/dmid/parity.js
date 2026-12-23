"use strict";

// Erasure code for one group: a systematic Cauchy code over GF(2^64), the same
// field and coefficients as this repo's PAR3 engine, so the native kernels do
// the work when they are available. docs/dmid/PROTOCOL.md section 6.
//
// Blocks are read as little-endian 64-bit words. With data block j (0 .. k-1)
// and repair block r (0 .. gp-1):
//     repair[r] = XOR over j of data[j] / (j XOR (gs + r))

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
const coefficient = (gs, j, r) => inv(BigInt(j ^ (gs + r)));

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

// Rebuilds missing data blocks.
//   blocks:  array of k entries, a Buffer (up to blockLength) or null if missing
//   repairs: Map of r -> Buffer(blockLength), at least as many as are missing
// Returns a Map of j -> Buffer(blockLength).
function reconstruct(blocks, repairs, gs, blockLength) {
	const k = blocks.length;
	const missing = [];
	blocks.forEach((b, j) => { if(!b) missing.push(j); });
	const result = new Map();
	if(!missing.length) return result;
	const rows = Array.from(repairs.keys()).slice(0, missing.length);
	if(rows.length < missing.length) throw new Error('not enough repair blocks');

	// Solve for the missing blocks in terms of what survived: survivors keep
	// their own column and each missing column carries one repair block.
	const inverse = invert(rows.map(r => missing.map(j => coefficient(gs, j, r))));
	const known = rows.map(r => blocks.map((b, j) => b ? coefficient(gs, j, r) : 0n));
	const slot = new Map(missing.map((j, i) => [j, i]));
	const matrix = inverse.map(row => blocks.map((b, j) => {
		if(!b) return row[slot.get(j)];
		let c = 0n;
		for(let i = 0; i < rows.length; i++) c ^= mul(row[i], known[i][j]);
		return c;
	}));
	const input = Buffer.alloc(k * blockLength);
	blocks.forEach((b, j) => (b || repairs.get(rows[slot.get(j)])).copy(input, j * blockLength));
	const out = apply(matrix, input, blockLength);
	// Copies, so a cached block does not keep the whole group's buffer alive.
	missing.forEach((j, i) => result.set(j, Buffer.from(out.subarray(i * blockLength, (i + 1) * blockLength))));
	return result;
}

module.exports = {
	encode, reconstruct, mul, inv, coefficient,
	usingNative: () => !!getNative(),
	_reset() { native = undefined; }
};
