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
const { MockNntp } = require('../../test/support/mock-nntp');

const APP = 'io.github.trafgals.dmid';
const VIDEO = path.join(__dirname, '../../test/fixtures/dmid-colours.mp4');
// A different colour every 2 seconds, see test/e2e-dmid-video.js.
const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];
// 20 seconds of MPEG-2, which Android has no decoder for, with ordinary sound.
const NO_PICTURE = path.join(__dirname, '../../test/fixtures/dmid-nopicture.mkv');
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
			return { id: get('resource-id').split('/')[1], text: get('text'), x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 };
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
// Which of the video's colours is on the screen, or -1. The phone is upright, so
// the picture has black above and below it, unlike the app's white screens.
async function colour() {
	const raw = await adb('exec-out', 'screencap');
	const w = raw.readUInt32LE(0), h = raw.readUInt32LE(4), head = raw.length - w * h * 4;
	// Beside the button in the middle, inside the picture in any orientation.
	const pixel = (x, y) => { const at = head + (y * w + x) * 4; return [raw[at], raw[at + 1], raw[at + 2]]; };
	if(Math.max(...pixel(w >> 1, h >> 2), ...pixel(5, (h * 3) >> 2)) > 10) return -1;
	const c = pixel(Math.round(w * 0.1), h >> 1);
	// The player's controls put a shade over the picture.
	for(const light of [1, 0.4]) {
		const i = COLOURS.findIndex(k => k.every((v, j) => Math.abs(v * light - c[j]) < 30 * light));
		if(i >= 0) return i;
	}
	return -1;
}

(async () => {
	const mock = await new MockNntp({ user: 'viewer', pass: 'S3cret_pass', maxConnections: 4 }).start();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-device-'));
	try {
		const file = path.join(dir, 'colours.mp4');
		fs.copyFileSync(VIDEO, file);
		const pool = new dmid.Pool(mock.config({ user: 'viewer', pass: 'S3cret_pass' }));
		const upload = file => dmid.upload({ file, post: pool, read: [pool], cs: 4096, gs: 12, gp: 4,
			posting: { from: 'a@b.invalid', groups: ['alt.binaries.test'] }, verifyDelays: [5, 10] });
		const { link, text } = await upload(file);
		const silent = path.join(dir, 'nopicture.mkv');
		fs.copyFileSync(NO_PICTURE, silent);
		const noPicture = (await upload(silent)).text;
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
		assert.ok(!(await handlers('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567')).includes(APP));

		// As if the link was tapped in another app. No server is set yet, so it asks.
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

		const key = k => shell(`input keyevent KEYCODE_MEDIA_${k}`);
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
		await screenshot('9-outage');
		const record = await shell('logcat -d');
		assert.ok(!/FATAL EXCEPTION/.test(record), 'nothing crashed');
		if(SLOW <= 2) assert.ok(!record.includes(`ANR in ${APP}`), 'the app always responded');
		log('passed');
	} finally {
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
})().catch(e => { console.error(e); process.exit(1); });
