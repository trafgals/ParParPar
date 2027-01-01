"use strict";

// A library: many videos behind one link, with titles, covers and details. The
// owner makes, publishes and changes it, articles get lost, strangers interfere,
// and a viewer picks a video in a real browser and watches it.
// Run: node test/e2e-dmid-library.js
//
// Covers need ffmpeg and ffprobe, and the viewer's part Chrome or a Chromium that
// can play H.264. What cannot be run is skipped, unless DMID_REQUIRE_BROWSER=1.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');

const { library, curate } = dmid;
const { uploadBytes } = require('../lib/dmid/poster');
const VIDEO = path.join(__dirname, 'fixtures', 'dmid-colours.mp4');
// A different colour every 2 seconds, see test/e2e-dmid-video.js.
const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];

const pictures = (() => {
	// Some installations have only one of them (cubic review 6486064016 P2).
	try { for(const tool of ['ffmpeg', 'ffprobe']) execFileSync(tool, ['-version'], { stdio: 'ignore' }); } catch(e) { return false; }
	return true;
})();
const chrome = browser.find();
if(process.env.DMID_REQUIRE_BROWSER) assert.ok(pictures && chrome, 'ffmpeg, ffprobe, and Chrome or Chromium have to be installed');

async function setUp(t, opts) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-shelf-'));
	const mock = await new MockNntp(opts).start();
	const pool = new dmid.Pool(mock.config());
	t.after(async () => {
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const bin = path.join(__dirname, '..', 'bin', 'dmid.js');
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
		DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
	const exec = (...args) => new Promise(resolve =>
		execFile(process.execPath, [bin, ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	const run = async (...args) => {
		const r = await exec(...args);
		assert.strictEqual(r.code, 0, args.join(' ') + '\n' + r.stderr);
		return r;
	};
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const lose = (link, type, indexes, attempts) => {
		const s = new dmid.Sealer(link);
		for(const i of indexes) for(const a of attempts || [0, 1, 2, 3, 4]) mock.articles.delete(s.messageId(type, i, a));
	};
	return { dir, mock, pool, bin, env, exec, run, conn, lose };
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('a library, from its owner to a viewer', async t => {
	const { dir, mock, pool, bin, env, exec, run, conn, lose } = await setUp(t, { latency: 5 });
	const file = path.join(dir, 'reef.json'), names = ['one.mp4', 'two.mp4', 'three.mp4'];
	for(const n of names) fs.copyFileSync(VIDEO, path.join(dir, n));
	const post = ['--chunk-size', '16384', '--group-size', '6', '--parity', '3', '--sizes', 'none'];
	const cover = at => pictures ? ['--cover', at] : []; // cubic review 6485844954 P2
	let shared, files;
	const fetchList = () => library.fetchLibrary(dmid.link.parseLibrary(shared), [pool]);

	await t.test('post adds a file and publishes the library', async () => {
		const made = await run('library', 'new', file, '--title', 'Reef 2026', '--detail', 'Owner=Unit 3');
		assert.match(made.stdout, /Made .*reef\.json/);
		let r = await run('post', 'one.mp4', ...post, '--library', file, '--title', 'Low tide', ...cover('0:01'), '--detail', 'Site=Low Isles', '--detail', 'Species=Epaulette shark', '--detail', 'Species=Reef heron');
		shared = r.stdout.trim().split('\n').pop();
		assert.match(shared, /^magnet:\?xt=urn:dmid-library:/);
		assert.match(r.stderr, /still can after you stop updating it/);
		r = await run('post', 'two.mp4', ...post, '--library', file, ...cover('0:13'), '--detail', 'Site=Agincourt');
		assert.strictEqual(r.stdout.trim().split('\n').pop(), shared, 'the link stays the same');
		const list = await fetchList();
		assert.deepStrictEqual([list.title, list.details, list.files.map(f => f.title), list.head.revision], ['Reef 2026', [['Owner', 'Unit 3']], ['Low tide', 'two'], 1]);
		assert.deepStrictEqual(list.files[0].details, [['Site', 'Low Isles'], ['Species', 'Epaulette shark'], ['Species', 'Reef heron']]);
		assert.deepStrictEqual(list.files.map(f => !!f.cover), [pictures, pictures]);
		files = list.files.map(f => dmid.link.format(f.link));
		// Each file has the link that it was uploaded under.
		assert.strictEqual(files[0], fs.readFileSync(path.join(dir, 'one.mp4.dmid'), 'utf8').trim());
	});

	await t.test('it is changed as a table, and nothing is posted twice', async () => {
		fs.renameSync(path.join(dir, 'two.mp4'), path.join(dir, 'moved.mp4'));
		await run('post', 'three.mp4', ...post);
		await run('library', 'export', file, 'table.csv');
		const rows = fs.readFileSync(path.join(dir, 'table.csv'), 'utf8').split('\r\n').filter(Boolean);
		assert.strictEqual(rows[0], '\ufefftitle,cover,link,Site,Species');
		rows[2] = rows[2].replace(/^two/, '"Bommie, afternoon"').replace('Agincourt', 'Agincourt Reef');
		rows.splice(1, 0, 'Fly-over,none,three.mp4.dmid,Low Isles,');
		fs.writeFileSync(path.join(dir, 'table.csv'), rows.join('\r\n'));
		await run('library', 'import', file, 'table.csv');
		const before = mock.count.POST;
		assert.strictEqual((await run('library', 'publish', file)).stdout.trim().split('\n').pop(), shared);
		assert.strictEqual(mock.count.POST - before, 5 + 3, 'one part and four spare ones for the list, and three copies of what leads to it');
		const list = await fetchList();
		assert.deepStrictEqual(list.files.map(f => f.title), ['Fly-over', 'Low tide', 'Bommie, afternoon']);
		assert.deepStrictEqual(list.files.slice(1).map(f => dmid.link.format(f.link)), files);
		assert.deepStrictEqual(list.files.map(f => f.duration), pictures ? [20, 20, 20] : [0, 0, 0]);

		const again = await run('library', 'publish', file);
		assert.match(again.stderr + again.stdout, /Nothing has changed/);
		assert.strictEqual(mock.count.POST - before, 8);
		const show = (await run('library', 'show', shared)).stdout;
		assert.match(show, /Reef 2026[^]*1\. Fly-over[^]*2\. Low tide[^]*Species: Epaulette shark[^]*magnet:/);
	});

	await t.test('articles of every kind get lost', async () => {
		const link = dmid.link.parseLibrary(shared), list = await fetchList();
		lose(link, 'h', [2], [0, 1]);
		lose(list.head.catalogue, 'd', [0]);
		lose(list.head.catalogue, 'p', [0, 1, 2]);
		for(const f of list.files) {
			if(f.cover) lose(f.cover, 'd', [0]);
			lose(f.link, 'd', [0, 1, 3]);
		}
		const r = await exec('check', shared);
		assert.strictEqual(r.code, 1, r.stdout + r.stderr);
		assert.match(r.stdout, /Only 1 of 3 copies/);
		if(pictures) assert.match(r.stdout, /Covers: 0 of 2 are complete\. 2 can still be rebuilt/);
		assert.match(r.stdout, /"Low tide": 15 of 18 articles are available/);
	});

	await t.test('a viewer picks a video and watches it', { skip: chrome ? false : 'no Chrome or Chromium found' }, async () => {
		const playing = spawn(process.execPath, [bin, 'play', shared], { env });
		const ended = new Promise(r => playing.on('exit', r));
		let b = null;
		try {
			let out = '';
			const page = await new Promise((resolve, reject) => {
				playing.stdout.on('data', d => { out += d; const m = /Page: +(\S+)\s/.exec(out); if(m) resolve(m[1]); });
				playing.on('exit', c => reject(new Error(`dmid play exited with ${c}: ${out}`)));
			});
			b = await browser.Browser.launch(chrome);
			await b.open(page);
			const titles = () => b.eval('[...document.querySelectorAll("#cards li")].filter(l => !l.hidden).map(l => l.querySelector("strong").textContent)');
			await b.until('document.querySelectorAll("#cards li").length === 3', 'the library is shown');
			assert.deepStrictEqual(await titles(), ['Fly-over', 'Low tide', 'Bommie, afternoon']);
			assert.strictEqual(await b.eval('document.getElementById("librarytitle").textContent + document.title'), 'Reef 2026Reef 2026');
			assert.strictEqual(await b.eval('document.querySelectorAll("video").length'), 0);
			if(pictures) {
				await b.until('[...document.querySelectorAll("#cards img")].filter(i => i.complete && i.naturalWidth).length === 2', 'the covers are shown');
				const seen = await b.eval(`[...document.querySelectorAll('#cards img')].map(i => {
					const c = document.createElement('canvas'), x = c.getContext('2d');
					c.width = c.height = 1;
					x.drawImage(i, 0, 0, 1, 1);
					return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3);
				})`);
				[COLOURS[0], COLOURS[6]].forEach((want, i) => assert.ok(Math.max(...want.map((c, k) => Math.abs(c - seen[i][k]))) < 24, `cover ${i} is ${seen[i]}, expected ${want}`));
			}

			// Search and order.
			const search = async words => {
				await b.eval(`{ const s = document.getElementById('search'); s.value = ${JSON.stringify(words)}; s.dispatchEvent(new Event('input')); }`);
				return titles();
			};
			assert.deepStrictEqual(await search('low isles'), ['Fly-over', 'Low tide']);
			assert.deepStrictEqual(await search(' HERON  isles'), ['Low tide']);
			assert.strictEqual(await b.eval('document.getElementById("count").textContent'), '1 of 3 files');
			assert.deepStrictEqual(await search('nothing like it'), []);
			await search('');

			// Another library begins without the search of the last one, and a cover that is lost
			// leaves no hole (cubic review 6485844954 P2, P3).
			await search('heron');
			const key = library.createKey(), lost = dmid.link.create({ xl: 100, cs: 1024, gs: 1, gp: 0 });
			await library.postCatalogue(key, library.formatCatalogue({ title: 'Other', updated: 1, cover: lost, details: [], files: [{ title: 'X', link: dmid.link.parse(files[0]), cover: null, details: [], duration: 0 }] }), 0, conn);
			const openLink = text => b.eval(`{ const f = document.querySelector('form'); f.querySelector('input').value = ${JSON.stringify(text)}; f.requestSubmit(); }`);
			await openLink(dmid.link.formatLibrary(library.linkOf(key)));
			await b.until('document.title === "Other"', 'the other library is shown');
			assert.deepStrictEqual(await titles(), ['X']);
			await b.until('document.getElementById("librarycover").hidden', 'the lost cover is gone');
			await openLink(shared);
			await b.until('document.title === "Reef 2026"', 'the first library is back');
			await b.eval(`{ const s = document.getElementById('sort'); s.value = 'detail Site'; s.dispatchEvent(new Event('change')); }`);
			assert.deepStrictEqual(await titles(), ['Bommie, afternoon', 'Fly-over', 'Low tide']);

			// Pick one.
			const inside = await b.eval('location.hash');
			await b.eval('[...document.querySelectorAll("#cards a")].find(a => a.textContent.includes("Low tide")).click()');
			await b.until('(() => { const v = document.querySelector("video"); return !!v && v.currentTime > 0.5; })()', 'the video plays');
			assert.strictEqual(await b.eval('document.getElementById("name").textContent'), 'Low tide');
			assert.strictEqual(await b.eval('document.getElementById("library").hidden'), true);
			assert.deepStrictEqual(await b.eval('[...document.querySelectorAll("#details dt, #details dd")].map(e => e.textContent)'),
				['Site', 'Low Isles', 'Species', 'Epaulette shark', 'Species', 'Reef heron']);
			const { items, libraries } = await b.eval('fetch(location.pathname + "api/state").then(r => r.json())');
			assert.deepStrictEqual([items.length, items[0].name, libraries.length], [1, 'one.mp4', 2]);
			assert.ok(items[0].stats.repaired >= 3 && items[0].stats.lost === 0, JSON.stringify(items[0].stats));
			assert.ok((await b.eval('document.querySelector("video").currentSrc')).includes(items[0].id));

			// A detail leads to the others that have it too.
			await b.eval('[...document.querySelectorAll("#details button")].find(e => e.textContent === "Low Isles").click()');
			await b.until(`location.hash === ${JSON.stringify(inside)} && !document.getElementById("library").hidden`, 'the library is back');
			assert.strictEqual(await b.eval('document.querySelectorAll("video").length'), 0, 'nothing plays on unseen');
			await b.until('document.getElementById("count").textContent === "2 of 3 files"', 'it shows those with the same detail');

			// The address of one file works by itself, also after a reload.
			const three = await b.eval('[...document.querySelectorAll("#cards a")].find(a => a.textContent.includes("Fly-over")).getAttribute("href")');
			await b.open(page.split('#')[0] + three);
			await b.until('(() => { const v = document.querySelector("video"); return !!v && v.currentTime > 0.5; })()', 'the video plays');
			assert.strictEqual(await b.eval('document.getElementById("name").textContent'), 'Fly-over');
			assert.strictEqual(await b.eval('document.querySelector("#back a").textContent'), '\u2190 Reef 2026');
			await b.eval('document.querySelector("#back a").click()');
			await b.until('document.querySelectorAll("#cards li").length === 3', 'the library is shown');
			assert.strictEqual(await b.eval('document.getElementById("error").hidden'), true);
		} finally {
			if(b) await b.close();
			playing.kill('SIGINT');
			await ended;
		}
	});

	await t.test('heal restores all of it', async () => {
		await run('heal', shared);
		const { BODY } = mock.count, r = await run('check', shared);
		assert.match(r.stdout, /The library is complete/);
		// Each file could have a list of small versions in 40 places. It only asks whether there is one, because
		// to try to read them all would take 20 seconds for 1000 files. That would be 120 more here.
		assert.ok(mock.count.BODY - BODY < 250, `${mock.count.BODY - BODY} articles were read`);
	});

	await t.test('files are taken out', async () => {
		await run('library', 'remove', file, 'Fly-over', 'one.mp4.dmid');
		await run('library', 'publish', file);
		assert.deepStrictEqual((await fetchList()).files.map(f => f.title), ['Bommie, afternoon']);
		assert.strictEqual((await run('check', files[0])).code, 0, 'its own link goes on working');
	});

	await t.test('there is no such library', async () => {
		const other = dmid.link.formatLibrary(library.linkOf(library.createKey(), 'x'));
		for(const args of [['library', 'show', other], ['check', other]]) {
			const r = await exec(...args);
			assert.notStrictEqual(r.code, 0);
			assert.match(r.stderr, /no list of this library|not found|nothing/i);
		}
		await mock.stop();
		const r = await exec('library', 'show', shared);
		assert.notStrictEqual(r.code, 0);
		assert.doesNotMatch(r.stderr, /no list of this library/, 'that would be wrong');
	});
});

// For what the owner does, without the slow start of the program each time.
async function shelf(t, opts) {
	const s = await setUp(t, opts), file = path.join(s.dir, 'lib.json');
	const lib = await curate.create(file, { title: 'Reef' });
	s.link = curate.linkOf(lib);
	s.file = file;
	s.write = change => { const l = read(file); change(l); fs.writeFileSync(file, JSON.stringify(l)); };
	s.publish = (extra, to) => curate.publish(to || file, s.conn, extra || {});
	s.item = (n, extra) => Object.assign({ title: `File ${n}`, link: dmid.link.format(dmid.link.create({ salt: Buffer.alloc(32, n), xl: 5, dn: `${n}.txt` })) }, extra);
	s.write(l => { l.files = [s.item(1)]; });
	s.titles = async () => (await library.fetchLibrary(s.link, [s.pool])).files.map(f => f.title);
	return s;
}

test('two computers change the same library', async t => {
	const s = await shelf(t), copy = path.join(s.dir, 'copy.json');
	await s.publish();
	fs.copyFileSync(s.file, copy);
	s.write(l => { l.files.push(s.item(2)); });
	for(const n of [3, 4]) {
		s.write(l => { l.files.push(s.item(n)); });
		await s.publish();
	}
	// The other one does not know of these changes. It has the last word about what it knows, and takes nothing out.
	const lib = read(copy);
	lib.files[0].title = 'Renamed';
	fs.writeFileSync(copy, JSON.stringify(lib));
	assert.strictEqual((await s.publish({}, copy)).changed, true);
	assert.deepStrictEqual(await s.titles(), ['Renamed', 'File 2', 'File 3', 'File 4']);
	assert.deepStrictEqual([read(copy).posted.revision, read(copy).files.length], [3, 4]);
	await s.publish();
	assert.strictEqual((await s.titles()).length, 4);

	// At the same moment: one of them may have to try again, and then has what the other one added.
	s.write(l => { l.files.push(s.item(5)); });
	const other = read(copy);
	other.files.push(s.item(6));
	fs.writeFileSync(copy, JSON.stringify(other));
	const both = [undefined, copy], all = await Promise.allSettled(both.map(to => s.publish({}, to)));
	for(const [i, r] of all.entries()) if(r.status === 'rejected') {
		assert.match(r.reason.message, /Another copy of the library file was published at the same moment/);
		await s.publish({}, both[i]);
	}
	for(const to of both) await s.publish({}, to);
	assert.deepStrictEqual((await s.titles()).sort(), ['File 2', 'File 3', 'File 4', 'File 5', 'File 6', 'Renamed'].sort()); // cubic review 6580506001, 5114141749
});

// Posts a list as the one that another copy of the library file has published in the same moment.
async function rival(s, revision, list) {
	const { privateKey } = await curate.load(s.file), posted = await library.postList(library.formatCatalogue(Object.assign({ title: 'Reef', updated: 1000, cover: null, details: [], files: [], parts: [], folders: null }, list)), s.conn);
	// Where others may not look if they have found something already
	await new dmid.Placer(s.link, s.conn).place('h', revision, library.makeHead(privateKey, revision, posted.catalogue, Buffer.from(posted.hash, 'hex')), library.COPIES);
	return posted;
}
const entry = n => ({ id: String(n), link: dmid.link.create({ salt: Buffer.alloc(32, n), xl: 5, dn: `${n}.txt` }), title: `File ${n}`, cover: null, details: [], duration: 0, category: 'other' });

test('two lists with the same number: each of them is noticed, and nothing of either is lost (cubic review 6580506001)', async t => {
	const s = await shelf(t);
	await s.publish();
	const old = path.join(s.dir, 'old.json');
	fs.copyFileSync(s.file, old);

	// 5114141726: the own list may be what is found first.
	const { privateKey } = await curate.load(s.file), before = await s.titles();
	await rival(s, 1, { files: [entry(1), entry(7)] });
	const mine = await library.postList(library.formatCatalogue({ title: 'Reef', updated: 2000, cover: null, details: [], files: [entry(1), entry(8)], parts: [], folders: null }), s.conn);
	await assert.rejects(library.postHead(privateKey, mine, 1, s.conn, { first: true }), e => e.rival === true && /at the same moment/.test(e.message));
	assert.deepStrictEqual(before, ['File 1']);

	// 5114141729: the clocks do not say which of them matters, so all do.
	s.write(l => { l.files.push(s.item(9)); });
	await s.publish();
	assert.deepStrictEqual((await s.titles()).sort(), ['File 1', 'File 7', 'File 8', 'File 9']);
	await s.publish({}, old);
	assert.deepStrictEqual((await s.titles()).sort(), ['File 1', 'File 7', 'File 8', 'File 9'], 'and that is so for every copy');

	// It tries again by itself if that happens while it publishes.
	s.write(l => { l.files.push(s.item(10)); });
	const { postHead } = library;
	let calls = 0;
	library.postHead = async (key, list, n, ...rest) => {
		if(!calls++) await rival(s, n, { files: [entry(1), entry(11)] });
		return postHead(key, list, n, ...rest);
	};
	try { await s.publish(); } finally { library.postHead = postHead; }
	assert.strictEqual(calls, 2);
	assert.deepStrictEqual((await s.titles()).sort(), ['File 1', 'File 10', 'File 11', 'File 7', 'File 8', 'File 9']);
	// What is taken out after that stays out.
	s.write(l => { l.files = l.files.filter(f => f.title !== 'File 11'); });
	await s.publish();
	assert.ok(!(await s.titles()).includes('File 11'));
	assert.strictEqual((await s.publish()).changed, false);
});

test('a list that was uploaded twice: one of the two is enough (cubic review 6580592826, 5114219159)', async t => {
	const s = await shelf(t), { Placer } = dmid, { privateKey } = await curate.load(s.file);
	await s.publish();
	const posted = await rival(s, 1, { files: [entry(1), entry(7)] });
	// The one that is found first cannot be read.
	await new Placer(s.link, s.conn).place('h', 1, library.makeHead(privateKey, 1, dmid.link.create({ xl: 300, dn: '' }), Buffer.from(posted.hash, 'hex')), 0);
	assert.strictEqual((await library.headsOf(s.link, 1, s.conn.read)).length, 2);
	await s.publish();
	assert.deepStrictEqual((await s.titles()).sort(), ['File 1', 'File 7']);
});

test('an older copy of the library file takes over what it lacks without undoing a change that is made meanwhile (cubic review 6580506001, 5114141730)', async t => {
	const s = await shelf(t), copy = path.join(s.dir, 'copy.json');
	await s.publish();
	fs.copyFileSync(s.file, copy);
	s.write(l => { l.files.push(s.item(2)); });
	await s.publish();
	const { readCatalogue } = library;
	let first = true;
	library.readCatalogue = async (...a) => {
		const text = await readCatalogue(...a);
		if(first) {
			first = false;
			await curate.edit(copy, l => { l.files.push(s.item(3)); });
		}
		return text;
	};
	try { await s.publish({}, copy); } finally { library.readCatalogue = readCatalogue; }
	assert.deepStrictEqual(read(copy).files.map(f => f.title).sort(), ['File 1', 'File 2', 'File 3']);
	await s.publish({}, copy);
	assert.deepStrictEqual((await s.titles()).sort(), ['File 1', 'File 2', 'File 3']);
});

test('someone who has the link cannot change the library, nor stop its owner', async t => {
	const s = await shelf(t), sealer = new dmid.Sealer(s.link), article = require('../lib/dmid/article');
	await s.publish();
	const other = library.createKey(), evil = dmid.link.create({ xl: 99 });
	const squat = (r, a, plain) => {
		const raw = article.build(sealer, 'h', r, a, plain, s.conn.posting), id = sealer.messageId('h', r, a);
		s.mock.history.add(id);
		s.mock.articles.set(id, { head: '', body: raw.subarray(raw.indexOf('\r\n\r\n') + 4) });
	};
	const mine = (await library.newest(s.link, [s.pool])).plain;
	for(let a = 0; a < 5; a++) {
		squat(1, a, library.makeHead(other, 1, evil, Buffer.alloc(32)));
		squat(2, a, mine); // an old one, as if it were new
	}
	for(let a = 0; a < 3; a++) squat(3, a, Buffer.from('nonsense'));
	assert.deepStrictEqual(await s.titles(), ['File 1']);
	s.write(l => { l.files.push(s.item(2)); });
	await s.publish();
	assert.deepStrictEqual(await s.titles(), ['File 1', 'File 2']);
	const { revision } = await library.newest(s.link, [s.pool]);
	assert.ok(revision >= 3 && revision <= 9, `it is ${revision}`);

	// Many numbers in a row are taken: only those where readers look are of use.
	for(let r = 1; r <= 12; r++) for(let a = 0; a < 5; a++) squat(revision + r, a, Buffer.from('nonsense'));
	s.write(l => { l.files.shift(); });
	await s.publish();
	assert.deepStrictEqual(await s.titles(), ['File 2']);
});

test('publishing goes on where it was interrupted', { skip: pictures ? false : 'ffmpeg and ffprobe are not both installed' }, async t => {
	const s = await shelf(t), jpeg = path.join(s.dir, 'a.jpg');
	const paint = colour => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=${colour}:s=1920x1080`, '-frames:v', '1', jpeg]);
	paint('red');
	s.write(l => { l.files = [s.item(1, { cover: 'a.jpg' }), s.item(2, { cover: 'none' })]; });
	const heads = new Set();
	for(const r of [0, 1, 2, 3, 4, 5, 6, 7, 15, 31, 63, 127, 255, 511, 1023, 2047]) for(let a = 0; a < 5; a++) heads.add(new dmid.Sealer(s.link).messageId('h', r, a));
	s.mock.onpost = id => heads.has(id) ? 'refuse' : null;
	await assert.rejects(s.publish(), e => /posted/.test(e.message));
	await assert.rejects(library.fetchLibrary(s.link, [s.pool]), e => e.code === 'DMID_LIBRARY');
	s.mock.onpost = null;
	assert.deepStrictEqual([(await s.publish()).covers, (await s.publish()).changed], [0, false]);
	const cover = async () => (await library.fetchLibrary(s.link, [s.pool])).files.map(f => f.cover)[0], first = await cover();
	const bytes = await library.readBytes(first, [s.pool]);
	assert.ok(library.isJpeg(bytes) && bytes.length < 50000);
	// The library has none of its own, so it shows this one, unless it should have none.
	const own = async () => (await library.fetchLibrary(s.link, [s.pool])).cover;
	assert.deepStrictEqual(await own(), first);
	s.write(l => { l.cover = 'none'; });
	assert.deepStrictEqual([(await s.publish()).covers, await own()], [0, null]);
	s.write(l => { delete l.cover; });
	await s.publish();

	// The same name with another picture in it.
	paint('blue');
	assert.strictEqual((await s.publish()).covers, 1);
	assert.notDeepStrictEqual(await cover(), first);
	// Two files with the same picture need it once (cubic review 6485844954 P3).
	paint('green');
	s.write(l => { l.files = [1, 2, 3, 4].map(n => s.item(n, { cover: 'a.jpg' })); });
	assert.strictEqual((await s.publish()).covers, 1);
	assert.strictEqual((await s.publish()).changed, false);
	// A cover that the server has lost can be replaced.
	s.lose(await cover(), 'd', [0]);
	s.lose(await cover(), 'p', [0, 1]);
	const r = await s.publish({ restart: true });
	assert.deepStrictEqual([r.changed, r.covers], [true, 1]);
	await library.readBytes(await cover(), [s.pool]);
});

test('a frame of the video, not the picture that comes with it', { skip: pictures ? false : 'ffmpeg and ffprobe are not both installed' }, async t => {
	const { dir } = await setUp(t), file = path.join(dir, 'a.mp4'), jpeg = path.join(dir, 'a.jpg');
	execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=white:s=320x180', '-frames:v', '1', jpeg]);
	execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', jpeg, '-i', VIDEO, '-map', '0', '-map', '1:v', '-c', 'copy', '-disposition:v:0', 'attached_pic', file]);
	// ffmpeg writes the picture last, other programs do not: put it before the tracks.
	const data = fs.readFileSync(file), boxes = (from, to) => {
		const out = [];
		for(let p = from; p < to; p += data.readUInt32BE(p)) out.push({ type: data.toString('latin1', p + 4, p + 8), at: p, end: p + data.readUInt32BE(p) });
		return out;
	};
	const moov = boxes(0, data.length).find(x => x.type === 'moov'), inside = boxes(moov.at + 8, moov.end), extra = inside.filter(x => x.type === 'udta');
	assert.strictEqual(extra.length, 1);
	Buffer.concat([...extra, ...inside.filter(x => x.type !== 'udta')].map(x => data.subarray(x.at, x.end))).copy(Buffer.from(data.buffer, data.byteOffset, data.length), moov.at + 8);
	fs.writeFileSync(file, data);
	const streams = JSON.parse(execFileSync('ffprobe', ['-loglevel', 'error', '-show_streams', '-of', 'json', file])).streams.filter(x => x.codec_type === 'video');
	assert.strictEqual(streams[0].disposition.attached_pic, 1);
	fs.writeFileSync(jpeg, await dmid.convert.picture(file, 3, 640));
	const rgb = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', jpeg, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
	assert.ok(COLOURS[1].every((c, k) => Math.abs(c - rgb[k]) < 24), `it is ${[...rgb]}`); // cubic review 6485844954 P2
});

test('how long a film is, once there are small versions that say it', async t => { // cubic review 5058504350
	const s = await shelf(t), film = dmid.link.create({ salt: Buffer.alloc(32, 9), xl: 5, dn: 'film.mp4' });
	s.write(l => { l.files = [{ title: 'Film', link: dmid.link.format(film), cover: 'none' }]; });
	const long = async () => (await library.fetchLibrary(s.link, [s.pool])).files[0].duration;
	await s.publish();
	assert.strictEqual(await long(), 0);
	await dmid.versions.postList(new dmid.Placer(film, s.conn), dmid.versions.formatList({ original: { width: 640, height: 360, duration: 754 },
		versions: [{ width: 320, height: 180, bitrate: 1e5, link: dmid.link.create({ xl: 3, dn: 'small.mp4' }) }] }));
	assert.deepStrictEqual([(await s.publish()).changed, await long(), (await s.publish()).changed], [true, 754, false]);
});

test('lists that have expired', async t => {
	const s = await shelf(t);
	for(let n = 0; n < 12; n++) {
		s.write(l => { l.files[0].title = `Version ${n}`; });
		await s.publish();
	}
	// Those that lead to the newest are there, whatever else is gone.
	const way = library.wayTo(11);
	for(let r = 0; r < 11; r++) if(!way.includes(r)) s.lose(s.link, 'h', [r]);
	assert.deepStrictEqual(await s.titles(), ['Version 11']);
	// If these go too, publishing brings them back, even without a change.
	s.lose(s.link, 'h', Array.from({ length: 11 }, (_, r) => r));
	await assert.rejects(s.titles(), e => e.code === 'DMID_LIBRARY');
	const r = await s.publish();
	assert.strictEqual(r.changed, false);
	assert.deepStrictEqual(await s.titles(), ['Version 11']);
	// The list itself is gone.
	const { catalogue } = await library.newest(s.link, [s.pool]);
	s.lose(catalogue, 'd', [0]);
	s.lose(catalogue, 'p', [0, 1, 2, 3]);
	await assert.rejects(s.titles());
	assert.strictEqual((await s.publish()).changed, true);
	assert.deepStrictEqual(await s.titles(), ['Version 11']);
});

test('what a reader keeps from the list before', async t => {
	const s = await shelf(t), key = library.createKey(), link = library.linkOf(key, 'Two sections');
	const { catalogue, hash } = await library.postList(JSON.stringify({ files: [{ title: 'Reef', link: s.item(1).link }] }), s.conn);
	const post = (n, category) => library.postCatalogue(key, library.formatCatalogue({ title: 'Two sections', updated: 1 + n, cover: null, details: [], files: [], parts: [{ category, files: 1, link: catalogue, hash }] }), n, s.conn);
	await post(0, 'movies');
	const first = await library.fetchLibrary(link, [s.pool]);
	await post(1, 'other');
	const then = await library.fetchLibrary(link, [s.pool], { known: first }), of = l => [l.files.map(f => f.category), l.sections.map(x => [x.category, x.files])];
	// cubic review 5058286397: the same part in another section.
	assert.deepStrictEqual([of(first)[0], of(then)[0]], [['movies'], ['other']]);
	assert.deepStrictEqual(of(then), of(await library.fetchLibrary(link, [s.pool])));

	// 5058776004: the same part again, of which more counts now. 5058775944: and a file in it that was not there before.
	const two = await library.postList(JSON.stringify({ files: [1, 2].map(n => ({ title: `Part ${n}`, link: s.item(n).link })) }), s.conn);
	const said = (n, files) => library.postCatalogue(key, library.formatCatalogue({ title: 'Two sections', updated: 1 + n, cover: null, details: [], files: [], parts: [{ category: 'movies', files, link: two.catalogue, hash: two.hash }] }), n, s.conn);
	await said(2, 1);
	const server = new dmid.StreamServer([s.pool]);
	t.after(() => server.close());
	await server.listen(0);
	const shown = server.open(dmid.link.formatLibrary(link)), film = server.open(s.item(2).link);
	const watch = async at => {
		await fetch(`${server.pageUrl()}api/diary/${film.id}`, { method: 'POST', body: JSON.stringify({ at, duration: 1000, over: true, from: shown.id }) });
		return server.keeper.diary.get(film.id).from;
	};
	assert.strictEqual(await watch(100), undefined);
	await said(3, 2);
	assert.strictEqual(await watch(200), undefined, 'it does not look for a new list every time');
	shown.looked = 0;
	await server.readLibrary(shown, 'movies');
	assert.deepStrictEqual(shown.list.files.map(f => f.title), ['Part 1', 'Part 2']);
	shown.list = await library.fetchLibrary(link, [s.pool], { only: [] }); // its files have not been read yet
	assert.strictEqual(await watch(300), shown.id);

	// 5057883424: a server that fails for what is newer than what is known, and has lost what is older, has not said that there is nothing.
	s.lose(link, 'h', [0, 1, 2, 3]);
	const next = new dmid.Sealer(link), ids = [0, 1, 2, 3, 4].map(a => next.messageId('h', 5, a));
	assert.strictEqual(await library.newest(link, [s.pool], { from: 4 }), null);
	s.mock.onbody = id => ids.includes(id) ? 'drop' : undefined;
	await assert.rejects(library.newest(link, [s.pool], { from: 4 }), /closed the connection/);
});

test('the web server: libraries, covers and what it must not pass on', async t => {
	const s = await shelf(t), jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7), Buffer.from([0xff, 0xd9])]);
	const upload = data => uploadBytes(data, library.COVER_LAYOUT, s.conn);
	const bad = await upload(Buffer.from('<script>alert(1)</script>')), good = await upload(jpeg);
	const link = n => dmid.link.parse(s.item(n).link), entry = (n, cover) => ({ title: '<img src=x>', link: link(n), cover, details: [['<b>', '<i>']], duration: 0 });
	const key = curate.parseFile(fs.readFileSync(s.file, 'utf8'), s.file).privateKey;
	const post = files => library.postCatalogue(key, library.formatCatalogue({ title: 'T', updated: 5, cover: null, details: [], files }), 0, s.conn);
	await post([entry(1, good), entry(2, bad)]);

	const server = new dmid.StreamServer([s.pool]);
	t.after(() => server.close());
	const url = await server.listen(0);
	const get = async (p, init) => {
		const r = await fetch(new URL(p, url), init);
		return { status: r.status, type: r.headers.get('content-type'), sniff: r.headers.get('x-content-type-options'), data: Buffer.from(await r.arrayBuffer()) };
	};
	const opened = JSON.parse((await get('api/open', { method: 'POST', body: dmid.link.formatLibrary(s.link) })).data);
	assert.deepStrictEqual(opened, { id: dmid.link.id(s.link), name: opened.name, library: true, files: 0, cover: null });
	const r = await get('api/library/' + opened.id), list = JSON.parse(r.data);
	assert.deepStrictEqual([r.status, r.type.split(';')[0], list.title, list.files.length], [200, 'application/json', 'T', 2]);
	assert.strictEqual(dmid.link.id(dmid.link.parseEither(list.link)), opened.id);
	// It has no cover of its own, so the start page shows that of the first file.
	const shown = JSON.parse((await get('api/state')).data).libraries[0];
	assert.deepStrictEqual([shown.files, shown.cover], [2, list.files[0].cover]);
	const [a, b] = await Promise.all(list.files.map(f => get(f.cover)));
	assert.deepStrictEqual([a.status, a.type, a.sniff], [200, 'image/jpeg', 'nosniff']);
	assert.ok(a.data.equals(jpeg));
	assert.ok(b.status >= 400 && !b.data.includes('<script>') && !/html/.test(b.type), `${b.status} ${b.type}`);
	for(const p of ['api/library/0123456789abcdef', 'api/library/' + list.files[0].id, 'c/' + opened.id + '/0123456789abcdef', 'c/x/y']) assert.strictEqual((await get(p)).status, 404, p);
	// A library that cannot be read is not an empty one.
	const none = dmid.link.formatLibrary(library.linkOf(library.createKey(), 'none'));
	const { id } = JSON.parse((await get('api/open', { method: 'POST', body: none })).data);
	// Nor does the name in a link get on the screen as it is (cubic review 6485844954 P3).
	await library.postCatalogue(key, library.formatCatalogue({ title: '', updated: 5, cover: null, details: [], files: [] }), 1, s.conn);
	assert.strictEqual((await library.fetchLibrary(Object.assign({}, s.link, { dn: 'a\u001b[31m\nb\u202e' }), [s.pool])).title, 'a[31m b');
	const missing = await get('api/library/' + id);
	assert.strictEqual(missing.status, 502);
	assert.match(JSON.parse(missing.data).error, /library/i);
	s.mock.onbody = () => 'drop';
	const down = await get('api/library/' + id);
	assert.strictEqual(down.status, 502);
	assert.match(JSON.parse(down.data).error, /^Could not read from the news server/);
});
