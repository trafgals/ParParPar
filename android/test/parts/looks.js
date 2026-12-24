"use strict";

// Every screen in light and dark, upright and on its side. What they look like is for people to judge, by the
// pictures. Here it only counts that they are as light or dark as they should be, and that everything is there.

const assert = require('assert');
const { log, shell, back, front, screenshot, until, screen, find, place, tap, isAbout, pixels, turn } = require('../support/phone');
const { media, playing } = require('./watching');

/** Of the strips on both sides of the screen, where there is nothing but the background. */
async function brightness() {
	const { w, h, at } = await pixels();
	let sum = 0;
	for(let i = 0; i < 40; i++) sum += Math.max(...at(i % 2 ? 2 : w - 3, Math.round(h * (.3 + i / 60))));
	return sum / 40;
}

module.exports = async function looks({ open, opened, colours }) {
	const wide = async (name, ...ids) => {
		await turn(true);
		await until(`${ids} are there on its side`, 20, async () => { const all = await screen(); return ids.every(id => all.some(n => n.id === id)); });
		await screenshot(name);
		await turn(false);
	};
	for(const dark of [false, true]) {
		const name = s => `${dark ? 70 : 60}-${s}${dark ? '-dark' : ''}`;
		await shell(`cmd uimode night ${dark ? 'yes' : 'no'}`);
		const right = async what => {
			const b = await brightness();
			assert.ok(dark ? b < 90 : b > 170, `${what} is ${dark ? 'dark' : 'light'}: ${Math.round(b)}`);
		};
		await opened('colours.mp4');
		await until('its background is there', 10, async () => { const b = await brightness(); return dark ? b < 90 : b > 170; });
		await screenshot(name('watch'));
		if(dark) await wide('71-watch-turned', 'title', 'tab_uploads');
		for(const page of ['uploads', 'downloads']) {
			await tap(await place(`tab_${page}`));
			await until(`${page} are there`, 20, async () => (await screen()).some(n => n.id === `tab_${page}` && n.checked));
			await right(page);
			await screenshot(name(page));
		}
		await tap(await find('the settings', isAbout('Settings')));
		await find('the server', 'host');
		await right('the settings');
		await screenshot(name('settings'));
		if(dark) await wide('72-settings-turned', 'host');
		await back();
		await tap(await until('the list is there', 20, () => place('tab_watch')));
		if(dark) {
			// Whoever holds the phone like this wants to see nothing but the film: review 6490821420.
			await turn(true);
			await open(colours.text);
			await playing();
			assert.ok(!await place('page'), 'there is only the film');
			await until('it fills the screen', 20, async () => {
				const { w, h, film } = await pixels();
				return film && film.left === 0 && film.top === 0 && film.right === w && film.bottom === h;
			});
			await turn(false);
			await until('the page is there too', 20, () => place('page'));
		} else await open(colours.text);
		await playing();
		await media('PAUSE');
		await find('the time', 'time');
		await screenshot(name('player'));
		await back();
		log(dark ? 'dark' : 'light');
	}
	await shell('cmd uimode night no');
	await opened('colours.mp4');
	await front();
};
