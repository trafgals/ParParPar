"use strict";

// The part of the TV app that works in the background: the packaged one, in the version of
// Node.js that DMID_TV_NODE names. TVs of 2021 have 12.4.
// Run: node tv/test/service.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const dmid = require('../../lib/dmid');
const { uploadBytes } = require('../../lib/dmid/poster');
const { MockNntp } = require('../../test/support/mock-nntp');
const { Service, unpack } = require('./support/tv');

const PORT = 28700, LOGIN = { user: 'reader', pass: 'päss word' };
const dir = unpack(), sha256 = (...parts) => parts.reduce((h, p) => h.update(p), crypto.createHash('sha256')).digest();
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const newKey = () => crypto.randomBytes(16).toString('base64url');
// What a request gets: { status, headers, body }. With body: a POST.
function request(url, body, headers) {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method: body === undefined ? 'GET' : 'POST', headers, agent: false }, res => {
			const parts = [];
			res.on('data', d => parts.push(d));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
			res.on('error', reject);
		});
		req.on('error', reject);
		req.end(body);
	});
}

// Runs fn with the service and a news server. ask(path, body): what the service answers
async function withService(opts, fn) {
	const mock = await new MockNntp(Object.assign({}, LOGIN, opts)).start(), service = new Service(dir), pools = [];
	const given = mock.config(Object.assign({ tls: false, connections: 8 }, LOGIN));
	const tv = {
		mock, service, given, key: newKey(), url: '',
		async start(key) {
			tv.key = key || tv.key;
			tv.url = `http://127.0.0.1:${PORT}/${tv.key}/`;
			service.launch([{ key: 'key', value: [tv.key] }, { key: 'port', value: [String(PORT)] }]);
			for(let n = 0;; n++) {
				try { if((await request(tv.url + 'api/about')).status === 200) return; } catch(e) { if(n > 200) throw e; }
				await sleep(25);
			}
		},
		async ask(name, body) {
			const r = await request(tv.url + name, body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)), answer = JSON.parse(r.body);
			if(r.status !== 200) throw Object.assign(new Error(answer.error), { status: r.status });
			return answer;
		},
		settings: more => tv.ask('api/server', { given: Object.assign({}, given, more), test: true }),
		pool() {
			const p = new dmid.Pool(given);
			pools.push(p);
			return p;
		},
		async upload(data, name, more) {
			const file = path.join(dir, name), p = tv.pool();
			fs.writeFileSync(file, data);
			const { link } = await dmid.upload(Object.assign({ file, post: p, read: [p], posting: { from: 'a <a@example.com>', groups: ['alt.binaries.test'] }, cs: 4096, gs: 8, gp: 3, retryDelay: 5, verifyDelays: [5] }, more));
			fs.unlinkSync(file);
			return link;
		}
	};
	try {
		await tv.start();
		await fn(tv);
		assert.doesNotMatch(service.said, /Deprecat|Unhandled|TypeError|ReferenceError/);
		await service.close();
		assert.strictEqual(service.code, 0, `it ends without a mistake: ${service.said}`);
	} finally {
		await service.close();
		for(const p of pools) p.close();
		await mock.stop();
	}
}
const lose = (mock, link, type, ...indexes) => {
	const s = new dmid.Sealer(link);
	for(const i of indexes) for(let a = 0; a < 5; a++) mock.articles.delete(s.messageId(type, i, a));
};

test('only the app gets an answer, and after a new start only with the new key', () => withService({}, async tv => {
	const about = await tv.ask('api/about');
	// Without the compiled code, a TV would need three times as long for everything.
	assert.deepStrictEqual([about.ready, about.node, about.code], [false, ...(process.env.DMID_TV_NODE ? ['v12.4.0', 'plain'] : [process.version, 'wide'])]);
	const before = tv.key;
	for(const wrong of [newKey(), '', before.slice(0, -1), before + 'A']) assert.strictEqual((await request(`http://127.0.0.1:${PORT}/${wrong}/api/about`)).status, 404);
	await tv.start(newKey()); // the page was closed and opened again while the service went on
	assert.strictEqual((await request(`http://127.0.0.1:${PORT}/${before}/api/about`)).status, 404);
	// A start without a key changes nothing.
	tv.service.launch([]);
	tv.service.launch([{ key: 'key', value: ['short'] }, { key: 'port', value: [String(PORT)] }]);
	await sleep(100);
	assert.strictEqual((await tv.ask('api/about')).ready, false);
	assert.strictEqual(tv.service.starts, 4);
}));

test('wrong settings are explained in the words of the screen', () => withService({}, async tv => {
	await assert.rejects(tv.ask('api/open', 'magnet:?xt=urn:dmid:x'), /^Error: First enter your news server in the settings\.$/);
	for(const [change, re] of [
		[{ host: '' }, /^The news server: the address /], [{ port: 'x' }, /^The news server: the port should be /], [{ connections: 0 }, /^The news server: the number of connections should be a number from 1 to 100$/],
		[{ user: 'a\r\nQUIT' }, /^The news server: the user name /], [{ pass: 'wrong' }, /rejected the login: 481/], [{ port: 1 }, /ECONNREFUSED/], [{ tls: true }, /No encrypted connection to 127\.0\.0\.1 is possible on port \d+/]
	]) await assert.rejects(tv.settings(change), e => e.status === 400 && re.test(e.message), JSON.stringify(change));
	assert.strictEqual((await tv.ask('api/about')).ready, false);
	await assert.rejects(tv.ask('api/server', '{'), e => e.status === 400);
	await tv.settings();
	assert.strictEqual((await tv.ask('api/about')).ready, true);
	const { log } = await tv.ask('api/about');
	assert.ok(!JSON.stringify(log).includes(LOGIN.pass), 'the password does not get into the log');
}));

test('an encrypted connection needs a certificate that can be trusted', async t => {
	const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
	const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { env: Object.assign({ MSYS_NO_PATHCONV: '1' }, process.env) });
	if(made.status !== 0) return t.skip('openssl is not available');
	const roots = path.join(dir, 'service', 'roots.pem'), known = fs.readFileSync(roots, 'utf8');
	assert.ok(known.split('BEGIN CERTIFICATE').length > 100, 'the app has a list of its own, because that of an old TV is old');
	const opts = { tls: { key: fs.readFileSync(key), cert: fs.readFileSync(cert) } };
	await withService(opts, async tv => {
		await assert.rejects(tv.settings({ tls: true }), /self.signed certificate/);
		assert.strictEqual(tv.mock.count.connections, 0, 'the login was not sent');
	});
	fs.appendFileSync(roots, opts.tls.cert);
	try {
		await withService(opts, async tv => {
			await tv.settings({ tls: true });
			assert.strictEqual((await tv.ask('api/about')).ready, true);
		});
	} finally { fs.writeFileSync(roots, known); }
});

test('a film with missing parts arrives whole, wherever the player looks, over few connections', () => withService({}, async tv => {
	const { mock } = tv, data = crypto.randomBytes(4096 * 8 * 10 + 77), link = await tv.upload(data, 'Riff & Hai – 100%.mkv');
	lose(mock, link, 'd', 0, 1, 2, 17, 18, 41, 80);
	lose(mock, link, 'p', 7);
	mock.opts.latency = 5;
	const before = mock.count.connections;
	await tv.settings({ connections: 60 });
	const item = await tv.ask('api/open', dmid.link.format(link));
	assert.deepStrictEqual([item.name, item.size, item.type], ['Riff & Hai – 100%.mkv', data.length, 'video/x-matroska']);
	const get = async range => {
		const r = await request(`http://127.0.0.1:${PORT}${item.path}`, undefined, range && { Range: `bytes=${range}` });
		assert.strictEqual(r.status, range ? 206 : 200);
		assert.deepStrictEqual([r.headers['access-control-allow-origin'], r.headers['cross-origin-resource-policy'], r.headers['accept-ranges']], ['*', 'cross-origin', 'bytes']);
		return r.body;
	};
	const [whole, end, middle] = await Promise.all([get(), get(`${data.length - 5000}-`), get('70000-70999')]);
	assert.ok(whole.equals(data));
	assert.ok(end.equals(data.subarray(-5000)));
	assert.ok(middle.equals(data.subarray(70000, 71000)));
	const { items: [now] } = await tv.ask('api/state');
	assert.strictEqual(now.stats.repaired, 7);
	assert.ok(mock.count.peak <= 20 + 8 + 1, `${mock.count.peak} connections at once`);
	assert.ok(mock.count.connections - before <= 21 + 1);
	// A viewer who leaves in the middle leaves nothing running.
	await new Promise(resolve => {
		const req = http.get(`http://127.0.0.1:${PORT}${item.path}`, { agent: false }, res => res.once('data', () => {
			req.destroy();
			resolve();
		}));
		req.on('error', () => {});
	});
	await sleep(200);
	const { BODY } = mock.count;
	await sleep(200);
	assert.strictEqual(mock.count.BODY, BODY);
}));

test('large groups are repaired within the memory of a TV, and it goes on answering', { timeout: 120000 }, () => withService({}, async tv => {
	const { mock } = tv, cs = 768000, data = crypto.randomBytes(cs * 64 * 2), link = await tv.upload(data, 'large.mkv', { cs, gs: 64, gp: 4, extra: 0 });
	lose(mock, link, 'd', 0, 1, 2, 3, 64, 65, 66, 67);
	await tv.settings({ connections: 20 });
	const item = await tv.ask('api/open', dmid.link.format(link)), hash = crypto.createHash('sha256');
	let over = false, slowest = 0, most = 0;
	const others = (async () => {
		for(; !over; await sleep(20)) {
			const t = performance.now(), { memory } = await tv.ask('api/about');
			slowest = Math.max(slowest, performance.now() - t);
			most = Math.max(most, memory);
		}
	})();
	await new Promise((resolve, reject) => http.get(`http://127.0.0.1:${PORT}${item.path}`, { agent: false }, res => res.on('data', d => hash.update(d)).on('end', resolve).on('error', reject)));
	over = true;
	await others;
	assert.ok(hash.digest().equals(sha256(data)));
	console.log(`# at most ${(most / 1e6).toFixed(0)} MB, slowest answer after ${slowest.toFixed(0)} ms`);
	assert.ok(most < 300e6, `${(most / 1e6).toFixed(0)} MB`);
	assert.ok(slowest < 2000, `an answer took ${slowest.toFixed(0)} ms`);
}));

test('a library with covers, for a page that comes from elsewhere', () => withService({}, async tv => {
	const { library } = dmid, key = library.createKey(), conn = { post: tv.pool(), read: [tv.pool()], posting: { from: 'a <a@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5] };
	const film = await tv.upload(Buffer.from('film'), 'whale.mp4'), jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), crypto.randomBytes(9000)]);
	const cover = Object.assign(await uploadBytes(jpeg, library.COVER_LAYOUT, conn), { dn: 'cover.jpg' });
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Reef', updated: 5, cover: null, details: [], files: [{ title: 'Whale', link: film, cover, details: [], duration: 60 }] }), 0, conn);
	await tv.settings();
	const { id } = await tv.ask('api/open', dmid.link.formatLibrary(library.linkOf(key, 'Reef')));
	const list = await tv.ask(`api/library/${id}`);
	assert.deepStrictEqual([list.title, list.files[0].title], ['Reef', 'Whale']);
	const r = await request(`http://127.0.0.1:${PORT}${list.files[0].cover}`);
	assert.ok(r.body.equals(jpeg));
	assert.deepStrictEqual([r.headers['content-type'], r.headers['access-control-allow-origin']], ['image/jpeg', '*']);
}));

// What the page on the phone does with a text.
const seal = (key, text) => {
	const nonce = crypto.randomBytes(16), secret = sha256(key, 'text'), body = Buffer.from(text), n = Buffer.alloc(4);
	for(let at = 0; at < body.length; at++) {
		n.writeUInt32BE(at >>> 5);
		body[at] ^= sha256(secret, nonce, n)[at % 32];
	}
	return Buffer.concat([nonce, body, crypto.createHmac('sha256', sha256(key, 'seal')).update(nonce).update(body).digest()]).toString('base64');
};
// Opens the door. Resolves to where that is, and the key in it, as text and as bytes.
async function openDoor(tv) {
	const { url } = await tv.ask('api/door', ''), [, where, secret] = /^(http:\/\/[\d.]+:\d+\/)#([\w-]{22})$/.exec(url);
	return { where, secret, key: Buffer.from(secret, 'base64url') };
}

test('the door for a phone', () => withService({}, async tv => {
	const { where, secret, key } = await openDoor(tv);
	assert.ok(!where.includes('127.0.0.1'));
	const page = await request(where);
	assert.strictEqual(page.status, 200);
	const [, nonce] = /script-src 'nonce-([^']+)'/.exec(page.headers['content-security-policy']);
	assert.ok(page.body.includes(`<script nonce="${nonce}">`) && !page.body.includes('NONCE') && !page.body.includes(secret));
	assert.notStrictEqual((await request(where)).headers['content-security-policy'], page.headers['content-security-policy']);
	const send = async text => { const r = await request(where, text); return [r.status, r.body.toString()]; };
	const OLD = [403, 'This page is too old. Scan the code on the TV again.'];

	const devices = dmid.link.formatSync({ v: 1, sync: Buffer.alloc(32, 2), groups: ['alt.binaries.test'], note: 3 });
	assert.deepStrictEqual(await send(seal(key, JSON.stringify({ link: devices }))), [200, 'Sent. The TV asks whether to connect.']);
	assert.deepStrictEqual((await tv.ask('api/given', '')).given, [{ devices }]);
	const link = dmid.link.format({ v: 1, salt: Buffer.alloc(32, 1), xl: 5, cs: 4096, gs: 8, gp: 3, dn: 'a.mp4' }), message = seal(key, JSON.stringify({ link }));
	assert.deepStrictEqual(await send(message), [200, 'Sent. Have a look at the TV.']);
	assert.deepStrictEqual(await send(message), OLD, 'somebody has listened in and says it again');
	assert.deepStrictEqual(await send(seal(crypto.randomBytes(16), '{}')), OLD);
	for(const odd of ['', 'x', 'A'.repeat(64), message.slice(0, -8)]) assert.deepStrictEqual(await send(odd), OLD, odd);
	const changed = Buffer.from(seal(key, JSON.stringify({ link })), 'base64');
	changed[20] ^= 1;
	assert.deepStrictEqual(await send(changed.toString('base64')), OLD);
	assert.strictEqual((await send(seal(key, 'x'.repeat(70000))))[0], 413);
	assert.deepStrictEqual((await send(seal(key, '7'))), [400, 'This page is too old. Scan the code on the TV again.']);
	assert.match((await send(seal(key, '{"link":"http://example.com"}')))[1], /^Not a DMID link/);
	assert.match((await send(seal(key, JSON.stringify({ server: Object.assign({}, tv.given, { pass: 'x' }) }))))[1], /rejected the login/);
	assert.strictEqual((await tv.ask('api/about')).ready, false);
	assert.deepStrictEqual(await send(seal(key, JSON.stringify({ server: tv.given }))), [200, 'It works. The TV uses this news server now.']);
	for(const other of ['api/given', tv.key + '/api/about', '../page/main.js']) assert.strictEqual((await request(where + other)).status, 404);

	const { given, ready } = await tv.ask('api/given', '');
	assert.deepStrictEqual([given.length, given[0].link, given[1].server.pass, ready], [2, link, LOGIN.pass, true]);
	assert.deepStrictEqual((await tv.ask('api/given', '')).given, [], 'only once');

	// If nobody fetches it, it does not pile up (cubic review 6503378412 P2).
	for(let n = 0; n < 20; n++) assert.strictEqual((await send(seal(key, JSON.stringify({ link }))))[0], 200);
	assert.deepStrictEqual(await send(seal(key, JSON.stringify({ link }))), [400, 'The TV has not looked at what you sent before. Is DMID still open there?']);
	assert.strictEqual((await tv.ask('api/given', '')).given.length, 20);
	assert.strictEqual((await send(seal(key, JSON.stringify({ link }))))[0], 200);
	await tv.ask('api/given', '');

	// Shut, it cannot be reached, and a new one has another key. What was still on its way does
	// not count any more (cubic review 6503378412 P2).
	const late = seal(key, JSON.stringify({ link })), { hostname, port } = new URL(where), socket = net.connect(port, hostname);
	const cut = new Promise(resolve => socket.on('error', () => {}).on('close', resolve));
	let answer = '';
	socket.on('data', d => { answer += d; });
	// The answer to "Expect" tells that the request is being read (cubic review 6504241189 P3).
	socket.write(`POST / HTTP/1.1\r\nHost: ${hostname}\r\nExpect: 100-continue\r\nContent-Length: ${late.length}\r\n\r\n${late.slice(0, 50)}`);
	while(!answer) await sleep(10);
	await tv.ask('api/door/shut', '');
	socket.write(late.slice(50));
	await cut;
	assert.strictEqual(answer, 'HTTP/1.1 100 Continue\r\n\r\n');
	assert.deepStrictEqual((await tv.ask('api/given', '')).given, []);
	await assert.rejects(request(where), /ECONNREFUSED/);
	assert.notStrictEqual((await openDoor(tv)).secret, secret);
	assert.deepStrictEqual(await send(seal(key, JSON.stringify({ link }))), OLD);
}));

// The phone says that it did not work, so it must not have (cubic review 6503378412 P2).
test('settings from a phone do not count if the door is shut while they are tried', () => withService({ latency: 200 }, async tv => {
	const { where, key } = await openDoor(tv), sent = assert.rejects(request(where, seal(key, JSON.stringify({ server: tv.given }))));
	while(!tv.mock.sockets.size) await sleep(10);
	// What is not answered yet may be what a test waits for in vain, so it is noted as well (cubic review 5059078832).
	const noted = / POST \S* +asked\n/;
	for(let n = 0; n < 100 && !noted.test(tv.service.said); n++) await sleep(10);
	assert.match(tv.service.said, noted);
	await tv.ask('api/door/shut', '');
	await sent;
	while(tv.mock.sockets.size) await sleep(10);
	assert.strictEqual((await tv.ask('api/about')).ready, false);
	assert.deepStrictEqual((await tv.ask('api/given', '')).given, []);
}));

// Otherwise a wrong path in DMID_TV_NODE would let the tests wait for good (cubic review 6503378412 P2).
test('a Node.js that is not there is told apart from one that takes its time', { timeout: 20000 }, async () => {
	const service = new Service(dir, path.join(dir, 'no-such-node'));
	service.launch([]);
	await service.close();
	assert.match(service.said, /ENOENT/);
});

test('what was watched: brought by the page, told to other devices, and only what is later counts', () => withService({}, async tv => {
	const conn = { post: tv.pool(), read: [tv.pool()], posting: { from: 'a <a@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5] };
	const link = dmid.link.format(await tv.upload(crypto.randomBytes(5000), 'diary.mp4')), id = dmid.link.id(dmid.link.parse(link)), other = new dmid.Keeper({ conn: () => conn, quiet: 20, apart: 20 });
	const none = await tv.ask('api/kept', { entries: [] });
	assert.deepStrictEqual([none.connected, none.problem, none.diary.entries], [false, null, []]);
	await tv.ask('api/kept', { entries: [{ link, title: 'Whale', time: 100, at: 50, duration: 700 }, { link: 'magnet:?xt=urn:dmid:x', title: 'Wrong', time: 1 }, 7] });
	await tv.ask('api/kept', { entries: [{ link, title: 'Old', time: 99, at: 10, duration: 700 }] });
	const [entry, ...more] = (await tv.ask('api/kept')).diary.entries;
	assert.deepStrictEqual([entry, more], [{ link, title: 'Whale', time: 100, at: 50, duration: 700, id }, []]);
	// cubic review 5058286304: what the service does not take is still only in the page, so it has to say that.
	for(const odd of ['', '{', '7', 'null', '{"entries":7}', JSON.stringify({ entries: [], later: 'x'.repeat(5 << 20) })]) {
		await assert.rejects(tv.ask('api/kept', odd), e => e.status === 400, odd.slice(0, 20));
		assert.strictEqual((await tv.ask('api/kept')).diary.entries.length, 1);
	}

	// The title from the library stays if the film is opened by its link.
	await assert.rejects(tv.ask('api/devices', { link: 'magnet:?xt=urn:dmid-sync:x' }), e => e.status === 502);
	await tv.settings();
	await tv.ask('api/open', link);
	await tv.ask('api/diary/' + id, { at: 60, duration: 700, over: true });
	assert.deepStrictEqual((({ title, at }) => [title, at])((await tv.ask('api/kept')).diary.entries[0]), ['Whale', 60]);

	// With another device, whose notes it reads, and which reads its own.
	other.connect(dmid.diary.newLink(['alt.binaries.test']));
	other.watched({ link: dmid.link.parse(link), title: 'Whale, again' }, 90, 700, true);
	const { entries: [ahead] } = other.diary.toJSON();
	ahead.time += 5; // the clocks of two devices are never the same
	other.diary.adopt({ entries: [ahead] });
	await other.sync();
	const met = await tv.ask('api/devices', { link: other.diary.invitation() });
	assert.deepStrictEqual([met.connected, met.diary.entries[0].title, met.diary.entries[0].at], [true, 'Whale, again', 90]);
	await tv.ask('api/diary/' + id, { at: 400, duration: 700, over: true });
	const { diary } = await tv.ask('api/kept');

	// The TV ends the service before it could say so. The next one hears it from the page, and says it.
	await tv.service.end();
	await tv.start();
	assert.deepStrictEqual((await tv.ask('api/kept')).diary.entries, []);
	const back = await tv.ask('api/kept', diary);
	assert.deepStrictEqual([back.connected, back.diary], [true, diary]);
	await tv.settings();
	await tv.ask('api/diary/look', '');
	await other.sync();
	assert.strictEqual(other.diary.get(id).at, 400);
	const apart = await tv.ask('api/devices', { link: null });
	assert.deepStrictEqual([apart.connected, apart.diary.link, apart.diary.entries.length], [false, undefined, 1]);
	await other.close();
}));

test('it says that there is a later version, if it was built to look for one', () => withService({}, async tv => {
	const { library } = dmid, key = library.createKey(), conn = { post: tv.pool(), read: [tv.pool()], posting: { from: 'a <a@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5] };
	const file = async (who, version) => ({ title: version, link: await tv.upload(Buffer.from(version), version + '.wgt'), cover: null, details: [], release: { for: who, version, sha256: crypto.randomBytes(32).toString('hex') } });
	await library.postCatalogue(key, library.formatCatalogue({ title: 'DMID', updated: 5, cover: null, details: [], files: [await file('tv', '1.2.0'), await file('android', '9.0'), await file('tv', '1.10.0')] }), 0, conn);
	await tv.settings();
	const ask = version => tv.ask('api/news', { version });
	assert.deepStrictEqual(await ask('1.1.0'), { version: null }, 'it was not');
	const place = path.join(dir, 'service', 'updates.txt');
	fs.writeFileSync(place, dmid.link.formatLibrary(library.linkOf(key, 'DMID')) + '\n');
	try {
		assert.deepStrictEqual([await ask('1.1.0'), await ask('1.10.0'), await ask('?')], [{ version: '1.10.0' }, { version: null }, { version: null }]);
	} finally { fs.unlinkSync(place); }
}));

test('in the end it tells the other devices first, and then lets go of the lines', async () => { // cubic review 5058286229
	const { Service: Program } = require('../service/main'), service = new Program(PORT + 2, newKey(), () => {}, () => {}), said = [];
	await service.ready;
	service.pools = [{ close: () => said.push('lines') }];
	service.keeper.close = async () => { await new Promise(r => setTimeout(r, 50)); said.push('told'); };
	await service.close();
	assert.deepStrictEqual(said, ['told', 'lines']);
});

test('it is only over once it has said all it has to say', async t => { // cubic review 5058775931
	t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
	const program = require('../service/main'), { close } = program.Service.prototype, said = [], given = { key: newKey(), port: String(PORT + 3) };
	let over;
	const exit = new Promise(resolve => { over = resolve; });
	global.tizen = { application: { getCurrentApplication: () => ({
		getRequestedAppControl: () => ({ appControl: { data: Object.keys(given).map(key => ({ key, value: [given[key]] })) } }),
		exit() { said.push('over'); over(); }
	}) } };
	program.Service.prototype.close = async function() {
		await close.call(this);
		await new Promise(resolve => setTimeout(resolve, 50));
		said.push('told');
	};
	t.after(() => {
		program.onExit();
		program.Service.prototype.close = close;
		delete global.tizen;
	});
	program.onRequest();
	t.mock.timers.tick(11 * 60000);
	await exit;
	assert.deepStrictEqual(said, ['told', 'over']);
});

test('it ends itself when nobody needs it', async t => {
	t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
	const { Service: Program } = require('../service/main');
	let quit = 0;
	const service = new Program(PORT + 1, newKey(), () => { quit++; }, () => {});
	t.after(() => service.close());
	await service.ready;
	t.mock.timers.tick(9 * 60000);
	assert.strictEqual(quit, 0);
	service.server.items.set('x', { active: 1, versions: [] }); // a film is being read
	t.mock.timers.tick(60 * 60000);
	assert.strictEqual(quit, 0);
	service.server.items.clear();
	Object.defineProperty(service.keeper, 'busy', { value: true, configurable: true }); // the other devices still have to be told
	t.mock.timers.tick(60 * 60000);
	assert.strictEqual(quit, 0);
	delete service.keeper.busy;
	t.mock.timers.tick(9 * 60000);
	assert.strictEqual(quit, 0);
	t.mock.timers.tick(2 * 60000);
	assert.ok(quit > 0);
});
