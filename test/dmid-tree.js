"use strict";

// The folders of a library: the list in pages. Run: node test/dmid-tree.js
//
// DMID_TREE=100000000 also makes a list of that many files and looks around in it (that takes a
// while: about 4 minutes for each 10 million).

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const zlib = require('zlib');
const links = require('../lib/dmid/link');
const { Tree, Page, compare, writeTree, packPage, parseTop, formatTop, sha256, LIMITS } = require('../lib/dmid/tree');

// Where pages are kept instead of on a news server
class Store {
	constructor() { this.data = new Map(); this.byText = new Map(); this.posted = 0; this.read = 0; this.bytes = 0; }
	async post(text) {
		const key = sha256(text);
		if(!this.byText.has(key)) {
			const data = packPage(text), link = links.create({ xl: data.length }), hash = sha256(data);
			this.data.set(hash, data);
			this.byText.set(key, { link, hash });
			this.posted++;
			this.bytes += data.length;
		}
		return this.byText.get(key);
	}
	async load(link, hash) { this.read++; return this.data.get(hash); }
	tree(top, opts) { return new Tree(top, (l, h) => this.load(l, h), opts); }
	write(entries, sizes) { return writeTree(entries, t => this.post(t), { sizes }); }
}
const small = { page: { least: 5, about: 10, most: 20, text: 1 << 20 }, index: { least: 3, about: 5, most: 8 } };
const pack = links.create({ xl: 1e12 }), other = links.create({ xl: 5000 });

// A list from { 'path/name': size, or null for a folder }, with the folders in between
function entriesOf(files) {
	const all = new Map();
	for(const [full, size] of Object.entries(files)) {
		const parts = full.split('/');
		for(let i = 1; i < parts.length; i++) all.set(parts.slice(0, i).join('/'), null);
		all.set(full, size);
	}
	let offset = 0;
	return [...all].map(([full, size]) => ({ path: full.slice(0, Math.max(0, full.lastIndexOf('/'))), name: full.slice(full.lastIndexOf('/') + 1), folder: size === null, size: size || 0, time: 1700000000 + full.length }))
		.sort((a, b) => compare(a.path, a.name, b.path, b.name))
		.map(e => Object.assign(e, e.folder || !e.size ? { link: null, offset: 0 } : { link: pack, offset: (offset += e.size) - e.size }));
}
const plain = e => e && { path: e.path, name: e.name, folder: e.folder, size: e.size, time: e.time, link: e.link && links.format(e.link), offset: e.offset };
const collect = async it => { const out = []; for await (const x of it) out.push(x); return out; };

test('everything is found again, in long and short folders', async () => {
	const files = { 'a.txt': 5, 'B.txt': 6, 'c': 0, 'x/y/z/deep.bin': 7, 'x/y.txt': 1, 'x y/1': 2, 'x/y/2': 3, 'ä/ö/ü ẞ.txt': 4, '😀/😀.txt': 9 };
	for(let i = 0; i < 700; i++) files[`long/file ${i}.jpg`] = i;
	for(let i = 0; i < 150; i++) files[`many/${i % 50}/${i}.jpg`] = i + 1;
	const entries = entriesOf(files), store = new Store(), top = await store.write(entries, small), tree = store.tree(top);
	assert.deepStrictEqual([top.entries, top.files, top.bytes], [entries.length, Object.keys(files).length, Object.values(files).reduce((a, b) => a + b, 0)]);
	assert.ok(store.posted > 60);
	assert.deepStrictEqual((await collect(tree.all())).map(plain), entries.map(plain));
	for(const [i, e] of entries.entries()) {
		assert.deepStrictEqual(plain(await tree.entry(i)), plain(e));
		assert.strictEqual(await tree.seek(e.path, e.name), i);
		assert.deepStrictEqual(plain(await tree.find(e.path, e.name)), plain(e));
	}
	assert.deepStrictEqual([await tree.entry(-1), await tree.entry(entries.length)], [null, null]);
	for(const [path, name] of [['', 'b.txt'], ['', ''], ['', 'zzz'], ['long', 'file 7'], ['nowhere', 'a'], ['long/file 7.jpg', 'a'], ['x/', 'y']]) assert.strictEqual(await tree.find(path, name), null, `${path}/${name}`);

	// Folders, all at once and in portions
	const paths = new Set(entries.map(e => e.path));
	for(const path of paths) for(const count of [1000, 7]) {
		const got = [];
		for(let from, end = false; !end;) {
			const s = await tree.slice(path, from, count);
			got.push(...s.entries);
			assert.ok(s.entries.length);
			end = s.end;
			from = s.entries[s.entries.length - 1].ordinal + 1;
		}
		assert.deepStrictEqual(got.map(plain), entries.filter(e => e.path === path).map(plain), path);
	}
	assert.deepStrictEqual(await tree.slice('nowhere', undefined, 10), { entries: [], end: true });
});

test('capital letters: the one that fits exactly, or else another', async () => {
	const store = new Store(), files = { 'Read Me.TXT': 1, 'read me.txt': 2, 'Übung.txt': 3, 'FILM.mp4': 4 };
	for(let i = 0; i < 100; i++) files[`film.mp${i}`] = 1;
	const tree = store.tree(await store.write(entriesOf(files), small)), size = async (name, anyCase) => { const e = await tree.find('', name, { anyCase }); return e && e.size; };
	assert.deepStrictEqual([await size('Read Me.TXT', true), await size('read me.txt', true), await size('READ ME.TXT', true)], [1, 2, 1]);
	assert.deepStrictEqual([await size('READ ME.TXT', false), await size('film.mp4', true), await size('fILM.MP4', true)], [null, 1, 4]);
	assert.deepStrictEqual([await size('ÜBUNG.TXT', true), await size('übung.txt', true)], [3, null], 'only A to Z');
});

test('a change posts only the pages around it', async () => {
	const store = new Store(), files = {};
	for(let i = 0; i < 60000; i++) files[`folder ${i % 300}/photo ${crypto.createHash('md5').update(String(i)).digest('hex').slice(0, 8)}.jpg`] = 100000 + i;
	const entries = entriesOf(files), before = await store.write(entries), first = store.posted;
	assert.ok(first >= 10 && first <= 65, `${first} pages`);
	assert.deepStrictEqual(await store.write(entries), before, 'the same list is the same upload');
	assert.strictEqual(store.posted, first);
	// The places of the files that stay do not change.
	const kept = entries.filter(e => e.name !== entries[20000].name);
	kept.splice(40000, 0, Object.assign({}, kept[40000], { name: kept[40000].name.replace('.jpg', '.a.jpg'), link: other, offset: 0, size: 50 }));
	kept.sort((a, b) => compare(a.path, a.name, b.path, b.name));
	const after = await store.write(kept);
	assert.ok(store.posted - first <= 5, `${store.posted - first} new pages`);
	assert.deepStrictEqual((await collect(store.tree(after).all())).map(plain), kept.map(plain));
});

test('opening a folder and a file reads a few pages only, and memory is limited', async () => {
	const count = 120000, store = new Store();
	const top = await store.write((function*() {
		for(let i = 0; i < count; i++) yield { path: 'x', name: `f${String(i).padStart(9, '0')}`, folder: false, size: 1000, time: 1, link: pack, offset: i * 1000 };
	})(), { page: { least: 500, about: 1000, most: 2000, text: 1 << 20 }, index: { least: 5, about: 10, most: 20 } });
	const tree = store.tree(top, { keep: 15000 });
	const e = await tree.find('x', 'f000077777');
	assert.strictEqual(e.offset, 77777000);
	assert.ok(store.read <= 5, `${store.read} pages for a file`);
	store.read = 0;
	assert.strictEqual((await tree.slice('x', undefined, 100)).entries.length, 100);
	assert.ok(store.read <= 3 + 6, `${store.read} pages for the start of a folder that goes on for long`);
	store.read = 0;
	let n = 0, most = 0;
	for await (const e of tree.all()) { assert.strictEqual(e.ordinal, n++); most = Math.max(most, tree.store.kept); }
	assert.strictEqual(n, count);
	assert.ok(most <= 15000 + 2000, `${most} in memory`);
	assert.ok(store.read < store.posted * 1.5 + 20, `${store.read} of ${store.posted}`);
});

test('what a stranger or damage could do to a list is noticed', async () => {
	const l = links.format(links.create({ xl: 100 })), hash = 'a'.repeat(64), bad = (raw, why) => assert.throws(() => new Page(raw), why || /makes no sense/, JSON.stringify(raw));
	const folder = (...entries) => ({ links: [l], folders: [{ path: '', entries }] });
	assert.strictEqual(new Page(folder(['a', 1, 0, 0], ['b', 99])).count, 2);
	for(const raw of [null, 5, [], {}, { folders: [] }, { folders: [{ path: '', entries: [] }] }, { folders: [{ path: '/', entries: [['a', 0]] }] }, { folders: [{ path: 'a/../b', entries: [['a', 0]] }] },
		folder(['..', 0]), folder(['.', 0]), folder(['', 0]), folder(['a/b', 0]), folder(['a\0', 0]), folder(['\ud800', 0]), folder(['x'.repeat(256), 0]), folder(['é'.repeat(128), 0]), folder(['a', -1]), folder(['a', 1.5]), folder(['a', '1']),
		folder(['a', 1]), folder(['a', 1, 0, 1]), folder(['a', 1, 0, -1]), folder(['a', 101, 0, 0]), folder(['a', 50, 0, 0, 51]), folder(['a', 60, 0, 0], ['b', 60]), folder(['b', 0], ['a', 0]), folder(['a', 0], ['a', 0]), folder(['a', 0], ['A', 0]),
		{ links: ['nonsense'], folders: [{ path: '', entries: [['a', 0]] }] }, { folders: [{ path: 'b', entries: [['a', 0]] }, { path: 'a', entries: [['a', 0]] }] },
		{ pages: [] }, { pages: [['', 'a', 0, l, hash]] }, { pages: [['', 'a', 1, 'x', hash]] }, { pages: [['', 'a', 1, l, 'x']] }, { pages: [['', '', 1, l, hash]] }, { pages: [['', 'b', 1, l, hash], ['', 'a', 1, l, hash]] },
		{ pages: Array.from({ length: LIMITS.entries + 1 }, (_, i) => ['', String(i).padStart(9, '0'), 1, l, hash]) }]) bad(raw);

	const store = new Store(), top = await store.write(entriesOf(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, 1]))), small);
	const load = async (l, h) => store.data.get(h), fails = (change, more) => assert.rejects(new Tree(Object.assign({}, top, more), async (l, h) => change(await load(l, h), h)).find('', 'f7'), { name: 'TreeError' });
	await fails(d => { d = Buffer.from(d); d[20] ^= 1; return d; });
	await fails(() => zlib.gzipSync('{}'));
	await fails(d => d, { entries: top.entries + 1 });
	// An index that leads to itself cannot be made, but a very deep one can.
	let deep = await store.write(entriesOf({ a: 1 }));
	for(let i = 0; i < 8; i++) deep = Object.assign(await store.post(`{"pages":[${JSON.stringify(['', 'a', 1, links.format(deep.link), deep.hash])}]} ${' '.repeat(i)}`), { entries: 1 });
	await assert.rejects(store.tree(deep).find('', 'a'), /too deeply/);
	const bomb = zlib.gzipSync(Buffer.alloc(LIMITS.text + 1, 32));
	await assert.rejects(new Tree({ link: pack, hash: sha256(bomb), entries: 1 }, async () => bomb).entry(0), /cannot be read/);
	// What cannot be read now can be read later.
	let down = true;
	const later = new Tree(top, async (l, h) => { if(down) throw new Error('the line is down'); return load(l, h); });
	await assert.rejects(later.find('', 'f7'), /line is down/);
	down = false;
	assert.ok(await later.find('', 'f7'));
	const ctl = new AbortController(), slow = new Tree(top, () => new Promise(() => {})), waiting = slow.find('', 'f7', { signal: ctl.signal });
	ctl.abort();
	await assert.rejects(waiting, { name: 'AbortError' });
});

test('the catalogue', async () => {
	const store = new Store(), top = await store.write(entriesOf({ 'a/b': 5 })), raw = JSON.parse(JSON.stringify(formatTop(top)));
	assert.deepStrictEqual(formatTop(parseTop(raw)), raw);
	for(const more of [{ link: 'x' }, { sha256: 'x' }, { entries: 0 }, { entries: 1.5 }, { link: links.format(pack) }]) assert.strictEqual(parseTop(Object.assign({}, raw, more)), null);
	assert.strictEqual(parseTop(null), null);
	assert.deepStrictEqual([parseTop(Object.assign({}, raw, { files: -1, bytes: 'x' })).files, parseTop(Object.assign({}, raw, { files: 1e9 })).files], [0, 2]);
	assert.strictEqual(await store.write([]), null);
	await assert.rejects(store.write([{ path: '', name: 'b', folder: true }, { path: '', name: 'a', folder: true }]), /wrong place/);
	await assert.rejects(store.write([{ path: '', name: 'a/b', folder: true }]), /cannot be a name/);
});

// cubic review 5065117971
test('pages stay within the limits, however long the paths and however many the uploads are', async () => {
	const store = new Store(), text = n => crypto.randomBytes(n).toString('base64url').slice(0, n), entries = [];
	const long = () => Array.from({ length: 15 }, () => text(250)).join('/');
	for(let i = 0; i < 2500; i++) entries.push({ path: long(), name: 'a "quoted" name', folder: false, size: 9, time: 1, link: links.create({ xl: 10, dn: text(100) }), offset: 1 });
	entries.sort((a, b) => compare(a.path, a.name, b.path, b.name));
	const check = async (entries, sizes) => {
		const top = await store.write(entries, sizes), tree = store.tree(top);
		for(const [text, { hash }] of store.byText) {
			const data = store.data.get(hash);
			assert.ok(data.length <= LIMITS.packed, `${data.length} bytes`);
			assert.strictEqual(sha256(zlib.gunzipSync(data, { maxOutputLength: LIMITS.text })), text);
		}
		let n = 0;
		for await (const e of tree.all()) assert.strictEqual(e.path, entries[n++].path);
		assert.strictEqual(n, entries.length);
		store.byText.clear();
	};
	await check(entries); // many folders in each page
	await check(entries.slice(0, 1200), { page: { least: 1, about: 1, most: 1, text: 1 } }); // and many long paths in an index
	const own = Array.from({ length: 8000 }, (_, i) => ({ path: '', name: String(i).padStart(5, '0'), folder: false, size: 10, time: 1, link: links.create({ xl: 10, dn: text(250) }), offset: 0 }));
	await check(own, { page: { least: 9000, about: 1, most: 9000, text: 2e6 } }); // links
});

// cubic review 5065118009
test('a file can be as long as its upload', () => {
	const xl = Number.MAX_SAFE_INTEGER, raw = (...entry) => ({ links: [links.format(links.create({ xl, cs: 1 << 20, gs: 200 }))], folders: [{ path: '', entries: [entry] }] });
	assert.deepStrictEqual(new Page(raw('a', xl, 0, 0)).entries, [['a', xl, 0, 0, 0]]);
	assert.deepStrictEqual(new Page(raw('a', 1, 0, 0, xl - 1)).entries, [['a', 1, 0, 0, xl - 1]]);
	assert.throws(() => new Page(raw('a', 2, 0, 0, xl - 1)), /makes no sense/);
});

// cubic reviews 5065117955 and 5065118038
test('all pages and uploads of a list, also if one of its pages is lost', async () => {
	const store = new Store(), files = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`f${String(i).padStart(5, '0')}`, 1])), entries = entriesOf(files);
	for(const [i, e] of entries.entries()) if(i % 100 === 0) entries.slice(i, i + 100).forEach((e, n, all) => { e.link = n ? all[0].link : links.create({ xl: 100 }); e.offset = n; });
	const top = await store.write(entries, small), tree = store.tree(top), all = [...store.data.keys()].sort();
	assert.ok(all.length > 300);
	assert.deepStrictEqual([...(await tree.known()).keys()].sort(), all, 'in all branches');
	const whole = await tree.parts();
	assert.deepStrictEqual([whole.pages.map(p => p.hash).sort(), whole.uploads.length], [all, 30]);
	const { page: { pages } } = { page: await tree._page(top) }, gone = pages[1].hash, lost = Object.assign(new Error('too many articles are missing'), { code: 'DMID_LIBRARY' });
	const without = e => new Tree(top, async (l, h) => { if(h === gone) throw e; return store.load(l, h); });
	const rest = await without(lost).parts(), hashes = rest.pages.map(p => p.hash);
	assert.ok(hashes.includes(gone) && hashes.includes(pages[2].hash) && hashes.length < all.length);
	assert.ok(rest.uploads.length > 10 && rest.uploads.length < 30, `${rest.uploads.length} uploads`);
	await assert.rejects(without(new Error('the line is down')).parts(), /line is down/, 'this one may be there');
});

// cubic review 5065118048: DMID_TREE=0 is not a very long list.
test('a very long list', { skip: !(Number(process.env.DMID_TREE) > 0) && 'set DMID_TREE to the number of files' }, async t => {
	const count = Number(process.env.DMID_TREE), each = 1000, pages = new Map(), began = Date.now();
	const sizes = Array.from({ length: 997 }, (_, i) => 20000 + (i * 7919) % 2000000), packs = [links.create({ xl: 2 ** 40 })];
	let offset = 0, bytes = 0, most = 0;
	const name = i => `IMG_${String(i).padStart(9, '0')}.jpg`, folder = i => `${String(Math.floor(i / 1e6)).padStart(4, '0')}/${String(Math.floor(i / each) % 1000).padStart(3, '0')}`;
	const list = function*() {
		const groups = Math.ceil(count / 1e6);
		for(let g = 0; g < groups; g++) yield { path: '', name: String(g).padStart(4, '0'), folder: true, time: 1 };
		for(let g = 0; g < groups; g++) {
			for(let f = 0; f < 1000 && (g * 1000 + f) * each < count; f++) yield { path: String(g).padStart(4, '0'), name: String(f).padStart(3, '0'), folder: true, time: 1 };
			for(let i = g * 1e6; i < Math.min(count, (g + 1) * 1e6); i++) {
				const size = sizes[i % 997];
				if(offset + size > 4e9) { offset = 0; packs[0] = links.create({ xl: 2 ** 40 }); }
				yield { path: folder(i), name: name(i), folder: false, size, time: 1700000000 + i * 37, link: packs[0], offset };
				offset += size;
				if(i % 1e6 === 0) most = Math.max(most, process.memoryUsage().rss);
			}
		}
	};
	const fs = require('fs'), dir = fs.mkdtempSync(require('path').join(process.env.DMID_TREE_DIR || require('os').tmpdir(), 'dmid-tree-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const top = await writeTree(list(), async text => {
		const data = packPage(text), hash = sha256(data);
		await fs.promises.writeFile(`${dir}/${hash}`, data);
		bytes += data.length;
		pages.set(hash, data.length);
		return { link: links.create({ xl: data.length }), hash };
	});
	t.diagnostic(`${count} files: written in ${Math.round((Date.now() - began) / 1000)} s, ${pages.size} pages, ${(bytes / 1e6).toFixed(0)} MB, ${(bytes / count).toFixed(1)} bytes for each, ${Math.round(most / 1e6)} MB of memory`);
	let read = 0, readBytes = 0;
	const open = () => new Tree(top, async (l, h) => { read++; readBytes += pages.get(h); return fs.promises.readFile(`${dir}/${h}`); });
	for(const i of [0, count - 1, Math.floor(count * 0.377)]) {
		read = readBytes = 0;
		const started = Date.now(), tree = open(), e = await tree.find(folder(i), name(i));
		assert.strictEqual(e.size, sizes[i % 997]);
		t.diagnostic(`file ${i}: ${read} pages, ${Math.round(readBytes / 1000)} kB, ${Date.now() - started} ms`);
		const s = await tree.slice(folder(i), undefined, 5000);
		assert.strictEqual(s.entries.length, Math.min(each, count - Math.floor(i / each) * each));
		assert.ok(s.end && read <= 5, `${read} pages for a folder`);
	}
	assert.strictEqual(top.files, count);
});
