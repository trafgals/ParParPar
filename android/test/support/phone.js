"use strict";

// Drives a phone or emulator with "adb": looks at its screen, touches it, and waits for things to happen.
// SLOW=3 gives everything three times as long, for emulators without hardware support.

const assert = require('assert');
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
const run = async (seconds, args) => (await promisify(execFile)('adb', args, { maxBuffer: 1 << 28, encoding: 'buffer', timeout: seconds * 1000, killSignal: 'SIGKILL' })).stdout;
/** No command takes longer than this. One that is stuck must not keep the test for ever. */
const adb = (...args) => run(300 * SLOW, args);
const shell = async cmd => (await adb('shell', cmd)).toString();
const quote = s => "'" + s.replace(/'/g, "'\\''") + "'";
/** Which version of Android it has, as a number: 34 is Android 14. */
const version = async () => Number(await shell('getprop ro.build.version.sdk'));
const press = (...keys) => shell(`input keyevent ${keys.map(k => 'KEYCODE_' + k).join(' ')}`);
const back = () => press('BACK');
/** Brings the app's first page to the front. Not with -W: if the phone had ended the app, Android 8 would wait for ever. */
const front = () => shell(`am start -n ${APP}/.HomeActivity`);
/**
 * Opens a screen and waits until it can be seen, but not for ever, as Android 8 does if another one comes in between.
 * The limit is on this side: there, the system keeps the connection open although the command was ended.
 */
const start = how => run(10 * SLOW, ['shell', `am start -W ${how} || true`]).catch(e => { if(!e.killed) throw e; });
/** What the home screen does for a tap on the app's icon. */
const icon = () => shell(`am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -f 0x10200000 -n ${APP}/.MainActivity`);

/** Whether the app is what can be seen now. Test images have a home screen on which there is nothing at all. */
const inFront = async () => (await shell('dumpsys activity activities')).split('\n').some(l => l.includes('ResumedActivity') && l.includes(APP + '/'));

/** Whether it has stopped, because nothing of it can be seen any more. That comes a moment after the home screen. */
const stopped = async () => !/mStopped=false/.test(await shell(`dumpsys activity ${APP}`));

let shots = null;
/** From now on, pictures of the screen are kept in this folder. */
function keepScreenshots(dir) {
	fs.mkdirSync(dir, { recursive: true });
	shots = dir;
}
const screenshot = async name => shots && fs.writeFileSync(path.join(shots, name + '.png'), await adb('exec-out', 'screencap', '-p'));
/** All that the phone knows about what can be seen, and its whole log, next to such a picture: some things go wrong once in a hundred times. */
const evidence = async name => shots && fs.writeFileSync(path.join(shots, name + '.txt'),
	await adb('exec-out', 'for d in "window windows" SurfaceFlinger "activity activities"; do echo "=== $d"; dumpsys $d; done; echo "=== log"; logcat -d'));

/** What the phone knows about the app and its job, and has written down lately about them. Most of the rest is about this test. */
const record = async () => {
	const jobs = await shell(`dumpsys jobscheduler ${APP}`), lines = await shell('logcat -d -t 20000');
	return [
		`The app's process: ${(await shell(`pidof ${APP} || true`)).trim() || 'none'}. ${(await shell('dumpsys connectivity | grep "Active default network" || true')).trim()}`,
		...jobs.split(/^\w*Controller:?$/m)[0].split(/^(?=  JOB )/m).filter(j => j.split('\n')[0].includes(APP))
			.flatMap(j => j.split('\n').filter(l => / JOB |atisfied constraints:|Run time:|Num |Ready: |Network: /.test(l))),
		...jobs.split('\n').filter(l => / (START|STOP)\S*: .*\.TransferJob/.test(l)).slice(-10),
		...lines.split('\n').filter(l => /dmid|JobScheduler|FATAL/i.test(l) && !/uiautomator|avc: |am_|wm_|AndroidRuntime: (Using|Leaving|VM)/.test(l)).slice(-100)
	].join('\n');
};

/** Waits until check() returns something, for so many seconds. */
async function until(what, seconds, check) {
	for(let looks = 1, end = Date.now() + seconds * 1000 * SLOW; ; looks++) {
		const r = await check();
		if(r) return r;
		if(Date.now() > end) {
			const there = (await screen()).filter(n => n.text || n.about).map(n => `${n.id || ''} ${JSON.stringify(n.text || n.about)}`);
			throw new Error(`gave up waiting until ${what}, after ${looks} looks\nOn the screen: ${there.join(', ') || '?'}\n${await record().catch(e => `The phone does not tell more: ${e.message}`)}`);
		}
		if(looks % 20 === 0) await screen(); // there may be a dialog of the system in the way
		await sleep(200);
	}
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
// Without the invisible characters that keep a number and its unit together.
const plain = s => s.replace(/&(?:#(\d+)|(\w+));/g, (all, n, name) => n ? String.fromCodePoint(n) : NAMED[name] || all).replace(/\u2060/g, '').replace(/[\u00a0\u202f]/g, ' ');

/** The texts and places of everything on the screen. Empty while things are moving, because then the phone does not say. */
async function screen() {
	const file = '/data/local/tmp/ui.xml', xml = (await adb('exec-out', `rm -f ${file}; uiautomator dump ${file} >/dev/null 2>&1; cat ${file} 2>/dev/null`)).toString();
	const every = [], around = []; // of what it is inside of: whether that can be scrolled
	for(const [n] of xml.matchAll(/<node [^>]*>|<\/node>/g)) {
		if(n === '</node>') { around.pop(); continue; }
		const get = k => plain((new RegExp(` ${k}="([^"]*)"`).exec(n) || [])[1] || '');
		const [left, top, right, bottom] = get('bounds').match(/\d+/g).map(Number);
		every.push({ id: get('resource-id').split('/')[1], text: get('text'), about: get('content-desc'), checked: get('checked') === 'true', focused: get('focused') === 'true', focusable: get('focusable') === 'true', selected: get('selected') === 'true',
			scrolls: around.includes(true), left, top, right, bottom, x: (left + right) >> 1, y: (top + bottom) >> 1 });
		if(!n.endsWith('/>')) around.push(get('scrollable') === 'true');
	}
	const all = every.filter(n => n.right > n.left && n.bottom > n.top); // what is further down in a page can be there too, without a place
	// "System UI isn't responding", because the emulator cannot keep up. Phones before Android 9 always say so.
	const wait = SLOW > 1 && all.find(n => n.id === 'aerr_wait');
	if(!wait) return all;
	await tap(wait);
	return [];
}
const matching = what => typeof what === 'string' ? n => n.id === what : what;
/** Waits for something on the screen, by its id or by a test. */
const find = (name, what, seconds = 20) => until(`${name} is on the screen`, seconds, async () => (await screen()).find(matching(what)));
/** The same for something that may be further down, or further up. It looks down first, and turns round where nothing moves any more. */
const reach = (name, what, up = false) => {
	let before = '';
	return until(`${name} is reached`, 40, async () => {
		const all = await screen(), n = all.find(matching(what)), h = Math.max(...all.map(n => n.bottom));
		// What is only half there could be under something else. What does not scroll, like the buttons of a sheet, never is.
		if(!all.length || (n && (!n.scrolls || (n.top > h * .1 && n.bottom < h * .9)))) return n;
		const now = JSON.stringify(all), x = Math.max(...all.map(n => n.right)) >> 1;
		if(now === before) {
			if(n) return n; // it is at the very top or bottom of its page
			up = !up;
		}
		before = now;
		await shell(`input swipe ${x} ${((n ? n.top <= h * .1 : up) ? [.4, .7] : [.7, .4]).map(y => Math.round(h * y)).join(` ${x} `)} 500`);
	});
};
const tap = n => shell(`input tap ${n.x} ${n.y}`);

/**
 * Where a part of the app is, by its id: the first one that can be seen. Unlike screen(), this works while things are
 * moving, but there are no texts in it. It is the place inside of its window, so the windows must not move: see stand().
 */
async function place(id) {
	const around = [];
	for(const line of (await shell('dumpsys activity top')).split('\n')) {
		const m = /^( *)[\w.$]+\{\w+ (\w)\S* \S+ (-?\d+),(-?\d+)-(-?\d+),(-?\d+)(?: #\w+ \w+:id\/(\w+))?/.exec(line);
		if(!m) continue;
		while(around.length && around[around.length - 1].depth >= m[1].length) around.pop();
		const out = around[around.length - 1] || { left: 0, top: 0, seen: true };
		const n = { depth: m[1].length, seen: out.seen && m[2] === 'V', left: out.left + Number(m[3]), top: out.top + Number(m[4]), right: out.left + Number(m[5]), bottom: out.top + Number(m[6]) };
		around.push(n);
		if(n.seen && m[7] === id) return Object.assign(n, { x: (n.left + n.right) >> 1, y: (n.top + n.bottom) >> 1 });
	}
}
/**
 * Has windows appear where they belong. Otherwise Android lets them slide in, and whatever passes by underneath is touched.
 * What moves inside of the app still does. Resolves to a function that has everything as it was again.
 */
async function stand() {
	const names = ['window_animation_scale', 'transition_animation_scale'], before = [];
	for(const name of names) {
		before.push((await shell(`settings get global ${name}`)).trim());
		await shell(`settings put global ${name} 0`);
		assert.strictEqual(Number((await shell(`settings get global ${name}`)).trim()), 0, name);
	}
	return async () => {
		for(const [i, name] of names.entries()) await shell(/^[\d.]+$/.test(before[i]) ? `settings put global ${name} ${before[i]}` : `settings delete global ${name}`);
	};
}
const isText = text => n => n.text === text;
const isAbout = about => n => n.about === about;

/** What is in the field that has the focus is replaced. */
const type = value => shell(`input keyevent KEYCODE_MOVE_END ${'KEYCODE_DEL '.repeat(5)} && input text ${quote(value)}`);

/** The keyboard of the phone would be in front of what is tapped next. Many emulators have none. */
const hideKeyboard = async () => { if(/mInputShown=true/.test(await shell('dumpsys input_method'))) await back(); };

/**
 * The picture on the screen: its size, and at(x, y) for the colour of a pixel. If the player is there, film says where
 * it shows its picture. That works while things are moving too.
 */
async function pixels() {
	// Whoever stops reading early gets a complaint from Android 8, in front of everything else.
	const out = await adb('exec-out', `echo "$(dumpsys activity top | grep -F 'app:id/screen}' | head -n 1)"; screencap`);
	const cut = out.indexOf(10) + 1, raw = out.subarray(cut), w = raw.readUInt32LE(0), h = raw.readUInt32LE(4), head = raw.length - w * h * 4;
	const place = / (\d+),(\d+)-(\d+),(\d+) /.exec(out.toString('latin1', 0, cut));
	const [left, top, right, bottom] = place ? place.slice(1).map(Number) : [];
	return {
		w, h, at: (x, y) => { const i = head + (y * w + x) * 4; return [raw[i], raw[i + 1], raw[i + 2]]; },
		film: place && { left, top, right, bottom, at: (x, y) => { const i = head + (Math.round(top + (bottom - top) * y) * w + Math.round(left + (right - left) * x)) * 4; return [raw[i], raw[i + 1], raw[i + 2]]; } }
	};
}

const SHARED = '/data/user_de/0/com.android.shell/files/bugreports';
/** Puts a file on the phone like one of another app, and returns the address under which that one can share it. */
async function provide(file) {
	const name = path.basename(file);
	await shell(`mkdir -p ${SHARED}`);
	await adb('push', file, `${SHARED}/${name}`);
	return `content://com.android.shell/bugreports/${encodeURIComponent(name)}`;
}

/** Turns the phone on its side, or back. */
async function turn(sideways) {
	await shell(`settings put system accelerometer_rotation 0; settings put system user_rotation ${sideways ? 1 : 0}`);
	await until(sideways ? 'the phone is turned' : 'the phone is upright again', 20, async () => { const { w, h } = await pixels(); return sideways ? w > h : w < h; });
}

/** Takes every network away, or gives them back. Android 8 lets only root switch Wi-Fi off. */
async function networks(on) {
	const how = on ? 'enable' : 'disable';
	await shell(`su 0 svc wifi ${how} 2>/dev/null || svc wifi ${how}; svc data ${how}`);
	await until(`there is ${on ? 'a' : 'no'} network`, 20, async () => /Active default network: none/.test(await shell('dumpsys connectivity')) !== on);
}

module.exports = { APP, SLOW, log, sleep, adb, shell, quote, version, press, back, front, start, icon, inFront, stopped, keepScreenshots, screenshot, evidence, until, screen, find, reach, place, stand, tap, isText, isAbout, type, hideKeyboard, pixels, provide, turn, networks };
