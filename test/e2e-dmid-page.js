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

	await b.open(server.pageUrl());
	await b.look(1280, 800);

	await t.test('the start page shows what is open, with pictures', async () => {
		const loaded = '[...document.querySelectorAll("#list img")].filter(i => i.naturalWidth).length === 2';
		await b.until(loaded, 'both tiles have a picture');
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#list li")].map(l => [l.querySelector("strong").textContent, l.querySelector("small").textContent, l.querySelector("img").naturalWidth])'),
			[['Reef 2026', 'Library, 3 files', 640], ['reef.mp4', '193 kB', 240]]);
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
		const first = await run(`(() => { const p = ${shown}; v.currentTime += 0.001; return p; })()`);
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
	});

	await t.test('everything fits, also on small screens', async () => {
		const scenes = [
			['', '!document.getElementById("recent").hidden && document.body.dataset.scene === "home"'],
			[shelf.id, 'document.querySelectorAll("#cards li").length === 3'],
			[shelf.id + '/' + item.id, 'view && view.el && view.el.videoWidth && !document.getElementById("back").hidden'],
			[shelf.id + '/' + dmid.link.id(sound), 'view && view.el && view.el.tagName === "AUDIO"'],
			[shelf.id + '/' + dmid.link.id(other), 'document.getElementById("name").textContent === "Notes"']
		];
		for(const [hash, ready] of scenes) {
			await go(hash, ready, `#${hash} is there`);
			for(const [width, height] of [[320, 568], [390, 844], [844, 390], [1024, 700], [1920, 1080]]) {
				await b.look(width, height);
				const out = await run(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))).then(() => ({
					more: document.documentElement.scrollWidth - document.documentElement.clientWidth,
					parts: [...document.querySelectorAll('button, select, input, img, video, h1, a, dd, p')].filter(e => {
						const r = e.getBoundingClientRect();
						return r.width && !e.closest('#strip, #peek') && (r.left < -1 || r.right > document.documentElement.clientWidth + 1);
					}).map(e => e.tagName + '#' + e.id)
				}))`);
				assert.deepStrictEqual(out, { more: 0, parts: [] }, `#${hash} at ${width}x${height}`);
			}
		}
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

	// The least contrast that text has on everything it is put on, with the
	// lightest or darkest spot of the backdrop behind it.
	const contrast = `(async () => {
		const c = document.createElement('canvas'), x = c.getContext('2d'), one = document.createElement('canvas'), y = one.getContext('2d', { willReadFrequently: true });
		c.width = 160; c.height = 90;
		one.width = one.height = 1;
		// The colours of a variable, as the browser understands them.
		const colours = (name, property) => {
			const e = document.body.appendChild(document.createElement('i'));
			e.style[property] = 'var(--' + name + ')';
			const value = getComputedStyle(e)[property];
			e.remove();
			return value.match(/rgba?\\([^)]*\\)/g);
		};
		const over = (under, colour) => {
			y.fillStyle = 'rgb(' + under.join(' ') + ')';
			y.fillRect(0, 0, 1, 1);
			y.fillStyle = colour;
			y.fillRect(0, 0, 1, 1);
			return [...y.getImageData(0, 0, 1, 1).data].slice(0, 3);
		};
		const bright = p => p.reduce((s, v, k) => s + [.2126, .7152, .0722][k] * ((v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4), 0);
		const ratio = (a, b) => { const [p, q] = [bright(a), bright(b)].sort((m, n) => n - m); return (p + .05) / (q + .05); };
		const [pane] = colours('pane', 'backgroundColor'), [well] = colours('well', 'backgroundColor'), sheen = colours('sheen', 'backgroundImage');
		const texts = Object.fromEntries(['text', 'quiet', 'accent', 'bad'].map(n => [n, over([0, 0, 0], colours(n, 'color')[0])]));
		const worst = {};
		const note = (name, value) => { worst[name] = Math.min(worst[name] || 99, value); };
		const pictures = [];
		for(const r of [0, 128, 255]) for(const g of [0, 128, 255]) for(const bl of [0, 128, 255]) pictures.push(['rgb(' + [r, g, bl].join(' ') + ')', null]);
		for(const pair of [['#fff', '#000'], ['#ff0', '#00f'], ['#f00', '#0ff']]) pictures.push(pair);
		for(const [a, b] of pictures) {
			x.fillStyle = a;
			x.fillRect(0, 0, 160, 90);
			if(b) { x.fillStyle = b; x.fillRect(0, 0, 80, 90); }
			backdrop.take(c, 160, 90);
			const [under, top] = document.querySelectorAll('#backdrop canvas'), seen = top.classList.contains('shown') ? top : under;
			const { data } = seen.getContext('2d').getImageData(0, 0, seen.width, seen.height);
			for(let i = 0; i < data.length; i += 4 * 97) {
				const back = [data[i], data[i + 1], data[i + 2]];
				for(const [name, colour] of Object.entries(texts)) {
					note(name + ' on the backdrop', ratio(colour, back));
					for(const s of sheen) {
						const glass = over(over(back, pane), s);
						note(name + ' on glass', ratio(colour, glass));
						if(name === 'text') note('text in a field', ratio(colour, over(glass, well)));
					}
				}
			}
		}
		return { worst, scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' };
	})()`;
	await t.test('text can be read, whatever the footage looks like', async () => {
		for(const scheme of ['dark', 'light']) {
			await b.look(1280, 800, { 'prefers-color-scheme': scheme });
			const r = await run(contrast);
			assert.strictEqual(r.scheme, scheme);
			for(const [what, value] of Object.entries(r.worst)) assert.ok(value >= 4.5, `${scheme}: ${what} only has a contrast of ${value.toFixed(2)}`);
			assert.strictEqual(Object.keys(r.worst).length, 9);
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
