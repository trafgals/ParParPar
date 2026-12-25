// The two kinds of work that every byte of an upload or a download can go through: the
// text form of articles (yenc.js says what that is) and the sums of repairs (parity.js).
// Both files hold the same in JavaScript, for where WebAssembly cannot be used.
//
// `node lib/dmid/wasm/build.js` compiles this to code.js, once for processors that can
// work on 16 bytes at a time, and once for older versions of Node.js that cannot.
// Whoever calls it has to leave SLACK bytes free after everything that is written.

typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;

#define EXPORT(name) __attribute__((export_name(#name)))
#define INLINE static inline __attribute__((always_inline))

// `wide` is as many bytes as can be worked on at once.
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
typedef v128_t wide;
#define WIDTH 16
INLINE wide load(const u8 *p) { return wasm_v128_load(p); }
INLINE void store(u8 *p, wide v) { wasm_v128_store(p, v); }
INLINE wide add(wide v, u8 n) { return wasm_i8x16_add(v, wasm_i8x16_splat(n)); }
INLINE wide is(wide v, u8 c) { return wasm_i8x16_eq(v, wasm_i8x16_splat(c)); }
INLINE wide either(wide a, wide b) { return wasm_v128_or(a, b); }
// How many bytes there are before the first that was found, or WIDTH if there is none.
INLINE int before(wide found) {
	return __builtin_ctz(wasm_i8x16_bitmask(found) | 1 << WIDTH);
}
#else
typedef u64 wide;
#define WIDTH 8
#define EACH(n) ((u64)(n) * 0x0101010101010101ull)
#define TOP EACH(0x80)
INLINE wide load(const u8 *p) { u64 v; __builtin_memcpy(&v, p, 8); return v; }
INLINE void store(u8 *p, wide v) { __builtin_memcpy(p, &v, 8); }
INLINE wide add(wide v, u8 n) { return ((v & ~TOP) + EACH(n & 127)) ^ ((v ^ EACH(n)) & TOP); }
// The top bit of each byte that is c. Those after the first can be wrong.
INLINE wide is(wide v, u8 c) { v ^= EACH(c); return (v - EACH(1)) & ~v & TOP; }
INLINE wide either(wide a, wide b) { return a | b; }
INLINE int before(wide found) { return found ? __builtin_ctzll(found) >> 3 : WIDTH; }
#endif

// Where there is room for what the functions below work on.
extern u8 __heap_base;
EXPORT(heap) u8 *heap(void) { return &__heap_base; }

// Decodes the lines of an article from in[p] on, up to one that begins with "=y".
// Returns where that begins, or -1 if there is none or if it would become more than
// `want` bytes. *done: how many bytes there are in `out`, before and after.
EXPORT(decode) int decode(const u8 *in, int p, int n, u8 *out, int want, int *done) {
	int o = *done;
	for(;;) { // at the start of a line
		if(p + 1 < n) {
			if(in[p] == '.' && in[p + 1] == '.') p++;
			else if(in[p] == '=' && in[p + 1] == 'y') { *done = o; return p; }
		}
		for(;;) {
			while(p + WIDTH <= n && o <= want) {
				wide v = load(in + p);
				int k = before(either(is(v, '='), either(is(v, '\r'), is(v, '\n'))));
				store(out + o, add(v, 256 - 42));
				p += k; o += k;
				if(k < WIDTH) break;
			}
			if(p >= n) return -1;
			u8 c = in[p++];
			if(c == '\n') break;
			if(c == '\r') continue;
			if(c == '=') {
				if(p >= n) return -1;
				c = in[p++] - 64;
			}
			if(o >= want) return -1;
			out[o++] = c - 42;
		}
	}
}

// Encodes n bytes in lines of 128 characters. Returns how many bytes that makes.
EXPORT(encode) int encode(const u8 *in, int n, u8 *out) {
	u8 *to = out;
	for(int i = 0; i < n;) {
		int column = 0;
		while(column < 128 && i < n) {
			// The first and the last of a line, and the last of all, have rules of their own.
			int most = 127 - column < n - 1 - i ? 127 - column : n - 1 - i;
			if(column && most > 0 && i + WIDTH <= n) {
				wide v = add(load(in + i), 42);
				int k = before(either(either(is(v, 0), is(v, '=')), either(is(v, '\r'), is(v, '\n'))));
				store(to, v);
				if(k > most) k = most;
				i += k; to += k; column += k;
				if(k == WIDTH) continue;
			}
			u8 c = in[i++] + 42;
			int first = column == 0, last = column == 127 || i == n, blank = c == '\t' || c == ' ';
			if(c == 0 || c == '\r' || c == '\n' || c == '=' || (first && c == '.') || ((first || last) && blank)) {
				*to++ = '=';
				c += 64;
				column++;
			}
			*to++ = c;
			column++;
		}
		*to++ = '\r';
		*to++ = '\n';
	}
	return to - out;
}

// Multiplied by x in the field of section 6 of the protocol.
INLINE u64 twice(u64 a) { return a << 1 ^ (0x1B & -(a >> 63)); }

// Adds in * factors[r] to each of the sums, for r = 0 to count - 1. They are `stride`
// bytes apart. A product is looked up in a table for each byte of a word.
#define BYTE(w, t) ((u32)((w) >> 8 * (t)) & 255)
static u64 tables[8 * 256 * 4] __attribute__((aligned(16)));
static void one(u64 f, const u64 *in, u64 *sum, int words) {
	for(int t = 0; t < 8; t++) {
		u64 *table = tables + t * 256;
		table[0] = 0;
		for(int i = 1; i < 256; i *= 2) {
			for(int j = 0; j < i; j++) table[i + j] = table[j] ^ f;
			f = twice(f);
		}
	}
	for(int i = 0; i < words; i++) {
		u64 w = in[i], product = 0;
#pragma unroll
		for(int t = 0; t < 8; t++) product ^= tables[t * 256 + BYTE(w, t)];
		sum[i] ^= product;
	}
}
#ifdef __wasm_simd128__
// Two or four at once: one or two pairs of products next to each other in the tables.
INLINE void several(const u64 *factors, const int pairs, const u64 *in, u64 *const *sums, int words) {
	v128_t *all = (v128_t *)tables;
	u64 f[4];
	for(int r = 0; r < 2 * pairs; r++) f[r] = factors[r];
	for(int t = 0; t < 8; t++) {
		v128_t *table = all + t * 256 * pairs;
		for(int h = 0; h < pairs; h++) table[h] = wasm_i64x2_splat(0);
		for(int i = 1; i < 256; i *= 2) for(int h = 0; h < pairs; h++) {
			v128_t both = wasm_i64x2_make(f[2 * h], f[2 * h + 1]);
			for(int j = 0; j < i; j++) table[(i + j) * pairs + h] = wasm_v128_xor(table[j * pairs + h], both);
			f[2 * h] = twice(f[2 * h]);
			f[2 * h + 1] = twice(f[2 * h + 1]);
		}
	}
	for(int i = 0; i < words; i++) {
		u64 w = in[i];
		v128_t product[2] = { wasm_i64x2_splat(0), wasm_i64x2_splat(0) };
#pragma unroll
		for(int t = 0; t < 8; t++) {
			const v128_t *entry = all + (t * 256 + BYTE(w, t)) * pairs;
#pragma unroll
			for(int h = 0; h < pairs; h++) product[h] = wasm_v128_xor(product[h], entry[h]);
		}
#pragma unroll
		for(int h = 0; h < pairs; h++) {
			sums[2 * h][i] ^= wasm_i64x2_extract_lane(product[h], 0);
			sums[2 * h + 1][i] ^= wasm_i64x2_extract_lane(product[h], 1);
		}
	}
}
#endif
EXPORT(mix) void mix(const u64 *factors, int count, const u64 *in, u8 *sums, long stride, int words) {
	int r = 0;
#define SUM(r) (u64 *)(sums + (r) * stride)
#ifdef __wasm_simd128__
	for(; count - r >= 4; r += 4) several(factors + r, 2, in, (u64 *[]){ SUM(r), SUM(r + 1), SUM(r + 2), SUM(r + 3) }, words);
	for(; count - r >= 2; r += 2) several(factors + r, 1, in, (u64 *[]){ SUM(r), SUM(r + 1) }, words);
#endif
	for(; r < count; r++) one(factors[r], in, SUM(r), words);
}
