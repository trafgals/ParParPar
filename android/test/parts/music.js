"use strict";

// Music: albums in a library, one track after the other, also when the app cannot be seen and the screen is off, and the
// keys for it. What takes longer than ten minutes, like a chapter of a book, goes on where somebody has stopped.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const dmid = require('../../../lib/dmid');
const { uploadBytes } = require('../../../lib/dmid/poster');
const { APP, log, shell, press, back, icon, stopped, screenshot, until, version, screen, find, reach, place, tap, isText, isAbout } = require('../support/phone');
const { STILLS } = require('../support/film');
const { media } = require('./watching');

const RATE = 4000; // of the sound, in bytes per second
/** A sound that needs nothing to make it: a tone of so many seconds. */
function tone(seconds, pitch) {
	const n = seconds * RATE, b = Buffer.alloc(44 + n);
	b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
	b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
	for(let i = 0; i < n; i++) b[44 + i] = 128 + 40 * Math.sin(i * pitch * 2 * Math.PI / RATE);
	return b;
}

/** What the phone knows of the app's music: this is what it shows on the lock screen. */
async function heard() {
	const all = (await shell('dumpsys media_session')).split(/^\s+package=/m).find(s => s.startsWith(APP)) || '', [, state, at] = /state=PlaybackState \{state=(?:\w+\()?(\d)\)?, position=(\d+)/.exec(all) || [], [, about] = /description=(.*)/.exec(all) || [];
	return { plays: state === '3', paused: state === '2', at: Number(at), about: about || '' };
}
const plays = (title, seconds = 60) => until(`"${title}" is heard`, seconds, async () => { const now = await heard(); return now.plays && now.about.startsWith(title + ',') && now; });

module.exports = async ({ connect, open, posting }) => {
	const pool = await connect(), { library } = dmid, conn = { post: pool, read: [pool], posting, verifyDelays: [5, 10] };
	const upload = async (name, data) => Object.assign(await uploadBytes(data, { cs: 65536, gs: 6, gp: 3 }, conn), { dn: name });
	const all = fs.readFileSync(STILLS), cover = await uploadBytes(all.subarray(0, all.indexOf('ffd9ffd8', 'hex') + 2), library.COVER_LAYOUT, conn), by = { series: 'Tides', artist: 'The Herons', cover, details: [['Year', '1929']] };
	const key = library.createKey();
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Records', updated: 1798000000, details: [], files: [
		{ title: 'Storm', link: await upload('c.wav', tone(200, 440)), season: 2, episode: 1, ...by, artist: 'The Herons with Ibis' },
		{ title: 'Low Tide', link: await upload('a.wav', tone(20, 220)), season: 1, episode: 1, ...by, duration: 20 },
		{ title: 'High Tide', link: await upload('b.wav', tone(45, 330)), season: 1, episode: 2, ...by },
		{ title: 'Morning', link: await upload('d.wav', tone(30, 550)), artist: 'Miles Away', details: [] },
		{ title: 'Chapter one', link: await upload('book.wav', tone(660, 110)), details: [], duration: 660 }
	] }), 0, conn);
	pool.close();
	const texts = async () => (await screen()).filter(n => n.text).map(n => n.text);
	const shown = (what, ...wanted) => until(what, 30, async () => { const all = await texts(); return wanted.every(t => all.includes(t)) && all; });
	// Android drops a key that comes while a screen is only just opening, so once may not be enough.
	const pause = () => until('it is paused', 20, async () => {
		await media('PAUSE');
		return (await heard()).paused;
	});

	await open(dmid.link.formatLibrary(library.linkOf(key, 'Records')));
	await shown('an album is one card', 'Records', '5 files', 'Tides', 'The Herons', '3 tracks');
	await screenshot('32-album-card');
	await tap(await find('the album', isText('Tides')));
	const inside = await shown('its tracks are there', 'Tides', '3 tracks', 'Artist: The Herons\nYear: 1929', 'Disc 1', 'Low Tide', 'High Tide');
	assert.ok(inside.indexOf('Low Tide') < inside.indexOf('High Tide'));
	await screenshot('33-album');
	await tap(await find('the first track', isText('Low Tide')));
	assert.strictEqual((await plays('Low Tide')).about, 'Low Tide, The Herons, Tides');
	await pause(); // as long as it plays, something moves on the screen, and the phone does not say what is there
	await shown('its own screen is there', 'Low Tide', 'The Herons · Disc 1, Track 1');
	await media('PLAY');
	await plays('Low Tide');
	log('a track plays');

	// One after the other, without the app and with the screen off.
	await press('HOME');
	await until('the app has stopped', 20, stopped);
	assert.match(await shell(`dumpsys activity services ${APP}`), /MusicService[\s\S]*isForeground=true/);
	assert.match(await shell('dumpsys notification'), new RegExp(`pkg=${APP}[^]*?channel=music`));
	await press('SLEEP');
	await plays('High Tide');
	await until('the screen is off', 20, async () => /mWakefulness=(Asleep|Dozing)/.test(await shell('dumpsys power')));
	await plays('Storm', 90);
	log('the next ones came by themselves, with the screen off');
	await press('WAKEUP');
	await screenshot('34-lock');
	await shell('wm dismiss-keyguard');
	await pause();
	// More than 3 seconds into a song, this button first goes to its beginning. On a slow phone it is that late already.
	if((await heard()).at > 3000) {
		await media('PREVIOUS');
		await until('it is at its beginning', 20, async () => (await heard()).at === 0);
	}
	await media('PREVIOUS');
	await until('the one before is chosen', 20, async () => (await heard()).about.startsWith('High Tide,'));
	assert.ok((await heard()).paused);
	await shell('cmd statusbar expand-notifications');
	await screenshot('35-notification');
	await shell('cmd statusbar collapse');

	await icon();
	await shown('the app shows the same', 'High Tide', 'The Herons · Disc 1, Track 2');
	await screenshot('36-music');
	await tap(await find('the button', isAbout('Play')));
	await plays('High Tide');
	await tap(await until('the button for the next one is there', 20, () => place('next')));
	await plays('Storm');
	await pause();
	await shown('and shows that one', 'The Herons with Ibis · Disc 2, Track 1');
	await media('PLAY');
	await back();
	await reach('it is marked in the album', isAbout('Now playing: Storm'));
	await screenshot('37-playing');
	// A song begins at its beginning, and is no reason to go on with anything.
	await back();
	await tap(await reach('the book', isText('Chapter one')));
	await plays('Chapter one');
	for(let i = 0; i < 9; i++) await media('FAST_FORWARD');
	const time = async () => (await find('the time', 'time')).text.split(':').reduce((sum, p) => sum * 60 + Number(p), 0);
	await pause();
	const at = await until('it is further on', 30, async () => { const s = await time(); return s >= 60 && s; });
	await back();
	await find('the library, before the next key', isAbout('Details of Chapter one'));
	await back();
	const first = await shown('the first page has the book', 'Continue watching', 'Chapter one', 'Libraries', 'Records');
	const going = first.slice(first.indexOf('Continue watching'), first.indexOf('Libraries'));
	for(const song of ['Low Tide', 'High Tide', 'Storm']) assert.ok(!going.includes(song), song);
	await screenshot('38-book');
	await tap(await find('the book', isText('Chapter one')));
	await plays('Chapter one');
	await pause();
	assert.ok(await time() >= at, 'it goes on where it was');
	await back();
	// For some minutes, what was paused can go on, and the phone does not end the app. The parts after this one wait for that.
	await shell(`am force-stop ${APP}`);
	log(`a chapter went on where somebody had stopped, on Android ${await version()}`);
};

Object.assign(module.exports, { tone, heard, plays });
