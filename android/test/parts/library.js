"use strict";

// Many videos behind one link: titles, covers and details, a search, and a change by the owner.

const assert = require('assert');
const fs = require('fs');
const dmid = require('../../../lib/dmid');
const { uploadBytes } = require('../../../lib/dmid/poster');
const { log, version, press, back, screenshot, until, screen, find, reach, tap, isText, isAbout, pixels, turn, networks } = require('../support/phone');
const { COLOURS, STILLS, near } = require('../support/film');
const { playing, atEnd } = require('./watching');

module.exports = async function library({ mock, connect, open, opened, posting, reef, noPicture }) {
	const pool = await connect();
	const conn = { post: pool, read: [pool], posting, verifyDelays: [5, 10] };
	const key = dmid.library.createKey(), sealer = new dmid.Sealer(dmid.library.linkOf(key)), files = [reef.text, noPicture];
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
	const start = new dmid.Sealer(cover).messageId('d', 0, 0);
	for(const id of [sealer.messageId('h', 0, 0), new dmid.Sealer(catalogue).messageId('d', 0, 0), start]) assert.ok(mock.articles.delete(id));

	let asked = 0; // for the cover, which breaks the connection every time
	mock.onbody = id => { if(id === start && ++asked) return 'drop'; };
	await open(dmid.link.formatLibrary(dmid.library.linkOf(key, 'Old name')));
	const shown = async () => (await screen()).filter(n => n.id === 'title' || n.id === 'count').map(n => n.text).join(' | ');
	const lists = (what, text, seconds = 30) => until(what, seconds, async () => await shown() === text);
	const ALL = 'Reef 2026 | 2 files | Low tide | Fly-over';
	await lists('the library is shown', ALL);
	const covered = what => until(what, 30, async () => { // to the left of the running time, which is in a corner of the cover
		const time = await reach('the running time', 'time'), { at } = await pixels();
		return near(COLOURS[0], at(time.left - 2 * (time.right - time.left), time.y));
	});
	await until('it has given up on the cover', 30, () => asked >= 4);
	mock.onbody = null;
	await networks(false);
	await networks(true);
	await covered('the cover comes when the phone has another network'); // review 6497574600
	const { w } = await pixels();
	const about = await until('there is no hole where the lost cover would be', 20, async () => { // review 6486064016
		const all = await screen(), y = id => (all.find(n => n.id === id) || {}).y;
		return y('title') - y('search') < w / 3 && all;
	});
	await until('the backdrop has colours of its own, not the grey ones that the last film may have left', 20, async () => {
		const { h, at } = await pixels(), c = at(3, Math.round(h * .8));
		return Math.max(...c) - Math.min(...c) > 12;
	});
	await screenshot('20-library');
	assert.deepStrictEqual(about.filter(n => n.id === 'details').map(n => n.text.replace(/\n/g, ' ')), ['Owner: Unit 3', 'Epaulette shark · Low Isles', 'Reef heron · Low Isles']);
	log('a library, with a cover');
	// The covers get another size then. Review 6486064016.
	await turn(true);
	await covered('a cover is shown again');
	await screenshot('21-library-turned');
	await turn(false);
	await covered('a cover is still shown');
	log('covers in both orientations');

	await tap(await find('the search', 'search'));
	await press('H', 'E', 'R', 'O', 'N');
	await press('ENTER'); // hides the keyboard, if there is one
	await lists('the search finds one', '1 of 2 files | Fly-over');
	await screenshot('22-search');
	await tap(await find('the button that clears it', isAbout('Clear the search')));
	await lists('all are back', ALL);

	await tap(await find('the details button', isAbout('Details of Low tide')));
	const details = await until('the details are shown', 20, async () => { const all = await screen(); return all.some(n => n.id === 'value') && all; });
	assert.deepStrictEqual(details.filter(n => n.id === 'value').map(n => n.text), ['Epaulette shark', 'Low Isles']);
	await screenshot('23-details');
	// All that it says can be selected, to be copied: only then can a text have the focus. But somebody with a keyboard
	// begins at the first thing to choose. Review 6496383331.
	assert.deepStrictEqual(details.filter(n => n.focusable && ['text', 'value'].includes(n.id)).map(n => n.id), ['text', 'value', 'value']);
	if(await version() >= 28) { // older phones give the focus to a text as soon as it is there
		await press('TAB');
		const at = await until('something has the focus', 20, async () => (await screen()).find(n => n.focused)), watch = details.find(isText('Watch'));
		assert.ok(at.top <= watch.y && watch.y <= at.bottom && at.id !== 'value', `the first thing to choose has it, not ${JSON.stringify(at)}`);
	}
	await back();
	await tap(await find('the video', isText('Low tide')));
	await playing('the video from the library');
	await atEnd();
	assert.strictEqual((await find('its title', 'title')).text, 'Low tide');
	assert.deepStrictEqual((await screen()).filter(n => n.id === 'value').map(n => n.text), ['Epaulette shark', 'Low Isles']);
	await screenshot('24-from-library');
	log('played what was picked');
	await back();
	await lists('the library is back', ALL);

	// The owner changes it, once the app has left a connection to them. Whoever opens the same link again sees that.
	await back();
	await until('the owner has changed it', 30, () => dmid.library.postCatalogue(key, list(['Low tide', 'Bommie']), 1, conn).catch(e => { if(e.kind !== 'limit') throw e; }));
	await tap(await opened('Reef 2026')); // under its own name
	await lists('the change is seen', 'Reef 2026 | 2 files | Low tide | Bommie');
	log('saw the change of the owner');
	await back();
	await opened('Low tide');
	// The library's title for it only counts until it is opened from somewhere else. Review 6486064016.
	await open(files[0]);
	await playing();
	await back();
	await opened('reef.mp4');
	assert.ok(!(await screen()).some(isText('Low tide')));
	pool.close();
};
