"use strict";

// Libraries for TV, movies, music and other files at once, with very many of each: publishing
// them in parts, changing one file, reading only what is needed, lost parts, and the web page.
// Run: node test/e2e-dmid-large.js
//
// DMID_LARGE=50000 for that many files in each section, instead of some thousands.
// The page needs Chrome or Chromium (CHROME_PATH to choose one). Without it that part is
// skipped, unless DMID_REQUIRE_BROWSER=1.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dmid = require('../lib/dmid');
const { uploadBytes } = require('../lib/dmid/poster');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');
const { large, idOf } = require('./support/large');

const { library, curate } = dmid;
const all = Number(process.env.DMID_LARGE) || 0;
const COUNTS = all ? { tv: all, movies: all, music: all, other: all } : { tv: 4800, movies: 3000, music: 9600, other: 1500 };
const TOTAL = Object.values(COUNTS).reduce((a, b) => a + b);
const chrome = browser.find();
if(process.env.DMID_REQUIRE_BROWSER) assert.ok(chrome, 'Chrome or Chromium has to be installed');

// A library file with these files, that nothing needs to be found out about.
async function make(t, files) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-large-')), file = path.join(dir, 'all.json');
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	t.after(async () => {
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const lib = await curate.create(file, { title: 'Everything' });
	lib.files = files;
	files.forEach((f, i) => { lib.posted.durations[idOf(f)] = 100 + i % 100; });
	await curate.save(file, lib);
	// Resolves to what `work` does, how many articles it posts and reads, and how many bytes they have.
	const count = async work => {
		const before = Object.assign({}, mock.count), there = new Set(mock.articles.keys()), result = await work();
		let bytes = 0;
		for(const [id, a] of mock.articles) if(!there.has(id)) bytes += a.body.length;
		return { result, posts: mock.count.POST - before.POST, bodies: mock.count.BODY - before.BODY, bytes };
	};
	const publish = () => count(() => curate.publish(file, conn, {}));
	const edit = async change => { const lib = await curate.load(file); change(lib.files, lib); await curate.save(file, lib); };
	return { dir, file, mock, pool, conn, link: curate.linkOf(lib), count, publish, edit };
}

test('a list is only divided when it is long, and mostly stays as it is after a change', async () => {
	const ready = files => files.map(f => Object.assign({}, f, { link: dmid.link.parse(f.link), cover: null, details: Object.entries(f.details) }));
	assert.deepStrictEqual(library.splitFiles(ready(large({ tv: 2000, movies: 2000, music: 1000 }))), []);
	const files = ready(large({ tv: 3000, movies: 6000, music: 12000, other: 40 })), parts = library.splitFiles(files);
	const sums = {};
	for(const p of parts) sums[p.category] = (sums[p.category] || 0) + p.files;
	assert.deepStrictEqual(sums, { tv: 3000, movies: 6000, music: 12000, other: 40 });
	assert.deepStrictEqual(parts.map(p => p.category), parts.map(p => p.category).sort((a, b) => library.CATEGORIES.indexOf(a) - library.CATEGORIES.indexOf(b)));
	assert.ok(parts.length < 25, `${parts.length} parts`);
	const texts = new Set(parts.map(p => p.text)), fresh = files => library.splitFiles(files).filter(p => !texts.has(p.text)).length;
	// A new title in the middle, a file less, one more at the start.
	assert.strictEqual(fresh(files.map((f, i) => i === 11000 ? Object.assign({}, f, { title: 'New' }) : f)), 1);
	assert.ok(fresh(files.filter((f, i) => i !== 11000)) <= 2);
	assert.ok(fresh([Object.assign({}, files[20000], { link: dmid.link.create({ xl: 5, dn: 'new.flac' }) }), ...files]) <= 2);
	// To another section.
	assert.ok(fresh(files.map((f, i) => i === 11000 ? Object.assign({}, f, { category: 'other' }) : f)) <= 3);
});

test('a very large library', { timeout: 1200000 }, async t => {
	const files = large(COUNTS), s = await make(t, files);
	const first = await s.publish();
	t.diagnostic(`${TOTAL} files: ${first.posts} articles, ${(first.bytes / 1e6).toFixed(2)} MB, in ${first.result.parts} parts`);
	assert.strictEqual(first.result.files, TOTAL);
	assert.ok(first.result.parts >= 4);
	assert.strictEqual(first.result.posted, first.result.parts);

	await t.test('all of it is there', async () => {
		const list = await library.fetchLibrary(s.link, [s.pool]);
		assert.deepStrictEqual(list.sections.map(({ category, files, read, problem }) => [category, files, read, problem]), Object.entries(COUNTS).map(([c, n]) => [c, n, true, '']));
		assert.deepStrictEqual(list.files.map(f => f.title), files.map(f => f.title));
		const song = list.files.find(f => f.category === 'music');
		assert.deepStrictEqual([song.series, song.episode, song.duration], [files[COUNTS.tv + COUNTS.movies].series, 1, 100 + (COUNTS.tv + COUNTS.movies) % 100]);
	});
	await t.test('only what is needed is read', async () => {
		const whole = await s.count(() => library.fetchLibrary(s.link, [s.pool]));
		const none = await s.count(() => library.fetchLibrary(s.link, [s.pool], { only: [] }));
		assert.deepStrictEqual(none.result.files, []);
		assert.deepStrictEqual(none.result.sections.map(s => [s.files, s.read]), Object.values(COUNTS).map(n => [n, false]));
		const tv = await s.count(() => library.readParts(none.result, [s.pool], { only: ['tv'] }));
		assert.strictEqual(tv.result.files.length, COUNTS.tv);
		assert.ok(none.bodies + tv.bodies < whole.bodies, `${none.bodies} + ${tv.bodies} < ${whole.bodies}`);
		// It can be forgotten again.
		const movies = await library.readParts(none.result, [s.pool], { only: ['movies'], lean: true });
		assert.deepStrictEqual([movies.files.length, movies.files[0].category, movies.sections[0]], [COUNTS.movies, 'movies', { category: 'tv', files: COUNTS.tv, read: false, problem: '' }]);
	});
	await t.test('what is watched belongs to the library, although its section was not read', async t => { // cubic review 5058504358
		const server = new dmid.StreamServer([s.pool], { lean: true });
		t.after(() => server.close());
		await server.listen(0);
		const shelf = server.open(dmid.link.formatLibrary(s.link)), [one, two] = files.slice(COUNTS.tv - 8), gone = dmid.link.create({ xl: 5, dn: 'gone.mp3' });
		const say = async (link, more) => {
			const item = server.open(link), r = await fetch(`${server.pageUrl()}api/diary/${item.id}`, { method: 'POST', body: JSON.stringify(Object.assign({ at: 100, duration: 1000, over: true, from: shelf.id }, more)) });
			assert.strictEqual(r.status, 200);
			return server.keeper.diary.get(item.id);
		};
		await server.readLibrary(shelf, 'other');
		const entry = await say(one.link, { at: 1000, next: idOf(two) });
		assert.deepStrictEqual([entry.title, entry.from, entry.done], [one.title, shelf.id, true]);
		assert.deepStrictEqual((({ title, from }) => [title, from])(server.keeper.diary.get(idOf(two))), [two.title, shelf.id]);
		// Something else is looked for once, and not again every few seconds.
		assert.strictEqual((await say(dmid.link.format(gone))).from, undefined);
		assert.strictEqual((await s.count(() => say(dmid.link.format(gone), { at: 200 }))).bodies, 0);
	});
	await t.test('a change posts the part it is in, and nothing without one', async () => {
		const nothing = await s.publish();
		assert.deepStrictEqual([nothing.result.changed, nothing.posts], [false, 0]);
		const known = await library.fetchLibrary(s.link, [s.pool]);
		const look = await s.count(() => library.fetchLibrary(s.link, [s.pool], { known })); // only for something newer
		await s.edit(files => { files[COUNTS.tv + 5].title = 'Another title'; });
		const { result, posts, bytes } = await s.publish();
		t.diagnostic(`one new title: ${posts} articles, ${(bytes / 1e6).toFixed(2)} MB`);
		assert.deepStrictEqual([result.changed, result.posted], [true, 1]);
		assert.ok(bytes < first.bytes / 2, `${bytes} of ${first.bytes}`);
		const { result: list, bodies } = await s.count(() => library.fetchLibrary(s.link, [s.pool], { known }));
		assert.strictEqual(list.files[COUNTS.tv + 5].title, 'Another title');
		assert.strictEqual(list.files.length, TOTAL);
		assert.ok(bodies - look.bodies < 20, `${bodies - look.bodies} articles read`);
	});
	await t.test('a lost part takes nothing else along, and its owner can post it again', async () => {
		const list = await library.fetchLibrary(s.link, [s.pool], { only: [] }), part = list.parts.find(p => p.category === 'music');
		const taken = await s.count(() => library.readBytes(part.link, [s.pool]));
		assert.ok(taken.bodies > 0);
		const layout = new dmid.Layout(part.link), sealer = new dmid.Sealer(part.link), kept = new Map(s.mock.articles);
		for(let g = 0; g < layout.groups; g++) for(const [type, index] of layout.groupArticles(g)) for(let a = 0; a < 3; a++) s.mock.articles.delete(sealer.messageId(type, index, a));
		assert.ok(s.mock.articles.size < kept.size, 'some articles are gone');
		const rest = await library.fetchLibrary(s.link, [s.pool]);
		assert.strictEqual(rest.files.length, TOTAL - part.files);
		const music = rest.sections.find(s => s.category === 'music');
		assert.deepStrictEqual([music.files, music.read, /is lost/.test(music.problem)], [COUNTS.music, true, true]);
		// cubic review 5058775991: nobody can say that there is no new version, because it could be in there.
		await assert.rejects(dmid.updates.find(s.link, [s.pool], { for: 'android', version: '1.0' }), /is lost/);
		const found = [];
		await dmid.care.visit(s.link, [s.pool], { async upload(u) { if(!u.title) found.push([u.part, (await dmid.survey(u.link, [s.pool])).lost.length > 0]); }, async copies() {}, async covers() {} }, { skip: () => true });
		assert.deepStrictEqual(found.filter(f => f[1]), [['part of the list of the library (Music)', true]]);
		assert.strictEqual(found.length, 1 + list.parts.length);
		const again = await s.publish();
		assert.strictEqual(again.result.posted, 1);
		assert.strictEqual((await library.fetchLibrary(s.link, [s.pool])).files.length, TOTAL);
	});

	await t.test('the page', { skip: chrome ? false : 'no Chrome or Chromium found' }, async t => {
		const film = await uploadBytes(fs.readFileSync(path.join(__dirname, 'fixtures', 'dmid-two-minutes.webm')), { cs: 16384, gs: 6, gp: 3 }, s.conn);
		// In place of another one: with DMID_LARGE=50000 there is no room for one more.
		await s.edit(files => { files[COUNTS.tv + COUNTS.movies - 1] = { title: 'The last one', link: dmid.link.format(Object.assign(film, { dn: 'last.webm' })), cover: 'none', details: {} }; });
		await s.publish();
		const server = new dmid.StreamServer([s.pool]), b = await browser.Browser.launch(chrome), run = e => b.eval(e);
		t.after(async () => { await b.close(); server.close(); });
		const shelf = server.open(dmid.link.formatLibrary(s.link)), id = shelf.id;
		await server.listen(0);
		await b.open(server.pageUrl(shelf));
		const shot = async name => {
			if(process.env.DMID_SHOTS) fs.writeFileSync(path.join(process.env.DMID_SHOTS, name + '.png'), Buffer.from((await b.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
		};
		const sections = '[...document.querySelectorAll("#sections a")].map(a => a.textContent + (a.getAttribute("aria-current") ? "*" : "")).join("|")';
		const cards = 'document.querySelectorAll("#cards li").length', count = 'document.getElementById("count").textContent', say = n => n.toLocaleString('en-US');
		const shown = '(shelf && document.getElementById("library").dataset.shown ? shelf.category : "")';
		const n = COUNTS;
		await b.until(`${cards} > 0`, 'the library is shown');
		assert.strictEqual(await run(sections), `TV ${say(n.tv)}*|Movies ${say(n.movies)}|Music ${say(n.music)}|Other ${say(n.other)}`);
		assert.strictEqual(await run(count), `${say(n.tv)} files`);
		assert.ok(await run(cards) <= 120, 'not all cards at once');
		assert.deepStrictEqual(shelf.list.sections.map(s => s.read), [true, false, false, false], 'the others have not been read');
		await shot('large-tv');
		// Further down there are more.
		await run('scrollTo(0, document.body.scrollHeight); 0');
		await b.until(`${cards} > 120`, 'there are more cards');

		await t.test('from one section to another', async () => {
			await run('scrollTo(0, 0); [...document.querySelectorAll("#sections a")].find(a => a.textContent.startsWith("Music")).click()');
			await b.until(`${shown} === "music" && ${cards}`, 'the music is shown');
			assert.strictEqual(await run(count), `${say(n.music)} files`);
			assert.strictEqual(await run('location.hash'), `#${id}/~music`);
			assert.match(await run('document.querySelector("#cards small").textContent'), /^The Reefs/);
			await shot('large-music');
			await run('document.querySelector("#cards a").click()');
			await b.until(`${count} === "12 tracks" && document.getElementById("sections").hidden`, 'an album is shown');
			assert.strictEqual(await run('document.querySelector("#up a").textContent'), '← Music');
			await run('document.querySelector("#up a").click()');
			await b.until(`${count} === "${say(n.music)} files" && ${shown} === "music"`, 'the music is shown again');
			// The link of the library itself leads to where somebody was.
			await run(`location.hash = ""; 0`);
			await b.until('document.getElementById("library").hidden', 'the start page is shown');
			await run(`location.hash = "${id}"; 0`);
			await b.until(`${count} === "${say(n.music)} files" && ${shown} === "music"`, 'the music is shown when somebody comes back');
		});
		await t.test('looking for something', async () => {
			await run('$("search").value = "album 7 heron"; $("search").dispatchEvent(new Event("input")); 0');
			const hits = files.filter(f => /^Album/.test(f.series) && ['album', '7', 'heron'].every(w => `${f.title}\n${f.artist}\n${f.series}\n${dmid.link.parse(f.link).dn}\nTrack ${f.episode}`.toLowerCase().includes(w))).length;
			assert.strictEqual(await run(count), `${say(hits)} of ${say(n.music)} files`);
			// TV was read already, the others were not.
			assert.match(await run(sections), /^TV 0\|Movies\|Music [\d,]+\*\|Other$/);
			// Whoever goes on typing while a section is read does not get the one before back.
			await run('window.read = readShelf; readShelf = (...a) => new Promise(done => { window.go = () => done(read(...a)); }); [...document.querySelectorAll("#sections a")][1].click()');
			await b.until(`${count} === "Reading the list…"`, 'the films are read');
			await run('$("search").value = "last one"; $("search").dispatchEvent(new Event("input"))');
			assert.strictEqual(await run(count), 'Reading the list…');
			await run('readShelf = read; go()');
			await b.until(`${count} === "1 of ${say(n.movies)} files"`, 'it is found among the films');
		});
		await t.test('a file of a section that was not read yet', async () => {
			const last = dmid.link.id(film);
			await run(`shelf = null; location.hash = ""; 0`);
			shelf.list = null;
			await run(`location.hash = "${id}/${last}"; 0`);
			await b.until('document.getElementById("name").textContent === "The last one" && view && view.el && view.el.videoWidth', 'it plays');
			assert.strictEqual(await run('document.querySelector("#back a").getAttribute("href")'), `#${id}/~movies`);
			await run('document.querySelector("#back a").click()');
			await b.until(`${count}.endsWith("${say(n.movies)} files")`, 'its section is shown');
		});
	});
});

test('a part with more files than its library says', async t => {
	const s = await make(t, []), [one, two] = library.splitFiles(large({ movies: 6000 }).map(f => Object.assign(f, { link: dmid.link.parse(f.link), cover: null, details: [] })));
	const key = library.createKey(), parts = [];
	for(const p of [one, two]) {
		const { catalogue, hash } = await library.postList(p.text, s.conn);
		parts.push({ category: 'movies', files: p === one ? 7 : p.files, link: catalogue, hash });
	}
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Odd', updated: 1, cover: null, details: [], files: [], parts }), 0, s.conn);
	const list = await library.fetchLibrary(library.linkOf(key, 'Odd'), [s.pool]);
	assert.deepStrictEqual([list.files.length, list.sections[0].files], [7 + two.files, 7 + two.files]);

	// What does not count takes up room too (cubic review 5058504349).
	const [a, b] = JSON.parse(one.text).files, { catalogue, hash } = await library.postList(JSON.stringify({ files: [a, a, 7, b] }), s.conn);
	const again = library.parseCatalogue(library.formatCatalogue({ title: 'Odd', updated: 1, cover: null, details: [], files: [], parts: [{ category: 'movies', files: 3, link: catalogue, hash }] }));
	await library.postCatalogue(key, library.formatCatalogue(again), 1, s.conn);
	assert.deepStrictEqual((await library.fetchLibrary(library.linkOf(key, 'Odd'), [s.pool])).files.map(f => f.title), [a.title]);
});

test('a section with one file too many', async t => {
	const s = await make(t, []), one = large({ movies: 1 })[0], base = dmid.link.parse(one.link);
	await s.edit((files, lib) => { lib.files = Array.from({ length: 50001 }, (_, i) => Object.assign({}, one, { title: 'x', link: dmid.link.format(Object.assign({}, base, { xl: 1000 + i })) })); });
	await assert.rejects(s.publish(), /at most 50000 files in "Movies", and this one has 50001/);
	assert.strictEqual(s.mock.count.POST, 0);
});
