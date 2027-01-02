"use strict";

// The whole app for Samsung TVs, on a stand-in for a TV (see support/tv.js): entering the
// news server and links with a phone, the remote, films, libraries, and what goes wrong.
// Nothing of this has been on a real TV.
// Run: node tv/test/app.js   (DMID_SHOTS=<folder> keeps pictures)
//
// Needs Chrome or Chromium. DMID_TV_BROWSER and DMID_TV_NODE name the old versions that a
// TV has, which .github/workflows/tv.yml fetches.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const browser = require('../../test/support/browser');
const { Tv, CHROME } = require('./support/tv');
const { build } = require('./support/server');
const { uploadBytes, Placer } = require('../../lib/dmid/poster');
const { large } = require('../../test/support/large');

const skip = CHROME ? false : 'no Chrome or Chromium found';
if(process.env.DMID_REQUIRE_BROWSER) assert.ok(CHROME, 'Chrome or Chromium has to be installed');

// A low tone.
function wav(seconds) {
	const rate = 8000, data = Buffer.alloc(44 + rate * seconds * 2);
	data.write('RIFF', 0, 'latin1');
	data.writeUInt32LE(data.length - 8, 4);
	data.write('WAVEfmt ', 8, 'latin1');
	for(const [v, at, n] of [[16, 16, 4], [1, 20, 2], [1, 22, 2], [rate, 24, 4], [rate * 2, 28, 4], [2, 32, 2], [16, 34, 2]]) data.writeUIntLE(v, at, n);
	data.write('data', 36, 'latin1');
	data.writeUInt32LE(data.length - 44, 40);
	for(let i = 0; i < rate * seconds; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / rate * 2 * Math.PI * 220)), 44 + i * 2);
	return data;
}

// A TV, a phone and a news server.
async function start(t) {
	const tv = await Tv.start(), phone = await browser.Browser.launch(browser.find() || CHROME);
	let server;
	t.after(async () => {
		await phone.close();
		await tv.close();
		if(server) await server.close();
	});
	t.afterEach(async step => { if(step.passed === false) console.error(`--- ${step.name}\n${await tv.evidence().catch(e => e.message)}\n---`); });
	await phone.open('about:blank');
	const paint = async (width, height, colour) => Buffer.from((await phone.eval(`(() => {
		const c = document.createElement('canvas'), x = c.getContext('2d');
		c.width = ${width}; c.height = ${height};
		x.fillStyle = '${colour}';
		x.fillRect(0, 0, c.width, c.height);
		return c.toDataURL('image/jpeg');
	})()`)).split(',')[1], 'base64');
	server = await build(paint);
	// What the phone does with a code on the TV.
	const scan = async () => {
		await tv.until('$("code").firstChild && $("code").dataset.url', 'there is a code');
		await phone.open(await tv.eval('$("code").dataset.url'));
		await phone.look(390, 844);
		await phone.until('typeof seal === "function"', 'the phone has the page');
	};
	const enter = values => phone.eval(`(() => { for(const [id, v] of Object.entries(${JSON.stringify(values)})) { const e = document.getElementById(id); if(typeof v === 'boolean') { if(e.checked !== v) e.click(); } else e.value = v; } })()`);
	const send = async form => {
		await phone.eval(`document.querySelector('#${form} button').click()`);
		await phone.until(`!document.querySelector('#${form} button').disabled`, 'the TV has answered');
		return phone.eval('document.getElementById("told").textContent');
	};
	return { tv, phone, paint, server, mock: server.mock, LOGIN: server.LOGIN, scan, enter, send,
		time: () => tv.eval('device.video ? device.video.currentTime : -1'),
		plays: (from, to, ms) => tv.until(`device.video && !device.video.paused && $("wait").hidden && device.video.currentTime >= ${from} && device.video.currentTime < ${to}`, `the film plays between ${from} and ${to} seconds`, ms),
		view: name => tv.until(`document.body.dataset.view === "${name}" && $("sheet").hidden`, `it shows "${name}"`) };
}

test('films on a TV', { skip }, async t => {
	const { tv, phone, server, mock, LOGIN, scan, enter, send, time, plays, view } = await start(t), { dmid } = server;
	// An 8K original, as from a good camera: no TV like this can show it.
	const reef = await server.film('Low tide.webm', [[854, 480, 60000], [3840, 2160, 9000000]], { width: 7680, height: 4320, bitrate: 400000000, duration: 120 });
	const plain = await server.upload(server.FILM, 'No small version.webm');
	mock.opts.rate = 20e6;

	const version = async () => /\/v\/\w+(-\d)?\//.exec(await tv.eval('device.url'))[1] || 'original';
	const share = async link => {
		await tv.eval('$("add").click()');
		await scan();
		await enter({ link });
		return send('film');
	};

	await t.test('the first start asks for the news server, which a phone can enter', async () => {
		await tv.open();
		await view('enter');
		await scan();
		assert.strictEqual(await phone.eval('document.querySelector("nav [aria-pressed=true]").textContent'), 'News server');
		// Cameras need sharp dots, and a white edge that is four of them wide (cubic review 6503378412 P2).
		const [dot, ...edges] = await tv.eval('(c => { const a = c.parentNode.getBoundingClientRect(), b = c.getBoundingClientRect(); return [b.width / c.width, b.left - a.left, b.top - a.top, a.right - b.right, a.bottom - b.bottom]; })($("code").firstChild)');
		assert.ok(Number.isInteger(dot) && edges.every(e => e >= dot * 4), `dots of ${dot}, edges of ${edges}`);
		await tv.shot('01-server');
		await enter({ host: '127.0.0.1', port: String(mock.port), tls: false, user: LOGIN.user, pass: 'wrong', connections: '4' });
		assert.match(await send('server'), /rejected the login/);
		await enter({ connections: '0' });
		assert.strictEqual(await send('server'), 'The news server: the number of connections should be a number from 1 to 100');
		await view('enter');
		await enter({ pass: LOGIN.pass, connections: '4' });
		assert.strictEqual(await send('server'), 'It works. The TV uses this news server now.');
		await tv.until('entering && entering.what === "link"', 'it asks for something to watch');
		assert.deepStrictEqual(await tv.eval('[kept.server.host, kept.server.user, kept.server.pass]'), ['127.0.0.1', LOGIN.user, LOGIN.pass]);
	});

	await t.test('a link from the phone is played, in a version that this TV can show', async () => {
		await scan();
		await enter({ link: 'https://example.com/film.mp4' });
		assert.match(await send('film'), /^Not a DMID link/);
		await enter({ link: ` ${server.text(reef.link)}\n` });
		assert.strictEqual(await send('film'), 'Sent. Have a look at the TV.');
		await view('watch');
		await plays(1, 20);
		assert.strictEqual(await version(), '-1', 'the best one that the line can carry');
		assert.deepStrictEqual(await tv.eval('[device.saver, device.rect, device.method]'), [false, [0, 0, 1920, 1080], 'PLAYER_DISPLAY_MODE_LETTER_BOX']);
		await assert.rejects(fetch(await phone.eval('location.origin'), { method: 'POST' }), 'the phone\'s page is gone when it is not needed');
	});

	await t.test('the remote', async () => {
		await tv.until('!$("watch").classList.contains("shown")', 'nothing is in the way of the film');
		await tv.press('ok');
		await tv.until('device.video.paused && $("watch").classList.contains("shown") && device.saver', 'it has stopped, and shows where');
		assert.strictEqual(await tv.eval('$("pause").getAttribute("aria-label")'), 'Play', 'for a TV that reads aloud what is on the screen (cubic review 6503378412 P3)');
		const at = await time();
		await tv.shot('02-paused');
		await sleep(4500);
		assert.strictEqual(await tv.eval('$("watch").classList.contains("shown")'), true, 'as long as it is paused');
		assert.strictEqual(await time(), at);
		await tv.press('playpause');
		await plays(at, at + 5);
		assert.strictEqual(await tv.eval('$("pause").getAttribute("aria-label")'), 'Pause');

		// Soon after the start the TV's player cannot jump. It has played for longer than that here.
		await tv.press('right', 'right');
		assert.match(await tv.eval('$("scene").innerText'), /^0:\d\d$/);
		assert.match(await tv.eval('$("scene").querySelector("img").src'), /\/s\/\w+\/\d+$/, 'with a picture of the place');
		await tv.shot('03-jump');
		await plays(at + 8, at + 16);
		assert.strictEqual(await tv.eval('device.jumps'), 1);
		await tv.press('left');
		await tv.press('back');
		assert.strictEqual(await tv.eval('$("scene").hidden'), true, 'back stops the search for a place');
		await view('watch');
		// Held down, it gets faster.
		const before = await time();
		await tv.press('rightx12');
		await tv.press('ok');
		await plays(before + 55, 110);

		await tv.press('down', 'right');
		assert.strictEqual(await tv.focus(), 'From the beginning');
		await tv.press('ok');
		await plays(0, 5);
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
	});

	await t.test('a jump right after the start opens the film again there', async () => {
		await tv.press('back');
		await view('home');
		// Whoever is fast opens it again before the service has answered. That must not be at no time at all.
		assert.deepStrictEqual(await tv.eval('(() => { const e = seen.begun()[0]; seen.tell(e, { at: 3, duration: 120 }); return [seen.get(e.id).at, seen.get(e.id).duration]; })()'), [0, 120]);
		await tv.press('ok');
		await plays(0, 5);
		const jumps = await tv.eval('device.jumps'), n = await tv.eval('device.calls.filter(c => c === "open").length');
		await tv.press('rightx4');
		await plays(18, 30);
		assert.deepStrictEqual(await tv.eval('[device.jumps, device.calls.filter(c => c === "open").length]'), [jumps + 1, n + 1], 'one jump, before it began to play');
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
	});

	await t.test('a jump that the TV never answers does not end the film', async () => {
		await sleep(8500);
		await tv.eval('device.frozen = true; 0');
		const at = await time();
		await tv.press('right');
		await plays(at + 4, at + 20, 15000);
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
	});

	await t.test('OK that is held down counts once', async () => {
		await tv.press('okx5');
		await tv.until('device.video.paused', 'it is paused');
		// Some TVs do not say that it is a repetition.
		const down = 'dispatchEvent(Object.assign(new Event("keydown"), { keyCode: 13 }));';
		await tv.eval(`${down.repeat(4)} dispatchEvent(Object.assign(new Event("keyup"), { keyCode: 13 })); 0`);
		await tv.until('!device.video.paused', 'it plays again');
		const at = await time();
		await plays(at, at + 5);
	});

	await t.test('the quality can be chosen', async () => {
		await tv.press('down');
		await tv.choose('Automatic');
		const text = await tv.text();
		assert.match(text, /^Quality\s+Your connection: \d+ Mbit\/s\. The original is 7680 x 4320, which this TV cannot show\.\s+Automatic \(now 2160p\)\s+2160p, 9\.0 Mbit\/s\s+480p, 0\.1 Mbit\/s$/);
		await tv.shot('04-quality');
		const at = await time();
		await tv.choose('480p');
		await plays(at - 1, at + 8);
		assert.strictEqual(await version(), '-0');
		await tv.press('down');
		await tv.choose('480p');
		await tv.choose('Automatic');
		await plays(at - 1, at + 16);
		assert.strictEqual(await version(), '-1');
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
	});

	await t.test('it goes on where somebody stopped, also after the TV was off', async () => {
		await tv.press('right', 'right', 'right');
		await plays(35, 80);
		const at = await time();
		await tv.press('back');
		await view('home');
		assert.match(await tv.text(), /Continue watching\s+Low tide\.webm\s+1 min left/);
		await tv.until('pictures.get(kept.list[0].id).startsWith("data:image/jpeg")', 'there is a picture for it');
		await tv.service.end();
		await tv.open();
		await view('home');
		await tv.until('document.querySelector(".card img").naturalWidth === 384', 'the list is there at once, with its picture');
		await tv.shot('05-home');
		await tv.eval('device.silent = true; 0'); // as some TVs of 2021 are when they are ready
		await tv.press('ok');
		await plays(at - 2, at + 8);
		assert.strictEqual(tv.service.starts > 1, true);
	});

	await t.test('it survives that the TV ends the service', async () => {
		const at = await time();
		await tv.service.end();
		await tv.press('right', 'right'); // what has been loaded already does not reach that far
		await plays(at + 5, at + 30, 40000);
		assert.strictEqual(await version(), '-1', 'what was known of the line still counts');
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
	});

	await t.test('a line that gets slower: it goes on with a smaller version', async () => {
		await sleep(3500); // right after a jump, waiting is normal
		const at = await time();
		await tv.eval('device.stall(); 0');
		await tv.until('!$("wait").hidden', 'it says that it waits');
		await tv.eval('device.resume(); 0');
		await plays(at, at + 5);
		assert.strictEqual(await version(), '-1', 'once does not matter');
		await sleep(1200);
		await tv.service.end(); // the new one does not know the film
		await tv.eval('device.stall(); 0');
		await plays(at - 1, at + 8);
		assert.strictEqual(await version(), '-0');
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
	});

	await t.test('a damaged part is skipped', async () => {
		const at = await time(), failAt = Math.ceil(at) + 1;
		await tv.eval(`device.failAt = ${failAt}; 0`);
		await plays(failAt + 5, failAt + 14, 15000);
		assert.match(await tv.text(), /Skipped a damaged part/);
		await tv.eval('device.failAt = 0; 0');
	});

	await t.test('another app comes to the front, and goes again', async () => {
		const at = await time();
		await tv.eval('Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); 0');
		assert.strictEqual(await tv.eval('webapis.avplay.getState()'), 'NONE', 'the other one can use the player');
		await tv.eval('Object.defineProperty(document, "hidden", { value: false, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); 0');
		await plays(at - 1, at + 10);
	});

	await t.test('without the news server it says so, and goes on by itself', async () => {
		await tv.press('back');
		await view('home');
		mock.server.close();
		mock.disconnectAll();
		await tv.service.end(); // or it would still have what is needed
		await tv.press('ok');
		// There is nothing yet that the buttons could do (cubic review 6503378412 P2).
		await tv.until('!$("wait").hidden && $("wait").innerText.includes("Opening")', 'it is opened');
		await tv.press('down', 'down', 'right', 'ok');
		assert.deepStrictEqual(await tv.eval('[$("bar").hidden, $("buttons").hidden, $("watch").classList.contains("shown")]'), [true, true, true]);
		await tv.until('!$("sheet").hidden', 'it says what is wrong', 40000);
		assert.match(await tv.text(), /ECONNREFUSED[^]*The TV tries again by itself\.\s+Try again\s+Back/);
		await tv.shot('06-outage');
		mock.server.listen(mock.port, '127.0.0.1');
		await plays(20, 110, 30000);
		assert.strictEqual(await version(), '-1', 'not the original, only because nothing was known of the others for a while');
		assert.deepStrictEqual(await tv.eval('[$("bar").hidden, $("buttons").hidden, document.activeElement.id]'), [false, false, 'bar']);
	});

	await t.test('what the TV\'s player does not know, the other one may, and then a small version', async () => {
		await tv.press('back');
		await view('home');
		await tv.eval('device.knows = () => false; 0');
		await tv.press('ok');
		await tv.until('document.querySelector("#film video") && document.querySelector("#film video").currentTime > 20', 'the browser plays it');
		assert.match(await tv.eval('document.querySelector("#film video").src'), /-1\//);
		await tv.press('playpause');
		await tv.until('document.querySelector("#film video").paused', 'the remote works there too');
		await tv.press('back');
		await view('home');
		// The best version is something that no player knows.
		await tv.eval('var openPage = PagePlayer.prototype.open; device.knows = url => !/-1\\//.test(url); PagePlayer.prototype.open = function() { this.tell("fail", "PLAYER_ERROR_NOT_SUPPORTED_FILE"); }; 0');
		await tv.press('ok');
		await plays(20, 110);
		assert.strictEqual(await version(), '-0');
		assert.match(await tv.text(), /The TV cannot play 2160p/);
		await tv.press('back');
	});

	await t.test('a file that the TV cannot play at all', async () => {
		await view('home');
		assert.match(await share(server.text(plain)), /^Sent/);
		await tv.eval('device.knows = () => false; 0');
		await tv.until('!$("sheet").hidden', 'it says so');
		assert.match(await tv.text(), /This TV cannot play this file, and there is no small version of it\. Whoever uploaded it can add one\. \(PLAYER_ERROR_NOT_SUPPORTED_FILE\)\s+Try again\s+Back/);
		await tv.press('back');
		await view('home');
		await tv.eval('device.knows = () => true; 0');
		assert.match(await tv.text(), /Links\s+No small version\.webm/);
		// cubic review 5058286430: what somebody has begun with is not in both rows, also if there is no room for it in the first one.
		const rows = await tv.eval(`(() => {
			const { begun } = seen, last = kept.list[0], many = [...Array(12)].map((_, n) => ({ id: 'x' + n, link: '', title: 'Film ' + n, at: 30, duration: 100 }));
			const now = () => { laid = ''; lay(); return [...document.querySelectorAll('#rows .row')].map(r => r.innerText.replace(/\\s*\\n\\s*/g, '|')); };
			seen.begun = () => [...many, Object.assign({}, last, { at: 30, duration: 100 })];
			const rows = now();
			seen.begun = begun;
			now();
			return [last.title, ...rows];
		})()`);
		assert.ok(rows.length >= 2 && !rows.slice(1).some(r => r.includes(rows[0])), JSON.stringify(rows));
	});

	await t.test('a sound', async () => {
		assert.match(await share(server.text(await server.upload(wav(40), 'hydrophone.wav'))), /^Sent/);
		await plays(1, 20);
		await sleep(4500);
		assert.strictEqual(await tv.eval('$("watch").classList.contains("shown") && $("backdrop").offsetWidth > 0'), true, 'there is nothing else to see');
		await tv.shot('07-sound');
		await tv.press('ok');
		await tv.until('device.video.paused', 'it is paused');
		await tv.press('back');
		await view('home');
		// The other player does not hide the colours behind it either (cubic review 6503378412 P2).
		await tv.eval('PagePlayer.prototype.open = openPage; device.knows = () => false; 0');
		await tv.press('ok');
		await tv.until('document.querySelector("#film video") && document.querySelector("#film video").currentTime > .5', 'the browser plays it');
		assert.strictEqual(await tv.eval('getComputedStyle(document.querySelector("#film video")).backgroundColor'), 'rgba(0, 0, 0, 0)');
		await tv.eval('device.knows = () => true; 0');
		await tv.press('back');
		await view('home');
		await tv.press('red', 'ok');
		await view('home');
		// A short one that was opened by its own link is nothing to go on with (cubic review 5058286421).
		const chirp = await server.upload(wav(3), 'chirp.wav');
		assert.match(await share(server.text(chirp)), /^Sent/);
		await tv.until('device.video && device.video.currentTime > .5', 'it plays');
		await tv.eval(`var told = []; var askService = service.ask; service.ask = function(what) { if(/diary.(?!look)/.test(what)) told.push(what); return askService.apply(this, arguments); }; 0`);
		await view('home');
		await sleep(300);
		assert.deepStrictEqual([await tv.eval('told'), await tv.eval(`!!seen.get(${JSON.stringify(dmid.link.id(chirp))})`)], [[], false]);
		await tv.eval('service.ask = askService; 0');
		await tv.go('chirp.wav');
		await tv.press('red', 'ok');
		await view('home');
	});

	await t.test('the red button takes something off the list', async () => {
		await tv.go('No small version');
		await tv.press('red');
		assert.match(await tv.text(), /Take “No small version\.webm” off this list\?/);
		await tv.choose('Keep it');
		await tv.go('No small version');
		await tv.press('red', 'ok');
		await view('home');
		assert.doesNotMatch(await tv.text(), /No small version/);
		assert.match(await tv.focus(), /Low tide/);
	});

	await t.test('back on the first page asks before it closes the app', async () => {
		await tv.press('back');
		assert.match(await tv.text(), /^Close DMID\?/);
		await tv.press('back');
		await view('home');
		assert.strictEqual(await tv.eval('device.closed'), false);
		await tv.press('back', 'ok');
		assert.strictEqual(await tv.eval('device.closed'), true);
	});

	await t.test('nothing went wrong on the page', async () => {
		// What is asked for before the service is there, and what the service refuses.
		assert.deepStrictEqual(tv.errors.filter(e => !/^Failed to load resource/.test(e)), []);
		assert.deepStrictEqual((await tv.eval('notes')).filter(n => /Error/.test(n) && !/Player:/.test(n)), []);
	});
});

// The TV stopped listening to the phone after that.
test('a link that the phone sends before there is a news server is played as soon as there is one', { skip }, async t => {
	const { tv, phone, server, mock, LOGIN, scan, enter, send, plays, view } = await start(t);
	await tv.open();
	await view('enter');
	await scan();
	await phone.eval('choose("film")');
	await enter({ link: server.text(await server.upload(server.FILM, 'Early.webm')) });
	assert.strictEqual(await send('film'), 'Sent. Have a look at the TV.');
	await tv.until('$("told").textContent === "The link is here. The TV also needs your news server now."', 'the TV says what is missing');
	assert.strictEqual(await tv.eval('$("form").hidden'), false);
	await phone.eval('choose("server")');
	await enter({ host: '127.0.0.1', port: String(mock.port), tls: false, user: LOGIN.user, pass: LOGIN.pass, connections: '4' });
	assert.strictEqual(await send('server'), 'It works. The TV uses this news server now.');
	await view('watch');
	await plays(0, 20);
});

test('libraries on a TV', { skip }, async t => {
	const { tv, paint, server, mock, LOGIN, plays, view, time } = await start(t), { library, dmid, conn } = server;
	const film = await server.upload(server.FILM, 'whale.webm'), picture = await server.upload(await paint(900, 1600, '#39c'), 'reef.jpg'), other = await server.upload(Buffer.from('a,b\n'), 'notes.csv');
	// Too large for most TVs, like its only small version.
	const wide = (await server.film('wide.webm', [[7680, 4320, 9000000]], { width: 12288, height: 6480, bitrate: 400000000, duration: 120 })).link;
	const cover = async colour => Object.assign(await uploadBytes(await paint(640, 360, colour), library.COVER_LAYOUT, conn), { dn: 'cover.jpg' });
	const covers = await Promise.all(['#e44', '#4e4', '#44e', '#ee4'].map(cover)), key = library.createKey();
	const link = i => ({ 1: picture, 2: other, 3: wide })[i] || Object.assign({}, film, { salt: i ? crypto.randomBytes(32) : film.salt });
	const files = Array.from({ length: 300 }, (_, i) => ({ title: ['', 'A picture', 'A table', 'A wide one'][i] || `Dive ${i}`, link: link(i), cover: covers[i % 4], details: [['Site', i % 2 ? 'Low Isles' : 'Ribbon Reef'], ['Depth', `${i} m`]], duration: i === 1 || i === 2 ? 0 : 120 }));
	const publish = (title, list) => library.postCatalogue(key, library.formatCatalogue({ title, updated: 5, cover: null, details: [['Owner', 'Unit 3']], files: list }), 0, conn);
	await publish('Reef 2026', files);
	const cards = () => tv.eval('[...$("grid").children].length');
	const sections = () => tv.eval('$("sections").hidden ? "" : [...$("sections").children].map(b => b.innerText.replace(/\\s+/g, " ") + (b.getAttribute("aria-current") ? "*" : "")).join(", ")');

	// As if it had been entered with the remote.
	await tv.open();
	await view('enter');
	await t.test('the news server can be entered with the remote', async () => {
		for(const [id, text] of [['host', '127.0.0.1'], ['port', String(mock.port)], ['user', LOGIN.user], ['pass', LOGIN.pass]]) {
			await tv.eval(`remote.focus($('${id}').parentNode)`);
			await tv.press('ok');
			await tv.eval(`$('${id}').select()`);
			await tv.type(text);
			await tv.press('done');
			assert.strictEqual(await tv.eval(`document.activeElement === $('${id}').parentNode`), true, 'the field is left again');
		}
		await tv.choose('Encryption: on');
		assert.strictEqual(await tv.eval('$("port").value'), String(mock.port), 'a port of their own stays');
		await tv.choose('Test and save');
		await tv.until('entering && entering.what === "link"', 'it asks for something to watch');
	});

	await t.test('a library, with pictures only where somebody looks', async () => {
		await tv.press('ok');
		await tv.type(dmid.link.formatLibrary(library.linkOf(key, 'Reef')));
		await tv.press('ok');
		await view('library');
		await tv.until('$("grid").children.length === 60', 'the first files are there');
		assert.match(await tv.text(), /^Library\s+Reef 2026\s+300 files · Unit 3/);
		assert.strictEqual(await sections(), 'Movies 298*, Other 2');
		await tv.until('[...document.querySelectorAll("#grid img")].filter(i => i.naturalWidth === 640).length >= 12', 'those on the screen have their pictures');
		await tv.shot('10-library');
		assert.match(await tv.focus(), /^2:00\s+Dive 0\s+Ribbon Reef · 0 m$/);
		await tv.press('downx16');
		assert.ok(await cards() > 60, 'more are there before the end is reached');
		// It glides there, which takes longer than a second from that far away.
		await tv.until('(r => r.top >= 200 && r.bottom <= 1080)(document.activeElement.getBoundingClientRect())', 'the remote can be seen');
		await sleep(1000);
		const pictures = await tv.eval('document.querySelectorAll("#grid img").length');
		assert.ok(pictures > 8 && pictures < 45, `${pictures} pictures are kept`);
		assert.strictEqual(await tv.eval('document.activeElement.querySelector("img") !== null'), true);
	});

	await t.test('the search', async () => {
		await tv.eval('remote.focus($("find"))');
		await tv.press('ok');
		await tv.type('low isles 29');
		await tv.until('$("grid").children.length === 8', 'what fits is there'); // 29, 129, 229, 291, 293, …
		await tv.press('done');
		assert.match(await tv.focus(), /Dive 29\b/);
		// With an arrow it goes to the first row, not past it (cubic review 6503378412 P2).
		await tv.eval('remote.focus($("find"))');
		await tv.press('ok', 'down');
		const at = await tv.eval('[...$("grid").children].indexOf(document.activeElement)');
		assert.ok(at >= 0 && at < 4, `card ${at}`);
		await tv.eval('remote.focus($("find"))');
		await tv.press('ok');
		await tv.type(' whale shark');
		assert.match(await tv.text(), /Nothing in this section fits “low isles 29 whale shark”/);
		await tv.press('back');
		await view('library');
		await tv.press('ok');
		await tv.eval('$("words").select()');
		await tv.press('ok');
		await tv.eval('$("words").value = ""; $("words").dispatchEvent(new Event("input")); 0');
		assert.strictEqual(await cards(), 60);
	});

	await t.test('a film out of it, and back to it', async () => {
		await tv.eval('remote.focus($("grid").firstChild)');
		await tv.press('ok');
		await plays(0, 20);
		assert.match(await tv.eval('$("name").textContent'), /^Dive 0$/);
		await sleep(8500);
		await tv.press('rightx8');
		await plays(30, 100);
		// The TV's player cannot go to the very beginning, however long it has played (cubic review 6503378412 P1).
		await tv.press('down', 'right');
		assert.strictEqual(await tv.focus(), 'From the beginning');
		await tv.press('ok');
		await plays(0, 5);
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
		await tv.press('up', 'rightx8');
		await plays(30, 100);
		await tv.press('back');
		await view('library');
		assert.match(await tv.focus(), /Dive 0\s/);
		assert.match(await tv.eval('document.activeElement.querySelector(".cover i").style.width'), /^[2-9]\d(\.\d+)?%$/, 'it shows how far somebody got');
		await tv.press('back');
		await view('home');
		assert.match(await tv.text(), /Continue watching\s+Dive 0\s+(?:1 min left|Less than a minute left)\s+Libraries\s+Reef 2026\s+300 files/);
		await tv.until('document.querySelectorAll(".card img").length === 2 && [...document.querySelectorAll(".card img")].every(i => i.naturalWidth === 384)', 'both have their cover');
		await tv.shot('11-home');
		await tv.go('Dive 0');
		await tv.press('ok');
		await plays(20, 100);
		await tv.press('back');
		await view('home');
	});

	await t.test('pictures, and what a TV cannot show', async () => {
		await tv.choose('Reef 2026');
		await view('library');
		await tv.choose('Other');
		assert.strictEqual(await sections(), 'Movies 298, Other 2*');
		assert.strictEqual(await cards(), 2);
		assert.match(await tv.focus(), /^Other\s+2$/, 'somebody may want to go on to the next one');
		await tv.press('down');
		assert.match(await tv.focus(), /A picture/);
		await tv.press('up');
		assert.match(await tv.focus(), /^Movies/, 'the first one is above it');
		await tv.choose('A picture');
		await tv.until('document.querySelector("#film img") && document.querySelector("#film img").naturalWidth === 900 && $("wait").hidden', 'the picture is there');
		assert.strictEqual(await tv.eval('getComputedStyle(document.querySelector("#film img")).objectFit'), 'contain', 'it keeps its shape (cubic review 6503378412 P2)');
		await tv.press('up');
		await tv.shot('12-picture');
		await tv.press('back');
		await view('library');
		await tv.choose('A table');
		await tv.until('!$("sheet").hidden', 'it says so');
		assert.match(await tv.text(), /^This is not a video, sound or picture\. A TV cannot show it, but it can be downloaded on a computer or a phone\.\s+Back$/);
		await tv.press('ok');
		await view('library');
		assert.match(await tv.focus(), /A table/);
	});

	await t.test('a library that has changed, and one that cannot be read', async () => {
		await tv.press('back');
		await view('home');
		await publish('Reef 2027', files.slice(0, 5));
		await tv.service.end(); // it would only look again after a while
		await tv.choose('Reef 2026');
		await tv.until('$("title").textContent === "Reef 2027" && $("grid").children.length === 3', 'the new list is there');
		assert.strictEqual(await sections(), 'Movies 3*, Other 2');
		assert.match(await tv.focus(), /Dive 0/);
		await tv.press('back');
		await view('home');
		assert.match(await tv.text(), /Reef 2027\s+5 files/);
		mock.server.close();
		mock.disconnectAll();
		await tv.service.end();
		await tv.open();
		await view('home');
		await tv.choose('Reef 2027');
		await tv.until('!$("sheet").hidden', 'it says what is wrong');
		assert.match(await tv.text(), /ECONNREFUSED[^]*Try again\s+Back/);
		mock.server.listen(mock.port, '127.0.0.1');
		await tv.press('ok');
		await tv.until('$("grid").children.length === 3', 'it is there after all');
	});

	await t.test('a very large library: only the section on show is read', async () => {
		const all = large({ tv: 1200, movies: 1300, music: 2400, other: 1100 }).map(f => Object.assign(f, { link: dmid.link.parse(f.link), cover: null, details: [] })), parts = [];
		for(const { category, files: n, text } of library.splitFiles(all)) {
			const { catalogue, hash } = await library.postList(text, conn);
			parts.push({ category, files: n, link: catalogue, hash });
		}
		assert.ok(parts.length > 4, `${parts.length} parts`);
		const mine = library.createKey();
		await library.postCatalogue(mine, library.formatCatalogue({ title: 'Everything', updated: 5, cover: null, details: [], files: [], parts }), 0, conn);
		// Of the music, a part is lost.
		const songs = parts.filter(p => p.category === 'music'), sealer = new dmid.Sealer(songs[0].link);
		for(let i = 0; i < 40; i++) for(const type of ['d', 'p']) mock.articles.delete(sealer.messageId(type, i, 0));
		await tv.press('back');
		await view('home');
		await tv.eval(`openLink(${JSON.stringify(dmid.link.formatLibrary(library.linkOf(mine, 'Everything')))})`);
		await view('library');
		await tv.until('$("grid").children.length === 50', 'the series are there');
		assert.match(await tv.text(), /^Library\s+Everything\s+6,000 files/);
		assert.strictEqual(await sections(), 'TV 1,200*, Movies 1,300, Music 2,400, Other 1,100');
		const kept = () => tv.eval('[...new Set(shelf.files.map(f => f.category))].join() + " " + shelf.files.length');
		assert.strictEqual(await kept(), 'tv 1200');
		await tv.shot('15-large');
		await tv.choose('Movies');
		await tv.until('$("grid").children.length === 60', 'the films are there');
		assert.strictEqual(await kept(), 'movies 1300');
		assert.match(await tv.focus(), /^Movies/);
		await tv.choose('Music');
		await tv.until('$("grid").children.length > 5 && shelf.files[0].category === "music"', 'the albums are there');
		assert.match(await tv.eval('$("facts").innerText'), /A part of the list of this library is lost/);
		assert.strictEqual(await kept(), `music ${2400 - songs[0].files}`);
		// Back to a series, by way of its section.
		await tv.choose('TV');
		await tv.until('$("grid").children.length === 50', 'the series are there again');
		await tv.press('down', 'right', 'ok');
		await tv.until('$("facts").innerText === "24 episodes"', 'the second one is open');
		assert.strictEqual(await sections(), '');
		await tv.press('back');
		await tv.until('$("grid").children.length === 50', 'back to all of them');
		assert.match(await tv.focus(), /Series 2 /);
		await tv.press('back');
		await view('home');
		assert.match(await tv.text(), /Everything\s+6,000 files/);
		await tv.choose('Reef 2027');
		await tv.until('$("grid").children.length === 3', 'the other one is there');
	});

	await t.test('a film that is too large for this TV, but not for a better one', async () => {
		await tv.choose('A wide one');
		await tv.until('!$("sheet").hidden', 'it says so');
		assert.match(await tv.text(), /^This video is 12288 x 6480\. This TV can show up to 3840 x 2160, and there is no version of it that is small enough\. Whoever uploaded it can add one\.\s+Back$/);
		await tv.press('ok');
		await view('library');
		await tv.browser.send('Page.addScriptToEvaluateOnNewDocument', { source: 'webapis.productinfo.is8KPanelSupported = () => true;' });
		await tv.open();
		await view('home');
		await tv.choose('Reef 2027');
		await view('library');
		await tv.choose('A wide one');
		await plays(0, 5);
		assert.match(await tv.eval('device.url'), /-0\//, 'the version in 8K');
		assert.strictEqual(await tv.eval('panel.name'), '7680 x 4320', 'cubic review 6503378412 P3');
		await tv.press('back');
		await view('library');
	});

	await t.test('nothing went wrong on the page', async () => {
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
		assert.deepStrictEqual(tv.errors.filter(e => !/^Failed to load resource/.test(e)), []);
		assert.ok(await time() < 0);
	});
});

test('the folders of a library on a TV', { skip }, async t => {
	const { tv, paint, server, mock, LOGIN, plays, view } = await start(t), { dmid, conn } = server, { curate } = dmid;
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-tv-folders-'))), lib = path.join(dir, 'library.json');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const write = (name, data) => {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, data);
		fs.utimesSync(file, 1e9, 1e9);
	};
	for(let i = 0; i < 1500; i++) write(`Archive/Many/${String(i).padStart(4, '0')}.txt`, `number ${i}`);
	write('Archive/Dives/whale.webm', server.FILM);
	write('Archive/Dives/reef.jpg', await paint(900, 1600, '#39c'));
	write('Archive/Dives/notes.csv', 'a,b\n');
	write('Archive/Dives/nothing.txt', '');
	write('Archive/Dives/Songs/1 Limpet.wav', wav(3));
	write('Archive/Dives/Songs/2 Anemone.wav', wav(4));
	write('Archive/Dives/Songs/cover.jpg', await paint(300, 300, '#e82'));
	await curate.create(lib, { title: 'Everything' });
	const publish = async change => {
		const l = await curate.load(lib);
		if(change) change(l);
		await curate.save(lib, l);
		await curate.publish(lib, conn, { sizes: { big: 100000, pack: { bytes: 400000, files: 800 } } });
		return dmid.link.formatLibrary(curate.linkOf(await curate.load(lib)));
	};
	const link = await publish(l => curate.addFolder(l, lib, path.join(dir, 'Archive')));
	const lines = () => tv.eval('[...$("grid").children].map(c => c.innerText.replace(/\\s*\\n\\s*/g, " | ").trim())'), title = text => tv.until(`$("title").textContent === ${JSON.stringify(text)} && $("grid").children.length > 0`, `“${text}” is there`);

	await tv.open();
	await tv.eval(`kept.server = ${JSON.stringify({ host: '127.0.0.1', port: mock.port, tls: false, user: LOGIN.user, pass: LOGIN.pass, connections: 4 })}; keep(); 0`);
	await tv.open();
	await view('home');

	await t.test('a library that has nothing but folders', async () => {
		await tv.eval(`openLink(${JSON.stringify(link)})`);
		await view('library');
		await tv.until('$("grid").children.length === 1', 'the topmost folder is there');
		assert.match(await tv.text(), /^Library\s+Everything\s+1,507 files\s/);
		assert.strictEqual(await tv.eval('$("sections").hidden'), true, 'there is nothing else to choose');
		assert.match(await tv.focus(), /^Archive/);
		await tv.press('ok');
		await title('Archive');
		assert.deepStrictEqual(await lines(), ['Dives', 'Many']);
		assert.match(await tv.text(), /^Everything\s+Archive\s+2 entries\s/);
		await tv.press('ok');
		await title('Dives');
		assert.deepStrictEqual(await lines(), ['Songs', 'notes.csv | 4 bytes', 'nothing.txt | 0 bytes', 'reef.jpg | ' + await tv.eval(`size(${fs.statSync(path.join(dir, 'Archive/Dives/reef.jpg')).size})`), 'whale.webm | ' + await tv.eval(`size(${server.FILM.length})`)]);
		assert.match(await tv.text(), /^Everything › Archive\s+Dives\s+5 entries\s/);
		await tv.shot('30-folder');
	});

	await t.test('films, pictures and what is empty, and back to it', async () => {
		await tv.choose('whale.webm');
		await view('watch');
		await plays(1, 20);
		await tv.press('back');
		await title('Dives');
		assert.match(await tv.focus(), /^whale\.webm/);
		await tv.choose('reef.jpg');
		await view('watch');
		await tv.until('$("film").firstChild && $("film").firstChild.naturalWidth === 900', 'the picture is shown');
		await tv.press('back');
		await title('Dives');
		await tv.choose('nothing.txt');
		await tv.until('!$("sheet").hidden', 'it says so');
		assert.match(await tv.eval('$("sheet").innerText'), /This file is empty/);
		await tv.press('ok');
		// The film was not on for long enough to go on with it, and an empty file has no link that other devices could use.
		assert.deepStrictEqual(await tv.eval('seen.begun().map(e => [e.title, !!e.link, e.from || null])'), []);
	});

	await t.test('one piece of music after the other', async () => {
		await tv.eval('remote.focus($("grid").firstChild)');
		await tv.press('ok');
		await title('Songs');
		await tv.choose('1 Limpet.wav');
		await view('watch');
		await tv.until('$("name").textContent === "2 Anemone.wav"', 'the next one begins', 20000);
		await title('Songs'); // after the last one
		await view('library');
		assert.match(await tv.focus(), /^2 Anemone\.wav/);
		await tv.press('back');
		await title('Dives');
		assert.match(await tv.focus(), /^Songs/);
	});

	await t.test('the TV ends the service meanwhile', async () => {
		await tv.press('ok');
		await title('Songs');
		await tv.service.end();
		await tv.press('back');
		await title('Dives');
		await tv.service.end();
		await tv.choose('reef.jpg');
		await view('watch');
		await tv.until('$("film").firstChild && $("film").firstChild.naturalWidth === 900', 'the picture is shown');
		await tv.press('back');
		await title('Dives');
		await tv.press('back');
		await title('Archive');
		assert.match(await tv.focus(), /^Dives/);
	});

	await t.test('a long folder comes in parts', async () => {
		await tv.choose('Many');
		await title('Many');
		await tv.until('/More than 1,000 entries/.test($("facts").innerText)', 'the first part is there');
		assert.strictEqual(await tv.eval('$("grid").children.length'), 60);
		await tv.eval('for(let i = 0; i < 20; i++) more(); remote.focus($("grid").children[994]); 0');
		await tv.until('$("facts").innerText === "1,500 entries"', 'the rest came along');
		await tv.press('downx10');
		assert.match(await tv.focus(), /^1004\.txt/);
		// Chrome 76 knows no more than 1,000 rows of a grid, and puts all others in the same place.
		assert.ok(await tv.eval('(l => l[1003].getBoundingClientRect().bottom < l[1004].getBoundingClientRect().top)($("grid").children)'));
		await tv.press('back');
		await title('Archive');
		assert.match(await tv.focus(), /^Many/);
	});

	await t.test('the search looks in the folders below too', async () => {
		await tv.eval('$("words").value = "07 txt"; $("words").dispatchEvent(new Event("input")); 0');
		await tv.until('/^\\d+ results$/.test($("facts").innerText)', 'it has looked everywhere');
		const found = await lines(), all = Array.from({ length: 1500 }, (_, i) => String(i).padStart(4, '0')).filter(n => n.includes('07'));
		assert.strictEqual(await tv.eval('$("facts").innerText'), `${all.length} results`);
		assert.strictEqual(found[0], '0007.txt | Archive/Many | 8 bytes');
		await tv.shot('31-found');
		await tv.eval('$("words").value = "no such thing"; $("words").dispatchEvent(new Event("input")); 0');
		await tv.until('!$("nothing").hidden', 'it says that there is nothing');
		assert.strictEqual(await tv.eval('$("nothing").innerText'), 'Nothing in this folder has all of these words in its name.');
		await tv.eval('$("words").value = ""; $("words").dispatchEvent(new Event("input")); 0');
		await tv.until('$("grid").children.length === 2', 'everything is there again');
	});

	await t.test('a folder that is gone, and the way out of it', async () => {
		await tv.eval('remote.focus($("grid").firstChild)');
		await tv.press('ok');
		await title('Dives');
		await publish(() => fs.renameSync(path.join(dir, 'Archive/Dives'), path.join(dir, 'Archive/Reefs')));
		await tv.service.end(); // it would only look again after a while
		await tv.press('back');
		await title('Archive');
		await tv.until('$("grid").children[1].innerText.trim() === "Reefs"', 'it is the new list');
		await tv.eval('browse(reading, "folders", "Archive/Dives"); 0');
		await tv.until('!$("sheet").hidden', 'it says so');
		assert.match(await tv.eval('$("sheet").innerText'), /This folder is not in the library any more/);
		await tv.choose('Back');
		await title('Archive');
		await tv.press('back');
		await title('Everything');
		await tv.press('back');
		await view('home');
		assert.match(await tv.text(), /Libraries\s+Everything\s+1,507 files/);
	});

	// cubic review 5065117981
	await t.test('what comes next in a folder, also if that part of it is still being read', async () => {
		for(let i = 0; i < 1250; i++) write(`Archive/Tunes/${String(i).padStart(4, '0')}${{ 999: ' Limpet.wav', 1240: ' Anemone.wav' }[i] || '.txt'}`, { 999: wav(1), 1240: wav(2) }[i] || '-');
		await publish();
		await tv.service.end();
		await tv.eval(`openLink(${JSON.stringify(link)})`);
		await view('library');
		await tv.eval('(was => { service.inside = async (l, p, q, b) => { if(/from=/.test(q)) await pause(4000); return was.call(service, l, p, q, b); }; })(service.inside)');
		await tv.eval('browse(reading, "folders", "Archive/Tunes"); 0');
		await tv.until('folder.entries.length === 1000', 'the first part is there');
		await tv.eval('pick(folder.entries[999]); 0');
		await tv.until('$("name").textContent === "0999 Limpet.wav"', 'the first one is opened');
		await tv.until('$("name").textContent === "1240 Anemone.wav"', 'the next one begins', 20000);
		await title('Tunes');
		await view('library');
	});

	await t.test('nothing went wrong on the page', async () => {
		assert.deepStrictEqual(tv.errors.filter(e => !/^Failed to load resource/.test(e)), []);
		assert.deepStrictEqual((await tv.eval('notes')).filter(n => /Error/.test(n) && !/Player:/.test(n)), []);
	});
});

test('series, albums, sound, subtitles and other devices on a TV', { skip }, async t => {
	const { tv, paint, server, LOGIN, mock, plays, view, time } = await start(t), { library, dmid, conn } = server, { versions, Keeper, diary } = dmid;
	const cover = async colour => Object.assign(await uploadBytes(await paint(400, 400, colour), library.COVER_LAYOUT, conn), { dn: 'cover.jpg' });
	const vtt = says => Buffer.from(`WEBVTT\n\n00:00.000 --> 00:20.000\n${says}\n`), sounds = fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', 'dmid-two-sounds.mp4'));
	const [film, small, english, german, signs, lost, e1, e2, e3, s1, s2, s3, orange, blue] = await Promise.all([server.upload(sounds, 'film.mp4'), server.upload(sounds, 'film-480p.mp4'),
		server.upload(vtt('Hello <i>reef</i>'), 'en.vtt'), server.upload(vtt('Hallo Riff'), 'de.vtt'), server.upload(vtt('NO SWIMMING'), 'signs.vtt'), server.upload(vtt('?'), 'lost.vtt'),
		...[1, 2, 3].map(n => server.upload(server.FILM, `e${n}.webm`)), ...[3, 4, 3].map((n, i) => server.upload(wav(n), `s${i}.wav`)), cover('#e82'), cover('#28e')]);
	const audio = [{ language: 'en', title: '' }, { language: 'de', title: 'Kommentar' }], text = (language, link, forced = false) => ({ language, title: '', forced, link });
	await versions.postList(new Placer(film, conn), versions.formatList({ stills: null, versions: [{ width: 854, height: 480, bitrate: 60000, link: small, audio }],
		subtitles: [text('en', english), text('de', german), text('de', signs, true), text('fr', lost)], original: { width: 1280, height: 720, bitrate: 90000, duration: 20, audio } }));
	const gone = new dmid.Sealer(lost);
	for(const type of ['d', 'p']) for(let i = 0; i < 6; i++) for(let a = 0; a < 5; a++) mock.articles.delete(gone.messageId(type, i, a));
	const part = (link, title, season, episode) => ({ title, link, cover: orange, duration: 120, details: [], series: 'Reef & Rain', season, episode });
	const track = (link, title, episode, artist, more) => Object.assign({ title, link, cover: null, duration: 4, details: [['Year', '1929']], series: 'Rock pools', episode, artist }, more);
	const files = [part(e3, 'After the rain', 2, 1), { title: 'Two sounds', link: film, cover: null, duration: 20, details: [['Species', 'Cassowary']] }, part(e2, 'High tide', 1, 2), part(e1, 'Low tide', 1, 1),
		track(s2, 'Anemone', 2, 'The Herons with Ibis'), track(s1, 'Limpet', 1, 'The Herons', { cover: blue }), track(s3, 'Urchin', 3, 'The Herons')];
	const publish = async (title, files) => {
		const key = library.createKey();
		await library.postCatalogue(key, library.formatCatalogue({ title, updated: 5, cover: null, details: [], files }), 0, conn);
		return dmid.link.formatLibrary(library.linkOf(key, title));
	};
	const nature = await publish('Nature', files), id = l => dmid.link.id(l), idOf = text => id(dmid.link.parseEither(text));
	const release = (who, version) => ({ title: version, link: film, cover: null, details: [], release: { for: who, version, sha256: '0'.repeat(64) } });
	fs.writeFileSync(path.join(tv.dir, 'service', 'updates.txt'), await publish('DMID', [release('tv', '9.2'), release('android', '10')]));
	const lines = () => tv.eval('[...$("grid").children].map(c => c.innerText.replace(/\\s*\\n\\s*/g, " | ").trim())');

	// What version 1.0 has kept is still there.
	await tv.open();
	await tv.eval(`localStorage.clear(); localStorage.setItem('dmid', JSON.stringify({ key: kept.key, server: ${JSON.stringify({ host: '127.0.0.1', port: mock.port, tls: false, user: LOGIN.user, pass: LOGIN.pass, connections: 4 })}, list: [
		{ id: ${JSON.stringify(id(e2))}, link: ${JSON.stringify(server.text(e2))}, library: false, title: 'High tide', from: ${JSON.stringify(idOf(nature))}, at: 60, length: 120 },
		{ id: ${JSON.stringify(idOf(nature))}, link: ${JSON.stringify(nature)}, library: true, title: 'Nature', about: '7 files' },
		{ id: ${JSON.stringify(id(film))}, link: ${JSON.stringify(server.text(film))}, library: false, title: 'film.mp4', about: '1 MB', at: 0, length: 20 }] })); 0`);
	await tv.open();
	await t.test('what the version before has kept', async () => {
		await view('home');
		assert.match(await tv.text(), /Continue watching\s+High tide\s+1 min left\s+Libraries\s+Nature\s+Links\s+film\.mp4\s+1 MB/);
		assert.deepStrictEqual(await tv.eval('kept.list'), [{ id: id(film), link: server.text(film), title: 'film.mp4', about: '1 MB' }]);
		await tv.until('!$("news").hidden', 'it says that there is a new version', 20000);
		assert.strictEqual(await tv.eval('$("news").innerText'), 'Version 9.2 of this app is there. It is installed from a computer, like this one.');
	});

	await t.test('a series is one card, and its episodes are in their order', async () => {
		await tv.choose('Nature');
		await view('library');
		await tv.until('$("grid").children.length === 1', 'the library is there');
		assert.deepStrictEqual(await lines(), ['3 episodes | Reef & Rain | 2 seasons']);
		await tv.until('document.querySelectorAll("#grid img").length === 1 && [...document.querySelectorAll("#grid img")].every(i => i.naturalWidth)', 'the picture is there');
		await tv.shot('20-overview');
		await tv.choose('Movies');
		assert.deepStrictEqual(await lines(), ['0:20 | Two sounds | Cassowary']);
		await tv.choose('Music');
		assert.deepStrictEqual(await lines(), ['3 tracks | Rock pools | The Herons']);
		await tv.choose('TV');
		await tv.choose('Reef & Rain');
		await tv.until('$("title").textContent === "Reef & Rain"', 'the series is there');
		assert.match(await tv.text(), /^Nature\s+Reef & Rain\s+3 episodes/);
		assert.deepStrictEqual(await lines(), ['Season 1', '2:00 | Low tide | S1 E1', '2:00 | High tide | S1 E2', 'Season 2', '2:00 | After the rain | S2 E1']);
		assert.match(await tv.focus(), /Low tide/, 'the heading is nothing to choose');
		assert.strictEqual(await tv.eval('$("grid").children[2].querySelector(".cover i").style.width'), '50%', 'it shows how far somebody got');
		await tv.shot('21-series');
		await tv.press('back');
		await tv.until('$("title").textContent === "Nature"', 'back to the library');
		assert.match(await tv.focus(), /Reef & Rain/);
		await tv.eval('$("words").value = "tide"; $("words").dispatchEvent(new Event("input")); 0');
		assert.deepStrictEqual((await lines()).map(l => l.split(' | ')[1]), ['High tide', 'Low tide'], 'a search finds the episodes');
		await tv.eval('$("words").value = ""; $("words").dispatchEvent(new Event("input")); 0');
	});

	await t.test('the next episode begins by itself, unless somebody does not want that', async () => {
		await tv.press('back');
		await view('home');
		await tv.choose('High tide');
		await plays(58, 80);
		await tv.until('!$("next").hidden', 'its library is there too, for what comes next');
		await tv.press('next');
		await tv.until('$("name").textContent === "After the rain"', 'the key on the remote goes there');
		await plays(0, 20);
		assert.strictEqual(await tv.eval('$("next").hidden'), true, 'it is the last one');
		await tv.press('back');
		await view('home');
		await tv.choose('High tide');
		await plays(58, 80);
		await tv.until('!$("next").hidden', 'its library is there too');
		await tv.eval('device.video.currentTime = 118.5; 0');
		await tv.until('!$("sheet").hidden', 'the next one is offered', 15000);
		assert.match(await tv.text(), /^Next: S2 E1 · After the rain\s+It begins in \d+ s\.\s+Play now\s+Not now$/);
		await tv.shot('22-next');
		await tv.choose('Not now');
		await view('home');
		assert.match(await tv.text(), /Continue watching\s+After the rain\s+Next\s+Libraries/, 'it is still offered there');
		await tv.choose('Nature');
		await tv.choose('Reef & Rain');
		await tv.until('$("grid").children[2].querySelector(".cover b")', 'what was watched has a tick');
		await tv.choose('Low tide');
		await plays(0, 10);
		await tv.eval('device.video.currentTime = 118.5; 0');
		await tv.until('!$("sheet").hidden', 'the next one is offered', 15000);
		await tv.until('$("name").textContent === "High tide" && $("sheet").hidden', 'and nobody has to do anything', 15000);
		await plays(0, 10);
		await tv.press('back');
		await view('library');
		assert.match(await tv.focus(), /High tide/, 'back to where that is');
	});

	await t.test('another sound track, and subtitles', async () => {
		await tv.press('back', 'back');
		await view('home');
		await tv.choose('film.mp4');
		await plays(1, 20);
		assert.strictEqual(await tv.eval('$("lines").innerText'), '');
		await tv.press('down');
		await tv.choose('Sound and subtitles');
		assert.match(await tv.text(), /^Sound and subtitles\s+Sound: English\s+Subtitles: off$/);
		await tv.choose('Subtitles');
		assert.match(await tv.text(), /^Subtitles\s+Off\s+English\s+German\s+German, only what is foreign\s+French$/);
		await tv.shot('23-subtitles');
		await tv.choose('English');
		await tv.until('$("lines").innerText === "Hello reef"', 'they are there');
		await tv.shot('24-with-subtitles');
		assert.ok(await tv.eval('$("lines").getBoundingClientRect().bottom <= $("bar").getBoundingClientRect().top'), 'above the controls');
		const at = await time();
		await tv.press('down');
		await tv.choose('Sound and subtitles');
		await tv.choose('Sound: English');
		await tv.choose('German, Kommentar');
		await tv.until('/\\/v\\/\\w+(-0)?\\+1\\//.test(device.url)', 'it plays with the other sound');
		await plays(Math.max(0, at - 1), 20);
		await tv.press('playpause'); // that takes a while, and the film is short
		await tv.until('device.video.paused', 'it is paused');
		await tv.press('down');
		await tv.choose('Sound and subtitles');
		await tv.choose('Subtitles: English');
		await tv.choose('French');
		await tv.until('$("state").innerText.includes("These subtitles cannot be read")', 'it says so', 20000);
		assert.strictEqual(await tv.eval('$("lines").innerText'), '');
		await tv.press('down');
		await tv.choose('Sound and subtitles');
		await tv.choose('Subtitles: off');
		await tv.choose('Off');
		// The next film is as somebody wants it, and what is needed to understand the rest is there too.
		await tv.press('back');
		await view('home');
		await tv.choose('film.mp4');
		await tv.until('/\\+1\\//.test(device.url) && $("lines").innerText === "NO SWIMMING"', 'as before');
		assert.ok(!await tv.eval('$("state").innerText.includes("cannot be read")'), 'what was said about the film before is gone');
		await tv.press('back');
		await view('home');
	});

	await t.test('an album, one track after the other', async () => {
		await tv.choose('Nature');
		await tv.choose('Music');
		await tv.choose('Rock pools');
		await tv.until('$("title").textContent === "Rock pools"', 'the album is there');
		assert.match(await tv.text(), /^Nature\s+Rock pools\s+The Herons · 3 tracks · 1929/);
		assert.deepStrictEqual(await lines(), ['1 | Limpet | 0:04', '2 | Anemone | The Herons with Ibis | 0:04', '3 | Urchin | 0:04']);
		await tv.until('$("art").naturalWidth === 400', 'with its picture');
		await tv.shot('25-album');
		await tv.press('ok');
		await tv.until('$("song").innerText.includes("Limpet") && device.video && device.video.currentTime > .3', 'the first one plays');
		await tv.shot('26-song');
		assert.match(await tv.eval('$("song").innerText'), /^Limpet\s+The Herons\s+Rock pools · Track 1$/);
		await tv.until('$("song").innerText.includes("Anemone") && device.video.currentTime > .3', 'then the second one, at once', 8000);
		assert.strictEqual(await tv.eval('$("song").querySelector("img").naturalWidth'), 400, 'with the picture of the album');
		await tv.press('previous');
		await tv.until('$("song").innerText.includes("Limpet") && device.video.currentTime > .3', 'and back');
		await tv.press('next');
		await tv.until('$("song").innerText.includes("Anemone")', 'the key on the remote');
		await tv.until('$("song").innerText.includes("Urchin")', 'the last one', 8000);
		await view('library');
		assert.match(await tv.focus(), /Urchin/);
		await tv.press('back', 'back');
		await view('home');
		assert.doesNotMatch(await tv.text(), /Limpet|Anemone|Urchin/, 'nobody goes on in the middle of a song');
	});

	await t.test('with other devices', { timeout: 240000 }, async () => {
		const other = new Keeper({ conn: () => conn, quiet: 20, apart: 20 });
		t.after(() => other.close());
		other.connect(diary.newLink(['alt.binaries.test']));
		other.watched({ link: e1, title: 'Low tide', from: idOf(nature), cover: orange }, 70, 120, true);
		const { entries: [ahead] } = other.diary.toJSON();
		ahead.time += 60;
		other.diary.adopt({ entries: [ahead] });
		await other.sync();
		await tv.choose('Your devices');
		await view('enter');
		await tv.press('ok');
		await tv.type(other.diary.invitation());
		await tv.press('ok');
		await tv.until('!$("sheet").hidden', 'it asks');
		assert.match(await tv.text(), /^Connect this TV with your other devices\?/);
		await tv.choose('Connect');
		await view('home');
		assert.match(await tv.text(), /Continue watching\s+Low tide\s+Less than a minute left/);
		await tv.until('[...document.querySelectorAll(".card")].find(c => c.innerText.includes("Low tide")).querySelector("img")', 'with its picture');
		await tv.shot('27-devices');
		await tv.choose('Low tide');
		await plays(68, 100);
		await tv.press('back');
		await view('home');
		for(let n = 0; !(other.diary.get(id(e2)) && other.diary.get(id(e2)).done === undefined) && n < 100; n++) {
			await other.sync();
			await sleep(200);
		}
		assert.strictEqual(other.diary.get(idOf(nature)).title, 'Nature', 'the other device knows what the TV knew');

		// Sent from another device, while the first page is open: nobody has to do anything here.
		const rows = () => tv.eval('[...$("rows").children].map(r => [r.querySelector("h2").innerText, ...[...r.querySelectorAll(".card")].map(c => c.entry.title)])');
		await other.send({ link: e3, title: 'After the rain', from: idOf(nature) });
		await other.send({ link: Object.assign({}, s1, { dn: 'Limpet.wav' }), title: 'Limpet' });
		await other.send({ link: dmid.link.parseEither(nature), title: 'Nature' });
		await other.send({ link: film, title: 'Two sounds' });
		const before = await tv.focus();
		await tv.until('$("rows").innerText.includes("Sent to this TV")', 'it shows up by itself', 90000);
		const [first, ...rest] = await rows();
		assert.deepStrictEqual([first[0], ...first.slice(1).sort()], ['Sent to this TV', 'After the rain', 'Limpet', 'Nature', 'Two sounds']);
		assert.doesNotMatch(JSON.stringify(rest), /After the rain|Limpet|Nature|Two sounds|film\.mp4/, 'not twice');
		assert.strictEqual(await tv.focus(), before, 'whoever is about to choose something else can do so');
		await tv.shot('28-sent');
		// cubic review 5120623626: a card that is not up to date leaves nothing behind.
		// cubic review 5120769277: neither one that nobody knows, nor one that was opened in the meantime.
		const stale = await tv.eval(`(async () => {
			const diary = () => localStorage.getItem("dmid diary"), known = seen.order().find(id => !seen.get(id).sent), before = diary();
			for(const id of ["0123456789abcdef", known]) await seen.arrived(id);
			return [!!known, diary() === before];
		})()`);
		assert.deepStrictEqual(stale, [true, true]);
		await tv.choose('After the rain');
		await plays(0, 60);
		await tv.press('back');
		await view('home');
		assert.doesNotMatch(JSON.stringify((await rows())[0]), /After the rain/, 'it was opened');
		await tv.choose('Limpet');
		await tv.until('showing("watch")', 'the song is on');
		await tv.until('kept.list.some(e => e.title === "Limpet")', 'it stays among the links');
		await tv.press('back');
		await view('home');
		await tv.choose('Nature');
		await view('library');
		await tv.press('back');
		await view('home');
		assert.deepStrictEqual((await rows()).filter(r => /^(Sent|Libraries)/.test(r[0])), [['Sent to this TV', 'Two sounds'], ['Libraries', 'Nature']]);
		for(let n = 0; (other.diary.get(idOf(nature)) || {}).sent && n < 100; n++) {
			await other.sync();
			await sleep(200);
		}
		assert.ok(!other.diary.get(idOf(nature)).sent && other.diary.get(id(film)).sent, 'the other device hears what was opened');
		await tv.choose('Your devices');
		assert.match(await tv.text(), /^Your devices\s+This TV shares what was watched/);
		await tv.choose('Disconnect this TV');
		await tv.until('!seen.connected', 'it keeps to itself');
	});

	await t.test('nothing went wrong on the page', async () => {
		assert.deepStrictEqual(await tv.eval('device.wrong'), []);
		assert.deepStrictEqual(tv.errors.filter(e => !/^Failed to load resource/.test(e)), []);
		assert.deepStrictEqual((await tv.eval('notes')).filter(n => /Error/.test(n) && !/Player:/.test(n)), []);
	});
});
