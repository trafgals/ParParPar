"use strict";

// Sections, series and albums in the library on show, `shelf`. The TV app has this too.

const SECTIONS = { tv: 'TV', movies: 'Movies', music: 'Music', other: 'Other' };
// The order of a series: seasons, and in them episodes. What is outside the seasons (0) comes last.
const seasonOf = f => f.season === 0 ? Infinity : f.season === undefined ? 1 : f.season;
const inOrder = files => files.map((f, i) => [f, i])
	.sort(([a, i], [b, k]) => (seasonOf(a) > seasonOf(b)) - (seasonOf(a) < seasonOf(b)) || (a.episode === undefined ? 1e9 : a.episode) - (b.episode === undefined ? 1e9 : b.episode) || i - k).map(([f]) => f);
// All that belong to the same series. what: a file, or { category, series }: there can be a series
// and an album of the same name. Without a series, all of the category that have none. This is
// worked out once for a list, because there can be tens of thousands of files.
function partsOf(what) {
	if(shelf.grouped !== shelf.files) {
		shelf.grouped = shelf.files;
		shelf.groups = new Map();
		for(const f of shelf.files) {
			const key = f.category + '/' + (f.series || ''), all = shelf.groups.get(key);
			if(all) all.push(f);
			else shelf.groups.set(key, [f]);
		}
		for(const [key, all] of shelf.groups) if(all[0].series) shelf.groups.set(key, inOrder(all));
	}
	return shelf.groups.get(what.category + '/' + (what.series || '')) || [];
}
const numberOf = f => f.sound ? [f.season !== undefined && 'Disc ' + f.season, f.episode !== undefined && 'Track ' + f.episode].filter(Boolean).join(', ')
	: [f.season !== undefined && 'S' + f.season, f.episode !== undefined && 'E' + f.episode].filter(Boolean).join(' ');
// An album is a series of sounds. Who made it: the same for all of them, perhaps with a guest here and there, or various.
const isAlbum = parts => parts.length > 0 && parts.every(f => f.sound);
function artistOf(parts) {
	const all = parts.map(f => f.artist).filter(Boolean), first = all.reduce((a, b) => b.length < a.length ? b : a, all[0] || '');
	return all.every(a => a === first || (a.startsWith(first) && /^[\s,;&/(]/.test(a.slice(first.length)))) ? first : 'Various artists';
}
// What comes after a file: in its series, or else in its section of the library.
function nextOf(f) {
	const all = partsOf(f);
	return all[all.indexOf(f) + 1] || null;
}
function beforeOf(f) {
	const all = partsOf(f);
	return all[all.indexOf(f) - 1] || null;
}
// Whether it begins by itself: the next part of a series, or the next piece of music.
const follows = (f, next) => !!next && (f.sound ? next.sound : !!next.series);
// How much of something that was begun is left, in words. e: { at, duration }, in seconds
function leftOf(e) {
	if(e.sent && !e.at) return 'Sent to your TV';
	if(!e.at) return 'Next';
	if(!(e.duration > e.at)) return 'Begun';
	const left = e.duration - e.at;
	return left < 60 ? 'Less than a minute left' : Math.round(left / 60) + ' min left';
}
