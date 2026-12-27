"use strict";

// Uploads and downloads on the phone. What it uploads is checked with the JavaScript version, byte for byte.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const dmid = require('../../../lib/dmid');
const { APP, SLOW, log, sleep, adb, shell, quote, version, press, back, front, start, icon, screenshot, until, screen, find, reach, place, tap, isText, isAbout, pixels, provide, networks } = require('../support/phone');
const { VIDEO, SOUNDS, COLOURS, PLACE, near, padded, withPlace, photo } = require('../support/film');
const { fill, save, media, playing } = require('./watching');
const { parts, checked, askFor, everyDay, settings } = require('./care');

const GROUP = 'alt.binaries.test';
/** Texts are only to be had while nothing moves. This is where it does. */
const tapPlace = async id => tap(await until(`"${id}" is there`, 20, () => place(id)));
/** Without Wi-Fi the app waits, and offers to use mobile data. */
const mobile = async () => {
	const button = await place('notice_button');
	if(!button) return;
	await tap(button);
	log('uses mobile data');
};
const state = (name, pattern, seconds) => until(`${name}: ${pattern}`, seconds, async () => {
	const all = await screen(), i = all.findIndex(n => n.id === 'name' && n.text === name);
	if(all.some(isText('Use mobile data'))) await mobile();
	// Only its own, and not that of the next one in the list.
	const rest = i < 0 ? [] : all.slice(i), end = rest.findIndex((n, k) => k > 0 && n.id === 'name');
	return rest.slice(0, end < 0 ? undefined : end).find(n => n.id === 'state' && pattern.test(n.text));
});
/** The number stays the same for a while. */
async function rests(what, count) {
	const before = count();
	await sleep(3000);
	assert.strictEqual(count(), before, what);
}

/** Shares a file with the app, as a gallery would. */
async function share(file, type = 'video/mp4') {
	const address = await provide(file);
	await start(`-a android.intent.action.SEND -t ${type} -d ${quote(address)} --eu android.intent.extra.STREAM ${quote(address)} --grant-read-uri-permission -n ${APP}/.Upload`);
}

/** Begins the upload that the app asks about, and pauses it when a part of it has been sent. */
async function halfway(mock, name, shot) {
	mock.opts.latency = 300;
	const posted = mock.count.POST;
	await tap(await reach('the button', isText('Upload')));
	await until('it is on its way', 60, async () => {
		await mobile();
		return mock.count.POST > posted + 5;
	});
	mock.opts.latency = 60000; // no more answers, or a fast phone would be done before this has found the button
	await screenshot(shot);
	await tapPlace('first');
	log((await state(name, /^Paused at \d+%$/, 20)).text);
}

/** The phone needs the room for something else, and ends the app while nobody looks at it. */
async function end() {
	await press('HOME');
	await until('the phone has ended the app', 20, async () => {
		await shell(`am kill --user 0 ${APP}`); // without a user, Android 8 does nothing
		return !(await shell(`pidof ${APP} || true`)).trim();
	});
}

/** The link of an upload that is done, by way of its button and the app's own field for links. */
async function linkOf(name) {
	const all = await screen();
	await tap(all.slice(all.findIndex(n => n.id === 'name' && n.text === name)).find(n => n.id === 'first'));
	await tapPlace('tab_watch');
	const field = await find('the field for links', 'link');
	await tap(field);
	if(field.text.startsWith('magnet:')) await press('MOVE_END', ...Array(field.text.length).fill('DEL')); // from an earlier step
	await press('PASTE');
	const { text } = await until('the link is in the field', 20, async () => (await screen()).find(n => n.id === 'link' && n.text.startsWith('magnet:?xt=urn:dmid:')));
	// Hides the keyboard, if there is one: while it is there, the bar with the tabs is not. Since Android 16, the field does not have the focus then any more.
	await press('ESCAPE');
	return text;
}

/** What somebody gets who downloads it with the command line tool. */
async function fetched({ connect, dir }, text) {
	const pool = await connect(), out = path.join(dir, 'fetched');
	try {
		await dmid.download(dmid.link.parse(text), [pool], out, {});
		return fs.readFileSync(out);
	} finally {
		pool.close();
		fs.rmSync(out, { force: true });
	}
}

/** Whether the phone keeps the app going for the sake of uploads and downloads. */
const kept = async () => /JOB .*\.TransferJob|ServiceRecord.*\.TransferService/.test(await shell(`dumpsys jobscheduler ${APP}; dumpsys activity services ${APP}`));
/** Where the file is that is open on the page. Older phones ask, with a screen of their own. */
const saves = async old => old && tap(await find('the button that saves it', n => /^save$/i.test(n.text)));
const saved = (name, old) => quote(`/sdcard/Download/${old ? '' : 'DMID/'}${name}`);

/** A download that somebody wants before there is a news server. It begins when they have entered one: review 6490821420. */
async function wish(t) {
	const old = await version() < 29, name = 'colours.mp4';
	await shell(`rm -f ${saved(name, old)}`);
	await icon(); // for the first time
	await find('the field for links', 'link');
	await t.open(t.colours.text);
	await find('the server form', 'host');
	await back();
	const ask = async () => {
		await tap(await find('its menu', isAbout(`Details of ${name}`)));
		await tap(await find('the download', isText('Download (193 kB)')));
	};
	await ask();
	await fill(t, t.login.pass);
	await save();
	await until('that is saved', 30, async () => (await screen()).some(n => n.id === 'status' && /^Saved\. The server/.test(n.text)));
	await back();
	await saves(old);
	await tapPlace('tab_downloads');
	await state(name, /^Saved · 193 kB$/, 60);
	assert.ok((await adb('exec-out', `cat ${saved(name, old)}`)).equals(fs.readFileSync(VIDEO)), 'what was lost has been repaired');
	log('downloaded as soon as there was a server');
}

async function uploads(t) {
	const { mock, dir } = t, name = 'low tide, no. 2.mp4', file = path.join(dir, name);
	padded(file, 6 << 20);
	await share(file);
	// It is not known yet where to.
	await tap(await find('the way to the settings', isText('Enter it')));
	const groups = () => until('the field for groups has the focus', 20, async () => (await screen()).some(n => n.id === 'groups' && n.focused));
	await groups();
	// The phone may end the app before that is entered. It still knows then what was to be uploaded: review 6490821420.
	await end();
	await icon(); // shows the settings again, as they were left
	await groups();
	await shell(`input text ${GROUP}`);
	await press('ENTER');
	const status = await until('that is saved', 30, async () => (await screen()).find(n => n.id === 'status' && /^Saved/.test(n.text)));
	assert.strictEqual(status.text, 'Saved. The server answers and accepts the login.');
	await back();

	const sheet = await until('the app asks how to upload it', 30, async () => { const all = await screen(); return all.some(n => n.id === 'size_480') && all; });
	assert.ok(sheet.some(isText(name)));
	assert.deepStrictEqual(sheet.filter(n => n.checked).map(n => n.text), ['480p', 'Still pictures', 'Normal']);
	await screenshot('30-upload');
	await halfway(mock, name, '31-uploading');
	await rests('nothing is sent while it is paused', () => mock.count.POST);
	await screenshot('32-paused');
	mock.opts.latency = 0;
	await tap(await find('the button', isText('Continue')));
	const done = await state(name, /^Uploaded/, 300);
	log(JSON.stringify(done.text));
	assert.match(done.text, /^Uploaded · 6\.\d+ MB · with \d+p/);
	await screenshot('33-uploaded');

	// Whoever gets the link can use it: with the command line tool …
	const text = t.uploaded = await linkOf(name), link = dmid.link.parse(text), pool = await t.connect();
	assert.strictEqual(link.dn, name);
	const { versions, stills } = await dmid.versions.fetchList(link, [pool], true).finally(() => pool.close());
	assert.ok((await fetched(t, text)).equals(fs.readFileSync(file)), 'it is the same, byte for byte');
	assert.strictEqual(versions.length, 1);
	assert.ok(versions[0].bitrate < 1100000 && versions[0].height === 180 && versions[0].width === 320, JSON.stringify(versions[0]));
	assert.ok(stills.at.length > 15, 'still pictures');
	const small = await fetched(t, dmid.link.format(versions[0].link)), boxes = [];
	for(let at = 0; at < small.length; at += small.readUInt32BE(at) === 1 ? Number(small.readBigUInt64BE(at + 8)) : small.readUInt32BE(at)) boxes.push(small.toString('latin1', at + 4, at + 8));
	assert.deepStrictEqual(boxes, ['ftyp', 'moov', 'mdat'], 'a small version that can be played from its beginning, without unused room');
	log(`the same file, with a small version of ${small.length} bytes and ${stills.at.length - 1} stills`);
	// … and with the app.
	await tap(await find('the button', 'go'));
	await playing('what was uploaded');
	await media('PAUSE');
	await screenshot('34-watched');
	await back();
	assert.ok(!(await until('the list is there', 20, async () => { const all = await screen(); return all.some(n => n.id === 'link') && all; })).some(n => n.id === 'error'), 'the field takes the link once');
}

/** What has gone missing is put back when somebody asks for a check, and once a day without that. */
async function care(t) {
	const { mock, uploaded } = t, name = 'low tide, no. 2.mp4', { lose, whole } = parts(mock, uploaded);
	await tapPlace('tab_uploads');
	await checked(name, /^Not checked yet$/, 20); // cubic review 6503378412 P2
	lose(3);
	await askFor(name);
	log(JSON.stringify((await checked(name, /^3 missing parts were put back\. Last check: \w/, 60)).text));
	assert.ok(whole(), 'all of it is on the server again');
	await screenshot('34-checked');

	await press('HOME');
	if(await everyDay(end)) {
		lose(1);
		await shell(`cmd jobscheduler run -f ${APP} 2`);
		await until('what was missing is there again', 60, whole);
		await until('nothing keeps the app going any more', 20, async () => !/CareJob/.test(await shell(`dumpsys activity services ${APP}`)));
		await front();
		await checked(name, /^1 missing part was put back\. Last check: \w/, 20);
		log('put back what was missing, although nobody had opened the app');
	} else await front();
	await settings();
}

/** The list of small versions says which sound tracks the original has, or nobody could choose one (cubic review 5057883469). */
async function dubbed(t) {
	const name = 'two sounds.mp4', file = path.join(t.dir, name);
	padded(file, 6 << 20, SOUNDS); // or it would be small enough as it is
	await share(file);
	await tap(await reach('the button', isText('Upload')));
	await state(name, /^Uploaded · .* · with \d+p/, 300);
	const pool = await t.connect(), list = await dmid.versions.fetchList(dmid.link.parse(await linkOf(name)), [pool], true).finally(() => pool.close());
	assert.ok(list, 'its small version can be found');
	const { versions, original } = list;
	assert.deepStrictEqual([original.audio.map(a => a.language), versions.map(v => v.audio.length)], [['en', 'de'], [0]]);
	log('told which sound tracks a video has');
}

/** A video that says where it was filmed. */
async function located(t) {
	const beach = path.join(t.dir, 'beach.mp4');
	withPlace(beach);
	await share(beach);
	await reach('that it says so', isText('Your video says where it was filmed'));
	assert.ok((await reach('the switch', 'clean')).checked);
	await screenshot('35-located');
	await tap(await reach('the button', isText('Upload')));
	await state('beach.mp4', /^Uploaded/, 120);
	const clean = await fetched(t, await linkOf('beach.mp4')), original = fs.readFileSync(VIDEO);
	assert.ok(fs.readFileSync(beach).includes(PLACE) && !clean.includes(PLACE), 'the place is left out');
	assert.ok(clean.includes(original.subarray(original.indexOf('mdat') + 4)), 'picture and sound are the same');
	log('left out where it was filmed');
}

/**
 * A photo that lies on its side in the file. It has a picture in the list, and that is the right way up. It is taken off
 * the list and comes back (review 6490821420), without a way to tell how it should be turned (review 6492710611).
 */
async function photos({ dir }) {
	const gulls = path.join(dir, 'gulls.jpg');
	for(const again of [false, true]) {
		photo(gulls, again);
		await share(gulls, 'image/jpeg');
		await tap(await reach('the button', isText('Upload')));
		await state('gulls.jpg', /^Uploaded/, 60);
		await until(`its picture is there, first red, then blue, from ${again ? 'left to right' : 'top to bottom'}`, 20, async () => {
			const rows = await screen(), cover = rows.slice(0, rows.findIndex(n => n.id === 'name' && n.text === 'gulls.jpg')).reverse().find(n => n.id === 'cover');
			if(!cover) return;
			const { at: pixel } = await pixels(), at = (x, y) => pixel(Math.round(cover.left + (cover.right - cover.left) * x), Math.round(cover.top + (cover.bottom - cover.top) * y));
			return [.25, .75].every(x => [.25, .75].every(y => near(at(x, y), COLOURS[(again ? x : y) < .5 ? 0 : 2], 40)));
		});
		if(again) break;
		await screenshot('36-photo');
		// All of its button can be pressed, up to its end: review 6494916662.
		const menu = await find('its menu', isAbout('Details of gulls.jpg'));
		assert.strictEqual(menu.right - menu.left, menu.bottom - menu.top, 'nothing is cut off');
		await tap({ x: menu.right - 3, y: menu.y });
		await tap(await find('the way off the list', isText('Take it off the list')));
		await find('the question', isText('Take “gulls.jpg” off the list?'));
		await tap(await find('the answer', isText('Remove from this list')));
		await until('it is gone', 20, async () => { const all = await screen(); return all.some(n => n.id === 'tab_uploads') && !all.some(isText('gulls.jpg')); });
	}
	log('a photo has its picture');
}

/** The app does not keep hold of what it cannot upload: review 6490821420. */
async function nothing({ dir }) {
	const file = path.join(dir, 'empty.mp4');
	fs.writeFileSync(file, '');
	await share(file);
	await find('why not', isText('empty.mp4 is empty.'));
	const open = await shell(`su 0 ls -l /proc/$(pidof ${APP})/fd`).catch(() => '');
	if(/ -> /.test(open)) assert.ok(!open.includes('empty.mp4'), 'the file is closed');
	else log('not tested on this phone: whether the file is closed');
	await tap(await find('the button', isText('Close')));
	await front();
}

/**
 * A file that somebody chooses with the phone's own app for that. It is gone before all of it was sent. Its menu leads to
 * the same way out as its button, and not just to another try: review 6494024400.
 */
async function chosen(t) {
	const { mock, dir } = t, name = 'terns.jpg', file = path.join(dir, name), there = `/sdcard/Download/${name}`;
	photo(file);
	fs.appendFileSync(file, crypto.randomBytes(5 << 20)); // several parts
	// Some test images have no app for it. Then another one shares the file, and nothing can be chosen again.
	const chooser = !/No activity/.test(await shell("cmd package resolve-activity --brief -a android.intent.action.OPEN_DOCUMENT -c android.intent.category.OPENABLE -t '*/*'"));
	const put = async () => {
		await adb('push', file, there);
		await shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${there}`);
	};
	const choose = async () => tap(await find('the file', isText(name), 40));
	if(chooser) {
		await put();
		await front();
		await tapPlace('tab_uploads');
		await tap(await find('the button', 'choose'));
		await choose();
	} else await share(file, 'image/jpeg');
	await halfway(mock, name, '37-chosen');
	if(chooser) await shell(`rm ${there}`);
	else {
		// What was shared can be read until the app is closed for good, even if the phone has ended it meanwhile and the file is gone.
		await shell(`am force-stop ${APP}`);
		await icon();
		await find('its first page', 'link');
		await tapPlace('tab_uploads');
	}
	mock.opts.latency = 0;
	await tap(await find('the button', isText('Continue')));
	await state(name, chooser ? /^The file is not there any more\.$/ : /^The phone does not let this app read the file any more\.$/, 30);

	const menu = async way => {
		await tap(await find('its menu', isAbout(`Details of ${name}`)));
		const all = await until('the menu is there', 20, async () => { const all = await screen(); return all.some(isText('Cancel it')) && all; });
		assert.ok(!all.some(n => n.text === 'Continue' || n.text === 'Try again'), 'it does not offer what cannot work');
		return all.find(isText(way));
	};
	const cancel = async answer => {
		await tap(await menu('Cancel it'));
		await find('the question', isText(`Cancel “${name}”?`));
		await screenshot('38-cancel');
		await tap(await find('the answer', isText(answer)));
	};
	await cancel('Keep it');
	if(chooser) await put();
	await tap(await menu('Choose the file again'));
	if(!chooser) {
		await cancel('Cancel it');
		await until('it is gone', 20, async () => { const all = await screen(); return all.some(n => n.id === 'tab_uploads') && !all.some(isText(name)); });
		return log('a lost file has to be chosen again. Not tested: this phone has no app to choose files with');
	}
	await choose();
	await state(name, /^Uploaded/, 60);
	const link = await linkOf(name), same = async () => assert.ok((await fetched(t, link)).equals(fs.readFileSync(file)), 'it is the same, byte for byte');
	await same();
	log('a lost file can be chosen again');

	// When more goes missing than the repair data can bring back, the file still can, also after the phone has ended the app.
	const { lose } = parts(mock, link);
	await press('HOME');
	await end();
	await icon();
	await tap(await until('the first page is there', 20, () => place('tab_uploads')));
	lose(8);
	await askFor(name);
	await checked(name, /^8 missing parts were put back\./, 60);
	await same();
	log('the file has brought back what was lost');
	// If it is not where it was, it has to be chosen again.
	await shell(`rm ${there}`);
	lose(8);
	await askFor(name);
	log(JSON.stringify((await checked(name, /^\d\.\d+ MB of it are lost\. Last check: \w[^\n]*\nThe original file can bring that back/, 60)).text));
	await screenshot('39-lost');
	await put();
	await tap(await find('the way to repair it', isText('Choose the original')));
	await choose();
	await checked(name, /^8 missing parts were put back\./, 60);
	await same();
	log('the file has brought it back after it was chosen again');
}

async function downloads({ mock, dir, open, uploaded }) {
	const file = path.join(dir, 'low tide, no. 2.mp4'), name = 'low tide, no. 2.mp4', old = await version() < 29;
	const notes = () => shell('dumpsys notification --noredact');
	const same = async () => assert.ok((await adb('exec-out', `cat ${saved(name, old)}`)).equals(fs.readFileSync(file)), 'it is the same, byte for byte');
	await shell(`rm -f ${saved(name, old)}`);
	await open(uploaded);
	await playing();
	await media('PAUSE');
	mock.opts.rate = 250000 / SLOW; // there has to be enough time for all of this before it is done
	const button = await find('the download button', n => n.id === 'download' && /^Download original \(6\.\d+ MB\)$/.test(n.text));

	// Without a network it waits, and the phone is to wake the app when there is one. Not if it is paused: review 6490821420.
	await networks(false);
	try {
		await sleep(1000); // until the app has heard of it
		await tap(button);
		await saves(old);
		await until('the phone is asked to keep the app going', 20, kept);
		// It must not wait longer each time that the network was gone: it would be hours in the end.
		if(await version() >= 34) assert.match(await shell(`dumpsys jobscheduler ${APP}`), /JOB [^\n]*\.TransferJob\n(?:(?!JOB )[^])*?Backoff: policy=0 initial=\+10s0ms/);
		await tap(await find('the way to the list', n => n.id === 'download' && n.text === 'The download is waiting'));
		await state(name, /^Waiting for a network/, 20);
		await tapPlace('first');
		await state(name, /^Paused/, 20);
		await until('the phone is not asked any more', 20, async () => !await kept());
		log('nothing goes on while it is paused');
	} finally { await networks(true); }
	let asked = mock.count.BODY;
	await tapPlace('first');
	await until('it is on its way', 60, async () => {
		await mobile();
		return mock.count.BODY > asked + 2;
	});
	await screenshot('40-downloading');

	// It goes on when the app is left, …
	await press('HOME');
	await until('the phone says so', 30, async () => (await notes()).includes(`Downloading ${name}`));
	asked = mock.count.BODY;
	await until('it goes on in the background', 30, () => mock.count.BODY > asked + 2);
	log('goes on in the background');
	// … and when the phone has ended it.
	const pid = (await shell(`pidof ${APP}`)).trim();
	// It stands still first. So whatever is asked for later comes from a new process, however soon the phone starts that.
	const still = await shell(`su 0 kill -STOP ${pid} && echo still`).catch(() => '');
	if(/still/.test(still)) {
		await sleep(500);
		asked = mock.count.BODY;
		await shell(`su 0 kill -9 ${pid}`);
		const goes = () => mock.count.BODY > asked;
		const service = await version() < 34; // which the phone starts again by itself, but not always at once
		await until('it goes on by itself', service ? 90 : 30, goes).catch(async e => {
			log(`the server has seen ${JSON.stringify(mock.count)}, and has ${mock.sockets.size} connections`);
			if(service) throw e;
			// The job is on the phone's list again, ready to start. But newer phones look at that list only when something
			// happens, such as another app using the network, and on this one nothing does. So it is told to look. "-s" is
			// for: only if the job may start.
			log(`the phone looks at its jobs: ${(await shell(`cmd jobscheduler run -s ${APP} 1 2>&1 || true`)).trim()}`);
			await until('it goes on when the phone looks at its jobs', 60, goes);
		});
		log('goes on after the phone has ended the app');
	} else log('not tested: the app cannot be ended from outside on this phone');

	mock.opts.rate = 0;
	await until('the phone says that it is saved', 120, async () => { const all = await notes(); return all.includes('Saved on this phone') && !all.includes(`Downloading ${name}`); });
	await same();
	await front();
	await tapPlace('tab_downloads');
	const done = await state(name, /^Saved · 6\.\d+ MB$/, 20);
	log(JSON.stringify(done.text));
	await until('nothing keeps the app going any more', 20, async () => !await kept());
	const way = await find('the way to open it', isText('Open'));
	await screenshot('41-downloaded');

	// Somebody has deleted it with another app. It can be downloaded again: review 6490821420.
	await shell(`rm ${saved(name, old)}`);
	await tap(way);
	await find('what happened', isText('The file is not there any more.'));
	await screenshot('42-gone');
	await tap(await find('the way to get it back', isText('Download again')));
	await saves(old);
	await until('it is there again', 60, async () => (await shell(`ls -l ${saved(name, old)} 2>/dev/null || true`)).includes(String(fs.statSync(file).size)));
	await state(name, /^Saved · 6\.\d+ MB$/, 60);
	await same();
	log('downloaded again');
	await tapPlace('tab_watch');
}

// "uploads" comes first: it enters the newsgroup, and what it has uploaded is downloaded later.
module.exports = { wish, tapPlace, state, saves, saved, steps: { uploads, care, dubbed, located, photos, nothing, chosen, downloads } };
