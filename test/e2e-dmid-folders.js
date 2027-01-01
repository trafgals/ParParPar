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
const browser = require('./support/browser');
const { MockNntp } = require('./support/mock-nntp');
const { fakeFfmpeg } = require('./support/fake-ffmpeg');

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

// Videos of 2,000 bytes and more count as such here.
const SMALL = { small: dmid.small.DEFAULT, sizes: { big: 300000, video: 2000, pack: { bytes: 500000, files: 100 } } };
const noFake = process.platform === 'win32' && 'a stand-in for ffmpeg cannot be started on Windows';
const all = { h264_nvenc: 10, libx264: 30 };
// The heights of the small versions that a link has
const heights = async (l, pool) => { const list = await dmid.versions.fetchList(l, [pool]); return list && list.versions.map(v => v.height); };

test('videos in a folder get small versions, and are not packed', { skip: noFake }, async t => {
	const { dir, mock, pool, write, lib, add, publish, seen, link } = await setUp(t), fake = fakeFfmpeg(dir), env = fake.env({ speed: all });
	const files = { 'in/a.txt': 'a', 'in/clip 1.mp4': crypto.randomBytes(5000), 'in/clip 2.mkv': crypto.randomBytes(5000), 'in/m.txt': 'm', 'in/tiny.mp4': crypto.randomBytes(1000), 'in/z.txt': 'z' };
	for(const [n, data] of Object.entries(files)) write(n, data);
	await add('in', 'in');
	const steps = [], r = await publish(Object.assign({ env, onstep: s => { if(s.making) steps.push(s.making.step); } }, SMALL));
	assert.deepStrictEqual([r.folders.added, r.folders.left, r.folders.plain], [6, [], []]);
	assert.deepStrictEqual(Array.from(new Set(steps)).sort(), ['convert', 'list', 'upload'], 'what is done for them is told');
	assert.ok(!fs.existsSync(lib + '.work'), 'nothing is left of the work');
	const s = await seen(await link());
	for(const [n, data] of Object.entries(files)) assert.deepStrictEqual(s.out[n], Buffer.from(data), n);
	assert.strictEqual(s.uploads, 3, 'two videos, and one pack for all others, although they lie between them');
	for(const n of ['clip 1.mp4', 'clip 2.mkv']) {
		const e = await s.tree.find('in', n);
		assert.deepStrictEqual([e.link.xl, e.offset, e.link.dn], [5000, 0, n]);
		assert.deepStrictEqual(await heights(e.link, pool), [480, 1080], 'this stands in for HEVC in 4K, which not everything can play');
	}
	// The same as whoever opens it in a folder on the page gets it
	const server = new dmid.StreamServer([pool]), page = await server.listen(0), id = server.open(dmid.link.formatLibrary(await link())).id;
	t.after(() => server.close());
	const open = async () => (await fetch(`${page}api/folder/${id}/${encodeURIComponent('in/clip 1.mp4')}`, { method: 'POST' })).json();
	const until = Date.now() + 10000;
	let item = await open();
	while(!item.versions.length && Date.now() < until) { await new Promise(done => setTimeout(done, 50)); item = await open(); }
	assert.deepStrictEqual(item.versions.map(v => v.label), ['480p', '1080p']);

	const posted = mock.count.POST;
	await publish(Object.assign({ env }, SMALL));
	assert.strictEqual(mock.count.POST, posted, 'nothing is new');

	// Without ffmpeg, and if it cannot do it, the videos are uploaded all the same.
	const log = [], missing = { DMID_FFMPEG: path.join(dir, 'none', 'ffmpeg') }, clip = async n => (await (await seen(await link())).tree.find('in', n)).link;
	for(const n of ['in/clip 3.mp4', 'in/clip 4.mp4']) write(n, crypto.randomBytes(3000));
	let after = await publish(Object.assign({ env: missing, log: m => log.push(m) }, SMALL));
	assert.deepStrictEqual([after.folders.added, after.folders.plain, log.filter(m => /ffmpeg is not installed/.test(m)).length], [2, [], 1]);
	assert.strictEqual(await heights(await clip('clip 3.mp4'), pool), null);
	const broken = write('in/clip 5.mp4', crypto.randomBytes(3000));
	after = await publish(Object.assign({ env: fake.env({ speed: {} }) }, SMALL));
	assert.deepStrictEqual([after.folders.added, after.folders.plain.map(p => p.file)], [1, [broken]]);
	assert.match(after.folders.plain[0].why, /does not work here/);
	// As the settings say
	write('in/clip 6.mp4', crypto.randomBytes(3000));
	after = await publish(Object.assign({ env }, SMALL, { small: null }));
	assert.deepStrictEqual([after.folders.added, after.folders.plain, await heights(await clip('clip 6.mp4'), pool)], [1, [], null]);
});

test('a video in a folder gets a small version with the command as well, unless the settings say no', { skip: noFake }, async t => {
	const { dir, pool, write, run, env, lib, add, seen, link } = await setUp(t), fake = fakeFfmpeg(dir);
	Object.assign(env, fake.env({ speed: all }));
	write('in/clip.mp4', crypto.randomBytes(5 << 20));
	await add('in', 'in');
	const clip = async n => (await (await seen(await link())).tree.find('in', n)).link;
	let r = await run('library', 'publish', lib);
	assert.strictEqual(r.code, 0, r.stderr);
	assert.deepStrictEqual(await heights(await clip('clip.mp4'), pool), [480, 1080]);
	fs.writeFileSync(path.join(dir, 'dmid.json'), JSON.stringify({ small: false }));
	env.DMID_CONFIG = path.join(dir, 'dmid.json');
	write('in/other.mp4', crypto.randomBytes(5 << 20));
	r = await run('library', 'publish', lib);
	assert.strictEqual(r.code, 0, r.stderr);
	assert.strictEqual(await heights(await clip('other.mp4'), pool), null);
});

test('several videos go up side by side, and if one fails none of them goes on', { skip: noFake }, async t => {
	const { dir, mock, conn, write, lib, add, seen, link } = await setUp(t), fake = fakeFfmpeg(dir), env = fake.env({ speed: { libx264: 100 } }), files = {};
	for(let i = 0; i < 8; i++) write(`in/${i}.mp4`, files[`in/${i}.mp4`] = crypto.randomBytes(3000 + i));
	files['in/b.txt'] = Buffer.from('b');
	write('in/b.txt', 'b');
	await add('in', 'in');
	// One cannot be uploaded: its news server says so in the middle of it.
	let posts = 0, most = 0;
	const wrong = { post: (...a) => { if(++posts > 12) throw Object.assign(new Error('no more'), { permanent: true }); return conn.post.post(...a); } };
	const failing = Object.assign({}, conn, { post: new Proxy(conn.post, { get: (o, k) => k === 'post' ? wrong.post : typeof o[k] === 'function' ? o[k].bind(o) : o[k] }) });
	await assert.rejects(curate.publish(lib, failing, Object.assign({ env }, SMALL)), /no more/);
	const then = mock.count.POST;
	await new Promise(done => setTimeout(done, 300));
	assert.strictEqual(mock.count.POST, then, 'nothing goes on afterwards');
	const names = new Set();
	const r = await curate.publish(lib, conn, Object.assign({ env, onstep: s => { if(s.phase === 'upload') { names.add(s.name); most = Math.max(most, s.files + 1); } } }, SMALL));
	assert.deepStrictEqual([r.folders.left, r.folders.plain, r.folders.top.files, fs.existsSync(lib + '.work')], [[], [], 9, false]);
	assert.ok(names.size >= 2 && most >= 2);
	const { out, tree } = await seen(await link());
	for(const [n, data] of Object.entries(files)) assert.deepStrictEqual(out[n], data, n);
	for(let i = 0; i < 8; i++) assert.deepStrictEqual(await heights((await tree.find('in', `${i}.mp4`)).link, conn.post), [480, 1080]);
	// They all are of one kind, so the way to convert them was looked for only once in each run.
	const tried = fs.readFileSync(path.join(dir, 'fake-ffmpeg.log'), 'utf8').split('\n').filter(l => l === 'sample: libx264').length;
	assert.ok(tried <= 1, `${tried} times`);
});

test('a video that changes while it is converted does not get the small versions of its new content (cubic review 6580506001, 5114141737)', { skip: noFake, timeout: 60000 }, async t => {
	const { dir, pool, write, lib, add, publish, seen, link } = await setUp(t), fake = fakeFfmpeg(dir), env = fake.env({ speed: all }), { addVersions } = dmid.small;
	write('in/clip.mp4', crypto.randomBytes(5000));
	await add('in', 'in');
	const made = [], data = crypto.randomBytes(6000);
	// cubic review 6580592826, 5114219156: first the video itself is uploaded and then checked, and it is changed in the middle of the conversion after that.
	let complete = 0, go, changed = false;
	const uploaded = new Promise(resolve => { go = resolve; });
	dmid.small.addVersions = async (...a) => {
		const opts = a.pop(), first = !made.length;
		made.push(a[0]);
		if(first) await uploaded;
		return addVersions(...a, Object.assign({}, opts, { onstep: s => {
			if(first && !changed && s && s.step === 'convert' && fake.whole().length) {
				changed = true;
				write('in/clip.mp4', data);
			}
			opts.onstep(s);
		} }));
	};
	try {
		const first = await publish(Object.assign({ env, onstep: s => { if(s.phase === 'upload' && s.now === 5000 && ++complete === 2) go(); } }, SMALL));
		assert.ok(changed);
		assert.deepStrictEqual([first.folders.added, first.folders.left.length, await heights(made[0], pool)], [0, 1, null]);
		const r = await publish(Object.assign({ env }, SMALL));
		assert.deepStrictEqual([r.folders.added, r.folders.left, fs.existsSync(lib + '.work')], [1, [], false]);
	} finally { dmid.small.addVersions = addVersions; }
	const s = await seen(await link());
	assert.deepStrictEqual([s.out['in/clip.mp4'], await heights((await s.tree.find('in', 'clip.mp4')).link, pool)], [data, [480, 1080]]);
});

test('what is done counts as done at once (cubic review 6580506001, 5114141771)', { skip: noFake }, async t => {
	const { dir, write, add, publish } = await setUp(t), env = fakeFfmpeg(dir).env({ speed: { libx264: 100 } }), { drop } = folders.Work.prototype;
	for(let i = 0; i < 6; i++) write(`in/${i}.mp4`, crypto.randomBytes(3000 + i * 9000));
	await add('in', 'in');
	let done = 0;
	const wrong = [];
	folders.Work.prototype.drop = async function(...a) {
		done++;
		await new Promise(ok => setTimeout(ok, 300));
		return drop.apply(this, a);
	};
	try { await publish(Object.assign({ env, onstep: s => { if(s.phase === 'upload' && s.files < done) wrong.push([s.files, done]); } }, SMALL)); } finally { folders.Work.prototype.drop = drop; }
	assert.deepStrictEqual([done, wrong], [6, []]);
});

test('two lists of folders become one, with everything that is in any of them (cubic review 6580592826, 5114219167)', async t => {
	const { conn, pool, mock, dir: dir0 } = await setUp(t), { tree } = dmid;
	const at = (path, name, n) => ({ path, name, folder: false, size: n, time: 5, link: dmid.link.create({ salt: Buffer.alloc(32, n), xl: n, dn: name }), offset: 0 }), dir = (path, name) => ({ path, name, folder: true, time: 0 });
	const sorted = l => l.sort((a, b) => tree.compare(a.path, a.name, b.path, b.name)), one = sorted([dir('', 'a'), at('a', 'x', 1), at('a', 'y', 2), dir('', 'b'), at('b', 'z', 3)]), two = sorted([dir('', 'a'), at('a', 'w', 4), at('a', 'x', 5), at('a', 'y', 2), dir('', 'c'), at('c', 'q', 6)]);
	// Nothing has to give way, not even a file to a folder of its name.
	one.push(at('b', 'both', 7));
	sorted(one);
	two.push(dir('', 'b'), dir('b', 'both'), at('b/both', 'deep', 8), at('a', 'x (2)', 9));
	sorted(two);
	const open = l => ({ all: () => l, find: async (path, name) => l.find(e => e.path === path && e.name === name) || null }), work = path.join(dir0, 'merge.work'), merge = async (lists, most) => {
		let kept = 0;
		const clashes = [], top = await folders.mergeFolders(lists.map(open), async text => {
			const data = tree.packPage(text);
			return { link: await library.postPage(data, conn), hash: tree.sha256(data) };
		}, { work, most, onclash: (...names) => {
			clashes.push(names);
			if(fs.existsSync(work)) kept = Math.max(kept, fs.readdirSync(work).length);
		} });
		return { clashes, kept, all: await collect(library.openFolders(top, [pool]).all()) };
	};
	const { all, clashes } = await merge([one, two]);
	assert.deepStrictEqual(all.filter(e => !e.folder).map(e => [e.path, e.name, e.link.salt[0]]), [['a', 'w', 4], ['a', 'x', 1], ['a', 'x (2)', 9], ['a', 'x (3)', 5], ['a', 'y', 2], ['b', 'both (2)', 7], ['b', 'z', 3], ['b/both', 'deep', 8], ['c', 'q', 6]]);
	assert.deepStrictEqual([all.filter(e => e.folder).map(e => e.name), clashes, mock.count.POST > 0], [['a', 'b', 'c', 'both'], [['a/x', 'a/x (3)'], ['b/both', 'b/both (2)']], true]);
	assert.deepStrictEqual((await merge([all, all])).clashes, []);

	// cubic review 6580633140, 5114255766: there can be millions of such files, so they are not all kept in memory.
	const many = n => Array.from({ length: 9 }, (_, i) => at('a', `${i}.txt`, 10 * n + i + 1)), long = n => at('a', `${'ä'.repeat(125)}${n % 2 ? 'x' : 'y'}.txt`, 200 + n);
	const lists = [[dir('', 'a'), ...many(1), long(1), long(2)], [dir('', 'a'), ...many(2), long(3), long(4)], [dir('', 'a'), ...many(3)]].map(sorted), big = await merge(lists);
	const small = await merge(lists, 2);
	// cubic review 6580671144: what is left of one that was interrupted goes away, although this one has nothing to keep there. It holds links.
	fs.mkdirSync(work);
	fs.writeFileSync(path.join(work, 'renamed-3.jsonl'), 'x');
	await merge([all, all]);
	assert.deepStrictEqual([small.kept > 2, fs.existsSync(work), big.kept], [true, false, 0]);
	assert.deepStrictEqual(small.all.map(e => [e.path, e.name, e.size, e.time, e.link && e.link.salt[0]]), big.all.map(e => [e.path, e.name, e.size, e.time, e.link && e.link.salt[0]]));
	assert.deepStrictEqual(big.all.filter(e => e.link).map(e => e.link.salt[0]).sort((a, b) => a - b), [...[1, 2, 3].flatMap(n => many(n)), ...[1, 2, 3, 4].map(long)].map(e => e.size).sort((a, b) => a - b), 'all of them are there');
	assert.deepStrictEqual(big.all.filter(e => /^3\b/.test(e.name)).map(e => [e.name, e.size]), [['3 (2).txt', 24], ['3 (3).txt', 34], ['3.txt', 14]]);
});

test('a video in a folder whose small version is interrupted goes on', { skip: noFake }, async t => {
	const { dir, pool, write, lib, add, publish, seen, link } = await setUp(t), fake = fakeFfmpeg(dir), env = fake.env({ speed: all }), stop = new AbortController();
	const data = crypto.randomBytes(5000);
	write('in/clip.mp4', data);
	await add('in', 'in');
	await assert.rejects(publish(Object.assign({ env, signal: stop.signal, onstep: s => { if(s.making && s.making.step === 'upload') stop.abort(new Error('enough')); } }, SMALL)), /enough/);
	assert.ok(fs.readdirSync(lib + '.work').some(n => n.endsWith('.dmid-small')), 'what was made is still there');
	assert.strictEqual(fake.whole().length, 1);
	const r = await publish(Object.assign({ env }, SMALL));
	assert.deepStrictEqual([r.folders.added, fake.whole().length, fs.existsSync(lib + '.work')], [1, 1, false], 'nothing is converted twice');
	const s = await seen(await link());
	assert.deepStrictEqual([s.out['in/clip.mp4'], await heights((await s.tree.find('in', 'clip.mp4')).link, pool)], [data, [480, 1080]]);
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
	// cubic review 5065118041: by another name, as "Photos" is on Windows
	fs.symlinkSync(dir, path.join(dir, 'other'), 'junction');
	for(const name of ['other/photos', 'other/photos/1', 'other']) await assert.rejects(add(name, 'Again'), /are in each other/, name);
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
	// cubic reviews 5065156424 and 5065156459: something of an upload that was never finished, one of it cut off while it was written
	const work = new folders.Work(lib + '.work');
	await work.write('pack', 1, 1, null, []);
	await work.write('done', 2, 1, null, []);
	fs.writeFileSync(work.file('pack', 3, 1, 'new'), '{"li');
	r = await publish();
	assert.deepStrictEqual([r.changed, (await library.fetchLibrary(await link(), [pool])).folders], [true, null]);
	assert.ok(!fs.existsSync(lib + '.work'), 'nothing is left of the work');
	// Somebody else's file in there is none of our business.
	fs.mkdirSync(lib + '.work');
	fs.writeFileSync(path.join(lib + '.work', 'mine.new'), 'mine');
	await publish();
	assert.deepStrictEqual(fs.readdirSync(lib + '.work'), ['mine.new']);
});

// cubic review 5065156431
test('a library file that was written by hand: folders that are in each other', async t => {
	const { dir, write, lib, publish } = await setUp(t);
	write('one/two/x.txt', 'x');
	write('one more/y.txt', 'y');
	fs.symlinkSync(path.join(dir, 'one', 'two'), path.join(dir, 'link'), 'junction');
	const l = await curate.load(lib), has = async (...paths) => {
		l.folders = paths.map((p, i) => ({ name: `Folder ${i}`, path: p }));
		await curate.save(lib, l);
		return publish();
	};
	for(const paths of [['one', 'one/two'], ['one/two', 'one'], ['one', './one'], ['one more', 'one', 'link']]) await assert.rejects(has(...paths), /"Folder \d" and "Folder \d" of the library are in each other/, paths.join());
	assert.strictEqual((await has('one', 'one more')).folders.top.files, 2);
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

// cubic review 5065118069
test('a folder that is a link: what it leads to when it is added is what is published', async t => {
	const { dir, write, lib, add, publish, seen, link } = await setUp(t);
	write('wanted/a.txt', 'a');
	write('private/b.txt', 'b');
	fs.symlinkSync(path.join(dir, 'wanted'), path.join(dir, 'shared'), 'junction');
	assert.deepStrictEqual(await add('shared'), { name: 'shared', path: 'wanted' });
	await publish();
	fs.unlinkSync(path.join(dir, 'shared'));
	fs.symlinkSync(path.join(dir, 'private'), path.join(dir, 'shared'), 'junction');
	write('wanted/c.txt', 'c');
	await publish();
	assert.deepStrictEqual(Object.keys((await seen(await link())).out), ['shared', 'shared/a.txt', 'shared/c.txt']);
	assert.strictEqual(read(lib).folders[0].path, 'wanted');
});

// cubic review 5065118074
test('a file that is just being written waits until it has been still for two seconds, and no longer', async t => {
	const { write, add, publish, seen, link } = await setUp(t), at = (file, ms) => fs.utimesSync(file, new Date(ms), new Date(ms));
	const took = async () => { const from = Date.now(); await publish(); return Date.now() - from; };
	at(write('data/a', 'one'), Date.now() - 1500);
	await add('data');
	const short = await took();
	at(write('data/b', 'two'), Date.now() + 1500);
	const long = await took();
	assert.ok(short < 1700, `${short} ms for one from 1.5 seconds ago`);
	assert.ok(long > 3300, `${long} ms for one that is 1.5 seconds ahead`);
	assert.deepStrictEqual(Object.keys((await seen(await link())).out), ['data', 'data/a', 'data/b']);
});

// cubic review 5065117955
test('if a page of the list is lost, everything else is still looked after', async t => {
	const { mock, write, add, publish, link, pool, conn } = await setUp(t);
	const lose = (l, type, indexes) => { const s = new dmid.Sealer(l); for(const i of indexes) for(let a = 0; a < 5; a++) mock.articles.delete(s.messageId(type, i, a)); };
	for(let i = 0; i < 12000; i++) write(`data/${String(i).padStart(5, '0')}`, `file ${i}`);
	const big = write('data/zz.mp4', crypto.randomBytes(400000));
	await add('data');
	const { folders: { top } } = await publish({ sizes: { big: 300000, pack: { bytes: 500000, files: 20000 } } });
	const tree = library.openFolders(top, [pool]), { pages } = await tree.parts(), film = await tree.find('data', path.basename(big));
	assert.ok(pages.length > 2);
	lose(pages[1].link, 'd', [0, 1, 2, 3, 4, 5, 6, 7]);
	lose(pages[1].link, 'p', [0, 1, 2, 3]);
	lose(pages[pages.length - 1].link, 'd', [0]);
	lose(film.link, 'd', [0]);
	const r = await dmid.care.lookAfter(await link(), Object.assign({}, conn));
	assert.deepStrictEqual([r.lost.map(l => l.what), r.restored], [['list of folders'], 2], JSON.stringify(r));
});

test('what must not or need not be uploaded', async t => {
	const { dir, write, lib, add, publish, seen, link, conn, pool } = await setUp(t);
	// The library file holds the key, and this one is in the folder that it is about.
	write('docs/readme.txt', 'hello');
	write('docs/other.json', fs.readFileSync(lib, 'utf8'));
	// cubic review 5065117938: also if it is very long, here with a lot of nothing at its end
	const huge = write('docs/huge.json', fs.readFileSync(lib, 'utf8'));
	fs.truncateSync(huge, (64 << 20) + 1);
	fs.utimesSync(huge, old, old);
	const film = write('docs/film.mp4', crypto.randomBytes(100000));
	const { link: own } = await dmid.upload(Object.assign({ file: film }, conn));
	const l = await curate.load(lib);
	curate.addFolder(l, lib, dir, 'All');
	await curate.save(lib, l);
	const r = await publish();
	assert.deepStrictEqual(r.folders.left.map(l => [path.basename(l.file), l.why]), [['huge.json', 'it holds the key of a library'], ['other.json', 'it holds the key of a library']]);
	const s = await seen(await link());
	assert.deepStrictEqual(Object.keys(s.out), ['All', 'All/docs', 'All/docs/film.mp4', 'All/docs/readme.txt']);
	assert.strictEqual(dmid.link.id((await s.tree.find('All/docs', 'film.mp4')).link), dmid.link.id(own), 'uploaded before with dmid post');
	const key = read(lib).key;
	for(const data of Object.values(s.out)) assert.ok(!data || !data.includes(key));
});

test('the web server shows folders, and files that are only a part of an upload', async t => {
	const { write, dir, pool, add, publish, link, mock } = await setUp(t), big = crypto.randomBytes(400000), song = crypto.randomBytes(120000);
	write('in/page.html', '<script>1</script>');
	write('in/empty.txt', '');
	write('in/sounds/two.mp3', song);
	write('in/sounds/one.mp3', 'one');
	write('in/sounds/clip.mp4', big); // an upload of its own
	for(let i = 0; i < 1200; i++) write(`in/many/${i}.txt`, `This is ${i}`);
	await add('in', 'In');
	await publish();
	const server = new dmid.StreamServer([pool]), page = await server.listen(0), id = server.open(dmid.link.formatLibrary(await link())).id;
	t.after(() => server.close());
	const ask = async (where, opts) => { const r = await fetch(page + where, opts), type = r.headers.get('content-type'); return { status: r.status, headers: r.headers, body: /json/.test(type) ? await r.json() : Buffer.from(await r.arrayBuffer()) }; };
	const folder = (name, query = '') => ask(`api/folder/${id}/${encodeURIComponent(name)}${query}`), open = name => ask(`api/folder/${id}/${encodeURIComponent(name)}`, { method: 'POST' });

	const { body: about } = await ask(`api/library/${id}`);
	assert.deepStrictEqual([about.sections, about.folders.files], [[], 1205]);
	const top = (await folder('')).body, inside = (await folder('In')).body;
	assert.deepStrictEqual([top.next, top.entries.map(e => [e.name, e.path, e.folder])], [null, [['In', 'In', true]]]);
	assert.deepStrictEqual(inside.entries.map(e => [e.path, e.folder, e.size, !!e.id, !!e.link, e.sound]), [
		['In/empty.txt', false, 0, false, false, false], ['In/many', true, 0, false, false, false], ['In/page.html', false, 18, true, false, false], ['In/sounds', true, 0, false, false, false]]);
	const sounds = (await folder('In/sounds')).body.entries;
	assert.deepStrictEqual((await open('In/sounds/two.mp3')).body.entry, { number: (await dmid.library.openFolders((await library.fetchLibrary(await link(), [pool])).folders, [pool]).find('In/sounds', 'two.mp3')).ordinal, hash: top.hash });
	assert.deepStrictEqual(sounds.map(e => [e.name, e.type, e.sound, !!e.link]), [['clip.mp4', 'video/mp4', false, true], ['one.mp3', 'audio/mpeg', true, false], ['two.mp3', 'audio/mpeg', true, false]]);
	assert.strictEqual(sounds[0].id, dmid.link.id(dmid.link.parse(sounds[0].link)));

	// A long folder comes in several parts, and these have to belong together.
	const first = (await folder('In/many')).body, rest = (await folder('In/many', `?from=${first.next}&hash=${first.hash}`)).body;
	assert.deepStrictEqual([first.entries.length, rest.entries.length, rest.next, new Set([...first.entries, ...rest.entries].map(e => e.path)).size], [1000, 200, null, 1200]);
	assert.strictEqual((await folder('In/many', `?from=${first.next}&hash=${'0'.repeat(64)}`)).status, 409);

	// Words are looked for in the path, at least one of them in the name.
	const find = async (where, words) => (await folder(where, `?find=${encodeURIComponent(words)}`)).body.entries.map(e => e.path);
	assert.deepStrictEqual(await find('', 'SOUNDS mp3'), ['In/sounds/one.mp3', 'In/sounds/two.mp3']);
	assert.deepStrictEqual(await find('', 'sounds'), ['In/sounds']);
	assert.deepStrictEqual(await find('In/many', 'mp3'), []);
	assert.deepStrictEqual(await find('In/many', 'in 777'), [], 'what is above the folder does not count');
	const some = (await folder('In', '?find=txt')).body, more = (await folder('In', `?find=txt&from=${some.next}&hash=${some.hash}`)).body;
	assert.deepStrictEqual([some.entries.length, some.looked, more.entries.length, more.entries.some(e => some.entries.some(o => o.path === e.path))], [200, 4 + 199, 200, false]);

	// A file that shares its upload with others is served like one of its own, but is not in the diary: no link leads to it.
	const two = (await open('In/sounds/two.mp3')).body, media = two.path.slice(new URL(page).pathname.length);
	assert.deepStrictEqual([two.id, two.name, two.size, two.type, two.part, two.known], [sounds[2].id, 'two.mp3', song.length, 'audio/mpeg', true, true]);
	const all = await ask(media), part = await ask(media, { headers: { Range: 'bytes=119990-' } });
	assert.deepStrictEqual([all.status, all.body.equals(song), all.headers.get('content-length')], [200, true, String(song.length)]);
	assert.deepStrictEqual([part.status, part.body.equals(song.subarray(119990)), part.headers.get('content-range')], [206, true, 'bytes 119990-119999/120000']);
	assert.strictEqual((await ask(media, { headers: { Range: 'bytes=120000-' } })).status, 416);
	await ask(`api/diary/${two.id}`, { method: 'POST', body: JSON.stringify({ at: 20, duration: 100, over: true }) });
	assert.deepStrictEqual((await ask('api/diary')).body.entries.filter(e => !e.library), []);
	const one = await ask((await open('In/sounds/one.mp3')).body.path.slice(new URL(page).pathname.length));
	assert.strictEqual(one.body.toString(), 'one');
	assert.notStrictEqual(one.headers.get('etag'), all.headers.get('etag'));
	// cubic review 5065118005: a download that is stopped with its last bytes is not there.
	const ctl = new AbortController(), item = server.items.get(two.id), out = path.join(dir, 'saved.mp3'), piece = { at: item.at, size: item.size };
	await assert.rejects(dmid.downloadPiece(item.link, piece, [pool], out, { signal: ctl.signal, onprogress: p => { if(p.at === p.size) ctl.abort(new Error('enough')); } }), /enough/);
	assert.ok(!fs.existsSync(out));
	await dmid.downloadPiece(item.link, piece, [pool], out, { signal: new AbortController().signal });
	assert.ok(fs.readFileSync(out).equals(song));
	// One with its own upload is the same as if somebody opened its link.
	const clip = (await open('In/sounds/clip.mp4')).body;
	assert.deepStrictEqual([clip.id, clip.part, (await ask('api/open', { method: 'POST', body: sounds[0].link })).body.id], [sounds[0].id, false, clip.id]);
	const html = await ask((await open('In/page.html')).body.path.slice(new URL(page).pathname.length));
	assert.deepStrictEqual([html.headers.get('content-type'), /^attachment/.test(html.headers.get('content-disposition'))], ['application/octet-stream', true]);

	for(const name of ['In/nothing', 'nothing', 'In/sounds/one.mp3']) assert.strictEqual((await folder(name)).status, 502, name);
	for(const name of ['', 'In', 'In/empty.txt', 'In/sounds']) assert.strictEqual((await open(name)).status, 502, name);
	for(const name of ['../x', 'In//x', '/In', 'In/']) assert.strictEqual((await folder(name)).status, 404, name);
	assert.strictEqual((await ask(`api/folder/${id}/%E0%A4%A`)).status, 404);
	assert.strictEqual((await ask('api/folder/0123456789abcdef/')).status, 404);

	// Another file in the place of the first, and the page is told that the list has changed.
	write('in/sounds/two.mp3', 'another');
	await publish();
	// cubic review 5065118035: whoever only looks into folders hears of it too.
	server.libraries.get(id).looked = 0;
	assert.notStrictEqual((await folder('')).body.hash, about.folders.hash);
	const now = (await ask(`api/library/${id}`)).body;
	assert.notStrictEqual(now.folders.hash, about.folders.hash);
	assert.strictEqual((await folder('In/many', `?from=${first.next}&hash=${first.hash}`)).status, 409);
	const other = (await open('In/sounds/two.mp3')).body;
	assert.deepStrictEqual([other.size, other.id === two.id], [7, false]);
	// Nobody else can hear of it if a news server is gone. Who has seen the list can still look around in it, and does not wait each time.
	await mock.stop();
	server.libraries.get(id).looked = 0;
	const after = await folder(''), tried = server.libraries.get(id).looked;
	assert.deepStrictEqual([after.status, after.body.entries.length, (await folder('')).status, server.libraries.get(id).looked === tried], [200, 1, 200, true]);
	const none = new dmid.StreamServer([pool]), url = await none.listen(0), again = none.open(dmid.link.formatLibrary(await link())).id;
	t.after(() => none.close());
	const r = await fetch(`${url}api/folder/${again}/`);
	assert.deepStrictEqual([r.status, /^Could not read from the news server/.test((await r.json()).error)], [502, true]);
});

const wav = seconds => {
	const n = 8000 * seconds, b = Buffer.alloc(44 + n, 128);
	b.write('RIFF');
	b.writeUInt32LE(36 + n, 4);
	b.write('WAVEfmt ', 8);
	[[16, 4], [1, 2], [1, 2], [8000, 4], [8000, 4], [1, 2], [8, 2]].reduce((at, [v, size]) => b.writeUIntLE(v, at, size), 16);
	b.write('data', 36);
	b.writeUInt32LE(n, 40);
	return b;
};
const chrome = browser.find();
test('a viewer looks into folders in a browser', { skip: !chrome && 'no Chrome or Chromium found' }, async t => {
	const { write, pool, add, publish, link } = await setUp(t);
	for(const i of [1, 2, 10]) write(`in/Sounds/Track ${i}.wav`, wav(2));
	write('in/Sounds/about.txt', 'x');
	write('in/Pictures/one.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFUlEQVR4nGP4z8CAFWEXHbQSCCj+ZwBMYn+BUOaD2wAAAABJRU5ErkJggg==', 'base64'));
	write('in/Sites/A 1/counts.csv', 'x,y');
	write('in/empty.txt', '');
	for(let i = 0; i < 5200; i++) write(`in/Many/${i}.txt`, 'n' + i);
	for(const i of [1, 2, 3]) write(`in/Many/song ${i}.wav`, wav(2));
	await add('in', 'In');
	await publish({ sizes: undefined });
	const server = new dmid.StreamServer([pool]), page = await server.listen(0), id = server.open(dmid.link.formatLibrary(await link())).id;
	t.after(() => server.close());
	const b = await browser.Browser.launch(chrome);
	t.after(() => b.close());
	const names = () => b.eval('[...document.querySelectorAll("#cards strong")].map(e => e.textContent)'), title = () => b.eval('librarytitle.textContent'), click = text => b.eval(`[...document.querySelectorAll('#cards a')].find(a => a.textContent.includes(${JSON.stringify(text)})).click()`);
	const shows = (name, first) => b.until(`!library.hidden && librarytitle.textContent === ${JSON.stringify(name)} && (document.querySelector('#cards strong') || {}).textContent === ${JSON.stringify(first)}`, `${name} is shown`);
	const look = words => b.eval(`{ search.value = ${JSON.stringify(words)}; search.dispatchEvent(new Event('input')); }`);

	// There is nothing else in this library, so its folders come at once, those with files last.
	await b.open(`${page}#${id}`);
	await shows('Archive', 'In');
	assert.strictEqual(await b.eval('document.getElementById("sections").hidden'), true);
	await click('In');
	await shows('In', 'Many');
	assert.deepStrictEqual(await names(), ['Many', 'Pictures', 'Sites', 'Sounds', 'empty.txt']);
	assert.strictEqual(await b.eval('document.querySelectorAll("#cards a").length'), 4, 'an empty file cannot be opened');
	await click('Sounds');
	await shows('Sounds', 'about.txt');
	assert.deepStrictEqual(await names(), ['about.txt', 'Track 1.wav', 'Track 2.wav', 'Track 10.wav']);

	// The next track begins by itself, also if somebody comes back to the address of one.
	await click('Track 1.');
	await b.until('(() => { const a = document.querySelector("audio"); return !!a && a.currentTime > 0.3; })()', 'the first track plays');
	assert.deepStrictEqual(await b.eval('[document.getElementById("name").textContent, document.querySelector("#back a").textContent, share.hidden, next.title]'), ['Track 1.wav', '\u2190 Sounds', true, 'Next: Track 2.wav (N)']);
	const at = await b.eval('location.hash');
	await b.until('document.getElementById("name").textContent === "Track 2.wav" && document.querySelector("audio").currentTime > 0', 'the second track plays');
	await b.open('about:blank');
	await b.open(page + at);
	await b.until('document.getElementById("name").textContent === "Track 1.wav" && document.querySelector("audio").currentTime > 0', 'the first track plays again');
	await b.eval('document.querySelector("#back a").click()');
	await shows('Sounds', 'about.txt');
	assert.strictEqual(await b.eval('document.activeElement.textContent.startsWith("Track")'), true, 'what was played has the focus');
	await b.eval('document.querySelector("#up a").click()');
	await shows('In', 'Many');

	// Words are looked for in all folders below.
	await look('sites csv');
	await b.until('/^1 result$/.test(count.textContent)', 'the file is found');
	assert.deepStrictEqual(await b.eval('[...document.querySelectorAll("#cards li > *")].map(a => [...a.children].slice(1, 3).map(e => e.textContent))'), [['counts.csv', 'In/Sites/A 1']]);
	await look('nothing like it');
	await b.until('!nothing.hidden', 'it says that there is nothing');
	await look('');
	assert.strictEqual((await names()).length, 5);
	await click('Pictures');
	await shows('Pictures', 'one.png');
	await click('one.png');
	await b.until('(document.querySelector("#screen img") || {}).naturalWidth === 8', 'the picture is shown');

	// Of a very long folder, only the beginning at first.
	await b.open('about:blank');
	await b.open(`${page}#${id}/~folders/In%2FMany`);
	await b.until('/^The first 5,000 entries$/.test(count.textContent)', 'the start of the long folder');
	assert.strictEqual(await b.eval('sort.disabled'), true);
	await b.until('scrollTo(0, 1e7), !!document.querySelector(".more button")', 'the end of that is reached');
	await b.eval('document.querySelector(".more button").click()');
	await b.until('/^5,203 entries$/.test(count.textContent)', 'the rest is there');
	assert.strictEqual(await b.eval('sort.disabled'), false, 'all of it can be sorted, cubic review 5065156407');
	// cubic review 5065118018: a file that is further down than what is read at first has a name, a folder, and files next to it.
	await b.open('about:blank');
	const folder = await (await fetch(`${page}api/folder/${id}/In%2FMany?find=song`)).json(), song = i => `${page}#${id}/${folder.entries[i].id}/${encodeURIComponent(folder.entries[i].path)}`;
	await b.open(song(1));
	await b.until('document.getElementById("name").textContent === "song 2.wav" && !!document.querySelector("audio")', 'the song is opened');
	assert.deepStrictEqual(await b.eval('[document.querySelector("#back a").textContent, next.title, folders.beside(file, -1).name]'), ['\u2190 Many', 'Next: song 3.wav (N)', 'song 1.wav']);
	assert.ok(await b.eval(`document.getElementById("watch").textContent.includes("In/Many")`), 'in which folder it is');
	await b.until('document.getElementById("name").textContent === "song 3.wav" && document.querySelector("audio").currentTime > 0', 'the next one plays');
	assert.strictEqual(await b.eval('next.disabled || next.hidden'), true);

	// cubic review 5065118046: the address of what was in this place before leads to what is there now, also if the page knows this folder already.
	const right = await b.eval('location.hash');
	await b.eval(`location.hash = '${id}/0123456789abcdef/' + encodeURIComponent('In/Many/song 3.wav')`);
	await b.until(`location.hash === ${JSON.stringify(right)} && error.hidden && document.getElementById("name").textContent === "song 3.wav"`, 'the right one is shown');
	await b.eval(`location.hash = '${id}/~folders/In%2FMany'`);
	await b.until('!library.hidden && librarytitle.textContent === "Many"', 'the folder again');
	await b.eval('location.hash = location.hash.replace("Many", "Nowhere")');
	await b.until('!error.hidden', 'a problem is shown');
	assert.match(await b.eval('error.textContent'), /not in the library any more/);
	assert.strictEqual(await title(), 'Nowhere');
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
