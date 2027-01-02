"use strict";

// What was watched and what comes next: the start page, series, going on with a film,
// the next episode, sound tracks and subtitles, and all of that on a second device.
// Run: node test/e2e-dmid-watching.js
//
// Needs Chrome or Chromium (CHROME_PATH to choose one). Without it nothing runs,
// unless DMID_REQUIRE_BROWSER=1.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dmid = require('../lib/dmid');
const { uploadBytes, Placer } = require('../lib/dmid/poster');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');

const { library, versions, Keeper, diary } = dmid;
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name));
// 20 seconds with two sound tracks: a tone of 440 Hz (English) and one of 880 Hz (German).
const SOUNDS = fixture('dmid-two-sounds.mp4'), LONG = fixture('dmid-two-minutes.webm');
const chrome = browser.find();
if(process.env.DMID_REQUIRE_BROWSER) assert.ok(chrome, 'Chrome or Chromium has to be installed');

test('watching', { skip: chrome ? false : 'no Chrome or Chromium found' }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-watching-'));
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const keep = file => new Keeper({ file, conn: () => conn, quiet: 50, apart: 50 }), kept = path.join(dir, 'watched.json'), other = keep();
	let keeper = keep(kept), server = new dmid.StreamServer([pool], { keeper });
	const b = await browser.Browser.launch(chrome);
	t.after(async () => {
		await b.close();
		server.close();
		await Promise.all([keeper.close(), other.close()]);
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const run = expression => b.eval(expression), text = id => run(`document.getElementById('${id}').textContent`);
	const upload = async (data, name) => Object.assign(await uploadBytes(data, { cs: 16384, gs: 6, gp: 3 }, conn), { dn: name });

	const vtt = says => Buffer.from(`WEBVTT\n\n00:00.000 --> 00:20.000\n${says}\n`);
	const [film, small, english, german, signs, ...episodes] = await Promise.all([[SOUNDS, 'film.mp4'], [SOUNDS, 'film-480p.mp4'], [vtt('Hello reef'), 'en.vtt'], [vtt('Hallo Riff'), 'de.vtt'], [vtt('NO SWIMMING'), 'signs.vtt'],
		[LONG, 'e1.webm'], [LONG, 'e2.webm'], [LONG, 'e3.webm']].map(([data, name]) => upload(data, name)));
	const audio = [{ language: 'en', title: '' }, { language: 'de', title: 'Kommentar' }];
	await versions.postList(new Placer(film, conn), versions.formatList({
		versions: [{ width: 854, height: 480, bitrate: 60000, link: small, audio }], stills: null,
		subtitles: [{ language: 'en', title: '', forced: false, link: english }, { language: 'de', title: '', forced: false, link: german }, { language: 'de', title: '', forced: true, link: signs }],
		original: { width: 1280, height: 720, bitrate: 90000, duration: 20, audio }
	}));
	const part = (link, title, season, episode) => ({ title, link, cover: null, duration: 120, details: [], series: 'Reef & Rain', season, episode });
	const files = [part(episodes[2], 'After the rain', 2, 1), { title: 'Two sounds', link: film, cover: null, duration: 20, details: [['Species', 'Cassowary']], date: '2026-05-03T14:22', place: [-16.25, 145.4167] },
		part(episodes[1], 'High tide', 1, 2), part(episodes[0], 'Low tide', 1, 1)];
	const key = library.createKey();
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Nature', updated: 5, cover: null, details: [], files }), 0, conn);
	const link = library.linkOf(key, 'Nature'), id = dmid.link.id(link), [e1, e2] = episodes.map(dmid.link.id);
	server.open(dmid.link.formatLibrary(link));
	await server.listen(0);

	// Starts dmid again, and goes to its page.
	const anew = async () => {
		server.close();
		server = new dmid.StreamServer([pool], { keeper });
		await server.listen(0);
		const { port } = new URL(server.pageUrl());
		await run(`location.href = ${JSON.stringify(server.pageUrl())}; 0`);
		await b.until(`location.port === "${port}" && document.readyState === "complete" && typeof watching === "object"`, 'the new page is there');
	};
	const at = hash => run(`location.hash = ${JSON.stringify(hash)}; 0`);
	const titles = '[...document.querySelectorAll("#cards li")].filter(l => !l.hidden).map(l => (l.querySelector("strong") || l).textContent)';
	const plays = title => `document.getElementById("name").textContent === ${JSON.stringify(title)} && view && view.el && view.el.currentTime > .2 && !view.el.seeking`;
	const jump = async time => {
		await run(`view.el.currentTime = ${time}; view.el.play().catch(() => {}); 0`);
		await b.until(`!view.el.seeking && view.el.currentTime > ${time} + .2`, `it plays from ${time} on`);
	};
	await b.open(server.pageUrl());
	await b.look(1280, 800);
	// What goes wrong in the page is not always to be seen.
	const wrong = [];
	b.onevent = (method, { exceptionDetails: e }) => { if(method === 'Runtime.exceptionThrown') wrong.push(e.exception ? e.exception.description : e.text); };
	await b.send('Runtime.enable');
	t.afterEach(() => assert.deepStrictEqual(wrong.splice(0), []));

	await t.test('a series is one card, and its episodes are in their order', async () => {
		await at(id);
		await b.until(`document.querySelectorAll("#cards li").length === 1`, 'the library is shown');
		const cards = '[...document.querySelectorAll("#cards li")].map(l => [l.querySelector("strong").textContent, l.querySelector("small").textContent])';
		assert.deepStrictEqual(await run(cards), [['Reef & Rain', '2 seasons']]);
		// Films are in a section of their own.
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#sections a")].map(a => a.textContent)'), ['TV 3', 'Movies 1']);
		await run('document.querySelectorAll("#sections a")[1].click(); 0');
		await b.until(`document.querySelector("#cards strong")?.textContent === "Two sounds"`, 'the films are shown');
		assert.deepStrictEqual(await run(cards), [['Two sounds', 'Cassowary']]);
		await run('document.querySelectorAll("#sections a")[0].click(); 0');
		await b.until(`document.querySelector("#cards strong")?.textContent === "Reef & Rain"`, 'the series are shown again');
		assert.strictEqual(await run('document.querySelector("#cards .stack .cover span").textContent'), '3 episodes');
		await run('document.querySelector("#cards .stack").click(); 0');
		await b.until('document.getElementById("librarytitle").textContent === "Reef & Rain"', 'the series is shown');
		assert.deepStrictEqual(await run(titles), ['Season 1', 'Low tide', 'High tide', 'Season 2', 'After the rain']);
		assert.strictEqual(await text('count'), '3 files');
		await run('document.querySelector("#up a").click(); 0');
		await b.until('document.getElementById("librarytitle").textContent === "Nature"', 'the library is shown again');
		assert.deepStrictEqual(await run(titles), ['Reef & Rain']);
		const search = words => run(`(() => { const s = document.getElementById("search"); s.value = ${JSON.stringify(words)}; s.dispatchEvent(new Event("input")); return ${titles}; })()`);
		assert.deepStrictEqual(await search('tide'), ['High tide', 'Low tide'], 'a search finds the episodes');
		assert.deepStrictEqual(await search('reef rain'), ['After the rain', 'High tide', 'Low tide']);
		assert.deepStrictEqual(await search('s2'), ['After the rain']);
		assert.deepStrictEqual(await search(''), ['Reef & Rain']);
	});

	await t.test('an episode goes on where somebody stopped, and the start page offers it', async () => {
		await at(`${id}/${e1}`);
		await b.until(plays('Low tide'), 'the first episode plays');
		assert.strictEqual(await run('document.querySelector("#back a").textContent'), '← Reef & Rain');
		await jump(40);
		await run('view.el.pause(); 0');
		await b.until(`fetch(base + "api/diary").then(r => r.json()).then(d => d.entries.some(e => e.id === "${e1}" && e.at >= 40))`, 'dmid knows');
		await at('');
		await b.until('!document.getElementById("watching").hidden', 'the start page offers to go on');
		const [one] = await run('[...document.querySelectorAll("#begun li")].map(l => [l.querySelector("strong").textContent, l.querySelector("small").textContent, parseFloat(l.querySelector(".far i").style.width)])');
		assert.deepStrictEqual(one.slice(0, 2), ['Low tide', '1 min left']);
		assert.ok(one[2] > 32 && one[2] < 40, String(one[2]));
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#known strong")].map(s => s.textContent)'), ['Nature']);
		assert.strictEqual(await run('document.getElementById("recent").hidden || ![...document.querySelectorAll("#list strong")].some(s => s.textContent === "Nature")'), true, 'and not twice');
		// Also after dmid was started again (cubic review 5057682236).
		await keeper.close();
		keeper = keep(kept);
		assert.strictEqual(Math.floor(keeper.diary.get(e1).at / 10), 4);
		assert.strictEqual(keeper.diary.get(id).title, 'Nature');
		await anew();
		await b.until('document.querySelector("#begun a")', 'it is still there');
		await run('document.querySelector("#begun a").click(); 0');
		await b.until(plays('Low tide'), 'it plays again');
		const now = await run('view.el.currentTime');
		assert.ok(now >= 40 && now < 50, String(now));
		assert.strictEqual(await run('location.hash'), `#${id}/${e1}`, 'in its library');
	});

	await t.test('the next episode follows, unless somebody does not want it', async () => {
		await b.press('f');
		await b.until('document.fullscreenElement', 'it fills the screen');
		await jump(118);
		await b.until('!document.getElementById("after").hidden', 'the next one is offered');
		assert.strictEqual(await text('aftertitle'), 'S1 E2 · High tide');
		assert.match(await text('aftertime'), /^Next in \d+ s$/);
		await b.point('#afterno', .5, .5, true);
		assert.strictEqual(await run('document.getElementById("after").hidden'), true);
		await b.press('n');
		await b.until(plays('High tide'), 'the next one plays');
		assert.ok(await run('!!document.fullscreenElement'), 'and still fills the screen');
		await jump(118);
		await b.until('!document.getElementById("after").hidden', 'the one after that is offered');
		await run('document.getElementById("aftertime").dataset.seen = "1"; 0');
		await b.until(plays('After the rain'), 'it begins by itself');
		assert.ok(await run('!!document.fullscreenElement'));
		assert.strictEqual(await run('document.getElementById("next").hidden'), true, 'nothing comes after the last');
		await b.press('f');
		await at(`${id}/~tv/${encodeURIComponent('Reef & Rain')}`);
		await b.until('document.querySelectorAll("#cards .seen").length === 2', 'the two that were watched have a mark');
		await at('');
		await b.until('!document.getElementById("watching").hidden', 'the start page has what comes next');
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#begun li")].map(l => [l.querySelector("strong").textContent, l.querySelector("small").textContent])'), [['After the rain', 'Next']]);
	});

	await t.test('the key N only goes on if something comes next', async () => { // cubic review 5057682201
		await at(`${id}/${e1}`);
		await b.until(plays('Low tide'), 'the first one plays, after which another comes');
		await at(`${id}/${dmid.link.id(episodes[2])}`);
		await b.until(plays('After the rain'), 'the last one plays');
		await b.press('n');
		await new Promise(resolve => setTimeout(resolve, 500));
		assert.ok(await run(plays('After the rain')), 'it still does');
	});

	const heard = `(async () => {
		if(!window.ears || window.ears.of !== view.el) {
			const a = new AudioContext(), n = a.createAnalyser();
			n.fftSize = 4096;
			a.createMediaElementSource(view.el).connect(n).connect(a.destination);
			window.ears = { of: view.el, a, n };
		}
		const { a, n } = window.ears, all = new Uint8Array(n.frequencyBinCount);
		await a.resume();
		n.getByteFrequencyData(all);
		const top = all.indexOf(Math.max(...all)) * a.sampleRate / n.fftSize;
		return Math.max(...all) > 60 ? Math.round(top / 440) * 440 : 0;
	})()`;
	const choose = (what, name) => run(`(() => {
		if(document.getElementById("choose").hidden) document.getElementById("tracks").click();
		const b = [...document.querySelectorAll('#choose [aria-label="${what}"] button')].find(b => b.textContent === ${JSON.stringify(name)});
		b.click();
		if(document.activeElement.textContent !== b.textContent || !document.activeElement.closest('[aria-label="${what}"]')) throw new Error('the focus is lost');
		return [...document.querySelectorAll("#choose button[aria-pressed=true]")].map(b => b.textContent);
	})()`);
	const shown = '[...view.el.textTracks].filter(t => t.mode === "showing").flatMap(t => [...(t.activeCues || [])].map(c => c.text)).join()';

	await t.test('sound tracks and subtitles can be chosen', async () => {
		await at(`${id}/${dmid.link.id(film)}`);
		await b.until(plays('Two sounds'), 'the film plays');
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#details dd")].map(d => d.textContent)'), ['May 3, 2026, 14:22', '16.2500° S, 145.4167° E', 'Cassowary']);
		await b.until(`${heard}.then(f => f === 440)`, 'the first sound track is heard');
		assert.strictEqual(await run(shown), '');
		assert.deepStrictEqual(await choose('Sound', 'German, Kommentar'), ['German, Kommentar', 'Off']);
		await b.until(`${heard}.then(f => f === 880)`, 'the second sound track is heard');
		assert.match(await run('view.el.currentSrc'), /\+1\//);
		assert.deepStrictEqual(await choose('Subtitles', 'English'), ['German, Kommentar', 'English']);
		await b.until(`${shown} === "Hello reef"`, 'the subtitles are shown');
		assert.deepStrictEqual(await choose('Subtitles', 'German'), ['German, Kommentar', 'German']);
		await b.until(`${shown} === "Hallo Riff"`, 'the others are shown');
		await b.press('Escape');
		assert.strictEqual(await run('document.getElementById("choose").hidden'), true);
		await b.press('c');
		await b.until(`${shown} === ""`, 'the key C turns them off');
		// cubic review 5057682258: the controls go away again after a click outside the menu, on something that is not the video.
		const idle = 'document.getElementById("stage").classList.contains("idle")';
		await run('document.getElementById("tracks").click(); 0');
		await new Promise(resolve => setTimeout(resolve, 2700));
		assert.strictEqual(await run(idle), false, 'not while it is open');
		await b.point('#name', .1, .5, true);
		assert.strictEqual(await run('document.getElementById("choose").hidden'), true);
		await b.until(idle, 'they are hidden', 6000);
		// 5057682226: where there is little room, the button that closes the menu can be seen at once.
		await b.look(300, 640);
		await run('document.getElementById("tracks").click(); 0');
		const [box, closes] = await run('["#choose", "#choose .closes"].map(s => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.right, r.top, r.bottom]; })');
		assert.ok(closes[1] > closes[0] && closes[0] >= box[0] && closes[1] <= box[1] && closes[2] >= box[2] && closes[3] <= box[3], JSON.stringify([box, closes]));
		await b.press('Escape');
		await b.look(1280, 800);
		// A version with the same sound, and then the original.
		await run('(() => { const c = document.getElementById("choice"); c.value = view.item.id; c.dispatchEvent(new Event("change")); })()');
		await b.until(`view.source.id === view.item.id && ${heard}.then(f => f === 880)`, 'the original has it too');
		assert.match(await run('document.getElementById("url").value'), /\+1\//);
	});

	await t.test('the choice counts for the next film, and signs are translated', async () => {
		await at('');
		await b.until('!document.getElementById("watching").hidden || !document.getElementById("mine").hidden', 'the start page is shown');
		await at(`${id}/${dmid.link.id(film)}`);
		await b.until(plays('Two sounds'), 'the film plays');
		await b.until(`${heard}.then(f => f === 880)`, 'it speaks German at once');
		await b.until(`${shown} === "NO SWIMMING"`, 'and shows what is needed for that');
	});

	await t.test('what is only known later counts as well', async () => { // cubic review 5057682330
		const s = new dmid.Sealer(film), lists = [0, 1, 2, 3, 4].map(n => s.messageId('m', 0, n)).map(n => [n, mock.articles.get(n)]).filter(([, a]) => a);
		for(const [n] of lists) mock.articles.delete(n);
		await anew();
		await run(`localStorage.setItem('sound', 'de'); openLink(${JSON.stringify(dmid.link.format(film))}); 0`);
		await b.until('view && view.el && view.el.currentTime > .2', 'it plays');
		assert.deepStrictEqual(await run('[document.getElementById("tracks").hidden, view.el.currentSrc.includes("+")]'), [true, false]);
		for(const [n, a] of lists) mock.articles.set(n, a);
		server.items.get(dmid.link.id(film)).lookAgain = 0;
		await b.until(`!document.getElementById("tracks").hidden && ${heard}.then(f => f === 880)`, 'it changes to German');
		await b.until(`${shown} === "NO SWIMMING"`, 'and shows what is needed for that');
		server.open(dmid.link.formatLibrary(link)); // for the next ones
	});

	await t.test('how long a file is can be missing', async () => { // cubic review 5057682277
		keeper.diary._put({ id: dmid.link.id(small), link: dmid.link.format(small), title: 'Who knows', at: 100 });
		await at('');
		await b.until('/Who knows/.test(document.getElementById("begun").textContent)', 'the start page offers it');
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#begun li")].filter(l => /Who knows/.test(l.textContent)).map(l => [l.querySelector("small").textContent, !!l.querySelector(".far")])'), [['Begun', false]]);
		keeper.remove(dmid.link.id(small));
	});

	await t.test('a second device goes on with it, and something can be taken out', async () => {
		keeper.connect(diary.newLink(conn.posting.groups));
		await keeper.sync();
		await other.meet(dmid.link.parseSync(keeper.diary.invitation()));
		assert.strictEqual(other.diary.get(id).title, 'Nature');
		await at(`${id}/${dmid.link.id(episodes[2])}`);
		await b.until(plays('After the rain'), 'the last episode plays');
		await jump(60);
		await run('view.el.pause(); 0');
		for(const end = Date.now() + 10000; Date.now() < end && !(other.diary.get(dmid.link.id(episodes[2])) || {}).at;) await other.sync();
		assert.ok(other.diary.get(dmid.link.id(episodes[2])).at >= 60, 'the other device knows where');
		// And the other way round: the page shows what another device has posted.
		other.watched({ link: film, title: 'Two sounds' }, 19.9, 20, true);
		other.remove(dmid.link.id(episodes[2]));
		await other.sync();
		keeper.looked = 0;
		await at('');
		await b.until('document.getElementById("watching").hidden && !document.getElementById("mine").hidden', 'nothing is left to go on with');
		// To the TV: a library, and a film out of it, with its title from there.
		// To be seen, and not only there: on the first page it is known from before, and opening the library takes away what went wrong.
		const ready = id => b.until(`document.getElementById("${id}").offsetParent && document.querySelector("#${id} span").textContent === "Send to my TV"`, `there is a button ${id}`);
		const sent = button => b.until(`document.querySelector("#${button} span").textContent === "Sent to your TV"`, 'it says that it was sent');
		await at(id);
		await ready('tvlibrary');
		await run('document.getElementById("tvlibrary").click(); 0');
		await sent('tvlibrary');
		await run('document.getElementById("tvlibrary").click(); 0'); // and once more, while it still says so
		await ready('tvlibrary');
		await at(`${id}/${dmid.link.id(film)}`);
		await ready('tv');
		await run('document.getElementById("tv").click(); 0');
		await sent('tv');
		await other.sync();
		const [f, l] = [other.diary.get(dmid.link.id(film)), other.diary.get(id)];
		assert.deepStrictEqual([f.title, f.from, f.sent > 0, l.title, l.sent > 0], ['Two sounds', id, true, 'Nature', true]);
		await at('');
		await b.until('/Two sounds.*Sent to your TV/.test(document.getElementById("begun").textContent) && /Library, sent to your TV/.test(document.getElementById("known").textContent)', 'the start page says so');
		// What was sent last comes first, also if somebody went on with the other. cubic review 5120769271
		const second = { link: { ...film, salt: Buffer.alloc(32, 99) }, title: 'Sent later' };
		await new Promise(resolve => setTimeout(resolve, 1100)); // it is in seconds
		await keeper.send(second);
		keeper.watched({ link: film }, 10, 20);
		keeper.watched({ link: film }, 100, 1000);
		await at(id);
		await ready('tvlibrary');
		await at('');
		await b.until('/^Sent later.*Two sounds/.test(document.getElementById("begun").textContent)', 'the last one is the first');
		keeper.remove(dmid.link.id(second.link));
		keeper.remove(dmid.link.id(film));
		await keeper.send({ link: film, title: 'Two sounds', from: id });
		// A server that refuses it: the page says why, and the button can be used again.
		const { send } = keeper;
		keeper.send = async () => { throw new Error('The server is full'); };
		await at(id);
		await ready('tvlibrary');
		await run('document.getElementById("tvlibrary").click(); 0');
		await b.until('document.getElementById("error").textContent === "The server is full"', 'it says what is wrong');
		await ready('tvlibrary');
		// Right after somebody has gone elsewhere, what was there before is still known. cubic review 5120623635
		let asked = 0;
		keeper.send = async () => { asked++; };
		await run('location.hash = "#0123456789abcdef"; document.getElementById("tvlibrary").click(); 0');
		await at(`${id}/${dmid.link.id(film)}`);
		await ready('tv');
		await run(`location.hash = "#${id}"; document.getElementById("tv").click(); 0`);
		await ready('tvlibrary');
		assert.strictEqual(asked, 0);
		keeper.send = send;
		// cubic review 5120623645
		await run('document.getElementById("tvlibrary").click(); 0');
		await sent('tvlibrary');
		// A film of a kind that no TV knows, but with a small version. cubic review 5120623641
		const kinds = [{ type: 'application/octet-stream', versions: [] }, { type: 'application/octet-stream', versions: [{ type: 'video/mp4' }] }, { type: 'audio/flac', versions: [] }, { type: 'video/mp4', part: 1, versions: [] }, { type: 'image/jpeg', versions: [] }];
		assert.deepStrictEqual(await run(`${JSON.stringify(kinds)}.map(forTv)`), [false, true, true, false, false]);
		for(const wrong of ['0123456789abcdef', 'x']) assert.strictEqual(await run(`fetch(base + "api/diary/send/${wrong}", { method: "POST", body: "{}" }).then(r => r.status)`), 404);
		await at('');
		await b.until('!document.getElementById("mine").hidden', 'the start page is there');
		// However much is newer, it stays in sight. cubic review 5120623633
		for(let n = 0; n < 13; n++) keeper.watched({ link: { ...film, salt: Buffer.alloc(32, n + 1) }, title: `Newer ${n}` }, 100, 1000);
		await at(id);
		await ready('tvlibrary');
		await at('');
		await b.until('document.getElementById("begun").textContent.split("Newer").length === 12 && /Two sounds.*Sent to your TV/.test(document.getElementById("begun").textContent)', 'both are there');
		for(const e of keeper.diary.list()) if(/^Newer/.test(e.title)) keeper.remove(e.id);
		await run('document.querySelector("#known .out").click(); 0');
		await b.until('document.getElementById("mine").hidden', 'the library is not in the list any more');
		// Without other devices there is no TV either.
		keeper.connect(null);
		await at(id);
		await b.until('!watching.connected && document.getElementById("tvlibrary").hidden && !document.getElementById("library").hidden', 'there is no button');
	});
});
