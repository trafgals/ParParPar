"use strict";

// Whole folders in a library, and libraries as folders in the phone's own app for files: other apps can open what is in
// there too, and it comes from Usenet while they read it.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const dmid = require('../../../lib/dmid');
const { APP, log, sleep, adb, shell, quote, version, press, back, icon, screenshot, until, screen, find, reach, tap, isText, isAbout, type, hideKeyboard } = require('../support/phone');
const { VIDEO, PHOTO } = require('../support/film');
const { media, playing } = require('./watching');
const { tone, heard, plays } = require('./music');
const { tapPlace, state, saves, saved } = require('./transfers');

const FILES = `content://${APP}.libraries`;
const sha = data => crypto.createHash('sha256').update(data).digest('hex');

/** What another app that the phone's user has let in can ask. This test is let in as root, which not all phones allow. */
async function ask(uri) {
	const out = await shell(`su 0 content query --uri ${quote(uri)}`);
	return out.split(/^Row: \d+ /m).slice(1).map(row => Object.fromEntries(row.trim().split(/, (?=\w+=)/).map(f => [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)])));
}

module.exports = async ({ mock, dir, connect, open, posting }) => {
	const { curate } = dmid, root = path.join(dir, 'archive'), file = path.join(dir, 'archive.json');
	const put = (name, data) => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), data);
		return data;
	};
	const film = put('Trips/2026/clip 1.mp4', fs.readFileSync(VIDEO)), notes = put('Trips/2026/notes.txt', 'High tide at 6:12.\n');
	put('Trips/2026/clip 2.mp4', film);
	put('Trips/2026/arrival.txt', 'Gate 4\n'); // is stored together with the picture
	put('Trips/2026/beach.jpg', fs.readFileSync(PHOTO));
	put('Trips/2026/nothing.txt', '');
	put('Sounds/one.wav', tone(20, 220));
	put('Sounds/two.wav', tone(60, 330));
	for(let i = 1; i <= 5200; i++) put(`Readings/sensor ${i}.csv`, `time,height\n${i},${i * 7}\n`); // more than a folder shows at once
	put('Readings/a first.wav', tone(20, 220));
	put('Readings/z last.wav', tone(60, 330));
	await curate.create(file, { title: 'Archive' });
	const library = await curate.load(file);
	curate.addFolder(library, file, root, 'Reef');
	await curate.save(file, library);
	const publish = async () => {
		const pool = await connect();
		// The films are uploads of their own, the rest is packed.
		await curate.publish(file, { post: pool, read: [pool], posting, verifyDelays: [5, 10] }, { sizes: { big: 100000, pack: { bytes: 1000000, files: 1000 } } });
		pool.close();
	};
	await publish();
	const link = dmid.link.formatLibrary(curate.linkOf(await curate.load(file)));

	const shown = (what, ...wanted) => until(what, 60, async () => {
		const there = (await screen()).filter(n => n.text).map(n => n.text);
		return wanted.every(t => there.some(s => t instanceof RegExp ? t.test(s) : s === t)) && there;
	});
	const go = async name => tap(await reach(name, isText(name)));
	/** One page back, and not further before it is there: a key that comes while the phone is still busy with the page before is lost. */
	const up = async (...wanted) => { await back(); await shown(`${wanted[0]} is there again`, ...wanted); };
	// A picture with a link of its own: others can have it, but no TV can show it. cubic review 5120623621
	const pool = await connect();
	fs.writeFileSync(path.join(dir, 'gull.jpg'), fs.readFileSync(PHOTO));
	const gull = (await dmid.upload({ file: path.join(dir, 'gull.jpg'), post: pool, read: [pool], posting, verifyDelays: [5, 10] })).link;
	pool.close();
	await open(typeof gull === 'string' ? gull : dmid.link.format(gull));
	await until('its page is there', 60, async () => (await screen()).some(n => n.id === 'title' && n.text === 'gull.jpg'));
	await reach('the way to others', isText('Share link'));
	assert.ok(!(await screen()).some(isText('Send to my TV')), 'a TV cannot show it');

	await open(link);
	await shown('it only has folders', 'Archive', 'Folders', '5,210 files');
	await screenshot('70-folders');
	await go('Folders');
	await go('Reef');
	const top = await shown('its folders are there', 'Readings', 'Sounds', 'Trips', '3 entries');
	assert.ok(top.indexOf('Readings') < top.indexOf('Trips'));
	assert.ok(!top.includes('Send to my TV'), 'this is for the whole library. cubic review 5120623600');
	await go('Trips');
	await go('2026');
	const files = await shown('its files are there', 'beach.jpg', 'clip 1.mp4', 'notes.txt', '6 entries');
	assert.ok(files.indexOf('clip 1.mp4') < files.indexOf('clip 2.mp4'));
	await screenshot('71-files');

	await go('clip 1.mp4');
	await playing('a film in a folder');
	await media('PAUSE');
	await shown('it says where it is', 'clip 1.mp4', 'Folder', 'Reef/Trips/2026');
	// The phone ends the app while somebody does something else. It still knows what comes next. cubic review 5065156382
	await press('HOME');
	await until('the phone has ended the app', 20, async () => {
		await shell(`am kill --user 0 ${APP}`); // without a user, Android 8 does nothing
		return !(await shell(`pidof ${APP} || true`)).trim();
	});
	await icon();
	await tap(await find('the next one', isAbout('Next: clip 2.mp4'), 60));
	await playing('the next film');
	await media('PAUSE');
	await back();
	await tap(await reach('the picture', isText('beach.jpg')));
	const about = await until('it is shown', 30, async () => { const all = await screen(); return all.some(isAbout('Picture')) && all; });
	assert.ok(!about.some(n => /^(Share link|Send to my TV)$/.test(n.text)), 'a small file has no link of its own');
	await screenshot('72-picture');
	const old = await version() < 29;
	await shell(`rm -f ${saved('beach.jpg', old)}`);
	await tap(await find('the way to keep it', isText('Download (310 B)')));
	await saves(old);
	await tap(await reach('the empty file', isText('nothing.txt')));
	await tap(await find('its button', isText('Close')));
	await until('it has closed', 20, async () => { const all = await screen(); return all.some(isText('nothing.txt')) && !all.some(isText('Close')); });

	await up('2026', '1 entry');
	await up('Readings', 'Sounds', 'Trips', '3 entries');
	// A search that cannot be done says so, but only as long as somebody is looking for something.
	// This comes before the other search, which reads the whole list. cubic review 5065156419
	const { port } = mock;
	const outage = /^Cannot reach | closed the connection/; // the second if the app still had a connection
	await mock.stop();
	try {
		await adb('reverse', '--remove', `tcp:${port}`);
		await tap(await find('the search', 'search'));
		await type('sensor 4711');
		await hideKeyboard();
		await shown('it cannot be reached', outage);
		await tap(await find('the button that clears it', 'clear'));
		const after = await shown('all is still there', 'Readings', 'Sounds', 'Trips', '3 entries');
		assert.ok(!after.some(t => outage.test(t)), after.join('\n'));
	} finally { // all other parts need the server too
		await mock.start(port);
		await adb('reverse', `tcp:${port}`, `tcp:${port}`);
	}

	// From the top, the words are looked for in all folders below.
	await tap(await find('the search', 'search'));
	await type('trips 2.mp4'); // in the path and in the name
	await hideKeyboard();
	await shown('what fits is found', 'clip 2.mp4', '1 result', /^Reef\/Trips\/2026/);
	await screenshot('73-found');
	await tap(await find('the button that clears it', 'clear'));

	// The owner publishes another list, and nobody goes back to the page of the library. cubic review 5065118022
	put('Sounds/zero.wav', tone(5, 440));
	await press('HOME');
	await publish();
	await sleep(61000); // it does not look for one all the time
	await icon();
	await go('Sounds');
	await shown('what is new is there', 'one.wav', 'zero.wav', '3 entries');
	await go('one.wav');
	await plays('one.wav');
	await media('NEXT');
	await plays('two.wav');
	await media('PAUSE');
	await up('zero.wav', '3 entries');
	await up('Readings', 'Sounds', 'Trips');

	// A very long folder is not shown at once.
	await go('Readings');
	await shown('its beginning is there', /^The first [5-6],\d{3} entries/, 'sensor 1.csv');
	// What can be heard goes on with what has not been read yet. cubic review 5065117999
	await go('a first.wav');
	await plays('a first.wav');
	await until('the next one is known', 60, async () => { // the phone does not say what is on the screen as long as it plays
		await media('NEXT');
		await sleep(1000);
		return (await heard()).about.startsWith('z last.wav,');
	});
	await plays('z last.wav');
	await media('PAUSE');
	await up('a first.wav', 'sensor 1.csv');
	await up('Readings', 'Sounds', 'Trips');
	await up('Reef', '1 entry');
	await up('Archive', 'Folders');

	// Now in the phone's own app for files.
	const roots = () => ask(`${FILES}/root`);
	const allowed = await roots().then(all => { assert.deepStrictEqual(all, [], 'nobody has asked for that yet'); return true; }, e => {
		if(!/su: |not found|inaccessible|invalid uid/.test(e.message)) throw e;
		return false;
	});
	await assert.rejects(async () => { // the phone lets nobody in but its own app for files
		const said = await shell(`content query --uri ${FILES}/root 2>&1`);
		if(/SecurityException|Permission Denial/.test(said)) throw new Error(said);
	});
	await tap(await reach('the switch', 'in_files'));
	await until('it is on', 20, async () => (await screen()).some(n => n.id === 'in_files' && n.checked));
	await screenshot('74-in-files');
	if(allowed) {
		assert.strictEqual((await until('the phone knows of it', 20, async () => { const all = await roots(); return all.length && all; }))[0].document_id, '/');
		const inside = id => until(`${id} is there`, 60, async () => { // it may say at first that it is still being read
			const all = await ask(`${FILES}/document/${encodeURIComponent(id)}/children`);
			return all.length && all;
		});
		const names = async id => (await inside(id)).map(f => f._display_name).sort();
		const [shelf] = await inside('/');
		assert.strictEqual(shelf._display_name, 'Archive');
		assert.deepStrictEqual(await names(shelf.document_id), ['Reef']);
		assert.deepStrictEqual(await names(shelf.document_id + '/Reef'), ['Readings', 'Sounds', 'Trips']);
		const all = await inside(shelf.document_id + '/Reef/Trips/2026');
		assert.deepStrictEqual(all.map(f => [f._display_name, f._size, f.mime_type]).sort(), [['arrival.txt', '7', 'text/plain'], ['beach.jpg', String(fs.statSync(PHOTO).size), 'image/jpeg'], ['clip 1.mp4', String(film.length), 'video/mp4'], ['clip 2.mp4', String(film.length), 'video/mp4'],
			['notes.txt', String(notes.length), 'text/plain'], ['nothing.txt', '0', 'text/plain']]);
		const read = name => adb('exec-out', `su 0 content read --uri ${quote(`${FILES}/document/${encodeURIComponent(`${shelf.document_id}/Reef/Trips/2026/${name}`)}`)}`);
		for(const [name, data] of [['clip 1.mp4', film], ['notes.txt', Buffer.from(notes)], ['nothing.txt', Buffer.alloc(0)]]) assert.strictEqual(sha(await read(name)), sha(data), `${name} is the same, byte for byte`);
		const gone = (await read('missing.txt')).toString();
		assert.ok(!gone || /FileNotFound/.test(gone), gone);
		log('another app has read the files');
	} else log('not tested on this phone: whether another app can read the files');

	// The phone's own app for files, if it has one.
	const show = `-a android.intent.action.VIEW -t vnd.android.document/root -d ${FILES}/root/libraries`;
	if(!/No activity/.test(await shell(`cmd package resolve-activity --brief ${show}`))) {
		await shell(`am start ${show}`);
		await go('Archive');
		await go('Reef');
		await go('Trips');
		await go('2026');
		await shown('the files are in there', 'arrival.txt', 'clip 1.mp4');
		await screenshot('75-files-app');
		await shell('am force-stop $(cmd package resolve-activity --brief -a android.intent.action.OPEN_DOCUMENT -c android.intent.category.OPENABLE -t "*/*" | tail -n 1 | cut -d/ -f1)');
	} else log('not tested: this phone has no app for files');

	await open(link);
	await tap(await reach('the switch', 'in_files'));
	await until('it is off', 20, async () => (await screen()).some(n => n.id === 'in_files' && !n.checked));
	if(allowed) await until('nobody else can see it any more', 20, async () => !(await roots()).length);
	await back();
	await tapPlace('tab_downloads');
	await state('beach.jpg', /^Saved · 310 B$/, 60);
	assert.strictEqual(sha(await adb('exec-out', `cat ${saved('beach.jpg', old)}`)), sha(fs.readFileSync(PHOTO)), 'only the picture has been saved, and nothing of what is stored with it');
	await tapPlace('tab_watch');
	log('folders in the app and for other apps');
};
