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
const { setTimeout: sleep } = require('timers/promises');
const browser = require('../../test/support/browser');
const { Tv, CHROME } = require('./support/tv');
const { build } = require('./support/server');
const { uploadBytes } = require('../../lib/dmid/poster');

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
	const { tv, phone, server, mock, LOGIN, scan, enter, send, time, plays, view } = await start(t);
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
		assert.match(await tv.text(), /Continue watching\s+Low tide\.webm\s+1:\d\d left/);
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
		await tv.until('[...document.querySelectorAll("#grid img")].filter(i => i.naturalWidth === 640).length >= 12', 'those on the screen have their pictures');
		await tv.shot('10-library');
		assert.match(await tv.focus(), /^2:00\s+Dive 0\s+Ribbon Reef · 0 m$/);
		await tv.press('downx16');
		assert.ok(await cards() > 60, 'more are there before the end is reached');
		await sleep(1000);
		const pictures = await tv.eval('document.querySelectorAll("#grid img").length');
		assert.ok(pictures > 8 && pictures < 45, `${pictures} pictures are kept`);
		assert.strictEqual(await tv.eval('document.activeElement.querySelector("img") !== null'), true);
		assert.ok(await tv.eval('(r => r.top >= 200 && r.bottom <= 1080)(document.activeElement.getBoundingClientRect())'), 'the remote can be seen');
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
		assert.match(await tv.text(), /Nothing in this library fits “low isles 29 whale shark”/);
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
		assert.match(await tv.text(), /Continue watching\s+Dive 0\s+1:\d\d left\s+Libraries\s+Reef 2026\s+300 files/);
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
		await tv.until('$("title").textContent === "Reef 2027" && $("grid").children.length === 5', 'the new list is there');
		assert.match(await tv.focus(), /A table/);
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
		await tv.until('$("grid").children.length === 5', 'it is there after all');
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
