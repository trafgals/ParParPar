"use strict";

// DMID building blocks: link, layout, encryption, yEnc, repair code, settings.
// Run: node test/dmid-unit.js

const test = require('node:test');
const zlib = require('zlib');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const dmid = require('../lib/dmid');
const { link: links, Layout, Sealer, config, media, convert, versions, small, library, curate } = dmid;
const yenc = require('../lib/dmid/yenc');
const parity = require('../lib/dmid/parity');
const wasm = require('../lib/dmid/wasm');
const article = require('../lib/dmid/article');
const { parseRange } = require('../lib/dmid/server');
const { Meter } = require('../lib/dmid/nntp');
const { fakeFfmpeg } = require('./support/fake-ffmpeg');
const { MockNntp } = require('./support/mock-nntp');
const { makeRows, findRows } = require('../lib/dmid/rows');
const { forEachLimit } = require('../lib/dmid/limit');
const { plan, solveColumn, solveLine } = require('../lib/dmid/rescue');
const vectors = require('./fixtures/dmid-vectors.json');

const posting = { from: 'a <a@example.com>', groups: ['alt.binaries.test'] };

// Goes through the ways in which the hard work can be done here: 'wide' and 'plain' are
// WebAssembly, and 'none' is JavaScript.
function *kinds(t) {
	t.after(() => wasm.only(null));
	for(const kind of ['wide', 'plain', 'none']) {
		if(wasm.only(kind)) yield kind;
		else console.log(`# ${kind} cannot be tested with ${process.version}`);
	}
}

// Encryption returns an empty part too, and zlib begins again from 0 with that one.
test('articles carry the right checksum', () => {
	const sealer = new dmid.Sealer(dmid.link.create({ xl: 1e6, dn: 'x' })), posting = { from: 'a@b.invalid', groups: ['alt.binaries.test'] };
	const plain = crypto.randomBytes(5000), raw = article.build(sealer, 'd', 0, 0, plain, posting);
	const sealed = Buffer.concat(sealer.seal('d', 0, plain));
	assert.match(raw.toString('latin1'), new RegExp(`=yend size=${sealed.length} crc32=${zlib.crc32(sealed).toString(16).padStart(8, '0')}\r\n$`));
});

test('published test vectors', () => {
	const link = links.parse(vectors.link);
	assert.strictEqual(links.format(link), vectors.link);
	const s = new Sealer(link);
	for(const v of vectors.messageIds) assert.strictEqual(s.messageId(v.type, v.index, v.attempt), v.id);
	const file = Buffer.from(vectors.file, 'hex');
	assert.strictEqual(file.length, link.xl);
	const l = new Layout(link);
	for(const v of vectors.articles) {
		let plain;
		if(v.type === 'd') plain = file.subarray(v.index * link.cs, v.index * link.cs + l.chunkLength(v.index));
		else {
			const g = Math.floor(v.index / link.gp), chunks = Array.from({ length: l.groupCount(g) }, (_, c) => (l.groupFirst(g) + c) * link.cs).map(at => file.subarray(at, at + link.cs));
			plain = parity.encode(chunks, link.gs, link.gp, l.blockLength(g))[v.index % link.gp];
		}
		const hash = b => crypto.createHash('sha256').update(b).digest('hex');
		assert.strictEqual(hash(plain), v.plainSha256, `${v.type}${v.index} content`);
		assert.strictEqual(hash(Buffer.concat(s.seal(v.type, v.index, plain))), v.sealedSha256, `${v.type}${v.index} encrypted`);
	}
	const { text, id, sealedSha256 } = vectors.list, list = versions.parseList(text);
	assert.strictEqual(versions.formatList(list), text);
	assert.strictEqual(s.messageId('m', 0, 0), id);
	assert.strictEqual(crypto.createHash('sha256').update(Buffer.concat(s.seal('m', 0, Buffer.from(text)))).digest('hex'), sealedSha256);
});

test('link: round trip and tolerated variations', () => {
	const l = links.create({ xl: 123456789, dn: 'Björk & café 100%.mp4' });
	const text = links.format(l);
	assert.deepStrictEqual(links.parse(text), l);
	assert.deepStrictEqual(links.parse('  ' + text + '\n'), l);
	assert.deepStrictEqual(links.parse(text.replace('urn:dmid:', 'urn%3Admid%3A')), l);
	assert.deepStrictEqual(links.parse(text + '&future=1'), l);
	assert.strictEqual(l.salt.length, 32);
	// The name is only for display: damage to it must not cost the video.
	assert.strictEqual(links.parse(text.replace(/dn=.*/, 'dn=%E2%28%zz')).xl, l.xl);
	assert.notDeepStrictEqual(links.create({ xl: 1 }).salt, links.create({ xl: 1 }).salt);
});

test('link: bad input is rejected with a reason', () => {
	const good = links.format(links.create({ xl: 5000 }));
	const bad = (text, re) => assert.throws(() => links.parse(text), e => e.name === 'LinkError' && re.test(e.message), text);
	bad('', /Not a DMID link/);
	bad('https://example.com', /Not a DMID link/);
	bad('magnet:?xt=urn:btih:abc', /xt/);
	bad(good.replace(/dmid:.{5}/, 'dmid:'), /43 characters/);
	bad(good.replace('&xl=5000', ''), /missing "xl"/);
	bad(good.replace('xl=5000', 'xl=0'), /at least 1/);
	bad(good.replace('xl=5000', 'xl=-1'), /invalid "xl"/);
	bad(good.replace('xl=5000', 'xl=0x10'), /invalid "xl"/);
	bad(good.replace('xl=5000', 'xl=9999999999999999'), /whole number/);
	bad(good + '&xl=6000', /more than once/);
	bad(good.replace('v=1', 'v=2'), /version 2/);
	bad(good.replace('cs=768000', 'cs=768001'), /multiple of 8/);
	bad(good.replace('cs=768000', 'cs=4294967296'), /multiple of 8/);
	bad(good.replace('gs=64', 'gs=0'), /Group size/);
	bad(good.replace('gp=4', 'gp=65'), /Repair articles/);
	// Would need a 1 GB group in memory.
	bad(good.replace('cs=768000', 'cs=4194304').replace('gs=64', 'gs=256'), /must not exceed/);
});

test('link: names are safe to use as file names', () => {
	const safe = dn => links.safeName({ dn });
	assert.strictEqual(safe('../../etc/passwd'), '_.._etc_passwd');
	assert.strictEqual(safe('C:\\x\\y.mp4'), 'C__x_y.mp4');
	assert.strictEqual(safe('a\u0000b\n\u202egnp.mp4'), 'abgnp.mp4');
	assert.strictEqual(safe('..'), 'download.bin');
	assert.strictEqual(safe('CON.mp4'), 'download.bin');
	assert.strictEqual(safe(''), 'download.bin');
	assert.strictEqual(safe('Björk 1.mp4'), 'Björk 1.mp4');
	assert.ok(safe('x'.repeat(500)).length <= 200);
	// cubic review 6468576300 P2: file systems limit bytes, not characters.
	assert.ok(Buffer.byteLength(safe('\u{1F40B}'.repeat(120) + '.mp4')) <= 200);
	assert.ok(safe('\u{1F40B}'.repeat(120) + '.mp4').endsWith('\u{1F40B}.mp4'));
	const long = safe('x'.repeat(230) + '.mp4');
	assert.ok(long.length <= 200 && long.endsWith('x.mp4'), 'a long name keeps its extension');
});

test('layout: sizes add up around every boundary', () => {
	for(const [xl, cs, gs, gp] of [[1, 1024, 4, 2], [1023, 1024, 4, 2], [1024, 1024, 4, 2], [1025, 1024, 4, 2],
		[4096, 1024, 4, 2], [4097, 1024, 4, 2], [9000, 1024, 4, 0], [5e11, 768000, 64, 4]]) {
		const l = new Layout(links.create({ xl, cs, gs, gp }));
		assert.strictEqual(l.articles, l.chunks + l.groups * gp);
		assert.strictEqual((l.chunks - 1) * cs + l.chunkLength(l.chunks - 1), xl);
		assert.ok(l.chunkLength(l.chunks - 1) >= 1);
		let n = 0;
		for(let g = 0; g < l.groups; g++) n += l.groupCount(g);
		assert.strictEqual(n, l.chunks);
		assert.strictEqual(l.blockLength(l.groups - 1) % 8, 0);
	}
	// A group with only a short chunk uses a short block, so a tiny file does
	// not cost several full-size repair articles.
	assert.strictEqual(new Layout(links.create({ xl: 100 })).blockLength(0), 104);
});

test('encryption: position, layout and content are all protected', () => {
	const link = links.create({ xl: 1e6 });
	const s = new Sealer(link);
	const plain = crypto.randomBytes(5000);
	const seal = (...args) => Buffer.concat(s.seal(...args)), sealed = seal('d', 7, plain);
	assert.ok(s.open('d', 7, sealed).equals(plain));
	assert.strictEqual(s.open('d', 8, sealed), null);
	assert.strictEqual(s.open('p', 7, sealed), null);
	const flipped = Buffer.from(sealed);
	flipped[2000] ^= 1;
	assert.strictEqual(s.open('d', 7, flipped), null);
	assert.strictEqual(s.open('d', 7, sealed.subarray(0, 20)), null);
	assert.strictEqual(new Sealer(Object.assign({}, link, { xl: 1e6 + 1 })).open('d', 7, sealed), null);
	// Same content gives the same article; other content another nonce.
	assert.ok(seal('d', 7, plain).equals(sealed));
	const other = Buffer.from(plain);
	other[0] ^= 1;
	assert.ok(!seal('d', 7, other).subarray(0, 12).equals(sealed.subarray(0, 12)));
});

test('encryption: Message-IDs are valid and unique', () => {
	const s = new Sealer(links.create({ xl: 1e6 }));
	const seen = new Set();
	for(const t of ['d', 'p']) for(let i = 0; i < 500; i++) for(let a = 0; a < 5; a++) {
		const id = s.messageId(t, i, a);
		assert.match(id, /^<[0-9a-f]{32}@[0-9a-f]{32}\.invalid>$/);
		seen.add(id);
	}
	assert.strictEqual(seen.size, 5000);
});

test('yEnc: every byte value and line position survives', () => {
	const cases = [Buffer.alloc(0), Buffer.from([4]), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), crypto.randomBytes(100003)];
	// 4 encodes to ".", 214 to NUL, 224 to LF, 246 to space, 19 to "=".
	for(const b of [4, 214, 224, 227, 246, 223, 19]) for(const n of [1, 127, 128, 129, 1000]) cases.push(Buffer.alloc(n, b));
	for(const data of cases) {
		const wire = yenc.encode([data], 'x');
		assert.ok(yenc.decode(wire).equals(data));
		const text = wire.toString('latin1');
		assert.ok(text.endsWith('\r\n'));
		for(const line of text.slice(0, -2).split('\r\n')) {
			assert.ok(!line.startsWith('.'), 'no line needs dot-stuffing');
			assert.ok(!/[\0\r\n]/.test(line));
			assert.ok(line.length <= 200);
		}
	}
});

test('yEnc: what other encoders and servers do is understood', () => {
	const crlf = lines => Buffer.from(lines.join('\r\n') + '\r\n', 'latin1');
	// "." (from byte 4) sent dot-stuffed instead of escaped; part headers.
	assert.deepStrictEqual(yenc.decode(crlf(['=ybegin part=1 line=128 size=3 name=a b', '=ypart begin=1 end=3', '..kk', '=yend size=3 part=1'])),
		Buffer.from([4, 65, 65]));
	assert.deepStrictEqual(yenc.decode(crlf(['some text', '=ybegin line=128 size=1 name=a', 'k', '=yend size=1'])), Buffer.from([65]));
	for(const bad of [[''], ['hello'], ['=ybegin line=128 name=a', 'k', '=yend size=1'], ['=ybegin line=128 size=2 name=a', 'k', '=yend size=2'],
		['=ybegin line=128 size=1 name=a', 'kk', '=yend size=1'], ['=ybegin line=128 size=1 name=a', 'k'],
		['=ybegin line=128 size=9999999999 name=a', 'k', '=yend size=1']])
		assert.strictEqual(yenc.decode(crlf(bad)), null, bad.join('|'));
});

// JavaScript is what the compiled code is measured against.
test('yEnc: the compiled code gives the same as JavaScript, whatever it gets', async t => {
	const hash = all => all.reduce((h, b) => h.update(b ? `${b.length}:` : 'null').update(b || ''), crypto.createHash('sha256')).digest('hex');
	// 4 encodes to ".", 214 to NUL, 224 to LF, 227 to CR, 19 to "=", 223 to TAB, 246 to space.
	const odd = [4, 214, 224, 227, 19, 223, 246, 0, 255];
	const letters = ['=', 'y', '=y', '\r', '\n', '\r\n', '.', '..', 'k', 'kkkkkkkkkkkkkkkkkkkk', '\r\n.', '\r\n..', '\r\n=y', '\r\n=ypart x\r\n', '\r\n=yend size=3\r\n', '=\r\n', '\xff'];
	const results = new Map();
	let good = 0;
	for(const kind of kinds(t)) {
		const { next, below, pick } = seeded(7), out = [];
		for(let i = 0; i < 1500; i++) {
			const length = i < 600 ? i : below(5000), share = next() ** 2, data = Buffer.from(Array.from({ length }, () => next() < share ? pick(odd) : below(256)));
			const at = below(length + 1), wire = Buffer.from(yenc.encode([data.subarray(0, at), data.subarray(at)], 'x', 'before\r\n'));
			assert.ok(yenc.decode(wire).equals(data), `${kind}: ${length} bytes`);
			out.push(wire);
			// Damaged on the way
			const cutAt = below(wire.length), hurt = Buffer.concat([wire.subarray(0, cutAt), Buffer.from(pick(letters), 'latin1'), wire.subarray(cutAt + below(3))]);
			for(const b of [hurt, wire.subarray(0, cutAt), Buffer.concat([wire, wire])]) out.push(yenc.decode(b) && Buffer.from(yenc.decode(b)));
		}
		for(let i = 0; i < 3000; i++) {
			// Any text can be right, but only for one size.
			const text = Array.from({ length: below(12) }, () => pick(letters)).join('');
			for(let size = 0; size <= text.length; size++) {
				const got = yenc.decode(Buffer.from(`=ybegin line=128 size=${size} name=x\r\n${text}\r\n=yend size=${size}\r\n`, 'latin1'));
				if(got) good++;
				out.push(got && Buffer.from(got));
			}
		}
		results.set(kind, hash(out));
	}
	assert.ok(good > 1000, `${good} could be read`);
	for(const [kind, sum] of results) assert.strictEqual(sum, results.get('none'), kind);
});

// With DMID_FORCE_JS=1 there is none (cubic review 6504241189 P2).
test('compiled code: it belongs to its source, and too little memory for it is no reason to fail', { skip: process.env.DMID_FORCE_JS === '1' && 'only JavaScript is wanted' }, t => {
	const dir = path.join(__dirname, '..', 'lib', 'dmid', 'wasm');
	assert.strictEqual(require(path.join(dir, 'code.js')).source, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'fast.c'), 'utf8').replace(/\r/g, '')).digest('hex'), 'run node lib/dmid/wasm/build.js');
	t.after(() => wasm.only(null));
	assert.ok(wasm.only('plain'), 'this runs everywhere');
	assert.strictEqual(wasm.uses(), 'plain');
	assert.strictEqual(wasm.take(5e9), null, 'more than there can be');
	const first = wasm.take(1e6), second = wasm.take(1e6);
	assert.notStrictEqual(first, second);
	wasm.give(first);
	assert.strictEqual(wasm.take(2e6), first, 'one that is free is used again');
	assert.ok(first.memory.length > 2e6);
	assert.ok(wasm.only('none'));
	assert.strictEqual(wasm.take(1), null);
	assert.strictEqual(wasm.uses(), 'none');
});

test('article: builds a valid post and reads it back', () => {
	const s = new Sealer(links.create({ xl: 5000, dn: 'secret-name.mp4' }));
	const plain = crypto.randomBytes(5000);
	const raw = article.build(s, 'd', 0, 0, plain, posting);
	const at = raw.indexOf('\r\n\r\n');
	const head = raw.toString('utf8', 0, at);
	assert.match(head, /^From: a <a@example\.com>$/m);
	assert.match(head, /^Newsgroups: alt\.binaries\.test$/m);
	assert.ok(head.includes(`Message-ID: ${s.messageId('d', 0, 0)}`));
	assert.ok(!raw.includes('secret-name'), 'the file name is not published');
	assert.ok(article.open(s, 'd', 0, raw.subarray(at + 4), 5000).equals(plain));
	assert.strictEqual(article.open(s, 'd', 0, raw.subarray(at + 4), 4999), null);
});

test('repair code: field arithmetic', () => {
	// x^63 * x = x^64 = x^4 + x^3 + x + 1
	assert.strictEqual(parity.mul(1n << 63n, 2n), 0x1Bn);
	for(let i = 0; i < 20; i++) {
		const a = crypto.randomBytes(8).readBigUInt64LE() || 1n;
		assert.strictEqual(parity.mul(a, parity.inv(a)), 1n);
	}
});

// More repair articles than a group has parts are of no use for it (cubic review 6503378412 P2).
// Which of them was used last depends on the network (cubic review 6504241189 P2).
test('reading: what is still needed is not forgotten, whenever it was used last', () => {
	const cs = 1024, gs = 8, gp = 2, reader = new dmid.Reader(links.create({ xl: cs * gs * 9, cs, gs, gp }), [{ server: {}, max: 1 }], { ahead: 8 });
	const { cache, layout } = reader, fill = line => { for(const at of layout.groupArticles(line)) cache.set(at.join(''), Buffer.alloc(cs)); };
	const kept = line => [...layout.groupArticles(line)].filter(at => cache.peek(at.join(''))).length;
	assert.strictEqual(cache.limit, 2 * (gs + gp) * cs);
	const reach = { from: 4, to: 5 };
	reader.reading.add(reach);
	fill(4);
	fill(3); // arrives late
	fill(5);
	assert.deepStrictEqual([3, 4, 5].map(kept), [0, 10, 10]);
	fill(2);
	assert.deepStrictEqual([2, 4, 5].map(kept), [0, 10, 10], 'what nobody needs does not take the place of it');
	reader.reading.delete(reach);
	reader.repairing.running.set(4, {});
	fill(6);
	assert.deepStrictEqual([4, 5, 6].map(kept), [10, 0, 10], 'nor while it is repaired');
	fill(7);
	reader.repairing.running.set(6, {}).set(7, {});
	fill(8);
	assert.ok(cache.size <= cache.limit, 'and never more than there is room for');
});

test('reading: what is kept in memory is enough for repairs, and no link can ask for too much', () => {
	const server = { server: {}, max: 100 }, MiB = 1 << 20;
	const kept = (cs, gs, gp, opts) => new dmid.Reader(links.create({ xl: 1e9, cs, gs, gp }), [server], opts).cache.limit;
	assert.strictEqual(kept(768000, 64, 4), 768000 * 68 * 3, '88 parts ahead are in three groups at most');
	let tried = 0;
	for(const cs of [1024, 65536, 768000, MiB, 4 * MiB]) for(const gs of [1, 2, 8, 32, 63, 64, 192, 256]) for(const gp of [0, 1, 4, 62, 64]) {
		if((gs + gp) * cs > 256 * MiB) continue;
		tried++;
		for(const opts of [{}, { cacheBytes: 1 }]) {
			const bytes = kept(cs, gs, gp, opts), what = `${cs} ${gs} ${gp}: ${bytes}`;
			assert.ok(bytes >= cs * (gs + Math.min(gs, gp)), what);
			assert.ok(bytes <= 512 * MiB, what);
		}
	}
	assert.ok(tried > 100);
});

const cut = (data, bs) => Array.from({ length: Math.ceil(data.length / bs) }, (_, j) => data.subarray(j * bs, (j + 1) * bs));

test('repair code: any gp losses are rebuilt, the same everywhere', async t => {
	const bs = 4096;
	for(const kind of kinds(t)) {
		// The same bytes each time. (No SHAKE: Electron's crypto library does not have it.)
		const seed = crypto.createCipheriv('aes-256-ctr', Buffer.alloc(32, 'dmid'), Buffer.alloc(16)).update(Buffer.alloc(12 * bs));
		for(const [k, gs, gp] of [[1, 6, 2], [6, 6, 3], [5, 12, 4], [12, 12, 1], [3, 3, 8]]) {
			const data = seed.subarray(0, k * bs);
			const rep = parity.encode(cut(data, bs), gs, gp, bs);
			const want = JSON.stringify([k, gs, gp]);
			const sum = crypto.createHash('sha256').update(Buffer.concat(rep)).digest('hex');
			assert.strictEqual(sum, (parityHashes[want] = parityHashes[want] || sum), `${kind}: the same bytes`);
			for(let trial = 0; trial < 12; trial++) {
				const lose = 1 + trial % Math.min(k, gp);
				const pick = (n, m) => new Set(Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5).slice(0, m));
				const lost = pick(k, lose), rows = pick(gp, lose);
				const blocks = Array.from({ length: k }, (_, j) => lost.has(j) ? null : data.subarray(j * bs, (j + 1) * bs));
				const got = await parity.rebuild(blocks, new Map(Array.from(rows, r => [r, rep[r]])), gs, bs);
				assert.strictEqual(got.size, lose);
				for(const [j, b] of got) assert.ok(b.equals(data.subarray(j * bs, (j + 1) * bs)));
			}
			await assert.rejects(parity.rebuild(Array(k).fill(null), new Map(), gs, bs), /not enough/);
			assert.strictEqual((await parity.rebuild([seed], new Map(), gs, bs)).size, 0);
		}
	}
});

// A TV does it while it plays what it has already.
test('repair code: it leaves room for other work, and stops when nobody wants it', async t => {
	const gs = 64, gp = 4, bs = 512000, data = crypto.randomBytes(gs * bs), repairs = new Map(parity.encode(cut(data, bs), gs, gp, bs).entries());
	const blocks = cut(data, bs).map((b, j) => j < gp ? null : b);
	let turns = 0, over = false, both = false;
	t.after(() => { over = both = true; }); // or a failure would never end (cubic review 6503378412 P2)
	const other = () => {
		turns++;
		if(!over) setImmediate(other);
	};
	setImmediate(other);
	const got = await parity.rebuild(blocks, repairs, gs, bs);
	over = true;
	for(let j = 0; j < gp; j++) assert.ok(got.get(j).equals(data.subarray(j * bs, (j + 1) * bs)));
	assert.ok(turns >= 2, `others had ${turns} turns`);
	assert.strictEqual(got.get(0).buffer.byteLength, bs, 'a block that is kept does not hold on to more');

	const ctl = new AbortController(), stopped = parity.rebuild(blocks, repairs, gs, bs, ctl.signal);
	ctl.abort(new Error('has left'));
	await assert.rejects(stopped, /has left/);
	// However little there is to do (cubic review 6503378412 P2).
	for(const kind of kinds(t)) await assert.rejects(parity.rebuild([null], new Map([[0, repairs.get(0).subarray(0, 8)]]), 1, 8, ctl.signal), /has left/, kind);
	wasm.only(null);

	// Two at the same time, and articles that arrive meanwhile, do not get in each other's way.
	const s = new Sealer(links.create({ xl: 1e6 })), plain = crypto.randomBytes(1e6), raw = article.build(s, 'd', 0, 0, plain, posting), body = raw.subarray(raw.indexOf('\r\n\r\n') + 4);
	let arrived = 0;
	const arrive = () => {
		assert.ok(article.open(s, 'd', 0, body).equals(plain));
		arrived++;
		if(!both) setImmediate(arrive);
	};
	setImmediate(arrive);
	const twice = await Promise.all([blocks, cut(data, bs).map((b, j) => j >= gs - gp ? null : b)].map(some => parity.rebuild(some, repairs, gs, bs)));
	both = true;
	assert.ok(arrived >= 2, `${arrived} arrived`);
	for(const found of twice) {
		assert.strictEqual(found.size, gp);
		for(const [j, b] of found) assert.ok(b.equals(data.subarray(j * bs, (j + 1) * bs)));
	}
});
const parityHashes = {};

// Extra rows: docs/dmid/PROTOCOL.md section 9.
const smallTable = (groups, more) => Object.assign({ cs: 1024, gs: 4, gp: 2, xl: (groups - 1) * 4096 + 1024 + 333 }, more);

test('extra rows: every article has one place in the table, and every line one in its set', () => {
	for(const groups of [1, 9, 10, 399, 400, 401, 803, 1201]) for(const gp of [0, 2]) {
		const link = smallTable(groups, { gp }), l = new Layout(link, 3), plain = new Layout(link);
		assert.strictEqual(l.groups, groups);
		assert.strictEqual(l.sets, Math.ceil(groups / 400));
		const seen = new Set(), lines = new Set();
		for(let line = 0; line < l.lines; line++) for(const [type, index] of l.groupArticles(line)) {
			assert.ok(!seen.has(type + index));
			seen.add(type + index);
			const [row, column] = l.placeOf(type, index);
			assert.strictEqual(row, line);
			assert.deepStrictEqual(l.articleAt(line, column), [type, index]);
		}
		assert.strictEqual(seen.size, l.articles);
		assert.strictEqual(l.articles - l.extraArticles, plain.articles);
		assert.strictEqual(plain.lines, groups);
		for(let set = 0; set < l.sets; set++) for(let place = 0; place < l.setSize + 3; place++) {
			const line = l.lineAt(set, place);
			if(line === null) { assert.strictEqual(place, l.setSize - 1); continue; }
			assert.ok(!lines.has(line));
			lines.add(line);
			assert.deepStrictEqual([l.setOf(line), l.placeInSet(line)], [set, place]);
		}
		assert.strictEqual(lines.size, l.lines);
	}
	const usual = groups => new Layout(smallTable(groups)).rowsFor();
	assert.deepStrictEqual([1, 9, 10, 100, 101, 400, 401, 803, 10173].map(usual), [0, 0, 1, 1, 2, 4, 3, 3, 4]);
	assert.strictEqual(new Layout(smallTable(5)).rowsFor(20), 1);
	assert.strictEqual(new Layout(smallTable(400)).rowsFor(50), 16);
	assert.strictEqual(new Layout(smallTable(400)).rowsFor(0), 0);
	assert.strictEqual(new Layout(smallTable(400)).rowsFor(-20), 0); // cubic review 6501982138
});

// Keeps all extra rows of a file in a Map: "x0" -> content
async function rowsOf(layout, data, opts) {
	const out = new Map();
	for(let set = 0; set < layout.sets; set++) {
		await makeRows(layout, set, async (g, column, count) => {
			const at = (layout.groupFirst(g) + column) * layout.chunkSize;
			return Buffer.from(data.subarray(at, at + count * layout.chunkSize));
		}, async (type, index, plain) => { out.set(type + index, Buffer.from(plain)); }, opts);
	}
	return out;
}
const everyArticle = (layout, data, rows) => (line, column) => {
	const [type, index] = layout.articleAt(line, column);
	if(type === 'd') return data.subarray(index * layout.chunkSize, index * layout.chunkSize + layout.chunkLength(index));
	if(type !== 'p') return rows.get(type + index);
	const chunks = Array.from({ length: layout.groupCount(line) }, (_, c) => (layout.groupFirst(line) + c) * layout.chunkSize).map(at => data.subarray(at, at + layout.chunkSize));
	return parity.encode(chunks, layout.groupData, layout.groupParity, layout.blockLength(line))[index % layout.groupParity];
};

test('extra rows: published test vector', async () => {
	const v = vectors.rows, link = links.parse(v.link), l = new Layout(link, v.rows), s = new Sealer(link), hash = b => crypto.createHash('sha256').update(b).digest('hex');
	assert.deepStrictEqual([l.sets, l.setSize, new Layout(link).rowsFor()], [v.sets, v.setSize, v.rows]);
	const data = Buffer.concat(Array.from({ length: Math.ceil(link.xl / 32) }, (_, n) => crypto.createHash('sha256').update(String(n)).digest())).subarray(0, link.xl);
	assert.strictEqual(hash(data), v.fileSha256);
	const rows = await rowsOf(l, data);
	for(const { type, index, length, plainSha256, sealedSha256 } of v.articles) {
		const plain = rows.get(type + index);
		assert.strictEqual(plain.length, length);
		assert.strictEqual(l.articleLength(type, index), length);
		assert.strictEqual(hash(plain), plainSha256, `${type}${index} content`);
		assert.strictEqual(hash(Buffer.concat(s.seal(type, index, plain))), sealedSha256, `${type}${index} encrypted`);
	}
	for(const { type, index, attempt, id } of v.messageIds) assert.strictEqual(s.messageId(type, index, attempt), id);
	assert.strictEqual(hash(Buffer.concat(['x', 'y'].flatMap(type => Array.from({ length: 18 }, (_, i) => rows.get(type + i))))), v.all.plainSha256);
	assert.strictEqual(rows.size, 36);
});

test('extra rows: calculated as the protocol says, with any amount of memory, the same everywhere', async t => {
	const inverses = new Map(), inverse = n => inverses.get(n) || inverses.set(n, parity.inv(BigInt(n))).get(n);
	for(const kind of kinds(t)) {
		for(const link of [smallTable(12), smallTable(12, { gs: 1, xl: 11 * 1024 + 5 }), smallTable(405, { gs: 2, xl: 404 * 2048 + 3 }), smallTable(10, { cs: 1 << 18, gs: 3, xl: 28 * (1 << 18) - 5 })]) {
			const l = new Layout(link, 2), data = crypto.randomBytes(link.xl), all = await rowsOf(l, data);
			assert.strictEqual(all.size, l.extraArticles);
			const cell = everyArticle(l, data, all), at = 8 * crypto.randomInt(link.cs / 8); // a word somewhere in the blocks
			const word = b => Buffer.concat([b.subarray(at, at + 8), Buffer.alloc(8)]).readBigUInt64LE(0); // a short chunk ends with zeros
			for(let set = 0; set < l.sets; set++) for(let k = 0; k < 2; k++) {
				const row = k * l.sets + set;
				for(let c = 0; c < l.columns + l.groupParity; c++) {
					const column = c < l.columns ? c : l.groupData + c - l.columns;
					// Q[k][c] = sum over m of D[s + m * S][c] * inverse(m XOR (M + k)), and the same for repair articles
					let sum = 0n;
					for(let m = 0; set + m * l.sets < l.groups; m++) {
						if(!l.articleAt(set + m * l.sets, column)) continue;
						const b = cell(set + m * l.sets, column);
						if(b.length > at) sum ^= parity.mul(word(b), inverse(m ^ (l.setSize + k)));
					}
					const name = c < l.columns ? 'x' + (row * link.gs + c) : 'y' + (row * link.gp + c - l.columns);
					assert.strictEqual(word(all.get(name)), sum, `${name} of ${l.groups} groups`);
				}
			}
			for(const memory of [1, link.cs * 4 * 2, link.cs * 4 * 3]) {
				const again = await rowsOf(l, data, { memory });
				for(const [name, content] of all) assert.ok(again.get(name).equals(content), `${kind}: ${name} with ${memory}`);
			}
		}
	}
});

// Random numbers that come out the same again with the same seed.
function seeded(seed) {
	const next = () => {
		seed = (seed + 0x6D2B79F5) | 0;
		let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
		t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
	return { next, below: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}

test('extra rows: whatever can be brought back is, in an order that works', async () => {
	let complete = 0, partly = 0;
	for(let round = 0, first = crypto.randomInt(1e9); round < 100; round++) {
		const { next, below, pick } = seeded(first + round), seed = `seed ${first + round}`;
		const link = [smallTable(24), smallTable(24, { gp: 0 }), smallTable(13, { gs: 1, xl: 12 * 1024 + 9 }), smallTable(402, { gs: 1, gp: 1, xl: 401 * 1024 + 9 })][round % 4];
		const l = new Layout(link, 1 + below(3)), data = crypto.randomBytes(link.xl), rows = await rowsOf(l, data), whole = everyArticle(l, data, rows);
		const places = [];
		for(let line = 0; line < l.lines; line++) for(let c = 0; c < l.groupData + l.groupParity; c++) if(l.articleAt(line, c)) places.push([line, c]);
		// Lost: single articles, a gap, or both.
		const gaps = new Map(), lose = ([line, c]) => { if(!gaps.has(line)) gaps.set(line, new Set()); gaps.get(line).add(c); };
		const kind = below(3);
		if(kind !== 1) for(let i = Math.floor(places.length * next() * .12); i >= 0; i--) lose(pick(places));
		if(kind !== 0) for(let i = Math.floor(places.length * next() * .12), from = below(places.length); i >= 0; i--) lose(places[(from + i) % places.length]);

		// What a simple search finds: complete lines and columns until nothing changes.
		const open = new Map([...gaps].map(([line, c]) => [line, new Set(c)]));
		for(let more = true; more;) {
			more = false;
			for(const [line, lost] of open) if(lost.size <= l.groupParity) { open.delete(line); more = true; }
			for(let set = 0; set < l.sets; set++) for(let c = 0; c < l.groupData + l.groupParity; c++) {
				const lines = [...open.keys()].filter(line => l.setOf(line) === set && open.get(line).has(c));
				if(!lines.length || lines.length > l.rows) continue;
				for(const line of lines) { open.get(line).delete(c); if(!open.get(line).size) open.delete(line); }
				more = true;
			}
		}
		const groups = line => line < l.groups, chunks = c => c < l.groupData;
		for(const [opts, everything] of [[{}, true], [{ needed: groups, all: true }, true], [{ needed: groups }, false], [{ needed: groups, usable: chunks }, false]]) {
			const { steps, left } = plan(l, gaps, opts), there = new Map(), { needed = () => true, usable = () => true } = opts;
			const beyond = m => [...m.keys()].filter(needed).sort((a, b) => a - b);
			if(everything) assert.deepStrictEqual(beyond(left), beyond(open), seed);
			else assert.ok(beyond(open).every(line => left.has(line)), seed);
			assert.ok(steps.every(s => s.column === undefined ? opts.all !== undefined || needed(s.line) : usable(s.column)), seed);
			const known = new Map(); // place -> level it was calculated on
			for(const [line, columns] of gaps) for(const c of columns) known.set(`${line}:${c}`, Infinity);
			const fetch = level => async (line, c) => {
				const from = known.get(`${line}:${c}`) || 0;
				assert.ok(from < level, `${seed}: needs ${line}:${c}, which is calculated on level ${from}, on level ${level}`);
				return there.get(`${line}:${c}`) || whole(line, c);
			};
			for(const step of steps.slice().sort((a, b) => a.level - b.level)) {
				const get = fetch(step.level), found = [];
				if(step.column === undefined) for(const [c, content] of await solveLine(l, step, step.columns, c => get(step.line, c), 4)) found.push([`${step.line}:${c}`, content]);
				else for(const [line, content] of await solveColumn(l, step, step.lines, line => get(line, step.column), 4)) found.push([`${line}:${step.column}`, content]);
				for(const [place, content] of found) {
					const [line, c] = place.split(':').map(Number);
					assert.ok(content.equals(whole(line, c)), `${seed}: ${place} is wrong`);
					there.set(place, content);
					known.set(place, step.level);
				}
			}
			for(const [line, columns] of gaps) for(const c of columns) if(needed(line)) assert.ok(there.has(`${line}:${c}`) !== (left.has(line) && left.get(line).has(c)), `${seed}: ${line}:${c}`);
		}
		if(open.size) partly++; else complete++;
	}
	assert.ok(complete > 10 && partly > 10, `${complete} could be completed and ${partly} not`);

	// Extra rows of something else are noticed, as long as one is to spare.
	const l = new Layout(smallTable(24), 2), data = crypto.randomBytes(l.length), rows = await rowsOf(l, crypto.randomBytes(l.length)), whole = everyArticle(l, data, rows);
	const step = { set: 0, column: 1, lines: [7] };
	await assert.rejects(solveColumn(l, step, [7], async line => whole(line, 1), 4), e => e.name === 'ForeignRowsError');
});

test('extra rows: how many there are is found out by asking', async () => {
	const link = links.create({ xl: 803 * 4096, cs: 1024, gs: 4, gp: 2 }), usual = new Layout(link).rowsFor(), { next } = seeded(1);
	for(const rows of [0, usual, 5, 16]) {
		const l = new Layout(link, rows), there = (type, index) => l.placeOf(type, index)[0] < l.lines;
		assert.strictEqual(await findRows(link, async (type, index) => there(type, index)), rows);
		// Also if a lot is lost, all in one piece or here and there.
		if(!rows) continue;
		const half = Math.floor((l.lines - l.groups) / 2);
		for(const from of [0, half]) {
			const found = await findRows(link, async (type, index) => there(type, index) && !(l.placeOf(type, index)[0] - l.groups >= from && l.placeOf(type, index)[0] - l.groups < from + half));
			assert.ok(found >= usual && found <= rows, `${found} of ${rows}`);
		}
		// Seven articles of each row are asked for, so one in 80,000 rows is overlooked. cubic review 6501982138
		for(let i = 0; i < 200; i++) assert.strictEqual(await findRows(link, async (type, index) => there(type, index) && next() > .2), rows);
	}
});

// cubic review 6501982138
test('several at a time: stops at the first error, whatever that is, and never waits for nothing', { timeout: 10000 }, async () => {
	for(const reason of [new Error('no'), null, undefined, 0, '']) {
		const done = [];
		let caught = 'nothing';
		try {
			await forEachLimit([1, 2, 3, 4, 5, 6], 2, async i => {
				await new Promise(r => setImmediate(r));
				if(i === 2) throw reason;
				done.push(i);
			});
		} catch(e) { caught = [e]; }
		assert.deepStrictEqual(caught, [reason]);
		assert.ok(done.length < 4, `${done}`);
	}
	for(const limit of [0, -1, () => 0]) {
		let now = 0, most = 0;
		await forEachLimit([1, 2, 3], limit, async () => { most = Math.max(most, ++now); await null; now--; });
		assert.strictEqual(most, 1);
	}
});

test('repair code: same bytes as the PAR3 engine', t => {
	let native;
	try { native = require('../build/Release/parpar_gf64.node'); } catch(e) { /* not built */ }
	if(!native || !native.compute_recovery) return t.skip('native addon not available');
	const k = 10, gp = 3, bs = 8192, data = crypto.randomBytes(k * bs);
	const out = Buffer.alloc(gp * bs);
	native.compute_recovery(data, out, k, gp, bs, 0, k, 0);
	assert.ok(Buffer.concat(parity.encode(cut(data, bs), k, gp, bs)).equals(out));
});

test('settings: defaults, checks and environment', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-conf-'));
	try {
		const file = path.join(dir, 'sub', 'config.json');
		config.save(file, { servers: [{ host: 'news.example.com', user: 'u', pass: 'p' }], post: { groups: ['alt.binaries.test'] } });
		if(process.platform !== 'win32') {
			assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
			// cubic review 6468576300 P2: a leftover or planted file must not
			// receive the password or pass on its permissions.
			const other = path.join(dir, 'other');
			fs.writeFileSync(other, 'mine');
			fs.symlinkSync(other, file + '.new');
			config.save(file, JSON.parse(fs.readFileSync(file)));
			assert.strictEqual(fs.readFileSync(other, 'utf8'), 'mine');
			assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
			assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).sort(), ['config.json', 'config.json.new']);
		}
		const c = config.load({ file, env: {} });
		assert.strictEqual(c.servers[0].port, 563);
		assert.strictEqual(c.servers[0].tls, true);
		assert.deepStrictEqual(c.posting.groups, ['alt.binaries.test']);
		const e = config.load({ file, env: { DMID_HOST: 'other', DMID_TLS: '0', DMID_PASS: 'x', DMID_GROUPS: 'a.b, c.d' } });
		assert.strictEqual(e.servers.length, 1, 'replaces the settings of the first server');
		assert.deepStrictEqual([e.servers[0].host, e.servers[0].port, e.servers[0].user, e.servers[0].pass], ['other', 119, 'u', 'x']);
		assert.strictEqual(config.load({ env: { XDG_CONFIG_HOME: dir, DMID_HOST: 'only' } }).servers[0].host, 'only');
		assert.deepStrictEqual(e.posting.groups, ['a.b', 'c.d']);
		// The port may be part of the name, as many providers write it.
		const at = (env, settings) => { const s = config.load({ file: settings, env: Object.assign({ XDG_CONFIG_HOME: dir }, env) }).servers[0]; return `${s.host} ${s.port}`; };
		assert.strictEqual(at({ DMID_HOST: 'news.example.com:443' }), 'news.example.com 443');
		assert.strictEqual(at({ DMID_HOST: 'news.example.com:443', DMID_PORT: '443' }), 'news.example.com 443');
		assert.strictEqual(at({ DMID_HOST: '2001:db8::1' }), '2001:db8::1 563');
		assert.strictEqual(at({ DMID_HOST: '[2001:db8::1]:443' }), '2001:db8::1 443');
		assert.throws(() => at({ DMID_HOST: 'news.example.com:443', DMID_PORT: '563' }), /two different ports/);
		assert.throws(() => at({ DMID_HOST: 'news.example.com:99999' }), /port/);
		const other = path.join(dir, 'port.json');
		fs.writeFileSync(other, JSON.stringify({ servers: [{ host: 'old', port: 119 }] }));
		assert.strictEqual(at({ DMID_HOST: 'new:443' }, other), 'new 443');
		assert.deepStrictEqual(config.load({ env: { XDG_CONFIG_HOME: dir } }).servers, []);
		fs.writeFileSync(path.join(dir, 'list.json'), '[]');
		assert.throws(() => config.load({ file: path.join(dir, 'list.json'), env: {} }), /JSON object/);
		const bad = (s, re) => assert.throws(() => config.checkServer(s, 'server'), re);
		bad({}, /host/);
		bad({ host: 'a b' }, /host/);
		bad({ host: 'a', port: 0 }, /port/);
		bad({ host: 'a', connections: 1000 }, /connections/);
		bad({ host: 'a', user: 'x\r\nPOST' }, /user/);
		assert.throws(() => config.checkPosting({ groups: ['a b'] }), /newsgroup/);
		assert.deepStrictEqual(config.load({ env: { XDG_CONFIG_HOME: dir } }).small, small.DEFAULT);
		assert.deepStrictEqual(config.checkSmall({ sizes: [1080, '480'] }), { sizes: [1080, 480], stills: true, encoder: 'auto' });
		assert.strictEqual(config.checkSmall(false), null);
		assert.strictEqual(config.checkSmall({ sizes: [] }), null);
		for(const [s, re] of [[true, /small should be/], [[], /small should be/], [{ sizes: 480 }, /list of sizes/], [{ sizes: [500] }, /list of sizes/],
			[{ sizes: ['constructor'] }, /list of sizes/], [{ stills: 'no' }, /stills/], [{ encoder: 'fast' }, /encoder/]]) assert.throws(() => config.checkSmall(s), re);
		assert.throws(() => config.checkPosting({ from: 'x@y\r\nBcc: z' }), /from/);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
});

test('web server: Range header', () => {
	const r = h => parseRange(h, 1000);
	assert.strictEqual(r(undefined), null);
	assert.deepStrictEqual(r('bytes=0-'), { start: 0, end: 999 });
	assert.deepStrictEqual(r('bytes=10-19'), { start: 10, end: 19 });
	assert.deepStrictEqual(r('bytes=990-5000'), { start: 990, end: 999 });
	assert.deepStrictEqual(r('bytes=-5'), { start: 995, end: 999 });
	assert.deepStrictEqual(r('bytes=-5000'), { start: 0, end: 999 });
	assert.strictEqual(r('bytes=1000-'), 'unsatisfiable');
	assert.strictEqual(r('bytes=-0'), 'unsatisfiable');
	for(const h of ['bytes=-', 'bytes=5-2', 'bytes=0-1,5-6', 'items=0-1', 'x']) assert.strictEqual(r(h), null, h);
});

test('android: keys, passwords and links do not get out by accident', t => { // reviews 5025012015, 5025012040, 5025012268
	const android = path.join(__dirname, '../android');
	const rules = fs.readFileSync(path.join(android, 'app/src/main/res/xml/no_backup.xml'), 'utf8');
	const excluded = rules.match(/<exclude [^>]*>/g);
	assert.strictEqual(excluded.length, 4);
	for(const e of excluded) assert.match(e, /^<exclude domain="(root|sharedpref)" path="\." \/>$/);
	const git = spawnSync('git', ['check-ignore', 'dmid.p12', 'app/own.jks', 'screenshots/1.png'], { cwd: android, encoding: 'utf8' });
	if(git.error || git.status === 128) return t.skip('not a git checkout');
	assert.deepStrictEqual(git.stdout.trim().split('\n'), ['dmid.p12', 'app/own.jks', 'screenshots/1.png']);
});

test('small versions: the list of them', () => {
	const make = n => links.create({ xl: n, cs: 1024, gs: 1, gp: 2, dn: 'a & b.mp4' });
	const list = {
		versions: [{ width: 1920, height: 1080, bitrate: 5e6, link: make(9) }, { width: 854, height: 480, bitrate: 1e6, link: make(8) }],
		stills: { every: 10, width: 240, height: 136, at: [0, 30, 70], link: make(70) },
		original: { width: 7680, height: 4320, bitrate: 4e8, duration: 15 }
	};
	const text = versions.formatList(list), back = versions.parseList(text);
	assert.deepStrictEqual(back.versions.map(versions.label), ['480p', '1080p'], 'smallest first');
	assert.deepStrictEqual([back.stills.at, back.stills.every, back.original], [list.stills.at, 10, list.original]);
	assert.strictEqual(versions.formatList(back), text, 'healing must not change a list');
	assert.strictEqual(versions.pick(back, '480').link.xl, 8);
	assert.strictEqual(versions.pick(back, 'smallest').link.xl, 8);
	assert.strictEqual(versions.pick(back, 'original'), null);
	assert.throws(() => versions.pick(back, '720p'), /There are: 480p, 1080p and original/);
	assert.throws(() => versions.pick(null, '480p'), /no smaller versions/);
	assert.strictEqual(versions.label({ width: 480, height: 854 }), '480p', 'a video held upright');

	// Whoever made the link wrote the list, so nothing in it is certain.
	const odd = change => { const o = JSON.parse(text); change(o); return versions.parseList(JSON.stringify(o)); };
	assert.strictEqual(odd(o => { o.versions[0].link = 'https://example.com/'; }).versions.length, 1);
	assert.strictEqual(odd(o => { o.versions[0].bitrate = '1'; o.versions[1] = null; }).versions.length, 0);
	assert.strictEqual(odd(o => { o.versions[0].height = -1; }).versions.length, 1);
	assert.strictEqual(odd(o => { o.versions = Array(1000).fill(o.versions[0]); }).versions.length, 16);
	// cubic review 6471810380 P2: what is left out does not count.
	assert.strictEqual(odd(o => { o.versions.unshift(...Array(40).fill({})); }).versions.length, 2);
	assert.strictEqual(odd(o => { o.versions = 5; }).versions.length, 0);
	for(const sizes of [[30, 41], [30], [], [70, 0], [-1, 71], [30.5, 39.5], 'x', Array(5001).fill(1)])
		assert.strictEqual(odd(o => { o.stills.sizes = sizes; }).stills, null, JSON.stringify(sizes).slice(0, 30));
	for(const every of [0, -1, 1.5, '10', null]) assert.strictEqual(odd(o => { o.stills.every = every; }).stills, null);
	assert.strictEqual(odd(o => { o.stills = null; o.versions = []; }), null);
	assert.deepStrictEqual(odd(o => { delete o.original; }).original, { width: 0, height: 0, bitrate: 0, duration: 0 });
	assert.strictEqual(odd(o => { o.somethingNew = 1; o.versions[0].codec = 'x'; }).versions.length, 2);
	for(const t of ['', 'null', '[]', '5', '"x"', '{']) assert.strictEqual(versions.parseList(t), null);
});

test('small versions: which ones are worth making', () => {
	const info = (width, height, bitrate, duration) => ({ width, height, bitrate, duration: duration || 10000 });
	const sizes = (i, ...s) => convert.plan(i, { sizes: s, stills: true }).versions.map(v => `${v.width}x${v.height}`);
	assert.deepStrictEqual(sizes(info(7680, 4320, 4e8), 480), ['854x480']);
	assert.deepStrictEqual(sizes(info(7680, 4320, 4e8), 2160, 480, 1080, 480), ['854x480', '1920x1080', '3840x2160']);
	assert.deepStrictEqual(sizes(info(2160, 3840, 5e7), 480), ['480x854'], 'a video held upright');
	assert.deepStrictEqual(sizes(info(1280, 720, 8e6), 480, 1080), ['854x480'], 'never larger than the original');
	assert.deepStrictEqual(sizes(info(640, 360, 8e6), 480, 720), ['640x360'], 'the same size with fewer bits, once');
	assert.deepStrictEqual(sizes(info(1920, 1080, 1.3e7), 480, 1080), ['854x480', '1920x1080'], 'the same size is useful if asked for');
	assert.deepStrictEqual(sizes(info(1920, 1080, 1.2e6), 480), [], 'no need');
	assert.strictEqual(convert.plan(info(1920, 1080, 1.2e6), { sizes: [480], stills: true }).stills, null);
	assert.throws(() => sizes(info(1920, 1080, 1e8), 500), /500 is not one of the sizes/);
	const every = d => convert.plan(info(1920, 1080, 1e8, d), { sizes: [480], stills: true }).stills;
	assert.deepStrictEqual([3, 60, 199, 200, 10000, 40000].map(d => every(d).every), [1, 3, 9, 10, 10, 20]);
	assert.deepStrictEqual([every(9).width, every(9).height], [240, 136]);
	assert.strictEqual(convert.plan(info(1920, 1080, 1e8), { sizes: [480], stills: false }).stills, null);
});

test('small versions: what ffmpeg is told to do', () => {
	const info = { stream: 0, width: 7680, height: 4320, bitrate: 4e8, duration: 100, fps: { num: 60000, den: 1001 }, channels: 6 };
	const want = convert.plan(info, { sizes: [480, 1080], stills: true });
	const at = (args, name) => args[args.indexOf(name) + 1];
	for(const platform of ['linux', 'win32', 'darwin']) for(const m of convert.methods('auto', platform, ['/dev/dri/renderD128'])) {
		const args = convert.command(m, 'in.mp4', info, want, 'out');
		const graph = at(args, '-filter_complex');
		// The original is scaled once, and everything else is made from the result.
		assert.strictEqual(graph.split('[0:0]').length, 2, graph);
		assert.match(graph, /^\[0:0\]fps=60000\/2002,.*1920.*1080.*split\[a0\]\[b0\];.*\[b0\].*854.*480.*\[v1\];\[b1\]fps=1\/5/);
		assert.strictEqual(args.filter(a => a === '-map_metadata').length, 3, 'no output says where it was filmed');
		assert.ok(args.indexOf('-hwaccel') < args.indexOf('-i'));
		assert.strictEqual(m.kind === 'software', !args.includes('-hwaccel'));
		// Pictures that stay on the chip have to be fetched from it for the strip.
		assert.strictEqual(args.includes('-hwaccel_output_format'), graph.includes('hwdownload'), m.name);
	}
	const kinds = (...a) => Array.from(new Set(convert.methods(...a).map(m => m.kind)));
	assert.deepStrictEqual(kinds('auto', 'linux', ['/dev/dri/renderD128']), ['nvidia', 'intel', 'vaapi', 'software']);
	assert.deepStrictEqual(kinds('auto', 'win32', []), ['nvidia', 'intel', 'amd', 'software']);
	assert.deepStrictEqual(kinds('auto', 'darwin', []), ['apple', 'software']);
	assert.deepStrictEqual(kinds('nvidia', 'linux', []), ['nvidia']);
});

// A stand-in for ffmpeg cannot be started this way on Windows.
test('small versions: graphics hardware is used if it works, else the processor', { skip: process.platform === 'win32' }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-fake-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fake = fakeFfmpeg(dir);
	const go = async (how, settings) => {
		const env = fake.env(how), progress = [];
		const { info, want } = await small.prepare('in.mp4', settings || small.DEFAULT, { env });
		const made = await convert.convert('in.mp4', info, want, path.join(dir, 'in.mp4.dmid-small'),
			{ env, methods: convert.methods((settings || small.DEFAULT).encoder, 'linux', []), onprogress: p => progress.push(p.done) });
		return { whole: fake.whole(), made, progress, by: fs.readFileSync(made.versions[0].file, 'latin1').slice(0, 10) };
	};
	const all = { h264_nvenc: 100, h264_qsv: 600, libx264: 300 };
	const best = await go({ speed: all });
	assert.deepStrictEqual(best.whole.map(w => w.split(' ')[0]), ['h264_nvenc'], 'the fastest');
	assert.deepStrictEqual([best.made.versions.length, best.made.stills.sizes, best.progress], [1, [100, 101, 102], [0.5, 1]]);
	assert.deepStrictEqual((await go({ speed: { libx264: 0 } })).whole, ['libx264'], 'no graphics hardware');
	assert.deepStrictEqual((await go({ speed: { h264_nvenc: 0, libx264: 300 }, fails: { 'h264_nvenc all on the chip': 'always' } })).whole,
		['h264_nvenc with cuda'], 'a chip that cannot read this format still does the encoding');
	const late = await go({ speed: all, fails: { h264_nvenc: 'later', h264_qsv: 'always' } });
	assert.deepStrictEqual(late.whole.map(w => w.split(' ')[0]), ['h264_nvenc', 'h264_nvenc', 'libx264'], 'it gave up halfway');
	assert.strictEqual(late.by.slice(0, 7), 'libx264');
	// cubic review 6471810380 P2: a cover picture that comes first is not the video.
	const env = fake.env({ speed: all, cover: true }), { info, want } = await small.prepare('in.mp4', small.DEFAULT, { env });
	assert.deepStrictEqual([info.stream, info.width], [1, 3840]);
	const args = convert.command(convert.methods('software', 'linux', [])[0], 'in.mp4', info, want, dir);
	assert.match(args[args.indexOf('-filter_complex') + 1], /^\[0:1\]/);
	assert.deepStrictEqual((await go({ speed: all }, { sizes: [480], stills: false, encoder: 'software' })).whole, ['libx264'], 'as told');
	await assert.rejects(go({ speed: {} }), /ffmpeg cannot convert this video\. the processor: .*libx264 does not work here/);
	await assert.rejects(small.prepare('in.mp4', small.DEFAULT, { env: { DMID_FFMPEG: path.join(dir, 'nothing', 'ffmpeg') } }), e => e.missing === true);
});

test('small versions: stopping the upload also stops the search for an older list', async t => { // review 6472128926
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-'));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	const link = links.create({ xl: 1000, dn: 'x.mp4' }), identity = { size: link.xl, mtimeMs: 1 };
	for(const list of [null, 'known already']) { // it looks in two places
		const ctl = new AbortController(), asked = [0, 0];
		const server = n => ({ async body(id, opts) {
			assert.strictEqual(opts.signal, ctl.signal);
			if(++asked[n] === 3) ctl.abort(new Error('enough'));
			return null;
		} });
		fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ task: JSON.stringify({ link: links.format(link), identity, want: {} }), made: { versions: [], stills: null }, list }));
		await assert.rejects(small.addVersions(link, 'x.mp4', identity, 'x.mp4', { info: {}, want: {} }, { read: [server(0), server(1)], posting }, small.DEFAULT,
			{ dir, signal: ctl.signal }), /enough/);
		assert.ok(asked[0] >= 3);
		assert.strictEqual(asked[1], 0);
	}
});

// A library as test/fixtures/dmid-vectors.json has it, with its private key.
function vectorKey() {
	const v = vectors.library, d = Buffer.from(v.privateKey, 'hex'), p = Buffer.from(v.head, 'hex').subarray(0, 65), b = x => x.toString('base64url');
	return crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b(d), x: b(p.subarray(1, 33)), y: b(p.subarray(33)) } });
}

test('library: published test vector', () => {
	const v = vectors.library, link = links.parseLibrary(v.link), s = new Sealer(link), plain = Buffer.from(v.head, 'hex');
	assert.strictEqual(links.formatLibrary(link), v.link);
	assert.deepStrictEqual(library.linkOf(vectorKey(), 'Test library'), link);
	v.messageIds.forEach((id, a) => assert.strictEqual(s.messageId('h', v.revision, a), id));
	assert.strictEqual(crypto.createHash('sha256').update(Buffer.concat(s.seal('h', v.revision, plain))).digest('hex'), v.sealedSha256);
	const head = library.openHead(link, v.revision, plain), gz = Buffer.from(v.catalogueGzip, 'hex');
	assert.strictEqual(head.hash, crypto.createHash('sha256').update(gz).digest('hex'));
	assert.strictEqual(head.catalogue.xl, gz.length);
	const c = library.parseCatalogue(v.catalogue);
	assert.strictEqual(library.formatCatalogue(c), v.catalogue);
	assert.deepStrictEqual(c.files.map(f => [f.title, f.duration, f.details.length]), [['Cassowary, Bj\u00f6rk\u2019s site', 1834, 3], ['Reef', 0, 0]]);
});

test('library: its links are told apart from those of files', () => {
	const file = links.format(links.create({ xl: 5 })), lib = vectors.library.link;
	assert.throws(() => links.parse(lib), /stands for a library/);
	assert.throws(() => links.parseLibrary(file), /single file/);
	assert.ok(links.parseEither(lib).library && links.parseEither(file).salt);
	assert.ok(links.parseLibrary(lib.replace(/:/g, '%3A').replace('magnet%3A', 'magnet:')).library);
	assert.strictEqual(links.id(links.parseLibrary(lib)), links.id(links.parseLibrary(lib.replace(/&dn=.*/, ''))));
	for(const [bad, re] of [[lib.replace(/library:.{4}/, 'library:'), /43 characters/], [lib.replace('v=1', 'v=2'), /version 2/], [lib + '&v=1', /more than once/], [lib.replace('library', 'other'), /xt/]])
		assert.throws(() => links.parseEither(bad), e => e.name === 'LinkError' && re.test(e.message), bad);
});

test('library: only its owner can say what is in it', () => {
	const key = library.createKey(), link = library.linkOf(key), cat = links.create({ xl: 100 }), hash = Buffer.alloc(32);
	const good = library.makeHead(key, 5, cat, hash);
	assert.ok(library.openHead(link, 5, good));
	assert.strictEqual(library.openHead(link, 6, good), null, 'an old one cannot be passed off as a newer one');
	assert.strictEqual(library.openHead(link, 5, library.makeHead(library.createKey(), 5, cat, hash)), null, 'someone else signed it');
	for(let i = 0; i < good.length; i++) {
		const bad = Buffer.from(good);
		bad[i] ^= 1;
		assert.strictEqual(library.openHead(link, 5, bad), null, `byte ${i} changed`);
	}
	for(const n of [0, 1, 65, 66, 67, 100, good.length - 1]) assert.strictEqual(library.openHead(link, 5, good.subarray(0, n)), null);
	const large = links.create({ xl: links.LIMITS.maxCatalogue + 1 });
	assert.strictEqual(library.openHead(link, 5, library.makeHead(key, 5, large, hash)), null, 'too large to read');
});

// A news server that holds the given articles of a library: { revision: attempts }.
function shelfOf(key, link, revisions) {
	const s = new Sealer(link), ids = new Map(), pool = { rounds: 0, asked: 0, fail: null };
	for(const [r, attempts] of revisions) for(const a of attempts) ids.set(s.messageId('h', r, a), [r, a]);
	pool.body = async (id, { use }) => {
		pool.asked++;
		if(!pool.now) { pool.now = true; pool.rounds++; setImmediate(() => { pool.now = false; }); }
		await new Promise(setImmediate);
		if(pool.fail) throw pool.fail;
		if(!ids.has(id)) return null;
		const [r, a] = ids.get(id), signer = pool.signer ? pool.signer(r) : key;
		const raw = article.build(s, 'h', r, a, library.makeHead(signer, r, links.create({ xl: 9 }), Buffer.alloc(32)), posting);
		return use(raw.subarray(raw.indexOf('\r\n\r\n') + 4));
	};
	return pool;
}

test('library: the newest list is found, whatever is missing', async () => {
	const key = library.createKey(), link = library.linkOf(key), all = n => Array.from({ length: n + 1 }, (_, i) => [i, [0, 1, 2]]);
	const find = async (revisions, opts, signer) => {
		const pool = Object.assign(shelfOf(key, link, revisions), { signer });
		const head = await library.newest(link, [pool], opts);
		return Object.assign(pool, { found: head ? head.revision : null });
	};
	for(const n of [0, 1, 7, 8, 9, 15, 16, 17, 100, 1000, 4095]) {
		const r = await find(all(n));
		assert.strictEqual(r.found, n);
		assert.ok(r.rounds <= 14 && r.asked <= 14 * 16 + 32, `${n}: ${r.rounds} rounds, ${r.asked} articles`);
		assert.strictEqual((await find(all(n), { from: n })).found, n);
	}
	assert.strictEqual((await find([])).found, null);
	assert.strictEqual((await find(all(5), { from: 900 })).found, 5, 'what was known is gone');
	assert.strictEqual((await find(all(700).filter(([r]) => r !== 511 && r % 5))).found, 699, 'some are lost');
	// Whichever copy is left of the only one (cubic review 6485844954 P1).
	for(let r = 0; r < 8; r++) for(let a = 0; a < 5; a++) assert.strictEqual((await find([[r, [a]]])).found, r);
	// The way there begins with a real revision (the same review).
	for(const n of [0, 5, 8, 700, 4095]) assert.ok(library.wayTo(n).every((r, i, way) => r >= 0 && r > (i ? way[i - 1] : -1)) && library.wayTo(n).pop() === n);
	// Old ones have expired, except those that lead to the newest. Of these, only another copy may be left.
	for(const [n, a] of [[700, 0], [4095, 1], [77, 4], [8, 0]]) assert.strictEqual((await find(library.wayTo(n).map(r => [r, [a]]))).found, n);
	assert.strictEqual((await find([...all(20), [21, [4]]])).found, 21, 'only the last copy is left');
	// Someone with the link posts lists of their own.
	const other = library.createKey();
	assert.strictEqual((await find(all(300), {}, r => r > 40 ? other : key)).found, 40);
});

test('library: a server problem is not the same as an empty library', async () => {
	const key = library.createKey(), link = library.linkOf(key), good = shelfOf(key, link, [[0, [0]]]), down = shelfOf(key, link, []);
	down.fail = new Error('down');
	await assert.rejects(library.newest(link, [down]), /down/);
	assert.strictEqual((await library.newest(link, [down, good])).revision, 0, 'good enough to watch');
	await assert.rejects(library.newest(link, [good, down], { strict: true }), /down/, 'but not to change it');
	const newer = shelfOf(key, link, [[0, [0]], [1, [0]]]);
	assert.strictEqual((await library.newest(link, [good, newer], { strict: true })).revision, 1);
});

test('library: odd lists do no harm', () => {
	const own = JSON.parse(vectors.library.catalogue), odd = change => { const c = structuredClone(own); change(c); return library.parseCatalogue(JSON.stringify(c)); };
	for(const t of ['', 'null', '[]', '5', '{', '{}', '{"files":5}']) assert.strictEqual(library.parseCatalogue(t), null);
	assert.deepStrictEqual(library.parseCatalogue('{"files":[null,5,"x",{},{"link":5},{"link":"https://example.com"}]}').files, []);
	for(const bad of [5, null, '', '  ', {}, undefined]) assert.strictEqual(odd(c => { c.files[0].title = bad; }).files[0].title, 'DJI_0231.mp4');
	assert.strictEqual(odd(c => { c.files[0].title = 'a\u202eb\u0000c\n d' + 'x'.repeat(1000); }).files[0].title, ('abc d' + 'x'.repeat(1000)).slice(0, 500));
	assert.strictEqual(odd(c => { c.files.push(c.files[0]); }).files.length, 2, 'the same file twice');
	assert.strictEqual(odd(c => { c.files = Array.from({ length: 10050 }, () => ({ link: links.format(links.create({ xl: 5 })) })); }).files.length, 10000);
	const details = d => odd(c => { c.files[0].details = d; }).files[0].details;
	for(const bad of [5, 'x', { a: 1 }, null, [5], [['a']], [['a', 5]], [['a', 'b', 'c']], [['', 'b']], [['a', ' ']], [['x'.repeat(101), 'b']], [['a', 'x'.repeat(10001)]]]) assert.deepStrictEqual(details(bad), []);
	assert.strictEqual(details(Array.from({ length: 200 }, () => ['a', 'b'])).length, 100);
	for(const bad of [5, 'x', vectors.link.replace('xl=2500', 'xl=1048577'), vectors.library.link]) assert.strictEqual(odd(c => { c.files[0].cover = bad; }).files[0].cover, null);
	for(const bad of [-1, 0, 1.5, '5', 1e9]) assert.strictEqual(odd(c => { c.files[0].duration = bad; }).files[0].duration, 0);
	for(const bad of [-1, 1.5, '5', 1e12]) assert.strictEqual(odd(c => { c.updated = bad; }).updated, 0);
});

test('library: what the owner writes is checked before anything is posted', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-library-')), file = path.join(dir, 'lib.json');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const made = await curate.create(file, { title: 'My library', cover: path.join(dir, 'pics', 'a.jpg') });
	assert.strictEqual(made.cover, 'pics/a.jpg', 'seen from the library file');
	// Review 6487528007 P2: a library has no video, so what looks like a time is the name of a picture.
	for(const name of process.platform === 'win32' ? ['none'] : ['1:30', 'none']) { // Windows has no names with a colon
		const other = path.join(dir, `for ${name}.json`), picture = path.join(dir, name), entry = { title: 'A', link: vectors.link };
		fs.writeFileSync(picture, 'x');
		const lib = await curate.create(other, { title: 'T', cover: picture });
		lib.files.push(Object.assign(entry, { cover: curate.coverFrom(other, dir, picture) }));
		const { cover, files } = curate.check(lib, dir);
		assert.deepStrictEqual([cover, files[0].cover], [{ file: picture }, { file: picture }]);
		assert.strictEqual(curate.coverFrom(other, dir, lib.cover, true), lib.cover, 'and it stays that');
		assert.strictEqual(curate.coverFrom(other, dir, name), name, 'for a file it is a time, or no cover');
	}
	if(process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
	await assert.rejects(curate.create(file, {}), /already exists/);
	assert.throws(() => curate.parseFile('{"dmidLibrary":1,"files":[]', 'x.json'), /x\.json has a mistake in it/);
	assert.throws(() => curate.parseFile('{"files":[]}', 'x.json'), /not a library file/);
	assert.throws(() => curate.parseFile('{"dmidLibrary":1,"files":[],"key":"abc"}', 'x.json'), /cannot be changed any more/);

	const link = vectors.link, check = change => {
		const lib = Object.assign(curate.parseFile(fs.readFileSync(file, 'utf8'), file), { cover: undefined, files: [{ title: 'A', link }] });
		change(lib, lib.files[0]);
		return curate.check(lib, dir);
	};
	const bad = (change, re) => assert.throws(() => check(change), e => e.code === 'DMID_LIBRARY' && re.test(e.message));
	assert.deepStrictEqual(check((l, f) => { f.details = { Species: ['Emu', 'Dingo'], Count: 3, Night: true, Empty: '', None: null, '2024': 'x' }; }).files[0].details,
		[['2024', 'x'], ['Species', 'Emu'], ['Species', 'Dingo'], ['Count', '3'], ['Night', 'true']]);
	bad(l => { l.title = ''; }, /The library has no title/);
	bad((l, f) => { delete f.title; }, /File 1 of the library has no title/);
	bad((l, f) => { f.link = 'x'; }, /"A": Not a DMID link/);
	bad(l => { l.files.push({ title: 'B', link: link.replace('test.bin', 'other') }); }, /"B" is in the library twice, also as "A"/);
	bad((l, f) => { f.details = ['x']; }, /"A": "details" should look like/);
	bad((l, f) => { f.details = { a: { b: 1 } }; }, /the detail "a" should be text/);
	bad((l, f) => { f.cover = 'missing.jpg'; }, /"A": there is no picture .*missing\.jpg/);
	bad(l => { l.cover = '1:30'; }, /The library: "cover"/);
	const cover = c => check((l, f) => { f.cover = c; }).files[0].cover;
	// cubic review 6485844954 P2: 60 minutes are an hour.
	bad((l, f) => { f.cover = '1:60:00'; }, /there is no picture/);
	assert.deepStrictEqual([cover('90:00'), cover('1:59:59')], [{ at: 5400 }, { at: 7199 }]);
	assert.deepStrictEqual([cover('1:30'), cover('1:02:03.5'), cover('0:07'), cover('none'), cover('')], [{ at: 90 }, { at: 3723.5 }, { at: 7 }, { none: true }, null]);
});

test('library: titles and details can be edited as a table', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-table-')), file = path.join(dir, 'lib.json');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const lib = await curate.create(file, {}), l = n => links.format(links.create({ salt: Buffer.alloc(32, n), xl: 5, dn: `f${n}.mp4` }));
	await curate.add(lib, file, l(1), dir, { title: 'One, "quoted"', details: { Species: ['Emu', 'Dingo'], Note: ' two\nlines; ' } });
	await curate.add(lib, file, l(2), dir, { cover: '0:05', details: { Site: 'Caf\u00e9' } });
	const table = curate.toTable(lib), before = JSON.stringify(lib.files);
	assert.strictEqual(table.split('\r\n')[0], '\ufefftitle,cover,link,Species,Note,Site');
	assert.deepStrictEqual(await curate.fromTable(lib, file, Buffer.from(table), dir), { changed: 1, added: 0 }); // the line break makes two of it
	assert.deepStrictEqual(lib.files[0].details, { Species: ['Emu', 'Dingo'], Note: ['two', 'lines;'] });
	assert.deepStrictEqual(lib.files[1], JSON.parse(before)[1]);
	assert.deepStrictEqual(await curate.fromTable(structuredClone(lib), file, Buffer.from(`link,title\n${l(2)},Only the title`), dir), { changed: 1, added: 0 });

	// What a spreadsheet makes of it: other separators, another alphabet, rows in another order and new ones.
	for(const [sep, enc] of [[';', 'latin1'], ['\t', 'utf8'], [',', 'utf8']]) {
		const text = [['Link', 'TITLE', 'Site', '', 'Count'], [l(2), 'Zwei', 'B\u00f6rk', 'no name', '7'], [l(3), '', '', '', ''], ['', '', '', '', '']].map(r => r.join(sep)).join('\n');
		const now = structuredClone(lib);
		assert.deepStrictEqual(await curate.fromTable(now, file, Buffer.from(text, enc), dir), { changed: 1, added: 1 });
		assert.deepStrictEqual(now.files.map(f => f.title), ['Zwei', 'f3', 'One, "quoted"']);
		assert.deepStrictEqual([now.files[0].details, now.files[0].cover], [{ Site: 'B\u00f6rk', Count: '7' }, '0:05']);
	}
	const bad = async (text, re) => {
		const now = JSON.stringify(lib);
		await assert.rejects(curate.fromTable(lib, file, Buffer.from(text), dir), e => e.code === 'DMID_LIBRARY' && re.test(e.message), text);
		assert.strictEqual(JSON.stringify(lib), now, 'nothing has changed then');
	};
	await bad('', /named?|columns/);
	await bad('title,Site\nA,B', /one of them should be "link"/);
	await bad('link,Site,site\n', /more than one column "site"/);
	await bad(`title,link\nA,${l(1)}\nB,${l(1)}`, /Line 3 of the table: this file was in an earlier line/);
	await bad(`title,link\nA,${l(1)}\nB,`, /Line 3 of the table has no link/);
	await bad('title,link\nA,nothere.mp4', /Line 2 of the table: nothere\.mp4: there is no such file/);
	await bad('title,link\n"A,B', /without an end/);
	assert.deepStrictEqual((await curate.remove(lib, ['f2'], dir)).map(f => f.title), ['f2']);
	await assert.rejects(curate.remove(lib, ['f2'], dir), /"f2" is not in this library/);
	// A title is kept as it is shown, and can be named like that (cubic review 6485844954 P2).
	assert.strictEqual((await curate.add(lib, file, l(4), dir, { title: ' Low \n tide' })).entry.title, 'Low tide');
	assert.strictEqual((await curate.remove(lib, ['Low tide'], dir)).length, 1);
	lib.files[0].title = 'By  hand ';
	assert.strictEqual((await curate.remove(lib, ['By hand'], dir)).length, 1);
});

test('connections: given back when there is nothing to do', async () => {
	const mock = await new MockNntp({ latency: 20 }).start(), pool = new dmid.Pool(mock.config(), { maxIdle: 300 });
	const ask = n => Promise.all(Array.from({ length: n }, (_, i) => pool.body(`<${i}@nothing>`)));
	try {
		await ask(12);
		assert.strictEqual(mock.sockets.size, 4);
		// One is still needed now and then.
		for(let i = 0; i < 5; i++) {
			await sleep(150);
			await ask(1);
		}
		assert.strictEqual(mock.sockets.size, 1);
		await sleep(600);
		assert.strictEqual(mock.sockets.size, 0);
		assert.strictEqual(mock.count.connections, 4);
		await ask(1); // a new one, without a problem
		assert.strictEqual(mock.count.connections, 5);
		const [last] = pool.conns;
		assert.ok(last.idle);
		pool.close();
		assert.strictEqual(last.idle, null, 'nothing is left of it'); // review 6488356338 P3
	} finally {
		pool.close();
		await mock.stop();
	}
});

test('speed of the line: measured while waiting, and not fooled by a hiccup', () => {
	let now = 0;
	const m = new Meter(() => now);
	const receive = (ms, bytes) => { now += ms; m.add(bytes); };
	assert.strictEqual(m.speed, 0);
	m.start();
	for(let i = 0; i < 50; i++) receive(100, 37500);
	assert.strictEqual(m.speed, 375000);
	m.stop();
	now += 30000; // nothing was asked for: that says nothing about the line
	m.start();
	for(let i = 0; i < 20; i++) receive(100, 37500);
	assert.strictEqual(m.speed, 375000);
	// This program was busy for most of a second, then gets it all at once.
	receive(900, 60000);
	receive(100, 37500 * 10 - 60000);
	for(let i = 0; i < 9; i++) receive(100, 37500);
	assert.ok(m.speed < 375000 * 1.3, String(m.speed));
	// The line stalls for 3 seconds, then what was held up arrives all at once.
	receive(3000, 37500);
	for(let i = 0; i < 29; i++) receive(1, 37500);
	for(let i = 0; i < 30; i++) receive(100, 37500);
	assert.ok(m.speed < 375000 * 1.3, String(m.speed));
	// Half a megabyte is enough on a fast line.
	for(let i = 0; i < 60; i++) receive(5, 65536);
	assert.strictEqual(m.speed, 65536 * 200);
	now += 70000;
	assert.strictEqual(m.speed, 0, 'cubic review 6471810380 P2');
	for(let i = 0; i < 50; i++) receive(100, 37500);
	assert.ok(m.speed < 380000, 'forgotten after a while');
});

test('media: types a browser may show, and MP4 inspection', async () => {
	assert.strictEqual(media.contentType('a.MP4'), 'video/mp4');
	for(const n of ['a.html', 'a.svg', 'a.js', 'a.xml', 'a', 'a.mp4.exe']) assert.strictEqual(media.contentType(n), null, n);
	const box = (type, body) => {
		const b = Buffer.alloc(8 + body.length);
		b.writeUInt32BE(b.length, 0);
		b.write(type, 4, 'latin1');
		body.copy(b, 8);
		return b;
	};
	const file = path.join(os.tmpdir(), `dmid-media-${process.pid}.mp4`);
	const check = async (...boxes) => { fs.writeFileSync(file, Buffer.concat(boxes)); return media.inspect(file); };
	const ftyp = box('ftyp', Buffer.from('isom')), mdat = box('mdat', Buffer.alloc(5000));
	try {
		assert.deepStrictEqual(await check(ftyp, box('moov', Buffer.alloc(50)), mdat), { indexFirst: true, location: false });
		assert.deepStrictEqual(await check(ftyp, mdat, box('moov', Buffer.from('....\u00a9xyz+59.3', 'latin1'))), { indexFirst: false, location: true });
		assert.strictEqual(await check(crypto.randomBytes(0), Buffer.from('not a video at all, just text')), null);
		assert.strictEqual(await check(ftyp, Buffer.from([0, 0, 0, 1])), null);
	} finally {
		fs.rmSync(file, { force: true });
	}
});
