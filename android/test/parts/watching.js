"use strict";

// The server details, and everything about watching a single video.

const assert = require('assert');
const { APP, SLOW, log, sleep, adb, shell, quote, press, back, start, icon, inFront, stopped, screenshot, until, screen, find, reach, place, tap, isText, type, pixels, turn, networks } = require('../support/phone');
const { COLOURS, LAST, near, scene } = require('../support/film');

const media = key => press('MEDIA_' + key);
const playing = (what = 'the video') => until(`${what} is playing`, 30, async () => await scene() >= 0);
/** Goes to the home screen, and comes back by the app's icon. Not at once: until it has stopped, nothing has happened for the app. */
async function away() {
	await press('HOME');
	await until('the app has stopped', 20, stopped);
	await icon();
}
const over = async () => await scene() === LAST && (await screen()).some(n => n.id === 'time' && n.text === '0:20 / 0:20');
const atEnd = () => until('the film is over', 60, over);

/** Fills in the page for the news server. */
async function fill({ mock, login }, pass) {
	const all = await until('the server form is there', 20, async () => { const all = await screen(); return all.some(n => n.id === 'host') && all; });
	assert.ok(!all.some(n => n.focused && n.id === 'host'), 'nothing begins to write by itself'); // review 6490821420
	await tap(all.find(n => n.id === 'host'));
	await type('127.0.0.1');
	await press('TAB', 'SPACE', 'TAB'); // TLS off
	await type(String(mock.port));
	await press('TAB');
	await type(login.user);
	await press('TAB');
	await type(pass);
	await press('ESCAPE'); // hides the keyboard, if there is one
}
const save = async () => tap(await reach('the save button', 'save'));

/** As if the link was tapped in another app. No server is set yet, so the app asks. */
async function server(t) {
	const { mock, open, opened, login, colours } = t;
	await open(colours.text);
	await find('the server form', 'host');
	await screenshot('01-server');
	await fill(t, 'wrong');
	await save();
	await until('the wrong password is reported', 20, async () => (await screen()).some(n => n.id === 'status' && /^Saved, but it does not work yet: .*rejected the user name or password/.test(n.text)));
	await screenshot('02-wrong-password');
	log('a wrong password is reported');
	await tap(await reach('the password', 'pass', true));
	await type(login.pass);
	await press('ESCAPE');
	// The screen is switched off while the server is slow to answer: the video must wait for the viewer.
	const button = await reach('the save button', 'save');
	mock.opts.latency = 3000 * Math.min(SLOW, 2);
	await tap(button);
	await press('SLEEP');
	await sleep(1000 * SLOW);
	mock.opts.latency = 0;
	await sleep(3000 * SLOW);
	const activities = await shell('dumpsys activity activities');
	assert.ok(activities.includes(`${APP}/.SettingsActivity`) && !activities.includes(`${APP}/.PlayerActivity`), 'the video waits');
	await press('WAKEUP');
	await shell('wm dismiss-keyguard');
	await playing();
	log('saved, and went on to the video');
	await back();
	await opened('colours.mp4');
}

/** A video with lost and damaged parts, which are repaired. */
async function watch({ open, opened, colours }) {
	await open(colours.text);
	await playing();
	await screenshot('03-playing');
	let seen = [];
	await until('several scenes were seen', 20, async () => {
		const c = await scene();
		if(c >= 0 && c !== seen[seen.length - 1]) seen.push(c);
		if(seen.length >= 3) return true;
		if(c !== LAST) return;
		seen = []; // a slow phone was not looked at often enough
		await media('PLAY');
	});
	assert.deepStrictEqual(seen, seen.slice().sort((a, b) => a - b), 'the scenes come in order');
	log(`scenes seen in order: ${seen.join(', ')}`);

	await media('PAUSE');
	await sleep(1000 * SLOW);
	let { scene: at } = await until('it stands still', 20, async () => { const c = await scene(); return c >= 0 && { scene: c }; });
	const jump = async (key, ...to) => { // 10 seconds: 5 scenes, or 6 if it stands at the very end of one
		await media(key);
		const now = await until(`${key} leads from scene ${at} to ${to.join(' or ')}`, 20, async () => {
			const c = await scene();
			return to.includes(c) && { scene: c };
		});
		log(`${key}: from scene ${at} to ${now.scene}`);
		at = now.scene;
	};
	// From the very end, 10 seconds back is where scene 5 begins. At least that much is still to come then.
	const before = at < 5 ? [at, at + 1] : [4, 5];
	await jump('FAST_FORWARD', Math.min(LAST, at + 5), Math.min(LAST, at + 6));
	await jump('REWIND', ...before);

	// The buttons stay as long as it stands still.
	const all = await until('the page is there', 20, async () => { const all = await screen(); return all.some(n => n.id === 'time') && all; });
	const text = id => (all.find(n => n.id === id) || {}).text;
	assert.strictEqual(text('title'), 'colours.mp4');
	assert.match(text('facts'), /^193 kB/);
	assert.match(text('time'), /^0:\d\d \/ 0:20$/);
	assert.strictEqual(text('download'), 'Download (193 kB)');
	assert.strictEqual(all.find(n => n.id === 'play').about, 'Play');
	await screenshot('04-paused');

	await tap(all.find(n => n.id === 'full'));
	await until('the film fills the screen', 20, async () => {
		const { w, h, film } = await pixels();
		return w > h && film && film.left === 0 && film.top === 0 && film.right === w && film.bottom === h && await scene() === at;
	});
	await screenshot('05-full-screen');
	await back();
	await until('the page is back', 20, async () => {
		const { w, h, film } = await pixels();
		return w < h && film && film.bottom < h && await scene() === at;
	});
	log('the whole screen, and back');

	// Whoever was at the home screen for a moment finds the app as it was, not its first page.
	await away();
	await until('the video is there again', 20, async () => await inFront() && await scene() === at);
	log('the home screen, and back');

	// Leave, and come back through the list: it goes on where it was.
	await back();
	const entry = await opened('colours.mp4');
	const cover = await find('its picture', 'cover'), { at: pixel } = await pixels();
	assert.ok(COLOURS.some(c => near(c, pixel(cover.x, cover.y))), `the picture in the list is one from the film, not ${pixel(cover.x, cover.y)}`);
	await screenshot('06-list');
	await tap(entry);
	seen = [];
	await until('it goes on by itself', 30, async () => { // review 6494337964
		const c = await scene();
		if(c === LAST) return over(); // and not the light page behind a player that opens
		if(c >= 0) seen.push(c);
		return c > at;
	});
	assert.ok(seen.every(c => c >= at), `it had stopped at scene ${at}, and then showed ${seen.join(', ')}`);
	log(`had stopped at scene ${at}, and showed ${seen.join(', ')} when it was opened again`);

	await atEnd();
	const repaired = await find('the repair', 'repaired');
	log(JSON.stringify(repaired.text));
	// How many depends on where it went on. That nothing is wrong afterwards is for the part "wish" to find out, byte for byte.
	const parts = Number(/^(\d+) missing parts? repaired$/.exec(repaired.text)[1]);
	assert.ok(parts >= 1 && parts <= colours.lost, `${colours.lost} parts were missing`);
	assert.ok(!(await screen()).some(n => n.id === 'lost'), 'nothing is lost');
	await screenshot('07-end');
	await back();
	await opened('colours.mp4');
}

/** More is lost in the second quarter than can be repaired: it gets past that, if need be by skipping. */
async function damage({ mock, opened, colours }) {
	const { layout, sealer, text } = colours, parts = [4, 5, 6].map(i => sealer.messageId('d', layout.groupFirst(1) + i, 0)).map(id => [id, mock.articles.get(id)]);
	for(const [id] of parts) mock.articles.delete(id);
	try {
		// This time the link is shared to the app, in the middle of a message.
		await start(`-a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT ${quote(`Look (${text}).`)} -n ${APP}/.HomeActivity`);
		// Some phones' decoders put up with it, others give up. Then the app offers to skip that part.
		// While it plays, the texts are not to be had, and waiting for them would take longer than the film.
		const way = async () => await place('action') && (await screen()).find(n => n.id === 'action' && /^Skip/.test(n.text));
		await until('it has begun', 30, async () => await scene() >= 0 || way());
		if(await scene() > 2) await media('REWIND'); // the part before this one failed, and it went on after the damage
		let skipped = 0;
		// What a decoder shows before it gives up can look like a later scene: it is grey. So this ends with the film.
		await until('it is past the damage, and over', 120, async () => {
			const skip = await way();
			if(!skip) return over();
			await tap(skip);
			skipped++;
			for(let i = 0; i < 10 && await place('action'); i++) await sleep(100); // a second tap could hit the button for a pause
		});
		const lost = await find('the loss', 'lost');
		assert.match(lost.text, /^\d+ parts? cannot be repaired while watching/);
		log(`got past the damage, skipped ${skipped} times: ${JSON.stringify(lost.text)}`);
		await screenshot('08-damage');
		await back();
		await opened('colours.mp4'); // under its own name, without the bracket
	} finally { // or some phones would not get past this in the other parts of the test
		for(const [id, article] of parts) mock.articles.set(id, article);
	}
}

/** One whose picture the phone cannot decode: the app says so for as long as the sound plays. */
async function picture({ mock, open, opened, noPicture }) {
	mock.opts.latency = 1500;
	await open(noPicture);
	// The buttons have just been asked for when the message comes. Now there is nothing that they could hide, so they stay.
	await until('the message is there', 30, async () => {
		await media('PLAY');
		return place('unseen');
	});
	mock.opts.latency = 0;
	await sleep(4000);
	assert.ok(await place('play'), 'the buttons are still there'); // review 6490821420
	await until('the sound plays', 30, async () => {
		const pid = (await shell(`pidof ${APP}`)).trim();
		return (await shell('dumpsys audio')).split('\n').some(l => l.includes(`/${pid} `) && l.includes('state:started'));
	});
	await sleep(1000);
	await media('PAUSE');
	// The sound can still be paused, so the message must not lie over the buttons: upright it is on the page, else beside the title.
	const explained = async (id, name) => {
		const all = await until('the missing picture is explained', 20, async () => { const all = await screen(); return all.some(n => n.id === id && n.text) && all.some(n => n.id === 'play') && all; });
		const warning = all.find(n => n.id === id);
		log(`no picture: "${warning.text}"`);
		assert.match(warning.text, /cannot show the picture.*mpeg2/);
		for(const b of all.filter(n => ['back', 'back10', 'play', 'on10', 'bar', 'time', 'menu', 'full'].includes(n.id)))
			assert.ok(b.right <= warning.left || b.left >= warning.right || b.bottom <= warning.top || b.top >= warning.bottom, `the message lies over "${b.id}"`);
		await screenshot(name);
	};
	await explained('unseen', '09-no-picture');
	await turn(true);
	await explained('unseen_film', '09-no-picture-turned');
	await turn(false);
	await until('the page is back', 20, () => place('unseen'));
	await back();
	await opened('nopicture.mkv');
}

/** On a slow line only the small version is loaded, until the viewer asks for more. */
async function small({ mock, open, opened, reef }) {
	let original = 0, broken = true;
	mock.onbody = id => {
		if(reef.ids.has(id)) original++;
		if(broken && reef.stills.has(id)) return 'drop'; // each connection on which somebody asks for the still pictures
	};
	mock.opts.rate = 40000; // 0.32 Mbit/s
	await open(reef.text);
	const button = await find('the way to the original', n => n.id === 'download' && n.text.startsWith('Download original'), 30);
	await playing('the small version');
	await atEnd();
	assert.strictEqual((await find('the quality', 'quality', 30)).text, 'Auto: 480p');
	assert.strictEqual(original, 0, 'nothing of the original was loaded');
	log('480p over a slow line');

	// The strip shows what is there, and leads to it.
	const sceneOf = n => n.about.split(' ').pop().split(':').reduce((sum, p) => sum * 60 + Number(p), 0) / 2;
	const stills = async () => (await screen()).filter(n => /^Go to /.test(n.about));
	const loaded = async () => {
		const all = await stills(), { at } = await pixels();
		return [all, all.filter(n => near(COLOURS[sceneOf(n)], at(n.x, n.y)))];
	};
	const [all, white] = await loaded();
	assert.ok(all.length > 2 && white.every(n => sceneOf(n) === LAST), 'none is there yet, although the last one looks like it: an empty frame is as white as that scene');
	// Those that could not be had are asked for again when the phone has another network. Review 6497574600.
	broken = false;
	await networks(false);
	await networks(true);
	const shown = await until('the still pictures are loaded', 30, async () => {
		const [all, there] = await loaded();
		return all.length > 2 && there.length === all.length && all;
	});
	await screenshot('10-small');
	log(`still pictures: ${shown.map(n => n.about).join(', ')}`);
	assert.match((await find('the line about it', 'facts')).text, /^193 kB\nPlaying 480p/, 'it stays when the film is over');
	assert.strictEqual((await find('the same button', 'download')).y, button.y, 'nothing has moved since');
	const jump = async n => {
		await tap(n);
		await until(`it plays from scene ${sceneOf(n)}`, 30, async () => [0, 1].includes(await scene() - sceneOf(n)));
		log(`jumped to scene ${sceneOf(n)}`);
	};
	await jump(shown[0]);
	await atEnd();
	assert.strictEqual(original, 0);

	mock.opts.rate = 0;
	await tap(await find('the quality', 'quality', 30));
	const choices = await until('the choices are shown', 20, async () => {
		const all = await screen();
		return all.some(n => n.text === 'Auto') && all;
	});
	assert.deepStrictEqual(choices.filter(n => n.id === 'name').map(n => n.text), ['Auto', '480p', 'Original (1080p)']);
	assert.deepStrictEqual(choices.filter(n => n.id === 'note').slice(1).map(n => n.text), ['0.1 Mbit/s', '50.0 Mbit/s']);
	await screenshot('11-choices');
	await tap(choices.find(isText('Original (1080p)')));
	await until('the original is chosen', 30, async () => (await screen()).some(n => n.id === 'quality' && n.text === 'Original (1080p)'));
	await until('the original is loaded', 30, () => original > 0);
	await jump((await stills())[0]);
	log('changed to the original');
	await back();
	await opened('reef.mp4');
	mock.onbody = null;
}

/**
 * On a good line it goes from the small version to the original by itself. While the small one plays, too little is
 * loaded to know the speed, so it has to try the original first.
 */
async function better({ mock, open, opened, meadow }) {
	if(!/NOT_METERED/.test((await shell('dumpsys connectivity')).split('\n').filter(l => /NetworkAgentInfo/.test(l)).join())) return log('not tested, because this phone is on mobile data');
	const asked = new Map(), [first, second] = meadow.ids;
	mock.onbody = id => { if(meadow.ids.has(id)) asked.set(id, (asked.get(id) || 0) + 1); };
	await shell(`am force-stop ${APP}`); // it remembers for a minute how slow the line was
	await open(meadow.text);
	await until('it tries the original', 60, () => asked.size > 0);
	// A try loads the first part and some from where the viewer is; only the player needs the second.
	await until('it plays the original', 30, () => asked.has(second));
	assert.strictEqual(asked.get(first), 1, 'what the try loaded is used'); // review 6472128926
	await atEnd();
	// A device that cannot decode it without stopping rightly goes back to the small one.
	if(SLOW <= 2) assert.strictEqual((await find('the quality', 'quality', 30)).text, 'Auto: Original (1080p)');
	log('went from 480p to the original by itself');
	await back();
	await opened('meadow.mp4');
	mock.onbody = null;
}

/** The server is gone, and comes back. This comes last. */
async function outage({ mock, open, opened, shelf }) {
	const { port } = mock, film = async () => tap(await opened('colours.mp4'));
	const begins = async work => {
		await mock.stop();
		await adb('reverse', '--remove', `tcp:${port}`);
		await work();
		const message = await until('the outage is reported', 60, async () => (await screen()).find(n => n.id === 'message' && n.text));
		assert.strictEqual(message.text, 'Cannot reach 127.0.0.1. Check the port and the internet connection');
	};
	const ends = async () => {
		await mock.start();
		await adb('reverse', `tcp:${port}`, `tcp:${mock.port}`);
	};
	await begins(film);
	const all = await screen(), ids = all.map(n => n.id);
	assert.ok(ids.includes('server'), 'the server settings can be changed from here');
	assert.ok(all.some(n => n.id === 'action' && n.text === 'Try again') && !ids.includes('play'), `"try again" replaces the player's buttons: ${ids}`);
	await screenshot('50-outage');
	log('an outage is reported');

	// It was a dead spot: when the phone has a network again, it goes on without anybody's doing.
	const passes = async () => {
		await ends();
		await networks(false);
		await networks(true);
	};
	await passes();
	await playing('the film');
	assert.ok(!await place('message'), 'the message is gone');
	await back();
	log('a film goes on by itself');
	await begins(() => open(shelf));
	await passes();
	await until('the library is there', 30, async () => { const all = await screen(); return all.some(isText('Drop-off')) && !all.some(n => n.id === 'message'); });
	await back();
	log('so does a library');

	// Or somebody comes back later. They find the film, and nothing of the message, although it does not play.
	await begins(film);
	await media('PAUSE');
	await ends();
	await away();
	await until('the film is there', 60, async () => await scene() >= 0);
	const again = await until('its buttons are there', 20, async () => { const all = await screen(); return all.some(n => n.id === 'play') && all; });
	assert.ok(!again.some(n => n.id === 'message'), 'the message is gone');
	assert.strictEqual(again.find(n => n.id === 'play').about, 'Play', 'it is still paused');
	log('a film is there for whoever comes back');
}

module.exports = { fill, save, server, watch, damage, picture, small, better, outage, media, playing, atEnd };
