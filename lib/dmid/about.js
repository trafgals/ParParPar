"use strict";

// What a file says about itself: its title, the series it belongs to, and when and where
// it was filmed. All of it comes from its name, from what is written in it, and from a
// file with the same name and the ending .nfo next to it. Nobody else is asked.
// For music, the album is the series, its discs are the seasons, and its tracks the episodes.

const fs = require('fs');
const path = require('path');
const library = require('./library');
const { isSound } = require('./media');
const { oneLine, clean } = require('./text');

// Where the title is over, in the names that files with films and series often have.
const TECHNICAL = /^(\d{3,4}[pi]|[48]k|uhd|hdr\d*|sdr|dv|web|web-?dl|web-?rip|blu-?ray|b[dr]-?rip|dvd(-?rip)?|hdtv|remux|proper|repack|extended|uncut|remastered|multi|[xh][ .]?26[45]|hevc|avc|av1|xvid|aac.*|e?ac-?3|ddp?\d.*|dts.*|truehd|atmos|flac|10bit|8bit)$/i;
// Names that cameras and phones give: there is no title in them.
const CAMERA = /^((vid|img|mov|pxl|mvi|dsc[nf]?|dji|gopr|gx|gh|gp|p|c|clip|video|whatsapp video|screen recording)[ _-]?)?[\d _.-]*(t\d+z?)?([ _-]?(ls|ts|sm|mp|d|0\d+))*$/i;
const YEAR = /^(19[2-9]\d|20\d\d)$/;
const DAY = /(?<!\d)((?:19|20)\d\d)([-_.]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])(?:[T _-]*(?:at )?([01]\d|2[0-3])([-_.:]?)([0-5]\d)(?:\6([0-5]\d)(?:[.,]?\d{3}(?![\dpi]))?)?(?!\d)|(?!\d))/;

const number = s => s === undefined || s === null || s === '' || !/^\d{1,6}$/.test(String(s).trim()) || Number(s) > 100000 ? undefined : Number(s);

// From a file name: { title, series, season, episode, date, year }, each of which can be missing.
function fromName(name) {
	const out = {};
	let text = path.basename(name, path.extname(name));
	const day = DAY.exec(text);
	if(day) {
		const [all, y, , m, d, hour, , minute, second] = day, date = `${y}-${m}-${d}` + (hour ? `T${hour}:${minute}` + (second ? ':' + second : '') : '');
		if(library.isDate(date)) {
			out.date = date;
			if(CAMERA.test(text)) return out;
			// What is around it is the title.
			text = text.slice(0, day.index) + ' ' + text.slice(day.index + all.length);
			if(CAMERA.test(text.trim())) return out;
		}
	} else if(CAMERA.test(text)) return out;
	// Dots and underlines instead of spaces, or as well as them. Then "3.5 km", "Dr. No" and "S.W.A.T." stay.
	if(!/\s/.test(text.trim())) text = text.replace(/[._]+/g, ' ');
	else text = text.replace(/_+/g, ' ').replace(/(?<=[^\s.]{2})\.(?=[^\s.]{2})/g, (dot, at, all) => /\d\.\d/.test(all.slice(at - 1, at + 2)) ? dot : ' ');
	const tidy = s => oneLine(s).replace(/^[\s\-–_.,]+|[\s\-–_.,([]+$/g, '');
	const title = s => {
		const words = tidy(s).split(' '), kept = [];
		for(const [i, w] of words.entries()) {
			const bare = w.replace(/^[([]+|[)\]]+$/g, '');
			if(i && TECHNICAL.test(bare)) break;
			// "Blade Runner 2049 2017 1080p", but not "2001" alone, nor a year that is part of a sentence.
			if(i && YEAR.test(bare) && (bare !== w || !words[i + 1] || TECHNICAL.test(words[i + 1].replace(/^[([]+|[)\]]+$/g, '')))) {
				out.year = Number(bare);
				break;
			}
			kept.push(w);
		}
		return tidy(kept.join(' '));
	};
	const e = /^(.*?)[\s\-–_.]*(?:\bs(\d{1,4})[\s._-]*e(\d{1,5})(?:[\s._-]*e?\d{1,5}(?=\D|$))?|\b(\d{1,2})x(\d{2,3}))\b(.*)$/i.exec(text);
	if(e) {
		out.series = title(e[1]) || undefined;
		out.season = Number(e[2] || e[4]);
		out.episode = Number(e[3] || e[5]);
		text = e[6];
		if(!out.series) { delete out.season; delete out.episode; }
	}
	const t = title(text);
	if(t && !(e && TECHNICAL.test(t))) out.title = t;
	else if(out.series) out.title = `Episode ${out.episode}`;
	return out;
}

// From what is written in a video: see `tags` of convert.probe. places: whether to look for where, too.
function fromTags(tags, places) {
	const all = {}, out = {};
	for(const [k, v] of Object.entries(tags || {})) all[k.toLowerCase()] = String(v);
	const own = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)/.exec(all['com.apple.quicktime.creationdate'] || ''), utc = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(all.creation_time || '') ? new Date(all.creation_time) : null;
	// The first is what the clock said there. The other has to be turned into what it says here.
	if(own) out.date = `${own[1]}T${own[2]}`;
	else if(utc && !isNaN(utc) && library.isDate(all.creation_time.slice(0, 19)) && utc.getUTCFullYear() > 1990) {
		const two = n => String(n).padStart(2, '0');
		out.date = `${utc.getFullYear()}-${two(utc.getMonth() + 1)}-${two(utc.getDate())}T${two(utc.getHours())}:${two(utc.getMinutes())}:${two(utc.getSeconds())}`;
	}
	if(out.date && !library.isDate(out.date)) delete out.date;
	if(oneLine(all.title || '')) out.title = oneLine(all.title);
	if(oneLine(all.show || '')) {
		out.series = oneLine(all.show);
		out.season = number(all.season_number);
		out.episode = number(all.episode_sort);
	}
	if(places) {
		const at = /^([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)/.exec(all['com.apple.quicktime.location.iso6709'] || all.location || '');
		const place = at && [Number(at[1]), Number(at[2])].map(n => Math.round(n * 1e5) / 1e5);
		if(place && library.isPlace(place) && (place[0] || place[1])) out.place = place;
	}
	return out;
}

// From the name of a sound file: "03 - So What" or "1-03 So What", and "Miles Davis - So What".
// "99 Luftballons" has no number.
function fromSong(name) {
	const said = fromName(name);
	if(said.series || said.date) return said;
	const base = path.basename(name, path.extname(name));
	// "2.05.Blue.in.Green": the first dot is not in place of a space.
	const text = oneLine(/\s/.test(base.trim()) ? base.replace(/_+/g, ' ') : base.replace(/^(\d{1,2})\.(?=\d{2}\D)/, '$1-').replace(/[._]+/g, ' '));
	const out = {}, m = /^(?:(\d{1,2})[-.])?(0\d{1,2}|\d{1,3}(?=\s*[-\u2013.)]\s))(?:\s*[-\u2013.)]\s*|\s+)(?=\S)(.+)$/.exec(text);
	if(m) {
		out.episode = Number(m[2]);
		if(Number(m[1]) > 1) out.season = Number(m[1]);
	}
	const parts = (m ? m[3] : text).split(/\s+[-\u2013]\s+/);
	if(parts.length === 2) out.artist = parts[0];
	out.title = parts.length === 2 ? parts[1] : m ? m[3] : text;
	return out;
}
// From what is written in a sound file.
function fromMusic(tags) {
	const all = {}, out = { details: {} };
	for(const [k, v] of Object.entries(tags || {})) if(!(k.toLowerCase() in all)) all[k.toLowerCase()] = oneLine(String(v));
	// "3/12"
	const of = (name, total) => {
		const m = /^(\d{1,5})(?:\s*\/\s*(\d{1,5}))?$/.exec(all[name] || '');
		return m ? [Number(m[1]), Number(m[2] || all[total] || 0)] : [];
	};
	const [track] = of('track', 'tracktotal'), [disc, discs] = of('disc', 'disctotal');
	if(all.title) out.title = all.title;
	if(all.album) {
		out.series = all.album;
		if(track) out.episode = track;
		if(disc > 1 || (disc && discs > 1)) out.season = disc;
	}
	if(all.artist || all.album_artist) out.artist = all.artist || all.album_artist;
	// Tells two albums of the same name apart, see curate.add.
	if(all.album && all.album_artist && all.compilation !== '1' && !/^various\b/i.test(all.album_artist)) out.albumArtist = all.album_artist;
	const year = /^(?:1[4-9]|20)\d\d(?=\D|$)/.exec(all.date || all.year || '');
	if(year) out.details.Year = year[0];
	for(const [name, tag] of [['Genre', 'genre'], ['Composer', 'composer']]) if(all[tag] && all[tag] !== all.artist) out.details[name] = all[tag];
	return out;
}

// From the file that programs for film collections write: a little XML.
function fromNfo(text) {
	const get = tag => {
		const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([^]*?)</${tag}>`, 'i').exec(text);
		if(!m) return undefined;
		const NAMES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
		return clean(m[1].replace(/^\s*<!\[CDATA\[([^]*?)\]\]>\s*$/, '$1').replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|(lt|gt|quot|apos|amp));/gi, (all, d, h, name) => {
			if(name) return NAMES[name.toLowerCase()];
			try { return String.fromCodePoint(d ? Number(d) : parseInt(h, 16)); } catch(e) { return ''; }
		})) || undefined;
	};
	const one = tag => { const s = get(tag); return s && oneLine(s); };
	const out = { title: one('title'), series: one('showtitle'), season: number(one('season')), episode: number(one('episode')), year: number(one('year')), details: {} };
	const day = one('aired') || one('premiered');
	if(library.isDate(day)) out.day = day; // when it was first shown, which is not when it was filmed
	if(!out.series) delete out.season, delete out.episode;
	for(const [name, tag] of [['Description', 'plot'], ['Director', 'director'], ['Genre', 'genre']]) {
		const v = name === 'Description' ? get(tag) : one(tag);
		if(v) out.details[name] = v;
	}
	return out;
}

const both = (a, b) => Object.assign({}, a, Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)));

// A picture for a sound file: one with its name, or if it brings none along that of its folder.
async function pictureFor(file, own) {
	const names = await fs.promises.readdir(path.dirname(file)).catch(() => []), base = path.basename(file, path.extname(file)).toLowerCase();
	const wanted = [base, ...(own ? [] : ['cover', 'folder', 'front', 'album'])];
	const found = wanted.map(w => names.find(n => /\.(jpe?g|png|webp)$/i.test(n) && path.basename(n, path.extname(n)).toLowerCase() === w)).find(Boolean);
	return found && path.join(path.dirname(file), found);
}
async function describeSound(file, info, here) {
	const named = fromSong(file), { details, ...tagged } = fromMusic(info && info.tags), out = both(named, tagged);
	if(!out.series) delete out.season, delete out.episode;
	if(here) out.cover = await pictureFor(file, info && info.picture);
	if(!out.title && out.date) out.title = out.date.slice(0, 16).replace('T', ' ');
	for(const k of Object.keys(out)) if(out[k] === undefined) delete out[k];
	return Object.assign(out, { details });
}

// All of it: { title, series, season, episode, artist, albumArtist, date, place, cover, details }, each of which can be missing.
//   file: a file on this computer, or only its name, without opts.here
//   info: from convert.probe, or convert.listen for sounds, or null if nothing is known. opts: here, places
async function describe(file, info, opts) {
	if(isSound(file)) return describeSound(file, info, opts && opts.here);
	const { here, places } = opts || {}, base = file.slice(0, file.length - path.extname(file).length), named = fromName(file), tags = info ? fromTags(info.tags, places) : {};
	const out = both(both(tags, named), { title: named.title || tags.title, date: tags.date && named.date && tags.date.startsWith(named.date) ? tags.date : named.date || tags.date });
	let details = {};
	if(here) {
		const text = await fs.promises.readFile(base + '.nfo').then(d => d.length <= 1 << 20 ? d.toString('utf8') : '', () => '');
		if(/<(movie|episodedetails|musicvideo|video)\b/i.test(text)) {
			const { details: more, day, ...said } = fromNfo(text);
			Object.assign(out, both(out, said));
			details = more;
			if(day) details['First shown'] = day;
		}
		for(const end of ['-poster', '', '-thumb', '-fanart']) {
			const picture = ['.jpg', '.jpeg', '.png', '.webp'].map(e => base + end + e).find(f => f !== file && fs.existsSync(f));
			if(!picture) continue;
			out.cover = picture;
			break;
		}
	}
	if(out.year) details.Year = String(out.year);
	delete out.year;
	if(!out.title && out.date) out.title = out.date.slice(0, 16).replace('T', ' ');
	for(const k of Object.keys(out)) if(out[k] === undefined) delete out[k];
	return Object.assign(out, { details });
}

module.exports = { describe, fromName, fromTags, fromSong, fromMusic, fromNfo };
