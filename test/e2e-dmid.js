"use strict";

// DMID end to end against a mock news server that misbehaves: posting, resuming,
// checking, healing, repair during playback, the web server and the CLI.
// Run: node test/e2e-dmid.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { execFile, spawn, spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const dmid = require('../lib/dmid');
const article = require('../lib/dmid/article');
const { MockNntp } = require('./support/mock-nntp');
const { fakeFfmpeg } = require('./support/fake-ffmpeg');

const CS = 4096, GS = 8, GP = 3;
const posting = { from: 'test <test@example.com>', groups: ['alt.binaries.test'] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-e2e-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

let names = 0;
function makeFile(size, ext) {
	const file = path.join(dir, `f${++names}${ext || '.bin'}`);
	const data = crypto.randomBytes(size);
	fs.writeFileSync(file, data);
	return { file, data };
}

// Runs fn with a mock server; everything opened through `track` is closed after.
async function withServer(opts, fn) {
	const mock = await new MockNntp(opts).start();
	const open = [];
	const pool = (extra, o) => {
		const p = new dmid.Pool(mock.config(Object.assign({ user: (opts || {}).user, pass: (opts || {}).pass }, extra)), Object.assign({ timeout: 2000 }, o));
		open.push(p);
		return p;
	};
	try {
		await fn(mock, pool);
	} finally {
		open.forEach(p => p.close());
		await mock.stop();
	}
}
function up(pool, file, extra) {
	return dmid.upload(Object.assign({ file, post: pool, read: [pool], posting, cs: CS, gs: GS, gp: GP, retryDelay: 5, verifyDelays: [5, 10] }, extra));
}
async function readAll(reader, start, end, opts) {
	const parts = [];
	for await(const b of reader.stream(start === undefined ? 0 : start, end === undefined ? reader.link.xl - 1 : end, opts)) parts.push(b);
	return Buffer.concat(parts);
}
// A port that nothing listens on.
async function closedPort() {
	const s = net.createServer().listen(0, '127.0.0.1');
	await new Promise(r => s.on('listening', r));
	const { port } = s.address();
	await new Promise(r => s.close(r));
	return port;
}
// Deletes an article from the mock, under every attempt number.
function lose(mock, link, type, ...indexes) {
	const s = new dmid.Sealer(link);
	for(const i of indexes) for(let a = 0; a < 5; a++) mock.articles.delete(s.messageId(type, i, a));
}
// Puts an article there, as anyone can who has the link. raw: without encryption
function put(mock, link, type, index, attempt, content, raw) {
	const s = new dmid.Sealer(link), id = s.messageId(type, index, attempt), whole = article.build(s, type, index, attempt, Buffer.from(content), posting);
	mock.articles.set(id, { head: 'From: someone else', body: raw ? Buffer.from(content) : whole.subarray(whole.indexOf('\r\n\r\n') + 4) });
	mock.history.add(id);
}

// ------------------------------------------------------------------ client

test('client: a rejected login names the usual mistakes, but shows nothing of the login', () => withServer({ user: 'viewer', pass: 'Secr3t' }, async (mock, pool) => {
	const reason = async (user, pass) => {
		const e = await pool({ user, pass }).stat('<a@b>').then(() => assert.fail('logged in'), e => e);
		assert.strictEqual(e.kind, 'auth');
		// Whatever was tried, too (cubic review 6474209636).
		for(const secret of ['viewer', 'Secr3t', user, pass].filter(Boolean)) assert.ok(!e.message.includes(secret), e.message);
		return e.message.split('password. ')[1] || '';
	};
	assert.match(await reason('viewer', 'Secr3t '), /^The password has a stray space or invisible character/);
	assert.match(await reason('\u200bviewer', 'Secr3t'), /^The user name has a stray space or invisible character/);
	assert.match(await reason('viewer', '"Secr3t"'), /^The password has quotes around it/);
	assert.match(await reason('DMID_USER=viewer', 'Secr3t'), /^The user name starts with "DMID_USER="/);
	assert.match(await reason('viewer@example.com', 'Secr3t'), /^The user name is an email address/);
	assert.match(await reason('viewer', ''), /^There is no password/);
	assert.strictEqual(await reason('viewer', 'other'), '');
}));
// A check of a library asks which lists there are and fetches those, all mixed up. An article
// had to wait until a connection was nearly done with its questions, and so had all behind it.
test('client: quick questions and articles do not hold each other up', () => withServer({ latency: 100 }, async (mock, pool) => {
	const p = pool({ connections: 2 }), body = Buffer.from('hi\r\n');
	for(let i = 0; i < 20; i++) mock.articles.set(`<a${i}@x>`, { body });
	await Promise.all([p.stat('<x@x>'), p.stat('<y@x>')]); // both connections are there
	const from = performance.now(), all = [];
	for(let i = 0; i < 20; i++) {
		for(let n = 0; n < 20; n++) all.push(p.stat(`<a${n}@x>`));
		all.push(p.body(`<a${i}@x>`));
	}
	const got = await Promise.all(all), rounds = (performance.now() - from) / 100;
	assert.strictEqual(got.filter(r => r === true).length, 400);
	assert.strictEqual(got.filter(r => Buffer.isBuffer(r) && r.equals(body)).length, 20);
	console.log(`# ${rounds.toFixed(1)} round trips`);
	assert.ok(rounds < 7, `it took ${rounds.toFixed(1)} round trips, and 4 would do`);
}));

test('client: pipelined requests keep their order, missing articles are null', () => withServer({ latency: 5 }, async (mock, pool) => {
	const bodies = [];
	for(let i = 0; i < 40; i++) {
		if(i % 7 === 3) continue;
		bodies[i] = Buffer.from(i % 5 ? `line ${i}\r\n..dots\r\n` : '');
		mock.articles.set(`<${i}@x>`, { body: bodies[i] });
	}
	const p = pool({ connections: 3 });
	const got = await Promise.all(Array.from({ length: 40 }, (_, i) => p.body(`<${i}@x>`)));
	got.forEach((b, i) => i % 7 === 3 ? assert.strictEqual(b, null) : assert.ok(b.equals(bodies[i]), `article ${i}`));
	assert.ok(mock.count.peak <= 3);
}));

test('client: an article can be read where it arrives, without a copy', () => withServer({}, async (mock, pool) => {
	mock.articles.set('<a@x>', { body: Buffer.from('hello\r\n') });
	mock.articles.set('<b@x>', { body: Buffer.from('there\r\n') });
	const p = pool({ connections: 1 }), use = body => body.toString();
	assert.deepStrictEqual(await Promise.all(['<a@x>', '<b@x>', '<c@x>', '<a@x>'].map(id => p.body(id, { use }))), ['hello\r\n', 'there\r\n', null, 'hello\r\n']);
	const kept = await p.body('<a@x>');
	await p.body('<b@x>');
	assert.strictEqual(kept.toString(), 'hello\r\n', 'without a function, it is a copy');
	await assert.rejects(p.body('<a@x>', { use() { throw new Error('a mistake'); } }), /a mistake/);
	assert.strictEqual(await p.body('<b@x>', { use }), 'there\r\n', 'and it goes on');
}));
test('client: a wrong password fails once, for everyone, without hammering the server', () => withServer({ user: 'u', pass: 'right' }, async (mock, pool) => {
	const p = pool({ pass: 'wrong', connections: 4 });
	const r = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => p.stat(`<${i}@x>`)));
	r.forEach(x => assert.strictEqual(x.reason.kind, 'auth'));
	await assert.rejects(p.stat('<z@x>'), /wrong user name or password/);
	assert.ok(mock.count.connections <= 4);
}));

test('client: works within the connection limit the server imposes', () => withServer({ maxConnections: 2, latency: 2, user: 'u', pass: 'p' }, async (mock, pool) => {
	mock.articles.set('<a@x>', { body: Buffer.from('hi\r\n') });
	const p = pool({ connections: 8 });
	const r = await Promise.all(Array.from({ length: 60 }, () => p.body('<a@x>')));
	r.forEach(b => assert.strictEqual(b.toString(), 'hi\r\n'));
	assert.ok(mock.count.refused > 0 && mock.count.peak <= 2);
}));

test('client: recovers from dropped connections and silent servers', () => withServer({}, async (mock, pool) => {
	mock.articles.set('<a@x>', { body: Buffer.from('hi\r\n') });
	let n = 0;
	mock.onbody = () => ++n === 2 ? 'drop' : n === 5 ? 'hang' : null;
	const p = pool({ connections: 2 }, { timeout: 150 });
	const r = await Promise.all(Array.from({ length: 12 }, () => p.body('<a@x>')));
	assert.ok(r.every(b => b.length === 4));
	// Idle connections are closed after the timeout and reopened on demand.
	await sleep(300);
	assert.strictEqual(mock.sockets.size, 0);
	assert.strictEqual((await p.body('<a@x>')).length, 4);
}));

test('client: gives up on a server that is not there or is not NNTP', async () => {
	const closed = net.createServer().listen(0, '127.0.0.1');
	await new Promise(r => closed.on('listening', r));
	const port = closed.address().port;
	closed.close();
	const base = { host: '127.0.0.1', port, tls: false, connections: 2 };
	const p = new dmid.Pool(base, { maxConnectFailures: 2 });
	await assert.rejects(p.stat('<a@x>'), e => e.kind === 'network' && e.message === 'Cannot reach 127.0.0.1. Check the port and the internet connection (ECONNREFUSED)');
	p.close();
	await assert.rejects(p.stat('<a@x>'), /closed/);
	// Encrypted, on the port that is not for that.
	const plain = await new MockNntp().start(), wrong = new dmid.Pool(Object.assign(plain.config(), { tls: true }), { maxConnectFailures: 1 });
	await assert.rejects(wrong.stat('<a@x>'), e => e.kind === 'network' && e.message.startsWith(`No encrypted connection to 127.0.0.1 is possible on port ${plain.port}. Check the port`));
	wrong.close();
	await plain.stop();
	// Either there is no such name, or nobody could be asked for it, which says nothing about the name. Review 6490821420.
	const dns = require('dns'), lookup = dns.lookup;
	for(const [code, words] of [['ENOTFOUND', 'Cannot find news.example.com. Check its name and the internet connection'], ['EAI_AGAIN', 'Cannot look up news.example.com at the moment. Check the internet connection']]) {
		dns.lookup = (host, options, done) => process.nextTick(done, Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code }));
		const nowhere = new dmid.Pool(Object.assign({}, base, { host: 'news.example.com' }), { maxConnectFailures: 1 });
		try {
			await assert.rejects(nowhere.stat('<a@x>'), e => e.kind === 'network' && e.message === `${words} (${code})`);
		} finally { dns.lookup = lookup; }
		nowhere.close();
	}

	const web = net.createServer(s => { s.on('error', () => {}); s.write('HTTP/1.1 400 Bad Request\r\n\r\n'); }).listen(0, '127.0.0.1');
	await new Promise(r => web.on('listening', r));
	const q = new dmid.Pool(Object.assign({}, base, { port: web.address().port }), { maxConnectFailures: 1 });
	await assert.rejects(q.stat('<a@x>'), /not NNTP/);
	q.close();
	web.close();
});

test('client: several connections failing together do not retry without pause', async () => {
	let attempts = 0;
	const rude = net.createServer(s => { attempts++; s.on('error', () => {}); s.destroy(); }).listen(0, '127.0.0.1');
	await new Promise(r => rude.on('listening', r));
	const p = new dmid.Pool({ host: '127.0.0.1', port: rude.address().port, tls: false, connections: 4 }, { maxConnectFailures: 2 });
	const all = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => p.stat(`<${i}@x>`)));
	assert.ok(all.every(r => r.reason && r.reason.kind === 'network'));
	assert.ok(attempts <= 5, `${attempts} connections`);
	// Once given up on, it fails at once for a while.
	const t = Date.now();
	await assert.rejects(p.stat('<a@x>'));
	assert.ok(Date.now() - t < 100);
	p.close();
	rude.close();
});

test('client: patience is for outages, not for settings that never worked', async () => {
	const p = new dmid.Pool({ host: '127.0.0.1', port: await closedPort(), tls: false, connections: 1 }, { maxConnectFailures: 45 });
	const t = Date.now();
	await assert.rejects(p.stat('<a@x>'), /ECONNREFUSED/);
	assert.ok(Date.now() - t < 8000);
	p.close();
});

test('client: an endless article does not use endless memory', () => withServer({}, async (mock, pool) => {
	mock.articles.set('<a@x>', { body: Buffer.alloc(3e6, 65) });
	const p = pool({ connections: 1 }, { maxBody: 1e6 });
	// It counts as damaged, and harms nothing that is asked for at the same time. Review 6489758999 P2.
	mock.articles.set('<c@x>', { body: Buffer.from('hello\r\n') });
	assert.deepStrictEqual((await Promise.all(['<c@x>', '<a@x>', '<c@x>', '<a@x>', '<c@x>'].map(id => p.body(id)))).map(b => b.length), [7, 0, 7, 0, 7]);
	assert.ok(mock.count.BODY <= 12, `${mock.count.BODY}`);
	// cubic review 6468576300: the limits also hold when everything arrives at once.
	mock.articles.set('<b@x>', { body: Buffer.alloc(3000, 65) });
	assert.strictEqual((await pool({}, { maxBody: 1000, maxTries: 1 }).body('<b@x>')).length, 0);
	mock.onbody = () => '430 ' + 'x'.repeat(20000);
	await assert.rejects(pool({}, { maxTries: 1 }).body('<a@x>'), /overlong/);
}));

test('client: closing also ends connections that are still being opened', async () => {
	// cubic review 6468576300 P2
	const sockets = [];
	const silent = net.createServer(s => { s.on('error', () => {}); sockets.push(s); }).listen(0, '127.0.0.1');
	await new Promise(r => silent.on('listening', r));
	const p = new dmid.Pool({ host: '127.0.0.1', port: silent.address().port, tls: false, connections: 1 }, { timeout: 60000 });
	const job = assert.rejects(p.stat('<a@x>'), /closed/);
	for(let i = 0; !sockets.length && i < 400; i++) await sleep(5);
	assert.strictEqual(sockets.length, 1);
	const ended = new Promise(r => sockets[0].on('close', r));
	sockets[0].resume();
	p.close();
	await job;
	await Promise.race([ended, sleep(2000, null, { ref: false }).then(() => { throw new Error('the connection stayed open'); })]);
	silent.close();
});

test('upload: nothing is still being posted after an error', async () => {
	// cubic review 6468576300 P2
	const { forEachLimit } = require('../lib/dmid/poster');
	let running = 0;
	const items = async function*() { yield 1; yield 2; throw new Error('cannot read the file'); };
	await assert.rejects(forEachLimit(items(), 5, async () => { running++; await sleep(30); running--; }), /cannot read/);
	assert.strictEqual(running, 0);
});

test('client: cancelling drops requests that were not sent yet', () => withServer({ latency: 20 }, async (mock, pool) => {
	const p = pool({ connections: 1 });
	const ctl = new AbortController();
	const all = Array.from({ length: 30 }, (_, i) => p.body(`<${i}@x>`, { signal: ctl.signal }));
	const settled = Promise.allSettled(all);
	await sleep(50);
	ctl.abort();
	const r = await settled;
	assert.ok(r.filter(x => x.status === 'rejected').length >= 20);
	assert.ok(mock.count.BODY < 10);

	// Nor is one repeated that failed after that. Review 6472128926.
	const late = new AbortController(), before = mock.count.BODY;
	mock.onbody = () => { late.abort(); return 'drop'; };
	await assert.rejects(p.body('<late@x>', { signal: late.signal }), e => e.kind === 'network');
	await sleep(700);
	assert.strictEqual(mock.count.BODY, before + 1);
	mock.onbody = null;
}));

// cubic review 6471810380 P2
test('upload: stopping it takes effect at once, and it can go on later', () => withServer({ latency: 20 }, async (mock, pool) => {
	const { file, data } = makeFile(CS * 60), ctl = new AbortController();
	mock.onpost = () => { if(mock.articles.size === 5) ctl.abort(new Error('enough')); };
	await assert.rejects(up(pool({ connections: 1 }), file, { signal: ctl.signal }), /enough/);
	assert.ok(mock.articles.size <= 7, `${mock.articles.size} articles were posted`);
	mock.onpost = null;

	// While it waits for an article to appear, which can take minutes.
	const late = new AbortController();
	let hidden = null;
	mock.onpost = () => { hidden = hidden || setTimeout(() => late.abort(new Error('enough')), 1500); };
	const before = Date.now(), p = pool(), blind = Object.assign(Object.create(p), { stat: async () => false });
	await assert.rejects(up(p, file, { read: [blind], signal: late.signal, verifyDelays: [60000] }), /enough/);
	assert.ok(Date.now() - before < 10000);
	assert.ok(!fs.existsSync(file + '.dmid'), 'no link yet');
	const total = mock.articles.size;
	mock.onpost = null;
	const r = await up(pool(), file);
	assert.strictEqual(mock.articles.size, total, 'nothing is posted twice');
	assert.ok((await readAll(new dmid.Reader(r.link, [pool()]))).equals(data));
}));

// Reviews 6487083503 (as the ones after it) and what came up while fixing them.
test('client: with fewer connections allowed, the surplus ends although more is waiting', () => withServer({ latency: 10 }, async (mock, pool) => {
	const p = pool({ connections: 4 }), all = Array.from({ length: 120 }, (_, i) => p.body(`<${i}@a>`));
	const open = () => mock.sockets.size;
	const until = async ok => { for(const end = Date.now() + 5000; !ok() && Date.now() < end;) await sleep(2); };
	await until(() => mock.count.BODY >= 30);
	assert.ok(mock.count.BODY >= 30 && open() === 4, `${mock.count.BODY} requests on ${open()} connections`);
	p.resize(1);
	await until(() => open() === 1);
	assert.ok(open() === 1 && p.waiting > 20, `${open()} connections are open while ${p.waiting} requests wait`);
	p.resize(3);
	await Promise.all(all);
	assert.ok(mock.count.peak <= 4);
}));

test('client: a connection that is closing still counts, until the server has seen it end', () => withServer({ latency: 40 }, async (mock, pool) => {
	const p = pool({ connections: 4 });
	await Promise.all(Array.from({ length: 12 }, (_, i) => p.stat(`<${i}@a>`)).concat(Array.from({ length: 12 }, (_, i) => p.body(`<${i}@a>`))));
	assert.strictEqual(mock.sockets.size, 4);
	p.resize(1);
	p.resize(4);
	await Promise.all(Array.from({ length: 12 }, (_, i) => p.body(`<${i}@b>`)));
	assert.strictEqual(mock.count.peak, 4);
	assert.strictEqual(mock.sockets.size, 4, 'all of them are used again');
}));

test('reading: how urgent it is counts for everything that it needs, also for re-posts', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 8), p = pool(), { link } = await up(p, file);
	lose(mock, link, 'd', 2);
	for(const priority of [0, 2, 3]) {
		const asked = [], own = Object.assign(Object.create(p), { body: (id, opts) => { asked.push(opts.priority); return p.body(id, opts); } });
		assert.ok((await readAll(new dmid.Reader(link, [own]), undefined, undefined, { priority })).equals(data));
		assert.ok(asked.length > 12, 'it looked for re-posts, and read what was needed to repair');
		assert.ok(asked.every(n => n >= priority && n <= priority + 1), `${priority}: ${asked}`);
	}
}));

test('download: never replaces a file that got the same name in the last moment', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 3), p = pool(), { link } = await up(p, file), real = Object.assign({}, fs.promises);
	const out = path.join(dir, `saved${++names}.bin`), part = dmid.partFile(link, out);
	const before = work => (...a) => { if(a[1] === out) fs.writeFileSync(out, 'something else'); return work(...a); };
	try {
		for(const names of [true, false]) { // whether files can have two names there
			const link2 = names ? real.link : async () => { throw Object.assign(new Error('not here'), { code: 'ENOTSUP' }); };
			fs.promises.link = names ? before(link2) : link2;
			fs.promises.rename = before(real.rename);
			fs.promises.open = (f, ...more) => { if(f === out) fs.writeFileSync(out, 'something else'); return real.open(f, ...more); };
			await assert.rejects(dmid.download(link, [p], out), /already exists/);
			assert.strictEqual(fs.readFileSync(out, 'utf8'), 'something else');
			assert.ok(fs.readFileSync(part).equals(data), 'nothing is lost');
			fs.rmSync(out);
			Object.assign(fs.promises, { link: link2, open: real.open, rename: real.rename });
			const { resumed } = await dmid.download(link, [p], out);
			assert.strictEqual(resumed, data.length);
			assert.ok(fs.readFileSync(out).equals(data) && !fs.existsSync(part));
			fs.renameSync(out, part);
		}
	} finally { Object.assign(fs.promises, { link: real.link, rename: real.rename, open: real.open }); }
}));

test('download: what is left of a part that broke off does not count as used space', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 4), p = pool(), { link } = await up(p, file), { statfs } = fs.promises;
	const out = path.join(dir, `saved${++names}.bin`), part = dmid.partFile(link, out);
	fs.writeFileSync(part, Buffer.concat([data.subarray(0, CS * 2 + 1000)]));
	// A disk that this file fits on exactly.
	fs.promises.statfs = async () => ({ blocks: data.length, bsize: 1, bavail: data.length - fs.statSync(part).size });
	try {
		assert.strictEqual((await dmid.download(link, [p], out)).resumed, CS * 2);
		assert.ok(fs.readFileSync(out).equals(data));
	} finally { fs.promises.statfs = statfs; }
}));

test('client: TLS connects only to a server with a trusted certificate', async t => {
	const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
	const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2',
		'-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { env: Object.assign({ MSYS_NO_PATHCONV: '1' }, process.env) });
	if(made.status !== 0) return t.skip('openssl is not available');
	const pem = fs.readFileSync(cert, 'utf8');
	await withServer({ tls: { key: fs.readFileSync(key), cert: pem } }, async (mock, pool) => {
		mock.articles.set('<a@x>', { body: Buffer.from('hi\r\n') });
		assert.strictEqual((await pool({ tls: true, ca: pem }).body('<a@x>')).length, 4);
		await assert.rejects(pool({ tls: true }, { maxConnectFailures: 1 }).body('<a@x>'), /certificate/);

		// Reading a long list of certificates again for every connection would keep a TV busy for seconds.
		const { createSecureContext } = tls;
		let reads = 0;
		tls.createSecureContext = (...given) => { reads++; return createSecureContext(...given); };
		try {
			const before = mock.count.connections, many = pool({ tls: true, ca: pem, connections: 4 });
			mock.opts.latency = 100;
			await Promise.all([1, 2, 3, 4].map(() => many.body('<a@x>')));
			assert.deepStrictEqual([mock.count.connections - before, reads], [4, 1]);
		} finally {
			tls.createSecureContext = createSecureContext;
			mock.opts.latency = 0;
		}

		// Every connection works at first, and is garbled later. Then the port is not to blame. Review 6490821420.
		const lines = new Set();
		const between = net.createServer(client => {
			const line = { bad: false }, server = net.connect(mock.port, '127.0.0.1');
			lines.add(line);
			for(const s of [client, server]) s.on('error', () => {}).on('close', () => { client.destroy(); server.destroy(); });
			client.pipe(server);
			server.on('data', d => client.write(line.bad ? Buffer.alloc(d.length, 'x') : d));
		}).listen(0, '127.0.0.1');
		try { // else a failure would keep this process going: review 6492710611
			await new Promise(r => between.on('listening', r));
			mock.onbody = () => { for(const line of lines) line.bad = true; };
			const p = pool({ tls: true, ca: pem, port: between.address().port });
			await assert.rejects(p.body('<a@x>'), e => e.kind === 'network' && /^The connection to 127\.0\.0\.1 broke off \(\w+\)$/.test(e.message));
			assert.ok(lines.size > 1, 'it was tried again');
		} finally { between.close(); }
	});
});

// ------------------------------------------------------------------ upload

test('upload: files of every awkward size come back identical', () => withServer({}, async (mock, pool) => {
	const p = pool();
	for(const size of [1, 7, CS - 1, CS, CS + 1, CS * GS, CS * GS + 1, CS * GS * 3 + 1234]) {
		const { file, data } = makeFile(size);
		const r = await up(p, file);
		assert.strictEqual(fs.readFileSync(r.linkFile, 'utf8').trim(), r.text);
		assert.ok(!fs.existsSync(file + '.dmid-upload'));
		const link = dmid.link.parse(r.text);
		assert.strictEqual(link.dn, path.basename(file));
		assert.ok((await readAll(new dmid.Reader(link, [p]))).equals(data), `size ${size}`);
		const s = await dmid.survey(link, [p]);
		assert.deepStrictEqual([s.missing.length, s.damaged.length, s.lost.length], [0, 0, 0]);
	}
}));

test('upload: survives dropped connections, refusals and vanishing articles', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 40);
	const seen = new Map();
	mock.onpost = id => {
		const n = (seen.get(id) || 0) + 1;
		seen.set(id, n);
		const kind = seen.size % 10;
		if(n === 1) return { 1: 'drop-after', 3: 'drop-before', 5: 'refuse', 7: 'swallow' }[kind];
	};
	const p = pool({}, { maxConnectFailures: 20 });
	const r = await up(p, file);
	assert.ok(r.stats.reposted > 0);
	const reader = new dmid.Reader(r.link, [p]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 0, 'everything was re-posted, nothing left for repair');
}));

// Review 6487791504 P1
test('upload: what someone else has put in the place of an article is not taken for it', () => withServer({}, async (mock, pool) => {
	const link = dmid.link.create({ xl: CS * 2, cs: CS, gs: 2, gp: 1 }), p = pool({}, { maxBody: CS * 10 }), data = crypto.randomBytes(CS);
	const placer = new dmid.Placer(link, { post: p, read: [p], posting, retryDelay: 5, verifyDelays: [5] });
	put(mock, link, 'd', 0, 0, crypto.randomBytes(CS));
	put(mock, link, 'd', 0, 1, 'nonsense\r\n', true);
	put(mock, link, 'd', 0, 2, 'x'.repeat(CS * 20), true); // Review 6489758999 P2
	assert.strictEqual(await placer.place('d', 0, data, 0), 3);
	const { size } = mock.articles;
	assert.strictEqual(await placer.place('d', 0, data, 3), 3, 'but this is ours');
	let cut = false;
	mock.onpost = () => cut ? undefined : (cut = true, 'drop-after');
	assert.strictEqual(await placer.place('d', 1, data, 0), 0, 'and so is what arrived before the connection broke');
	assert.strictEqual(mock.articles.size, size + 1);
}));

test('upload: an article is never stored twice after an uncertain disconnect', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 4);
	const dropped = new Set();
	mock.onpost = id => { if(!dropped.has(id)) { dropped.add(id); return 'drop-after'; } };
	const r = await up(pool({}, { maxConnectFailures: 20 }), file);
	assert.strictEqual(mock.articles.size, r.articles);
}));

test('upload: resumes where it stopped, with the same link', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 60);
	let live = true;
	mock.onpost = (id, n) => { if(live && n > 40) { mock.opts.readOnly = true; mock.disconnectAll(); return 'drop-before'; } };
	await assert.rejects(up(pool(), file), /does not allow this account to post/);
	const journal = file + '.dmid-upload';
	if(process.platform !== 'win32') assert.strictEqual(fs.statSync(journal).mode & 0o777, 0o600);
	const before = JSON.parse(fs.readFileSync(journal, 'utf8').split('\n')[0]).link;
	const stored = mock.articles.size;
	assert.ok(stored > 0);
	// A crash can cut the journal in the middle of a line.
	fs.appendFileSync(journal, 'd 1');
	live = false;
	mock.opts.readOnly = false;
	mock.count.POST = 0;
	const r = await up(pool(), file);
	assert.strictEqual(r.text, before);
	assert.ok(mock.count.POST <= r.articles - stored + 8, `posted ${mock.count.POST}, stored before ${stored}`);
	assert.ok((await readAll(new dmid.Reader(r.link, [pool()]))).equals(data));
	assert.strictEqual(mock.articles.size, r.articles);
}));

test('upload: goes on after the power went out in the first moment', () => withServer({}, async (mock, pool) => {
	for(const left of ['', '{"dmid":1,"li', '{"dmid":1,"link":"magnet:?xt=urn:dm', '\0'.repeat(300)]) {
		const { file, data } = makeFile(CS * 2), p = pool();
		fs.writeFileSync(file + '.dmid-upload', left);
		const { link } = await up(p, file);
		assert.ok((await readAll(new dmid.Reader(link, [p]))).equals(data));
	}
	// What is something else, or holds a link, is not touched.
	for(const other of ['notes about the reef', '{"dmid":2}\n', '{"dmid":1,"link":3}\n']) {
		const { file } = makeFile(CS * 2);
		fs.writeFileSync(file + '.dmid-upload', other);
		await assert.rejects(up(pool(), file), /is not a DMID upload journal/);
		assert.strictEqual(fs.readFileSync(file + '.dmid-upload', 'utf8'), other);
	}
}));

test('upload: the link is told before anything is posted, and its file is there as a whole or not at all', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 2), seen = [], { open } = fs.promises;
	const onlink = async text => { seen.push(text, mock.count.POST); await sleep(20); seen.push(mock.count.POST); };
	// The power goes out while the link file is being written.
	fs.promises.open = async (f, ...more) => {
		const fd = await open(f, ...more);
		if(f.startsWith(file + '.dmid') && !f.includes('.dmid-upload')) fd.sync = async () => { throw new Error('no power'); };
		return fd;
	};
	try { await assert.rejects(up(pool(), file, { onlink }), /no power/); } finally { fs.promises.open = open; }
	assert.ok(!fs.existsSync(file + '.dmid'));
	const { text } = await up(pool(), file, { onlink });
	assert.deepStrictEqual(seen, [text, 0, 0, text, mock.count.POST, mock.count.POST]);
	assert.strictEqual(fs.readFileSync(file + '.dmid', 'utf8'), text + '\n');
	assert.deepStrictEqual(fs.readdirSync(dir).filter(n => n.startsWith(path.basename(file) + '.')), [path.basename(file) + '.dmid']);
}));

test('upload: articles that vanished are posted again several at a time', () => withServer({ latency: 5 }, async (mock, pool) => {
	const { file, data } = makeFile(CS * 40), p = pool(), post = p.post.bind(p);
	let first = 0, now = 0, most = 0;
	mock.onpost = () => ++first <= 55 && 'swallow'; // all 40 and their 15 repair articles
	p.post = async (...a) => {
		most = first >= 55 ? Math.max(most, ++now) : 0;
		try { return await post(...a); } finally { if(now) now--; }
	};
	const { link } = await up(p, file);
	assert.ok(most > 3, `${most} at a time`);
	assert.ok((await readAll(new dmid.Reader(link, [p]))).equals(data));
}));

test('upload: refuses to mix two versions of a file', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 20);
	mock.onpost = (id, n) => { if(n > 5) { mock.opts.readOnly = true; return 'drop-before'; } };
	await assert.rejects(up(pool(), file));
	mock.onpost = null;
	mock.opts.readOnly = false;
	fs.writeFileSync(file, crypto.randomBytes(CS * 20));
	fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
	await assert.rejects(up(pool(), file), /changed since/);
	const r = await up(pool(), file, { restart: true });
	assert.ok((await readAll(new dmid.Reader(r.link, [pool()]))).equals(fs.readFileSync(file)));
	await assert.rejects(up(pool(), file), /already exists/);

	const other = makeFile(CS * 20);
	mock.onpost = (id, n) => { fs.utimesSync(other.file, new Date(), new Date(Date.now() + 9000)); };
	await assert.rejects(up(pool(), other.file), /changed while/);
	assert.ok(!fs.existsSync(other.file + '.dmid'));
}));

test('upload: stops early when the server cannot work', () => withServer({}, async (mock, pool) => {
	mock.rewriteId = id => id.replace('@', '-changed@');
	await assert.rejects(up(pool(), makeFile(CS * 20).file), /replaced the Message-ID/);
	mock.rewriteId = null;
	mock.onpost = () => 'refuse';
	await assert.rejects(up(pool(), makeFile(CS * 20).file), /refused article .*441 posting failed/);
	fs.writeFileSync(path.join(dir, 'empty'), '');
	await assert.rejects(up(pool(), path.join(dir, 'empty')), /is empty/);
	await assert.rejects(up(pool(), dir), /not a regular file|EISDIR|EPERM/);
}));

test('heal: rebuilds and re-posts what was lost, reports what cannot be', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 4);
	const p = pool();
	const { link } = await up(p, file);
	lose(mock, link, 'd', 0, 5);            // group 0: repairable
	lose(mock, link, 'p', 1);               // group 0: a repair article too
	lose(mock, link, 'p', 3, 4, 5);         // group 1: only repair articles
	lose(mock, link, 'd', 16, 17, 18, 19);  // group 2: too much
	const s = await dmid.survey(link, [p]);
	assert.deepStrictEqual([s.ok, s.damaged.map(e => e.group), s.lost.map(e => e.group)], [1, [0, 1], [2]]);

	// The mock still remembers the old Message-IDs, as real servers do, so the
	// replacements must go out under the next attempt number.
	const opts = { post: p, read: [p], posting, retryDelay: 1, verifyDelays: [5] };
	const h = await dmid.heal(link, new dmid.Reader(link, [p]), opts);
	assert.strictEqual(h.restored, 6);
	assert.deepStrictEqual(h.lost.map(e => e.group), [2]);
	const after = await dmid.survey(link, [p]);
	assert.deepStrictEqual([after.ok, after.damaged.length, after.lost.length], [3, 0, 1]);
	const reader = new dmid.Reader(link, [p]);
	assert.ok((await readAll(reader, 0, CS * GS * 2 - 1)).equals(data.subarray(0, CS * GS * 2)));
	assert.strictEqual(reader.stats.repaired, 0);
}));

test('heal: a full check also replaces articles that are there but damaged', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 2);
	const p = pool();
	const { link } = await up(p, file);
	const s = new dmid.Sealer(link);
	for(const [t, i] of [['d', 3], ['p', 4]]) mock.articles.get(s.messageId(t, i, 0)).body[700] ^= 1;
	const opts = { post: p, read: [p], posting, retryDelay: 1, verifyDelays: [5] };
	assert.strictEqual((await dmid.heal(link, new dmid.Reader(link, [p]), opts)).restored, 0);
	assert.strictEqual((await dmid.heal(link, new dmid.Reader(link, [p]), Object.assign({ full: true }, opts))).restored, 2);
	const reader = new dmid.Reader(link, [p]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 0);
	assert.strictEqual((await dmid.survey(link, [p], null, new dmid.Reader(link, [p]))).missing.length, 0);
}));

test('check: an unreachable server is an error, not lost data', () => withServer({}, async (mock, pool) => {
	const { link } = await up(pool(), makeFile(CS * 3).file);
	const dead = new dmid.Pool({ host: '127.0.0.1', port: await closedPort(), tls: false, connections: 1 }, { maxConnectFailures: 1 });
	await assert.rejects(dmid.survey(link, [dead]), /ECONNREFUSED/);
	// With a second server that has everything, the first does not matter.
	assert.strictEqual((await dmid.survey(link, [dead, pool()])).missing.length, 0);
	dead.close();
}));

// ----------------------------------------------------------------- reading

test('reading: missing and damaged articles are repaired on the way', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 3 + 100);
	const p = pool();
	const { link } = await up(p, file);
	lose(mock, link, 'd', 1, 2, 3, 9, 24); // 24 is alone in the last, short group
	lose(mock, link, 'p', 3);              // first repair article of group 1
	const id = new dmid.Sealer(link).messageId('d', 12, 0);
	mock.articles.get(id).body[900] ^= 1;
	const reader = new dmid.Reader(link, [p]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 6);
	assert.strictEqual(reader.stats.corrupt, 1);
	// Any slice, from a fresh reader, without fetching the rest of the file.
	const one = new dmid.Reader(link, [p], { ahead: 1 });
	assert.ok((await readAll(one, CS * 2 + 5, CS * 2 + 9)).equals(data.subarray(CS * 2 + 5, CS * 2 + 10)));
	assert.ok(one.stats.fetched <= GS + 2 * GP);
}));

test('reading: even with the smallest cache nothing is fetched twice', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 6);
	const p = pool({ connections: 4 });
	const { link } = await up(p, file);
	lose(mock, link, 'd', ...Array.from({ length: 6 }, (_, g) => g * GS)); // the first of every group
	const reader = new dmid.Reader(link, [p], { cacheBytes: 1 }), ids = [], body = p.body;
	p.body = (id, ...more) => { ids.push(id); return body.call(p, id, ...more); };
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 6);
	const twice = ids.filter((id, i) => mock.articles.has(id) && ids.indexOf(id) !== i);
	assert.deepStrictEqual(twice, []);
}));

// A repair needs what was read long ago. That must not keep it from being forgotten, or
// what was fetched ahead would have to go instead.
test('reading: with a repair in every group nothing is fetched twice either', () => withServer({}, async (mock, pool) => {
	const own = { cs: 4096, gs: 64, gp: 4 }, { file, data } = makeFile(64 * 12 * own.cs), p = pool({ connections: 20 });
	const { link } = await up(p, file, own);
	for(const [g, c] of [36, 62, 24, 61, 35, 11, 41, 28, 47, 15, 29, 6].entries()) lose(mock, link, 'd', g * 64 + c);
	const asked = new Map();
	mock.onbody = id => { asked.set(id, (asked.get(id) || 0) + 1); };
	for(const opts of [{ ahead: 87 }, { ahead: 40 }, {}, { ahead: 87, cacheBytes: 1 }, { ahead: 64, cacheBytes: 1 }, { ahead: 40, cacheBytes: 1 }]) {
		const reader = new dmid.Reader(link, [p], opts);
		asked.clear();
		assert.ok((await readAll(reader)).equals(data));
		assert.strictEqual(reader.stats.repaired, 12);
		assert.deepStrictEqual([...asked.values()].filter(n => n > 1), [], JSON.stringify(opts));
	}
}));
test('reading: starts narrow so that the first part does not share a slow line', () => withServer({}, async (mock, pool) => {
	const p = pool({ connections: 8 });
	const { link } = await up(p, makeFile(CS * 100).file);
	mock.count.BODY = 0;
	const it = new dmid.Reader(link, [p]).stream(0, link.xl - 1);
	await it.next();
	assert.ok(mock.count.BODY <= 2, `${mock.count.BODY} articles requested before the first arrived`);
	for(let i = 0; i < 6; i++) await it.next();
	await sleep(50);
	assert.ok(mock.count.BODY > 16, 'and widens after that');
	await it.return();
}));

test('reading: data beyond repair is an error, or zeros when asked for', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 2);
	const p = pool();
	const { link } = await up(p, file);
	lose(mock, link, 'd', 1, 2, 3, 4);
	await assert.rejects(readAll(new dmid.Reader(link, [p])), e => e.name === 'LostDataError' && e.chunk === 1);
	const reader = new dmid.Reader(link, [p]);
	const got = await readAll(reader, 0, undefined, { fillLost: true });
	const want = Buffer.from(data);
	want.fill(0, CS, CS * 5);
	assert.ok(got.equals(want));
	assert.deepStrictEqual(Array.from(reader.lostChunks), [1, 2, 3, 4]);
}));

test('reading: a second server fills in for the first', () => withServer({}, (main, pool) => withServer({}, async (fill, fillPool) => {
	const { file, data } = makeFile(CS * GS);
	const p = pool(), f = fillPool();
	const { link } = await up(p, file);
	for(const [id, a] of main.articles) fill.articles.set(id, a);
	lose(main, link, 'd', 0, 1, 2, 3, 4, 5);
	const reader = new dmid.Reader(link, [p, f]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 0);
	// The first server going away entirely is also covered.
	await main.stop();
	const gone = new dmid.Pool(main.config(), { maxConnectFailures: 1 });
	assert.ok((await readAll(new dmid.Reader(link, [gone, f]))).equals(data));
	gone.close();
})));

test('reading: each repaired part is counted once', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 3);
	const p = pool();
	const { link } = await up(p, file);
	lose(mock, link, 'd', 1, 2);
	const reader = new dmid.Reader(link, [p]);
	const first = await reader.chunk(1);
	// Two readers can want the same group just after each other.
	const again = await reader._repair(0, 1, new AbortController().signal);
	assert.strictEqual(again.missing, 0, 'the repaired parts are used, not made again');
	assert.ok(first.equals(again.chunks.get(1)));
	assert.strictEqual(await reader.article('d', 1), null, 'but the article is still known to be missing');
	// Watching something again after it has left the memory.
	reader.cache.clear();
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 2);
	// When nobody watches, nothing is kept, this record included (review 5025012122).
	reader.reset();
	assert.strictEqual(reader.repairedChunks.size, 0);
	assert.strictEqual(reader.stats.repaired, 0);
}));

test('reading: an article the server refuses to hand over is repaired', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS);
	const { link } = await up(pool(), file);
	const bad = new dmid.Sealer(link).messageId('d', 3, 0);
	mock.onbody = id => id === bad ? '503 internal fault' : null;
	const reader = new dmid.Reader(link, [pool()]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 1);
}));

test('reading: a part that arrives on the second try is not reported as lost', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS);
	const { link } = await up(pool(), file);
	const id = new dmid.Sealer(link).messageId('d', 5, 0);
	let faults = 0;
	mock.onbody = i => i === id && faults++ < 2 ? '503 busy' : null;
	const reader = new dmid.Reader(link, [pool({}, { maxTries: 2 })]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(faults, 3);
}));

test('reading: a dead or expired backup server does not prevent repair', () => withServer({}, (main, pool) =>
	withServer({ user: 'u', pass: 'right' }, async (expired, expiredPool) => {
		const { file, data } = makeFile(CS * GS * 2);
		const p = pool();
		const { link } = await up(p, file);
		lose(main, link, 'd', 2, 9);
		const dead = new dmid.Pool({ host: '127.0.0.1', port: await closedPort(), tls: false, connections: 1 }, { maxConnectFailures: 1 });
		for(const second of [dead, expiredPool({ pass: 'old' })]) {
			assert.ok((await readAll(new dmid.Reader(link, [p, second]))).equals(data));
			// Beyond repair, the server problem is what must be reported: the
			// second server might have had the articles.
		}
		lose(main, link, 'p', 0, 1, 2);
		await assert.rejects(readAll(new dmid.Reader(link, [p, dead])), e => e.name === 'UnavailableError' && /ECONNREFUSED/.test(e.message));
		await assert.rejects(readAll(new dmid.Reader(link, [p])), e => e.name === 'LostDataError');
		dead.close();
	})));

test('reading: repair works if looking for re-posts fails', () => withServer({}, async (mock, pool) => {
	// cubic review 6468820995 P2
	const { file, data } = makeFile(CS * GS);
	const { link } = await up(pool(), file);
	lose(mock, link, 'd', 2);
	const sealer = new dmid.Sealer(link), later = new Set([1, 2, 3, 4].map(a => sealer.messageId('d', 2, a)));
	mock.onbody = id => later.has(id) ? 'drop' : null;
	const reader = new dmid.Reader(link, [pool({}, { maxTries: 1 })]);
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.stats.repaired, 1);
}));

test('heal: many groups beyond repair do not keep the others from being saved', () => withServer({}, async (mock, pool) => {
	// cubic review 6468820995 P2
	const groups = 13;
	const { file } = makeFile(CS * GS * groups);
	const p = pool();
	const { link } = await up(p, file);
	const sealer = new dmid.Sealer(link);
	for(let g = 0; g < groups; g++) {
		lose(mock, link, 'd', g * GS);
		// Damage that only shows when the articles are read.
		if(g < groups - 1) for(let r = 0; r < GP; r++) mock.articles.get(sealer.messageId('p', g * GP + r, 0)).body[300] ^= 1;
	}
	const h = await dmid.heal(link, new dmid.Reader(link, [p]), { post: p, read: [p], posting, retryDelay: 5, verifyDelays: [5, 10] });
	assert.deepStrictEqual([h.restored, h.failed.length], [1, groups - 1]);
	assert.ok([0, 1, 2, 3, 4].some(a => mock.articles.has(sealer.messageId('d', (groups - 1) * GS, a))));
}));

test('reading: articles that appear later are noticed', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS);
	const p = pool();
	const { link } = await up(p, file);
	const kept = new Map(mock.articles);
	lose(mock, link, 'd', 1, 2, 3, 4);
	const reader = new dmid.Reader(link, [p]);
	await readAll(reader, 0, undefined, { fillLost: true });
	assert.strictEqual(reader.lostChunks.size, 4);
	for(const [id, a] of kept) mock.articles.set(id, a);
	for(const k of reader.gone.keys()) reader.gone.set(k, Date.now() - 61000); // a minute later
	assert.ok((await readAll(reader)).equals(data));
	assert.strictEqual(reader.lostChunks.size, 0);
}));

test('check: a server with a temporary fault does not make data look lost', () => withServer({}, async (mock, pool) => {
	const { link } = await up(pool(), makeFile(CS * GS).file);
	mock.onbody = () => '403 internal fault';
	const p = pool({}, { maxTries: 1 });
	const s = await dmid.survey(link, [p], null, new dmid.Reader(link, [p]));
	assert.deepStrictEqual([s.missing.length, s.lost.length, s.unknown.length], [0, 0, GS + GP]);
	assert.strictEqual(s.ok, 0); // cubic review 6468820995 P3: not checked is not fine
	const h = await dmid.heal(link, new dmid.Reader(link, [p]), { post: p, read: [p], posting, full: true });
	assert.deepStrictEqual([h.restored, h.unknown.length], [0, GS + GP]);
}));

test('heal: one article that cannot be re-posted does not stop the others', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * GS * 4);
	const p = pool();
	const { link } = await up(p, file);
	const s = new dmid.Sealer(link);
	for(let a = 0; a < 5; a++) mock.history.add(s.messageId('d', 3, a)); // all numbers used up
	lose(mock, link, 'd', 3, 12, 20, 28);
	const h = await dmid.heal(link, new dmid.Reader(link, [p]), { post: p, read: [p], posting, retryDelay: 1, verifyDelays: [5] });
	assert.strictEqual(h.restored, 3);
	assert.deepStrictEqual(h.failed.map(f => f.type + f.index), ['d3']);
	assert.deepStrictEqual((await dmid.survey(link, [p])).missing, [{ type: 'd', index: 3 }]);
}));

test('upload: a file that changes during the final check is not mixed in', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 12);
	let first = null;
	mock.onpost = id => { if(!first) { first = id; return 'swallow'; } };
	await assert.rejects(up(pool(), file, {
		onprogress: p => {
			if(p.phase !== 'verify' || p.done !== 1) return;
			fs.writeFileSync(file, crypto.randomBytes(CS * 12));
			fs.utimesSync(file, new Date(), new Date(Date.now() + 9000));
		}
	}), /changed while/);
	assert.ok(!fs.existsSync(file + '.dmid'));
}));

// --------------------------------------------------------- small versions

// The real conversion is covered by e2e-dmid-small.js.
const noFake = process.platform === 'win32' && 'the stand-in for ffmpeg does not run on Windows';
let fake = null;
async function upVideo(pool, file, how, extra) {
	if(!fake) fake = fakeFfmpeg(dir);
	const env = fake.env(Object.assign({ speed: { libx264: 0 } }, how)), settings = dmid.small.DEFAULT;
	const small = Object.assign(await dmid.small.prepare(file, settings, { env }), { settings });
	return dmid.small.uploadVideo(Object.assign({ file, post: pool, read: [pool], posting, cs: CS, gs: GS, gp: GP, retryDelay: 5, verifyDelays: [5, 10], env }, extra), small);
}
const allArticles = r => [r.link, ...r.list.versions.map(v => v.link), r.list.stills.link].reduce((n, l) => n + new dmid.Layout(l).articles, 3); // and three copies of the list

test('small versions: an interrupted upload goes on where it stopped', { skip: noFake }, () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 60, '.mp4');
	const how = { size: 400000 };
	const state = path.join(file + '.dmid-small', 'state.json');
	let live = true, left = 5;
	mock.onpost = () => {
		// Once the conversion is done, a few more articles go through.
		if(!live || !fs.existsSync(state) || --left > 0) return;
		mock.opts.readOnly = true;
		mock.disconnectAll();
		return 'drop-before';
	};
	await assert.rejects(upVideo(pool(), file, how), /does not allow this account to post/);
	assert.strictEqual(fake.whole().length, 1);
	const { task, made } = JSON.parse(fs.readFileSync(state, 'utf8'));
	assert.ok(task && made);
	live = false;
	mock.opts.readOnly = false;
	const r = await upVideo(pool(), file, how);
	assert.deepStrictEqual(fake.whole(), [], 'not converted again');
	assert.strictEqual(r.smallError, null);
	assert.strictEqual(r.text, JSON.parse(task).link);
	assert.strictEqual(r.list.versions[0].link.xl, 400000);
	assert.strictEqual(mock.articles.size, allArticles(r), 'nothing is on the server twice');
	assert.deepStrictEqual((await dmid.versions.fetchList(r.link, [pool()], true)).copies, 3);
	for(const l of [r.link, r.list.versions[0].link]) {
		const got = await readAll(new dmid.Reader(l, [pool()]));
		assert.ok(got.equals(l === r.link ? data : Buffer.alloc(400000, 'libx264')));
	}
	assert.ok(!fs.existsSync(file + '.dmid-small'));
}));

// cubic review 6471810380 P2
test('small versions: a new list keeps what only the second server knows of', { skip: noFake }, () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 20, '.mp4');
	const r = await upVideo(pool(), file);
	const second = await new MockNntp({}).start(), other = new dmid.Pool(second.config());
	try {
		// The second server has a newer list, with as many versions as there can be.
		const extra = Array.from({ length: 15 }, (_, i) => Object.assign({}, r.list.versions[0], { width: 1280, height: 720 + i, bitrate: r.list.versions[0].bitrate * 2 + i }));
		for(const [id, a] of mock.articles) second.articles.set(id, a);
		await dmid.versions.postList(new dmid.Placer(r.link, { post: other, read: [other], posting, verifyDelays: [5] }),
			dmid.versions.formatList(Object.assign({}, r.list, { versions: [r.list.versions[0], ...extra] })));
		const conn = { post: pool(), read: [pool(), other], posting, retryDelay: 5, verifyDelays: [5, 10] };
		const settings = Object.assign({}, dmid.small.DEFAULT, { sizes: [360] }), env = fake.env({ speed: { libx264: 0 } });
		const { info } = await dmid.small.prepare(file, settings, { env }), want = dmid.convert.plan(Object.assign({}, info, { bitrate: 1e8 }), settings);
		await dmid.small.addVersions(r.link, file, { size: 1 }, 'reef.mp4', { info, want }, conn, settings, { dir: file + '.dmid-small', env });
		const now = await dmid.versions.fetchList(r.link, [conn.read[0]], true);
		// Readers look at 16. The new one has to be among them. Review 6487791504 P2.
		const heights = JSON.parse(now.text).versions.map(v => v.height);
		assert.deepStrictEqual([heights.length, heights.includes(360), heights.includes(480), heights.includes(720)], [16, true, true, true], heights.join());
	} finally {
		other.close();
		await second.stop();
	}
}));

// Review 6487791504 P1
test('small versions: two who change the list at the same time keep what the other one added', () => withServer({}, async (mock, pool) => {
	const link = dmid.link.create({ xl: 5e6, dn: 'reef.mp4' }), p = pool(), { label, formatList, changeList, fetchList } = dmid.versions;
	const placer = new dmid.Placer(link, { post: p, read: [p], posting, retryDelay: 5, verifyDelays: [5] });
	const version = n => ({ width: n * 2, height: n, bitrate: n * 1000, link: dmid.link.create({ xl: n }) });
	const format = versions => formatList({ versions, stills: null, original: { width: 3840, height: 2160, bitrate: 1e8, duration: 9 } });
	const add = v => changeList(placer, before => format([...(before ? before.versions : []).filter(b => label(b) !== label(v)), v]));
	const sizes = async () => (await fetchList(link, [p])).versions.map(v => v.height); // as a viewer sees it
	const first = version(480), other = format([first, version(720)]);
	await add(first);
	mock.onpost = id => {
		if(id !== placer.sealer.messageId('m', 1, 0) || mock.articles.has(id)) return;
		for(const a of [0, 1, 2]) put(mock, link, 'm', 1, a, other);
		return 'refuse';
	};
	await add(version(1080));
	assert.deepStrictEqual(await sizes(), [480, 720, 1080]);
	mock.onpost = null;
	// What cannot be read is not in the way, not even under the last number.
	put(mock, link, 'm', 7, 0, 'nonsense');
	put(mock, link, 'm', 3, 0, 'nonsense');
	await add(version(240));
	assert.deepStrictEqual(await sizes(), [240, 480, 720, 1080]);
	const { copies, text } = await fetchList(link, [p], true), posts = mock.count.POST;
	assert.strictEqual(copies, 3);
	assert.strictEqual(await dmid.versions.postList(placer, text), 0);
	assert.strictEqual(mock.count.POST, posts, 'it is there already');
	// Without its first copy, viewers would see an older one.
	const s = new dmid.Sealer(link), last = [6, 5, 4, 3].find(i => mock.articles.has(s.messageId('m', i, 0)) && mock.articles.has(s.messageId('m', i, 1)));
	mock.articles.delete(s.messageId('m', last, 0));
	assert.notDeepStrictEqual(await sizes(), [240, 480, 720, 1080]);
	assert.strictEqual(await dmid.versions.postList(placer, text), 3);
	assert.deepStrictEqual(await sizes(), [240, 480, 720, 1080]);
	// The numbers end some time.
	await assert.rejects((async () => { for(let i = 0; i < 9; i++) await add(version(1440)); })(), /only be changed 7 times/);
}));

test('small versions: a conversion that was cut short starts anew', { skip: noFake }, () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 20, '.mp4');
	fs.mkdirSync(file + '.dmid-small');
	fs.writeFileSync(path.join(file + '.dmid-small', '480.mp4'), 'half a file');
	fs.writeFileSync(path.join(file + '.dmid-small', 'state.json'), '{"task":');
	const r = await upVideo(pool(), file);
	assert.strictEqual(r.list.versions[0].link.xl, 2000);
	assert.strictEqual(mock.articles.size, allArticles(r));
}));

test('small versions: can be watched while the original is still being uploaded', { skip: noFake }, () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(CS * 60, '.mp4');
	// The original (everything without priority) is held up until then.
	let go, early = null;
	const ready = new Promise(r => { go = r; });
	const p = pool(), slow = Object.assign(Object.create(p), { post: async (raw, o) => { if(o.priority !== 0) await ready; return p.post(raw, o); } });
	const r = await upVideo(slow, file, {}, { onwatchable: async (text, list) => {
		early = { text, stored: mock.articles.size, version: await readAll(new dmid.Reader(list.versions[0].link, [p])) };
		go();
	} });
	assert.strictEqual(early.text, r.text);
	assert.strictEqual(early.stored, allArticles(r) - new dmid.Layout(r.link).articles);
	assert.strictEqual(early.version.length, 2000);
}));

test('small versions: a failed conversion does not stop the original', { skip: noFake }, () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * 20, '.mp4');
	const r = await upVideo(pool(), file, { fails: { libx264: 'later' } });
	assert.match(r.smallError.message, /libx264 does not work here/);
	assert.strictEqual(r.list, null);
	assert.ok((await readAll(new dmid.Reader(r.link, [pool()]))).equals(data));
	assert.strictEqual(mock.articles.size, r.articles);
	assert.ok(!fs.existsSync(file + '.dmid-small'));
}));

test('small versions: ffmpeg is only needed by those who ask for them', () => withServer({}, async mock => {
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1', DMID_PORT: String(mock.port),
		DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_FFMPEG: path.join(dir, 'nowhere', 'ffmpeg') });
	const run = (...args) => new Promise(resolve => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), 'post', ...args], { env, cwd: dir },
		(e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	const files = Array.from({ length: 4 }, () => makeFile(5000, '.mp4').file);
	const [plain, none, asked, other] = await Promise.all([run(files[0]), run(files[1], '--sizes', 'none'), run(files[2], '--sizes', '480'), run(makeFile(5000).file)]);
	assert.strictEqual(plain.code, 0, plain.stderr);
	assert.match(plain.stderr, /Note: ffmpeg is not installed, so this upload gets no small version/);
	for(const r of [none, other]) {
		assert.strictEqual(r.code, 0, r.stderr);
		assert.ok(!r.stderr.includes('ffmpeg is not installed'), r.stderr);
	}
	assert.notStrictEqual(asked.code, 0);
	assert.match(asked.stderr, /ffmpeg/);
	assert.ok(!fs.existsSync(files[2] + '.dmid'), 'nothing is uploaded if what was asked for cannot be done');
}));

// -------------------------------------------------------------- web server

function request(url, opts) {
	return new Promise((resolve, reject) => {
		const req = http.request(url, Object.assign({ agent: false }, opts), res => {
			const parts = [];
			res.on('data', d => parts.push(d));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
			res.on('error', reject);
		});
		req.on('error', reject);
		req.end(opts && opts.body);
	});
}
async function withWeb(pools, opts, fn) {
	const web = new dmid.StreamServer(pools, opts);
	await web.listen(0);
	try { await fn(web); } finally { web.close(); }
}

test('web server: whole files, ranges, and correct headers', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(CS * GS * 2 + 77, '.mp4');
	const p = pool();
	const { link, text } = await up(p, file);
	lose(mock, link, 'd', 2);
	await withWeb([p], {}, async web => {
		const url = web.mediaUrl(web.open(text));
		const all = await request(url);
		assert.strictEqual(all.status, 200);
		assert.ok(all.body.equals(data));
		assert.strictEqual(all.headers['content-type'], 'video/mp4');
		assert.strictEqual(all.headers['accept-ranges'], 'bytes');
		const range = (r, h) => request(url, { headers: Object.assign({ Range: r }, h) });
		const mid = await range('bytes=10000-20000');
		assert.strictEqual(mid.status, 206);
		assert.strictEqual(mid.headers['content-range'], `bytes 10000-20000/${data.length}`);
		assert.ok(mid.body.equals(data.subarray(10000, 20001)));
		assert.ok((await range('bytes=-100')).body.equals(data.subarray(-100)));
		assert.strictEqual((await range(`bytes=${data.length}-`)).status, 416);
		assert.strictEqual((await range('bytes=0-9', { 'If-Range': '"other"' })).status, 200);
		assert.strictEqual((await range('bytes=0-9', { 'If-Range': all.headers.etag })).status, 206);
		assert.strictEqual((await request(url, { headers: { 'If-None-Match': all.headers.etag } })).status, 304);
		const head = await request(url, { method: 'HEAD' });
		assert.deepStrictEqual([head.status, head.headers['content-length'], head.body.length], [200, String(data.length), 0]);
		assert.strictEqual((await request(url, { method: 'DELETE' })).status, 405);
	});
}));

test('web server: playback starts early and stops fetching when the viewer leaves', () => withServer({ latency: 3 }, async (mock, pool) => {
	const { file } = makeFile(CS * 600, '.webm');
	const p = pool();
	const { text } = await up(p, file);
	let fetched = 0; // not counting the search for smaller versions, of which there are none
	mock.onbody = id => { if(mock.articles.has(id)) fetched++; };
	await withWeb([p], { ahead: 8 }, async web => {
		const url = web.mediaUrl(web.open(text));
		await new Promise((resolve, reject) => {
			const req = http.get(url, { agent: false }, res => {
				res.once('data', () => {
					assert.ok(fetched <= 20, `needed ${fetched} of 600 articles before starting`);
					res.pause();
					setTimeout(() => { req.destroy(); resolve(); }, 200);
				});
			});
			req.on('error', reject);
		});
		await sleep(150);
		const then = fetched;
		await sleep(300);
		assert.strictEqual(fetched, then, 'no more requests after leaving');
		// Jumping near the end fetches only what is there.
		const seek = await request(url, { headers: { Range: `bytes=${CS * 595}-` } });
		assert.strictEqual(seek.body.length, CS * 5);
		assert.ok(fetched - then <= 6);
	});
}));

test('web server: only answers to its own secret address, and never runs content', () => withServer({}, async (mock, pool) => {
	const p = pool();
	const { text } = await up(p, makeFile(3000, '.html').file);
	await withWeb([p], {}, async web => {
		const page = await request(web.pageUrl());
		assert.strictEqual(page.status, 200);
		assert.match(page.headers['content-security-policy'], /default-src 'none'/);
		assert.ok(!page.body.toString().includes('__NONCE__'));
		for(const u of ['/', '/x/', `/${web.key.slice(0, -1)}x/`, `/${web.key}`, `/${web.key}/v/nope/a.mp4`, `/${web.key}/../`])
			assert.strictEqual((await request(web.origin, { path: u })).status, 404, u);
		const open = body => request(`${web.origin}/${web.key}/api/open`, { method: 'POST', body });
		const ok = await open(text);
		assert.strictEqual(ok.status, 200);
		assert.ok(!ok.body.includes('urn:dmid'));
		const item = JSON.parse(ok.body);
		const file = await request(web.origin + item.path);
		assert.strictEqual(file.headers['content-type'], 'application/octet-stream');
		assert.match(file.headers['content-disposition'], /^attachment/);
		assert.strictEqual(file.headers['x-content-type-options'], 'nosniff');
		// cubic review 6468576300 P3: the same upload under another name, and
		// addresses that only begin like a known one.
		const renamed = JSON.parse((await open(text.replace(/dn=.*/, 'dn=other.mp4'))).body);
		assert.deepStrictEqual([renamed.id, renamed.name, renamed.type], [item.id, 'other.mp4', 'video/mp4']);
		assert.strictEqual((await request(`${web.origin}/${web.key}/api/state/x`)).status, 404);
		assert.strictEqual((await request(`${web.origin}/${web.key}/api/open/x`, { method: 'POST', body: text })).status, 404);
		// Opening another link frees what an unwatched one still holds.
		const first = web.items.get(item.id).reader;
		first.gone.set('d0', 1);
		first.lostChunks.add(0);
		web.open(dmid.link.format(dmid.link.create({ xl: 1 })));
		assert.deepStrictEqual([first.gone.size, first.lostChunks.size, first.cache.size], [0, 0, 0]);
		web.items.delete(Array.from(web.items.keys())[1]);
		const bad = await open('hello');
		assert.strictEqual(bad.status, 400);
		assert.match(JSON.parse(bad.body).error, /Not a DMID link/);
		assert.strictEqual((await open('x'.repeat(50000))).status, 413);
		assert.strictEqual(JSON.parse((await request(`${web.origin}/${web.key}/api/state`)).body).items.length, 1);
	});
}));

test('web server: says so when the news server is unreachable', () => withServer({}, async (mock, pool) => {
	const { text } = await up(pool(), makeFile(CS * 3).file);
	const p = pool({}, { maxConnectFailures: 1 });
	await mock.stop();
	await withWeb([p], {}, async web => {
		const item = web.open(text);
		const r = await request(web.mediaUrl(item));
		assert.strictEqual(r.status, 502);
		assert.match(JSON.parse((await request(`${web.origin}/${web.key}/api/state`)).body).items[0].problem, /ECONNREFUSED/);
		assert.match(r.body.toString(), /Could not read from the news server/);
		// cubic review 6468820995 P2: players read several places at once, and
		// success elsewhere does not mean that this one works.
		item.problem.at = CS * 2;
		item.reader.stream = async function*(from, to) { yield Buffer.alloc(Math.min(CS, to - from + 1)); };
		await request(web.mediaUrl(item), { headers: { Range: `bytes=0-${CS - 1}` } });
		assert.ok(web._describe(item).problem);
		await request(web.mediaUrl(item), { headers: { Range: `bytes=${CS * 2}-${CS * 3 - 1}` } });
		assert.strictEqual(web._describe(item).problem, null);
	});
}));

// Found on a phone: a film did not come back after an outage, because dmid went
// on to say for some seconds what had been before.
test('web server: who tries again after an outage does not have to wait', () => withServer({}, async (mock, pool) => {
	const { text } = await up(pool(), makeFile(CS * 3).file), { port } = mock;
	const p = pool({}, { maxConnectFailures: 1 });
	await withWeb([p], {}, async web => {
		const url = web.mediaUrl(web.open(text)), status = async () => (await request(url)).status;
		const tell = (what, body) => request(`${web.origin}/${web.key}/api/${what}`, { method: 'POST', body });
		await mock.stop();
		assert.strictEqual(await status(), 502);
		await mock.start(port);
		assert.strictEqual(await status(), 502, 'players ask again and again, which must not take long each time');
		assert.strictEqual((await tell('retry')).status, 200);
		assert.strictEqual(await status(), 200);

		p.downUntil = Date.now() + 10000;
		assert.strictEqual((await tell('open', text)).status, 200);
		assert.strictEqual(p.downUntil, 0, 'opening a link is a new try as well');
	});
}));

// The TV app plays an original only if the TV can show it, and must not take "nobody
// could say" for "there are no small versions".
test('web server: tells what is known about the versions of a film, and why nothing is yet', () => withServer({}, async (mock, pool) => {
	const { text } = await up(pool(), makeFile(CS * 3, '.mp4').file), { port } = mock, link = dmid.link.parse(text);
	const plain = await up(pool(), makeFile(CS, '.mp4').file);
	const writer = pool(), placer = new dmid.Placer(link, { post: writer, read: [writer], posting, verifyDelays: [5] });
	await dmid.versions.postList(placer, dmid.versions.formatList({
		versions: [{ link: dmid.link.create({ xl: 1000, dn: 'small.mp4' }), width: 854, height: 480, bitrate: 1e6 }], stills: null,
		original: { width: 7680, height: 4320, bitrate: 4e8, duration: 60 }
	}));
	const p = pool({}, { maxConnectFailures: 1 });
	await mock.stop();
	await withWeb([p], {}, async web => {
		const items = [text, plain.text].map(t => web.open(t)), [film, other] = items;
		const told = item => { const d = web._describe(item); return [d.known, d.unknown && d.unknown.replace(/^.*(ECONNREFUSED).*$/, '$1'), d.versions.length, d.width, d.height]; };
		assert.deepStrictEqual(told(film), [false, null, 0, 0, 0], 'still looking');
		await Promise.all(items.map(i => assert.rejects(web.lookup(i), /ECONNREFUSED/)));
		assert.deepStrictEqual(items.map(told), Array(2).fill([false, 'ECONNREFUSED', 0, 0, 0]));
		web.retry();
		assert.deepStrictEqual(told(film), [false, null, 0, 0, 0], 'a new try');
		await mock.start(port);
		await Promise.all(items.map(i => web.lookup(i)));
		assert.deepStrictEqual(items.map(told), [[true, null, 1, 7680, 4320], [true, null, 0, 0, 0]]);
		// cubic review 5058775995: that there are none does not have to be found out again.
		assert.deepStrictEqual([web.open(plain.text).looking, told(other)], [null, [true, null, 0, 0, 0]]);
	});
	// cubic review 5058286240: somebody has shared the same upload under the name of a sound, for which nobody looks.
	await withWeb([p], {}, async web => {
		const named = dn => web.open(dmid.link.format(Object.assign({}, link, { dn })));
		assert.deepStrictEqual([named('film.mp3').looking, named('film.mp3').versions.length], [null, 0]);
		await web.lookup(named('film.mp4'));
		assert.strictEqual(named('film.mp4').versions.length, 1);
	});
}));

test('web server: an app with a page of its own may ask from there, and for more', () => withServer({}, async (mock, pool) => {
	const { text } = await up(pool(), makeFile(3000, '.mp4').file), asked = [];
	const answer = async (req, res, parts) => {
		asked.push(parts.join('/'));
		if(parts[0] !== 'more') return false;
		web.json(res, 201, { said: await web.body(req, 10) });
		return true;
	};
	let web;
	const allowed = r => [r.headers['access-control-allow-origin'], r.headers['cross-origin-resource-policy']];
	await withWeb([pool()], { anywhere: true, answer }, async w => {
		web = w;
		const at = `${web.origin}/${web.key}/`, film = await request(web.mediaUrl(web.open(text)));
		assert.deepStrictEqual([film.status, film.body.length, ...allowed(film)], [200, 3000, '*', 'cross-origin']);
		const more = await Promise.all(['0123456789', '0123456789x'].map(body => request(`${at}more/of/it`, { method: 'POST', body })));
		assert.deepStrictEqual(more.map(r => [r.status, JSON.parse(r.body).said, ...allowed(r)]), [[201, '0123456789', '*', 'cross-origin'], [201, null, '*', 'cross-origin']]);
		assert.strictEqual(JSON.parse((await request(`${at}api/state`)).body).items.length, 1, 'all else is as before');
		assert.ok(asked.includes('more/of/it') && asked.includes('api/state'), String(asked));
		asked.length = 0;
		assert.strictEqual((await request(`${web.origin}/${web.key.slice(0, -1)}x/more`)).status, 404);
		assert.deepStrictEqual(asked, [], 'only who knows the key is heard');
	});
	await withWeb([pool()], {}, async plain => {
		const r = await request(plain.mediaUrl(plain.open(text)));
		assert.deepStrictEqual([r.status, ...allowed(r)], [200, undefined, 'same-origin'], 'nobody else gets that');
	});
}));

// An upload waits out an outage, and asks less and less often.
test('connections: who is waiting for the next try goes on when there is a new one', () => withServer({}, async (mock, pool) => {
	const { text } = await up(pool(), makeFile(CS).file), link = dmid.link.parse(text), id = new dmid.Sealer(link).messageId('d', 0, 0);
	const p = pool();
	p.retryAt = Date.now() + 30000;
	const got = p.body(id).then(b => !!b);
	assert.strictEqual(await Promise.race([got, sleep(100)]), undefined, 'it waits');
	p.retry();
	assert.strictEqual(await Promise.race([got, sleep(5000, null, { ref: false })]), true);
}));

// --------------------------------------------------------------------- CLI

test('command line: stays within the connection limit of the account', () => withServer({ maxConnections: 3 }, async mock => {
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
		DMID_PORT: String(mock.port), DMID_TLS: '0', DMID_GROUPS: 'a.b', DMID_CONNECTIONS: '3' });
	const { file } = makeFile(200000);
	const r = await new Promise(resolve => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), 'post', file, '--chunk-size', '8192'],
		{ env }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stderr })));
	assert.strictEqual(r.code, 0, r.stderr);
	assert.strictEqual(mock.count.refused, 0);
}));

test('command line: post, info, check, get, heal, play', () => withServer({ user: 'u', pass: 'p w' }, async mock => {
	const env = Object.assign({}, process.env, {
		DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1', DMID_PORT: String(mock.port), DMID_TLS: 'no',
		DMID_USER: 'u', DMID_PASS: 'p w', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4'
	});
	const bin = path.join(__dirname, '..', 'bin', 'dmid.js');
	const run = (args, extra) => new Promise(resolve =>
		execFile(process.execPath, [bin, ...args], { env: Object.assign({}, env, extra), cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));

	const { file, data } = makeFile(300000, '.mp4');
	const test1 = await run(['test-server']);
	assert.strictEqual(test1.code, 0, test1.stderr);
	assert.match(test1.stdout, /works with dmid/);
	const post = await run(['post', file, '--chunk-size', '8192', '--group-size', '10', '--parity', '2']);
	assert.strictEqual(post.code, 0, post.stderr);
	const link = post.stdout.trim();
	const parsed = dmid.link.parse(link);
	const info = await run(['info', file + '.dmid']);
	assert.match(info.stdout, /37 data \+ 8 repair/);

	assert.strictEqual((await run(['check', link])).code, 0);
	lose(mock, parsed, 'd', 4, 5);
	const damaged = await run(['check', link]);
	assert.strictEqual(damaged.code, 1);
	assert.match(damaged.stdout, /43 of 45 articles/);
	const got = await run(['get', file + '.dmid', '-o', 'copy.mp4']);
	assert.strictEqual(got.code, 0, got.stderr);
	assert.match(got.stderr, /2 missing parts were repaired/);
	assert.ok(fs.readFileSync(path.join(dir, 'copy.mp4')).equals(data));
	assert.strictEqual((await run(['get', link, '-o', 'copy.mp4'])).code, 64, 'does not overwrite');

	assert.strictEqual((await run(['heal', link])).code, 0);
	assert.strictEqual((await run(['check', link, '--full'])).code, 0);

	// The server going away in the middle of a download is waited out.
	let bodies = 0;
	mock.onbody = () => {
		if(++bodies !== 12) return;
		mock.server.close();
		setTimeout(() => mock.server.listen(mock.port, '127.0.0.1'), 700);
		mock.disconnectAll();
		return 'drop';
	};
	const bumpy = await run(['get', link, '-o', 'bumpy.mp4']);
	assert.strictEqual(bumpy.code, 0, bumpy.stderr);
	assert.ok(bodies > 12 && fs.readFileSync(path.join(dir, 'bumpy.mp4')).equals(data));
	mock.onbody = null;

	lose(mock, parsed, 'd', 10, 11, 12);
	assert.strictEqual((await run(['check', link])).code, 2);
	const beyond = await run(['get', link, '-o', 'beyond.mp4']);
	assert.strictEqual(beyond.code, 70);
	assert.match(beyond.stderr, /cannot be recovered/);
	assert.ok(!fs.existsSync(path.join(dir, 'beyond.mp4')));

	const playing = spawn(process.execPath, [bin, 'play', link], { env });
	try {
		let out = '';
		await new Promise((resolve, reject) => {
			playing.stdout.on('data', d => { out += d; if(/Stream: .*\n/.test(out)) resolve(); });
			playing.on('exit', c => reject(new Error(`exited with ${c}`)));
		});
		const r = await request(/Stream: (\S+)/.exec(out)[1], { headers: { Range: 'bytes=5-1004' } });
		assert.ok(r.body.equals(data.subarray(5, 1005)));
	} finally {
		playing.kill();
	}

	const more = [makeFile(9000).file, makeFile(9000).file];
	const two = await run(['post', ...more, '--parity', '1']);
	assert.strictEqual(two.stdout.trim().split('\n').length, 2, two.stderr);
	const again = await run(['post', ...more]);
	assert.deepStrictEqual([again.code, again.stdout], [0, '']);

	const wrong = await run(['check', link], { DMID_PASS: 'nope' });
	assert.strictEqual(wrong.code, 70);
	assert.match(wrong.stderr, /rejected the login/);
	assert.ok(!wrong.stderr.includes('nope'), 'the password is not printed');
	assert.strictEqual((await run(['post'])).code, 64);
	assert.match((await run(['post', dir])).stderr, /not a regular file|EISDIR|EPERM/);
	assert.strictEqual((await run(['check', 'nonsense'])).code, 64);
	assert.match((await run(['check', link], { DMID_HOST: '' })).stderr, /dmid setup/);
}));

test('command line: setup takes a port in the server name, and then does not ask for one', async () => {
	const home = path.join(dir, 'setup'), file = path.join(home, 'dmid', 'config.json'), terminal = path.join(dir, 'terminal.js');
	fs.writeFileSync(terminal, 'process.stdin.isTTY = true;');
	const p = spawn(process.execPath, ['-r', terminal, path.join(__dirname, '..', 'bin', 'dmid.js'), 'setup'], { env: Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: home, APPDATA: home }) });
	const answers = [[/^News server/, 'news.example.com:443'], [/^Encrypted/, ''], [/^User name/, 'u'], [/^Password/, 'p'], [/^Connections/, '4'], [/^Newsgroup/, 'alt.binaries.test']];
	let text = '';
	const asked = [];
	p.stdout.setEncoding('utf8').on('data', d => {
		text += d;
		const q = text.split('\n').pop();
		if(!/: $/.test(q)) return;
		const a = answers.find(x => x[0].test(q));
		asked.push(q);
		text += '\n';
		if(a) p.stdin.write(a[1] + '\n'); else p.kill();
	});
	await new Promise(r => p.on('close', r));
	assert.strictEqual(asked.length, answers.length, asked.join());
	const { servers } = dmid.config.load({ file, env: {} });
	assert.strictEqual(`${servers[0].host} ${servers[0].port}`, 'news.example.com 443');
});

// It runs in CI only where a real server's login is set, so make sure here that it works,
// also for someone whose settings turn small versions off (cubic review 6473711584).
const live = (mock, pass) => new Promise(resolve => {
	const settings = path.join(dir, 'live.json');
	fs.writeFileSync(settings, JSON.stringify({ small: false }));
	execFile(process.execPath, [path.join(__dirname, 'live/dmid.js')], {
		env: Object.assign({}, process.env, { DMID_CONFIG: settings, DMID_HOST: `127.0.0.1:${mock.port}`, DMID_PORT: '', DMID_TLS: '0',
			DMID_USER: 'u', DMID_PASS: pass, DMID_CONNECTIONS: '4', DMID_GROUPS: '', GITHUB_ACTIONS: 'true' })
	}, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, text: stdout + stderr }));
});
test('live test: passes on a good server, and fails without giving the password away', () => withServer({ user: 'u', pass: 'S3cret_pass' }, async mock => {
	const bad = await live(mock, 'wr0ng_pass');
	assert.strictEqual(bad.code, 1);
	assert.match(bad.text, /rejected the login/);
	assert.ok(!bad.text.includes('wr0ng_pass'));
	// Public logs hide only the exact secret, which has the port in it (cubic review 6473903986).
	assert.ok(bad.text.startsWith('::add-mask::127.0.0.1\n'), bad.text);
	const good = await live(mock, 'S3cret_pass');
	assert.strictEqual(good.code, 0, good.text);
	assert.match(good.text, /leads to the 480p version|without a small version/);
	assert.match(good.text, /data articles missing, repaired\n.*published a library.*\n.*passed/);
	// An account allows only so many connections at a time, 4 here. When one part of the test
	// ends, the next begins while they close, but no part leaves its own open (cubic review 6485844954 P2).
	assert.ok(mock.count.peak <= 8, `${mock.count.peak} connections at a time`);
}));
// Accounts often get posting rights some days after they are opened.
test('live test: an account that may not post is told apart from a failure', () => withServer({ user: 'u', pass: 'p', readOnly: true }, async mock => {
	const r = await live(mock, 'p');
	assert.strictEqual(r.code, 75, r.text);
	assert.match(r.text, /login accepted\n/);
	assert.match(r.text, /may not post/);
	mock.opts.readOnly = false;
	mock.onpost = () => 'refuse'; // any other refusal is a failure
	assert.strictEqual((await live(mock, 'p')).code, 1);
}));
