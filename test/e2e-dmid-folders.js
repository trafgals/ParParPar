"use strict";

// Whole folders in a library: many small files in one upload, a list in pages, changes, interruptions.
// Run: node test/e2e-dmid-folders.js
//
// DMID_FOLDERS=1000000 also makes that many small files, publishes them, and looks at them on a drive.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');

const { library, curate, folders } = dmid;
const collect = async it => { const out = []; for await (const x of it) out.push(x); return out; };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const old = new Date(Date.now() - 100000);

async function setUp(t, opts) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-folders-')));
	const mock = await new MockNntp(opts).start(), pool = new dmid.Pool(mock.config());
	t.after(async () => {
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const write = (name, data) => {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, data);
		fs.utimesSync(file, old, old);
		return file;
	};
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
		DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
	const run = (...args) => new Promise(resolve => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	const lib = path.join(dir, 'archive.json');
	await curate.create(lib, { title: 'Archive' });
	const add = async (name, as) => {
		const l = await curate.load(lib), entry = curate.addFolder(l, lib, path.join(dir, name), as);
		await curate.save(lib, l);
		return entry;
	};
	const sizes = { big: 300000, pack: { bytes: 500000, files: 100 } };
	const publish = more => curate.publish(lib, conn, Object.assign({ sizes }, more));
	// What a reader finds: { path: content }, or null for a folder
	const seen = async link => {
		const list = await library.fetchLibrary(link, [pool]), out = {};
		const tree = library.openFolders(list.folders, [pool]);
		const uploads = new Map();
		for await (const e of tree.all()) {
			const name = e.path ? `${e.path}/${e.name}` : e.name;
			if(e.folder) out[name] = null;
			else if(!e.size) out[name] = Buffer.alloc(0);
			else {
				const id = dmid.link.id(e.link);
				if(!uploads.has(id)) uploads.set(id, new dmid.Reader(e.link, [pool]));
				out[name] = Buffer.from(await uploads.get(id).read(e.offset, e.offset + e.size, {}));
			}
		}
		return { out, uploads: uploads.size, list, tree };
	};
	return { dir, mock, pool, conn, write, env, run, lib, add, publish, seen, link: async () => curate.linkOf(await curate.load(lib)) };
}

test('what is on the disk, in the order of the list', async t => {
	const { dir, write } = await setUp(t);
	for(const n of ['b/x.txt', 'b c/y.txt', 'b/x/z.txt', 'B2.txt', 'a.txt', '.DS_Store', 'b/Thumbs.db', 'b/._x.txt', 'film.mp4.dmid', 'film.mp4.dmid-upload', 'e\u0301.txt']) write('in/' + n, n);
	fs.mkdirSync(path.join(dir, 'in/empty'));
	const left = [], roots = [{ name: 'Zoo', dir: path.join(dir, 'in/b') }, { name: 'In', dir: path.join(dir, 'in') }];
	if(process.platform !== 'win32') {
		fs.symlinkSync('a.txt', path.join(dir, 'in/link.txt'));
		fs.writeFileSync(path.join(dir, 'in/new\nline'), 'x');
	}
	const all = await collect(folders.walk(roots, { skip: f => f.endsWith('a.txt'), onskip: (f, why) => left.push(path.basename(f) + ': ' + why) }));
	assert.deepStrictEqual(all.map(e => (e.path ? e.path + '/' : '') + e.name + (e.folder ? '/' : '')), ['In/', 'Zoo/', 'In/b/', 'In/b c/', 'In/B2.txt', 'In/empty/', 'In/\u00e9.txt',
		'In/b/x/', 'In/b/x.txt', 'In/b c/y.txt', 'In/b/x/z.txt', 'Zoo/x/', 'Zoo/x.txt', 'Zoo/x/z.txt']);
	if(process.platform !== 'win32') assert.deepStrictEqual(left.sort(), ['link.txt: it is a link to something else', 'new\nline: its name cannot be used']);
	assert.strictEqual(all.find(e => e.name === 'x.txt').time, Math.floor(old / 1000));
	await assert.rejects(collect(folders.walk([{ name: 'gone', dir: path.join(dir, 'gone') }])), /cannot be read.*gone/, 'a disk that is not there does not look empty');
});

test('a library with a folder: packed, read back, changed, taken out', async t => {
	const { dir, mock, write, lib, add, publish, seen, link, pool } = await setUp(t);
	const files = {};
	for(let i = 0; i < 250; i++) files[`photos/${i % 5}/${i}.jpg`] = crypto.randomBytes(i % 7 === 0 ? 0 : 100 + i * 37);
	files['photos/big.mp4'] = crypto.randomBytes(400000);
	files['photos/ä ö/ß.txt'] = Buffer.from('ß');
	for(const [n, data] of Object.entries(files)) write(n, data);
	const expect = () => {
		const out = {};
		for(const [n, data] of Object.entries(files)) {
			const parts = n.split('/').slice(1);
			for(let i = 0; i < parts.length; i++) out[['Photos', ...parts.slice(0, i)].join('/')] = null;
			out[['Photos', ...parts].join('/')] = data;
		}
		return out;
	};
	assert.deepStrictEqual(await add('photos', 'Photos'), { name: 'Photos', path: 'photos' });
	await assert.rejects(add('photos', 'Again'), /are in each other/);
	await assert.rejects(add('photos/1', 'One'), /are in each other/);
	let r = await publish();
	assert.deepStrictEqual([r.first, r.folders.added, r.folders.kept, r.folders.left, r.folders.top.files], [true, 252 - 36, 0, [], 252]);
	assert.ok(!fs.existsSync(lib + '.work'), 'nothing is left of the work');
	let s = await seen(await link());
	assert.deepStrictEqual(s.out, expect());
	assert.ok(s.uploads >= 4 && s.uploads <= 7, `${s.uploads} uploads`);
	assert.strictEqual(s.list.folders.bytes, Object.values(files).reduce((a, b) => a + b.length, 0));
	const film = await s.tree.find('Photos', 'big.mp4');
	assert.deepStrictEqual([film.link.xl, film.offset, film.link.dn], [400000, 0, 'big.mp4'], 'a big file has a link of its own');

	// Nothing new: nothing is posted.
	let posted = mock.count.POST;
	r = await publish();
	assert.deepStrictEqual([r.changed, r.folders.added, r.folders.kept, mock.count.POST - posted], [false, 0, 216, 0]);

	// One file is new, one is different, one has gone, one was renamed.
	posted = mock.count.POST;
	files['photos/3/new.jpg'] = crypto.randomBytes(5000);
	files['photos/1/1.jpg'] = crypto.randomBytes(500);
	files['photos/2/two.jpg'] = files['photos/2/2.jpg'];
	write('photos/3/new.jpg', files['photos/3/new.jpg']);
	fs.writeFileSync(path.join(dir, 'photos/1/1.jpg'), files['photos/1/1.jpg']); // just now
	fs.renameSync(path.join(dir, 'photos/2/2.jpg'), path.join(dir, 'photos/2/two.jpg'));
	fs.unlinkSync(path.join(dir, 'photos/4/4.jpg'));
	delete files['photos/2/2.jpg'];
	delete files['photos/4/4.jpg'];
	r = await publish();
	assert.deepStrictEqual([r.changed, r.folders.added, r.folders.kept], [true, 3, 213]);
	assert.ok(mock.count.POST - posted < 40, `${mock.count.POST - posted} articles`);
	s = await seen(await link());
	assert.deepStrictEqual(s.out, expect());

	// The folders are left alone.
	fs.renameSync(path.join(dir, 'photos'), path.join(dir, 'elsewhere'));
	await assert.rejects(publish(), /cannot be read.*photos/);
	r = await publish({ keepFolders: true });
	assert.deepStrictEqual([r.changed, r.folders], [false, null]);
	fs.renameSync(path.join(dir, 'elsewhere'), path.join(dir, 'photos'));

	// Everything of it is looked after.
	const uploads = [];
	await dmid.care.visit(await link(), [pool], { upload: u => { uploads.push(u); }, copies() {}, covers() {} });
	assert.ok(uploads.some(u => u.title.startsWith('"Photos/')) && uploads.length > s.uploads, JSON.stringify(uploads.map(u => [u.title, u.part])));

	const l = await curate.load(lib);
	assert.deepStrictEqual((await curate.remove(l, ['Photos'], dir)).map(g => g.title), ['Photos/']);
	await curate.save(lib, l);
	r = await publish();
	assert.deepStrictEqual([r.changed, (await library.fetchLibrary(await link(), [pool])).folders], [true, null]);
});

test('an upload that is interrupted goes on, and files that change meanwhile wait', async t => {
	const { dir, mock, write, lib, add, publish, seen, link } = await setUp(t);
	const files = {};
	for(let i = 0; i < 60; i++) {
		files[`data/${String(i).padStart(3, '0')}`] = crypto.randomBytes(30000);
		write(`data/${String(i).padStart(3, '0')}`, files[`data/${String(i).padStart(3, '0')}`]);
	}
	await add('data');
	const ctl = new AbortController(), bodies = new Set();
	let n = 0;
	mock.onpost = id => {
		bodies.add(id);
		if(++n === 13) ctl.abort();
	};
	await assert.rejects(publish({ signal: ctl.signal }), { name: 'AbortError' });
	const names = fs.readdirSync(lib + '.work').filter(f => f.endsWith('.jsonl'));
	assert.ok(names.some(f => f.startsWith('done-')) && names.some(f => f.startsWith('pack-')), names.join());
	mock.onpost = null;
	const before = mock.articles.size;
	const r = await publish();
	assert.strictEqual(r.folders.top.files, 60);
	assert.ok(mock.articles.size - before < 60, `${before}, then ${mock.articles.size}`);
	assert.deepStrictEqual((await seen(await link())).out, Object.fromEntries([['data', null], ...Object.entries(files)]));

	// Changed while it is being uploaded: what is with it in a pack is uploaded with others, and it itself waits.
	const file = path.join(dir, 'data', '100');
	fs.writeFileSync(file, 'first version, that is long enough');
	fs.utimesSync(file, old, old);
	files['data/101'] = Buffer.from('one more');
	write('data/101', files['data/101']);
	fs.writeFileSync(path.join(dir, 'data/005'), 'version 2');
	fs.utimesSync(path.join(dir, 'data/005'), old, old);
	mock.onpost = () => { fs.writeFileSync(file, String(Math.random())); fs.writeFileSync(path.join(dir, 'data/005'), 'version ' + Math.random()); };
	const again = await publish();
	mock.onpost = null;
	assert.deepStrictEqual(again.folders.left.map(l => [path.basename(l.file), l.why]).sort(), [['005', 'it is being changed, so the library keeps the version before'], ['100', 'it is being changed']]);
	assert.deepStrictEqual((await seen(await link())).out, Object.fromEntries([['data', null], ...Object.entries(files)]));
	const last = await publish();
	assert.deepStrictEqual([last.folders.added, last.folders.left], [2, []]);
	const { out } = await seen(await link());
	assert.deepStrictEqual([String(out['data/005']), String(out['data/100'])], [fs.readFileSync(path.join(dir, 'data/005'), 'utf8'), fs.readFileSync(file, 'utf8')]);
});

test('what must not or need not be uploaded', async t => {
	const { dir, write, lib, add, publish, seen, link, conn, pool } = await setUp(t);
	// The library file holds the key, and this one is in the folder that it is about.
	write('docs/readme.txt', 'hello');
	write('docs/other.json', fs.readFileSync(lib, 'utf8'));
	const film = write('docs/film.mp4', crypto.randomBytes(100000));
	const { link: own } = await dmid.upload(Object.assign({ file: film }, conn));
	const l = await curate.load(lib);
	curate.addFolder(l, lib, dir, 'All');
	await curate.save(lib, l);
	const r = await publish();
	assert.deepStrictEqual(r.folders.left.map(l => [path.basename(l.file), l.why]), [['other.json', 'it holds the key of a library']]);
	const s = await seen(await link());
	assert.deepStrictEqual(Object.keys(s.out), ['All', 'All/docs', 'All/docs/film.mp4', 'All/docs/readme.txt']);
	assert.strictEqual(dmid.link.id((await s.tree.find('All/docs', 'film.mp4')).link), dmid.link.id(own), 'uploaded before with dmid post');
	const key = read(lib).key;
	for(const data of Object.values(s.out)) assert.ok(!data || !data.includes(key));
});

test('the commands', async t => {
	const { dir, write, run, lib } = await setUp(t);
	for(let i = 0; i < 20; i++) write(`my files/${i % 2 ? 'odd' : 'even'}/${i}.txt`, `file ${i}`);
	let r = await run('library', 'folder', 'archive.json', 'my files', '--name', 'Files');
	assert.deepStrictEqual([r.code, r.stderr], [0, '']);
	assert.deepStrictEqual(read(lib).folders, [{ name: 'Files', path: 'my files' }]);
	assert.notStrictEqual((await run('library', 'folder', 'archive.json', 'nothing')).code, 0);
	r = await run('library', 'publish', 'archive.json');
	assert.strictEqual(r.code, 0, r.stderr);
	const link = /magnet:\S+/.exec(r.stdout)[0];
	assert.match(r.stderr, /20 files.*uploaded/);
	r = await run('library', 'show', link);
	assert.match(r.stdout, /Folders: 20 files/);
	assert.match(r.stdout, /Files\//);
	r = await run('library', 'show', link, 'Files/odd');
	assert.deepStrictEqual(r.stdout.match(/\d+\.txt/g).sort(), ['1.txt', '11.txt', '13.txt', '15.txt', '17.txt', '19.txt', '3.txt', '5.txt', '7.txt', '9.txt']);
	r = await run('check', link);
	assert.strictEqual(r.code, 0, r.stdout + r.stderr);
	r = await run('library', 'remove', 'archive.json', 'Files');
	assert.strictEqual(r.code, 0, r.stderr);
	assert.deepStrictEqual(read(lib).folders, []);
	assert.ok(fs.existsSync(path.join(dir, 'my files/odd/1.txt')));
});

test('a very large number of files', { skip: !process.env.DMID_FOLDERS && 'set DMID_FOLDERS to the number of files' }, async t => {
	const count = Number(process.env.DMID_FOLDERS), { dir, mock, pool, lib, add, conn, link } = await setUp(t), each = 1000;
	const began = Date.now(), lap = what => t.diagnostic(`${what} (${((Date.now() - began) / 1000).toFixed(0)} s, ${Math.round(process.memoryUsage().rss / 1e6)} MB of memory)`);
	const name = i => `${String(Math.floor(i / each) % 100).padStart(2, '0')}/${String(Math.floor(i / each)).padStart(5, '0')}/${i}.txt`, content = i => Buffer.from(`This is file ${i}. `.repeat(1 + i % 10));
	const group = Array.from({ length: Math.ceil(count / each) }, (_, g) => g);
	await dmid.forEachLimit(group, 4, async g => {
		const folder = path.join(dir, 'data', path.dirname(name(g * each)));
		fs.mkdirSync(folder, { recursive: true });
		for(let i = g * each; i < Math.min(count, (g + 1) * each); i++) fs.writeFileSync(path.join(folder, `${i}.txt`), content(i));
		await new Promise(resolve => setImmediate(resolve));
	});
	lap(`${count} files are on the disk`);
	await add('data');
	let r = await curate.publish(lib, conn, {});
	assert.deepStrictEqual([r.folders.added, r.folders.top.files, r.folders.left], [count, count, []]);
	lap(`published, with ${mock.count.POST} articles`);
	const posted = mock.count.POST;
	fs.writeFileSync(path.join(dir, 'data', name(count >> 1)), 'changed');
	fs.writeFileSync(path.join(dir, 'data', 'one more.txt'), 'new');
	r = await curate.publish(lib, conn, {});
	assert.deepStrictEqual([r.folders.added, r.folders.kept], [2, count - 1]);
	lap(`published again after two changes, with ${mock.count.POST - posted} articles`);

	const volume = new dmid.drive.LibrariesVolume([pool]);
	t.after(() => volume.close());
	volume.add(await link());
	const to = async where => { let n = volume.root(); for(const p of ['Archive', 'data', ...where.split('/')]) n = await volume.find(n, p, { anyCase: true }); return n; };
	const bodies = mock.count.BODY, start = Date.now();
	assert.strictEqual((await to(path.dirname(name(count - 1)))).folder, true);
	for(const i of [0, count - 1, (count >> 1) + 1]) {
		const n = await to(name(i));
		assert.ok((await volume.read(n, 0, n.size)).equals(content(i)));
	}
	lap(`three files from three places read on the drive, with ${mock.count.BODY - bodies} articles, in ${Date.now() - start} ms`);
	const folder = await to(path.dirname(name(0)));
	assert.strictEqual((await volume.list(folder, 0, 5000)).entries.length, Math.min(count, each));
	const checked = await dmid.care.lookAfter(await link(), { read: [pool] }, {});
	assert.deepStrictEqual([checked.missing, checked.lost], [0, []]);
	lap(`all ${checked.articles} articles checked`);
});
