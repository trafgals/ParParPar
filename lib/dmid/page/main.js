"use strict";

// What the page does: opens links, shows libraries, plays files and chooses
// the version that the connection can carry.

const base = location.pathname;
let current = null;  // the open link
let choice = 'auto'; // 'auto', or the id of what to play
let speed = 0;       // of the connection to Usenet, in bytes per second
let view = null;     // what is being played: { item, source, el, at, ... }
let file = null;     // if it was picked from a library, what that says about it
let shelf = null;    // the library that was read last
let networks = 0;    // how often the computer has got one back
let atOnline = null; // what to do when that happens the next time
const lost = [];     // how to ask again for the pictures that could not be had

// retry: does the same again, for a button. Nobody has to press it when there is a
// network again, not even if that was before the error could be shown: "on" says
// what "networks" was when it began.
function showError(text, retry, label, on = networks) {
	atOnline = null;
	if(retry && !label && on !== networks) return retry();
	atOnline = (!label && retry) || null;
	$('error').textContent = text || '';
	$('error').hidden = !text;
	$('again').hidden = !retry;
	$('again').firstChild.textContent = label || 'Try again';
	$('again').firstChild.onclick = retry || null;
	$('notice').hidden = !text && !retry;
}

// For the button of a problem: does the same again, unless the viewer has gone
// elsewhere by then. First, dmid has to forget that it could not reach the news
// server, or it would only say so again.
const tryAgain = (still, work) => async () => {
	showError('');
	await forgetOutage();
	if(still()) work();
};
async function forgetOutage() {
	try { await fetch(base + 'api/retry', { method: 'POST' }); } catch(e) { return; /* the next request says why */ }
	for(const again of lost.splice(0)) again();
}
addEventListener('online', () => {
	networks++;
	(atOnline || forgetOutage)(); // there may be something on its way
});
// Shows a picture. There is none as long as it cannot be had, and then it is asked
// for again if it is still wanted.
function showPicture(img, src, wanted = () => img.isConnected && img.getAttribute('src') === src) {
	const on = networks;
	img.hidden = false;
	img.src = src;
	img.onerror = () => {
		const again = () => { if(wanted()) showPicture(img, src, wanted); };
		img.hidden = true;
		if(on === networks) lost.push(again);
		else again();
	};
}
function noPicture(img) {
	img.hidden = true;
	img.removeAttribute('src');
}

function facts(item) {
	const list = [['file', size(item.size)]], { stats } = item;
	if(stats.bytes) list.push(['down', size(stats.bytes) + ' read from Usenet']);
	if(stats.repaired) list.push(['mended', plural(stats.repaired, 'missing part', 'missing parts') + ' repaired']);
	if(stats.lost) list.push(['warning', plural(stats.lost, 'part', 'parts') + ' cannot be repaired while watching: the picture may break up there. A download may still bring it back']);
	const now = JSON.stringify(list);
	if($('facts').dataset.shown === now) return;
	$('facts').dataset.shown = now;
	$('facts').replaceChildren(...list.map(([name, text]) => make('span', { className: name === 'warning' ? 'bad' : '' }, icon(name), text)));
}

const kindOf = source => (source.type || '').split('/')[0];
const everything = item => [...item.versions, item].filter(s => kindOf(s) === 'video' || !item.versions.length);
// What can be played with the sound that was chosen, lowest bitrate first.
const sources = item => {
	const all = everything(item), fit = all.filter(tracks.has), can = fit.length ? fit : all;
	if(!item.bitrate || !can.includes(item) || (view && view.unplayable.has(item.id))) return can;
	// A version that needs as much as the original is only for those who cannot play that.
	return can.filter(s => s === item || s.bitrate < item.bitrate);
};
const labelOf = (item, source) => source === item || source.id === item.id ? 'Original' + (item.label ? ' (' + item.label + ')' : '') : source.label;

// What "Auto" plays. Start with the smallest, so that something shows soon, and
// go up when the connection has proved fast enough.
function automatic(item) {
	const all = sources(item);
	if(!item.versions.length) return item;
	const now = view && view.item.id === item.id ? view : null;
	let best = all[0];
	if(!now) return best;
	if(now.at > 3) for(const s of all) if(s.bitrate && s.bitrate <= speed * 8 * 0.7 && allowed(s)) best = s;
	// What plays without stopping can stay, even if the line seems slower now.
	return now.source.bitrate >= best.bitrate && allowed(now.source) ? now.source : best;
}
// Not what this browser cannot play, nor what stopped too often a while ago.
const allowed = s => !view.unplayable.has(s.id) && !(s.bitrate >= view.tooMuch && performance.now() < view.tooMuchUntil);

// While a small version plays well, tries whether the line can carry a better one.
async function tryBetter() {
	const v = view, { el, item, source } = v, now = performance.now();
	if(choice !== 'auto' || el.paused || el.seeking || now < v.nextTry || !(el.currentTime > 3)) return;
	const better = sources(item).find(s => s.bitrate > source.bitrate && allowed(s));
	let ahead = 0;
	for(let i = 0; i < el.buffered.length; i++)
		if(el.buffered.start(i) <= el.currentTime) ahead = Math.min(el.duration, el.buffered.end(i)) - el.currentTime;
	if(!better || ahead < Math.min(6, el.duration - el.currentTime - 1)) return;
	v.pause = Math.min(300000, (v.pause || 15000) * 2); // on a slow line this only costs data
	v.nextTry = now + v.pause;
	try { await fetch(base + 'api/try/' + better.id + '/' + (el.currentTime / el.duration).toFixed(6), { method: 'POST' }); } catch(e) { return; }
	if(view === v) refresh();
}
function wantedSource(item) {
	return (choice !== 'auto' && everything(item).find(s => s.id === choice)) || automatic(item);
}

// A picture of the moment, to look at while something else is being loaded.
function snapshot(el) {
	if(!el.videoWidth || el.readyState < 2) return '';
	const c = document.createElement('canvas'), scale = Math.min(1, 960 / el.videoWidth);
	c.width = el.videoWidth * scale;
	c.height = el.videoHeight * scale;
	try {
		c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
		return c.toDataURL('image/jpeg', .8);
	} catch(e) { return ''; }
}

function load(source, from) {
	// What is still loading is paused as well. See player() for who paused it.
	const { el } = view, paused = el.paused && (el.readyState > 0 || !el.autoplay);
	if(el.tagName === 'VIDEO') el.poster = snapshot(el);
	view.source = source;
	view.on = networks;
	view.stalls = [];
	el.autoplay = !paused; // or a paused video would go on by itself
	el.src = tracks.path(source);
	if(from) el.currentTime = from;
	if(el.play && !paused) el.play().catch(() => {});
	menu(view.item);
}

function stalled() {
	const { el, item, source } = view, now = performance.now();
	// Waiting right after a start or a jump is normal.
	if(el.seeking || el.paused || now - view.moved < 3000) return;
	view.stalls = view.stalls.filter(t => now - t < 60000).concat(now);
	if(choice !== 'auto' || view.stalls.length < 2) return;
	view.tooMuch = source.bitrate || Infinity;
	view.tooMuchUntil = now + 300000;
	const lower = sources(item).filter(s => s.bitrate && s.bitrate < view.tooMuch).pop();
	if(lower) load(lower, view.at);
}

async function failed() {
	const v = view, { item, el, source: tried } = v;
	if(!current || current.id !== item.id) return;
	// Tell a server problem from a format the browser cannot play.
	const code = el.error ? el.error.code : 0;
	let why = '', from = v.at, label = '';
	try {
		const now = (await (await fetch(base + 'api/state')).json()).items.find(i => i.id === item.id);
		const source = now && [now, ...now.versions].find(s => s.id === tried.id);
		if(!source) why = 'This link is not open any more. Open it again.';
		else if(source.problem) why = 'Could not read from the news server: ' + source.problem;
		else if(code === 3 && v.at > 0) {
			why = 'This part of the video is damaged, or this browser cannot decode it.';
			from = v.at + 10;
			label = 'Skip 10 seconds';
		} else if(v.played.has(tried.id) || code === 2) why = 'The connection was interrupted.';
	} catch(e) { why = app.gone; }
	if(view !== v || v.source !== tried || !current || current.id !== item.id) return; // moved on in the meantime
	if(!why) {
		// The small versions are in a format that every browser knows.
		v.unplayable.add(tried.id);
		const other = sources(item).filter(s => !v.unplayable.has(s.id)).pop();
		if(other) {
			choice = other.id;
			load(other, v.at);
			$('playing').textContent = 'This browser cannot play the original. Most video players can: see below.';
			return;
		}
		showError('This browser cannot play this kind of file. VLC or mpv most likely can: see below.');
		return stage(null);
	}
	showError(why, tryAgain(() => view === v && v.source === tried, () => load(tried, from)), label, v.on);
}

// Puts something to look at or listen to on the stage, or nothing.
function stage(el, item, kind, picture) {
	afterwards.stop();
	controls.detach(kind === 'video');
	$('screen').replaceChildren(...(el ? [el] : []));
	if(kind === 'audio' && picture) {
		const art = $('screen').appendChild(make('img', { className: 'art', alt: '' }));
		showPicture(art, picture);
	}
	$('stage').hidden = !el;
	$('stage').dataset.kind = kind || '';
	if(kind === 'video' || kind === 'audio') controls.attach(el, item, kind);
}

const PICTURE_AT = .2; // which part of the way through a video stands for all of it
const stillOf = item => item.stills ? item.stills.path + Math.floor(item.stills.count * PICTURE_AT) : null;

// Fetches the beginning of what comes next, so that music goes on at once.
async function prepare(f) {
	try {
		const { path } = await (await fetch(base + 'api/open', { method: 'POST', body: f.link })).json();
		if(path) await (await fetch(path, { headers: { Range: 'bytes=0-524287' } })).arrayBuffer();
	} catch(e) { /* then it takes a moment */ }
}
// Goes on to the next file of the library.
function forward(f) {
	going = '#' + shelf.id + '/' + f.id;
	location.hash = going;
}

function player(item) {
	tracks.choose(item, () => {
		if(!view) return;
		if(choice !== 'auto' && !tracks.has(view.source)) choice = 'auto';
		load(wantedSource(item), view.at);
	});
	const source = wantedSource(item), kind = kindOf(source), next = file && nextOf(file), goesOn = follows(file || {}, next);
	view = { item, source, on: networks, el: null, at: 0, moved: 0, stalls: [], nextTry: 0, tooMuch: Infinity, tooMuchUntil: 0, played: new Set(), unplayable: new Set(),
		from: file ? shelf.id : undefined, next: goesOn ? next.id : undefined };
	const shown = ['video', 'audio', 'image'].includes(kind);
	$('hinttitle').textContent = shown ? 'Watch in another player' : 'Open in another program';
	if(!shown) {
		$('hint').textContent = 'This is not a video, sound or picture that a browser can show. You can download it, or open this address in another program.';
		view = null;
		return stage(null);
	}
	$('hint').textContent = 'Open this address in it. In VLC: Media, then Open Network Stream. For mpv: mpv followed by the address.';
	const v = view, el = v.el = document.createElement(kind === 'image' ? 'img' : kind);
	const cover = (file && file.cover) || (file && file.sound && file.series && (partsOf(file.series).find(f => f.cover) || {}).cover) || stillOf(item);
	if(cover) backdrop.picture(cover);
	else if(kind === 'audio') backdrop.plain(); // nothing to see will follow
	if(kind === 'image') {
		el.alt = item.name;
		el.addEventListener('load', () => { if(view === v) backdrop.take(el, el.naturalWidth, el.naturalHeight); });
	} else {
		el.autoplay = true;
		el.preload = 'auto';
		if(kind === 'video') {
			el.playsInline = true;
			if(cover) el.poster = cover;
			backdrop.follow(el);
			tracks.attach(el);
		}
	}
	// Whether it goes on by itself when another version is loaded.
	el.addEventListener('play', () => { el.autoplay = true; });
	el.addEventListener('pause', () => { el.autoplay = false; });
	// Loading again resets the time to 0, which is not where the viewer was.
	el.addEventListener('timeupdate', () => { if(el.currentTime) { v.at = el.currentTime; v.played.add(v.source.id); mark(); if(view === v && !el.seeking) watching.note(v, false); } });
	el.addEventListener('pause', () => { if(view === v && el.readyState > 1 && !el.seeking) watching.note(v, true); });
	el.addEventListener('ended', () => {
		if(view !== v || !goesOn) return;
		if(file.sound) forward(next); else afterwards.offer(next, () => forward(next));
	});
	if(goesOn && file.sound) el.addEventListener('timeupdate', () => {
		if(v.prepared || view !== v || !(el.duration - el.currentTime < 30)) return;
		v.prepared = true;
		prepare(next);
	});
	el.addEventListener('play', () => { if(view === v) afterwards.stop(); });
	el.addEventListener('seeking', () => { v.moved = performance.now(); });
	el.addEventListener('seeked', () => { v.at = el.currentTime; mark(); });
	el.addEventListener('playing', () => { v.moved = Math.max(v.moved, performance.now() - 2000); });
	el.addEventListener('loadstart', () => { v.moved = performance.now(); });
	el.addEventListener('waiting', () => {
		if(view !== v) return;
		stalled();
		const src = el.src;
		setTimeout(() => { if(view === v && el.src === src && el.readyState < 3 && !v.item.problem) stalled(); }, 8000);
	});
	el.addEventListener('error', () => { if(view === v && el.getAttribute('src')) failed(); });
	strip(item);
	// Not before the video plays: on a slow line it needs all there is.
	el.addEventListener('canplay', () => { if(view === v) $('strip').querySelectorAll('img').forEach((img, n) => showPicture(img, item.stills.path + n)); }, { once: true });
	stage(el, item, kind, cover);
	el.src = tracks.path(source);
	const earlier = file && beforeOf(file);
	system.show(file, kind === 'image' ? null : item, cover, file && (() => { if(earlier && el.currentTime < 4) forward(earlier); else el.currentTime = 0; }), next && (() => forward(next)));
	const from = kind === 'image' ? 0 : watching.from(item.id);
	if(!from) return;
	el.currentTime = v.at = v.noted = from;
	el.addEventListener('playing', () => controls.say('Continuing at ' + clock(from), 2500), { once: true });
}

// The menu shows what there is; the address and download below follow it.
function menu(item) {
	const all = everything(item);
	$('quality').hidden = !item.versions.length;
	const options = [['auto', 'Auto'], ...all.map(s => [s.id, labelOf(item, s) + (s.bitrate ? ', ' + rate(s.bitrate) : '')])];
	if($('choice').dataset.shown !== JSON.stringify(options)) {
		$('choice').dataset.shown = JSON.stringify(options);
		setOptions($('choice'), options);
	}
	$('choice').value = choice;
	const chosen = all.find(s => s.id === choice) || item;
	$('url').value = location.origin + (tracks.has(chosen) ? tracks.path(chosen) : chosen.path);
	// With "Auto" too this is one fixed version, so say which.
	const name = chosen === item ? 'original' : chosen.label;
	labelIn($('copy')).textContent = 'Copy address' + (item.versions.length ? ' of ' + name : '');
	labelIn($('save')).textContent = 'Download' + (item.versions.length ? ' ' + name + ' (' + size(chosen.size) + ')' : '');
	$('save').onclick = () => app.save(chosen);
	if(choice === 'auto') $('playing').textContent = view ? 'Playing ' + labelOf(item, view.source) + (speed ? '. Your connection: ' + rate(speed * 8) : '') : '';
	else if(view && !view.unplayable.size) $('playing').textContent = '';
	$('playing').hidden = !$('playing').textContent || (!item.versions.length && !(view && view.unplayable.size));
}
$('choice').addEventListener('change', () => {
	choice = $('choice').value;
	const next = wantedSource(current);
	if(!tracks.has(next)) tracks.reset(); // better this than not to get what was asked for
	if(view && next.id !== view.source.id) { showError(''); load(next, view.at); }
	menu(current);
	$('choice').blur();
});

// The still pictures, for now without the pictures: what is below must not move when they come.
function strip(item) {
	const s = item.stills;
	$('strip').hidden = !s;
	if(!s) return $('strip').replaceChildren();
	const width = Math.round(80 * s.width / s.height);
	$('strip').replaceChildren(...Array.from({ length: s.count }, (_, n) => {
		// Only those in sight are fetched.
		const b = make('button', { type: 'button' }, make('img', { loading: 'lazy', alt: '', width, height: 80 }), make('span', {}, clock(n * s.every)));
		b.style.width = width + 'px';
		b.setAttribute('aria-label', 'Go to ' + clock(n * s.every));
		b.onclick = () => { view.el.currentTime = n * s.every; view.el.play().catch(() => {}); };
		return b;
	}));
	mark();
}
// Shows in the strip where the video is.
function mark() {
	if(!view || !view.item.stills || $('strip').hidden) return;
	const now = $('strip').children[Math.floor(view.el.currentTime / view.item.stills.every)];
	const before = $('strip').querySelector('[aria-current=true]');
	if(!now || now === before) return;
	if(before) before.removeAttribute('aria-current');
	now.setAttribute('aria-current', 'true');
	// Not while the viewer is looking for something in it.
	if(!$('strip').matches(':hover, :focus-within'))
		$('strip').scrollTo({ left: now.offsetLeft - ($('strip').clientWidth - now.offsetWidth) / 2, behavior: 'smooth' });
}

// Titles and details come from whoever made the library: only ever set as text.
function details(target, list, onpick) {
	target.hidden = !list.length;
	target.replaceChildren(...list.flatMap(([name, value, to]) => {
		const dd = make('dd', { dir: 'auto' });
		if(to) dd.append(make('a', { href: to }, value));
		else if(onpick && to !== false && value.length <= 60)
			dd.append(make('button', { type: 'button', title: 'Show others with this in the library', onclick: () => onpick(value) }, value));
		else dd.textContent = value;
		return [make('dt', { dir: 'auto' }, name), dd];
	}));
}

// The address says what to show: #<file>, #<library>, #<library>/<file> or #<library>/~<series>.
function place() {
	const [a, b] = location.hash.slice(1).split('/');
	if(b && b[0] === '~') try { return { library: null, id: a, series: decodeURIComponent(b.slice(1)) }; } catch(e) { /* then the library */ }
	return b && b[0] !== '~' ? { library: a, id: b } : { library: null, id: a };
}
const seriesAt = (id, series) => '#' + id + '/~' + encodeURIComponent(series);

// What a library says about a file besides its title: names, values, and where these lead.
// Without the last, to others with the same; false: to nothing.
function said(f, library) {
	const list = [];
	if(f.artist) list.push(['Artist', f.artist]);
	if(f.sound && f.series) list.push(['Album', [f.series, f.season !== undefined && 'disc ' + f.season, f.episode !== undefined && 'track ' + f.episode].filter(Boolean).join(', '), seriesAt(library, f.series)]);
	else if(f.series) list.push(['Series', [f.series, f.season !== undefined && 'season ' + f.season, f.episode !== undefined && 'episode ' + f.episode].filter(Boolean).join(', '), seriesAt(library, f.series)]);
	if(f.date) {
		const [day, time] = f.date.split('T'), [y, m, d] = day.split('-').map(Number);
		list.push(['Date', new Date(y, m - 1, d).toLocaleDateString(undefined, { dateStyle: 'long' }) + (time ? ', ' + time.slice(0, 5) : ''), false]);
	}
	if(f.place) list.push(['Place', f.place.map((n, i) => Math.abs(n).toFixed(4) + '° ' + (i ? n < 0 ? 'W' : 'E' : n < 0 ? 'S' : 'N')).join(', '), false]);
	return [...list, ...f.details];
}

async function readShelf(id) {
	let r, list;
	try { r = await fetch(base + 'api/library/' + id); list = await r.json(); } catch(e) { throw new Error(app.gone); }
	if(!r.ok) throw new Error(list.error);
	for(const f of list.files) f.text = [f.title, f.name, numberOf(f), ...said(f, id).flatMap(([name, value]) => [name, value])].join('\n').toLowerCase();
	return list;
}

// A picture with what stands in for it, if there is none or it cannot be had.
function cover(src, instead, time) {
	const box = make('div', { className: 'cover' }, instead);
	if(src) {
		box.append(make('img', { loading: 'lazy', alt: '' })); // only those in sight are fetched
		showPicture(box.lastChild, src);
	}
	if(time) box.append(make('span', {}, time));
	return box;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const ending = name => (/\.(\w{1,5})$/.exec(name) || ['', 'File'])[1].toUpperCase();
function card(f) {
	const picture = cover(f.cover, ending(f.name), f.duration ? clock(f.duration) : '');
	picture.append(icon('play'));
	if(f.sound) picture.classList.add('whole');
	const about = [f.artist, f.series && numberOf(f), ...f.details.map(d => d[1]).filter(v => v.length <= 40).slice(0, 2)].filter(Boolean).slice(0, 2).join('\u00a0· ') || size(f.size);
	return make('li', {}, make('a', { href: '#' + shelf.id + '/' + f.id }, picture, make('strong', { dir: 'auto' }, f.title), make('small', { dir: 'auto' }, about)));
}
// One card for all of a series.
function stack(series) {
	const parts = partsOf(series), seasons = new Set(parts.map(f => f.season).filter(n => n)).size, album = isAlbum(parts);
	const picture = cover((parts.find(f => f.cover) || {}).cover, icon(album ? 'music' : 'library'), album ? plural(parts.length, 'track', 'tracks') : plural(parts.length, 'episode', 'episodes'));
	if(album) picture.classList.add('whole');
	return make('li', {}, make('a', { className: 'stack', href: seriesAt(shelf.id, series) }, picture,
		make('strong', { dir: 'auto' }, series), make('small', { dir: 'auto' }, album ? artistOf(parts) || 'Album' : seasons > 1 ? plural(seasons, 'season', 'seasons') : 'Series')));
}

// Shows the library that was read last, or one series out of it.
function fill(series) {
	const now = JSON.stringify([shelf.id, shelf.hash, series || '']), title = series || shelf.title;
	document.title = title;
	if($('library').dataset.shown !== now) {
		const same = $('library').dataset.filtered === shelf.id;
		$('library').dataset.shown = now;
		$('library').dataset.filtered = shelf.id;
		if(!same || series) $('search').value = '';
		$('librarytitle').textContent = title;
		$('up').hidden = !series;
		$('up').firstChild.textContent = '← ' + shelf.title;
		$('up').firstChild.href = '#' + shelf.id;
		const picture = series ? (partsOf(series).find(f => f.cover) || {}).cover : shelf.cover;
		if(picture) showPicture($('librarycover'), picture);
		else noPicture($('librarycover'));
		const parts = series ? partsOf(series) : [], album = isAlbum(parts), artist = album && artistOf(parts);
		// What is the same for all of it.
		const common = parts.length ? parts[0].details.filter(d => parts.every(f => f.details.some(o => o[0] === d[0] && o[1] === d[1]))) : [];
		details($('librarydetails'), series ? [...(artist ? [['Artist', artist]] : []), ...common] : shelf.details);
		const names = new Map(); // what enough files have to be sorted by
		for(const f of shelf.files) for(const n of new Set(f.details.map(d => d[0]))) names.set(n, (names.get(n) || 0) + 1);
		const before = same && !series ? $('sort').value : '', half = shelf.files.length / 2;
		setOptions($('sort'), [['', album ? 'Disc and track' : series ? 'Season and episode' : 'Order of the library'], ['title', 'Title'], ['duration', 'Length'], ['size', 'Size'],
			...(!album && shelf.files.filter(f => f.artist).length >= half ? [['artist', 'Artist']] : []),
			...(shelf.files.filter(f => f.date).length >= half ? [['date', 'Date']] : []),
			...[...names].filter(([, n]) => n >= half).slice(0, 30).map(([n]) => ['detail ' + n, n])]);
		$('sort').value = before;
		if($('sort').selectedIndex < 0) $('sort').value = '';
		for(const f of shelf.files) if(!f.card) f.card = card(f);
		shelf.album = album;
		$('cards').classList.toggle('songs', album);
		shelf.rows = album ? rowsOf(parts, artist) : null;
		watching.marks();
		shelf.series = series || '';
		shelf.laid = null;
	}
	const picture = shelf.cover || (shelf.files.find(f => f.cover) || {}).cover;
	if(picture) backdrop.picture(picture);
	else backdrop.plain();
	filter();
}
// Puts the cards in their order. A series is one card, unless somebody looks for something or sorts.
function arrange(searching) {
	const by = $('sort').value, laid = JSON.stringify([by, searching]);
	if(shelf.laid === laid) return;
	shelf.laid = laid;
	const files = shelf.series ? partsOf(shelf.series) : shelf.files.slice();
	if(by === 'title') files.sort((a, b) => collator.compare(a.title, b.title));
	else if(by === 'duration' || by === 'size') files.sort((a, b) => b[by] - a[by]);
	else if(by === 'artist') files.sort((a, b) => !a.artist - !b.artist || collator.compare(a.artist || '', b.artist || '') || collator.compare(a.series || '', b.series || ''));
	else if(by === 'date') files.sort((a, b) => !a.date - !b.date || (a.date < b.date) - (a.date > b.date));
	else if(by) {
		const value = f => (f.details.find(d => 'detail ' + d[0] === by) || [])[1];
		files.sort((a, b) => {
			const x = value(a), y = value(b);
			return x === undefined || y === undefined ? (x === undefined) - (y === undefined) : collator.compare(x, y);
		});
	}
	const cards = [], met = new Set(), one = f => (shelf.album ? shelf.rows.get(f) : f.card);
	for(const f of files) {
		if(by || searching) cards.push(one(f));
		else if(shelf.series) {
			if(f.season !== undefined && !met.has(f.season)) cards.push(make('li', { className: 'season' }, f.season ? (f.sound ? 'Disc ' : 'Season ') + f.season : 'Specials'));
			met.add(f.season);
			cards.push(one(f));
		} else if(!f.series || partsOf(f.series).length < 2) cards.push(f.card);
		else if(!met.has(f.series)) {
			met.add(f.series);
			cards.push(stack(f.series));
		}
	}
	$('cards').replaceChildren(...cards);
}
function filter() {
	const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean), files = shelf.series ? partsOf(shelf.series) : shelf.files;
	arrange(words.length > 0);
	let n = 0;
	for(const f of files) {
		const el = shelf.album ? shelf.rows.get(f) : f.card;
		el.hidden = !words.every(w => f.text.includes(w));
		if(!el.hidden) n++;
	}
	const all = shelf.album ? plural(files.length, 'track', 'tracks') : plural(files.length, 'file', 'files');
	$('count').textContent = words.length ? n + ' of ' + all : all;
	$('nothing').hidden = n > 0 || !words.length;
}
$('search').addEventListener('input', () => { if(shelf) filter(); });
$('sort').addEventListener('change', () => { if(shelf) filter(); });

const hashOf = (id, series) => series ? seriesAt(id, series) : '#' + id;
let entered = null, picked = null; // which library or series is shown, and what was watched last
const scrolled = new Map(); // how far down, in each of them
// Shows a library or one series of it, and looks whether it has changed.
async function browse(id, series) {
	const known = shelf && shelf.id === id, on = networks, mine = hashOf(id, series);
	if(entered) scrolled.set(entered, scrollY);
	entered = mine;
	$('library').hidden = false;
	if(known) {
		fill(series);
		if(lost.length) forgetOutage(); // it may be over
		scrollTo(0, scrolled.get(mine) || 0);
		const last = shelf.files.find(f => f.id === picked);
		if(last) last.card.firstChild.focus({ preventScroll: true });
	} else {
		$('librarytitle').textContent = $('count').textContent = '';
		$('up').hidden = true;
		$('librarydetails').replaceChildren();
		noPicture($('librarycover'));
		$('nothing').hidden = true;
		$('cards').replaceChildren();
		delete $('library').dataset.shown;
		$('count').textContent = 'Reading the list…';
	}
	try {
		const list = await readShelf(id);
		if(entered !== mine) return;
		if(!known || shelf.hash !== list.hash) shelf = list;
		// Not any more, for example because its name was changed.
		if(series && !shelf.files.some(f => f.series === series)) return void location.replace('#' + id);
		fill(series);
	} catch(e) {
		if(entered !== mine) return;
		if(!known) $('count').textContent = '';
		showError(e.message, tryAgain(() => entered === mine, () => browse(id, series)), '', on);
	}
}
function leave() {
	if(!entered) return;
	scrolled.set(entered, scrollY);
	entered = null;
	$('library').hidden = true;
	scrollTo(0, 0);
}

let picking = null; // what is being opened: #<library>/<file>
let going = null;   // the same, if it follows by itself: until then the last picture stays
// Opens a file of a library on the server.
async function pick({ library, id }) {
	const mine = picking = location.hash, on = networks;
	try {
		if(!shelf || shelf.id !== library) shelf = await readShelf(library);
		const f = shelf.files.find(o => o.id === id);
		const before = watching.get(id);
		if(!f && before) return void openLink(before.link); // it was there once, and can still be watched
		if(!f) throw new Error('This file is not in the library any more.');
		if(!(await fetch(base + 'api/open', { method: 'POST', body: f.link })).ok) throw new Error('This file cannot be opened.');
		if(location.hash === mine) refresh();
	} catch(e) {
		if(location.hash !== mine) return;
		going = null;
		if(current) show(null);
		showError(e.message, tryAgain(() => location.hash === mine, () => pick(place())), '', on);
	}
}

function show(item) {
	if(view && view.el && view.el.duration) watching.note(view, true);
	current = item;
	view = null;
	going = null;
	showError('');
	$('watch').hidden = !item;
	strip({});
	$('songs').hidden = true;
	songs = new Map();
	if(!item) { stage(null); system.show(null, null); document.title = app.title; return; }
	const { library } = place();
	file = (library && shelf && shelf.id === library && shelf.files.find(f => f.id === item.id)) || null;
	document.title = $('name').textContent = file ? file.title : item.name;
	$('back').hidden = $('share').hidden = !file;
	if(file) {
		const { series } = file, inSeries = series && partsOf(series).length > 1;
		$('back').firstChild.textContent = '← ' + (inSeries ? series : shelf.title);
		$('back').firstChild.href = inSeries ? seriesAt(library, series) : '#' + library;
	}
	picked = file && file.id;
	details($('details'), file ? said(file, library) : [], value => {
		$('search').value = value;
		location.hash = library;
	});
	const next = file && nextOf(file);
	$('next').hidden = !next;
	if(next) {
		$('next').setAttribute('aria-label', next.sound ? 'Next track' : 'Next video');
		$('next').title = 'Next: ' + [next.series && numberOf(next), next.title].filter(Boolean).join(' ') + ' (N)';
		$('next').onclick = () => forward(next);
	}
	// The rest of the album, below the one that plays.
	const album = file && file.series ? partsOf(file.series) : [];
	if(album.length > 1 && isAlbum(album)) {
		songs = rowsOf(album, artistOf(album));
		$('songs').hidden = false;
		$('songs').replaceChildren(...songs.values());
		songs.get(file).querySelector('a').setAttribute('aria-current', 'true');
		watching.marks();
	}
	player(item);
	if(!view) backdrop.plain();
	menu(item);
	facts(item);
}

// The links that are open, with a picture where there is one.
function others(list) {
	const now = JSON.stringify(list.map(i => [i.id, i.name, i.cover, i.files, stillOf(i)]));
	if($('list').dataset.shown === now) return;
	$('list').dataset.shown = now;
	$('list').replaceChildren(...list.map(i => {
		const about = i.library ? 'Library' + (i.files ? ', ' + plural(i.files, 'file', 'files') : '') : size(i.size);
		return make('li', {}, make('a', { href: '#' + i.id }, cover(i.library ? i.cover : stillOf(i), i.library ? icon('library') : ending(i.name)),
			make('strong', { dir: 'auto' }, i.name), make('small', {}, about)));
	}));
}

let timer = 0, asking = 0, preset = null, setting = '', looked = false;
// What the page shows as a whole: 'home', 'library' or 'watch'.
function scene(name) {
	if(setting === name) return;
	// Without footage of its own: the colours of the app.
	const plain = n => n === 'home' || tabs.has(n);
	if(plain(name) && !plain(setting)) backdrop.plain();
	document.body.dataset.scene = setting = name;
}
async function refresh() {
	clearTimeout(timer);
	const mine = ++asking;
	let state;
	try { state = await (await fetch(base + 'api/state')).json(); } catch(e) { state = null; }
	if(mine !== asking) return; // a newer one is on its way
	let next = 2000;
	if(state) {
		await watching.read(state.diary);
		if(mine !== asking) return;
		const { items, libraries } = state, { library, id, series } = place(), tab = tabs.has(id) ? id : '';
		for(const t of tabs) $(t).hidden = t !== tab;
		speed = state.speed;
		const open = !library && libraries.some(l => l.id === id);
		let item = items.find(i => i.id === id) || null;
		scene(tab || (open ? 'library' : item || library ? 'watch' : 'home'));
		if(open && entered !== hashOf(id, series)) {
			if(current) show(null);
			showError('');
			browse(id, series);
		} else if(!open) leave();
		// Only the library knows the link of a file that is not open yet, and its title.
		if(library && (!item || !shelf || shelf.id !== library)) {
			if(picking !== location.hash) { showError(''); pick({ library, id }); }
			item = going === location.hash ? current : null;
		} else picking = null;
		// Wait to hear whether there are smaller versions: starting with the
		// original would clog a slow connection.
		if(item && item.looking && !(current && current.id === item.id)) next = 200;
		else if((item && item.id) !== (current && current.id)) {
			if(preset === null) preset = state.quality; // from the command line, for the first link only
			const named = item && sources(item).find(s => s.id === item.id ? preset === 'original' : s.label === preset);
			choice = named ? named.id : 'auto';
			preset = 'auto';
			show(item);
		} else if(item) {
			current = item;
			if(view) {
				view.item = item;
				tracks.update(item);
			}
			facts(item);
			const better = view && $('error').hidden && wantedSource(item);
			if(better && choice === 'auto' && better.id !== view.source.id) load(better, view.at);
			else if(view && $('error').hidden && kindOf(view.source) === 'video') tryBetter();
			menu(item);
		}
		const start = setting === 'home', more = [...libraries, ...items].filter(i => i !== item && !(start && (watching.get(i.id) || { done: true }).library));
		$('recent').hidden = !more.length || open || !!library || !!tab;
		others(more);
		$('watching').hidden = !start || !$('begun').childElementCount;
		$('mine').hidden = !start || !$('known').childElementCount;
		if(start && !looked) watching.look();
		looked = start;
	}
	timer = setTimeout(refresh, next);
}

async function openLink(text) {
	showError('');
	try {
		const r = await fetch(base + 'api/open', { method: 'POST', body: text.trim() });
		const item = await r.json();
		if(!r.ok) return showError(item.error);
		$('link').value = '';
		location.hash = item.id;
		refresh();
	} catch(err) { showError(app.gone); }
}
$('open').addEventListener('submit', e => {
	e.preventDefault();
	openLink($('link').value);
});
// A link, or a .dmid file, can also be dropped anywhere on the page.
// Without "dragenter", nothing would happen if someone lets go right after crossing from one thing to another.
for(const t of ['dragenter', 'dragover']) addEventListener(t, e => { if([...e.dataTransfer.types].some(t => t === 'Files' || t === 'text/plain')) e.preventDefault(); });
addEventListener('drop', async e => {
	if(e.defaultPrevented || e.target.closest('input')) return;
	e.preventDefault();
	const [dropped] = e.dataTransfer.files;
	if(!dropped) return void openLink(e.dataTransfer.getData('text/plain'));
	if(dropped.size > 16384) return showError('This is not a .dmid file. Those are small text files with a link in them.');
	openLink((await dropped.text()).trim().split('\n')[0]);
});

$('copy').addEventListener('click', () => {
	$('url').select();
	copy($('copy'), $('url').value);
});
$('share').addEventListener('click', () => copy($('share'), file.link));
$('sharelibrary').addEventListener('click', () => { if(shelf) copy($('sharelibrary'), shelf.link); });
// Whoever closes the page has stopped watching.
addEventListener('pagehide', () => { if(view && view.el && view.el.duration) watching.note(view, true); });
history.scrollRestoration = 'manual'; // see browse
addEventListener('hashchange', refresh);
refresh();
