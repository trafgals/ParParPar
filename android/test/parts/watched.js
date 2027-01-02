"use strict";

// What the app keeps of what was watched: series and what comes next, the languages somebody has chosen, and what the
// other devices of the same person know. And new versions of the app itself, which come the same way as films.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const dmid = require('../../../lib/dmid');
const { uploadBytes } = require('../../../lib/dmid/poster');
const { APP, SLOW, log, shell, press, back, front, inFront, screenshot, until, screen, find, reach, place, tap, isText, isAbout, type, pixels, turn } = require('../support/phone');
const { VIDEO, STILLS, LAST, scene } = require('../support/film');
const { media, playing } = require('./watching');

const fixture = name => path.join(__dirname, '../../../test/fixtures', name);
const titles = async () => (await screen()).filter(n => ['title', 'details', 'time', 'count', 'tv', 'movies'].includes(n.id) || !n.id).filter(n => n.text).map(n => n.text);
/** Waits until these are on the screen, one after the other, with anything else between them. */
const inOrder = (what, ...texts) => until(what, 30, async () => {
	let at = -1;
	const all = await titles();
	return texts.every(t => (at = all.indexOf(t, at + 1)) >= 0) && all;
});
const conn = (pool, posting) => ({ post: pool, read: [pool], posting, verifyDelays: [5, 10] });
const seconds = text => text.split(':').reduce((sum, p) => sum * 60 + Number(p), 0);
/** Where the player is in the film, by what it says. */
const position = async () => seconds((await find('the time', 'time', 30)).text.split(' / ')[0]);
/**
 * The same of a film that may only just open: stops it, and is less than 0 if it did not hear that yet. Has to be asked again
 * then, and not wait: as long as a film goes on, the phone does not say what is on its screen.
 */
const stoppedAt = async () => {
	await media('PAUSE');
	const n = (await screen()).find(n => n.id === 'time' && !/ 0:00$/.test(n.text));
	return n ? seconds(n.text.split(' / ')[0]) : -1;
};

/** A series is one card. After an episode the next one begins, and what was begun is on the first page. */
async function series(t) {
	const { mock, dir, connect, open, posting } = t, pool = await connect(), { library } = dmid;
	const upload = async (name, from) => {
		fs.copyFileSync(from, path.join(dir, name));
		return (await dmid.upload({ file: path.join(dir, name), post: pool, read: [pool], cs: 65536, gs: 12, gp: 4, posting, verifyDelays: [5, 10] })).link;
	};
	const [first, second, long] = [await upload('e1.mp4', VIDEO), await upload('e2.mp4', VIDEO), await upload('walk.webm', fixture('dmid-two-minutes.webm'))];
	const all = fs.readFileSync(STILLS), cover = await uploadBytes(all.subarray(0, all.indexOf('ffd9ffd8', 'hex') + 2), library.COVER_LAYOUT, conn(pool, posting));
	const key = library.createKey();
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Deep blue', updated: 1798000000, details: [], files: [
		{ title: 'The drop', link: second, series: 'Below', season: 1, episode: 2, details: [] },
		{ title: 'Walk', link: long, details: [], date: '2026-07-03', place: [-12.3456, 123.4567] },
		{ title: 'The reef', link: first, series: 'Below', season: 1, episode: 1, cover, details: [] }
	] }), 0, conn(pool, posting));
	pool.close();
	Object.assign(t, { deep: dmid.link.formatLibrary(library.linkOf(key, 'Deep blue')), walk: long });

	await open(t.deep);
	const all3 = ['Deep blue', '3 files', 'TV\n2', 'Movies\n1'];
	await inOrder('a series is one card', ...all3, '2 episodes', 'Below', 'Series');
	await screenshot('25-series-card');
	await tap(await find('the series', isText('Below')));
	await inOrder('its parts are there', 'Below', '2 episodes', 'Season 1', 'The reef');
	assert.ok(!(await screen()).some(isText('Send to my TV')), 'this is for the whole library. cubic review 5120623614');
	await screenshot('26-series');
	await reach('the last part', isText('S1 E2')); // a small screen ends above it
	await inOrder('its parts are in their order', 'The reef', 'S1 E1', 'The drop', 'S1 E2');
	await back();
	await inOrder('the library is back', ...all3, 'Below');
	await tap(await find('the series', isText('Below')));
	await tap(await find('the first part', isText('The reef')));
	await playing('the first part');
	// The offer is there for ten seconds. A slow emulator can take longer to say what is on its screen.
	const offer = await until('the next one is offered', 60, async () => { const all = await screen(); return all.some(n => n.id === 'after_yes' || (n.id === 'title' && n.text === 'The drop')) && all; });
	const said = id => offer.find(n => n.id === id) || {}, next = offer.find(n => n.id === 'after_yes');
	if(next) {
		assert.match(said('after_time').text || '', /^Next in \d+ s$/);
		assert.strictEqual(said('after_title').text, 'S1 E2 · The drop');
		assert.ok(!offer.some(n => n.id === 'play'), 'the buttons of the player are not in the way');
		await screenshot('27-next');
		await tap(next); // or it has begun by itself by now
	} else assert.ok(SLOW > 2, 'the next one begins without a word');
	await until('the next part plays', 30, async () => { const c = await scene(); return c >= 0 && c < LAST; });
	await media('PAUSE');
	const page = await until('it is another page', 20, async () => { const all = await screen(); return all.some(n => n.id === 'title' && n.text === 'The drop') && all; });
	assert.deepStrictEqual(page.filter(n => n.id === 'value').map(n => n.text), ['Below, season 1, episode 2']);
	log('the next part of a series begins');
	// After the last one there is nothing. Turned on its side, the film stays when somebody goes on by the button.
	await media('PLAY');
	await until('it is over', 60, async () => await scene() === LAST && (await screen()).some(n => n.id === 'time' && n.text === '0:20 / 0:20'));
	assert.ok(!await place('after_yes'), 'nothing comes after the last part');
	await back();
	await until('both are marked as watched', 20, async () => (await screen()).filter(isAbout('Watched')).length === 2);
	await screenshot('28-watched');
	await back(); // out of the series
	await inOrder('the library is back', ...all3, 'Below');

	await tap(await find('the films', 'movies'));
	await inOrder('the film is in another section', ...all3, 'Walk');
	// Without a TV that is connected, it says how to get one.
	await tap(await find('the button about it', isAbout('Details of Walk')));
	await tap(await reach('the way to a TV', isText('Send to my TV')));
	await find('what comes first', isText('Connect your TV first'), 20);
	await screenshot('28-tv-first');
	await tap(await find('the way there', isText('Your devices')));
	await reach('the devices', n => n.id === 'connect');
	await back();
	await inOrder('the library is back', ...all3, 'Walk');
	await tap(await find('the button about it', isAbout('Details of Walk')));
	const values = await until('the details are there', 20, async () => { const all = (await screen()).filter(n => n.id === 'value').map(n => n.text); return all.length && all; });
	assert.deepStrictEqual(values, ['July 3, 2026', '12.3456° S, 123.4567° E']);
	await back();
	await tap(await find('the long film', isText('Walk')));
	await until('it plays', 60, async () => (await screen()).some(n => n.id === 'time' && / \/ 2:00$/.test(n.text)) || (await media('PAUSE')));
	await media('PAUSE');
	for(let i = 0; i < 4; i++) await media('FAST_FORWARD');
	const at = await until('it is further on', 30, async () => { const s = await position(); return s >= 40 && s; });
	await back();
	await inOrder('the same section is back', ...all3, 'Walk');
	await until('it shows how far that was', 20, async () => (await screen()).some(n => n.id === 'watched'));
	await back();
	await inOrder('the first page has it', 'Continue watching', 'Walk', at > 60 ? 'Less than a minute left' : '1 min left', 'Libraries', 'Deep blue');
	await screenshot('29-continue');
	await tap(await find('the film', isText('Walk')));
	await until('it goes on there', 60, async () => { const s = await stoppedAt(); return s >= at && s < Math.min(119, at + 10 + 10 * SLOW); });
	assert.strictEqual((await until('its library is known', 30, async () => (await screen()).filter(n => n.id === 'next' || n.id === 'title').length && screen())).find(n => n.id === 'title').text, 'Walk');
	await back();
	log('went on where somebody had stopped');
	assert.ok(mock.articles.size);
}

/** A film with two sound tracks, and subtitles that are not in it. The next one begins with what was chosen in this one. */
async function tracks({ dir, connect, open, posting }) {
	const pool = await connect();
	const upload = async (name, data) => {
		fs.writeFileSync(path.join(dir, name), data);
		return (await dmid.upload({ file: path.join(dir, name), post: pool, read: [pool], cs: 65536, gs: 12, gp: 4, posting, verifyDelays: [5, 10] })).link;
	};
	const film = fs.readFileSync(fixture('dmid-two-sounds.mp4')), vtt = text => `WEBVTT\n\n00:00.000 --> 00:20.000\n${text}\n`;
	const english = await upload('en.vtt', vtt('MMMMMMMMMMMMMMMMMMMMMM')), german = await upload('de.vtt', vtt('MMMMMMMMMMMMMMMM\nMMMMMMMMMMMMMMMM\nMMMMMMMMMMMMMMMM'));
	const post = async name => {
		const link = await upload(name, film), audio = [{ language: 'en', title: '' }, { language: 'de', title: 'Dub' }];
		await dmid.versions.postList(new dmid.Placer(link, conn(pool, posting)), dmid.versions.formatList({ versions: [], subtitles: [{ language: 'en', title: '', forced: false, link: english }, { language: 'de', title: '', forced: true, link: german }],
			original: { width: 160, height: 90, bitrate: 100000, duration: 20, audio } }));
		return dmid.link.format(link);
	};
	const [one, other] = [await post('one.mp4'), await post('other.mp4')];
	pool.close();

	/** How much of the lowest part of the film is white: that is where subtitles are, and this film has nothing white there in its first 17 seconds. */
	const white = async () => {
		const { film } = await pixels();
		let n = 0;
		if(film) for(let x = 0; x < 200; x++) for(let y = 0; y < 40; y++) if(film.at(.2 + x * .003, .9 + y * .0025).every(c => c > 225)) n++;
		return n / 8000;
	};
	const menu = async () => {
		await until('the buttons are there', 60, async () => (await screen()).some(n => n.id === 'time' && /0:20$/.test(n.text)) || (await media('PAUSE')));
		await media('PAUSE');
		await until('it has stopped before its white end', 60, async () => await position() < 17 || (await media('REWIND')));
		await tap(await find('the menu', 'menu'));
		const all = await until('the menu is open', 20, async () => { const all = await screen(); return all.some(isText('Off')) && all; });
		return { all, names: all.filter(n => n.id === 'name').map(n => n.text), chosen: all.filter(n => n.id === 'name' && n.selected).map(n => n.text) };
	};
	await open(one);
	let m = await menu();
	assert.deepStrictEqual(m.names, ['English', 'German, Dub', 'Off', 'English', 'German, only what is foreign']);
	assert.deepStrictEqual(m.chosen, ['English', 'Off']);
	await screenshot('30-tracks');
	await back(); // the menu is white too
	await until('there are no subtitles yet', 30, async () => await white() < .01);
	m = await menu();
	await tap(m.all.filter(n => n.id === 'name' && n.text === 'English')[1]);
	const some = await until('the subtitles are shown', 30, async () => { const n = await white(); return n > .02 && n; });
	await tap((await menu()).all.find(isText('German, Dub')));
	assert.deepStrictEqual((await menu()).chosen, ['German, Dub', 'English']);
	await screenshot('31-tracks-chosen');
	await tap((await screen()).find(isText('Off')));
	await until('they are gone', 30, async () => await white() < .01);
	log(`subtitles come and go: ${(some * 100).toFixed(0)} % of that place were white`);
	await back();

	await open(other);
	const again = await menu();
	assert.deepStrictEqual(again.chosen, ['German, Dub', 'German, only what is foreign'], 'the language stays, and with it comes what is needed to understand the rest');
	await back();
	await until('those are shown', 30, async () => await white() > .02);
	await screenshot('32-forced');
	await back();
}

/** What somebody watches on one of their devices is there on the others. */
async function devices(t) {
	const { mock, connect, open, posting, walk } = t;
	assert.ok(walk, 'this comes after "series"');
	const pool = await connect(), other = new dmid.Keeper({ conn: () => conn(pool, posting), quiet: 50, apart: 50 }), id = dmid.link.id(walk);
	/** There may be no connection left for it, because the app keeps its own for a few seconds. */
	const sync = () => other.sync().catch(e => { if(e.kind !== 'limit') throw e; });
	try {
		const all = fs.readFileSync(STILLS), cover = await uploadBytes(all.subarray(0, all.indexOf('ffd9ffd8', 'hex') + 2), dmid.library.COVER_LAYOUT, conn(pool, posting));
		const picture = new dmid.Sealer(cover).messageId('d', 0, 0), turtle = dmid.link.create({ xl: 5000, dn: 'turtle.mp4' });
		let asked = 0, slow = true;
		mock.onbody = name => name === picture && ++asked && slow ? 'hang' : undefined;
		other.connect(dmid.diary.newLink(posting.groups));
		other.watched({ link: turtle, title: 'Turtle', cover }, 40, 120, true);
		other.watched({ link: walk, title: 'Night walk' }, 70, 120, true);
		await other.sync();
		// Whoever has such a link sees everything, so the app asks first.
		await open(other.diary.invitation());
		await find('the question', isText('Connect this phone with other devices?'), 30);
		await screenshot('33-connect');
		await tap(await find('the button', isText('Connect')));
		await reach('that it is connected', n => n.id === 'devices_state' && n.text === 'This phone is connected.');
		await screenshot('34-connected');
		await back();
		await front();
		// The picture takes too long for somebody who does something else in the meantime. Once they are back, it comes: cubic review 5058775954.
		await until('the picture is wanted', 30, () => asked);
		await press('HOME');
		await until('the app has given that up', 60, () => mock.sockets.size <= pool.open); // those of the other device
		const before = asked;
		slow = false;
		await front();
		await until('the picture is wanted once more', 30, () => asked > before);
		mock.onbody = null;
		await inOrder('the film from the other device', 'Continue watching', 'Night walk', 'Less than a minute left');
		log('the phone knows what the other device does');
		await tap(await find('the button about that film', isAbout('Details of Turtle')));
		await tap(await reach('the way to a TV', isText('Send to my TV')));
		await until('the TV knows', 60, async () => { await sync(); const e = other.diary.get(dmid.link.id(turtle)); return e && e.sent > 0 && e.at === 40; });
		await screenshot('34-sent');
		log('sent to the TV');
		await tap(await find('the button about that film', isAbout('Details of Turtle')));
		await tap(await reach('the way off the list', isText('Remove from this list')));
		await until('it is gone', 20, async () => { const now = await titles(); return now.includes('Night walk') && !now.includes('Turtle'); });
		await until('the other device knows what the phone does', 90, async () => {
			await sync();
			return !other.diary.get(dmid.link.id(turtle)) && [...other.diary.list()].some(e => dmid.link.kindOf(e.link) === 'library');
		});

		await tap(await find('the film', isText('Night walk')));
		await until('it begins where the other one has stopped', 60, async () => { const s = await stoppedAt(); return s >= 70 && s < Math.min(119, 80 + 10 * SLOW); });
		await until('it is further back', 60, async () => await position() < 70 || (await media('REWIND')));
		await press('HOME');
		await until('the other device goes on there', 120, async () => { await sync(); const e = other.diary.get(id); return e.at < 70 && e.at >= 45; });
		log('and the other way round');
		await front();

		await tap(await find('the settings', isAbout('Settings')));
		await tap(await reach('the way to more devices', 'connect'));
		await find('the code', 'code', 30);
		await screenshot('35-code');
		await back();
		await tap(await reach('the way out', 'leave'));
		await tap(await until('the question is there', 20, async () => { const all = await screen(); return all.some(isText('Disconnect this phone?')) && all.filter(isText('Disconnect')).pop(); }));
		await find('that it is alone', n => n.id === 'devices_state' && n.text === 'This phone keeps to itself.');
		await back();
	} finally {
		mock.onbody = null;
		await other.close();
		pool.close();
	}
}

/** A new version of the app, which is this one again under a higher number. */
async function update({ apk, connect, posting }) {
	const pool = await connect(), { library } = dmid, data = fs.readFileSync(apk), key = library.createKey();
	const link = await uploadBytes(data, { cs: 262144, gs: 12, gp: 2 }, conn(pool, posting));
	await library.postCatalogue(key, library.formatCatalogue({ title: 'DMID', updated: 1798000000, details: [], files: [{ title: 'DMID for Android', link, details: [['New', 'Everything']],
		release: { for: 'android', version: '99.1', sha256: crypto.createHash('sha256').update(data).digest('hex') } }] }), 0, conn(pool, posting));
	pool.close();
	const when = async () => /lastUpdateTime=(.*)/.exec(await shell(`dumpsys package ${APP}`))[1], before = await when();
	await shell(`appops set ${APP} REQUEST_INSTALL_PACKAGES allow`); // what the phone asks its user the first time
	await tap(await reach('the settings', isAbout('Settings'), true)); // whoever was here before may have gone further down
	await tap(await reach('where versions come from', 'news_from'));
	await type(dmid.link.formatLibrary(library.linkOf(key, '')));
	await press('ENTER');
	await reach('the new version', n => n.id === 'news_state' && n.text === 'DMID 99.1 is there.\nEverything');
	await screenshot('36-update');
	await back();
	await tap(await find('the way there from the first page', isText('Show')));
	const button = n => n.id === 'install' && /^Install 99\.1, 2\.\d MB$/.test(n.text);
	await tap(await reach('the button for it', button));
	// Who does not want to after all can still change their mind (cubic review 5058286477).
	await tap(await until('the phone asks its user', 60, async () => (await screen()).find(n => /^cancel$/i.test(n.text))));
	await tap(await reach('the button once more', button));
	await tap(await until('the phone asks its user', 60, async () => (await screen()).find(n => /^(update|install)$/i.test(n.text) && n.id !== 'install')));
	await until('it is installed', 90, async () => await when() !== before);
	log('installed a new version');
	// The phone ends the app for that, and for a moment nobody can open it.
	await until('the new version can be opened', 60, async () => await inFront() || void await front());
	await find('the first page', isText('Continue watching'), 60);
}

module.exports = { series, tracks, devices, update };
