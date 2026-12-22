"use strict";

// DMID building blocks: link, layout, encryption, yEnc, repair code, settings.
// Run: node test/dmid-unit.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { link: links, Layout, Sealer, config, media } = require('../lib/dmid');
const yenc = require('../lib/dmid/yenc');
const parity = require('../lib/dmid/parity');
const article = require('../lib/dmid/article');
const { parseRange } = require('../lib/dmid/server');
const vectors = require('./fixtures/dmid-vectors.json');

const posting = { from: 'a <a@example.com>', groups: ['alt.binaries.test'] };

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
			const g = Math.floor(v.index / link.gp), k = l.groupCount(g), b = l.blockLength(g);
			const data = Buffer.alloc(k * b);
			file.copy(data, 0, l.groupFirst(g) * link.cs, (l.groupFirst(g) + k) * link.cs);
			plain = parity.encode(data, k, link.gs, link.gp, b).subarray((v.index % link.gp) * b, (v.index % link.gp + 1) * b);
		}
		const hash = b => crypto.createHash('sha256').update(b).digest('hex');
		assert.strictEqual(hash(plain), v.plainSha256, `${v.type}${v.index} content`);
		assert.strictEqual(hash(s.seal(v.type, v.index, plain)), v.sealedSha256, `${v.type}${v.index} encrypted`);
	}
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
	const sealed = s.seal('d', 7, plain);
	assert.ok(s.open('d', 7, sealed).equals(plain));
	assert.strictEqual(s.open('d', 8, sealed), null);
	assert.strictEqual(s.open('p', 7, sealed), null);
	const flipped = Buffer.from(sealed);
	flipped[2000] ^= 1;
	assert.strictEqual(s.open('d', 7, flipped), null);
	assert.strictEqual(s.open('d', 7, sealed.subarray(0, 20)), null);
	assert.strictEqual(new Sealer(Object.assign({}, link, { xl: 1e6 + 1 })).open('d', 7, sealed), null);
	// Same content gives the same article; other content another nonce.
	assert.ok(s.seal('d', 7, plain).equals(sealed));
	const other = Buffer.from(plain);
	other[0] ^= 1;
	assert.ok(!s.seal('d', 7, other).subarray(0, 12).equals(sealed.subarray(0, 12)));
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
		const wire = yenc.encode(data, 'x');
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

test('repair code: any gp losses are rebuilt, native and JavaScript agree', () => {
	const bs = 4096;
	const modes = [];
	for(const js of ['0', '1']) {
		process.env.DMID_FORCE_JS = js;
		parity._reset();
		modes.push(parity.usingNative());
		const seed = crypto.createHash('shake256', { outputLength: 12 * bs }).update('dmid').digest();
		for(const [k, gs, gp] of [[1, 6, 2], [6, 6, 3], [5, 12, 4], [12, 12, 1], [3, 3, 8]]) {
			const data = seed.subarray(0, k * bs);
			const rep = parity.encode(data, k, gs, gp, bs);
			const want = JSON.stringify([k, gs, gp]);
			const sum = crypto.createHash('sha256').update(rep).digest('hex');
			assert.strictEqual(sum, (parityHashes[want] = parityHashes[want] || sum), 'same bytes in both modes');
			for(let trial = 0; trial < 12; trial++) {
				const lose = 1 + trial % Math.min(k, gp);
				const pick = (n, m) => new Set(Array.from({ length: n }, (_, i) => i).sort(() => Math.random() - 0.5).slice(0, m));
				const lost = pick(k, lose), rows = pick(gp, lose);
				const blocks = Array.from({ length: k }, (_, j) => lost.has(j) ? null : data.subarray(j * bs, (j + 1) * bs));
				const got = parity.reconstruct(blocks, new Map(Array.from(rows, r => [r, rep.subarray(r * bs, (r + 1) * bs)])), gs, bs);
				assert.strictEqual(got.size, lose);
				for(const [j, b] of got) assert.ok(b.equals(data.subarray(j * bs, (j + 1) * bs)));
			}
			assert.throws(() => parity.reconstruct(Array(k).fill(null), new Map(), gs, bs), /not enough/);
		}
	}
	assert.strictEqual(modes[1], false);
	if(!modes[0]) console.log('# native addon not available: only the JavaScript code was tested');
	delete process.env.DMID_FORCE_JS;
	parity._reset();
});
const parityHashes = {};

test('repair code: same bytes as the PAR3 engine', t => {
	let native;
	try { native = require('../build/Release/parpar_gf64.node'); } catch(e) { /* not built */ }
	if(!native || !native.compute_recovery) return t.skip('native addon not available');
	const k = 10, gp = 3, bs = 8192, data = crypto.randomBytes(k * bs);
	const out = Buffer.alloc(gp * bs);
	native.compute_recovery(data, out, k, gp, bs, 0, k, 0);
	assert.ok(parity.encode(data, k, k, gp, bs).equals(out));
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
