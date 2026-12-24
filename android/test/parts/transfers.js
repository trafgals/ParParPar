"use strict";

// Uploads and downloads on the phone. What it uploads is checked with the JavaScript version, byte for byte.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dmid = require('../../../lib/dmid');
const { APP, SLOW, log, sleep, adb, shell, quote, version, press, back, front, icon, screenshot, until, screen, find, reach, place, tap, isText, isAbout, pixels, provide, networks } = require('../support/phone');
const { VIDEO, COLOURS, PLACE, near, padded, withPlace, photo } = require('../support/film');
const { fill, save, media, playing } = require('./watching');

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
	return i >= 0 && all.slice(i).find(n => n.id === 'state' && pattern.test(n.text));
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
	await shell(`am start -W -a android.intent.action.SEND -t ${type} -d ${quote(address)} --eu android.intent.extra.STREAM ${quote(address)} --grant-read-uri-permission -n ${APP}/.Upload`);
}

/** The link in the clipboard, by way of the app's own field. */
async function pasted() {
	await tapPlace('tab_watch');
	await tap(await find('the field for links', 'link'));
	await shell('input keyevent 279'); // paste
	return (await until('the link is in the field', 20, async () => (await screen()).find(n => n.id === 'link' && n.text.startsWith('magnet:?xt=urn:dmid:')))).text;
}

/** What somebody gets who downloads it with the command line tool. */
async function fetched({ mock, dir, login }, text) {
	const pool = new dmid.Pool(mock.config(Object.assign({ connections: 1 }, login))), out = path.join(dir, 'fetched');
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
	const { mock, dir, login } = t, name = 'low tide, no. 2.mp4', file = path.join(dir, name);
	padded(file, 6 << 20);
	await share(file);
	// It is not known yet where to.
	await tap(await find('the way to the settings', isText('Enter it')));
	const groups = () => until('the field for groups has the focus', 20, async () => (await screen()).some(n => n.id === 'groups' && n.focused));
	await groups();
	// The phone may end the app before that is entered. It still knows then what was to be uploaded: review 6490821420.
	await press('HOME');
	await until('the phone has ended the app', 20, async () => {
		await shell(`am kill --user 0 ${APP}`); // without a user, Android 8 does nothing
		return !(await shell(`pidof ${APP} || true`)).trim();
	});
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
	mock.opts.latency = 300;
	const posted = mock.count.POST;
	await tap(await reach('the button', isText('Upload')));
	await until('it is on its way', 60, async () => {
		await mobile();
		return mock.count.POST > posted + 5;
	});
	mock.opts.latency = 60000; // no more answers, or a fast phone would be done before this has found the button
	await screenshot('31-uploading');
	await tapPlace('first');
	const paused = await state(name, /^Paused at \d+%$/, 20);
	await rests('nothing is sent while it is paused', () => mock.count.POST);
	log(paused.text);
	await screenshot('32-paused');
	mock.opts.latency = 0;
	await tap(await find('the button', isText('Continue')));
	const done = await state(name, /^Uploaded/, 300);
	log(JSON.stringify(done.text));
	assert.match(done.text, /^Uploaded · 6\.\d+ MB · with \d+p/);
	await screenshot('33-uploaded');

	// Whoever gets the link can use it: with the command line tool …
	await tap(await find('the button that copies the link', 'first'));
	const text = await pasted(), link = dmid.link.parse(text), pool = new dmid.Pool(mock.config(Object.assign({ connections: 1 }, login)));
	assert.strictEqual(link.dn, name);
	const { versions, stills } = await dmid.versions.fetchList(link, [pool], true).finally(() => pool.close());
	assert.ok((await fetched(t, text)).equals(fs.readFileSync(file)), 'it is the same, byte for byte');
	assert.strictEqual(versions.length, 1);
	assert.ok(versions[0].bitrate < 1100000 && versions[0].height === 180 && versions[0].width === 320, JSON.stringify(versions[0]));
	assert.ok(stills.at.length > 15, 'still pictures');
	const small = await fetched(t, dmid.link.format(versions[0].link));
	assert.ok(small.length < 3 << 20 && small.indexOf('moov') < small.indexOf('mdat'), 'a small version that can be played from its beginning');
	log(`the same file, with a small version of ${small.length} bytes and ${stills.at.length - 1} stills`);
	// … and with the app.
	await press('ENTER');
	await playing('what was uploaded');
	await media('PAUSE');
	await screenshot('34-watched');
	await back();
	assert.ok(!(await until('the list is there', 20, async () => { const all = await screen(); return all.some(n => n.id === 'link') && all; })).some(n => n.id === 'error'), 'the field takes the link once');
	t.uploaded = text;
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
	const at = await screen(), copy = at.slice(at.findIndex(n => n.id === 'name' && n.text === 'beach.mp4')).find(n => n.id === 'first');
	await tap(copy);
	const clean = await fetched(t, await pasted()), original = fs.readFileSync(VIDEO);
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
		await tap(await find('its menu', isAbout('Details of gulls.jpg')));
		await tap(await find('the way off the list', isText('Take it off the list')));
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
	const ended = await shell(`su 0 kill -9 ${pid} && echo ended`).catch(() => '');
	if(/ended/.test(ended)) {
		await until('the app is gone', 20, async () => (await shell(`pidof ${APP} || true`)).trim() !== pid);
		await sleep(500);
		asked = mock.count.BODY;
		await until('it goes on by itself', 90, () => mock.count.BODY > asked + 2);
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

const steps = { uploads, located, photos, nothing, downloads };
async function transfers(t) {
	for(const step of Object.values(steps)) await step(t);
}

module.exports = { wish, transfers, steps };
