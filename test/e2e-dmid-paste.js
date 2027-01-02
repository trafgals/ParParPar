"use strict";

// The owner of a library puts files into its folders on the drive, and they are moved into the library.
// Run: node test/e2e-dmid-paste.js
//
// The first part talks to the NFS server and to the Windows side directly, so it runs everywhere. The second
// pastes into a real drive with the programs of the system, see e2e-dmid-drive.js for what that needs.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const dmid = require('../lib/dmid');
const { NfsServer } = require('../lib/dmid/drive/nfs');
const { Partner, KIND, STATUS } = require('../lib/dmid/drive/windows');
const { cover } = require('../lib/dmid/drive/intake');
const { MockNntp } = require('./support/mock-nntp');
const { NfsClient } = require('./support/nfs-client');

const { library, curate, move } = dmid, { LibrariesVolume, Intake } = dmid.drive;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const failsWith = (promise, status) => assert.rejects(promise, e => { assert.strictEqual(e.status, status, e.stack); return true; });
const until = async (fn, what) => {
	for(let i = 0; i < 600; i++) { if(await fn()) return; await wait(50); }
	assert.fail(`Waited too long until ${what}`);
};
const filesIn = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? filesIn(path.join(dir, e.name)) : [path.join(dir, e.name)]) : [];
const sizes = { big: 300000, pack: { bytes: 500000, files: 100 } };
const QUICK = { closed: 100, quiet: 300, settle: 100, gap: 0, reserve: 0 };

// A library with a file that is moved in already, on a drive. Returns what is needed to work with it.
async function setUp(t, opts) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-paste-'))), at = (...names) => path.join(dir, ...names);
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config(), { timeout: 2000 }), after = [];
	t.after(async () => {
		for(const f of after.reverse()) await f();
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const lib = at('archive.json'), old = crypto.randomBytes(5000), log = [];
	await curate.create(lib, { title: 'Archive' });
	fs.mkdirSync(at('Card'));
	fs.writeFileSync(at('Card', 'old.bin'), old);
	fs.utimesSync(at('Card', 'old.bin'), 1750000000, 1750000000);
	fs.mkdirSync(at('Kept'));
	fs.writeFileSync(at('Kept', 'here.txt'), 'here');
	fs.utimesSync(at('Kept', 'here.txt'), 1750000000, 1750000000);
	const l = await curate.load(lib);
	curate.addFolder(l, lib, at('Kept'));
	await curate.save(lib, l);
	await move.move(lib, await move.choose(lib, [at('Card')]), conn, { sizes });
	const link = curate.linkOf(await curate.load(lib));
	// What readers find in the library: { path: content }
	const seen = async () => {
		const list = await library.fetchLibrary(link, [pool]), out = {};
		for await (const e of library.openFolders(list.folders, [pool]).all()) if(!e.folder) out[`${e.path}/${e.name}`] = e.size ? Buffer.from(await new dmid.Reader(e.link, [pool]).read(e.offset, e.offset + e.size, {})) : Buffer.alloc(0);
		return out;
	};
	const open = async more => {
		const volume = new LibrariesVolume([pool], { patience: 500 }), name = volume.add(link), intake = await Intake.open(lib, Object.assign({ log: m => log.push(m) }, QUICK, opts, more));
		volume.takeIn(name, intake);
		const stop = new AbortController();
		let running = null;
		const start = (fn, failed) => {
			running = intake.run(fn || ((file, chosen, o) => move.move(file, chosen, conn, Object.assign({ sizes }, o))), { signal: stop.signal, every: 20, onproblem: failed || (e => log.push(`problem: ${e.message}`)) });
		};
		if(more && 'at' in more) {
			const drive = await dmid.drive.mount(volume, { at: more.at, log: m => log.push(m) });
			after.push(async () => {
				stop.abort();
				await running;
				await drive.close();
				await intake.close();
				volume.close();
			});
			return { intake, start, top: path.join(process.platform === 'win32' ? drive.at + '\\' : drive.at, name) };
		}
		const server = new NfsServer(volume, { log: m => log.push(m) }), client = new NfsClient(await server.listen()), root = (await client.walk(await client.mount(server.path), name)).handle;
		const s = {
			volume, intake, client, root, start,
			async close() {
				if(!s.volume) return;
				s.volume = null;
				stop.abort();
				await running;
				client.close();
				await server.close();
				await intake.close();
				volume.close();
			}
		};
		after.push(() => s.close());
		return s;
	};
	return { dir, at, mock, pool, conn, lib, link, old, seen, open, log };
}
const names = async (client, handle) => (await client.list(handle)).slice(2).map(e => e.name).sort();
const isDone = s => () => { const { files, writing, moving } = s.intake.status(); return !files && !writing && !moving; };

test('which parts of a file were written', () => {
	let parts = [];
	for(const [a, b] of [[10, 20], [30, 40], [0, 5], [20, 25], [5, 5]]) parts = cover(parts, a, b);
	assert.deepStrictEqual(parts, [[0, 5], [10, 25], [30, 40]]);
	assert.deepStrictEqual(cover(parts, 4, 31), [[0, 40]]);
});

test('what is pasted is there at once, and then moved into the library', async t => {
	const { at, dir, old, seen, open } = await setUp(t), s = await open(), { client, root } = s;
	assert.deepStrictEqual(await names(client, root), ['Card', 'Kept']);
	const want = { 'Card/old.bin': old, 'Kept/here.txt': Buffer.from('here'), 'Trip/film.bin': crypto.randomBytes(700000), 'Trip/notes/ä.txt': Buffer.from('hello'), 'Trip/notes/empty': Buffer.alloc(0), 'Card/new.bin': crypto.randomBytes(3000) };
	const trip = await client.mkdir(root, 'Trip'), notes = await client.mkdir(trip.handle, 'notes'), card = await client.walk(root, 'Card');
	const film = await client.put(trip.handle, 'film.bin', want['Trip/film.bin'], 1700000000);
	await client.put(notes.handle, 'ä.txt', want['Trip/notes/ä.txt']);
	await client.put(notes.handle, 'empty', Buffer.alloc(0));
	await client.put(card.handle, 'new.bin', want['Card/new.bin']);

	// Before anything is uploaded
	const everything = async () => {
		assert.deepStrictEqual(await names(client, root), ['Card', 'Kept', 'Trip']);
		assert.deepStrictEqual(await names(client, card.handle), ['new.bin', 'old.bin']);
		assert.deepStrictEqual(await names(client, (await client.walk(root, 'Trip')).handle), ['film.bin', 'notes']);
		assert.deepStrictEqual(await names(client, (await client.walk(root, 'Trip/notes')).handle), ['empty', 'ä.txt']);
		for(const [p, data] of Object.entries(want)) {
			const { handle, stat } = await client.walk(root, p);
			assert.strictEqual(stat.size, data.length, p);
			assert.ok((await client.readAll(handle, data.length)).equals(data), p);
		}
	};
	await everything();
	const before = await client.stat(film);
	assert.deepStrictEqual([before.mtime, before.size, before.mode], [1700000000, 700000, 0o600]);
	assert.deepStrictEqual(Object.keys(await seen()).sort(), ['Card/old.bin', 'Kept/here.txt']);

	s.start();
	await until(isDone(s), 'everything is moved');
	assert.deepStrictEqual(await seen(), want);
	assert.deepStrictEqual([filesIn(at('Card')), filesIn(at('archive.json.drive')), filesIn(at('Kept')).length], [[], [], 1]);
	assert.deepStrictEqual(s.intake.status().stuck, []);
	await everything();
	// A program that has the file open can go on with it, and nothing about it is different.
	assert.ok((await client.readAll(film, 700000)).equals(want['Trip/film.bin']));
	const now = await client.stat(film), again = await client.walk(root, 'Trip/film.bin');
	assert.deepStrictEqual([now.number, now.mtime, now.size, again.stat.number], [before.number, before.mtime, before.size, before.number]);
	assert.strictEqual(now.mode, 0o400, 'and now it cannot be changed any more');
	assert.ok(fs.existsSync(path.join(dir, 'archive.json.drive', 'Trip')), 'the folder waits for more');
	want['Trip/more.txt'] = Buffer.from('more');
	await client.put(trip.handle, 'more.txt', want['Trip/more.txt']);
	await until(isDone(s), 'the next one is moved too');
	assert.deepStrictEqual(await seen(), want);
});

test('what is in the library, or not in one of its own folders, cannot be changed', async t => {
	const { open, at, lib } = await setUp(t), s = await open(), { client, root } = s;
	const card = (await client.walk(root, 'Card')).handle, kept = (await client.walk(root, 'Kept')).handle, old = (await client.walk(root, 'Card/old.bin')).handle;
	await failsWith(client.create(root, 'loose.txt'), 30);
	await failsWith(client.create(kept, 'x.txt'), 30);
	await failsWith(client.remove(kept, 'here.txt'), 30);
	await failsWith(client.writeAt(old, 0, Buffer.from('x')), 30);
	await failsWith(client.create(card, 'old.bin'), 17);
	await failsWith(client.create(card, 'old.bin', 0, { size: 0 }), 30);
	await failsWith(client.create(card, 'OLD.bin'), 17);
	await failsWith(client.remove(card, 'old.bin'), 30);
	await failsWith(client.rename(card, 'old.bin', card, 'other.bin'), 30);
	await failsWith(client.rmdir(root, 'Card'), 30);
	await failsWith(client.mkdir(root, 'KEPT'), 17);
	await failsWith(client.create(card, 'x.dmid'), 22);
	await failsWith(client.create(card, 'x.dmid-0123abcd.part'), 22);
	await failsWith(client.set(old, { size: 0 }), 30);
	await failsWith(client.set(old, { mtime: 1 }), 30);
	await client.set(old, {}); // nobody is told that rights are not changed
	await failsWith(client.create((await client.mkdir(card, 'sub')).handle, 'a/b'), 22);
	// Also not in a library of somebody else that is on the same drive
	await failsWith(client.mkdir(await client.mount((await serverOf(t, s.volume)).path).catch(() => root), 'Kept'), 17);
	await assert.rejects(Intake.open(lib, QUICK), /open for pasting already/);
	await assert.rejects(Intake.open(lib, Object.assign({ folder: at('Kept', 'wait') }, QUICK)), /is in the folder "Kept" of the library/);
	assert.deepStrictEqual([await names(client, card), filesIn(at('Card'))], [['old.bin', 'sub'], []]);
});
async function serverOf(t, volume) {
	const server = new NfsServer(volume);
	await server.listen();
	t.after(() => server.close());
	return server;
}

test('what is not in the library yet can still be renamed, deleted and changed', async t => {
	const { open, seen, at } = await setUp(t), s = await open(), { client, root } = s;
	const first = await client.mkdir(root, 'New folder'), a = await client.put(first.handle, 'a.txt', Buffer.from('first'));
	await client.rename(root, 'New folder', root, 'Trip');
	await failsWith(client.lookup(root, 'New folder'), 2);
	const trip = (await client.walk(root, 'Trip')).handle;
	assert.strictEqual((await client.stat(a)).size, 5, 'whoever has it open can go on');
	await client.writeAt(a, 5, Buffer.from(' and second'));
	// As office programs save: under another name first
	await client.put(trip, 'b.tmp', Buffer.from('new version'));
	await client.put(trip, 'b.txt', Buffer.from('old version'));
	await client.rename(trip, 'b.tmp', trip, 'b.txt');
	await client.put(trip, 'c.txt', Buffer.from('gone'));
	await client.remove(trip, 'c.txt');
	await client.mkdir(trip, 'x');
	await client.put((await client.mkdir(trip, 'y')).handle, 'd.txt', Buffer.from('d'));
	await client.rmdir(trip, 'x');
	await failsWith(client.rmdir(trip, 'y'), 66);
	await failsWith(client.rename(trip, 'y', trip, 'b.txt'), 17);
	await failsWith(client.rename(trip, 'y', root, 'Card'), 17);
	await client.rename(trip, 'y', (await client.walk(root, 'Card')).handle, 'z');
	await client.put(trip, 'long.txt', Buffer.from('0123456789'));
	await client.set((await client.walk(root, 'Trip/long.txt')).handle, { size: 4 });
	await wait(500);
	const late = await client.walk(root, 'Trip/long.txt'); // finished meanwhile, and opened again
	await client.writeAt(late.handle, 4, Buffer.from('x'));
	assert.deepStrictEqual([await names(client, trip), await names(client, (await client.walk(root, 'Card')).handle)], [['a.txt', 'b.txt', 'long.txt'], ['old.bin', 'z']]);
	s.start();
	await until(isDone(s), 'everything is moved');
	const all = await seen();
	assert.deepStrictEqual(Object.fromEntries(Object.entries(all).filter(([p]) => p !== 'Card/old.bin').map(([p, data]) => [p, String(data)])),
		{ 'Card/z/d.txt': 'd', 'Kept/here.txt': 'here', 'Trip/a.txt': 'first and second', 'Trip/b.txt': 'new version', 'Trip/long.txt': '0123x' });
	assert.deepStrictEqual([...filesIn(at('archive.json.drive')), ...filesIn(at('Card'))], []);
});

test('whoever shows what waits is told about every change', async t => {
	let said = null, s = null;
	const { open } = await setUp(t);
	s = await open({ onchange: () => { if(s) { const { files, writing, bytes } = s.intake.status(); said = [files, writing, bytes]; } } });
	const { client, root } = s, trip = (await client.mkdir(root, 'Trip')).handle, says = (want, what) => until(() => JSON.stringify(said) === JSON.stringify(want), `${what}: ${JSON.stringify(said)}`);
	const file = await client.create(trip, 'a.txt');
	await says([0, 1, 0], 'it is being written');
	await client.writeAt(file.handle, 0, Buffer.from('hello'));
	await client.commit(file.handle);
	await says([1, 0, 5], 'it waits');
	await client.remove(trip, 'a.txt');
	await says([0, 0, 0], 'it was deleted');
	await client.create(trip, 'b.txt');
	await says([0, 1, 0], 'another one is being written');
	await client.remove(trip, 'b.txt');
	await says([0, 0, 0], 'and was deleted before it was finished');
});

// Found by chance on a Mac (pull request 140): whoever read a file at the moment it was finished got an error.
test('a file can be read at any moment while it gets its name on the disk', async t => {
	const { open } = await setUp(t), s = await open({ settle: 1e6, quiet: 1e6 }), { client, root, intake } = s, data = crypto.randomBytes(300000);
	const trip = (await client.mkdir(root, 'Trip')).handle, file = await client.put(trip, 'a.bin', data), same = async what => assert.ok((await client.readAll(file, data.length)).equals(data), what);
	const w = intake.writing.get('Trip/a.bin'), { fd } = w, close = fd.close.bind(fd), read = fd.read.bind(fd);
	let closed = null, goOn = null, half = null;
	const isClosed = new Promise(resolve => { closed = resolve; }), isHalf = new Promise(resolve => { half = resolve; });
	// Closing takes a while, and another program is in the middle of the file then.
	fd.close = async () => { await close(); closed(); await new Promise(resolve => { goOn = resolve; }); };
	fd.read = async (to, at, length, from) => { const r = await read(to, at, Math.min(length, 1000), from); half(); await isClosed; return r; };
	const began = same('begun before');
	await isHalf;
	const done = intake._finish(w);
	await isClosed;
	const during = same('while it is closed');
	const all = Promise.allSettled([done, began, during]);
	await Promise.race([during.catch(() => {}), wait(200)]);
	goOn();
	for(const r of await all) assert.strictEqual(r.status, 'fulfilled', r.reason && r.reason.stack);
	assert.ok(!intake.writing.size);
	await same('afterwards');
});

test('while it is moved, a file cannot be changed, and what comes meanwhile waits for the next time', async t => {
	const { open, seen, conn, at } = await setUp(t), s = await open(), { client, root } = s;
	const trip = (await client.mkdir(root, 'Trip')).handle, a = await client.put(trip, 'a.txt', Buffer.from('a'));
	let during = null, moves = 0;
	s.start(async (file, chosen, o) => {
		if(!moves++) during = (async () => {
			await failsWith(client.writeAt(a, 0, Buffer.from('b')), 13);
			await failsWith(client.remove(trip, 'a.txt'), 13);
			await failsWith(client.rename(trip, 'a.txt', trip, 'b.txt'), 13);
			await failsWith(client.rename(root, 'Trip', root, 'Other trip'), 13);
			const sub = (await client.mkdir(trip, 'New folder')).handle;
			await client.put(sub, 'b.txt', Buffer.from('b'));
			await client.rename(trip, 'New folder', trip, 'sub');
		})();
		await during;
		// Only what is moved is left alone while it changes. In a linked folder, it would be missing in the list then.
		fs.writeFileSync(at('Kept', 'here.txt'), `here ${moves}`);
		const r = await move.move(file, chosen, conn, Object.assign({ sizes }, o));
		assert.strictEqual(String((await seen())['Kept/here.txt']), `here ${moves}`);
		if(moves === 1) {
			assert.deepStrictEqual(Object.keys(await seen()).filter(p => p.startsWith('Trip')), ['Trip/a.txt']);
			assert.deepStrictEqual(await names(client, trip), ['a.txt', 'sub']);
		}
		return r;
	});
	await until(() => isDone(s)() && moves > 1, 'both are moved');
	assert.deepStrictEqual(Object.keys(await seen()).filter(p => p.startsWith('Trip')), ['Trip/a.txt', 'Trip/sub/b.txt']);
	const list = await library.fetchLibrary((await curateLink(at('archive.json'))), conn.read);
	const folders = [];
	for await (const e of library.openFolders(list.folders, conn.read).all()) if(e.folder) folders.push(e.path ? `${e.path}/${e.name}` : e.name);
	assert.deepStrictEqual(folders, ['Card', 'Kept', 'Trip', 'Trip/sub'], 'the first name of the folder is not in the library');
});
const curateLink = async file => curate.linkOf(await curate.load(file));

test('nothing is deleted before the drive knows where it is, or if the upload fails', async t => {
	const { open, seen, conn, at, old } = await setUp(t), s = await open(), { client, root } = s, data = crypto.randomBytes(400000);
	const trip = (await client.mkdir(root, 'Trip')).handle;
	await client.put(trip, 'a.bin', data);
	const shelf = s.intake.shelf, look = shelf._look, there = () => filesIn(at('archive.json.drive')).length, problems = [];
	let fail = 'upload';
	s.start((file, chosen, o) => {
		assert.strictEqual(there(), 1);
		if(fail === 'upload') return Promise.reject(new Error('the line is down'));
		if(fail === 'list') shelf._look = () => Promise.reject(new Error('the list cannot be read'));
		return move.move(file, chosen, conn, Object.assign({ sizes }, o));
	}, e => { problems.push(e.message); });
	await until(() => problems.length === 1, 'the upload fails');
	assert.deepStrictEqual([there(), s.intake.status().problem], [1, 'the line is down']);
	fail = 'list';
	s.intake.notBefore = 0;
	await until(() => problems.length === 2, 'the list cannot be read');
	assert.strictEqual(there(), 1, 'it is published, but still here');
	assert.ok((await client.readAll((await client.walk(root, 'Trip/a.bin')).handle, data.length)).equals(data));
	await failsWith(client.remove(trip, 'a.bin'), 13);
	fail = '';
	shelf._look = look;
	s.intake.notBefore = 0;
	await until(isDone(s), 'it works in the end');
	assert.deepStrictEqual([await seen(), there()], [{ 'Card/old.bin': old, 'Kept/here.txt': Buffer.from('here'), 'Trip/a.bin': data }, 0]);
});

test('the next time goes on with what is left, but never uploads half a file', async t => {
	const { open, seen, at, log, old } = await setUp(t);
	let s = await open();
	const trip = (await s.client.mkdir(s.root, 'Trip')).handle;
	await s.client.put(trip, 'whole.txt', Buffer.from('whole'));
	await s.client.put((await s.client.walk(s.root, 'Card')).handle, 'more.txt', Buffer.from('more'));
	const half = await s.client.create(trip, 'half.bin');
	await s.client.writeAt(half.handle, 100, Buffer.from('the end only'));
	await wait(1000); // much longer than others are left alone
	assert.deepStrictEqual([...s.intake.writing.keys()], ['Trip/half.bin']);
	await s.close();
	const [left, ...rest] = filesIn(at('archive.json.drive')).sort();
	assert.match(path.basename(left), /^half\.bin\.dmid-[0-9a-f]{8}\.part$/);
	assert.deepStrictEqual(rest.map(f => path.basename(f)), ['whole.txt']);
	s = await open();
	assert.deepStrictEqual(s.intake.status().leftovers, [left]);
	assert.match(log.join('\n'), /half\.bin\.dmid-\w+\.part was not finished/);
	assert.deepStrictEqual(await names(s.client, (await s.client.walk(s.root, 'Trip')).handle), ['whole.txt']);
	s.start();
	await until(isDone(s), 'the rest is moved');
	assert.deepStrictEqual(await seen(), { 'Card/more.txt': Buffer.from('more'), 'Card/old.bin': old, 'Kept/here.txt': Buffer.from('here'), 'Trip/whole.txt': Buffer.from('whole') });
	assert.deepStrictEqual(filesIn(at('archive.json.drive')), [left]);
});

test('if the disk is full, whoever writes waits until something was uploaded', async t => {
	const { dir, open, seen } = await setUp(t), used = () => filesIn(path.join(dir, 'archive.json.drive')).reduce((n, f) => n + (fs.statSync(f, { throwIfNoEntry: false }) || { size: 0 }).size, 0);
	const s = await open({ free: async () => 900000 - used() }), { client, root } = s, trip = (await client.mkdir(root, 'Trip')).handle;
	const data = Array.from({ length: 5 }, () => crypto.randomBytes(400000));
	let most = 0;
	s.start();
	const timer = setInterval(() => { most = Math.max(most, used()); }, 5);
	timer.unref();
	for(const [i, d] of data.entries()) await client.put(trip, `${i}.bin`, d, undefined, 1);
	clearInterval(timer);
	assert.ok(most <= 900000, `${most} bytes on the disk`);
	// Larger than there can ever be room for: that is said at once, or when nothing more can go away.
	const huge = await client.create(trip, 'huge.bin');
	await failsWith(client.set(huge.handle, { size: 5e6 }), 28);
	await client.remove(trip, 'huge.bin');
	await until(isDone(s), 'everything is moved');
	const all = await seen();
	for(const [i, d] of data.entries()) assert.ok(all[`Trip/${i}.bin`].equals(d));
	await assert.rejects(client.put(trip, 'long.bin', Buffer.alloc(1200000)), e => e.status === 28);
	await client.remove(trip, 'long.bin');
	assert.deepStrictEqual(await names(client, trip), data.map((d, i) => `${i}.bin`));
});

test('whoever is reading a folder while it is moved misses nothing and sees nothing twice', async t => {
	const { open } = await setUp(t), s = await open(), { client, root } = s, trip = (await client.mkdir(root, 'Trip')).handle;
	const want = Array.from({ length: 60 }, (_, i) => `file ${String(i).padStart(2, '0')}.txt`);
	for(let i = 0; i < want.length; i += 10) await Promise.all(want.slice(i, i + 10).map(n => client.put(trip, n, Buffer.from(n))));
	let parts = 0;
	const got = await client.list(trip, { size: 512, between: async () => {
		if(++parts !== 2) return;
		s.start();
		await until(isDone(s), 'everything is moved');
	} });
	assert.ok(parts > 3);
	assert.deepStrictEqual(got.slice(2).map(e => e.name).sort(), want);
	assert.deepStrictEqual((await client.list(trip, { size: 512 })).slice(2).map(e => e.name), want);
});

test('Windows: the questions of somebody who pastes', async t => {
	const { open, seen, old } = await setUp(t), s = await open(), { volume } = s;
	const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} }), logged = [];
	new Partner(volume, child, m => logged.push(m));
	const waiting = new Map();
	let kept = Buffer.alloc(0), last = 0;
	child.stdin.on('data', d => {
		kept = Buffer.concat([kept, d]);
		while(kept.length >= 4 && kept.length >= 4 + kept.readUInt32LE(0)) {
			const n = kept.readUInt32LE(0);
			waiting.get(kept.readUInt32LE(4))({ status: kept[8], data: kept.subarray(9, 4 + n) });
			kept = kept.subarray(4 + n);
		}
	});
	const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }, u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
	const text = x => Buffer.concat([u32(Buffer.byteLength(x)), Buffer.from(x)]), byte = n => Buffer.from([n]);
	const ask = (kind, ...parts) => new Promise(resolve => {
		const body = Buffer.concat(parts), all = Buffer.concat([u32(5 + body.length), u32(++last), byte(kind), body]);
		waiting.set(last, resolve);
		for(let at = 0; at < all.length; at += 60000) child.stdout.write(all.subarray(at, at + 60000));
	});
	const node = async a => {
		const { status, data } = await a;
		if(status) return status;
		const n = data[0];
		return { id: data.subarray(0, n + 1), folder: !!(data[n + 1] & 1), writable: !!(data[n + 1] & 2), size: Number(data.readBigUInt64LE(n + 2)), time: data.readBigUInt64LE(n + 10) };
	};
	const find = p => node(ask(KIND.find, text(p))), create = (p, folder) => node(ask(KIND.create, byte(folder ? 1 : 0), text(p))), state = async a => (await a).status;
	const time = s => u64((BigInt(s) + 11644473600n) * 10000000n);

	assert.deepStrictEqual([(await find('\\Archive')).writable, (await find('\\Archive\\Card')).writable, (await find('\\Archive\\Kept')).writable, (await find('\\Archive\\card\\OLD.bin')).writable], [true, true, false, false]);
	assert.ok((await ask(KIND.totals)).data.readBigUInt64LE(8) > 1n << 40n);
	const trip = await create('\\Archive\\Trip', true);
	assert.deepStrictEqual([trip.folder, trip.writable], [true, true]);
	// As Explorer does it: the size first, then the content, the time, and closing it
	const data = crypto.randomBytes(2500000), film = await create('\\Archive\\Trip\\film.bin');
	assert.strictEqual((await node(ask(KIND.resize, film.id, u64(data.length)))).size, data.length);
	for(let at = 0; at < data.length; at += 1 << 20) assert.ok((await node(ask(KIND.write, film.id, byte(0), u64(at), data.subarray(at, at + (1 << 20))))).id.equals(film.id));
	assert.strictEqual((await node(ask(KIND.time, film.id, time(1700000000)))).time, time(1700000000).readBigUInt64LE());
	s.start();
	await wait(700);
	assert.strictEqual(s.intake.writing.size, 1, 'it is open, so it is left alone, however long that takes');
	assert.strictEqual(await state(ask(KIND.write, film.id, byte(2), u64(data.length - 2), Buffer.from(data.subarray(-2).toString('latin1') + 'xyz', 'latin1'))), STATUS.ok, 'but not beyond its end');
	assert.strictEqual(await state(ask(KIND.sync, film.id)), STATUS.ok);
	assert.strictEqual(await state(ask(KIND.close, film.id, byte(2))), STATUS.ok);
	await until(isDone(s), 'it is moved');
	assert.ok((await seen())['Trip/film.bin'].equals(data));
	const now = await find('\\Archive\\Trip\\film.bin');
	assert.deepStrictEqual([now.size, now.writable, now.time], [data.length, false, time(1700000000).readBigUInt64LE()]);
	assert.ok((await ask(KIND.read, film.id, u64(1000), u32(5000))).data.equals(data.subarray(1000, 6000)));

	// Somebody writes at the end, renames, and thinks better of it.
	const log = await create('\\Archive\\Trip\\log.txt');
	await ask(KIND.write, log.id, byte(1), u64(0), Buffer.from('one'));
	await ask(KIND.write, log.id, byte(1), u64(0), Buffer.from('two'));
	assert.strictEqual(await state(ask(KIND.rename, log.id, byte(0), text('\\Archive\\Trip\\LOG.txt'))), STATUS.ok);
	assert.ok((await ask(KIND.read, log.id, u64(0), u32(100))).data.equals(Buffer.from('onetwo')));
	assert.deepStrictEqual([
		await state(ask(KIND.rename, log.id, byte(1), text('\\Archive\\Trip\\film.bin'))), await state(ask(KIND.rename, log.id, byte(0), text('\\Archive\\None\\x'))), await state(ask(KIND.rename, log.id, byte(0), text('\\Archive\\x'))),
		await create('\\Archive\\Trip\\film.bin'), await create('\\Archive\\None\\x'), await create('\\Archive\\x.txt'), await create('\\Archive\\Trip\\a\uf03ab'), await create('\\x', true),
		await state(ask(KIND.canRemove, trip.id)), await state(ask(KIND.canRemove, now.id)), await state(ask(KIND.open, now.id)), await state(ask(KIND.canRemove, log.id)), await state(ask(KIND.close, log.id, byte(1))), await state(ask(KIND.stat, log.id))
	], [STATUS.readOnly, STATUS.notAFolder, STATUS.readOnly, STATUS.exists, STATUS.notAFolder, STATUS.readOnly, process.platform === 'win32' ? STATUS.name : (await find('\\Archive\\Trip\\a\uf03ab')), STATUS.readOnly,
		STATUS.readOnly, STATUS.readOnly, STATUS.readOnly, STATUS.ok, STATUS.ok, STATUS.gone]);
	assert.deepStrictEqual(logged, []);
	assert.ok((await seen())['Card/old.bin'].equals(old));
});

const possible = (async () => {
	if(process.platform === 'linux' && process.getuid()) return false;
	return !await dmid.drive.missing() && (process.platform !== 'linux' || /\bnfs\b/.test(fs.readFileSync('/proc/filesystems', 'utf8')));
})();
// Nothing here may use the drive from this process: it is what answers.
test('a real drive', { timeout: 600000 }, async t => {
	if(!await possible) {
		assert.ok(!process.env.DMID_REQUIRE_DRIVE, 'no drive can be opened here');
		return t.skip('no drive can be opened here');
	}
	const windows = process.platform === 'win32', run = (...a) => promisify(execFile)(...a).then(r => r.stdout, e => { throw new Error(`${e.message}\n${e.stdout}${e.stderr}`); });
	const ps = text => run('powershell', ['-NoProfile', '-Command', `$ErrorActionPreference = 'Stop'; ${text}`]);
	const { at, dir, mock, seen, open, log } = await setUp(t, { closed: 500, quiet: 3000, settle: 500 }), s = await open({ at: windows ? undefined : at('Drive') });
	t.diagnostic(`the drive is at ${s.top}`);
	const on = (...a) => path.join(s.top, ...a), want = await seen();
	// What is there now, for other programs: { path: [size, time in seconds, hash] }
	const there = async () => JSON.parse(await run(process.execPath, ['-e', `
		const fs = require('fs'), path = require('path'), out = {}, look = (dir, name) => {
			for(const e of fs.readdirSync(dir, { withFileTypes: true })) {
				const f = path.join(dir, e.name), p = name + e.name.normalize('NFC'), s = fs.statSync(f);
				if(s.isDirectory()) look(f, p + '/');
				else if(!e.name.startsWith('._')) out[p] = [s.size, Math.floor(s.mtimeMs / 1000), require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex')];
			}
		};
		look(process.argv[1], '');
		console.log(JSON.stringify(out));
	`, s.top], { maxBuffer: 1 << 26 }));
	const times = {}, expected = () => Object.fromEntries(Object.entries(want).sort(([a], [b]) => a < b ? -1 : 1).map(([p, data]) => [p, [data.length, times[p] || 1750000000, crypto.createHash('sha256').update(data).digest('hex')]]));
	const same = async () => assert.deepStrictEqual(Object.fromEntries(Object.entries(await there()).sort(([a], [b]) => a < b ? -1 : 1)), expected());
	const make = (folder, files) => {
		for(const [name, data] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(at(folder, name)), { recursive: true });
			fs.writeFileSync(at(folder, name), data);
			fs.utimesSync(at(folder, name), 1700000000, 1700000000);
		}
		return at(folder);
	};
	const expect = (folder, files) => { for(const [name, data] of Object.entries(files)) { want[`${folder}/${name}`] = data; times[`${folder}/${name}`] = 1700000000; } };
	await same();

	await t.test('cut and paste, by the programs of the system', async () => {
		const files = { 'film.bin': crypto.randomBytes(9000000), 'notes/Übersicht ä.txt': Buffer.from('hello'), 'notes/empty': Buffer.alloc(0), 'notes/deep/down.bin': crypto.randomBytes(70001) }, from = make('Trip', files);
		if(windows) await ps(`Copy-Item -LiteralPath '${from}' -Destination '${s.top}' -Recurse; Remove-Item -LiteralPath '${from}' -Recurse`);
		else await run('mv', [from, s.top]);
		assert.ok(!fs.existsSync(from));
		expect('Trip', files);
		await same();
	});
	await t.test('single files into a folder that is in the library already', async () => {
		const files = { 'one.bin': crypto.randomBytes(300000), 'two.txt': Buffer.from('two') }, from = make('more', files);
		if(windows) await run('cmd', ['/c', 'move', path.join(from, 'one.bin'), on('Card')]);
		else await run('cp', ['-p', path.join(from, 'one.bin'), on('Card')]);
		if(windows) await run('robocopy', [from, on('Card'), 'two.txt', '/MOV', '/R:1', '/W:1']).catch(e => { if(!/Files :\s+1\s+1/.test(e.message)) throw e; }); // it ends with 1 if something was copied
		else await run('mv', [path.join(from, 'two.txt'), on('Card')]);
		if(windows) assert.deepStrictEqual(filesIn(from), []);
		expect('Card', files);
		await same();
	});
	if(windows) await t.test('as Explorer does it', async () => {
		const files = { 'a.bin': crypto.randomBytes(3000000), 'sub/b.txt': Buffer.from('b') }, from = make('Explorer', files);
		// 0x614: without windows and questions
		await ps(`(New-Object -ComObject Shell.Application).NameSpace('${s.top}').MoveHere('${from}', 0x614); for($i = 0; $i -lt 300 -and (Test-Path -LiteralPath '${from}'); $i++) { Start-Sleep -Milliseconds 100 }`);
		assert.ok(!fs.existsSync(from), 'the original is gone');
		expect('Explorer', files);
		await same();
	});
	await t.test('renaming, deleting and writing at the end before it is moved', async () => {
		const file = on('Trip', 'new.txt'), other = on('Trip', 'other.txt'), data = Buffer.from('one\ntwo\n');
		if(windows) await ps(`[IO.File]::WriteAllText('${file}', "one\`n"); [IO.File]::AppendAllText('${file}', "two\`n"); Rename-Item -LiteralPath '${file}' other.txt; mkdir '${on('Trip', 'x')}' | Out-Null; [IO.File]::WriteAllText('${on('Trip', 'x', 'y')}', 'y'); Remove-Item -LiteralPath '${on('Trip', 'x')}' -Recurse; (Get-Item -LiteralPath '${other}').LastWriteTimeUtc = [DateTime]::new(2023, 11, 14, 22, 13, 20, [DateTimeKind]::Utc)`);
		else await run('sh', ['-ec', 'echo one > "$1"; echo two >> "$1"; mv "$1" "$2"; mkdir "$3"; echo y > "$3/y"; rm -r "$3"; TZ=UTC touch -t 202311142213.20 "$2"', 'sh', file, other, on('Trip', 'x')]);
		expect('Trip', { 'other.txt': data });
		await same();
	});
	await t.test('everything is moved into the library, and stays on the drive', async () => {
		s.start();
		await until(isDone(s), 'everything is moved');
		const all = await seen();
		assert.deepStrictEqual(Object.keys(all).sort(), Object.keys(want).sort());
		for(const [p, data] of Object.entries(want)) assert.ok(all[p].equals(data), p);
		assert.deepStrictEqual(filesIn(at('archive.json.drive')).filter(f => !/^(\._|\.DS_Store)/.test(path.basename(f))), []);
		await same();
	});
	await t.test('what is in the library cannot be changed', async () => {
		const film = on('Trip', 'film.bin'), change = [`fs.writeFileSync(f, 'x')`, `fs.appendFileSync(f, 'x')`, 'fs.unlinkSync(f)', `fs.renameSync(f, f + '2')`, `fs.writeFileSync(require('path').join(f, '../../../loose'), 'x')`, `fs.writeFileSync(require('path').join(f, '../../loose.txt'), 'x')`, `fs.writeFileSync(require('path').join(f, '../../Kept/new.txt'), 'x')`];
		for(const what of change) await assert.rejects(run(process.execPath, ['-e', `const fs = require('fs'), f = process.argv[1]; ${what}`, film]), /EROFS|EACCES|EPERM|EIO|UNKNOWN/, what);
		await same();
	});
	await t.test('more can be put into it afterwards', async () => {
		const files = { 'later.bin': crypto.randomBytes(5000) }, from = make('later', files);
		if(windows) await run('cmd', ['/c', 'move', path.join(from, 'later.bin'), on('Trip')]);
		else await run('mv', [path.join(from, 'later.bin'), on('Trip')]);
		expect('Trip', files);
		await until(async () => isDone(s)() && (await seen())['Trip/later.bin'], 'it is moved');
		await same();
	});
	assert.deepStrictEqual(log.filter(m => /problem|Drive:/.test(m)), []);

	await t.test('dmid drive --write', async () => {
		const other = at('second.json'), env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1', DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_CONNECTIONS: '4', DMID_GROUPS: 'alt.binaries.test', DMID_FROM: 'test <test@example.com>' });
		await curate.create(other, { title: 'Second' });
		const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), 'drive', '--write', '--buffer', at('Waiting'), ...(windows ? [] : ['--at', at('Drive 2')]), other], { env, stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		child.stderr.on('data', d => { out += d; });
		const ended = new Promise(resolve => child.on('exit', resolve));
		t.after(async () => { child.kill(); await ended; });
		const where = await new Promise((resolve, reject) => {
			child.stdout.on('data', d => { out += d; const m = /^Drive: {2}(.+?)\r?$/m.exec(out); if(m) resolve(m[1]); });
			ended.then(code => reject(new Error(`ended (${code})\n${out}`)));
		});
		const top = path.join(windows ? where + '\\' : where, 'Second'), from = make('Films', { 'f.bin': Buffer.alloc(1000, 1) });
		if(windows) await ps(`Copy-Item -LiteralPath '${from}' -Destination '${top}' -Recurse`);
		else await run('cp', ['-R', from, top]);
		child.kill('SIGINT');
		await ended;
		if(!windows) assert.match(out, /1 file \(1\.00 kB\) is not in the library yet, only on this computer, in .*Waiting/);
		const [waits] = filesIn(at('Waiting')).filter(f => !path.basename(f).startsWith('._'));
		assert.strictEqual(path.basename(waits || ''), 'f.bin', out);
		assert.ok(fs.readFileSync(waits).equals(Buffer.alloc(1000, 1)));
	});
});
