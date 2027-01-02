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
const vm = require('vm');
const { spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const dmid = require('../lib/dmid');
const { link: links, Layout, Sealer, config, media, convert, versions, small, library, curate, about, diary, updates, qr, Keeper } = dmid;
const { Diary } = diary;
const yenc = require('../lib/dmid/yenc');
const parity = require('../lib/dmid/parity');
const wasm = require('../lib/dmid/wasm');
const tracks = require('../lib/dmid/tracks');
const article = require('../lib/dmid/article');
const { parseRange } = require('../lib/dmid/server');
const { folderName } = require('../lib/dmid/drive/libraries');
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
	for(const name of ['CON.mp4', 'nul', 'Aux .tar.gz', 'com\u00b9.txt']) assert.strictEqual(safe(name), 'download.bin', name);
	for(const name of ['Contest.mp4', 'com10.mp4', 'aux files.zip']) assert.strictEqual(safe(name), name);
	// cubic review 5065118056: a folder for "CON" would have been one that Windows cannot open.
	for(const name of ['CON', 'nul', 'prn.', 'Com1.x', 'download.bin', '...', '']) assert.strictEqual(folderName(name, 'Unknown'), 'Unknown', name);
	assert.deepStrictEqual(['_CON', 'Contra', '2026/27'].map(n => folderName(n, 'Unknown')), ['_CON', 'Contra', '2026_27']);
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
		assert.deepStrictEqual(config.checkSmall({ sizes: [1080, '480'] }), { sizes: [1080, 480], stills: true, everywhere: true, subtitles: true, encoder: 'auto' });
		assert.throws(() => config.checkSmall({ everywhere: 'no' }), /small\.everywhere should be true or false/);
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
	assert.deepStrictEqual([back.stills.at, back.stills.every, back.original, back.subtitles], [list.stills.at, 10, Object.assign({ audio: [] }, list.original), []]);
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
	assert.deepStrictEqual(odd(o => { delete o.original; }).original, { width: 0, height: 0, bitrate: 0, duration: 0, audio: [] });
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
	assert.deepStrictEqual(sizes(info(1920, 1080, 1.1e6), 480), [], 'no need');
	assert.strictEqual(convert.plan(info(1920, 1080, 1.1e6), { sizes: [480], stills: true }).stills, null);
	// cubic review 5057682353: somebody may want nothing but still pictures.
	const alone = convert.plan(info(1920, 1080, 1.1e6), { sizes: [], stills: true });
	assert.deepStrictEqual([alone.versions, !!alone.stills, small.isWorth(Object.assign({ files: [] }, alone))], [[], true, true]);
	assert.deepStrictEqual(config.checkSmall({ sizes: [], stills: true, everywhere: false, subtitles: false }).stills, true);
	assert.strictEqual(config.checkSmall({ sizes: [] }), null);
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
		// On the chip, the processor scales nothing but the strip.
		if(args.includes('-hwaccel_output_format')) assert.strictEqual(graph.split(/[\],]scale=/).length, 2, graph);
	}
	const kinds = (...a) => Array.from(new Set(convert.methods(...a).map(m => m.kind)));
	assert.deepStrictEqual(kinds('auto', 'linux', ['/dev/dri/renderD128']), ['nvidia', 'intel', 'vaapi', 'software']);
	assert.deepStrictEqual(kinds('auto', 'win32', []), ['nvidia', 'intel', 'amd', 'windows', 'software']);
	assert.deepStrictEqual(kinds('auto', 'darwin', []), ['apple', 'software']);
	assert.deepStrictEqual(kinds('nvidia', 'linux', []), ['nvidia']);
	assert.deepStrictEqual(kinds('nvidia', 'win32', []), ['nvidia']);
	// A card whose driver is too old for this ffmpeg is used through Windows.
	assert.deepStrictEqual(convert.methods('nvidia', 'win32', []).map(m => [m.codec[0], !!m.spare]), [['h264_nvenc', false], ['h264_nvenc', false], ['h264_mf', true]]);
	assert.deepStrictEqual(convert.methods('amd', 'win32', []).map(m => m.scale(854, 480).split('=')[0]), ['scale', 'scale'], 'issue 139: scaling on the card works on none');
});

// A stand-in for ffmpeg cannot be started this way on Windows.
test('small versions: graphics hardware is used if it works, else the processor', { skip: process.platform === 'win32' }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-fake-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fake = fakeFfmpeg(dir);
	const go = async (how, settings, platform = 'linux') => {
		const env = fake.env(how), progress = [];
		const { info, want } = await small.prepare('in.mp4', settings || small.DEFAULT, { env });
		const made = await convert.convert('in.mp4', info, want, path.join(dir, 'in.mp4.dmid-small'),
			{ env, methods: convert.methods((settings || small.DEFAULT).encoder, platform, []), onprogress: p => progress.push(p.done) });
		return { whole: fake.whole(), made, progress, by: made.versions.length && fs.readFileSync(made.versions[0].file, 'latin1').slice(0, 10) };
	};
	const all = { h264_nvenc: 100, h264_qsv: 600, libx264: 300 };
	const best = await go({ speed: all });
	assert.deepStrictEqual(best.whole.map(w => w.split(' ')[0]), ['h264_nvenc'], 'the fastest');
	// HEVC in 4K: 480p, and 1080p for whatever cannot play that.
	assert.deepStrictEqual([best.made.versions.map(v => v.height), best.made.stills.sizes, best.progress], [[480, 1080], [100, 101, 102], [0.5, 1]]);
	assert.deepStrictEqual((await go({ speed: { libx264: 0 } })).whole, ['libx264'], 'no graphics hardware');
	assert.deepStrictEqual((await go({ speed: { h264_nvenc: 0, libx264: 300 }, fails: { 'h264_nvenc all on the chip': 'always' } })).whole,
		['h264_nvenc with cuda'], 'a chip that cannot read this format still does the encoding');
	const spare = async speed => (await go({ speed }, null, 'win32')).whole;
	assert.deepStrictEqual(await spare({ h264_mf: 100, libx264: 300 }), ['h264_mf with auto'], 'only Windows knows this card');
	assert.deepStrictEqual((await spare({ h264_mf: 0, h264_amf: 200, libx264: 3000 })).map(w => w.split(' ')[0]), ['h264_amf'], 'and is not asked if there is a better way');
	const late = await go({ speed: all, fails: { h264_nvenc: 'later', h264_qsv: 'always' } });
	assert.deepStrictEqual(late.whole.map(w => w.split(' ')[0]), ['h264_nvenc', 'h264_nvenc', 'libx264'], 'it gave up halfway');
	assert.strictEqual(late.by.slice(0, 7), 'libx264');
	// cubic review 6471810380 P2: a cover picture that comes first is not the video.
	const env = fake.env({ speed: all, cover: true }), { info, want } = await small.prepare('in.mp4', small.DEFAULT, { env });
	assert.deepStrictEqual([info.stream, info.width], [1, 3840]);
	const args = convert.command(convert.methods('software', 'linux', [])[0], 'in.mp4', info, want, dir);
	assert.match(args[args.indexOf('-filter_complex') + 1], /^\[0:1\]/);
	assert.deepStrictEqual((await go({ speed: all }, { sizes: [480], stills: false, encoder: 'software' })).whole, ['libx264'], 'as told');
	const stills = await go({ speed: { mjpeg: 1 } }, { sizes: [], stills: true, everywhere: false });
	assert.deepStrictEqual([stills.whole, stills.made.versions, stills.made.stills.sizes], [['mjpeg'], [], [100, 101, 102]], 'only still pictures');
	await assert.rejects(go({ speed: {} }), /ffmpeg cannot convert this video\. the processor: .*libx264 does not work here; what follows from it$/, 'issue 139: the cause, and not only what came of it');

	// Issue 139: HDR becomes ordinary colours, which the processor does, so the pictures cannot stay on the chip.
	const bright = { speed: { h264_nvenc: 100, libx264: 300 }, hdr: 'smpte2084' }, logged = [];
	// The two ways of a card are equally fast here, so chance would decide if both worked.
	for(const [filters, whole, broken] of [[['zscale'], 'h264_nvenc with cuda translated'], [['scale'], 'h264_nvenc all on the chip', 'h264_nvenc with cuda']]) {
		// cubic review 6587137704 P2: the same ffmpeg by its path, which knows something else in another environment.
		const hdrEnv = fake.env(Object.assign({ filters, fails: { [broken]: 'always' } }, bright)), plan = await small.prepare('in.mp4', small.DEFAULT, { env: hdrEnv });
		await convert.convert('in.mp4', plan.info, plan.want, path.join(dir, 'in.mp4.dmid-small'), { env: hdrEnv, methods: convert.methods('auto', 'linux', []), log: text => logged.push(text) });
		assert.deepStrictEqual(fake.whole(), [whole]);
	}
	assert.strictEqual(logged.length, 1, 'an ffmpeg that cannot do it says so');
	// cubic review 6587142732 P2: stopping does not wait for that answer.
	const waiting = fake.env(Object.assign({}, bright, { filters: 'wait' })), stuck = await small.prepare('in.mp4', small.DEFAULT, { env: waiting }), began = Date.now();
	await assert.rejects(convert.convert('in.mp4', stuck.info, stuck.want, path.join(dir, 'in.mp4.dmid-small'), { env: waiting, signal: AbortSignal.timeout(300) }), { name: 'AbortError' });
	assert.ok(Date.now() - began < 15000);
	const two = convert.command(convert.methods('software', 'linux', [])[0], 'in.mp4', Object.assign({}, info, { hdr: { transfer: 'smpte2084', translate: true } }), want, dir);
	assert.strictEqual(two[two.indexOf('-filter_complex') + 1].split('tonemap').length, 2, 'once, for all versions and pictures');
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
	// cubic review 5058775985: what makes no sense, or is there twice, does not take the place of a file.
	assert.strictEqual(odd(c => { c.files = [...Array(9000).fill(null), ...Array(9000).fill(c.files[0]), ...c.files]; }).files.length, 2);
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

test('settings: a sender under which somebody can be reached is noticed', () => {
	for(const from of ['dmid <poster@dmid.invalid>', 'x@y.example.com', 'poster@example.com', 'a@b', 'a@host.local', '', undefined]) assert.strictEqual(config.realSender(from), null, from);
	assert.strictEqual(config.realSender('Some One <some.one@mail.org>'), 'some.one@mail.org');
	assert.strictEqual(config.realSender('one@post.co.uk'), 'one@post.co.uk');
});

const fileLink = (n, more) => links.create(Object.assign({ salt: Buffer.alloc(32, n), xl: 1e6, dn: `f${n}.mp4` }, more));

test('small versions: sound tracks and subtitles in the list', () => {
	const audio = [{ language: 'en', title: '' }, { language: 'pt-BR', title: 'Com um nome' }], sub = (language, title, forced, n) => ({ language, title, forced, link: fileLink(n, { xl: 100 }) });
	const list = { versions: [{ width: 854, height: 480, bitrate: 1e6, link: fileLink(1), audio }], stills: null, subtitles: [sub('en', '', false, 2), sub('de', 'Schilder', true, 3), sub('', 'Reef', false, 4)],
		original: { width: 1920, height: 1080, bitrate: 1e7, duration: 60, audio } };
	const text = versions.formatList(list), back = versions.parseList(text), odd = change => { const o = JSON.parse(text); change(o); return versions.parseList(JSON.stringify(o)); };
	assert.deepStrictEqual([back.versions[0].audio, back.original.audio, back.subtitles], [audio, audio, list.subtitles]);
	assert.strictEqual(versions.formatList(back), text, 'healing must not change a list');
	assert.deepStrictEqual(odd(o => { o.versions = []; }).subtitles.length, 3, 'subtitles alone are worth a list');
	assert.strictEqual(versions.parseList(versions.formatList(Object.assign({}, list, { versions: [{ width: 854, height: 480, bitrate: 1e6, link: fileLink(1), audio: audio.slice(1) }] }))).versions[0].audio.length, 0, 'one track is no choice');
	// Untrusted, like all of it.
	assert.strictEqual(odd(o => { o.subtitles = Array(200).fill(o.subtitles[0]); }).subtitles.length, 64);
	assert.strictEqual(odd(o => { o.subtitles[0].link = fileLinkText({ xl: 5 << 20 }); o.subtitles[1] = 'x'; }).subtitles.length, 1, 'too large, and no subtitles at all');
	assert.deepStrictEqual(odd(o => { Object.assign(o.subtitles[0], { language: '<b>', title: 'a\nb\u202e', forced: 1 }); }).subtitles[0], sub('', 'a b', false, 2));
	assert.strictEqual(odd(o => { o.original.audio = 'x'; }).original.audio.length, 0);
	// cubic review 5057682270: what is no track cannot be chosen, and then the numbers of the others mean nothing.
	for(const bad of [5, null, 'x', []]) assert.deepStrictEqual(odd(o => { o.original.audio[1] = bad; }).original.audio, [], JSON.stringify(bad));
	// 5057682273: the limit is for bytes, and these letters have three.
	const long = title => ({ versions: Array.from({ length: 16 }, (_, i) => ({ width: 854, height: 480 + i, bitrate: 1e6, link: fileLink(1), audio: Array.from({ length: 16 }, () => ({ language: '', title })) })), stills: null,
		subtitles: Array.from({ length: 64 }, () => ({ language: '', title, forced: false, link: fileLink(2, { xl: 100, dn: 'x'.repeat(2000) }) })), original: null });
	assert.ok(versions.formatList(long('x'.repeat(200))).length > 180000);
	assert.throws(() => versions.formatList(long('\u6f6e'.repeat(200))), /not valid/);
});

test('subtitles: only what has a line to show', () => { // cubic review 5057682263
	const { isSubtitles } = require('../lib/dmid/text');
	for(const good of ['WEBVTT\n\n00:01.000 --> 00:02.000\nHello', '\ufeffWEBVTT - Reef\r\n\r\nNOTE from me\r\n\r\n1\r\n01:00:01.000 --> 01:00:02.000 line:0\r\nHello', 'WEBVTT\n\nNOTE\na --> b\n\n00:01.000 --> 00:02.000\nNOTE\n'])
		assert.ok(isSubtitles(good), good);
	for(const bad of ['WEBVTT', 'WEBVTT\n\nNOTE 00:01.000 --> 00:02.000\nHello', 'WEBVTT\n\nNOTE\n00:01.000 --> 00:02.000\nHello\n', 'WEBVTT\n\na --> b\n', '1\n00:00:01,000 --> 00:00:02,000\nHello', 'WEBVTTX\n\n00:01.000 --> 00:02.000\n'])
		assert.ok(!isSubtitles(bad), bad);
	assert.ok(!isSubtitles('WEBVTT\n' + '\nNOTE -->'.repeat(300000)), 'and quickly');
});

test('subtitles: those next to a file, and no more than there is room for', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-beside-')), film = path.join(dir, 'film.mp4'), text = path.join(dir, 'film.en.srt');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.writeFileSync(text, '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
	if(process.platform === 'win32') return t.skip('the stand-in for ffmpeg does not run on Windows');
	const fake = fakeFfmpeg(dir), env = fake.env({ speed: { libx264: 1 }, language: 'ENG', says: 6 << 20 }), of = async (...args) => (await small.prepare(...args)).want.files;
	const [one] = await of(film, small.DEFAULT, { env });
	assert.deepStrictEqual([one.language, one.size], ['en', fs.statSync(text).size]);
	// 5057682285: another text with the same date is another text.
	const { atime, mtime } = fs.statSync(text);
	fs.appendFileSync(text, '\n2\n00:00:03,000 --> 00:00:04,000\nReef\n');
	fs.utimesSync(text, atime, mtime);
	assert.notDeepStrictEqual(await of(film, small.DEFAULT, { env }), [one]);
	// 5057682219: what is uploaded may be a copy in another place.
	assert.deepStrictEqual(await of(path.join(dir, 'other', 'copy.mp4'), small.DEFAULT, { env }), []);
	assert.strictEqual((await of(path.join(dir, 'other', 'copy.mp4'), small.DEFAULT, { env, beside: film })).length, 1);
	// 5057682280: ffmpeg would go on for ever.
	await assert.rejects(convert.subtitles(text, { env }), /film\.en\.srt is too large/);
	// 5057682365
	assert.deepStrictEqual((await convert.probe(film, { env })).audio, [{ language: 'en', title: '', channels: 2, code: 'eng' }]);
	// 5058286454: ffprobe does not know it of every file as a whole.
	const how = { speed: { libx264: 1 }, language: 'ENG' }, long = async more => { const env = fake.env(Object.assign({}, how, more)); return [(await convert.probe(film, { env })).duration, (await convert.listen(film, { env })).duration]; };
	assert.deepStrictEqual([await long({}), await long({ unknown: true })], [[10, 10], [12, 11]]);
	// 5057883447: subtitles that go into a file do not keep the stand-in waiting.
	const out = path.join(dir, 'out.vtt');
	assert.strictEqual(spawnSync(path.join(dir, 'ffmpeg'), ['-i', film, '-map', '0:s:0', '-c:s', 'webvtt', '-f', 'webvtt', out], { env, timeout: 10000 }).status, 0);
	assert.ok(require('../lib/dmid/text').isSubtitles(fs.readFileSync(out, 'utf8')));
});
const fileLinkText = more => links.format(fileLink(9, more));

test('small versions: one that plays everywhere, if the original does not', () => {
	const info = (width, height, bitrate, common) => ({ width, height, bitrate, duration: 1000, common });
	const sizes = (i, opts) => convert.plan(i, Object.assign({ sizes: [480], stills: true }, opts)).versions.map(v => `${v.width}x${v.height}`);
	assert.deepStrictEqual(sizes(info(3840, 2160, 5e7, false)), ['854x480', '1920x1080'], 'not larger than 1080p');
	assert.deepStrictEqual(sizes(info(3840, 2160, 5e7, true)), ['854x480']);
	assert.deepStrictEqual(sizes(info(1280, 720, 1e6, false)), ['1280x720'], 'in its own size, and also if that saves nothing');
	assert.deepStrictEqual(sizes(info(1280, 720, 1e6, false), { everywhere: false }), []);
	assert.deepStrictEqual(sizes(info(3840, 2160, 5e7, false), { sizes: [480, 2160] }), ['854x480', '3840x2160'], 'one of the others is good enough');
	const [v] = convert.plan(info(1280, 720, 1e6, false), { sizes: [480], stills: false }).versions;
	assert.ok(v.maxrate <= 2e6, 'and not many more bits than the original has');
});

test('sound tracks: the others can be hidden in an MP4 file', async () => {
	const file = fs.readFileSync(path.join(__dirname, 'fixtures', 'dmid-two-sounds.mp4')), asked = [], read = async (from, to) => { asked.push(to - from); return file.subarray(from, to); };
	const found = await tracks.soundTracks(read, file.length);
	assert.strictEqual(found.length, 2);
	assert.ok(asked.reduce((a, b) => a + b) < 2000, 'only the index is read, and only what is needed of it');
	for(const n of [0, 1]) {
		const changes = tracks.only(found, n), whole = tracks.patch(file, 0, changes);
		assert.strictEqual(whole.length, file.length);
		assert.strictEqual((await tracks.soundTracks(async (a, b) => whole.subarray(a, b), whole.length)).length, 1);
		assert.strictEqual(whole.toString('latin1', found[n].at, found[n].at + 4), 'trak');
		assert.strictEqual(whole.toString('latin1', found[1 - n].at, found[1 - n].at + 4), 'free');
		assert.strictEqual(whole[found[n].flags] & 1, 1, 'it is turned on');
		// The same in pieces of any size, as they come from the cache, which must not change.
		const before = Buffer.from(file);
		for(const size of [1, 3, 1000]) {
			const parts = [];
			for(let at = 0; at < 20000; at += size) parts.push(tracks.patch(file.subarray(at, at + size), at, changes));
			assert.ok(Buffer.concat(parts).equals(whole.subarray(0, Buffer.concat(parts).length)), `pieces of ${size}`);
		}
		assert.ok(file.equals(before));
	}
	for(const bad of [Buffer.alloc(0), Buffer.alloc(100), crypto.randomBytes(5000), file.subarray(0, 40), fs.readFileSync(path.join(__dirname, 'fixtures', 'dmid-two-minutes.webm'))])
		assert.deepStrictEqual(await tracks.soundTracks(async (a, b) => bad.subarray(a, b), bad.length), []);
	// A box that says it is empty, or larger than the file, must not keep anybody busy.
	const evil = Buffer.from(file.subarray(0, 3000));
	evil.writeUInt32BE(1, evil.readUInt32BE(0));
	assert.deepStrictEqual(await tracks.soundTracks(async (a, b) => evil.subarray(a, b), evil.length), []);
});

test('details: what a file name says', () => {
	const said = name => about.fromName(name), t = (name, want) => assert.deepStrictEqual(said(name), want, name);
	t('Low tide.mp4', { title: 'Low tide' });
	t('The.Great.Reef.S02E13.The.Last.Dive.1080p.WEB-DL.x264-GRP.mkv', { series: 'The Great Reef', season: 2, episode: 13, title: 'The Last Dive' });
	t('Reef 1x04 - Pilot.mkv', { series: 'Reef', season: 1, episode: 4, title: 'Pilot' });
	t('Planet Reef - S01E02.mkv', { series: 'Planet Reef', season: 1, episode: 2, title: 'Episode 2' });
	t('Reef 2049 (2017) 1080p.mkv', { title: 'Reef 2049', year: 2017 });
	t('Trip 1999 to Rome.mp4', { title: 'Trip 1999 to Rome' });
	t('2026-05-03 Cassowary.mp4', { date: '2026-05-03', title: 'Cassowary' });
	t('VID_20260503_142205.mp4', { date: '2026-05-03T14:22:05' });
	t('PXL_20260503_142205123.TS.mp4', { date: '2026-05-03T14:22:05' });
	t('DJI_20260503142205_0231_D.MP4', { date: '2026-05-03T14:22:05' });
	t('Order 20260503999.mp4', { title: 'Order 20260503999' });
	t('2026-13-45 x.mp4', { title: '2026-13-45 x' });
	// cubic reviews 5057682310 and 5057682371
	t('The.Great.Reef 1080p.mkv', { title: 'The Great Reef' });
	t('Low_tide at.dawn 720p.mkv', { title: 'Low tide at dawn' });
	t('Reef 2026-05-03 140205.123.mp4', { date: '2026-05-03T14:02:05', title: 'Reef' });
	t('2026-05-03 14.02.05.720p.Reef.mkv', { date: '2026-05-03T14:02:05', title: '720p Reef' });
	for(const name of ['Dr. No', 'A walk of 3.5 km', 'S.W.A.T. at sea', 'Vol. 2']) t(name + '.mp4', { title: name });
	for(const name of ['DJI_0231.mp4', 'GOPR0042.MP4', 'IMG_4312.MOV', 'P1000123.MP4']) t(name, {}); // nothing that anybody would want as a title
});

test('details: what is written in a file, and where it was filmed only if asked', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-about-')), file = path.join(dir, 'IMG_0001.mp4');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const info = { tags: { 'com.apple.quicktime.creationdate': '2026-05-03T14:22:05+1000', 'com.apple.quicktime.location.ISO6709': '-16.2500+145.4167+012.000/', creation_time: '2026-05-03T04:22:05.000000Z' } };
	assert.deepStrictEqual(await about.describe(file, info, {}), { date: '2026-05-03T14:22:05', title: '2026-05-03 14:22', details: {} });
	assert.deepStrictEqual((await about.describe(file, info, { places: true })).place, [-16.25, 145.4167]);
	for(const nowhere of ['+00.0000+000.0000/', '+95.0+10.0/', 'here']) assert.strictEqual(about.fromTags({ location: nowhere }, true).place, undefined, nowhere);
	assert.deepStrictEqual(about.fromTags({ creation_time: '1970-01-01T00:00:00.000000Z' }), {}, 'a camera without a clock');
	// cubic reviews 5057682301, 5057682306 and 5057682372
	for(const wrong of ['2026-02-30T00:00:00Z', '2026-02-03T24:00:00Z']) assert.deepStrictEqual(about.fromTags({ creation_time: wrong }), {}, wrong);
	assert.deepStrictEqual(about.fromTags({ title: ' \u202e\n', show: ' ', season_number: '1' }), {});
	assert.strictEqual((await about.describe(path.join(dir, 'Low tide.mp4'), { tags: { title: '  ' } }, {})).title, 'Low tide');
	const season = n => about.fromTags({ show: 'Reef', season_number: n }).season;
	assert.deepStrictEqual(['0', '100000', '100001', '1000000'].map(season), [0, 100000, undefined, undefined]);
	// What a program for film collections has written, and a picture next to the film.
	const film = path.join(dir, 'film.mkv');
	fs.writeFileSync(path.join(dir, 'film.nfo'), '\ufeff<?xml version="1.0"?>\n<episodedetails><title>Rain &amp; reef</title><showtitle>Wet &#8220;Tropics&#8221;</showtitle><season>1</season><episode>7</episode><plot><![CDATA[Two\nlines]]></plot><aired>2020-01-02</aired><genre>Nature</genre></episodedetails>');
	fs.writeFileSync(path.join(dir, 'film-poster.jpg'), 'x');
	assert.deepStrictEqual(await about.describe(film, { tags: { title: 'encoded by me' } }, { here: true }), { title: 'Rain & reef', series: 'Wet \u201cTropics\u201d', season: 1, episode: 7, cover: path.join(dir, 'film-poster.jpg'),
		details: { Description: 'Two\nlines', Genre: 'Nature', 'First shown': '2020-01-02' } });
	assert.deepStrictEqual(await about.describe(film, null, {}), { title: 'film', details: {} }, 'only the name counts for what is not on this computer');
});

test('details: what the name of a sound file says', () => {
	const t = (name, want) => assert.deepStrictEqual(about.fromSong(name), want, name);
	t('03 - So What.mp3', { episode: 3, title: 'So What' });
	t('03 So What.flac', { episode: 3, title: 'So What' });
	t('03. So What.flac', { episode: 3, title: 'So What' });
	t('12 - All Blues.mp3', { episode: 12, title: 'All Blues' });
	t('2-05 Blue in Green.mp3', { season: 2, episode: 5, title: 'Blue in Green' });
	t('1-05 Blue in Green.mp3', { episode: 5, title: 'Blue in Green' });
	t('03_so_what.opus', { episode: 3, title: 'so what' });
	// cubic review 5058286439
	t('2.05.Blue.in.Green.mp3', { season: 2, episode: 5, title: 'Blue in Green' });
	t('05.Blue.in.Green.mp3', { episode: 5, title: 'Blue in Green' });
	t('Miles Davis - So What.mp3', { artist: 'Miles Davis', title: 'So What' });
	t('04 - Miles Davis - So What.mp3', { episode: 4, artist: 'Miles Davis', title: 'So What' });
	t('Blue-green.mp3', { title: 'Blue-green' });
	for(const name of ['99 Luftballons', '7 Seconds', '1999', '1-2-3', '25 or 6 to 4']) t(name + '.mp3', { title: name });
	t('2026-05-03 Morning chorus.wav', { date: '2026-05-03', title: 'Morning chorus' }); // recorded outside
	t('Radio Reef S01E02 Whales.mp3', { series: 'Radio Reef', season: 1, episode: 2, title: 'Whales' });
});

test('details: what is written in a sound file', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-sound-')), file = path.join(dir, '01 - track one.flac');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const full = { TITLE: 'So  What', ARTIST: 'Miles Davis', ALBUM: 'Kind of Blue', album_artist: 'Miles Davis', track: '1/5', disc: '1/1', DATE: '1959-08-17', GENRE: 'Jazz' };
	assert.deepStrictEqual(await about.describe(file, { tags: full, picture: false }, {}), { title: 'So What', series: 'Kind of Blue', episode: 1, artist: 'Miles Davis', albumArtist: 'Miles Davis', details: { Year: '1959', Genre: 'Jazz' } });
	assert.deepStrictEqual(await about.describe(file, null, { here: true }), { title: 'track one', details: {} }, 'a number alone is not an album');
	const of = tags => about.fromMusic(Object.assign({ album: 'X' }, tags));
	assert.deepStrictEqual([['1/1'], ['1'], ['1/2'], ['2'], ['1', '2']].map(([disc, disctotal]) => of({ disc, disctotal }).season), [undefined, undefined, 1, 2, 1]);
	assert.deepStrictEqual(['0', 'x', '7', '7/12', ' 7 / 12 '].map(track => of({ track }).episode), [undefined, undefined, 7, 7, 7]);
	assert.strictEqual(of({ album_artist: 'Various Artists', artist: 'A' }).albumArtist, undefined);
	assert.strictEqual(of({ album_artist: 'Somebody', compilation: '1' }).albumArtist, undefined);
	assert.deepStrictEqual(about.fromMusic({ track: '3', title: ' ', artist: '\u202e' }), { details: {} }, 'without an album there is no place in one');
	// The picture of the folder is for files that bring none along; one with the same name is for its file alone.
	fs.writeFileSync(path.join(dir, 'Cover.JPG'), 'x');
	const cover = async picture => (await about.describe(file, { tags: full, picture }, { here: true })).cover;
	assert.strictEqual(await cover(false), path.join(dir, 'Cover.JPG'));
	assert.strictEqual(await cover(true), undefined);
	fs.writeFileSync(path.join(dir, '01 - Track One.png'), 'x');
	assert.strictEqual(await cover(true), path.join(dir, '01 - Track One.png'));
});

test('library: series, dates, places and programs in the list', () => {
	const files = [{ title: 'A', link: fileLink(1), cover: null, details: [], duration: 0, series: 'Reef', season: 0, episode: 3, artist: 'Somebody', date: '2026-05-03', place: [-16.25, 145.42] },
		{ title: 'B', link: fileLink(2), cover: null, details: [], duration: 0, release: { for: 'win-x64', version: '1.2.0', sha256: 'ab'.repeat(32) } }];
	const text = library.formatCatalogue({ title: 'L', updated: 1, cover: null, details: [], files }), back = library.parseCatalogue(text);
	for(const k of ['series', 'season', 'episode', 'artist', 'date', 'place', 'release']) assert.deepStrictEqual([back.files[0][k], back.files[1][k]], [files[0][k], files[1][k]], k);
	assert.strictEqual(library.formatCatalogue(back), text);
	const odd = change => { const c = JSON.parse(text); change(c.files[0], c.files[1]); return library.parseCatalogue(JSON.stringify(c)).files; };
	const without = (k, ...bad) => { for(const v of bad) assert.strictEqual(odd(f => { f[k] = v; })[0][k], undefined, `${k}: ${JSON.stringify(v)}`); };
	without('series', '', 5, null, ' \n ');
	without('season', -1, 1.5, '1', 1e9);
	without('date', '2026-02-30', '3.5.2026', '2026-05-03T25:00', 20260503, '2026-05-03T14:22:05Z');
	without('place', [91, 0], [0, 181], [1], ['1', '2'], [NaN, 1], '1,2');
	assert.strictEqual(odd(f => { delete f.series; })[0].episode, undefined, 'an episode of nothing');
	for(const r of [{ for: 'win-x64', version: 'x', sha256: 'ab'.repeat(32) }, { for: '../x', version: '1', sha256: 'ab'.repeat(32) }, { for: 'tv', version: '1', sha256: 'AB' }, 5]) assert.strictEqual(odd((_, f) => { f.release = r; })[1].release, undefined);
});

test('library: sections, and the parts of a long list', () => {
	const at = (dn, more) => Object.assign({ title: dn, link: fileLink(1, { dn }), cover: null, details: [], duration: 0 }, more);
	const of = files => library.parseCatalogue(library.formatCatalogue({ title: 'L', updated: 1, cover: null, details: [], files })).files.map(f => f.category);
	const usual = { 'a.mp4': 'movies', 'a.MKV': 'movies', 'a.mp3': 'music', 'a.FLAC': 'music', 'a.pdf': 'other', a: 'other' };
	for(const [dn, category] of Object.entries(usual)) assert.deepStrictEqual(of([at(dn)]), [category], dn);
	assert.deepStrictEqual(of([at('a.mp4', { series: 'Reef' })]), ['tv']);
	assert.deepStrictEqual(of([at('a.mp3', { series: 'Reef' })]), ['music'], 'an album');
	assert.deepStrictEqual(of([at('a.mp4', { category: 'other' })]), ['other'], 'the owner decides');
	// Only what differs from the usual is worth saying.
	assert.ok(!library.formatCatalogue({ title: 'L', updated: 1, cover: null, details: [], files: [at('a.mp4', { category: 'movies' })] }).includes('category'));
	assert.deepStrictEqual(['TV', 'books', 5, null, {}].map(category => library.parseCatalogue(JSON.stringify({ files: [{ link: links.format(fileLink(1)), category }] })).files[0].category), Array(5).fill('movies'));

	const good = { category: 'music', files: 10000, link: links.format(fileLink(1)), sha256: 'ab'.repeat(32) };
	const parts = (...all) => library.parseCatalogue(JSON.stringify({ files: [], parts: all })).parts.map(p => [p.category, p.files]), but = more => parts(Object.assign({}, good, more));
	assert.deepStrictEqual(parts(good), [['music', 10000]]);
	assert.deepStrictEqual(parts(null, 5, 'x', [], {}), []);
	for(const bad of [{ category: 'Music' }, { category: 'books' }, { category: undefined }, { files: 0 }, { files: 10001 }, { files: 1.5 }, { files: '5' }, { link: 'x' }, { link: 5 }, { link: links.format(fileLink(1, { xl: 8388609 })) }, { sha256: 'x' }, { sha256: undefined }]) {
		assert.deepStrictEqual(but(bad), [], JSON.stringify(bad));
	}
	assert.strictEqual(parts(...Array(9).fill(good)).length, 5, 'no more than 50,000 in a section');
	// cubic review 5058286448, 5058776015: with those that the list itself has.
	const songs = Array.from({ length: 10000 }, () => ({ link: links.format(links.create({ xl: 5, dn: 'a.mp3' })) }));
	const own = n => library.parseCatalogue(JSON.stringify({ files: songs.slice(0, n), parts: [...Array(4).fill(good), ...Array(9).fill(Object.assign({}, good, { files: 1 }))] })).parts.length;
	assert.deepStrictEqual([own(0), own(1), own(9998), own(10000)], [13, 13, 6, 4]);
	assert.strictEqual(parts(...Array(300).fill(Object.assign({}, good, { files: 1 }))).length, 200);
	assert.deepStrictEqual(library.parseCatalogue('{"files":[],"parts":5}').parts, []);
});

test('library: series, dates and places in the owner\'s file and in a table', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-series-')), file = path.join(dir, 'lib.json');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const lib = await curate.create(file, {}), l = n => links.format(fileLink(n)), first = () => curate.check(lib, dir).files[0];
	await curate.add(lib, file, l(1), dir, { details: {} });
	Object.assign(lib.files[0], { series: 'Reef', season: '2', episode: 5, date: '2026-05-03 14:22', place: '-16.25, 145.42' });
	assert.deepStrictEqual((({ series, season, episode, date, place }) => [series, season, episode, date, place])(first()), ['Reef', 2, 5, '2026-05-03T14:22', [-16.25, 145.42]]);
	const [head, row] = curate.toTable(lib).split('\r\n');
	assert.strictEqual(head, '\ufefftitle,cover,link,series,season,episode,date,place');
	assert.ok(row.endsWith(',Reef,2,5,2026-05-03 14:22,"-16.25, 145.42"'), row);
	assert.deepStrictEqual(await curate.fromTable(lib, file, Buffer.from(`link,Series,Season,episode,Date,place\n${l(1)},Rain,1,,in May,\n`), dir), { changed: 1, added: 0 });
	const { series, season, episode, date, place, details } = lib.files[0];
	assert.deepStrictEqual([series, season, episode, date, place, details], ['Rain', 1, undefined, '2026-05-03 14:22', undefined, { Date: 'in May' }], 'a detail may still be called Date');
	for(const [k, v, re] of [['date', 'May', /"date" should look like/], ['place', '100, 5', /"place" should be latitude/], ['season', 'one', /"season" should be a whole number/], ['release', { for: 'x' }, /"release" is damaged/]]) {
		const before = lib.files[0][k];
		lib.files[0][k] = v;
		assert.throws(first, re);
		if(before === undefined) delete lib.files[0][k];
		else lib.files[0][k] = before;
	}
	delete lib.files[0].series;
	assert.throws(first, /needs the name of the "series"/);
	// What a new file says about itself.
	const { entry } = await curate.add(lib, file, links.format(fileLink(2, { dn: 'Reef.S01E02.Low.Tide.mkv' })), dir, { about: {} });
	assert.deepStrictEqual([entry.title, entry.series, entry.season, entry.episode], ['Low Tide', 'Reef', 1, 2]);
	assert.strictEqual((await curate.add(lib, file, links.format(fileLink(3, { dn: 'Reef.S01E02.Low.Tide.mkv' })), dir, {})).entry.title, 'Reef.S01E02.Low.Tide');
});

test('library: links for each person', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-people-')), file = path.join(dir, 'lib.json');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const lib = await curate.create(file, { title: 'Reef' }), shared = links.formatLibrary(curate.linkOf(lib));
	const anna = links.formatLibrary(curate.give(lib, ' Anna ')), ben = links.formatLibrary(curate.give(lib, 'Ben'));
	assert.strictEqual(new Set([shared, anna, ben]).size, 3);
	assert.throws(() => curate.give(lib, 'anna'), /"anna" has a link of their own already/);
	assert.throws(() => curate.give(lib, '  '), /1 to 100 characters/);
	await curate.save(file, lib);
	const again = await curate.load(file), names = l => curate.readersOf(l).map(r => [r.name, links.formatLibrary(r.link)]);
	assert.deepStrictEqual(names(again), [[undefined, shared], ['Anna', anna], ['Ben', ben]].map(([n, l]) => [n === undefined ? names(again)[0][0] : n, l]));
	curate.stop(again, 'ANNA');
	again.shared = false;
	assert.deepStrictEqual(names(again), [['Ben', ben]]);
	assert.throws(() => curate.stop(again, 'Anna'), /has no link of their own/);
	const broken = change => { const o = JSON.parse(fs.readFileSync(file)); change(o); return () => curate.parseFile(JSON.stringify(o), 'x'); };
	assert.throws(broken(o => { o.people[0].key = 'x'; }), /"people" is damaged/);
	assert.throws(broken(o => { o.people[1].name = 'ANNA'; }), /two people with the name/);
	assert.throws(broken(o => { o.people = {}; }), /"people" should be a list/);
});

test('devices: published test vector', () => {
	const v = vectors.note, link = links.parseSync(v.link), s = new Sealer(link), plain = Buffer.alloc(v.plainLength);
	Buffer.from(v.plainStart, 'hex').copy(plain);
	assert.strictEqual(links.formatSync(link), v.link);
	v.messageIds.forEach((id, a) => assert.strictEqual(s.messageId('n', v.number, a), id));
	assert.strictEqual(crypto.createHash('sha256').update(Buffer.concat(s.seal('n', v.number, plain))).digest('hex'), v.sealedSha256);
	assert.deepStrictEqual(diary.parseNote(plain).entries, v.entries);
	for(const [bad, re] of [[v.link.replace('&n=5', '&n=16777216'), /invalid "n"/], [v.link.replace(/ng=[^&]*/, 'ng='), /invalid "ng"/], [v.link.replace(/ng=[^&]*/, 'ng=a%0d%0ab'), /invalid "ng"/], [v.link.replace(/ng=[^&]*/, 'ng=a,b,c,d,e,f'), /invalid "ng"/], [v.link + '&ng=x', /more than once/]])
		assert.throws(() => links.parseSync(bad), re);
	assert.throws(() => links.parse(v.link), /connects|devices/i);
	assert.throws(() => links.parseSync(vectors.link), e => e.name === 'LinkError');
});

test('devices: a file that something else holds for a moment is written all the same', async t => { // cubic review 5057682350
	const { replace } = require('../lib/dmid/files'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-replace-')), file = path.join(dir, 'a.json'), { rename } = fs.promises, { platform } = process;
	t.after(() => {
		fs.promises.rename = rename;
		Object.defineProperty(process, 'platform', { value: platform });
		fs.rmSync(dir, { recursive: true, force: true });
	});
	let left = 3;
	fs.promises.rename = async (...args) => { if(left-- > 0) throw Object.assign(new Error('held'), { code: 'EPERM' }); return rename(...args); };
	Object.defineProperty(process, 'platform', { value: 'win32' });
	await replace(file, 'new');
	assert.strictEqual(fs.readFileSync(file, 'utf8'), 'new');
	Object.defineProperty(process, 'platform', { value: 'linux' });
	left = 1;
	await assert.rejects(replace(file, 'newer'), /held/); // here that does not pass
	assert.deepStrictEqual([fs.readFileSync(file, 'utf8'), fs.readdirSync(dir)], ['new', ['a.json']]);
});

test('devices: links with several newsgroups', () => {
	const key = Buffer.alloc(32, 7), make = groups => links.formatSync({ v: 1, sync: key, groups, note: 0 }), read = text => links.parseSync(text).groups, groups = ['alt.binaries.c++', 'a.b'];
	assert.match(make(groups), /ng=alt\.binaries\.c%2B%2B,a\.b&/); // cubic review 5057682344
	assert.deepStrictEqual(read(make(groups)), groups);
	for(const bad of [',a.b', 'a.b,', 'a.b,,c.d', '']) assert.throws(() => read(make(['x.y']).replace('x.y', bad)), /"ng"/, bad); // 5057682288
	// 5057682296: other links have no such fields, and what they do not know they ignore.
	for(const text of [vectors.link, vectors.library.link]) assert.ok(links.parseEither(text + '&n=1&n=2&ng=a&ng=b'));
	for(const twice of ['&n=1&n=2', '&ng=a.b']) assert.throws(() => read(make(['x.y']) + twice), /more than once/);
	// 5057682293: a name that no link can hold is not taken into the settings either.
	const long = 'a.' + 'b'.repeat(98);
	assert.deepStrictEqual([config.checkPosting({ groups: [long] }).groups, read(make([long]))], [[long], [long]]);
	assert.throws(() => config.checkPosting({ groups: [long + 'b'] }), /newsgroup/);
});

test('devices: how far somebody has got', () => {
	const d = new Diary(), film = { link: fileLink(1), title: 'Film' }, id = links.id(film.link);
	assert.strictEqual(d.watched(film, 10, 1000), null, 'only looked into it');
	assert.strictEqual(d.watched({ link: fileLink(2) }, 30, 50), null, 'too short to go on somewhere');
	assert.deepStrictEqual((({ at, duration, done }) => [at, duration, done])(d.watched(film, 100.7, 1000)), [100, 1000, undefined]);
	const { time } = d.get(id);
	assert.strictEqual(d.watched(film, 102, 1000).time, time, 'not for every second');
	assert.ok(d.watched(film, 200, 1000).time > time, 'later than before, whatever the clock says');
	assert.deepStrictEqual((({ at, done }) => [at, done])(d.watched(film, 990, 1000)), [undefined, true]);
	assert.strictEqual(d.watched(film, 30, 1000).done, undefined, 'and once more from the beginning');
	d.upNext({ link: fileLink(3), title: 'Next', from: '0123456789abcdef' });
	assert.deepStrictEqual((({ at, done, from }) => [at, done, from])(d.get(links.id(fileLink(3)))), [undefined, undefined, '0123456789abcdef']);
	d.upNext(film);
	assert.strictEqual(d.get(id).at, 30, 'what somebody has begun with stays as it is');
	d.remove(id);
	assert.strictEqual(d.get(id), null);
	assert.deepStrictEqual(new Diary(JSON.parse(JSON.stringify(d))).toJSON(), d.toJSON());
	// cubic review 5057883453: a player that does not know yet how long it is has nothing to say.
	d.watched(film, 300, 1000);
	const was = d.get(id);
	for(const [at, duration] of [[0, 0], [0, NaN], [5, 0], [NaN, 1000]]) assert.strictEqual(d.watched(film, at, duration), was, `${at} of ${duration}`);
	assert.strictEqual(d.get(id), was);
	d.remove(id);
	assert.deepStrictEqual(new Diary('nonsense').list(), []);
	assert.deepStrictEqual(new Diary({ entries: [5, null, { time: 1 }, { link: 'x', time: 1 }, { id: '../..', time: 1 }], link: 'x' }).toJSON().entries, []);
});

test('devices: notes are padded, limited and untrusted', () => {
	const entries = Array.from({ length: 500 }, (_, i) => ({ id: '', link: links.format(fileLink(i & 255, { salt: crypto.randomBytes(32) })), title: crypto.randomBytes(200).toString('base64'), time: 1000 - i }));
	const small = diary.formatNote({ entries: entries.slice(0, 3), more: {} }), large = diary.formatNote({ entries, more: { later: [1] } });
	assert.strictEqual(small.length, 8192);
	assert.ok(large.length % 8192 === 0 && large.length <= 262144);
	const back = diary.parseNote(large);
	assert.deepStrictEqual(back.more, { later: [1] }, 'what this version does not know stays');
	assert.ok(back.entries.length <= 500 && back.entries[0].time === 1000);
	const huge = diary.formatNote({ entries: entries.map(e => Object.assign({}, e, { later: crypto.randomBytes(700).toString('base64') })), more: {} });
	assert.ok(huge.length <= 262144 && diary.parseNote(huge).entries.length < 500, 'the oldest are left out if there is no room');
	// cubic review 5057883472: what this version does not know has to fit into every later note. Where the devices have gone always counts.
	const kept = more => diary.parseNote(diary.formatNote({ entries: entries.slice(0, 1), more })).more, move = 'magnet:?xt=urn:dmid-sync:x';
	assert.deepStrictEqual([kept({ later: 'x'.repeat(9000), move }).later.length, kept({ later: 'x'.repeat(20000), move }), kept({ later: 'x'.repeat(20000) })], [9000, { move }, {}]);
	const bomb = Buffer.alloc(8192), packed = zlib.gzipSync(Buffer.alloc(6 << 20, 32));
	bomb.writeUInt32BE(packed.length, 0);
	packed.copy(bomb, 4);
	for(const bad of [Buffer.alloc(0), Buffer.alloc(8192), bomb, crypto.randomBytes(8192), Buffer.concat([Buffer.from([255, 255, 255, 255]), small])]) assert.strictEqual(diary.parseNote(bad), null);
	// cubic review 5058775935: what nests so deeply that it cannot be written again is left out, and nothing else.
	const deep = '['.repeat(300000) + ']'.repeat(300000), odd = zlib.gzipSync(`{"entries":[{"id":"0123456789abcdef","time":5,"later":${deep}}],"later":${deep},"move":"${move}"}`), nested = Buffer.alloc(8192);
	nested.writeUInt32BE(odd.length, 0);
	odd.copy(nested, 4);
	assert.deepStrictEqual(diary.parseNote(nested), { entries: [{ id: '0123456789abcdef', time: 5 }], more: { move } });
	// cubic review 5057682252: a field of a later version stays, also with something that was taken out.
	const [gone] = diary.parseNote(diary.formatNote({ entries: [{ id: '0123456789abcdef', time: 5, why: 'seen' }], more: {} })).entries;
	assert.deepStrictEqual(gone, { why: 'seen', id: '0123456789abcdef', time: 5 });
	assert.deepStrictEqual(JSON.parse(JSON.stringify(new Diary({ entries: [Object.assign({}, gone, { time: Math.floor(Date.now() / 1000), more: 'x'.repeat(2000) })] }))).entries.map(e => Object.keys(e)), [['id', 'time']], 'unless it is huge');
});

test('devices: they end up with the same, also if all of them post at once', async t => {
	const mock = await new MockNntp({ latency: 2 }).start(), pools = [1, 2, 3].map(() => new dmid.Pool(mock.config()));
	t.after(async () => { pools.forEach(p => p.close()); await mock.stop(); });
	const conns = pools.map(p => ({ post: p, read: [p], posting, retryDelay: 5, verifyDelays: [5, 10] })), all = pools.map(() => new Diary()), [a, b, c] = all;
	const watch = (d, n, at) => d.watched({ link: fileLink(n), title: `Film ${n}` }, at, 1000), sync = () => Promise.all(all.map((d, i) => d.sync(conns[i])));
	const same = () => { const [x, ...rest] = all.map(d => JSON.stringify(d.toJSON().entries)); rest.forEach(y => assert.strictEqual(y, x)); };
	watch(a, 1, 100);
	a.connect(diary.newLink(['alt.binaries.test']));
	assert.deepStrictEqual(await a.sync(conns[0]), { changed: false, posted: 1, told: true });
	assert.deepStrictEqual(await a.sync(conns[0]), { changed: false, posted: 0, told: true }, 'no news, no note');
	for(const [d, i] of [[b, 1], [c, 2]]) await d.meet(links.parseSync(a.invitation()), conns[i]);
	assert.strictEqual(b.get(links.id(fileLink(1))).at, 100);
	all.forEach((d, i) => watch(d, 10 + i, 100 + i * 100));
	await sync();
	await sync();
	same();
	assert.strictEqual(a.list().length, 4);
	// The latest counts, and what is taken out stays out.
	watch(b, 1, 500);
	await b.sync(conns[1]);
	c.remove(links.id(fileLink(10)));
	await c.sync(conns[2]);
	await sync();
	same();
	assert.strictEqual(a.get(links.id(fileLink(1))).at, 500);
	assert.strictEqual(a.get(links.id(fileLink(10))), null);
	// A device that may not post still reads.
	watch(a, 20, 700);
	await a.sync(conns[0]);
	watch(b, 21, 700);
	assert.deepStrictEqual(await b.sync({ read: conns[1].read }), { changed: true, posted: 0, told: false });
	assert.ok(b.get(links.id(fileLink(20))));
	assert.strictEqual(c.get(links.id(fileLink(21))), null);
});

test('the page: what belongs together, in its order', () => {
	const file = (title, series, more) => Object.assign({ id: title, title, category: 'tv', series }, more), files = [file('b', 'AC/', { episode: 2 }), file('x'), file('a', 'AC/', { episode: 1 }), file('y'), file('c', 'AC')];
	const { partsOf, nextOf } = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'lib', 'dmid', 'page', 'series.js'), 'utf8') + '\n({ partsOf, nextOf })', { shelf: { files } });
	const names = all => [...all].map(f => f.title);
	assert.deepStrictEqual([names(partsOf(files[0])), names(partsOf(files[1])), names(partsOf(files[4]))], [['a', 'b'], ['x', 'y'], ['c']]); // cubic review 5058504346
	assert.deepStrictEqual([nextOf(files[2]), nextOf(files[0]), nextOf(files[1])], [files[0], null, files[3]]);
});

test('devices: more than there is room for in a note', async t => { // cubic review 5057883406
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config()), conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] };
	t.after(async () => { pool.close(); await mock.stop(); });
	const many = Array.from({ length: 400 }, (_, i) => ({ link: links.format(fileLink(1, { salt: crypto.randomBytes(32) })), title: crypto.randomBytes(700).toString('base64').slice(0, 300), later: crypto.randomBytes(600).toString('base64'), time: Math.floor(Date.now() / 1000) - i }));
	const d = new Diary({ entries: many }), other = new Diary();
	d.connect(diary.newLink(['a.b']));
	const all = d.list().length;
	assert.deepStrictEqual([(await d.sync(conn)).posted, (await d.sync(conn)).posted], [1, 0], 'one note, and not another one every time');
	await other.meet(links.parseSync(d.invitation()), conn);
	assert.ok(other.list().length < all && other.list().length > 50, `${other.list().length} of ${all}`);
	assert.strictEqual(d.list().length, all, 'nothing is forgotten here');
	d.watched({ link: links.parse(many[399].link) }, 500, 1000);
	assert.deepStrictEqual([(await d.sync(conn)).posted, (await d.sync(conn)).posted], [1, 0], 'what is new is told');
});

test('devices: what is written down while the others are told where to go', async t => { // cubic review 5057883460
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config()), conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] };
	t.after(async () => { pool.close(); await mock.stop(); });
	const old = diary.newLink(['a.b']), other = new Diary(), said = [], move = links.formatSync(diary.newLink(['c.d']));
	other.connect(old);
	other.watched({ link: fileLink(1), title: 'Film 1' }, 100, 1000);
	await other.sync(conn);
	const d = new Diary({ link: links.formatSync(old), more: { move } }, { onchange: () => said.push(d.more.move) });
	// One that may not post has not told the others where to go. cubic review 5120848073
	assert.strictEqual((await d.sync({ read: conn.read }, { say: true })).told, false);
	assert.strictEqual((await d.sync(conn, { say: true })).posted, 1);
	assert.ok(said.length >= 2 && said.every(m => m === move), JSON.stringify(said));
});

test('devices: it does not matter which of two reads the code of the other', async t => {
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config()), conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] };
	t.after(async () => { pool.close(); await mock.stop(); });
	const [phone, tablet, tv, pc] = [1, 2, 3, 4].map(n => { const d = new Diary(); d.watched({ link: fileLink(n), title: `Film ${n}` }, 100, 1000); return d; }), sync = async (...d) => { for(const one of d) await one.sync(conn); };
	phone.connect(diary.newLink(['a.b']));
	await tablet.meet(links.parseSync(phone.invitation()), conn);
	await sync(phone);
	// The TV shows a code of its own, and the phone, which has others already, reads it.
	tv.connect(diary.newLink(['c.d']));
	pc.connect(links.parseSync(tv.invitation()));
	await sync(tv, pc);
	await phone.meet(links.parseSync(tv.invitation()), conn);
	await sync(tv, pc, tablet, phone, tv, pc);
	const key = d => d.link.sync.toString('hex');
	for(const d of [tablet, tv, pc]) {
		assert.strictEqual(key(d), key(phone));
		assert.deepStrictEqual(d.list().map(e => e.title).sort(), ['Film 1', 'Film 2', 'Film 3', 'Film 4']);
	}
	// Two that send each other away: each goes at most once.
	const [x, y] = [new Diary(), new Diary()];
	x.connect(diary.newLink(['a.b']));
	y.connect(diary.newLink(['a.b']));
	const [one, two] = [x.invitation(), y.invitation()];
	await x.meet(links.parseSync(two), conn);
	await y.meet(links.parseSync(one), conn);
	for(let i = 0; i < 3; i++) await sync(x, y);
	assert.ok(x.left.length <= 1 && y.left.length <= 1);
	// cubic review 5057682213: one posts something itself while it is told to come, just before that or just after. It must not stay behind.
	for(const [n, before] of [[30, false], [31, true]]) {
		const [here, there] = [new Diary(), new Diary()], old = { sync: crypto.randomBytes(32), groups: ['a.b'], note: 0, v: 1 }, { onpost } = mock;
		here.connect(old);
		there.connect(diary.newLink(['c.d']));
		here.watched({ link: fileLink(n), title: 'Film' }, 100, 1000);
		// Right before the first article of `one` gets to the server, `work` is done.
		const first = (one, work) => {
			let done = null;
			return Object.assign({}, one, { post: Object.create(pool, { post: { value: async (...args) => { await (done = done || work()); return pool.post(...args); } } }) });
		};
		if(before) await there.meet(old, first(conn, () => here.sync(conn)));
		else await here.sync(first(conn, async () => {
			await there.meet(old, conn);
			// The five places of this number are taken.
			const s = new Sealer(old), ids = [0, 1, 2, 3, 4].map(a => s.messageId('n', 0, a));
			mock.onpost = id => ids.includes(id) ? 'refuse' : undefined;
		}));
		mock.onpost = onpost;
		await sync(here, there);
		assert.deepStrictEqual([key(here), there.list().map(e => e.title)], [key(there), ['Film']], String(before));
	}
	// Without an account that may post, nobody can be told.
	await assert.rejects(phone.meet(diary.newLink(['x.y']), { read: [pool] }), /may post/);
});

test('devices: something is sent to the TV, until it is opened there', () => {
	const d = new Diary(), film = { link: fileLink(1), title: 'Film', from: '0123456789abcdef' }, id = links.id(film.link), now = Math.floor(Date.now() / 1000);
	d.watched(film, 300, 1000);
	d.send({ link: film.link });
	const sent = d.get(id);
	assert.ok(sent.sent >= now && sent.sent <= now + 5, String(sent.sent));
	assert.deepStrictEqual([sent.title, sent.at, sent.from], ['Film', 300, film.from], 'what was known stays');
	assert.strictEqual(new Diary(JSON.parse(JSON.stringify(d))).get(id).sent, sent.sent);
	d.opened(film);
	d.watched(film, 400, 1000);
	assert.strictEqual(d.get(id).sent, sent.sent, 'the device that has sent it does not take it back by going on with it');
	const { time } = d.get(id);
	d.arrived(id);
	assert.deepStrictEqual([d.get(id).sent, d.get(id).at, d.get(id).time > time], [undefined, 400, true]);
	const again = d.get(id);
	d.arrived(id);
	d.arrived('0000000000000000');
	assert.strictEqual(d.get(id), again, 'once is enough');
	d.send(film);
	assert.strictEqual(d.watched(film, 995, 1000).sent, undefined, 'nobody waits for what was watched to the end');
	// cubic reviews 5120623638 and 5120623640: what was seen already is there to be watched again, until it was.
	d.send(film);
	assert.deepStrictEqual([!!d.get(id).sent, d.get(id).done], [true, undefined]);
	const both = new Diary({ entries: [{ link: links.format(film.link), title: 'x', time: 5, sent: 5, done: true }] });
	assert.strictEqual(both.watched(film, 3, 1000).sent, 5, 'its first seconds change nothing');
	assert.strictEqual(both.watched(film, 995, 1000).sent, undefined);
	// Of a song nobody remembers anything, and a library is one of the user's from then on.
	const song = { link: Object.assign({}, fileLink(2), { dn: 'Limpet.mp3' }), title: 'Limpet' }, shelf = { link: { v: 1, library: crypto.randomBytes(32), dn: 'Nature' }, title: 'Nature' };
	for(const what of [song, shelf]) {
		d.send(what);
		assert.ok(d.get(links.id(what.link)).sent);
		d.arrived(links.id(what.link));
	}
	assert.strictEqual(d.get(links.id(song.link)), null);
	assert.deepStrictEqual([d.get(links.id(shelf.link)).title, d.get(links.id(shelf.link)).sent], ['Nature', undefined]);
	// It comes from others, and could be anything.
	const one = sent => new Diary({ entries: [{ link: links.format(fileLink(3)), title: 'x', time: 5, sent }] }).list()[0].sent;
	for(const odd of [-1, 0, 1.5, '5', null, true, 1e12, {}]) assert.strictEqual(one(odd), undefined, String(odd));
	assert.strictEqual(one(5), 5);
});

test('devices: what is sent is posted at once, and if it cannot be, it says why', async t => {
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config()), conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] };
	t.after(async () => { pool.close(); await mock.stop(); });
	const film = n => ({ link: fileLink(n), title: `Film ${n}` }), idOf = n => links.id(fileLink(n)), posted = () => mock.count.POST || 0;
	let now = conn;
	const pc = new Keeper({ conn: () => now, quiet: 60000, apart: 60000 }), tv = new Keeper({ conn: () => conn, quiet: 20, apart: 0 });
	t.after(() => Promise.all([pc.close(), tv.close()]));
	await assert.rejects(pc.send(film(1)), e => e.alone === true && /not connected/.test(e.message));
	assert.deepStrictEqual(pc.diary.list(), [], 'nothing stays behind that would be sent much later');
	pc.connect(diary.newLink(['a.b']));
	await pc.sync();
	for(const [other, why] of [[null, /No news server/], [{ read: [pool] }, /newsgroup to post to/]]) {
		now = other;
		await assert.rejects(pc.send(film(1)), e => !e.alone && why.test(e.message));
	}
	assert.deepStrictEqual(pc.diary.list(), []);
	now = conn;
	const before = posted(), begun = Date.now();
	await pc.send(film(1));
	await pc.send(film(2));
	assert.ok(Date.now() - begun < 5000, 'it does not wait as it does after watching');
	assert.strictEqual(posted(), before + 2);
	await tv.meet(links.parseSync(pc.diary.invitation()));
	assert.ok(tv.diary.get(idOf(1)).sent && tv.diary.get(idOf(2)).sent);
	const had = posted();
	tv.arrived(idOf(1));
	tv.arrived(idOf(1));
	for(const end = Date.now() + 5000; Date.now() < end && posted() < had + 1;) await sleep(20);
	await pc.sync();
	assert.deepStrictEqual([pc.diary.get(idOf(1)).sent, !!pc.diary.get(idOf(2)).sent], [undefined, true], 'the others hear that it was opened');
	// An account that may not post: it says so, tries again when somebody asks for it, and does not forget.
	// cubic review 5120623630
	const refused = new dmid.Pool(mock.config()); // never asks again once it was refused
	t.after(() => refused.close());
	now = Object.assign({}, conn, { post: refused, read: [refused] });
	mock.opts.readOnly = true;
	for(let n = 0; n < 2; n++) await assert.rejects(pc.send(film(3)), /posting not allowed/);
	assert.ok(pc.cannotPost && pc.diary.get(idOf(3)).sent);
	mock.opts.readOnly = false;
	now = conn;
	await pc.send(film(3));
	assert.strictEqual(pc.cannotPost, false);
	await tv.sync();
	assert.ok(tv.diary.get(idOf(3)).sent);
	// cubic review 5120623616: disconnected while it is being sent
	const left = new Keeper({ conn: () => conn });
	for(const when of ['before', 'while']) { // cubic review 5120769270
		left.connect(diary.newLink(['a.b']));
		left.conn = when === 'before' ? () => { left.connect(null); return conn; } : () => conn;
		mock.onpost = () => { left.connect(null); };
		await assert.rejects(left.send(film(1)), e => e.alone === true, when);
	}
	// It was posted, and only something else was refused in the meantime. cubic review 5120769281
	mock.onpost = () => { pc.cannotPost = true; };
	await pc.send(film(4));
	mock.onpost = null;
	await tv.sync();
	assert.ok(tv.diary.get(idOf(4)).sent);
	// And nobody is told that it was sent if this could only read.
	const { _sync } = pc;
	pc._sync = function() { this.cannotPost = true; return _sync.call(this); };
	await assert.rejects(pc.send(film(5)), /could not be sent/);
});

test('devices: the keeper writes a file, and posts when somebody has stopped', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-keeper-')), file = path.join(dir, 'sub', 'watched.json');
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config()), conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] };
	t.after(async () => { pool.close(); await mock.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
	const film = n => ({ link: fileLink(n), title: `Film ${n}` }), keeper = new Keeper({ file, conn: () => conn, quiet: 60, apart: 100 });
	const posted = () => mock.count.POST || 0;
	keeper.watched(film(1), 100, 1000, true);
	await sleep(120);
	assert.strictEqual(posted(), 0, 'nobody else is to know yet');
	keeper.connect(diary.newLink(['a.b']));
	await keeper.sync();
	assert.strictEqual(posted(), 1);
	for(let at = 110; at < 200; at += 10) keeper.watched(film(1), at, 1000, false);
	await sleep(150);
	assert.strictEqual(posted(), 1, 'not while somebody watches');
	keeper.watched(film(1), 200, 1000, true);
	keeper.watched(film(1), 210, 1000, false); // goes on at once
	await sleep(150);
	assert.strictEqual(posted(), 1);
	keeper.watched(film(1), 300, 1000, true);
	for(const end = Date.now() + 5000; Date.now() < end && posted() < 2;) await sleep(20);
	assert.strictEqual(posted(), 2);
	keeper.watched(film(2), 300, 1000, true);
	await keeper.close();
	assert.strictEqual(posted(), 3, 'what is left is posted in the end');
	const again = new Keeper({ file });
	assert.strictEqual(JSON.stringify(again.diary), JSON.stringify(keeper.diary));
	if(process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
	assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['watched.json']);
	// CI of PR 129: on a slow disk, what was just being written was not waited for, and the next start knew nothing of it.
	const { mkdir } = fs.promises;
	t.after(() => { fs.promises.mkdir = mkdir; });
	fs.promises.mkdir = async (...args) => { await sleep(300); return mkdir(...args); };
	again.watched(film(4), 300, 1000, true);
	await sleep(600);
	await again.close();
	fs.promises.mkdir = mkdir;
	assert.strictEqual(JSON.stringify(new Keeper({ file }).diary), JSON.stringify(again.diary));
	// cubic review 5057682319: what was not told yet is told in the end, also if somebody still watches. 5057682315: and nobody waits.
	const last = new Keeper({ file, conn: () => conn, quiet: 60000, apart: 0 }), before = posted(), begun = Date.now();
	last.watched(film(6), 300, 1000, true);
	last.watched(film(6), 400, 1000, false);
	assert.strictEqual(last.timer, null);
	const timers = () => process.getActiveResourcesInfo().filter(r => r === 'Timeout').length, had = timers();
	await last.close();
	assert.strictEqual(posted(), before + 1);
	assert.ok(Date.now() - begun < 5000 && timers() <= had, 'nothing is left that would hold the program up');
	const busy = new Keeper({ file, conn: () => conn, quiet: 0, apart: 0 });
	busy.watched(film(7), 300, 1000, true);
	busy.sync().catch(() => {});
	await busy.close();
	assert.strictEqual(posted(), before + 2, 'a note that is under way arrives');
	// cubic review 5058286461: what a page has kept, and the others may not know.
	const brought = new Keeper({ saved: busy.diary.toJSON(), conn: () => conn, quiet: 20, apart: 0 });
	brought.adopt({ entries: [{ link: links.format(fileLink(8)), title: 'Film 8', at: 100, duration: 1000, time: Math.floor(Date.now() / 1000) }] });
	for(const end = Date.now() + 5000; Date.now() < end && posted() < before + 3;) await sleep(20);
	assert.strictEqual(posted(), before + 3);
	await brought.close();
	// 5057883433: looking for news holds no program up, but in the end there is time to tell the others.
	const stuck = new Keeper({ saved: busy.diary.toJSON(), conn: () => conn });
	let go;
	stuck._sync = () => new Promise(resolve => { go = resolve; });
	const none = timers(), looks = stuck.look();
	assert.strictEqual(timers(), none);
	go();
	await looks;
	stuck.untold = true;
	const closes = stuck.close();
	assert.strictEqual(timers(), none + 1);
	go();
	await closes;
	// A file that is damaged is not the end.
	fs.writeFileSync(file, '{');
	const said = [];
	assert.deepStrictEqual(new Keeper({ file, log: m => said.push(m) }).diary.list(), []);
	assert.match(said[0], /Could not read/);
});

test('QR codes: the same as from other programs', () => {
	// Checked with "qrcode" for Python and read with OpenCV: one of each kind, and a link as it is shown.
	const hash = text => crypto.createHash('sha256').update(qr.encode(text).map(row => row.map(Number).join('')).join('\n')).digest('hex').slice(0, 16);
	const text = n => Array.from({ length: n }, (_, i) => String.fromCharCode(33 + (i * 37 + n * 7) % 90)).join('');
	assert.deepStrictEqual([14, 122, 180, 287, 504, 666].map(n => [qr.encode(text(n)).length, hash(text(n))]), [[21, 'e00c244dad754064'], [45, '9b6f4b8a09f33657'], [53, '30b4740468464b55'], [65, 'd403e24e2aed3322'], [85, '0967f588e6468797'], [97, 'c42487476bf302d7']]);
	assert.strictEqual(hash(vectors.note.link), 'd2141958fb0e6de5');
	assert.throws(() => qr.encode('x'.repeat(800)), RangeError);
	// The two ways to draw it, turned back into the code.
	const rows = qr.encode(vectors.note.link), drawn = rows.map(row => row.map(() => false));
	for(const [, x, y, w] of qr.path(rows).matchAll(/M(\d+) (\d+)h(\d+)v1H\1z/g)) for(let i = 0; i < +w; i++) drawn[y - qr.BORDER][x - qr.BORDER + i] = true;
	assert.deepStrictEqual(drawn, rows);
	const lines = qr.terminal(rows).replace(/\x1b\[[\d;]*m/g, '').split('\n');
	rows.forEach((row, y) => row.forEach((on, x) => assert.strictEqual((y % 2 ? '\u2588\u2584' : '\u2588\u2580').includes(lines[(y + qr.BORDER) >> 1][x + qr.BORDER]), on)));
});

test('library: not more people than there is room for', () => { // cubic review 5057682324
	const key = library.createKey().export({ type: 'pkcs8', format: 'der' }).toString('base64url'), one = n => ({ name: `P${n}`, key });
	const text = n => JSON.stringify({ dmidLibrary: 1, title: 'x', key, files: [], people: Array.from({ length: n }, (_, i) => one(i)) });
	assert.strictEqual(curate.parseFile(text(200), 'x.json').people.length, 200);
	assert.throws(() => curate.parseFile(text(201), 'x.json'), /at most 200 people/);
});

test('updates: only what their maker has signed', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-updates-')), mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	t.after(async () => { pool.close(); await mock.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
	const conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] }, libFile = path.join(dir, 'updates.json');
	assert.deepStrictEqual(['DMID-1.10.0-win-x64.exe', 'DMID-1.1.0-mac-arm64.dmg', 'dmid-2.1.apk', 'dmid-tv.wgt', 'film.mp4'].map(updates.inspect),
		[{ for: 'win-x64', version: '1.10.0' }, { for: 'mac-arm64', version: '1.1.0' }, { for: 'android', version: '2.1' }, { for: 'tv' }, {}]);
	assert.ok(updates.compare('1.10', '1.9.5') > 0 && updates.compare('2', '2.0.0') === 0 && updates.compare('1.2.3', '1.2.4') < 0);
	const lib = await curate.create(libFile, { title: 'Updates' });
	for(const [name, version] of [['DMID-1.2.0-win-x64.exe', '1.2.0'], ['DMID-1.10.0-win-x64.exe', '1.10.0'], ['dmid-2.2.apk', '2.2']]) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, name.repeat(500));
		await dmid.upload(Object.assign({ file, cs: 1024, gs: 4, gp: 2 }, conn));
		await curate.release(lib, libFile, { package: file, for: updates.inspect(name).for, version });
	}
	assert.strictEqual(lib.files.length, 2, 'one for each system');
	await curate.save(libFile, lib);
	const { link } = await curate.publish(libFile, conn, {});
	assert.strictEqual(await updates.find(link, [pool], { for: 'win-x64', version: '1.10.0' }), null);
	assert.strictEqual(await updates.find(link, [pool], { for: 'mac-x64', version: '1.0.0' }), null);
	const found = await updates.find(link, [pool], { for: 'win-x64', version: '1.9.9' }), out = path.join(dir, 'new');
	assert.strictEqual(found.version, '1.10.0');
	const got = await updates.get(found, [pool], out);
	assert.strictEqual(fs.readFileSync(got, 'utf8'), 'DMID-1.10.0-win-x64.exe'.repeat(500));
	fs.appendFileSync(got, 'x');
	assert.strictEqual(fs.readFileSync(await updates.get(found, [pool], out), 'utf8').length, 'DMID-1.10.0-win-x64.exe'.length * 500, 'what somebody has changed on the disk is replaced');
	fs.rmSync(got);
	await assert.rejects(updates.get(Object.assign({}, found, { sha256: 'ab'.repeat(32) }), [pool], out), e => e.name === 'UpdateError' && /was deleted/.test(e.message));
	assert.deepStrictEqual(fs.readdirSync(out), []);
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

// cubic review 5065117953: with an older number, nobody who has the newest version would hear of the one after it.
test('only one at a time, also when many find that the one before has crashed (cubic review 6580506001, 5114141722)', async t => {
	const { claim } = require('../lib/dmid/claim'), { unlink } = fs.promises;
	// Some of them are slow to clear away what is left of it, if that is how it is done.
	let n = 0;
	fs.promises.unlink = async f => { if(n++ % 2) await sleep(30); return unlink(f); };
	t.after(() => { fs.promises.unlink = unlink; });
	for(let round = 0; round < 3; round++) {
		const what = `test ${process.pid} ${round}`;
		const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'dmid', 'claim'))}).claim(${JSON.stringify(what)}).then(release => { fs.writeSync(1, String(!!release)); process.kill(process.pid, 'SIGKILL'); })`]);
		assert.strictEqual(String(r.stdout), 'true', String(r.stderr));
		const all = [];
		await Promise.all(Array.from({ length: 200 }, async (_, i) => {
			for(let n = i % 20; n; n--) await new Promise(setImmediate); // not all of them are equally far
			const release = await claim(what);
			if(release) all.push(release);
		}));
		assert.strictEqual(all.length, 1, `${all.length} have it`);
		assert.strictEqual(await claim(what), null);
		await all[0]();
		const next = await claim(what);
		assert.ok(next, 'and then it is free');
		// cubic review 6580592826, 5114219170: macOS may empty ~/Library/Caches at any time.
		if(process.platform === 'darwin') assert.ok(fs.readdirSync(path.join(os.homedir(), 'Library', 'Application Support', 'dmid', 'locks')).length);
		await next();
	}
});

test('the guide publishes the apps with the versions that they have', () => {
	const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), guide = read('docs/dmid/README.md');
	const desktop = JSON.parse(read('desktop/package.json')).version, tv = /<widget [^>]*\sversion="([\d.]+)"/.exec(read('tv/config.xml'))[1], android = /versionName = "([\d.]+)"/.exec(read('android/app/build.gradle.kts'))[1];
	assert.deepStrictEqual([...new Set(guide.match(/DMID-[\d.]+(?=-(win|mac))/g))], [`DMID-${desktop}`]);
	assert.deepStrictEqual([...new Set(guide.match(/dmid-[\d.]+(?=\.apk)/g))], [`dmid-${android}`]);
	assert.deepStrictEqual(/`dmid-tv\.wgt`, add `--version ([\d.]+)`/.exec(guide)[1], tv);
});
