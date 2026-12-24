"use strict";

// Drives a phone or emulator with "adb": looks at its screen, touches it, and waits for things to happen.
// SLOW=3 gives everything three times as long, for emulators without hardware support.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { setTimeout: sleep } = require('timers/promises');

const APP = 'io.github.trafgals.dmid';
const SLOW = Number(process.env.SLOW) || 1;
const began = Date.now();
const log = s => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s  ${s}`);

// Not the synchronous version: the mock server is in this process, and has to go on serving.
const adb = async (...args) => (await promisify(execFile)('adb', args, { maxBuffer: 1 << 28, encoding: 'buffer' })).stdout;
const shell = async cmd => (await adb('shell', cmd)).toString();
const quote = s => "'" + s.replace(/'/g, "'\\''") + "'";
const press = (...keys) => shell(`input keyevent ${keys.map(k => 'KEYCODE_' + k).join(' ')}`);
const back = () => press('BACK');

let shots = null;
/** From now on, pictures of the screen are kept in this folder. */
function keepScreenshots(dir) {
	fs.mkdirSync(dir, { recursive: true });
	shots = dir;
}
const screenshot = async name => shots && fs.writeFileSync(path.join(shots, name + '.png'), await adb('exec-out', 'screencap', '-p'));

/** Waits until check() returns something, for so many seconds. */
async function until(what, seconds, check) {
	for(const end = Date.now() + seconds * 1000 * SLOW; ;) {
		const r = await check();
		if(r) return r;
		if(Date.now() > end) {
			await screenshot('failed');
			const there = (await screen()).filter(n => n.text || n.about).map(n => `${n.id || ''} ${JSON.stringify(n.text || n.about)}`);
			throw new Error(`gave up waiting until ${what}\nOn the screen: ${there.join(', ') || '?'}\n${await shell('logcat -d -t 80 *:W')}`);
		}
		await sleep(200);
	}
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
// Without the invisible characters that keep a number and its unit together.
const plain = s => s.replace(/&(?:#(\d+)|(\w+));/g, (all, n, name) => n ? String.fromCodePoint(n) : NAMED[name] || all).replace(/\u2060/g, '').replace(/[\u00a0\u202f]/g, ' ');

/** The texts and places of everything on the screen. Empty while things are moving, because then the phone does not say. */
async function screen() {
	const file = '/data/local/tmp/ui.xml', xml = (await adb('exec-out', `rm -f ${file}; uiautomator dump ${file} >/dev/null 2>&1; cat ${file} 2>/dev/null`)).toString();
	return Array.from(xml.matchAll(/<node [^>]*>/g), ([n]) => {
		const get = k => plain((new RegExp(` ${k}="([^"]*)"`).exec(n) || [])[1] || '');
		const [left, top, right, bottom] = get('bounds').match(/\d+/g).map(Number);
		return { id: get('resource-id').split('/')[1], text: get('text'), about: get('content-desc'), checked: get('checked') === 'true', focused: get('focused') === 'true',
			left, top, right, bottom, x: (left + right) >> 1, y: (top + bottom) >> 1 };
	});
}
const matching = what => typeof what === 'string' ? n => n.id === what : what;
/** Waits for something on the screen, by its id or by a test. */
const find = (name, what, seconds = 20) => until(`${name} is on the screen`, seconds, async () => (await screen()).find(matching(what)));
/** The same for something that may be further down. */
const reach = (name, what) => until(`${name} is reached`, 40, async () => {
	const all = await screen(), n = all.find(matching(what));
	if(n || !all.length) return n;
	const [x, h] = [Math.max(...all.map(n => n.right)) >> 1, Math.max(...all.map(n => n.bottom))];
	await shell(`input swipe ${x} ${Math.round(h * .7)} ${x} ${Math.round(h * .4)} 500`);
});
const tap = n => shell(`input tap ${n.x} ${n.y}`);
const isText = text => n => n.text === text;
const isAbout = about => n => n.about === about;

/** What is in the field that has the focus is replaced. */
const type = value => shell(`input keyevent KEYCODE_MOVE_END ${'KEYCODE_DEL '.repeat(5)} && input text ${quote(value)}`);

/**
 * The picture on the screen: its size, and at(x, y) for the colour of a pixel. If the player is there, film says where
 * it shows its picture. That works while things are moving too.
 */
async function pixels() {
	const out = await adb('exec-out', `echo "$(dumpsys activity top | grep -m1 -F 'app:id/screen}')"; screencap`);
	const cut = out.indexOf(10) + 1, raw = out.subarray(cut), w = raw.readUInt32LE(0), h = raw.readUInt32LE(4), head = raw.length - w * h * 4;
	const place = / (\d+),(\d+)-(\d+),(\d+) /.exec(out.toString('latin1', 0, cut));
	const [left, top, right, bottom] = place ? place.slice(1).map(Number) : [];
	return {
		w, h, at: (x, y) => { const i = head + (y * w + x) * 4; return [raw[i], raw[i + 1], raw[i + 2]]; },
		film: place && { left, top, right, bottom, at: (x, y) => { const i = head + (Math.round(top + (bottom - top) * y) * w + Math.round(left + (right - left) * x)) * 4; return [raw[i], raw[i + 1], raw[i + 2]]; } }
	};
}

/** Turns the phone on its side, or back. */
async function turn(sideways) {
	await shell(`settings put system accelerometer_rotation 0; settings put system user_rotation ${sideways ? 1 : 0}`);
	await until(sideways ? 'the phone is turned' : 'the phone is upright again', 20, async () => { const { w, h } = await pixels(); return sideways ? w > h : w < h; });
}

module.exports = { APP, SLOW, log, sleep, adb, shell, quote, press, back, keepScreenshots, screenshot, until, screen, find, reach, tap, isText, isAbout, type, pixels, turn };
