"use strict";

// Libraries as a drive. Run: node test/e2e-dmid-drive.js
//
// The first part talks to the NFS server and to the Windows side directly, so it runs everywhere.
// The second opens a real drive and reads it like any program does. That needs macOS, Windows with
// WinFsp, or Linux as root with mount.nfs; it is skipped elsewhere, unless DMID_REQUIRE_DRIVE=1.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { execFile, execFileSync, spawn } = require('child_process');
const { promisify } = require('util');
const dmid = require('../lib/dmid');
const { NfsServer } = require('../lib/dmid/drive/nfs');
const { Partner, KIND, STATUS, findWinFsp, shown, real } = require('../lib/dmid/drive/windows');
const { Files } = require('../lib/dmid/drive/files');
const { inMounts } = require('../lib/dmid/drive/posix');
const { uploadBytes } = require('../lib/dmid/poster');
const { MockNntp } = require('./support/mock-nntp');
const { NfsClient, u32, u64, opaque } = require('./support/nfs-client');

const { library } = dmid, { LibrariesVolume, MemoryVolume } = dmid.drive;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const posting = { from: 'test <test@example.com>', groups: ['alt.binaries.test'] };
const SMALL = { cs: 4096, gs: 4, gp: 2 };

async function news(t, opts, poolOpts) {
	const mock = await new MockNntp(opts).start(), pool = new dmid.Pool(mock.config(), poolOpts);
	t.after(async () => { pool.close(); await mock.stop(); });
	const conn = { post: pool, read: [pool], posting, retryDelay: 5, verifyDelays: [5, 10] };
	// files: { name: size, or [size, more about it] }. Returns { link, data: Map name -> content, links }
	const publish = async (title, files, key, revision) => {
		const list = [], data = new Map(), links = new Map();
		for(const [name, what] of Object.entries(files)) {
			const [size, more] = [].concat(what), content = crypto.randomBytes(size), link = Object.assign({}, await uploadBytes(content, SMALL, conn), { dn: name.replace(/#\d+$/, '') });
			data.set(name, content);
			links.set(name, link);
			list.push(Object.assign({ title: name, link, details: [], duration: 0 }, more));
		}
		return Object.assign(await repost(title, list, key || library.createKey(), revision || 0), { data, links, list });
	};
	const repost = async (title, list, key, revision) => {
		const link = Object.assign(library.linkOf(key, title));
		await library.postHead(key, await library.postList(library.formatCatalogue({ title, updated: 1760000000 + revision, details: [], files: list }), conn), revision, conn);
		return { link, key };
	};
	return { mock, pool, conn, publish, repost };
}
const lose = (mock, link, type, indexes) => {
	const s = new dmid.Sealer(link);
	for(const i of indexes) for(let a = 0; a < 5; a++) mock.articles.delete(s.messageId(type, i, a));
};
// A volume over the NFS server, with a client
async function serve(t, volume, opts) {
	const logged = [], server = new NfsServer(volume, { log: m => logged.push(m) }), port = await server.listen(), client = new NfsClient(port, opts);
	t.after(async () => { client.close(); await server.close(); });
	return { server, port, client, logged, root: await client.mount(server.path) };
}
const failsWith = (promise, status) => assert.rejects(promise, e => { assert.strictEqual(e.status, status, e.stack); return true; });

// --- NFS

const many = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`${'a long name '.repeat(i % 12)}${i}.txt`, Buffer.from(`number ${i}`)]));
const big = crypto.randomBytes(3e6 + 17);
const tree = () => ({ 'Übersicht ä.txt': Buffer.from('hello'), 'big.bin': big, Many: many, Empty: {}, a: { b: { 'nothing.txt': Buffer.alloc(0) } } });

test('NFS: folders, attributes and files', async t => {
	const volume = new MemoryVolume('Test', tree()), { client, root, logged } = await serve(t, volume);
	const top = await client.list(root);
	assert.deepStrictEqual(top.map(e => [e.name, e.stat.folder]), [['.', true], ['..', true], ['Übersicht ä.txt', false], ['big.bin', false], ['Many', true], ['Empty', true], ['a', true]]);
	const at = name => top.find(e => e.name === name);
	assert.strictEqual(at('big.bin').stat.size, big.length);
	assert.strictEqual(at('big.bin').stat.mtime, volume.time / 1000);
	// Only for whoever mounted it, and nothing can be started or changed.
	assert.deepStrictEqual([at('big.bin').stat.mode, at('Many').stat.mode, at('big.bin').stat.uid], [0o400, 0o500, Math.max(0, os.userInfo().uid)]);
	assert.strictEqual(new Set(top.slice(2).map(e => e.number)).size, 5);
	assert.deepStrictEqual((await client.stat(at('big.bin').handle)), at('big.bin').stat);

	for(const opts of [{}, { plus: false }, { size: 1024 }, { size: 65536 }]) {
		const all = (await client.list(at('Many').handle, opts)).map(e => e.name);
		assert.deepStrictEqual(all, ['.', '..', ...Object.keys(many)], JSON.stringify(opts));
	}
	assert.deepStrictEqual((await client.list(at('Empty').handle)).map(e => e.name), ['.', '..']);
	assert.ok((await client.readAll(at('big.bin').handle, big.length)).equals(big));
	const nothing = await client.walk(root, 'a/b/nothing.txt');
	assert.strictEqual(nothing.stat.size, 0);
	assert.deepStrictEqual(await client.readAt(nothing.handle, 0, 100), { data: Buffer.alloc(0), end: true });

	// At and behind the end
	const file = at('big.bin').handle;
	assert.deepStrictEqual(await client.readAt(file, big.length - 5, 100), { data: big.subarray(-5), end: true });
	assert.deepStrictEqual(await client.readAt(file, big.length + 5, 100), { data: Buffer.alloc(0), end: true });
	assert.deepStrictEqual(await client.readAt(file, 2n ** 63n, 100), { data: Buffer.alloc(0), end: true });

	// Folders above
	const b = await client.walk(root, 'a/b');
	assert.deepStrictEqual((await client.lookup(b.handle, '..')).handle, at('a').handle);
	assert.deepStrictEqual((await client.lookup(root, '..')).handle, root);
	assert.deepStrictEqual((await client.lookup(root, '.')).handle, root);

	await failsWith(client.lookup(root, 'none'), 2);
	await failsWith(client.lookup(file, 'none'), 20);
	await failsWith(client.list(file), 20);
	await failsWith(client.readAt(root, 0, 10), 21);
	assert.deepStrictEqual(logged, []);
});

test('NFS: nothing can be changed', async t => {
	const { client, root } = await serve(t, new MemoryVolume('Test', tree())), file = (await client.lookup(root, 'big.bin')).handle, name = opaque('new'), at = Buffer.concat([opaque(root), name]);
	const calls = { 2: opaque(file), 7: Buffer.concat([opaque(file), u64(0), u32(1), u32(0), opaque('x')]), 8: at, 9: at, 10: at, 11: at, 12: at, 13: at, 14: Buffer.concat([at, at]), 15: Buffer.concat([opaque(file), at]), 21: opaque(file) };
	for(const [procedure, body] of Object.entries(calls)) await failsWith(client.nfs(Number(procedure), body), 30);
	// ACCESS says so before somebody tries: of read, look up, change, extend, delete and execute
	const access = async handle => { const input = await client.nfs(4, opaque(handle), u32(63)); input.maybe(); return input.u32(); };
	assert.deepStrictEqual([await access(file), await access(root)], [1, 3]);
});

test('NFS: only for whoever knows the way in, and only until it is mounted', async t => {
	const { server, client, root, port } = await serve(t, new MemoryVolume('Test', tree())), refused = { status: 13 };
	await assert.rejects(client.mount('/'), refused);
	await assert.rejects(client.mount(server.path.slice(0, -1)), refused);
	await assert.rejects(client.mount(server.path + 'x'), refused);
	server.lock();
	await assert.rejects(client.mount(server.path), refused);
	assert.ok((await client.stat(root)).folder, 'what is mounted goes on');
	// Handles cannot be made up: they hold a secret.
	const other = Buffer.from(root);
	other[3] ^= 1;
	for(const handle of [other, root.subarray(0, 16), root.subarray(16), Buffer.alloc(0), Buffer.alloc(64)]) await failsWith(client.stat(handle), 10001);
	const unknown = Buffer.from(root);
	unknown[20] ^= 1;
	await failsWith(client.stat(unknown), 70);
	assert.strictEqual(server.server.address().address, '127.0.0.1');
	assert.strictEqual(server.server.address().port, port);
});

test('NFS: calls in pieces, unknown calls and nonsense', async t => {
	const volume = new MemoryVolume('Test', tree()), { server, client, root, port } = await serve(t, volume, { fragment: 7 });
	assert.ok((await client.readAll((await client.lookup(root, 'big.bin')).handle, big.length)).equals(big));
	for(const [program, version, procedure, state] of [[100000, 2, 4, 1], [100003, 4, 1, 2], [100005, 1, 1, 2], [100003, 3, 99, 3]])
		await assert.rejects(client.call(program, version, procedure), { state });
	await client.call(100003, 3, 0); // NULL
	const handle = opaque(root), head = Buffer.concat([u32(1), u32(0), u32(2), u32(100003), u32(3)]);
	for(const bad of [Buffer.from('GET / HTTP/1.1\r\n\r\n'), u32(0xffffffff), Buffer.concat([u32(0x80000004), u32(1)]), u32(0) /* cubic review 5065118063: pieces with nothing in them */,
		Buffer.concat([u32(0x80000000 + 28), head, u32(1), u32(0)]), Buffer.concat([u32(0x80000000 + 40), head, u32(1), u32(0), u32(0), u32(0), u32(0xffffff)])]) {
		const c = new NfsClient(port);
		c.raw(bad);
		await Promise.race([c.closed, wait(3000).then(() => assert.fail(`still open after ${bad.toString('hex')}`))]);
	}
	assert.ok((await client.nfs(1, handle)).attributes().folder, 'others are not disturbed');
	assert.strictEqual(server.sockets.size, 1);
});

// --- Libraries

const shows = async (client, handle) => {
	const out = {};
	for(const e of (await client.list(handle)).slice(2)) out[e.name] = e.stat.folder ? await shows(client, e.handle) : e.stat.size;
	return out;
};

test('libraries: several on one drive, in folders', async t => {
	const { pool, publish } = await news(t);
	const one = await publish('Our things: 2026', {
		'show.s01e01.mkv': [5000, { series: 'The Show', season: 1, episode: 1 }], 'show.s01e02.mkv': [6000, { series: 'The Show', season: 1, episode: 2 }],
		'show.special.mkv': [100, { series: 'the show', season: 0 }], 'odd.mkv': [100, { series: 'Odd/One' }],
		'film.mp4': [20000, { date: '2026-05-03T14:22:05' }], 'film.mp4#2': 300, 'FILM.mp4': 301,
		'01 Song.flac': [9000, { series: 'Album', artist: 'Singer' }], 'loose.mp3': 10, 'manual.pdf': 12345, 'setup.exe': 50, 'no ending': 1
	});
	const two = await publish('Our things: 2026', { 'readme.txt': 5 }), three = await publish('', { 'x.bin': 5 });
	const changes = [], volume = new LibrariesVolume([pool], { name: 'Mine', onchange: c => changes.push(...c) }), { client, root, logged } = await serve(t, volume);
	t.after(() => volume.close());
	assert.deepStrictEqual([one, two, three].map(l => volume.add(dmid.link.formatLibrary(l.link))), ['Our things_ 2026', 'Our things_ 2026 (2)', 'Library']);
	assert.strictEqual(volume.add(one.link), 'Our things_ 2026', 'the same one again is no second folder');
	assert.deepStrictEqual(changes.splice(0), [{ added: true, name: 'Our things_ 2026' }, { added: true, name: 'Our things_ 2026 (2)' }, { added: true, name: 'Library' }]);

	const found = await shows(client, root), films = found['Our things_ 2026'].Movies;
	assert.deepStrictEqual(Object.values(films).sort((a, b) => a - b), [300, 301, 20000]);
	assert.strictEqual(new Set(Object.keys(films).map(n => n.toUpperCase())).size, 3, 'also different on Windows');
	delete found['Our things_ 2026'].Movies;
	assert.deepStrictEqual(found, {
		'Our things_ 2026': {
			TV: { 'The Show': { 'Season 01': { 'show.s01e01.mkv': 5000, 'show.s01e02.mkv': 6000 }, Specials: { 'show.special.mkv': 100 } }, Odd_One: { 'odd.mkv': 100 } },
			Music: { Singer: { Album: { '01 Song.flac': 9000 } }, 'loose.mp3': 10 },
			Other: { 'manual.pdf': 12345, 'setup.exe': 50, 'no ending': 1 }
		},
		'Our things_ 2026 (2)': { Other: { 'readme.txt': 5 } }, Library: { Other: { 'x.bin': 5 } }
	});
	for(const [name, where] of [['manual.pdf', 'Other/manual.pdf'], ['show.s01e02.mkv', 'TV/The Show/Season 01/show.s01e02.mkv'], ['01 Song.flac', 'Music/Singer/Album/01 Song.flac']]) {
		const { handle, stat } = await client.walk(root, `Our things_ 2026/${where}`);
		assert.ok((await client.readAll(handle, stat.size, { piece: 1000 })).equals(one.data.get(name)), name);
	}
	const film = Object.entries(films).find(([, size]) => size === 20000)[0];
	assert.strictEqual((await client.walk(root, `Our things_ 2026/Movies/${film}`)).stat.mtime, Date.UTC(2026, 4, 3, 14, 22, 5) / 1000);
	assert.strictEqual((await client.walk(root, 'Library')).stat.mtime, 1760000000);
	const { bytes, files } = volume.totals();
	assert.deepStrictEqual([bytes, files], [[one, two, three].reduce((n, l) => n + [...l.data.values()].reduce((m, d) => m + d.length, 0), 0), 14]);

	// Taken off while it is in use
	const pdf = (await client.walk(root, 'Our things_ 2026/Other/manual.pdf')).handle;
	assert.ok(volume.remove('Our things_ 2026') && !volume.remove('nothing'));
	assert.deepStrictEqual(changes, [{ added: false, name: 'Our things_ 2026' }]);
	assert.deepStrictEqual(Object.keys(await shows(client, root)), ['Our things_ 2026 (2)', 'Library']);
	await failsWith(client.stat(pdf), 70);
	assert.deepStrictEqual(logged, []);
});

test('libraries: folders of the owner, with many small files', async t => {
	const { mock, pool, conn } = await news(t), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-drive-')), lib = path.join(dir, 'archive.json'), files = {}, old = new Date(1.7e12);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const write = (name, data) => {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), data);
		fs.utimesSync(path.join(dir, name), old, old);
		files[name] = data;
	};
	for(let i = 0; i < 2600; i++) write(`Archive/many/${i}.txt`, Buffer.from(`file ${i}`));
	for(let i = 0; i < 40; i++) write(`Archive/pictures/${i % 4}/${i}.jpg`, crypto.randomBytes(20000 + i));
	write('Archive/Read Me.txt', Buffer.from('hello'));
	write('Archive/empty', Buffer.alloc(0));
	write('Movies/film.mkv', crypto.randomBytes(200000));
	await dmid.curate.create(lib, { title: 'Archive' });
	const l = await dmid.curate.load(lib), film = Object.assign({}, await uploadBytes(crypto.randomBytes(5000), SMALL, conn), { dn: 'listed.mp4' });
	dmid.curate.addFolder(l, lib, path.join(dir, 'Archive'));
	dmid.curate.addFolder(l, lib, path.join(dir, 'Movies'));
	l.files.push({ title: 'Listed', link: dmid.link.format(film), cover: 'none' });
	await dmid.curate.save(lib, l);
	const publish = () => dmid.curate.publish(lib, conn, { sizes: { big: 150000, pack: { bytes: 300000, files: 5000 } } });
	await publish();

	const volume = new LibrariesVolume([pool]), { client, root, logged } = await serve(t, volume);
	t.after(() => volume.close());
	volume.add(dmid.curate.linkOf(l));
	const names = async (where, opts) => (await client.list((await client.walk(root, where)).handle, opts)).map(e => e.name).slice(2);
	assert.deepStrictEqual(await names('Archive'), ['Movies (2)', 'Archive', 'Movies'], 'a section does not hide a folder of the owner');
	assert.deepStrictEqual([await names('Archive/Movies'), await names('Archive/Movies (2)')], [['film.mkv'], ['listed.mp4']]);
	assert.deepStrictEqual(await names('Archive/Archive'), ['empty', 'many', 'pictures', 'Read Me.txt']);
	const all = Array.from({ length: 2600 }, (_, i) => `${i}.txt`).sort();
	for(const opts of [{}, { plus: false }, { size: 1024 }]) assert.deepStrictEqual(await names('Archive/Archive/many', opts), all, JSON.stringify(opts));
	const whole = async name => {
		const { handle, stat } = await client.walk(root, 'Archive/' + name);
		assert.strictEqual(stat.mtime, 1.7e9);
		return client.readAll(handle, stat.size, { piece: 7000 });
	};
	for(const name of ['Archive/many/0.txt', 'Archive/many/2599.txt', 'Archive/pictures/3/39.jpg', 'Archive/Read Me.txt', 'Archive/empty', 'Movies/film.mkv']) assert.ok((await whole(name)).equals(files[name]), name);
	const before = mock.count.BODY;
	for(let i = 1000; i < 1100; i++) assert.ok((await whole(`Archive/many/${i}.txt`)).equals(files[`Archive/many/${i}.txt`]));
	assert.ok(mock.count.BODY - before < 5, `${mock.count.BODY - before} articles for 100 files that are next to each other`);
	assert.deepStrictEqual(volume.totals(), { bytes: Object.values(files).reduce((n, d) => n + d.length, 5000), files: Object.keys(files).length + 1 });

	// Windows does not care about capital letters, macOS does.
	const upper = { anyCase: true }, archive = await volume.find(await volume.find(volume.root(), 'archive', upper), 'ARCHIVE', upper);
	assert.strictEqual((await volume.find(archive, 'READ ME.TXT', upper)).size, 5);
	await failsWith(client.walk(root, 'Archive/Archive/read me.txt'), 2);
	const up = async where => (await client.lookup((await client.walk(root, where)).handle, '..')).stat.number, number = async where => (await client.walk(root, where)).stat.number;
	assert.strictEqual(await up('Archive/Archive/pictures/3'), await number('Archive/Archive/pictures'));
	assert.strictEqual(await up('Archive/Movies'), await number('Archive'));

	// The owner changes something. What was open stays open, and whoever is in the middle of a long folder sees the rest of it as it was.
	const last = await client.walk(root, 'Archive/Archive/many/2599.txt'), gone = await client.walk(root, 'Archive/Archive/many/2000.txt');
	const [{ shelf }] = volume.shelves.values(), folder = await volume.find(archive, 'many'), first = await volume.list(folder, 0, 1000), was = first.version;
	for(let i = 0; i < 50; i++) write(`Archive/a new one/${i}.txt`, Buffer.from('new'));
	fs.unlinkSync(path.join(dir, 'Archive/many/2000.txt'));
	await publish();
	shelf.looked = 0;
	await names('Archive');
	const version = async () => (await volume.list(folder, 0, 1)).version;
	for(let i = 0; i < 100 && await version() === was; i++) await wait(20);
	assert.notStrictEqual(await version(), was);
	const second = await volume.list(folder, first.entries[999].next, 1000, { version: was }), rest = await volume.list(folder, second.entries[999].next, 5000, { version: second.version });
	assert.strictEqual(second.version, was, 'or the third part would be from another list');
	assert.deepStrictEqual([...first.entries, ...second.entries, ...rest.entries].map(e => e.name), all);
	await assert.rejects(volume.list(folder, first.entries[999].next, 10, { version: 99n }), { code: 'DMID_AGAIN' });
	assert.strictEqual((await client.readAll(last.handle, last.stat.size)).toString(), 'file 2599');
	assert.strictEqual((await client.stat(last.handle)).number, last.stat.number);
	await failsWith(client.stat(gone.handle), 70);
	assert.strictEqual((await names('Archive/Archive/a new one')).length, 50);

	// Lost articles of such an upload are made up for by its repair data.
	const { item } = await volume.find(await volume.find(await volume.find(archive, 'pictures'), '2'), '2.jpg');
	volume.files.close();
	lose(mock, item.link, 'd', [0]);
	assert.ok((await whole('Archive/pictures/2/2.jpg')).equals(files['Archive/pictures/2/2.jpg']));
	assert.deepStrictEqual(logged, []);
});

// cubic reviews 5065156402 and 5065156445
test('libraries: names that only differ in capital letters, and folders of the owner that are called like sections', { skip: process.platform !== 'linux' && 'only Linux tells such names apart' }, async t => {
	const { pool, conn } = await news(t), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-drive-')), lib = path.join(dir, 'archive.json');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const own = ['Case/FOO.txt', 'Case/Foo.txt', 'Case/foo (2).txt', 'Case/foo.txt', 'Case/other.txt', 'Case/DATA/a', 'Case/data/b', 'Movies/x', 'Movies (2)/y'];
	for(const name of own) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), name);
	}
	await dmid.curate.create(lib, { title: 'Archive' });
	const l = await dmid.curate.load(lib), film = Object.assign({}, await uploadBytes(crypto.randomBytes(5000), SMALL, conn), { dn: 'listed.mp4' });
	for(const name of ['Case', 'Movies', 'Movies (2)']) dmid.curate.addFolder(l, lib, path.join(dir, name));
	l.files.push({ title: 'Listed', link: dmid.link.format(film), cover: 'none' });
	await dmid.curate.save(lib, l);
	await dmid.curate.publish(lib, conn, {});
	const volume = new LibrariesVolume([pool]), { client, root, logged } = await serve(t, volume);
	t.after(() => volume.close());
	volume.add(dmid.curate.linkOf(l));
	const names = async where => (await client.list((await client.walk(root, where)).handle)).map(e => e.name).slice(2);
	assert.deepStrictEqual(await names('Archive'), ['Movies (3)', 'Case', 'Movies', 'Movies (2)']);
	assert.deepStrictEqual([await names('Archive/Movies'), await names('Archive/Movies (2)'), await names('Archive/Movies (3)')], [['x'], ['y'], ['listed.mp4']]);

	const there = ['DATA', 'data (2)', 'foo (2).txt', 'FOO.txt', 'Foo (3).txt', 'foo (4).txt', 'other.txt'];
	assert.deepStrictEqual(await names('Archive/Case'), there);
	const upper = { anyCase: true }, folder = await volume.find(await volume.find(volume.root(), 'Archive'), 'Case');
	for(const piece of [1, 2, 3]) { // somebody who reads it in pieces gets the same names
		const got = [];
		for(let from = 0, version; ;) {
			const part = await volume.list(folder, from, piece, version ? { version } : undefined);
			got.push(...part.entries.map(e => e.name));
			if(part.end) break;
			from = part.entries[part.entries.length - 1].next;
			version = part.version;
		}
		assert.deepStrictEqual(got, there);
	}
	const content = async node => String(await volume.read(node, 0, node.size));
	for(const [name, original] of [['FOO.txt', 'FOO.txt'], ['Foo (3).txt', 'Foo.txt'], ['foo (4).txt', 'foo.txt'], ['foo (2).txt', 'foo (2).txt'], ['other.txt', 'other.txt']]) {
		assert.strictEqual(await content(await volume.find(folder, name)), 'Case/' + original);
		assert.strictEqual(await content(await volume.find(folder, name.toUpperCase(), upper)), 'Case/' + original, name);
	}
	assert.deepStrictEqual([await names('Archive/Case/DATA'), await names('Archive/Case/data (2)')], [['a'], ['b']]);
	for(const name of ['foo.txt', 'data', 'foo (3).txt', 'foo (5).txt', 'other (2).txt', '(2)', ' (2)']) assert.strictEqual(await volume.find(folder, name), null, name);
	assert.deepStrictEqual(logged, []);
});

test('libraries: a change by the owner shows up, and files that stay keep their identity', async t => {
	const { pool, publish, repost } = await news(t), lib = await publish('Shared', { 'a.txt': 10, 'b.txt': 20 });
	const volume = new LibrariesVolume([pool]), { client, root } = await serve(t, volume);
	t.after(() => volume.close());
	const folder = volume.add(lib.link), names = async () => Object.keys(await shows(client, (await client.walk(root, `${folder}/Other`)).handle));
	assert.deepStrictEqual(await names(), ['a.txt', 'b.txt']);
	const a = (await client.walk(root, `${folder}/Other/a.txt`)).handle, b = (await client.walk(root, `${folder}/Other/b.txt`)).handle, other = (await client.walk(root, `${folder}/Other`)).handle;
	const { list } = await publish('Shared', { 'c.txt': 30 });
	await repost('Shared', [lib.list[1], list[0]], lib.key, 1);
	await volume.check(folder);
	assert.deepStrictEqual(await names(), ['b.txt', 'c.txt']);
	assert.ok((await client.readAll(b, 20)).equals(lib.data.get('b.txt')), 'a program that has it open can go on');
	assert.strictEqual((await client.list(other)).length, 4);
	await failsWith(client.stat(a), 70);
});

// cubic review 5065117968
test('libraries: whoever is in the middle of a folder sees the rest of it as it was, or has to begin again', async t => {
	const names = n => Object.fromEntries(Array.from({ length: n }, (_, i) => [`file ${String(i).padStart(3, '0')}.txt`, 1]));
	const { pool, publish, repost } = await news(t), lib = await publish('Shared', names(60)), volume = new LibrariesVolume([pool]), { client, root } = await serve(t, volume);
	t.after(() => volume.close());
	const folder = volume.add(lib.link), other = (await client.walk(root, `${folder}/Other`)).handle, all = Object.keys(names(60));
	const { list: [first] } = await publish('Shared', { 'a first one.txt': 2 });
	let revision = 0, list = lib.list;
	const change = async now => { list = now; await repost('Shared', list, lib.key, ++revision); await volume.check(folder); };
	const read = async between => { let parts = 0; const got = await client.list(other, { size: 512, between: () => between(++parts) }); assert.ok(parts > 2, `${parts} parts`); return got.slice(2).map(e => e.name); };
	assert.deepStrictEqual(await read(async part => { if(part === 1) await change([first, ...list.slice(10)]); }), all);
	assert.deepStrictEqual(await read(() => {}), ['a first one.txt', ...all.slice(10)], 'and the new one the next time');
	await failsWith(read(async part => { if(part === 1) for(const n of [20, 30]) await change([first, ...lib.list.slice(n)]); }), 10003);
	assert.deepStrictEqual(await read(() => {}), ['a first one.txt', ...all.slice(30)]);
	// Another library that comes or goes meanwhile
	const more = await Promise.all(['B', 'A', 'C'].map(n => publish(n, { 'x.bin': 1 })));
	volume.add(more[0].link);
	const top = volume.root(), begun = await volume.list(top, 0, 1);
	volume.add(more[1].link);
	volume.remove(folder);
	volume.add(more[2].link);
	assert.deepStrictEqual([begun.entries[0].name, begun.end, (await volume.list(top, begun.entries[0].next, 9)).entries.map(e => e.name)], [folder, false, ['B', 'A', 'C']]);
});

test('libraries: long lists are read in parts, and only those of what is looked at', async t => {
	// Where a list is cut goes by the links. With new ones each time there was only one part of each kind now and then.
	const { mock, pool, conn } = await news(t), key = library.createKey(), fake = i => Object.assign(dmid.link.create({ xl: 1000 + i, dn: `file ${i}.bin` }), { salt: crypto.createHash('sha256').update(`long ${i}`).digest() });
	const files = Array.from({ length: 6000 }, (_, i) => ({ title: `f${i}`, link: Object.assign(fake(i), i % 2 ? { dn: `film ${i}.mp4` } : {}), details: [], duration: 0 }));
	const parts = await Promise.all(library.splitFiles(files).map(async p => { const { catalogue, hash } = await library.postList(p.text, conn); return { category: p.category, files: p.files, link: catalogue, hash }; }));
	assert.ok(parts.length > 2);
	const link = library.linkOf(key, 'Long');
	await library.postHead(key, await library.postList(library.formatCatalogue({ title: 'Long', updated: 1, details: [], files: [], parts }), conn), 0, conn);
	const volume = new LibrariesVolume([pool], { patience: 0 }), { client, root } = await serve(t, volume);
	t.after(() => volume.close());
	volume.add(link);
	const before = mock.count.BODY, top = await client.list((await client.walk(root, 'Long')).handle), look = mock.count.BODY - before;
	assert.deepStrictEqual(top.slice(2).map(e => e.name), ['Movies', 'Other']);
	assert.strictEqual((await client.list(top[2].handle)).length, 3002);
	const film = mock.count.BODY - before - look;
	assert.ok(film > 0);
	await client.list(top[2].handle);
	assert.strictEqual(mock.count.BODY - before - look, film, 'not read twice');
	// A part that cannot be read must not look as if there were fewer files.
	for(const p of parts.filter(p => p.category === 'other').slice(0, 1)) lose(mock, p.link, 'd', Array.from({ length: new dmid.Layout(p.link).chunks }, (_, i) => i)), lose(mock, p.link, 'p', Array.from({ length: 200 }, (_, i) => i));
	await failsWith(client.list(top[3].handle), 5);
	assert.strictEqual((await client.list(top[2].handle)).length, 3002);
});

test('libraries: what is lost is repaired or an error, never zeros', async t => {
	const { mock, pool, publish } = await news(t), lib = await publish('L', { 'a.bin': 100000 }), link = lib.links.get('a.bin'), data = lib.data.get('a.bin');
	const volume = new LibrariesVolume([pool]), { client, root, logged } = await serve(t, volume);
	t.after(() => volume.close());
	lose(mock, link, 'd', [0, 5, 9, 10]); // at most two of each group
	volume.add(lib.link);
	const { handle, stat } = await client.walk(root, 'L/Other/a.bin');
	assert.ok((await client.readAll(handle, stat.size, { piece: 5000 })).equals(data));
	volume.files.close(); // forget it
	lose(mock, link, 'd', [11]);
	await failsWith(client.readAt(handle, 9 * 4096, 100), 5);
	assert.match(logged.join(), /cannot be recovered/);
	assert.ok((await client.readAt(handle, 0, 100)).data.equals(data.subarray(0, 100)), 'the rest can still be read');
});

test('libraries: a server that cannot be reached makes programs wait, and is no reason to say that something is gone', async t => {
	const { mock, pool, publish } = await news(t, {}, { timeout: 300, maxConnectFailures: 1 }), lib = await publish('L', { 'a.bin': 50000 });
	const volume = new LibrariesVolume([pool], { patience: 8000 }), { client, root } = await serve(t, volume);
	t.after(() => volume.close());
	const { port } = mock, folder = volume.add(lib.link);
	const away = async () => { mock.disconnectAll(); await new Promise(resolve => mock.server.close(resolve)); };
	const back = () => new Promise(resolve => mock.server.listen(port, '127.0.0.1', resolve));
	await away();
	const listing = client.walk(root, `${folder}/Other/a.bin`);
	assert.strictEqual(await Promise.race([listing, wait(700)]), undefined, 'it waits');
	await back();
	const { handle } = await listing;
	await away();
	const reading = client.readAll(handle, 50000);
	assert.strictEqual(await Promise.race([reading, wait(700)]), undefined, 'it waits');
	await back();
	assert.ok((await reading).equals(lib.data.get('a.bin')));
	volume.patience = 0;
	volume.files.close();
	await away();
	await failsWith(client.readAt(handle, 0, 10), 5);
	assert.strictEqual((await client.list((await client.walk(root, `${folder}/Other`)).handle)).length, 3, 'the folder stays as it is');
	const other = new LibrariesVolume([pool], { patience: 0 }), s = await serve(t, other);
	t.after(() => other.close());
	other.add(lib.link);
	await failsWith(s.client.walk(s.root, `${folder}/Other`), 5);
	await back();
	other.patience = 8000; // the connection may need a moment
	assert.ok(await s.client.walk(s.root, `${folder}/Other`));
});

test('files: whoever reads on gets more and more read ahead, whoever only looks does not', async t => {
	const { mock, pool, conn } = await news(t), size = 4096 * 200, data = crypto.randomBytes(size), link = await uploadBytes(data, SMALL, conn);
	const files = new Files([pool], {}), fetched = async fn => { const before = mock.count.BODY; await fn(); await wait(50); return mock.count.BODY - before; };
	t.after(() => files.close());
	const read = async (at, n) => assert.ok((await files.read('k', link, at, n)).equals(data.subarray(at, at + n)));
	assert.strictEqual(await fetched(() => read(100, 200)), 1);
	assert.strictEqual(await fetched(() => read(size - 100, 100)), 1);
	assert.strictEqual(await fetched(() => read(50 * 4096, 10)), 1);
	const steps = [];
	for(let i = 1; i < 5; i++) steps.push(await fetched(() => read(i * 4096, 4096)));
	assert.ok(steps[0] >= 2 && steps[1] >= 2, `reads ahead: ${steps}`);
	assert.strictEqual(await fetched(() => read(5 * 4096, 4096)) <= files.open.get('k').reader.ahead, true);
	// In any order, as the kernel asks for it, everything is still fetched just once.
	files.close();
	const all = await fetched(async () => {
		const at = Array.from({ length: size / 1024 }, (_, i) => i * 1024);
		for(let i = 0; i < at.length; i += 16) await Promise.all(at.slice(i, i + 16).sort((a, b) => (a * 7919) % 97 - (b * 7919) % 97).map(o => read(o, 1024)));
	});
	assert.strictEqual(all, 200);
});

// cubic review 5065118019, and 5065118072 at the end
test('files: whoever reads at one place more than are followed takes the place of the one that is longest ago', async t => {
	const { pool, conn } = await news(t), data = crypto.randomBytes(4096 * 400), link = await uploadBytes(data, SMALL, conn), files = new Files([pool], {});
	const at = chunk => files.read('k', link, chunk * 4096, 4096);
	for(const chunk of [10, 80, 150, 220]) await at(chunk);
	const { places } = files.open.get('k'), four = places.slice();
	await at(300);
	const fifth = files.open.get('k').places.find(p => !four.includes(p));
	assert.ok(fifth && !fifth.ctl.signal.aborted, 'it is followed');
	assert.deepStrictEqual(four.map(p => p.ctl.signal.aborted), [true, false, false, false]);
	await at(301);
	assert.ok(files.open.get('k').places.includes(fifth) && fifth.ahead > 0, 'and gets something read ahead');
	files.close();
	assert.strictEqual(files.timer, null);
	await at(5);
	assert.ok(files.timer, 'it is tidied up again');
	files.close();
});

test('files: memory is limited, and is given back', async t => {
	const { pool, conn } = await news(t), content = crypto.randomBytes(4096 * 20), links = [];
	for(let i = 0; i < 12; i++) links.push(await uploadBytes(content, SMALL, conn));
	const files = new Files([pool], { cacheBytes: 4096 * 45 });
	t.after(() => files.close());
	const size = () => [...files.open.values()].reduce((n, f) => n + f.reader.cache.size, 0);
	for(const [i, l] of links.entries()) assert.ok((await files.read(String(i), l, 0, content.length)).equals(content));
	assert.ok(size() <= 4096 * 65 && files.open.has('11') && !files.open.has('0'), `${size()} in ${[...files.open.keys()]}`);
	for(const f of files.open.values()) f.used -= 120000;
	files._tidy();
	assert.strictEqual(files.open.size, 0);
});

// --- Windows, without Windows

test('Windows: questions and answers of the bridge', async t => {
	const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), killed: false, kill() { this.killed = true; } });
	const odd = { 'what: now?.': { 'a<b>|*. ': Buffer.from('odd') }, 'a:\uf03a\uf07f': Buffer.from('mark'), 'a\uf03a:\uf07f': Buffer.from('other'), 'CON': { 'nul.txt': Buffer.from('nothing') } };
	const volume = new MemoryVolume('Test', Object.assign(tree(), { odd })), logged = [], partner = new Partner(volume, child, m => logged.push(m));
	let kept = Buffer.alloc(0), last = 0;
	const waiting = new Map(), notices = [];
	child.stdin.on('data', d => {
		kept = Buffer.concat([kept, d]);
		while(kept.length >= 4 && kept.length >= 4 + kept.readUInt32LE(0)) {
			const n = kept.readUInt32LE(0), number = kept.readUInt32LE(4), answer = { status: kept[8], data: kept.subarray(9, 4 + n) };
			kept = kept.subarray(4 + n);
			if(number) waiting.get(number)(answer);
			else notices.push(answer);
		}
	});
	const le = (n, bytes) => { const b = Buffer.alloc(bytes); if(bytes === 8) b.writeBigUInt64LE(BigInt(n)); else b.writeUInt32LE(n); return b; };
	const text = s => Buffer.concat([le(Buffer.byteLength(s), 4), Buffer.from(s)]);
	const ask = (kind, ...parts) => new Promise(resolve => {
		const body = Buffer.concat(parts), all = Buffer.concat([le(5 + body.length, 4), le(++last, 4), Buffer.from([kind]), body]);
		waiting.set(last, resolve);
		for(let i = 0; i < all.length; i += 10) child.stdout.write(all.subarray(i, i + 10));
	});
	const node = (b, at = 0) => { const n = b[at]; return { id: b.subarray(at, at + 1 + n), folder: !!b[at + 1 + n], size: Number(b.readBigUInt64LE(at + n + 2)), time: b.readBigUInt64LE(at + n + 10), end: at + n + 26 }; };
	const find = async p => { const a = await ask(KIND.find, text(p)); return a.status ? a.status : node(a.data); };

	const file = await find('\\BIG.bin');
	assert.deepStrictEqual([file.folder, file.size], [false, big.length], 'capital letters make no difference');
	assert.strictEqual(new Date(Number(file.time / 10000n) - 11644473600000).toISOString(), '2026-01-02T03:04:05.000Z');
	assert.ok((await find('\\')).folder && (await find('\\a\\b')).folder);
	assert.deepStrictEqual([await find('\\none'), await find('\\none\\x'), await find('\\big.bin\\x')], [STATUS.notFound, STATUS.notAFolder, STATUS.notFound]);
	assert.ok((await ask(KIND.read, file.id, le(1000, 8), le(5000, 4))).data.equals(big.subarray(1000, 6000)));

	// Whoever has opened a file may not know yet that it is shorter in a newer list. What comes after it can belong to another one.
	assert.strictEqual((await ask(KIND.read, file.id, le(big.length - 10, 8), le(5000, 4))).data.length, 10);
	assert.deepStrictEqual(await ask(KIND.read, file.id, le(big.length + 10, 8), le(5000, 4)), { status: STATUS.ok, data: Buffer.alloc(0) });

	// Characters that Windows does not allow in names are shown as others.
	const list = async p => { const { data } = await ask(KIND.list, (await find(p)).id, le(0, 8), le(700, 4), le(0, 8)); return data.toString('utf8', 17, 17 + data.readUInt32LE(13)); };
	const [outer, inner] = ['what\uf03a now\uf03f\uf02e', 'a\uf03cb\uf03e\uf07c\uf02a.\uf020'];
	assert.deepStrictEqual([await list('\\odd'), await list(`\\odd\\${outer}`)], [outer, inner]);
	assert.strictEqual((await find(`\\odd\\${outer.toUpperCase()}\\${inner}`)).size, 3);
	// cubic review 5065118067: names that have such characters themselves
	const odds = Object.keys(odd).slice(1, 3);
	assert.deepStrictEqual(odds.map(n => real(shown(n))), odds);
	assert.strictEqual(new Set(odds.map(shown)).size, 2);
	assert.deepStrictEqual([(await find(`\\odd\\${shown(odds[0])}`)).size, (await find(`\\odd\\${shown(odds[1])}`)).size], [4, 5]);

	// cubic review 5065156416: names that mean a device to Windows, which would never ask for such a file
	const devices = ['CON', 'nul.txt', 'Aux .x', 'prn', 'com1', 'LPT\u00b9.log'];
	for(const n of devices) {
		assert.doesNotMatch(shown(n), /^(con|prn|aux|nul|com.|lpt.) *(\.|$)/i, n);
		assert.strictEqual(real(shown(n)), n);
	}
	assert.deepStrictEqual(['console', 'com', 'com10', 'my con', 'nul-1.txt'].map(shown), ['console', 'com', 'com10', 'my con', 'nul-1.txt']);
	assert.strictEqual((await find(`\\odd\\${shown('CON')}\\${shown('nul.txt')}`)).size, 7);

	const names = [];
	for(let from = 0n, end = false; !end;) {
		const { status, data } = await ask(KIND.list, (await find('\\Many')).id, le(from, 8), le(700, 4), le(from ? 1 : 0, 8));
		assert.strictEqual(status, STATUS.ok);
		assert.strictEqual(data.readBigUInt64LE(0), 1n);
		end = !!data[8];
		for(let n = data.readUInt32LE(9), at = 13; n > 0; n--) {
			const length = data.readUInt32LE(at);
			names.push(data.toString('utf8', at + 4, at + 4 + length));
			from = data.readBigUInt64LE(at + 4 + length);
			at = node(data, at + 12 + length).end;
		}
	}
	assert.deepStrictEqual(names, Object.keys(many));
	assert.strictEqual((await ask(KIND.totals)).data.readBigUInt64LE(0), BigInt(volume.bytes));
	assert.strictEqual((await ask(KIND.read, Buffer.concat([Buffer.from([16]), Buffer.alloc(16)]), le(0, 8), le(1, 4))).status, STATUS.gone);
	volume.read = () => { throw new Error('the line is down'); };
	assert.strictEqual((await ask(KIND.read, file.id, le(0, 8), le(1, 4))).status, STATUS.error);
	assert.deepStrictEqual(logged, ['Drive: the line is down']);
	partner.notice([{ added: true, name: 'New' }, { added: false, name: 'Old' }]);
	await wait(20);
	assert.ok(notices[0].data.equals(Buffer.concat([le(2, 4), Buffer.from([1]), text('New'), Buffer.from([0]), text('Old')])));
	await ask(KIND.mounted, text('X:'));
	assert.strictEqual(await partner.mounted, 'X:');
	child.stdout.write(le(1e9, 4));
	await wait(20);
	assert.ok(child.killed, 'nonsense ends it');
});

// cubic review 5065118051
test('Linux: a drive is found in the list of the system, whatever its folder is called', () => {
	const text = '/dev/sda1 / ext4 rw 0 0\n127.0.0.1:/a /mnt/a\\040b\\011c\\012d\\134e\\043f nfs ro 0 0\n127.0.0.1:/b /mnt/ä nfs ro 0 0\n';
	assert.deepStrictEqual(['/mnt/a b\tc\nd\\e#f', '/mnt/ä', '/', '/mnt', '/mnt/a'].map(at => inMounts(text, at)), ['127.0.0.1:/a', '127.0.0.1:/b', '/dev/sda1', '', '']);
});

// If this asked the disk that the folder is on, it would take that away.
test('macOS and Linux: closing a drive that has gone already is no error, and touches nothing else', { skip: process.platform === 'win32' && 'not on Windows' }, async t => {
	const { unmount, mountedAt } = require('../lib/dmid/drive/posix'), dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-gone-')));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	assert.strictEqual(await mountedAt(dir), '');
	await unmount(dir, '127.0.0.1:/gone');
	await unmount(dir, '127.0.0.1:/gone', true);
	fs.writeFileSync(path.join(dir, 'still'), 'there');
	assert.ok(!/['"\/]diskutil/.test(fs.readFileSync(require.resolve('../lib/dmid/drive/posix'), 'utf8')), 'nothing that goes by the disk of a folder');
});

// cubic review 5065149729: while an old drive is being closed, another program can close it and open its own in the same place.
test('macOS and Linux: closing a drive never takes away the one that is there by now', { skip: process.platform === 'win32' && 'not on Windows' }, async () => {
	const { unmount } = require('../lib/dmid/drive/posix'), old = '127.0.0.1:/old', other = '127.0.0.1:/new';
	const closing = async (...there) => { // what is mounted, each time that it is asked for
		let asked = 0;
		await unmount('/somewhere', old, true, { mountedAt: async () => there.length > 1 ? there.shift() : there[0], async run() { asked++; throw Object.assign(new Error('busy'), { text: 'busy' }); } });
		return asked;
	};
	assert.strictEqual(await closing(other), 0, 'it was faster');
	assert.strictEqual(await closing(old, other), 1, 'it came while this one was at it');
	assert.strictEqual(await closing(old, old, other), 1, 'it came before the next try');
	assert.strictEqual(await closing(old, old, old, ''), 2, 'it has gone');
});

// Seen on a Mac: the app had ended twice within a second, and the drive did not come back.
test('macOS and Linux: a place that is busy for a moment is tried again', async () => {
	const { patiently } = require('../lib/dmid/drive/posix'), busy = Object.assign(new Error('failed'), { text: "mount_nfs: can't mount /a from 127.0.0.1 onto /b: Resource busy" });
	const tries = async (patience, ...answers) => { // what the system says, each time
		const did = [];
		const open = async () => { did.push('open'); const a = answers.length > 1 ? answers.shift() : answers[0]; if(a) throw a; };
		return [await patiently(open, async () => { did.push('clear'); }, patience, 1).then(() => 'opened', e => e), did.length < 9 ? did.join(' ') : 'many'];
	};
	assert.deepStrictEqual(await tries(5000, null), ['opened', 'open']);
	assert.deepStrictEqual(await tries(5000, busy, busy, null), ['opened', 'open clear open clear open'], 'what was left behind is taken away before each try');
	assert.deepStrictEqual(await tries(100, busy), [busy, 'many'], 'but not for ever');
	const other = Object.assign(new Error('failed'), { text: 'Operation not permitted' });
	assert.deepStrictEqual(await tries(5000, other), [other, 'open'], 'anything else is said at once');
	// A drive of another program that is there by now stays there.
	await assert.rejects(patiently(async () => { throw busy; }, async () => { throw new Error('There is a drive at /b already'); }, 5000, 1), /There is a drive/);
});

// cubic review 5065156377
test('Linux: a drive needs the program that mounts it, and it is said which', { skip: process.platform !== 'linux' && 'only on Linux' }, t => {
	const { canMount } = require('../lib/dmid/drive/posix'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-sbin-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	assert.strictEqual(canMount([dir]), false);
	fs.writeFileSync(path.join(dir, 'mount.nfs'), '');
	assert.strictEqual(canMount(['', '/none', dir]), true);
});

// --- A real drive

const possible = (async () => {
	if(process.platform === 'win32') return !!await findWinFsp();
	if(process.platform === 'darwin') return true;
	try { execFileSync('mount.nfs', ['-V'], { stdio: 'ignore' }); } catch(e) { return false; }
	return process.getuid() === 0 && fs.readFileSync('/proc/filesystems', 'utf8').includes('nfs');
})();

// cubic review 5065117962. "mount" is a program that does nothing here.
test('Linux: a drive that could not be closed can be closed later', { skip: !(process.platform === 'linux' && process.getuid() === 0) && 'only for the administrator on Linux' }, async t => {
	const { mount } = require('../lib/dmid/drive/posix'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-close-')), { PATH } = process.env;
	t.after(() => { process.env.PATH = PATH; fs.rmSync(dir, { recursive: true, force: true }); });
	for(const name of ['mount', 'mount.nfs']) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n', { mode: 0o755 });
	process.env.PATH = `${dir}:${PATH}`;
	for(const refuse of [() => { throw new Error('somebody uses it'); }, async () => { await wait(5); throw new Error('somebody uses it'); }]) {
		const opts = { at: path.join(dir, 'drive'), log() {}, unmount: refuse }, drive = await mount(new MemoryVolume('Test', {}), opts);
		await assert.rejects(Promise.all([drive.close(), drive.close()]), /somebody uses it/);
		opts.unmount = async () => {};
		await drive.close();
		await drive.closed;
		assert.ok(!fs.existsSync(opts.at));
	}
});

test('a real drive', { timeout: 600000 }, async t => {
	if(!await possible) {
		assert.ok(!process.env.DMID_REQUIRE_DRIVE, 'no drive can be opened here');
		return t.skip('no drive can be opened here');
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-drive-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { mock, publish } = await news(t);
	const one = await publish('Reef', { 'film.mp4': 3000000, 'Übersicht ä.txt': 5, 'show.s01e01.mkv': [5000, { series: 'Show', season: 1, episode: 1 }], 'empty name': 1 });
	const two = await publish('Reef', { 'tool.exe': 70000 });
	const windows = process.platform === 'win32', at = windows ? undefined : path.join(dir, 'My drive');
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1', DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_CONNECTIONS: '4' });
	const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), 'drive', '-v', ...(at ? ['--at', at] : []), dmid.link.formatLibrary(one.link), dmid.link.formatLibrary(two.link)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
	let out = '', err = '';
	child.stderr.on('data', d => { err += d; });
	const ended = new Promise(resolve => child.on('exit', resolve));
	t.after(async () => { child.kill(windows ? undefined : 'SIGTERM'); await ended; });
	const where = await new Promise((resolve, reject) => {
		child.stdout.on('data', d => { out += d; const m = /^Drive: {2}(.+?)\r?$/m.exec(out); if(m) resolve(m[1]); });
		ended.then(code => reject(new Error(`ended (${code})\n${out}${err}`)));
	});
	t.diagnostic(`the drive is at ${where}`);
	const top = windows ? where + '\\' : where;
	assert.match(out, /Reef: 4 files/);
	const p = (...a) => path.join(top, ...a), names = f => fs.promises.readdir(f).then(l => l.map(n => n.normalize('NFC')).sort());

	await t.test('folders and files are there, and what is in them is right', async () => {
		assert.deepStrictEqual(await names(top), ['Reef', 'Reef (2)']);
		assert.deepStrictEqual(await names(p('Reef')), ['Movies', 'Other', 'TV']);
		assert.deepStrictEqual(await names(p('Reef', 'Other')), ['empty name', 'Übersicht ä.txt']);
		assert.ok((await fs.promises.readFile(p('Reef', 'Movies', 'film.mp4'))).equals(one.data.get('film.mp4')));
		assert.ok((await fs.promises.readFile(p('Reef', 'Other', 'Übersicht ä.txt'))).equals(one.data.get('Übersicht ä.txt')));
		assert.ok((await fs.promises.readFile(p('Reef', 'TV', 'Show', 'Season 01', 'show.s01e01.mkv'))).equals(one.data.get('show.s01e01.mkv')));
		assert.ok((await fs.promises.readFile(p('Reef (2)', 'Other', 'tool.exe'))).equals(two.data.get('tool.exe')));
		const s = await fs.promises.stat(p('Reef', 'Movies', 'film.mp4'));
		assert.deepStrictEqual([s.size, s.isFile(), s.mtimeMs], [3000000, true, 1760000000000]);
		await assert.rejects(fs.promises.stat(p('Reef', 'none')), { code: 'ENOENT' });
		await assert.rejects(fs.promises.stat(p('none', 'none')), { code: 'ENOENT' });
	});
	await t.test('a part from the middle', async () => {
		const fd = await fs.promises.open(p('Reef', 'Movies', 'film.mp4')), b = Buffer.alloc(100000);
		assert.strictEqual((await fd.read(b, 0, b.length, 1234567)).bytesRead, b.length);
		await fd.close();
		assert.ok(b.equals(one.data.get('film.mp4').subarray(1234567, 1334567)));
	});
	await t.test('copying with the programs of the system', async () => {
		// The news server runs in this process, which must not stand still meanwhile.
		const target = path.join(dir, 'copy.mp4');
		if(windows) await promisify(execFile)('cmd', ['/c', 'copy', p('Reef', 'Movies', 'film.mp4'), target]);
		else await promisify(execFile)('cp', [p('Reef', 'Movies', 'film.mp4'), target]);
		assert.ok(fs.readFileSync(target).equals(one.data.get('film.mp4')));
	});
	await t.test('nothing can be changed', async () => {
		const film = p('Reef', 'Movies', 'film.mp4');
		await assert.rejects(fs.promises.writeFile(p('Reef', 'Movies', 'new.txt'), 'x'));
		await assert.rejects(fs.promises.writeFile(film, 'x'));
		await assert.rejects(fs.promises.unlink(film));
		await assert.rejects(fs.promises.rename(film, p('Reef', 'Movies', 'other.mp4')));
		await assert.rejects(fs.promises.mkdir(p('Reef', 'new')));
		await assert.rejects(fs.promises.rm(p('Reef'), { recursive: true }));
		assert.deepStrictEqual(await names(p('Reef', 'Movies')), ['film.mp4']);
		assert.ok((await fs.promises.readFile(film)).equals(one.data.get('film.mp4')));
	});
	// cubic review 5065156435
	await t.test('a folder cannot be opened as a file, nor a file as a folder', async () => {
		// Windows refuses to read from it too, with another code: WinFsp's driver decides that, not we.
		await assert.rejects(fs.promises.readFile(p('Reef')), { code: windows ? 'EINVAL' : 'EISDIR' });
		await assert.rejects(fs.promises.readdir(p('Reef', 'Movies', 'film.mp4')), { code: 'ENOTDIR' });
		if(!windows) return;
		// Node.js opens both in the same way, others say what they want.
		const ps = text => promisify(execFile)('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; ${text}`]);
		await assert.rejects(ps(`[IO.File]::OpenRead('${p('Reef')}')`), /denied/i);
		await assert.rejects(ps(`[IO.Directory]::GetFiles('${p('Reef', 'Movies', 'film.mp4')}')`), /directory name is invalid|directory name, or volume label syntax is incorrect/i);
		await ps(`[IO.File]::OpenRead('${p('Reef', 'Movies', 'film.mp4')}').Close(); [void][IO.Directory]::GetFiles('${p('Reef')}')`);
	});
	await t.test('it goes away with the program', async () => {
		if(windows) child.kill(); // as if it had crashed: Windows knows no other way
		else child.kill('SIGINT');
		await ended;
		for(let i = 0; i < 50 && fs.existsSync(windows ? top : p('Reef')); i++) await wait(200);
		assert.ok(!fs.existsSync(windows ? top : p('Reef')), err);
		if(!windows) assert.ok(!fs.existsSync(at), 'the folder that was made for it is gone too');
	});
	await t.test('one that was left behind is taken away, whoever is faster', { skip: windows && 'Windows does that' }, async () => {
		const { mount, unmount, mountedAt } = require('../lib/dmid/drive/posix');
		const left = async () => {
			const crashed = spawn(process.execPath, ['-e', `
				const { MemoryVolume } = require('./volume');
				require('./posix').mount(new MemoryVolume('Test', { 'old.txt': Buffer.from('old') }), { at: process.argv[1], log() {} }).then(d => console.log(d.at));
			`, at], { cwd: path.join(__dirname, '..', 'lib', 'dmid', 'drive'), stdio: ['ignore', 'pipe', 'inherit'] });
			const end = new Promise(resolve => crashed.on('exit', resolve)), real = await new Promise((resolve, reject) => {
				crashed.stdout.on('data', d => resolve(String(d).trim()));
				end.then(code => reject(new Error(`ended (${code})`)));
			});
			crashed.kill('SIGKILL');
			await end;
			assert.match(await mountedAt(real), /^127\.0\.0\.1:/, 'it is still there');
			return real;
		};
		// The program can end again while it does this, and the next one begins with it too.
		const real = await left();
		const what = await mountedAt(real);
		await Promise.all([unmount(real, what, true), unmount(real, what, true), unmount(real, what, true)]);
		assert.strictEqual(await mountedAt(real), '');
		await left();
		const opts = { at, log() {} }, drive = await mount(new MemoryVolume('Test', { 'new.txt': Buffer.from('new') }), opts);
		t.after(() => { delete opts.unmount; return drive.close(); });
		assert.strictEqual(await fs.promises.readFile(path.join(at, 'new.txt'), 'utf8'), 'new');
		// cubic review 5065117962: if it cannot be closed, it goes on, and can be closed later.
		opts.unmount = () => { throw new Error('somebody uses it'); };
		await assert.rejects(Promise.all([drive.close(), drive.close()]), /somebody uses it/);
		assert.strictEqual(await fs.promises.readFile(path.join(at, 'new.txt'), 'utf8'), 'new');
		delete opts.unmount;
		await drive.close();
		await Promise.all([drive.close(), drive.closed]);
		assert.strictEqual(await mountedAt(real), '');
	});
});
