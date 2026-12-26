"use strict";

// A library with TV, movies, music and other files at once, and so many of them that its list is divided: only what
// somebody looks at is read.

const assert = require('assert');
const dmid = require('../../../lib/dmid');
const { large } = require('../../../test/support/large');
const { log, back, screenshot, until, screen, find, tap, isAbout, type, hideKeyboard } = require('../support/phone');

module.exports = async ({ mock, connect, open, posting }) => {
	const pool = await connect(), { library } = dmid, conn = { post: pool, read: [pool], posting, verifyDelays: [5, 10] };
	const all = large({ tv: 1200, movies: 6000, music: 1200, other: 1 }).map(f => Object.assign(f, { link: dmid.link.parse(f.link), cover: null, details: /^Series 1 /.test(f.series) ? [['Narrator', 'Ibis']] : Object.entries(f.details) })), parts = [];
	for(const { category, files, text } of library.splitFiles(all)) {
		const { catalogue, hash } = await library.postList(text, conn);
		parts.push({ category, files, link: catalogue, hash });
	}
	const key = library.createKey(), of = category => parts.filter(p => p.category === category);
	await library.postCatalogue(key, library.formatCatalogue({ title: 'Everything', updated: 1798000000, details: [], files: [], parts }), 0, conn);
	pool.close();
	// A part of the music is lost.
	const sealer = new dmid.Sealer(of('music')[0].link);
	for(let i = 0; i < 40; i++) for(const kind of ['d', 'p']) mock.articles.delete(sealer.messageId(kind, i, 0));

	const shown = (what, ...wanted) => until(what, 60, async () => {
		const there = (await screen()).filter(n => n.text).map(n => n.text);
		return wanted.every(t => there.some(s => t instanceof RegExp ? t.test(s) : s === t)) && there;
	});
	await open(dmid.link.formatLibrary(library.linkOf(key, 'Everything')));
	await shown('its first section is there', 'Everything', '8,401 files', 'TV\n1,200', 'Movies\n6,000', 'Music\n1,200', 'Other\n1', /^Series 1 /, '24 episodes');
	await screenshot('60-tv');
	const asked = mock.count.BODY;
	await tap(await find('the films', 'movies'));
	await shown('the films are there', /^Film 1 /);
	assert.ok(mock.count.BODY > asked, 'they were only read now');
	assert.ok((await find('its button', 'movies')).checked, 'the button says so');
	await screenshot('61-movies');
	await tap(await find('the search', 'search'));
	await type('5999 night'); // the name of the next one has this number too
	await hideKeyboard();
	await shown('one of them is found', '1 of 6,000 files', /^Film 5999 /);
	await screenshot('62-found');
	// Whatever is searched for in the films, this is all there is here, and nobody could see why it is not shown (cubic review 5058775959).
	await tap(await find('the other files', 'other'));
	await shown('there is only one', /^Book 1 /);
	assert.ok(!(await screen()).some(n => n.id === 'search'), 'there is nothing to search in one file'); // cubic review 5058504376
	await tap(await find('the music', 'music'));
	await shown('what is left of it is there, and that something is missing', /^A part of the list of this library is lost/, 'Try again');
	await screenshot('63-music');
	await tap(await find('TV again', 'tv'));
	await tap(await find('a series', n => /^Series 1 /.test(n.text)));
	await shown('it is open', '24 episodes', 'Season 1', /^S1 E1\b/);
	assert.ok(!(await screen()).some(n => n.id === 'movies'), 'there is nothing to change to inside of a series');
	// cubic review 5058286334: what its own files have in common, of which the others know nothing.
	await tap(await find('the order', isAbout('Sort by')));
	await shown('it can be sorted by what these have', 'Season and episode', 'Narrator');
	await screenshot('64-order');
	await back();
	await back();
	await shown('its section is back', 'TV\n1,200', /^Series 2 /);
	await back();
	log('a very large library, one section at a time');
};
