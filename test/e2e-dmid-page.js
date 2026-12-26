"use strict";

// How the page looks and behaves: that text can be read whatever the footage
// looks like, that everything fits on small screens, and what the controls and
// keys do. Which version plays when is in test/e2e-dmid-small.js.
// Run: node test/e2e-dmid-page.js
//
// Needs Chrome or Chromium (CHROME_PATH to choose one). Without it only the
// first test runs, unless DMID_REQUIRE_BROWSER=1.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dmid = require('../lib/dmid');
const page = require('../lib/dmid/page');
const { uploadBytes, Placer } = require('../lib/dmid/poster');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');
const looks = require('./support/looks');

const { library, versions } = dmid;
// 20 seconds at 15 frames a second, with another colour every 2 seconds.
const VIDEO = fs.readFileSync(path.join(__dirname, 'fixtures', 'dmid-colours.mp4'));
const FRAME = 1 / 15;
const chrome = browser.find();
if(process.env.DMID_REQUIRE_BROWSER) assert.ok(chrome, 'Chrome or Chromium has to be installed');

test('the page is put together from its parts', async () => {
	const extra = { tabs: '<nav id="more-tabs"></nav>', sections: '<section id="more"></section>', style: '#more { top: 0; }', script: 'window.more = "$&";' };
	const html = await page.build('N0NCE', extra);
	assert.ok(!/<!--|__[A-Z]+__/.test(html), 'every part is in its place');
	for(const part of Object.values(extra)) assert.ok(html.includes(part), part);
	assert.ok(html.indexOf(extra.script) > html.lastIndexOf('refresh();'), 'what is added can use everything else');
	const tags = html.match(/<(script|style)\b[^>]*>/g);
	assert.ok(tags.length >= 5);
	for(const tag of tags) assert.match(tag, / nonce="N0NCE"/);
	// The rules that the page is served with would ignore these without a word.
	assert.doesNotMatch(html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, ''), /\s(style|on\w+)=/i);
	assert.ok(!/<!--|__[A-Z]+__|undefined/.test((await page.build('N')).replace(/<script[\s\S]*<\/script>/, '')), 'nothing has to be added');
});

// Once, a test asked for something that never came, and waited for it for ever.
test('a browser that does not answer ends the test, and says why', { skip: chrome ? false : 'no Chrome or Chromium found' }, async () => {
	const b = await browser.Browser.launch(chrome);
	try {
		await b.open('about:blank');
		b.patience = 1000;
		await assert.rejects(b.eval('while(true);'), /^Error: the browser has not answered for 1 seconds: Runtime.evaluate .*while\(true\)[^]*: browser \([^]*renderer \(/);
		b.patience = 30000;
		const waits = assert.rejects(b.eval('1'), /^Error: the browser is gone/);
		b.proc.kill('SIGKILL');
		await waits;
		await assert.rejects(b.eval('1'), /^Error: the browser is gone/);
	} finally { await b.close(); }
});

// 4 seconds of a low tone.
function wav() {
	const rate = 8000, data = Buffer.alloc(44 + rate * 4 * 2);
	data.write('RIFF', 0, 'latin1');
	data.writeUInt32LE(data.length - 8, 4);
	data.write('WAVEfmt ', 8, 'latin1');
	for(const [v, at, n] of [[16, 16, 4], [1, 20, 2], [1, 22, 2], [rate, 24, 4], [rate * 2, 28, 4], [2, 32, 2], [16, 34, 2]]) data.writeUIntLE(v, at, n);
	data.write('data', 36, 'latin1');
	data.writeUInt32LE(data.length - 44, 40);
	for(let i = 0; i < rate * 4; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / rate * 2 * Math.PI * 220)), 44 + i * 2);
	return data;
}

test('the page in a browser', { skip: chrome ? false : 'no Chrome or Chromium found' }, async t => {
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const server = new dmid.StreamServer([pool]), b = await browser.Browser.launch(chrome);
	t.after(async () => {
		await b.close();
		server.close();
		pool.close();
		await mock.stop();
	});
	const run = expression => b.eval(expression);

	// A video with a small version and stills, a sound, something else, and a
	// library with all of them.
	const upload = async (data, name) => Object.assign(await uploadBytes(data, { cs: 16384, gs: 6, gp: 3 }, conn), { dn: name });
	await b.open('about:blank');
	const paint = async (width, height, colour) => Buffer.from((await run(`(() => {
		const c = document.createElement('canvas'), x = c.getContext('2d');
		c.width = ${width}; c.height = ${height};
		x.fillStyle = '${colour}';
		x.fillRect(0, 0, c.width, c.height);
		return c.toDataURL('image/jpeg');
	})()`)).split(',')[1], 'base64');
	const pictures = [];
	for(let i = 0; i < 10; i++) pictures.push(await paint(240, 135, `hsl(${i * 36} 90% 50%)`));
	const [video, small, stills, sound, other] = await Promise.all([[VIDEO, 'reef.mp4'], [VIDEO, 'reef-480p.mp4'], [Buffer.concat(pictures), 'stills'], [wav(), 'whale.wav'], [Buffer.from('a,b\n'), 'notes.csv']]
		.map(([data, name]) => upload(data, name)));
	await versions.postList(new Placer(video, conn), versions.formatList({
		versions: [{ width: 854, height: 480, bitrate: 60000, link: small }],
		stills: { every: 2, width: 240, height: 135, at: pictures.reduce((at, p) => at.concat(at.at(-1) + p.length), [0]), link: stills },
		original: { width: 1280, height: 720, bitrate: 90000, duration: 20 }
	}));
	const cover = Object.assign(await uploadBytes(await paint(640, 360, '#2a7'), library.COVER_LAYOUT, conn), { dn: 'cover.jpg' });
	const files = [[video, 'Low tide'], [sound, 'A very long title that goes on and on, about one whale and what it had to say to another in the evening'], [other, 'Notes']]
		.map(([link, title], i) => ({ title, link, cover: i ? null : cover, details: [['Site', 'Low Isles'], ['Weather', 'fine '.repeat(60)]], duration: i ? 0 : 20 }));
	const key = library.createKey();
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Reef 2026', updated: 5, cover: null, details: [['Owner', 'Unit 3']], files }), 0, conn);

	const shelf = server.open(dmid.link.formatLibrary(library.linkOf(key, 'Reef 2026'))), item = server.open(dmid.link.format(video));
	await server.listen(0);
	const go = async (hash, until, what) => {
		await run(`location.hash = '${hash}'; 0`);
		await b.until(until, what);
	};
	const text = id => run(`document.getElementById('${id}').textContent`);
	// The picture of the backdrop that can be seen.
	const behind = '(([under, over]) => { const c = over.classList.contains("shown") ? over : under; return [...c.getContext("2d").getImageData(0, 0, c.width, c.height).data.filter((v, i) => i % 401 === 0)]; })(document.querySelectorAll("#backdrop canvas"))';

	await b.open(server.pageUrl());
	await b.look(1280, 800);

	await t.test('the start page shows what is open, with pictures', async () => {
		const loaded = '[...document.querySelectorAll("#known img, #list img")].filter(i => i.naturalWidth).length === 2';
		await b.until(loaded, 'both tiles have a picture');
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#known li, #list li")].map(l => [l.querySelector("strong").textContent, l.querySelector("small").textContent, l.querySelector("img").naturalWidth])'),
			[['Reef 2026', 'Library', 640], ['reef.mp4', '193 kB', 240]]);
		assert.strictEqual(await run('getComputedStyle(document.getElementById("welcome")).display'), 'block');
	});

	await t.test('a link or a .dmid file can be dropped on the page', async () => {
		const drop = what => run(`(() => {
			const dataTransfer = new DataTransfer();
			${what};
			document.querySelector('main').dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
		})()`);
		await drop('dataTransfer.items.add(new File([new Uint8Array(20000)], "reef.mp4"))');
		await b.until('!document.getElementById("error").hidden', 'it says that this is not a link');
		assert.match(await text('error'), /not a \.dmid file/);
		await drop(`dataTransfer.items.add(new File([${JSON.stringify(dmid.link.format(sound) + '\n')}], 'whale.wav.dmid'))`);
		await b.until('document.getElementById("name").textContent === "whale.wav"', 'the file is open');
		assert.strictEqual(await run('document.getElementById("error").hidden'), true);
		await drop(`dataTransfer.setData('text/plain', ${JSON.stringify(dmid.link.format(other))})`);
		await b.until('document.getElementById("name").textContent === "notes.csv"', 'the other file is open');
		assert.strictEqual(await text('hinttitle'), 'Open in another program');
		// The way it really goes, for someone who lets go right after crossing from one thing to another.
		const data = { items: [{ mimeType: 'text/plain', data: dmid.link.format(sound) }], dragOperationsMask: 1 };
		for(const [type, over] of [['dragEnter', 'name'], ['drop', 'hinttitle']]) {
			const at = await run(`(r => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }))(document.getElementById('${over}').getBoundingClientRect())`);
			await b.send('Input.dispatchDragEvent', Object.assign({ type, data }, at));
		}
		await b.until('document.getElementById("name").textContent === "whale.wav"', 'the sound is open again');
	});

	const video480 = 'typeof view !== "undefined" && view && view.el && view.item.name === "reef.mp4" && view.el.currentTime > 0.2';
	await t.test('buttons and keys', async () => {
		await go(item.id, video480, 'the video plays');
		await run(`window.v = view.el; 0`);
		const at = () => run('v.currentTime'), paused = () => run('v.paused');
		const near = async (time, what) => {
			await b.until('!v.seeking', 'it is there');
			const now = await at();
			assert.ok(Math.abs(now - time) < 0.6, `${what}: at ${now}, not ${time}`);
		};
		await b.press(' ');
		assert.strictEqual(await paused(), true);
		await b.until('document.getElementById("play").getAttribute("aria-label") === "Play"', 'the button says what it does now');
		await b.press('5');
		await near(10, 'half way');
		await b.press('l');
		await near(20, 'forward');
		await b.press('j');
		await near(10, 'back');
		await b.press('ArrowLeft');
		await near(5, 'a little back');
		assert.strictEqual(await text('say'), '−5 s');
		await b.point('#on10', .5, .5, true);
		await near(15, 'forward by button');
		await b.point('#play', .5, .5, true);
		assert.strictEqual(await paused(), false);
		await b.press('k');
		assert.strictEqual(await paused(), true);
		await b.press('m');
		assert.strictEqual(await run('v.muted'), true);
		await b.press('m');
		assert.strictEqual(await run('v.muted'), false);
		// The arrows up and down scroll the page, unless the video has the focus.
		await run('document.activeElement.blur()');
		await b.press('ArrowDown');
		assert.strictEqual(await run('v.volume'), 1);
		await run('document.getElementById("play").focus()');
		await b.press('ArrowDown');
		assert.ok(Math.abs(await run('v.volume') - 0.95) < 0.001);
		await run('document.activeElement.blur()');

		// One picture on, and one back.
		const shown = 'new Promise(r => v.requestVideoFrameCallback((_, m) => r(m.mediaTime)))';
		await run('v.play()');
		await b.until('v.currentTime > 15.6', 'it plays a little');
		await run('v.pause()');
		// Twice, because the first answer can be about a picture from while it still played.
		const here = () => run(`(() => { const p = ${shown}; v.currentTime += 0.001; return p; })()`);
		await here();
		const first = await here();
		const next = async key => {
			await run(`window.seen = ${shown}; 0`);
			await b.press(key);
			return run('seen');
		};
		assert.ok(Math.abs(await next('.') - first - FRAME) < 0.005, 'the next picture');
		assert.ok(Math.abs(await next('.') - first - 2 * FRAME) < 0.005, 'the one after it');
		assert.ok(Math.abs(await next(',') - first - FRAME) < 0.005, 'and back');

		// In the field for links, letters are only letters.
		await run('document.getElementById("link").focus()');
		const before = await at();
		for(const k of ['m', '5', ' ', 'l']) await b.press(k);
		assert.deepStrictEqual([await run('document.getElementById("link").value'), await run('v.muted'), await at()], ['m5 l', false, before]);
		await run('document.getElementById("link").value = ""; document.activeElement.blur()');
	});

	await t.test('the line: drag to seek, and a still picture of the place', async () => {
		await b.point('#seek', .75);
		await b.until('document.getElementById("peek").classList.contains("shown") && document.querySelector("#peek img").naturalWidth === 240', 'the picture is there');
		assert.strictEqual(await text('peek'), '0:15');
		assert.match(await run('document.querySelector("#peek img").src'), /\/7$/); // every 2 s
		await b.point('#seek', .25, .5, true);
		await b.until('!v.seeking && Math.abs(v.currentTime - 5) < 0.3', 'it is there');
		assert.match(await text('time'), /^0:0[45] \/ 0:20$/);
		assert.ok(await run('document.querySelectorAll("#loaded i").length') > 0, 'what is loaded is marked');
	});

	await t.test('the speed stays when another version is chosen, and so does the place', async () => {
		const pick = label => run(`(() => {
			const s = document.getElementById('choice');
			s.value = [...s.options].find(o => o.textContent.startsWith('${label}')).value;
			s.dispatchEvent(new Event('change'));
		})()`);
		// What the closed menu says, in browsers that let pages style it.
		const says = '(e => e.offsetHeight > 10 && e.offsetWidth > 20 ? e.textContent : "not to be seen")(document.querySelector("#choice > button"))';
		if(await run('CSS.supports("appearance: base-select")')) assert.strictEqual(await run(says), 'Auto');
		await pick('480p');
		if(await run('CSS.supports("appearance: base-select")')) assert.match(await run(says), /^480p, /);
		await b.press('>');
		await b.press('>');
		assert.strictEqual(await run('v.playbackRate'), 2);
		await b.until('document.getElementById("pace").value === "2"', 'the menu shows it');
		await run('v.currentTime = 6; v.pause()');
		await b.until('!v.seeking', 'it is there');
		await pick('Original (720p)');
		await b.until('v.readyState >= 2 && !v.seeking && view.source.label !== "480p"', 'the original is there');
		assert.deepStrictEqual([await run('v.playbackRate'), await run('v.paused')], [2, true]);
		assert.ok(Math.abs(await run('v.currentTime') - 6) < 0.3);
		await b.press('<');
		await b.press('<');
		assert.strictEqual(await run('v.playbackRate'), 1);
	});

	await t.test('the controls go away while it plays, and come back', async () => {
		const idle = 'document.getElementById("stage").classList.contains("idle")';
		await b.point('#screen', .5, .3);
		await run('v.currentTime = 0; v.play()');
		await b.until(idle, 'they are gone', 8000);
		await b.point('#screen', .4, .3);
		assert.strictEqual(await run(idle), false);
		await run('v.pause()');
		await new Promise(r => setTimeout(r, 3000));
		assert.strictEqual(await run(idle), false, 'they stay while it is paused');
	});

	await t.test('sound: the controls stand alone', async () => {
		await go(shelf.id + '/' + dmid.link.id(sound), 'view && view.el && view.el.tagName === "AUDIO" && view.el.duration > 0', 'the sound is there');
		const { height, big, full } = await run(`({ height: document.getElementById('stage').offsetHeight,
			big: getComputedStyle(document.getElementById('bigplay')).display, full: document.getElementById('full').hidden })`);
		assert.ok(height > 40 && height < 110, `it is ${height} high`);
		assert.deepStrictEqual([big, full], ['none', true]);
		assert.strictEqual(await run('document.getElementById("bar").getAttribute("aria-label")'), 'Player', 'not only for videos');
		// It has no picture, so what was behind the video before must not stay. Review 6486539188.
		assert.deepStrictEqual(await run(`(() => { const now = ${behind}; backdrop.plain(); return now; })()`), await run(behind));
		// How long a picture of the video before was on screen says nothing about a sound.
		await run('view.el.pause(); view.el.currentTime = 2; 0');
		await b.until('!view.el.seeking', 'it is there');
		await b.press('.');
		assert.ok(Math.abs(await run('view.el.currentTime') - 2.04) < 0.001, 'one step on');
	});

	// Review 6486539188, as the ones after it.
	await t.test('the place on the line follows again after the browser took the finger away', async () => {
		await go(item.id, video480, 'the video plays');
		await run('window.v = view.el; v.pause(); v.currentTime = 4; 0');
		await b.until('!v.seeking && document.getElementById("seek").value === "4"', 'it is there');
		await run(`(() => {
			const s = document.getElementById('seek');
			s.value = 12;
			s.dispatchEvent(new Event('input', { bubbles: true }));
		})()`);
		assert.match(await text('time'), /^0:12 /);
		await run('document.getElementById("seek").dispatchEvent(new PointerEvent("pointercancel")); 0');
		assert.match(await text('time'), /^0:04 /);
		assert.strictEqual(await run('v.currentTime'), 4, 'the video did not go there');
		await run('v.currentTime = 7; 0');
		await b.until('document.getElementById("time").textContent.startsWith("0:07 ")', 'the time goes along again');
	});

	await t.test('nothing moves when the still pictures come, and they do not get in the way of the video', async () => {
		await go(item.id, video480, 'the video plays');
		const top = 'Math.round(document.getElementById("save").getBoundingClientRect().top)';
		// All in one step, before anything has loaded.
		const [before, frames, asked] = await run(`(() => {
			show(view.item);
			const all = [...document.querySelectorAll('#strip img')];
			return [${top}, all.length, all.filter(i => i.src).length];
		})()`);
		assert.deepStrictEqual([frames, asked], [10, 0]);
		await b.until('document.querySelector("#strip img").naturalWidth === 240', 'the pictures come');
		const after = await run(top);
		assert.ok(Math.abs(after - before) <= 2, `the button to download was at ${before}, and is at ${after} now`);
		await run('window.v = view.el; 0');
	});

	await t.test('another version keeps a pause, also when it comes before the first has loaded', async () => {
		const other = '(s => { load(s[0] === view.source ? s[1] : s[0], view.at); })(sources(view.item))';
		// All in one step: a moment later the first one may well have loaded.
		assert.strictEqual(await run(`(() => { choice = 'original'; v.pause(); ${other}; const { readyState } = v; ${other}; return readyState; })()`), 0, 'it has not loaded yet');
		await b.until('v.readyState >= 3 && !v.seeking', 'the second is there');
		assert.strictEqual(await run('v.paused'), true);
		await run(`v.play(); ${other}; ${other}; 0`);
		await b.until('v.readyState >= 3 && !v.paused', 'it goes on');
		// What has only just been opened still starts by itself.
		await run(`player(view.item); window.v = view.el; ${other}; 0`);
		await b.until('v.readyState >= 3 && !v.paused', 'it starts');
	});

	await t.test('an error counts for the version that had it, not for the one chosen after it', async () => {
		const r = await run(`(async () => {
			const ask = window.fetch;
			let answer;
			window.fetch = (...a) => String(a[0]).includes('api/state') ? new Promise(r => { answer = r; }).then(() => ask(...a)) : ask(...a);
			const all = sources(view.item);
			load(all[0]);
			view.played.clear();
			const over = failed();
			load(all[1]);
			answer();
			await over;
			window.fetch = ask;
			return { chosen: view.source === all[1], unplayable: view.unplayable.size, error: document.getElementById('error').textContent };
		})()`);
		assert.deepStrictEqual(r, { chosen: true, unplayable: 0, error: '' });
	});

	const { port } = mock, { maxConnectFailures, maxFirstFailures } = pool;
	const network = there => b.send('Network.emulateNetworkConditions', { offline: !there, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
	// For a test in which the news server cannot be reached. However it ends, the others find everything as it was.
	const outages = t => {
		pool.maxConnectFailures = pool.maxFirstFailures = 1;
		t.after(async () => {
			Object.assign(pool, { maxConnectFailures, maxFirstFailures });
			await network(true);
			if(!mock.server.listening) await mock.start(port);
			server.retry(); // review 6497574600
		});
	};
	await t.test('a film goes on after an outage, with "Try again" or by itself when there is a network again', async t => {
		const error = '(e => e.hidden ? "" : e.textContent)(document.getElementById("error"))';
		outages(t);
		for(const [name, again] of [
			['tide.mp4', () => run('document.querySelector("#again button").click()')],
			['ebb.mp4', async () => { await network(false); await network(true); }]
		]) {
			// Nothing of it has been read yet.
			const film = server.open(dmid.link.format(await upload(Buffer.concat([VIDEO, Buffer.alloc(8)]), name)));
			await server.lookup(film);
			await mock.stop();
			await go(film.id, `/^Could not read from the news server: /.test(${error})`, 'it says what is wrong');
			await mock.start(port);
			await again();
			await b.until(`${error} === "" && view.item.name === "${name}" && view.el.currentTime > 0.2`, `${name} plays`);
		}

		// The network can be there again before the page has found out why the film stopped. Then there is no reason to say so.
		const film = server.open(dmid.link.format(await upload(Buffer.concat([VIDEO, Buffer.alloc(8)]), 'slack.mp4')));
		await server.lookup(film);
		await mock.stop();
		await run(`(() => {
			const ask = window.fetch, open = new Promise(r => { window.letGo = r; });
			document.addEventListener('error', () => {
				window.held = true;
				window.fetch = (...a) => open.then(() => { window.fetch = ask; return ask(...a); });
			}, { capture: true, once: true });
			window.errors = [];
			new MutationObserver(() => errors.push(document.getElementById('error').textContent)).observe(document.getElementById('error'), { childList: true });
		})()`);
		await go(film.id, 'window.held', 'the film has stopped');
		await network(false);
		await network(true);
		await mock.start(port);
		await run('letGo(); 0');
		await b.until('view.item.name === "slack.mp4" && view.el.currentTime > 0.2', 'slack.mp4 plays');
		assert.deepStrictEqual(await run('errors.filter(Boolean)'), []);
		await go(item.id, video480, 'the other one plays again');
		await run('window.v = view.el; 0');
	});

	// Review 6497574600
	await t.test('pictures that could not be had come after an outage', async t => {
		outages(t);
		const film = await upload(Buffer.concat([VIDEO, Buffer.alloc(16)]), 'lagoon.mp4'), all = [];
		for(let i = 0; i < 10; i++) all.push(await paint(240, 135, `hsl(${i * 36} 40% 50%)`));
		await versions.postList(new Placer(film, conn), versions.formatList({
			versions: [], original: { width: 1280, height: 720, bitrate: 90000, duration: 20 },
			stills: { every: 2, width: 240, height: 135, at: all.reduce((at, p) => at.concat(at.at(-1) + p.length), [0]), link: await upload(Buffer.concat(all), 'more stills') }
		}));
		const picture = async (colour, name) => Object.assign(await uploadBytes(await paint(320, 180, colour), library.COVER_LAYOUT, conn), { dn: name });
		const missing = what => `(all => all.length && all.every(i => !i.checkVisibility()))([...document.querySelectorAll('${what}')])`;
		const there = (what, width) => `(all => all.length && all.every(i => i.checkVisibility() && i.naturalWidth === ${width}))([...document.querySelectorAll('${what}')])`;
		// Whether green is the strongest in the corner of the backdrop. In that of the films it is not.
		const green = `(([r, g, b]) => g > r && g > b)(${behind.replace('i % 401 === 0', 'i < 4')})`;
		const reconnected = async () => { await network(false); await network(true); };

		// The list of a library is still known, its covers are not.
		const covers = '#librarycover, #cards img', named = title => `document.getElementById("librarytitle").textContent === "${title}"`;
		const comesBack = async id => {
			await go('', '!document.getElementById("cards").checkVisibility()', 'the start page is shown');
			await run(`location.hash = '${id}'; 0`);
		};
		for(const [title, again] of [['Lagoon', reconnected], ['Bommie', comesBack]]) {
			await go(item.id, video480, 'a film gives the backdrop its colours');
			const key = library.createKey();
			await library.postCatalogue(key, library.formatCatalogue({ title, updated: 5, cover: await picture('#2d2', 'all.jpg'), details: [],
				files: [{ title: 'Drop-off', link: film, cover: await picture('#22e', 'one.jpg'), details: [], duration: 20 }] }), 0, conn);
			const shelf = server.open(dmid.link.formatLibrary(library.linkOf(key, title)));
			await server.readLibrary(shelf);
			await mock.stop(); // at once, or the list of links would show the cover
			await go(shelf.id, `${named(title)} && ${missing(covers)}`, 'the library is shown without covers');
			assert.strictEqual(await run(green), false);
			await mock.start(port);
			await again(shelf.id);
			await b.until(`${there(covers, 320)} && ${green}`, `the covers of ${title} come, and with them the colours`);
		}

		// The film has been read before, its still pictures have not.
		const opened = server.open(dmid.link.format(film)), still = '#strip button:first-child img';
		await server.lookup(opened);
		assert.strictEqual((await (await fetch(server.origin + server.mediaPath(opened))).arrayBuffer()).byteLength, film.xl);
		await mock.stop();
		await go(opened.id, `view && view.item.name === "lagoon.mp4" && view.el.currentTime > 0.2 && ${missing(still)}`, 'the film plays, without the still pictures');
		await mock.start(port);
		await reconnected();
		await b.until(there(still, 240), 'the still pictures come');
		await go(item.id, video480, 'the other one plays again');
		await run('window.v = view.el; 0');
	});
	// Review 6496383331
	assert.deepStrictEqual([pool.maxConnectFailures, pool.maxFirstFailures, pool.downUntil], [maxConnectFailures, maxFirstFailures, 0], 'it still takes several failures to be an outage');

	await t.test('the backdrop is that of what is on show', async () => {
		// Which of red, green and blue is the strongest in it.
		const r = await run(`(async () => {
			const c = document.createElement('canvas'), x = c.getContext('2d');
			c.width = 160; c.height = 90;
			const paint = colour => { x.fillStyle = colour; x.fillRect(0, 0, 160, 90); return c; };
			const strongest = () => {
				const [under, over] = document.querySelectorAll('#backdrop canvas'), seen = over.classList.contains('shown') ? over : under;
				const p = [...seen.getContext('2d').getImageData(80, 45, 1, 1).data].slice(0, 3);
				return ['red', 'green', 'blue'][p.indexOf(Math.max(...p))];
			};
			const all = {};
			// The cover of a video comes later than the first frame of the video.
			const late = paint('#00f').toDataURL();
			backdrop.picture(late);
			backdrop.take(paint('#f00'), 160, 90);
			await new Promise(r => { const i = new Image(); i.onload = r; i.src = late; });
			await new Promise(r => setTimeout(r, 100));
			all.video = strongest();
			// A picture that has loaded when something else is open already.
			player(Object.assign({}, view.item, { id: 'picture', type: 'image/jpeg', path: late, versions: [], stills: null }));
			const old = view.el;
			player(current);
			backdrop.take(paint('#f00'), 160, 90);
			await old.decode();
			old.dispatchEvent(new Event('load'));
			all.picture = strongest();
			return all;
		})()`);
		assert.deepStrictEqual(r, { video: 'red', picture: 'red' });
	});

	await t.test('sizes, and what a button says about copying', async () => {
		assert.deepStrictEqual(await run('[0, 999, 1000, 9940, 9960, 999499, 999500, 999999, 1e6, 12.3e9, 5e15].map(size)'),
			['0 bytes', '999 bytes', '1.0 kB', '9.9 kB', '10 kB', '999 kB', '1.0 MB', '1.0 MB', '1.0 MB', '12 GB', '5000 TB']);
		// Over the network the browser only allows the old way, which can fail.
		const said = works => run(`(async () => {
			const write = navigator.clipboard.writeText, old = document.execCommand, b = document.getElementById('copy');
			navigator.clipboard.writeText = () => Promise.reject(new Error('not here'));
			document.execCommand = () => ${works};
			await copy(b, 'text');
			navigator.clipboard.writeText = write;
			document.execCommand = old;
			const text = b.textContent;
			b.querySelector('span').textContent = 'Copy address';
			return text;
		})()`);
		assert.strictEqual(await said(true), 'Copied');
		assert.strictEqual(await said(false), 'Could not copy');
	});

	await t.test('everything fits, also on small screens', async () => {
		const scenes = [
			['', '!document.getElementById("recent").hidden && document.body.dataset.scene === "home"'],
			[shelf.id, 'document.querySelectorAll("#sections a").length === 3 && document.querySelectorAll("#cards li").length === 1'],
			[shelf.id + '/' + item.id, 'view && view.el && view.el.videoWidth && !document.getElementById("back").hidden'],
			[shelf.id + '/' + dmid.link.id(sound), 'view && view.el && view.el.tagName === "AUDIO"'],
			[shelf.id + '/' + dmid.link.id(other), 'document.getElementById("name").textContent === "Notes"']
		];
		for(const [hash, ready] of scenes) {
			await go(hash, ready, `#${hash} is there`);
			for(const [width, height] of [[320, 568], [390, 844], [844, 390], [1024, 700], [1920, 1080]]) {
				await b.look(width, height);
				assert.deepStrictEqual(await run(looks.outside), { more: 0, parts: [] }, `#${hash} at ${width}x${height}`);
				// Where the page ends above the end of the window, pieces of what was there before can come back when it grows.
				// "nothing of the player stays behind in a list that grows" in desktop/test/app.js shows that.
				const [page, end] = await run('[document.body.getBoundingClientRect().bottom + scrollY, Math.max(innerHeight, document.querySelector("main").getBoundingClientRect().bottom + scrollY)]');
				assert.ok(Math.abs(page - end) < 1, `#${hash} at ${width}x${height}: the page ends at ${page}, not at ${end}`);
			}
			// Every system has another font, and some are much wider than the one here.
			await run(looks.widen);
			for(const [width, height] of [[320, 568], [390, 844]]) {
				await b.look(width, height);
				assert.deepStrictEqual(await run(looks.outside), { more: 0, parts: [] }, `#${hash} at ${width}x${height} with wide text`);
			}
			await run(looks.unwiden);
		}
		// The browser on a phone hides its address bar after a while, and the window is higher then. A page that is too short
		// to scroll has to follow. Review 6499323414.
		await b.look(430, 1100);
		assert.strictEqual(await run('document.body.offsetHeight'), 1100);
		await b.send('Emulation.setSmallViewportHeightDifferenceOverride', { difference: 56 });
		assert.strictEqual(await run('document.body.offsetHeight'), 1156);
		await b.send('Emulation.setSmallViewportHeightDifferenceOverride', { difference: 0 });
		// On a phone the controls must not hide the video. The frame has its shape.
		await go(shelf.id + '/' + item.id, 'view && view.el && view.el.videoWidth', 'the video is there');
		for(const width of [320, 360, 390]) {
			await b.look(width, 844);
			const h = await run(`Object.fromEntries(['stage', 'bar'].map(id => [id, document.getElementById(id).offsetHeight]))`);
			assert.ok(h.bar < h.stage * 0.47, `at ${width}: ${JSON.stringify(h)}`);
		}
		for(const [width, height] of [[390, 844], [1280, 500], [1920, 1080]]) {
			await b.look(width, height);
			const { w, h: high, all } = await run(`(() => { const r = document.getElementById('stage').getBoundingClientRect(); return { w: r.width, h: r.height, all: innerHeight }; })()`);
			assert.ok(Math.abs(w / high - 16 / 9) < 0.02, `${width}x${height}: ${w}x${high}`);
			assert.ok(high < all * 0.8 || high < 250, `${width}x${height}: ${high} high`);
		}
	});

	await t.test('text can be read, whatever the footage looks like', async () => {
		for(const scheme of ['dark', 'light']) {
			await b.look(1280, 800, { 'prefers-color-scheme': scheme });
			const r = await run(looks.contrast);
			assert.strictEqual(r.scheme, scheme);
			for(const [what, value] of Object.entries(r.worst)) assert.ok(value >= 4.5, `${scheme}: ${what} only has a contrast of ${value.toFixed(2)}`);
			assert.strictEqual(Object.keys(r.worst).length, 9);
		}
	});

	await t.test('light and dark change at once', async () => {
		// The text does, so the picture behind it must not fade slowly.
		const both = async scheme => {
			const brightest = await run(`${looks.drawn}.then(() => [...document.querySelectorAll('#backdrop canvas')].map(c => c.getContext('2d').getImageData(0, 0, c.width, c.height).data.filter((v, i) => i % 4 === 1).reduce((m, v) => Math.max(m, v))))`);
			for(const v of brightest) assert.ok(scheme === 'dark' ? v < 110 : v > 170, `${scheme}: ${brightest}`);
		};
		for(const scheme of ['dark', 'light']) {
			await b.look(1280, 800, { 'prefers-color-scheme': scheme });
			await both(scheme);
		}
		// The next frame of a film can come before the browser has told the page. After that, Chrome never does.
		for(let i = 0; i < 5; i++) for(const scheme of ['dark', 'light']) {
			await Promise.all([
				b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }),
				run('backdrop.take(document.createElement("canvas"), 300, 150), 0')
			]);
			await both(scheme);
		}
	});

	await t.test('wishes of the system: no glass, no movement', async () => {
		const alpha = `(() => { const c = /rgba?\\(([^)]*)\\)/.exec(getComputedStyle(document.querySelector('.panels .glass')).backgroundColor)[1].split(/[ ,\\/]+/); return c.length > 3 ? Number(c[3]) : 1; })()`;
		await b.look(1280, 800, { 'prefers-color-scheme': 'dark' });
		assert.ok(await run(alpha) < 0.2);
		await b.look(1280, 800, { 'prefers-color-scheme': 'dark', 'prefers-contrast': 'more', 'prefers-reduced-motion': 'reduce' });
		assert.strictEqual(await run(alpha), 1);
		assert.strictEqual(await run('getComputedStyle(document.querySelector("#backdrop canvas")).display'), 'none');
		assert.strictEqual(await run('getComputedStyle(document.getElementById("bar")).transitionProperty'), 'none');
	});

	await t.test('a changed library is shown, even if its list has the same number as before', async () => {
		// Like cubic review 6486064016 P1, which found this in the app for Android.
		const titles = 'JSON.stringify([...document.querySelectorAll("#cards strong")].map(e => e.textContent))';
		await go('#' + shelf.id, `${titles}.includes("Low tide")`, 'the library is shown');
		await go('#', '!document.getElementById("cards").checkVisibility()', 'the start page is shown');
		// The articles of the first list are gone, so its owner can use the number again.
		const sealer = new dmid.Sealer(library.linkOf(key));
		for(let a = 0; a < dmid.MAX_ATTEMPTS; a++) mock.articles.delete(sealer.messageId('h', 0, a));
		const { revision } = await library.postCatalogue(key, library.formatCatalogue({ title: 'Reef 2026', updated: 6, cover: null, details: [], files: [Object.assign({}, files[0], { title: 'High tide' })] }), 0, conn);
		assert.strictEqual(revision, 0);
		shelf.looked = 0; // as if a minute had gone by
		await go('#' + shelf.id, `${titles} === '["High tide"]'`, 'the change is shown');
	});

	await t.test('every drawing that is used exists', async () => {
		assert.deepStrictEqual(await run(`[...new Set([...document.querySelectorAll('use')].map(u => u.getAttribute('href')))].filter(h => !document.querySelector(h))`), []);
		const names = (await Promise.all(['main.js', 'controls.js'].map(f => fs.promises.readFile(path.join(__dirname, '..', 'lib', 'dmid', 'page', f), 'utf8')))).join('\n')
			.match(/(?:icon\(|setIcon\(.*, |\? |: |\[)'[a-z0-9]+'/g).map(m => /'(.*)'/.exec(m)[1]);
		for(const n of ['play', 'pause', 'mute', 'volume', 'full', 'small', 'file', 'down', 'mended', 'warning', 'library']) {
			assert.ok(names.includes(n), `${n} is still used`);
			assert.ok(await run(`!!document.getElementById('i-${n}')`), n);
		}
	});
});
