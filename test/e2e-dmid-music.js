"use strict";

// Music: what its files say about themselves, albums in a library and on the page, one
// track after the other, and the keys for it.
// Run: node test/e2e-dmid-music.js
//
// Needs ffmpeg and ffprobe, and for the second half Chrome or Chromium (CHROME_PATH to choose one).
// DMID_REQUIRE_BROWSER=1: fails without them.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const dmid = require('../lib/dmid');
const { uploadBytes } = require('../lib/dmid/poster');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');

const { library, curate, convert, Keeper } = dmid;
const chrome = browser.find();
const ffmpeg = (() => { try { for(const p of ['ffmpeg', 'ffprobe']) execFileSync(p, ['-version'], { stdio: 'ignore' }); return true; } catch(e) { return false; } })();
if(process.env.DMID_REQUIRE_BROWSER) assert.ok(chrome && ffmpeg, 'ffmpeg with ffprobe and Chrome or Chromium have to be installed');

test('music', { skip: ffmpeg ? false : 'ffmpeg is not installed, or ffprobe is missing' }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-music-')), mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const keeper = new Keeper({ conn: () => conn, quiet: 50, apart: 50 }), server = new dmid.StreamServer([pool], { keeper });
	t.after(async () => {
		server.close();
		await keeper.close();
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const run = args => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { cwd: dir });
	// A tone of so many seconds with these tags, uploaded.
	const song = async (name, seconds, pitch, tags, more = []) => {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		run(['-f', 'lavfi', '-i', `sine=${pitch}:d=${seconds}`, ...more, ...Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]), file]);
		const link = Object.assign(await uploadBytes(fs.readFileSync(file), { cs: 16384, gs: 6, gp: 3 }, conn), { dn: path.basename(name) });
		fs.writeFileSync(file + '.dmid', dmid.link.format(link) + '\n');
		return dmid.link.id(link);
	};
	run(['-f', 'lavfi', '-i', 'color=0xd06020:s=300x300:d=1', '-frames:v', '1', 'inside.jpg']);
	run(['-f', 'lavfi', '-i', 'color=0x2060d0:s=300x300:d=1', '-frames:v', '1', 'cover.png']);
	fs.mkdirSync(path.join(dir, 'reef'));
	fs.renameSync(path.join(dir, 'cover.png'), path.join(dir, 'reef', 'cover.png'));
	// Two albums called "Reef", one of them with the picture in its files, the other with one next to them.
	const picture = ['-i', 'inside.jpg', '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic'], by = artist => ({ artist, album_artist: artist, album: 'Reef', date: '1929', genre: 'Jazz' });
	const two = await song('b.mp3', 4, 660, { ...by('The Herons'), title: 'High Tide', track: '2/3' }, picture), one = await song('a.mp3', 3, 440, { ...by('The Herons'), title: 'Low Tide', track: '1/3' }, picture);
	const three = await song('c.mp3', 3, 880, { ...by('The Herons'), title: 'Storm', track: '3/3', artist: 'The Herons with Ibis' }, picture);
	const other = await song('reef/01 - Coral.ogg', 3, 550, { ...by('The Terns'), title: 'Coral', track: '1' });
	await song('reef/02 - Sand.ogg', 3, 560, { ...by('The Terns'), title: 'Sand', track: '2' });
	const loose = await song('Miles Away - Morning.wav', 3, 330, {}), book = await song('chapter one.opus', 700, 220, { title: 'Chapter one', album: 'A book', track: '1' }, ['-b:a', '8k']);

	// cubic review 5058286297: a sound file with a film in it, and the cover behind that.
	run(['-f', 'lavfi', '-i', 'sine=440:d=1', '-f', 'lavfi', '-i', 'color=0x20c040:s=320x240:d=1:r=5', '-i', 'inside.jpg', '-map', '0:a', '-map', '1:v', '-map', '2:v', '-c:v:0', 'mpeg4', '-c:v:1', 'copy', '-disposition:v:1', 'attached_pic', '-f', 'mp4', 'film.m4a']);
	fs.writeFileSync(path.join(dir, 'out.jpg'), await convert.attached(path.join(dir, 'film.m4a'), 100));
	const [red, green] = execFileSync('ffmpeg', ['-v', 'error', '-i', 'out.jpg', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { cwd: dir });
	assert.ok(red > 180 && green < 120, `${red}, ${green}`);

	const file = path.join(dir, 'music.dmidlib');
	let link;
	await t.test('a library takes over what the files say', async () => {
		const lib = await curate.create(file, { title: 'Records' });
		for(const name of ['b.mp3', 'a.mp3', 'c.mp3', 'reef/01 - Coral.ogg', 'reef/02 - Sand.ogg', 'Miles Away - Morning.wav', 'chapter one.opus']) await curate.add(lib, file, name, dir, { about: {} });
		assert.deepStrictEqual(lib.files.map(f => [f.title, f.series, f.episode, f.artist]), [['High Tide', 'Reef', 2, 'The Herons'], ['Low Tide', 'Reef', 1, 'The Herons'], ['Storm', 'Reef', 3, 'The Herons with Ibis'],
			['Coral', 'Reef (The Terns)', 1, 'The Terns'], ['Sand', 'Reef (The Terns)', 2, 'The Terns'], ['Morning', undefined, undefined, 'Miles Away'], ['Chapter one', 'A book', 1, undefined]]);
		assert.deepStrictEqual(lib.files[0].details, { Year: '1929', Genre: 'Jazz' });
		assert.strictEqual(lib.files[3].cover, 'reef/cover.png');
		await curate.save(file, lib);
		const r = await curate.publish(file, conn, {});
		link = r.link;
		assert.deepStrictEqual([r.covers, r.without], [2, []], 'the same picture is uploaded once');
		const list = await library.fetchLibrary(link, [pool], {});
		assert.deepStrictEqual(list.files.map(f => f.duration), [4, 3, 3, 3, 3, 3, 700]);
		assert.deepStrictEqual(list.files.map(f => !!f.cover), [true, true, true, true, true, false, false]);
		assert.strictEqual(new Set(list.files.slice(0, 3).map(f => dmid.link.id(f.cover))).size, 1);
		assert.ok(!JSON.stringify(list).includes('albumArtist'));
		// Nothing is read or uploaded twice.
		const again = await curate.publish(file, conn, { env: { PATH: '', DMID_FFMPEG: '/nowhere/ffmpeg' } });
		assert.deepStrictEqual([again.changed, again.covers], [false, 0]);
		// As a table, and back.
		const now = await curate.load(file), table = curate.toTable(now);
		assert.match(table, /title,cover,link,series,episode,artist,/);
		assert.deepStrictEqual(await curate.fromTable(now, file, Buffer.from(table), dir), { changed: 0, added: 0 });
	});

	await t.test('an album on the page, one track after the other', { skip: chrome ? false : 'no Chrome or Chromium found' }, async t => {
		const b = await browser.Browser.launch(chrome);
		t.after(() => b.close());
		const page = expression => b.eval(expression), id = dmid.link.id(link);
		server.open(dmid.link.formatLibrary(link));
		await server.listen(0);
		await b.open(server.pageUrl());
		await b.look(1280, 900);
		const wrong = [];
		b.onevent = (method, { exceptionDetails: e }) => { if(method === 'Runtime.exceptionThrown') wrong.push(e.exception ? e.exception.description : e.text); };
		await b.send('Runtime.enable');
		const shot = async name => {
			if(!process.env.DMID_SHOTS) return;
			await new Promise(r => setTimeout(r, 500));
			fs.mkdirSync(process.env.DMID_SHOTS, { recursive: true });
			fs.writeFileSync(path.join(process.env.DMID_SHOTS, name + '.png'), Buffer.from((await b.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
		};
		const lines = list => `[...document.querySelectorAll("${list} li")].filter(l => !l.hidden).map(l => [...l.querySelectorAll("b, strong, small, time")].map(e => e.textContent).filter(Boolean).join(" | "))`;
		await page(`location.hash = ${JSON.stringify(id)}; 0`);
		await b.until('document.querySelectorAll("#cards li").length === 4', 'the library is shown');
		assert.deepStrictEqual(await page('[...document.querySelectorAll("#cards li")].map(l => [l.querySelector("strong").textContent, l.querySelector("small").textContent, l.querySelector(".cover span").textContent])'),
			[['Reef', 'The Herons', '3 tracks'], ['Reef (The Terns)', 'The Terns', '2 tracks'], ['Morning', 'Miles Away', '0:03'], ['Chapter one', 'Track 1', '11:40']]);
		await shot('music-1-library');
		await page('document.querySelector("#cards .stack").click(); 0');
		await b.until('document.getElementById("librarytitle").textContent === "Reef" && !!document.querySelector("#cards .song")', 'the album is shown');
		assert.deepStrictEqual(await page(lines('#cards')), ['1 | Low Tide | 0:03', '2 | High Tide | 0:04', '3 | Storm | The Herons with Ibis | 0:03']);
		assert.deepStrictEqual(await page('[...document.querySelectorAll("#librarydetails > *")].map(e => e.textContent)'), ['Artist', 'The Herons', 'Year', '1929', 'Genre', 'Jazz']);
		assert.strictEqual(await page('document.getElementById("count").textContent'), '3 tracks');
		await shot('music-2-album');

		// All of it, without anybody doing anything.
		await page(`window.heard = []; new MutationObserver(() => { const n = document.getElementById("name").textContent; if(heard[heard.length - 1] !== n) heard.push(n); }).observe(document.getElementById("name"), { childList: true });
			document.querySelector("#cards .song a").click(); 0`);
		await b.until('view && view.el && view.el.currentTime > .2', 'the first track plays');
		assert.deepStrictEqual(await page('(m => [m.title, m.artist, m.album, m.artwork.length])(navigator.mediaSession.metadata)'), ['Low Tide', 'The Herons', 'Reef', 1]);
		assert.strictEqual(await page('document.querySelector("#songs [aria-current=true] strong").textContent'), 'Low Tide');
		await b.until('(i => i && i.naturalWidth === 300)(document.querySelector("#screen .art"))', 'its cover is there');
		await shot('music-3-playing');
		await b.until('heard.length === 3 && view && view.el && view.el.ended', 'the album is over', 40000);
		assert.deepStrictEqual(await page('heard'), ['Low Tide', 'High Tide', 'Storm']);
		assert.ok(await page('document.getElementById("after").hidden'), 'nobody is asked');
		assert.deepStrictEqual(await page('document.getElementById("next").hidden'), true, 'the other album is not a part of it');
		assert.deepStrictEqual(keeper.diary.list().filter(e => !e.link.includes('library')), [], 'nobody goes on in the middle of a song');

		// A small window, and light.
		await b.look(390, 800, { 'prefers-color-scheme': 'light' });
		// Without a picture of its own it has that of its album (cubic review 5058504344).
		await page(`shelf.files = shelf.files.map(f => f.id === ${JSON.stringify(two)} ? Object.assign({}, f, { cover: null }) : f); location.hash = ${JSON.stringify(id + '/' + two)}; 0`);
		await b.until('view && view.el && view.el.currentTime > .1 && document.getElementById("name").textContent === "High Tide"', 'the second track plays');
		assert.strictEqual(await page(`shelf.files.find(f => f.id === ${JSON.stringify(two)}).cover`), null);
		await b.until('document.getElementById("name").textContent === "High Tide" && (i => i && i.naturalWidth === 300)(document.querySelector("#screen .art"))', 'the cover of the album is there');
		assert.ok(await page('document.documentElement.scrollWidth <= innerWidth && document.getElementById("next").offsetWidth > 0 && document.getElementById("play").offsetWidth > 0'), 'it fits');
		await shot('music-4-small');

		// But of a book that is read to somebody.
		await page(`location.hash = ${JSON.stringify(id + '/' + book)}; 0`);
		await b.until('view && view.el && view.el.currentTime > .1 && document.getElementById("name").textContent === "Chapter one"', 'the book is read');
		await page('view.el.currentTime = 300; 0');
		await b.until('!view.el.seeking && view.el.currentTime > 300.2', 'it goes on there');
		await page('view.el.pause(); 0');
		await b.until(`fetch(base + "api/diary").then(r => r.json()).then(d => d.entries.some(e => e.id === "${book}" && e.at >= 300))`, 'it is remembered');
		assert.deepStrictEqual(wrong, []);
		assert.ok([one, three, other, loose].every(Boolean));
	});
});
