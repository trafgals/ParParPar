"use strict";

// The whole journey on a phone or emulator: posts a video to a mock news
// server, loses and damages articles, opens the link in the app, enters the
// server details on its screen, and checks that the right pictures appear.
// Needs a device with "adb", which should have nothing of value in the app: its
// settings are erased.
// Usage: node on-device.js <app.apk> [folder for screenshots]

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { setTimeout: sleep } = require('timers/promises');
const dmid = require('../../lib/dmid');
const { uploadBytes } = require('../../lib/dmid/poster');
const { MockNntp } = require('../../test/support/mock-nntp');

const APP = 'io.github.trafgals.dmid';
const VIDEO = path.join(__dirname, '../../test/fixtures/dmid-colours.mp4');
// A different colour every 2 seconds, see test/e2e-dmid-video.js.
const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];
// 20 seconds of MPEG-2, which Android has no decoder for, with ordinary sound.
const NO_PICTURE = path.join(__dirname, '../../test/fixtures/dmid-nopicture.mkv');
// One still picture for each scene, one after the other.
const STILLS = path.join(__dirname, '../../test/fixtures/dmid-stills.jpgs');
const [apk, shots] = process.argv.slice(2);
const SLOW = Number(process.env.SLOW) || 1; // for emulators without hardware support

// Not the synchronous version: the mock server is in this process, and has to go on serving the video.
const adb = async (...args) => (await promisify(execFile)('adb', args, { maxBuffer: 1 << 28, encoding: 'buffer' })).stdout;
const shell = async cmd => (await adb('shell', cmd)).toString();
const quote = s => "'" + s.replace(/'/g, "'\\''") + "'";
const began = Date.now();
const log = s => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s  ${s}`);

async function until(what, seconds, check) {
	for(const end = Date.now() + seconds * 1000 * SLOW; ;) {
		const r = await check();
		if(r) return r;
		if(Date.now() > end) {
			await screenshot('failed');
			throw new Error(`gave up waiting until ${what}\n${await shell('logcat -d -t 80 *:W')}`);
		}
		await sleep(200);
	}
}
// The texts and places of everything on the screen.
async function screen() {
	try {
		await shell('uiautomator dump /data/local/tmp/ui.xml');
		const xml = (await adb('exec-out', 'cat', '/data/local/tmp/ui.xml')).toString();
		return Array.from(xml.matchAll(/<node [^>]*>/g), ([n]) => {
			const get = k => (new RegExp(` ${k}="([^"]*)"`).exec(n) || [])[1] || '';
			const [x1, y1, x2, y2] = get('bounds').match(/\d+/g).map(Number);
			return { id: get('resource-id').split('/')[1], text: get('text').replace(/&#8288;|\u2060/g, '').replace(/&#160;|\u00a0/g, ' '), about: get('content-desc'), x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 };
		});
	} catch(e) { return []; } // not possible while things are moving
}
const find = (what, id, seconds = 20) => until(`${what} is on the screen`, seconds, async () => (await screen()).find(n => n.id === id));
const tap = n => shell(`input tap ${n.x} ${n.y}`);
async function screenshot(name) {
	if(!shots) return;
	fs.mkdirSync(shots, { recursive: true });
	fs.writeFileSync(path.join(shots, name + '.png'), await adb('exec-out', 'screencap', '-p'));
}
async function pixels() {
	const raw = await adb('exec-out', 'screencap');
	const w = raw.readUInt32LE(0), h = raw.readUInt32LE(4), head = raw.length - w * h * 4;
	return { w, h, at: (x, y) => { const i = head + (y * w + x) * 4; return [raw[i], raw[i + 1], raw[i + 2]]; } };
}
// Which of the video's colours is on the screen, or -1. The phone is upright, so
// the picture has black above and below it, unlike the app's white screens.
async function colour() {
	const { w, h, at: pixel } = await pixels();
	if(Math.max(...pixel(w >> 1, h >> 2), ...pixel(5, (h * 3) >> 2)) > 10) return -1;
	// Beside the button in the middle, inside the picture in any orientation.
	const c = pixel(Math.round(w * 0.1), h >> 1);
	// The player's controls put a shade over the picture.
	for(const light of [1, 0.4]) {
		const i = COLOURS.findIndex(k => k.every((v, j) => Math.abs(v * light - c[j]) < 30 * light));
		if(i >= 0) return i;
	}
	return -1;
}

// A video that comes with a small version, which here is the same video, and still pictures.
// The bitrate of the original is made up, so that the speed of the line matters.
async function uploadWithSmall(dir, upload, pool, name, bitrate, extra = 0) {
	const names = { original: name + '.mp4', small: name + '-480p.mp4', stills: name + '-stills.jpgs' }, links = {};
	for(const k in names) {
		const file = path.join(dir, names[k]);
		fs.copyFileSync(k === 'stills' ? STILLS : VIDEO, file);
		if(k === 'original' && extra) { // a part that players skip
			const head = Buffer.from('....free');
			head.writeUInt32BE(8 + extra);
			fs.appendFileSync(file, Buffer.concat([head, Buffer.alloc(extra)]));
		}
		links[k] = await upload(file, extra ? { cs: 65536 } : {});
	}
	const at = [0], all = fs.readFileSync(STILLS);
	for(let i = 0; (i = all.indexOf('ffd9ffd8', i + 1, 'hex')) >= 0;) at.push(i + 2);
	at.push(all.length);
	assert.strictEqual(at.length - 1, COLOURS.length);
	const text = dmid.versions.formatList({
		versions: [{ width: 854, height: 480, bitrate: 100000, link: links.small.link }],
		stills: { every: 2, width: 160, height: 90, at, link: links.stills.link },
		original: { width: 1920, height: 1080, bitrate, duration: 20 }
	});
	const posting = { from: 'a@b.invalid', groups: ['alt.binaries.test'] };
	await dmid.versions.postList(new dmid.Placer(links.original.link, { post: pool, read: [pool], posting, verifyDelays: [5, 10] }), text);
	const { link } = links.original, sealer = new dmid.Sealer(link);
	const ids = new Set(Array.from({ length: new dmid.Layout(link).chunks }, (_, i) => sealer.messageId('d', i, 0)));
	return { text: links.original.text, ids };
}

// On a slow line only the small version is loaded, until the viewer asks for more.
async function smallVersion(mock, { text, ids }, { open, key, listed }) {
	let original = 0;
	mock.onbody = id => { if(ids.has(id)) original++; };
	mock.opts.rate = 40000; // 0.32 Mbit/s
	await open(text);
	await until('the small version is playing', 30, async () => await colour() >= 0);
	const last = COLOURS.length - 1;
	const atEnd = async () => { // the only time when the player's clock lets the screen settle
		await until('the last scene is there', 40, async () => await colour() === last);
		return find('the quality', 'quality', 30);
	};
	assert.strictEqual((await atEnd()).text, 'Auto: 480p');
	assert.strictEqual(original, 0, 'nothing of the original was loaded');
	log('480p over a slow line');

	// The strip shows what is there, and leads to it.
	const sceneOf = n => n.about.split(' ').pop().split(':').reduce((sum, p) => sum * 60 + Number(p), 0) / 2;
	const stills = async () => (await screen()).filter(n => /^Go to /.test(n.about));
	const shown = await until('the still pictures are loaded', 30, async () => {
		const all = await stills(), { at } = await pixels();
		const right = all.filter(n => COLOURS[sceneOf(n)].every((v, j) => Math.abs(v - at(n.x, n.y)[j]) < 30));
		return all.length > 2 && right.length === all.length && all;
	});
	await screenshot('9-small');
	log(`still pictures: ${shown.map(n => n.about).join(', ')}`);
	const jump = async n => {
		await tap(n);
		await until(`it plays from scene ${sceneOf(n)}`, 30, async () => [0, 1].includes(await colour() - sceneOf(n)));
		log(`jumped to scene ${sceneOf(n)}`);
	};
	await jump(shown[0]);
	const button = await atEnd();
	assert.strictEqual(original, 0);

	mock.opts.rate = 0;
	await tap(button);
	const choices = await until('the choices are shown', 20, async () => {
		const all = (await screen()).filter(n => /^Auto: the|^480p, |^Original/.test(n.text));
		return all.length === 3 && all;
	});
	assert.deepStrictEqual(choices.slice(1).map(n => n.text), ['480p, 0.1 Mbit/s', 'Original (1080p), 50.0 Mbit/s']);
	await screenshot('10-choices');
	await tap(choices[2]);
	await until('the original is chosen', 30, async () => (await screen()).some(n => n.id === 'quality' && n.text === 'Original (1080p)'));
	await until('the original is loaded', 30, () => original > 0);
	await jump((await stills())[0]);
	log('changed to the original');
	await shell('input keyevent KEYCODE_BACK');
	await listed();
	mock.onbody = null;
}

// On a good line it goes from the small version to the original by itself. While the small one
// plays, too little is loaded to know the speed, so it has to try the original first.
async function goesUp(mock, { text, ids }, { open, listed }) {
	if(!/NOT_METERED/.test((await shell('dumpsys connectivity')).split('\n').filter(l => /NetworkAgentInfo/.test(l)).join())) {
		log('not tested: going up by itself, because this phone is on mobile data');
		return;
	}
	const asked = new Map(), [first, second] = ids;
	mock.onbody = id => { if(ids.has(id)) asked.set(id, (asked.get(id) || 0) + 1); };
	await open(text);
	await until('it tries the original', 60, () => asked.size > 0);
	// A try loads the first part and some from where the viewer is; only the player needs the second.
	await until('it plays the original', 30, () => asked.has(second));
	assert.strictEqual(asked.get(first), 1, 'what the try loaded is used'); // review 6472128926
	await until('the last scene is there', 60, async () => await colour() === COLOURS.length - 1);
	// A device that cannot decode it without stopping rightly goes back to the small one.
	if(SLOW <= 2) assert.strictEqual((await find('the quality', 'quality', 30)).text, 'Auto: Original (1080p)');
	log('went from 480p to the original by itself');
	await shell('input keyevent KEYCODE_BACK');
	await listed();
	mock.onbody = null;
}

// Many videos behind one link: titles, covers and details, a search, and a change by the owner.
async function libraryView(mock, conn, files, { open }) {
	const key = dmid.library.createKey(), sealer = new dmid.Sealer(dmid.library.linkOf(key));
	const picture = fs.readFileSync(STILLS).subarray(0, fs.readFileSync(STILLS).indexOf('ffd9ffd8', 'hex') + 2);
	const cover = await uploadBytes(picture, dmid.library.COVER_LAYOUT, conn);
	// Of the library's own cover nothing is left.
	const before = new Set(mock.articles.keys()), lost = await uploadBytes(picture, dmid.library.COVER_LAYOUT, conn);
	for(const id of [...mock.articles.keys()]) if(!before.has(id)) mock.articles.delete(id);
	const list = titles => dmid.library.formatCatalogue({ title: 'Reef 2026', updated: 1798000000, cover: lost, details: [['Owner', 'Unit 3']],
		files: titles.map((title, i) => ({ title, link: dmid.link.parse(files[i]), cover: i ? null : cover, duration: 20,
			details: [['Species', i ? 'Reef heron' : 'Epaulette shark'], ['Site', 'Low Isles']] })) });
	const { catalogue } = await dmid.library.postCatalogue(key, list(['Low tide', 'Fly-over']), 0, conn);
	// Every kind of article has to be found another way or rebuilt.
	for(const id of [sealer.messageId('h', 0, 0), new dmid.Sealer(catalogue).messageId('d', 0, 0), new dmid.Sealer(cover).messageId('d', 0, 0)]) assert.ok(mock.articles.delete(id));
	await open(dmid.link.formatLibrary(dmid.library.linkOf(key, 'Old name')));
	const shown = async () => (await screen()).filter(n => n.id === 'title' || n.id === 'count').map(n => n.text).join(' | ');
	const lists = (what, text, seconds = 30) => until(what, seconds, async () => await shown() === text);
	await lists('the library is shown', 'Reef 2026 | 2 files | Low tide | Fly-over');
	const covered = async () => { // just above the running time, which is in the corner of the cover
		const time = (await screen()).find(n => n.id === 'time'), { at, w, h } = await pixels();
		return time && COLOURS[0].every((v, j) => Math.abs(v - at(time.x, time.y - Math.round(Math.min(w, h) / 12))[j]) < 30);
	};
	await until('a cover is shown', 20, covered);
	await screenshot('12-library');
	const above = await find('the search', 'search'), { w } = await pixels();
	assert.ok((await find('the title', 'title')).y - above.y < w / 3, 'there is no hole where the lost cover would be'); // review 6486064016
	log('a library, with a cover');
	// The covers get another size then. Review 6486064016.
	await shell('settings put system accelerometer_rotation 0; settings put system user_rotation 1');
	await until('the phone is turned', 20, async () => { const { w, h } = await pixels(); return w > h; });
	await until('a cover is shown again', 30, covered);
	await screenshot('12-library-turned');
	await shell('settings put system user_rotation 0');
	await until('the phone is upright again', 20, async () => { const { w, h } = await pixels(); return w < h; });
	await until('a cover is still shown', 30, covered);
	log('covers in both orientations');

	await tap(await find('the search', 'search'));
	await shell('input text heron');
	await shell('input keyevent KEYCODE_ESCAPE'); // hides the keyboard, if there is one
	await lists('the search finds one', 'Reef 2026 | 1 of 2 files | Fly-over');
	await shell(`input keyevent KEYCODE_MOVE_END ${'KEYCODE_DEL '.repeat(5)}`);
	await lists('all are back', 'Reef 2026 | 2 files | Low tide | Fly-over');

	await tap(await until('the details button is there', 20, async () => (await screen()).find(n => n.about === 'Details of Low tide')));
	const about = await until('the details are shown', 20, async () => (await screen()).find(n => /Species: Epaulette shark/.test(n.text)));
	assert.match(about.text, /Site: Low Isles/);
	await screenshot('13-details');
	await shell('input keyevent KEYCODE_BACK');
	await tap(await until('the video is there', 20, async () => (await screen()).find(n => n.text === 'Low tide')));
	await until('the video from the library is playing', 30, async () => await colour() >= 0);
	await until('the last scene is there', 40, async () => await colour() === COLOURS.length - 1);
	assert.match((await find('its title', 'facts', 30)).text, /^Low tide/);
	log('played what was picked');
	await shell('input keyevent KEYCODE_BACK');
	await lists('the library is back', 'Reef 2026 | 2 files | Low tide | Fly-over');

	// The owner changes it, once the app has left a connection to them. Whoever opens the same link again sees that.
	await shell('input keyevent KEYCODE_BACK');
	await until('the owner has changed it', 30, () => dmid.library.postCatalogue(key, list(['Low tide', 'Bommie']), 1, conn).catch(e => { if(e.kind !== 'limit') throw e; }));
	await tap(await until('the library is in the list, under its own name', 20, async () => (await screen()).find(n => n.text === 'Reef 2026')));
	await lists('the change is seen', 'Reef 2026 | 2 files | Low tide | Bommie');
	log('saw the change of the owner');
	await shell('input keyevent KEYCODE_BACK');
	assert.ok(await until('the video is in the list too', 20, async () => (await screen()).find(n => n.text === 'Low tide')));
	// The library's title for it only counts until it is opened from somewhere else. Review 6486064016.
	await open(files[0]);
	await until('it plays', 30, async () => await colour() >= 0);
	await shell('input keyevent KEYCODE_BACK');
	const all = await until('it is in the list under its own name', 20, async () => { const all = await screen(); return all.some(n => n.text === 'reef.mp4') && all; });
	assert.ok(!all.some(n => n.text === 'Low tide'));
}

(async () => {
	const mock = await new MockNntp({ user: 'viewer', pass: 'S3cret_pass', maxConnections: 4 }).start();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-device-'));
	try {
		const file = path.join(dir, 'colours.mp4');
		fs.copyFileSync(VIDEO, file);
		const pool = new dmid.Pool(mock.config({ user: 'viewer', pass: 'S3cret_pass' }));
		const upload = (file, how) => dmid.upload(Object.assign({ file, post: pool, read: [pool], cs: 4096, gs: 12, gp: 4,
			posting: { from: 'a@b.invalid', groups: ['alt.binaries.test'] }, verifyDelays: [5, 10] }, how));
		const { link, text } = await upload(file);
		const silent = path.join(dir, 'nopicture.mkv');
		fs.copyFileSync(NO_PICTURE, silent);
		const noPicture = (await upload(silent)).text;
		const reef = await uploadWithSmall(dir, upload, pool, 'reef', 50000000);
		const meadow = await uploadWithSmall(dir, upload, pool, 'meadow', 500000, 8 << 20);
		pool.close();
		const layout = new dmid.Layout(link), sealer = new dmid.Sealer(link);
		let lost = 0;
		for(let g = 0; g < layout.groups; g++) {
			for(let i = 0; i < Math.min(4, layout.groupCount(g)); i++, lost++) {
				const id = sealer.messageId('d', layout.groupFirst(g) + i, 0);
				if(i === 3) mock.articles.get(id).body[1000] ^= 1;
				else mock.articles.delete(id);
			}
		}
		log(`posted, then lost or damaged ${lost} of ${layout.chunks} parts`);

		await adb('install', '-r', '-t', apk);
		await shell(`pm clear ${APP}`);
		await adb('reverse', `tcp:${mock.port}`, `tcp:${mock.port}`);
		await shell(`cmd package compile -m speed -f ${APP}`);
		if(SLOW > 1) await shell('settings put global hide_error_dialogs 1'); // "not responding", on an emulator that cannot keep up
		await shell('logcat -c');
		// Test images ("ATD") come with drawing switched off.
		await shell('setprop debug.hwui.drawing_enabled 1 || true');
		log('installed');

		// Other magnet links belong to other apps.
		const view = link => `-a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d ${quote(link)}`;
		const handlers = link => shell(`cmd package query-activities ${view(link)}`);
		assert.ok((await handlers(text)).includes(APP));
		assert.ok((await handlers(text.replace('urn:dmid:', 'urn:dmid-library:'))).includes(APP));
		assert.ok(!(await handlers('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567')).includes(APP));

		// As if the link was tapped in another app. No server is set yet, so it asks.
		const key = k => shell(`input keyevent KEYCODE_MEDIA_${k}`);
		const open = link => shell(`am start -W ${view(link)} ${APP}`);
		await open(text);
		await tap(await find('the server form', 'host'));
		await screenshot('1-server');
		const next = () => shell('input keyevent KEYCODE_TAB');
		const type = value => shell(`input keyevent KEYCODE_MOVE_END ${'KEYCODE_DEL '.repeat(5)} && input text ${quote(value)}`);
		await type('127.0.0.1');
		await next();
		await shell('input keyevent KEYCODE_SPACE'); // TLS off
		await next();
		await type(String(mock.port));
		await next();
		await type('viewer');
		await next();
		await type('wrong');
		await shell('input keyevent KEYCODE_ESCAPE'); // hides the keyboard, if there is one
		const save = () => find('the save button', 'save').then(tap);
		await save();
		const form = await until('the wrong password is reported', 20, async () => {
			const all = await screen();
			return all.some(n => n.id === 'status' && /rejected the user name or password/.test(n.text)) && all;
		});
		await screenshot('2-wrong-password');
		log('a wrong password is reported');
		await tap(form.find(n => n.id === 'pass'));
		await type('S3cret_pass');
		await shell('input keyevent KEYCODE_ESCAPE');
		// The screen is switched off while the server is slow to answer: the video must wait for the viewer.
		mock.opts.latency = 3000 * Math.min(SLOW, 2);
		await save();
		await shell('input keyevent KEYCODE_SLEEP');
		await sleep(1000 * SLOW);
		mock.opts.latency = 0;
		await sleep(3000 * SLOW);
		const activities = await shell('dumpsys activity activities');
		assert.ok(activities.includes(`${APP}/.SettingsActivity`) && !activities.includes(`${APP}/.PlayerActivity`), 'the video waits');
		await shell('input keyevent KEYCODE_WAKEUP');
		await shell('wm dismiss-keyguard');

		const seen = [];
		await until('the video is playing', 30, async () => await colour() >= 0);
		log('playing');
		await screenshot('3-playing');
		await until('several scenes were seen', 20, async () => {
			const c = await colour();
			if(c >= 0 && c !== seen[seen.length - 1]) seen.push(c);
			return seen.length >= 3;
		});
		assert.deepStrictEqual(seen, seen.slice().sort((a, b) => a - b), 'the scenes come in order');
		log(`scenes seen in order: ${seen.join(', ')}`);

				await key('PAUSE');
		await sleep(1000 * SLOW);
		let at = await colour();
		const jump = async (k, ...to) => { // 10 seconds: 5 scenes
			await key(k);
			const now = await until(`${k} leads from scene ${at} to ${to.join(' or ')}`, 20, async () => {
				const c = await colour();
				return to.includes(c) && { scene: c };
			});
			log(`${k}: from scene ${at} to ${now.scene}`);
			at = now.scene;
		};
		const last = COLOURS.length - 1;
		// If a slow device got to the very end, 10 seconds back is where scene 5 begins.
		await jump('REWIND', Math.max(0, at - 5), ...(at === last ? [at - 4] : []));
		await jump('FAST_FORWARD', Math.min(last, at + 5));
		await screenshot('4-paused');

		// Leave, and come back through the list: it goes on where it was.
		const listed = () => until('the link is in the list', 20, async () => (await screen()).find(n => n.text === 'colours.mp4'));
		await shell('input keyevent KEYCODE_BACK');
		const entry = await listed();
		await screenshot('5-list');
		await tap(entry);
		const again = await until('it plays again', 30, async () => Math.max(0, await colour()));
		assert.ok(again >= at, `it went on at scene ${again}, but had stopped at ${at}`);
		log(`went on at scene ${again}`);

		await until('the last scene is there', 30, async () => await colour() === COLOURS.length - 1);
		// Only at the end: until then the player's clock never lets the screen settle.
		const facts = await until('the repair is mentioned', 20, async () => (await screen()).find(n => n.id === 'facts' && /repaired/.test(n.text)));
		log(JSON.stringify(facts.text));
		assert.ok(!/lost/.test(facts.text));
		assert.ok(/(\d+) missing/.exec(facts.text)[1] <= lost, `only ${lost} parts were missing`);
		await screenshot('6-end');
		await shell('input keyevent KEYCODE_BACK');
		await listed();

		// More is lost in the second quarter than can be repaired: it gets past that, if need be by skipping.
		for(const i of [4, 5, 6]) mock.articles.delete(sealer.messageId('d', layout.groupFirst(1) + i, 0));
		// This time the link is shared to the app, in the middle of a message.
		await shell(`am start -W -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT ${quote(`Look (${text}).`)} ${APP}`);
		let skipped = 0;
		await until('it is past the damage', 60, async () => {
			if(await colour() >= 6) return true;
			const skip = (await screen()).find(n => n.id === 'action' && /skip/i.test(n.text));
			if(skip) { await tap(skip); skipped++; }
		});
		await until('the last scene is there', 30, async () => await colour() === COLOURS.length - 1);
		const damage = await until('the loss is mentioned', 20, async () => (await screen()).find(n => n.id === 'facts' && /lost/.test(n.text)));
		log(`got past the damage, skipped ${skipped} times: ${JSON.stringify(damage.text)}`);
		await screenshot('7-damage');
		await shell('input keyevent KEYCODE_BACK');
		await listed(); // under its own name, without the bracket

		// A picture that the phone cannot decode: it says so for as long as the sound plays.
		await open(noPicture);
		await until('the sound plays', 30, async () => {
			const pid = (await shell(`pidof ${APP}`)).trim();
			return (await shell('dumpsys audio')).split('\n').some(l => l.includes(`/${pid} `) && l.includes('state:started'));
		});
		await sleep(1000);
		const warning = await until('the missing picture is explained', 15, async () => (await screen()).find(n => n.id === 'message' && n.text));
		log(`no picture: "${warning.text}"`);
		assert.match(warning.text, /cannot show the picture.*mpeg2/);
		await screenshot('8-no-picture');
		await shell('input keyevent KEYCODE_BACK');

		await smallVersion(mock, reef, { open, key, listed });
		await goesUp(mock, meadow, { open, listed });
		const other = new dmid.Pool(mock.config({ user: 'viewer', pass: 'S3cret_pass', connections: 1 }));
		await libraryView(mock, { post: other, read: [other], posting: { from: 'a@b.invalid', groups: ['alt.binaries.test'] }, verifyDelays: [5, 10] }, [reef.text, noPicture], { open });
		other.close();

		// Now the server is gone.
		await mock.stop();
		await adb('reverse', '--remove', `tcp:${mock.port}`);
		await tap(await listed());
		const message = await until('the outage is reported', 60, async () => (await screen()).find(n => n.id === 'message' && n.text));
		log(`server stopped: "${message.text}"`);
		assert.match(message.text, /Cannot reach 127\.0\.0\.1/);
		const buttons = (await screen()).map(n => n.id);
		assert.ok(buttons.includes('server'), 'the server settings can be changed from here');
		assert.ok(buttons.includes('action') && !buttons.includes('exo_play_pause'), `"try again" replaces the player's buttons: ${buttons}`);
		await screenshot('14-outage');
		const record = await shell('logcat -d');
		assert.ok(!/FATAL EXCEPTION/.test(record), 'nothing crashed');
		if(SLOW <= 2) assert.ok(!record.includes(`ANR in ${APP}`), 'the app always responded');
		log('passed');
	} finally {
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
})().catch(e => { console.error(e); process.exit(1); });
