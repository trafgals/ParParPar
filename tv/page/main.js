"use strict";

// The pages of the app: the list of what was opened, a library, and entering something new.

const show = name => {
	for(const s of document.querySelectorAll('body > section')) s.hidden = s.id !== name;
	document.body.dataset.view = name;
};
const showing = name => document.body.dataset.view === name;

// --- The first page

let opened = ''; // id of what was opened last, to find it again
let laid = '';   // what is on the page

// Something to choose, with a picture. Whatever comes from a link or a library is only ever set as text.
function card({ picture, instead, title, about, time, onclick }) {
	const cover = make('div', { className: 'cover' }, icon(instead));
	if(picture) cover.append(make('img', { alt: '', src: picture }));
	if(time) cover.append(make('span', {}, time));
	const el = make('div', { className: 'card', tabIndex: 0, onclick }, cover, make('strong', { dir: 'auto' }, title), make('small', { dir: 'auto' }, about || ''));
	el.setAttribute('role', 'button');
	return el;
}
// How far somebody has got: a bar over the picture. e: see seen.js
function far(e) {
	const bar = make('i', {});
	bar.style.width = Math.max(2, Math.min(100, e.at / e.duration * 100)) + '%';
	return bar;
}
function home() {
	cinema.close();
	show('home');
	backdrop.plain();
	laid = '';
	if(cover && seen.get(cover.id) && !pictures.get(cover.id)) pictures.set(cover.id, cover.data);
	cover = null;
	lay();
	// The service may have ended itself. It takes some seconds to start, which have passed
	// by the time that something was chosen.
	seen.look();
}
// Puts what there is on the first page, unless it is there already.
function lay() {
	const sent = seen.sent(), going = seen.begun(), begun = going.slice(0, 12), rows = [
		['Sent to this TV', sent],
		['Continue watching', begun],
		// Those that could not be read yet are only in the list of links.
		['Libraries', [...seen.libraries(), ...kept.list.filter(e => e.library && !seen.get(e.id))]],
		['Links', kept.list.filter(e => !e.library && ![...sent, ...going].some(b => b.id === e.id))]
	].filter(r => r[1].length);
	const now = JSON.stringify(rows.map(([, list]) => list.map(e => [e.id, e.title, e.at, e.sent])));
	if(now === laid) return;
	const all = () => [...$('rows').querySelectorAll('.card')], at = all().indexOf(remote.now()), fresh = !laid || at >= 0 || !remote.now();
	if(at >= 0) opened = all()[at].entry.id;
	laid = now;
	$('rows').innerHTML = '';
	for(const [title, entries] of rows) $('rows').append(make('div', { className: 'row' }, make('h2', {}, title), make('div', {}, ...entries.map(e => {
		const about = e.sent && !e.at ? (e.library ? 'Library' : 'Ready to watch') : e.library ? kept.files[e.id] || '' : e.sent || begun.includes(e) ? leftOf(e) : e.about, el = card({ picture: pictures.get(e.id), instead: e.library ? 'library' : 'play', title: e.title, about, onclick: () => open(e) });
		if(e.at && e.duration) el.firstChild.append(far(e));
		el.entry = e;
		if(!pictures.get(e.id) && seen.get(e.id)) portray(el);
		return el;
	}))));
	if(!rows.length) $('rows').append(make('p', { className: 'quiet', id: 'empty' }, 'Nothing here yet. “Add a link” opens a film or a library.'));
	$('keys').hidden = !rows.length;
	if(!fresh || !$('sheet').hidden) return;
	const cards = all();
	remote.focus(cards.find(c => c.entry.id === opened) || cards[Math.min(Math.max(0, at), cards.length - 1)] || $('add'), at >= 0);
}
// What other devices send shows up by itself while the first page is open. The service asks the news
// server once a minute at most.
const lookOut = () => { if(seen.connected && showing('home') && !document.hidden) seen.look(); };
setInterval(lookOut, 65000);
document.addEventListener('visibilitychange', lookOut);
// Gets a picture for something on the first page that has none, such as what another device has brought.
const asked = new Set();
async function portray({ entry }) {
	if(asked.has(entry.id)) return;
	asked.add(entry.id);
	await service.ask('api/about').catch(() => {}); // it has to be there
	const data = await smallCopy(service.url('/' + kept.key + '/p/' + entry.id));
	if(!data) return void setTimeout(() => asked.delete(entry.id), 60000);
	pictures.set(entry.id, data);
	const el = [...$('rows').querySelectorAll('.card')].find(c => c.entry.id === entry.id);
	if(el && !el.querySelector('img')) el.firstChild.insertBefore(make('img', { alt: '', src: data }), el.firstChild.children[1] || null);
}
seen.onchange = () => {
	if(!$('sheet').hidden) return void setTimeout(seen.onchange, 1000); // not under a question
	if(showing('home')) lay();
	else if(showing('library')) for(const el of $('grid').children) if(el.file) mark(el);
};

let cover = null; // of the film out of a library that is on: { id, data }
function open(entry) {
	opened = entry.id;
	// From now on it is where everything else is that was opened. A song is not among what goes on.
	if(entry.sent) seen.arrived(entry.id).then(() => {
		if(entry.library || seen.get(entry.id) || kept.list.some(e => e.id === entry.id)) return;
		kept.list = [{ id: entry.id, link: entry.link, library: false, title: entry.title, about: '' }, ...kept.list];
		keep();
	});
	if(entry.library) return browse(entry);
	const film = { id: entry.id, link: entry.link, title: entry.title, from: entry.from };
	cinema.watch(film, home);
	const from = seen.get(entry.from);
	if(from) place(film, from); else portrait(entry);
}
// Finds something that was begun in its library, for what comes next.
async function place(film, from) {
	const list = await read(from, film.id).catch(e => note(from.title + ': ' + e.message)), f = list && list.files.find(f => f.id === film.id);
	if(!f || !cinema.watches(film)) return;
	shelf = list;
	cinema.placed(film, { file: f, go: next => play(next, from, home) });
}
// Gets a picture for a link, if there is one: a still out of the film.
async function portrait(entry) {
	if(pictures.get(entry.id)) return;
	for(let n = 0; n < 20; n++) {
		await pause(3000);
		const item = await service.ask('api/state').then(s => s.items.find(i => i.id === entry.id), () => null);
		if(!item) return;
		if(item.stills) return pictures.set(entry.id, await smallCopy(service.url(item.stills.path + Math.floor(item.stills.count * .2))));
		if(item.known) return;
	}
}
// A link that somebody has entered. Throws if it is none.
async function openLink(link) {
	const item = await service.open(link), entry = { id: item.id, link, library: !!item.library, title: item.name, about: item.library ? '' : size(item.size) };
	$('link').value = '';
	kept.list = [entry, ...kept.list.filter(e => e.id !== entry.id)];
	keep();
	open(seen.get(entry.id) || entry);
}
async function remove() {
	const el = remote.now(), { entry } = el || {};
	if(!entry || !await choose('Take “' + entry.title + '” off this list?', 'Nothing is deleted. The link opens it again.' + (seen.connected && seen.get(entry.id) ? ' It also goes from the lists of your other devices.' : ''), [['Take it off', true], ['Keep it', false]])) return;
	const next = el.nextSibling || el.previousSibling;
	opened = next ? next.entry.id : '';
	pictures.set(entry.id, '');
	kept.list = kept.list.filter(e => e.id !== entry.id);
	delete kept.files[entry.id];
	keep();
	laid = '';
	if(seen.get(entry.id)) seen.remove(entry.id);
	lay();
}
$('add').onclick = () => enter('link');
$('setup').onclick = () => enter('server');
$('others').onclick = async () => {
	if(!seen.connected) return enter('devices');
	const answer = await choose('Your devices', seen.problem ? 'Your other devices cannot be told what was watched here: ' + seen.problem : 'This TV shares what was watched, how far, and the libraries with your other devices.',
		[['Look for news now', 'look'], ['Disconnect this TV', 'leave'], ['Back', null]]);
	if(answer === 'look') seen.look();
	if(answer === 'leave') seen.connect(null).catch(e => note(e.message));
};

// --- A library

const PORTION = 60; // so many cards at a time
// The library on show (of a large one, only the files of one section), the section and the series
// of it that somebody has chosen, what of that is to be shown, the entry being read, and the file
// or ~series where the remote was last (/path in a folder), and what is said about the library.
let shelf = null, chosen = '', chapter = '', found = [], reading = null, picked = '', drawn = '', standing = '';
// The section to show: the first, if somebody has not chosen another one.
const sectionOf = list => (sectionsOf(list).find(s => s.category === chosen) || sectionsOf(list)[0] || {}).category;
// All that it has, with its folders as the last one. Of these, "chapter" is the path.
const sectionsOf = list => list.folders ? [...list.sections, { category: 'folders', files: list.folders.files }] : list.sections;
const total = list => sectionsOf(list).reduce((n, s) => n + s.files, 0);
const inFolders = () => sectionOf(shelf) === 'folders';
// Whether everything that is to be shown of a library is there. What is in a folder is read by itself.
const has = entry => !!shelf && shelf.id === entry.id && (!shelf.sections.length || inFolders() || shelf.here.includes(sectionOf(shelf)));

// Reads the list of a library: the section to show, or the one with a file. A TV has little
// memory, so what was read of the others is forgotten.
async function read(entry, id = '') {
	await service.open(entry.link);
	const old = (id ? shelf && shelf.id === entry.id && shelf.files.some(f => f.id === id) : has(entry)) ? shelf : null;
	const ask = (what, more = '') => service.ask('api/library/' + entry.id + (what ? '/' + what : '') + more);
	const listed = section => section === 'folders' ? '' : section;
	let list = await ask(id || listed(old ? sectionOf(old) : chosen), old ? '?known=' + old.hash : '');
	if(!list.files) return old; // it is still the same
	if(!id && list.sections.length && sectionOf(list) !== 'folders' && !list.here.includes(sectionOf(list))) list = await ask(sectionOf(list));
	return list;
}
async function browse(entry, section = '', series = '') {
	const waiting = () => !settling && [$('find'), $('words')].includes(remote.now()) || $('sections').contains(remote.now()), before = showing('library') && waiting();
	show('library');
	reading = entry;
	chosen = section;
	chapter = series;
	if(!has(entry)) {
		const same = !!shelf && shelf.id === entry.id;
		drawn = '';
		$('shelf').textContent = 'Library';
		$('title').textContent = entry.title;
		$('facts').textContent = 'Reading the list…';
		$('grid').innerHTML = '';
		$('art').hidden = $('nothing').hidden = true;
		if(same) showSections();
		else {
			shelf = null;
			$('sections').hidden = true;
			$('words').value = '';
		}
		if(!same || !waiting()) remote.focus($('find'), true);
	} else {
		fill();
		if(!before) settle();
	}
	const gone = () => reading !== entry || chosen !== section || chapter !== series || !showing('library');
	let list;
	try { list = await read(entry); } catch(e) {
		if(gone()) return;
		if(has(entry)) return note(e.message); // an old list is better than none
		$('facts').textContent = '';
		const again = await choose(e.message, '', [['Try again', true], ['Back', false]]);
		if(gone()) return;
		if(!again) return home();
		await service.ask('api/retry', '').catch(() => {});
		return browse(entry, section, series);
	}
	if(gone() || list === shelf) return;
	const now = remote.now(), stays = !!shelf && waiting();
	if(now && now.is) picked = now.is;
	shelf = list;
	if(series && section === 'folders' ? !shelf.folders : series && !partsOf({ category: sectionOf(shelf), series }).length) chapter = '';
	kept.files[entry.id] = plural(total(list), 'file', 'files');
	kept.list = kept.list.filter(e => e.id !== entry.id); // from now on it is with what was watched
	keep();
	seen.refresh().catch(e => note(e.message));
	fill();
	if(!stays) settle();
	const cover = list.cover || (list.files.find(f => f.cover) || {}).cover;
	if(cover) smallCopy(service.url(cover)).then(data => { if(data) pictures.set(entry.id, data); });
}
// The sections to choose from, unless there is only one.
function showSections() {
	const box = $('sections'), at = sectionOf(shelf), all = sectionsOf(shelf), there = all.map(s => s.category);
	box.hidden = !!chapter || there.length < 2;
	// What has the remote stays where it is.
	if([...box.children].map(b => b.category).join() !== there.join()) {
		const before = box.contains(remote.now());
		box.innerHTML = '';
		box.append(...there.map(category => Object.assign(make('button', { onclick: () => { if(category !== sectionOf(shelf)) { picked = ''; browse(reading, category); } } }, SECTIONS[category] || 'Folders', make('b')), { category })));
		if(before) remote.focus([...box.children].find(b => b.category === at), true);
	}
	all.forEach((s, i) => {
		const b = box.children[i];
		b.lastChild.textContent = s.files.toLocaleString();
		if(s.category === at) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
	});
}
// Shows a section of the library or one series of it.
function fill() {
	const picture = shelf.cover || (shelf.files.find(f => f.cover) || {}).cover;
	if(picture) backdrop.picture(service.url(picture)); // its colours
	else backdrop.plain();
	const category = sectionOf(shelf), now = JSON.stringify([shelf.id, chapter, category, shelf.hash]), before = drawn;
	showSections();
	if(now === before) {
		for(const el of $('grid').children) if(el.file) mark(el);
		return;
	}
	// What somebody looks for stays only if it is another state of the same.
	if(before && JSON.stringify(JSON.parse(before).slice(0, 2)) !== JSON.stringify([shelf.id, chapter])) $('words').value = '';
	drawn = now;
	const folders = category === 'folders', parts = chapter ? partsOf({ category, series: chapter }) : [], album = isAlbum(parts), art = album && (parts.find(f => f.cover) || {}).cover;
	const same = parts.length ? parts[0].details.filter(d => parts.every(f => f.details.some(o => o[0] === d[0] && o[1] === d[1]))) : shelf.details;
	$('shelf').textContent = !chapter ? 'Library' : folders ? [shelf.title, ...above(chapter).split('/')].filter(Boolean).join(' › ') : shelf.title;
	$('title').textContent = (folders ? lastOf(chapter) : chapter) || shelf.title;
	$('facts').textContent = standing = [...(album ? [artistOf(parts), plural(parts.length, 'track', 'tracks')] : chapter ? [plural(parts.length, 'episode', 'episodes')] : [plural(total(shelf), 'file', 'files')]), ...same.map(d => d[1]), (shelf.sections.find(s => s.category === category) || {}).problem].filter(Boolean).join(' · ');
	$('art').hidden = !art;
	if(art) $('art').src = service.url(art);
	search();
}
// Goes to where somebody was.
let settling = null; // while this waits for a folder, the remote is on the search field without anybody having put it there
async function settle() {
	const mine = settling = {};
	try { await goBack(mine); } finally { if(settling === mine) settling = null; }
}
async function goBack(mine) {
	if(inFolders() && !found.length) { // it has to be read first
		const entry = reading, path = chapter, is = drawn;
		remote.focus($('find'), true);
		await folder.until(e => !picked || nameOf({ file: e }) === picked, afresh);
		if(settling !== mine || reading !== entry || chapter !== path || drawn !== is || !showing('library')) return;
		listFolder();
		if(folder.problem && !found.length) {
			const again = await choose(folder.problem, '', [['Try again', true], ['Back', false]]);
			if(settling !== mine || reading !== entry || chapter !== path || !showing('library')) return;
			if(!again) return back();
			await service.ask('api/retry', '').catch(() => {});
			drawn = '';
			fill();
			return goBack(mine);
		}
		if(remote.now() !== $('find')) return; // they have gone somewhere by themselves
	}
	const at = found.findIndex(t => nameOf(t) === picked), { children } = $('grid');
	while(children.length <= at) more();
	const cards = [...children].filter(c => c.is);
	remote.focus(cards.find(c => c.is === picked) || cards[0] || $('find'));
}
// Of what the page shows: { file }, { series } or { heading }
const nameOf = t => (t.file ? (t.file.path === undefined ? t.file.id : '/' + t.file.path) : t.series ? '~' + t.series : '');
function shown(t) {
	const el = t.heading ? make('h2', {}, t.heading) : t.series ? stack(t.series) : t.file.path !== undefined ? line(t.file) : t.line ? song(t.file, t.artist) : shelved(t.file);
	el.is = nameOf(t);
	if(el.picture) near.observe(el);
	return el;
}
function shelved(f) {
	const about = [f.artist, f.series && numberOf(f), ...f.details.map(d => d[1]).filter(v => v.length <= 40).slice(0, 2)].filter(Boolean).slice(0, 2).join(' · ') || size(f.size);
	const el = card({ instead: f.sound ? 'sound' : 'play', title: f.title, about, time: f.duration ? clock(f.duration) : '', onclick: () => pick(f) });
	return mark(Object.assign(el, { file: f, picture: f.cover }));
}
// One card for all of a series.
function stack(series) {
	const category = sectionOf(shelf), parts = partsOf({ category, series }), album = isAlbum(parts), seasons = new Set(parts.map(f => f.season).filter(Boolean)).size;
	const el = card({ instead: album ? 'sound' : 'play', title: series, about: album ? artistOf(parts) || 'Album' : seasons > 1 ? plural(seasons, 'season', 'seasons') : 'Series',
		time: album ? plural(parts.length, 'track', 'tracks') : plural(parts.length, 'episode', 'episodes'), onclick: () => { picked = ''; browse(reading, category, series); } });
	if(album) el.firstChild.classList.add('square');
	el.picture = (parts.find(f => f.cover) || {}).cover;
	return el;
}
// A track of an album. artist: whose name needs not be said again
function song(f, artist) {
	const el = make('div', { className: 'song', tabIndex: 0, onclick: () => pick(f) }, make('b', {}, f.episode === undefined ? '' : String(f.episode)), make('strong', { dir: 'auto' }, f.title),
		make('small', { dir: 'auto' }, f.artist && f.artist !== artist ? f.artist : ''), make('time', {}, f.duration ? clock(f.duration) : ''));
	el.setAttribute('role', 'button');
	return mark(Object.assign(el, { file: f }));
}
// A file or folder in a folder. After a search it says where it is.
function line(e) {
	const kind = e.folder ? 'folder' : e.sound ? 'sound' : /^video\//.test(e.type) ? 'play' : /^image\//.test(e.type) ? 'picture' : 'page', words = $('words').value.trim();
	const el = make('div', { className: 'song entry', tabIndex: 0, onclick: () => step(e) }, icon(kind), make('strong', { dir: 'auto' }, e.name), make('small', { dir: 'auto' }, words ? above(e.path) : ''), make('time', {}, e.folder ? '' : size(e.size)));
	el.setAttribute('role', 'button');
	return e.folder || !e.id ? el : mark(Object.assign(el, { file: e }));
}
function step(e) {
	if(!e.folder) return e.id ? pick(e) : void choose('This file is empty.', '', [['Back', null]]);
	picked = '';
	$('words').value = '';
	browse(reading, 'folders', e.path);
}
// Shows whether somebody has watched it, and how far.
function mark(el) {
	const e = seen.get(el.file.id), now = !e ? '' : e.done ? 'done' : e.at && e.duration ? String(e.at) : '', box = el.firstChild;
	if((el.dataset.seen || '') === now) return el;
	el.dataset.seen = now;
	if(box.className !== 'cover') { // the line of a track
		el.querySelectorAll('.icon:not(:first-child)').forEach(i => i.remove());
		if(now === 'done') el.insertBefore(icon('check'), el.lastChild);
		el.lastChild.textContent = now && now !== 'done' ? clock(e.duration - e.at) + ' left' : el.file.duration ? clock(el.file.duration) : el.file.path === undefined ? '' : size(el.file.size);
		return el;
	}
	box.querySelectorAll('i, b').forEach(i => i.remove());
	if(now === 'done') box.append(make('b', {}, icon('check')));
	else if(now) box.append(far(e));
	return el;
}
// Only what is close to the screen has its picture: a TV has little memory.
const near = new IntersectionObserver(changes => {
	for(const { target, isIntersecting } of changes) {
		const box = target.firstChild, img = box.querySelector('img');
		if(isIntersecting && !img) box.insertBefore(make('img', { alt: '', src: service.url(target.picture), onerror() { this.remove(); } }), box.children[1] || null);
		else if(!isIntersecting && img) img.remove();
	}
}, { root: $('grid'), rootMargin: '700px' });
function more() {
	const there = $('grid').children.length;
	$('grid').append(...found.slice(there, there + PORTION).map(shown));
}
// What can be searched of a file. Only made if somebody does.
const textOf = f => f.text || (f.text = [f.title, f.name, f.artist || '', f.series || '', ...f.details.map(d => d.join(' '))].join('\n').toLowerCase());
// The folder has another list by now
const afresh = () => { drawn = ''; browse(reading, 'folders', chapter); };
// Shows what is known of a folder, below what is on the page already.
function listFolder() {
	const words = $('words').value.trim();
	found = folder.entries.map(file => ({ file }));
	if($('grid').children.length < PORTION) more();
	$('facts').textContent = chapter || words || folder.problem ? folder.about() : standing;
	$('nothing').textContent = words ? 'Nothing in this folder has all of these words in its name.' : 'This folder is empty.';
	$('nothing').hidden = found.length > 0 || !folder.complete;
}
// Reads on, until there is something for the next steps of the remote. Looking for words can take a while.
async function fetchMore() {
	const is = drawn, words = $('words').value.trim(), still = () => drawn === is && $('words').value.trim() === words && showing('library');
	let there = true;
	while(there && still() && found.length < $('grid').children.length + PORTION && found.length < 5000) {
		there = await folder.more(afresh);
		if(still()) listFolder();
	}
}
let typing = 0; // a timer: whoever types is still at it
function searchFolder() {
	const words = $('words').value.trim();
	folder.open(reading, chapter, words);
	found = [];
	near.disconnect();
	$('grid').innerHTML = '';
	$('grid').scrollTop = 0;
	listFolder();
	clearTimeout(typing);
	typing = setTimeout(fetchMore, words ? 400 : 0);
}
// What there is to be shown. A series is one card, unless somebody looks for something.
function search() {
	if(inFolders()) return searchFolder();
	folder.close();
	const category = sectionOf(shelf), words = $('words').value.toLowerCase().split(/\s+/).filter(Boolean), parts = chapter ? partsOf({ category, series: chapter }) : shelf.files.filter(f => f.category === category), album = !!chapter && isAlbum(parts), artist = album && artistOf(parts);
	const one = file => ({ file, line: album, artist });
	if(words.length) found = parts.filter(f => words.every(w => textOf(f).includes(w))).map(one);
	else {
		const met = new Set();
		found = [];
		for(const f of parts) {
			if(chapter) {
				if(f.season !== undefined && !met.has(f.season)) found.push({ heading: f.season ? (f.sound ? 'Disc ' : 'Season ') + f.season : 'Specials' });
				met.add(f.season);
				found.push(one(f));
			} else if(!f.series || partsOf(f).length < 2) found.push(one(f));
			else if(!met.has(f.series)) {
				met.add(f.series);
				found.push({ series: f.series });
			}
		}
	}
	near.disconnect();
	$('grid').innerHTML = '';
	$('grid').scrollTop = 0;
	more();
	$('nothing').textContent = words.length ? 'Nothing in this ' + (shelf.sections.length > 1 && !chapter ? 'section' : 'library') + ' fits “' + $('words').value + '”.' : 'There is nothing in this library yet.';
	$('nothing').hidden = found.length > 0;
}
$('words').addEventListener('input', () => { if(shelf && has(reading)) search(); });
$('words').addEventListener('entered', () => { const first = [...$('grid').children].find(c => c.is); if(first) remote.focus(first); });
// The next ones, before somebody gets to the end.
$('grid').addEventListener('focusin', e => {
	const at = [...$('grid').children].indexOf(e.target);
	if(!(at >= 0 && at > $('grid').children.length - 13)) return;
	more();
	if(inFolders()) fetchMore();
});
function pick(f) {
	const from = reading, section = f.category, series = chapter;
	play(f, from, () => {
		cinema.close();
		browse(from, section, series);
	});
}
// Plays a file of the library on show. from: its entry. leave(): shows again what was there before
function play(f, from, leave) {
	opened = f.id;
	picked = nameOf({ file: f });
	// The list of the library does not know what is in its folders, so there is nothing to go on with from there.
	const ready = f.path !== undefined && folder.after(f); // what comes after it may not have been read yet
	const film = f.path === undefined ? { from: from.id } : { path: f.path, library: { id: from.id, link: from.link } };
	cinema.watch(Object.assign(film, { id: f.id, link: f.link, title: f.title, sound: f.sound }), leave, { file: f, ready, go: next => play(next, from, leave) });
	cover = null;
	const picture = f.cover || (f.sound && f.series && (partsOf(f).find(o => o.cover) || {}).cover);
	if(picture) smallCopy(service.url(picture)).then(data => { if(data && opened === f.id) cover = { id: f.id, data }; });
}

// --- Entering a link, or the news server

let entering = null; // what is being entered: { what: 'link', 'server' or 'devices' }
let early = '';      // a link that came before there was a news server to read it from
const tell = (text, bad) => {
	$('told').textContent = text;
	$('told').className = bad ? 'bad' : '';
};
async function enter(what) {
	const server = what === 'server', mine = entering = { what };
	show('enter');
	backdrop.plain();
	$('entertitle').textContent = server ? 'Your news server' : what === 'devices' ? 'Your devices' : 'Add a link';
	$('what').textContent = server ? 'Enter the address, the user name and the password there.'
		: what === 'devices' ? 'On a phone or computer with DMID, choose “Connect a device” in the settings and copy the link. Paste that link there, and send it.' : 'Paste the link of a film or of a library there, and send it.';
	$('typed').hidden = server;
	$('form').hidden = !server;
	$('nocode').hidden = true;
	$('log').hidden = true;
	$('code').innerHTML = '';
	tell('');
	if(server) {
		const s = kept.server || { tls: true, port: 563, connections: 8 };
		for(const id of ['host', 'port', 'user', 'pass', 'connections']) $(id).value = s[id] === undefined ? '' : s[id];
		secure(s.tls);
	}
	remote.focus(server ? $('host').parentNode : $('typed'), true);
	try {
		const { url } = await service.ask('api/door', {});
		if(entering !== mine) return;
		$('code').append(qr.picture(url + (server ? 's' : '')));
		// So that a test, or somebody without a camera, can read it as well.
		$('code').dataset.url = url + (server ? 's' : '');
	} catch(e) {
		if(entering !== mine) return;
		$('nocode').textContent = 'There is no code: ' + e.message;
		$('nocode').hidden = false;
	}
	while(entering === mine) {
		const { given } = await service.ask('api/given', {}).catch(() => ({ given: [] }));
		for(const g of given) {
			if(g.server) await use(g.server);
			if(g.link) await added(g.link);
			if(g.devices) await meet(g.devices);
		}
		await pause(700);
	}
}
// Connects this TV with the viewer's other devices. They only write to each other over Usenet.
async function meet(link) {
	const mine = entering;
	if(!await choose('Connect this TV with your other devices?', 'They then share what was watched, how far, and the libraries. Only use a link from a device of your own.', [['Connect', true], ['Not now', false]]) || entering !== mine) return;
	tell('Connecting…');
	try {
		await seen.connect(link);
		if(entering !== mine) return;
		leaveEntering();
		home();
	} catch(e) { tell(e.message, true); }
}
async function added(link) {
	if(!kept.server) {
		early = link;
		return tell('The link is here. The TV also needs your news server now.');
	}
	if(/^magnet:\?xt=urn:dmid-sync:/i.test(link)) return meet(link);
	tell('Opening…');
	try {
		await openLink(link);
		leaveEntering();
	} catch(e) { tell(e.message, true); }
}
// These settings work: from now on they are the ones to use.
async function use(server) {
	kept.server = server;
	keep();
	if(!entering || entering.what !== 'server') return;
	if(early) {
		const link = early;
		early = '';
		return added(link);
	}
	leaveEntering();
	if(kept.list.length || seen.order().length) home(); else enter('link');
}
function leaveEntering() {
	entering = null;
	service.ask('api/door/shut', {}).catch(() => {});
}
function secure(on) {
	$('tls').setAttribute('aria-checked', on);
	$('tls').textContent = 'Encryption: ' + (on ? 'on' : 'off');
}
$('tls').onclick = () => {
	const on = $('tls').getAttribute('aria-checked') !== 'true';
	secure(on);
	// The other usual port, unless somebody has chosen their own.
	if($('port').value === (on ? '119' : '563')) $('port').value = on ? '563' : '119';
};
$('link').addEventListener('entered', () => { if($('link').value.trim()) added($('link').value.trim()); });
$('save').onclick = async () => {
	const mine = entering, given = { host: $('host').value.trim(), port: Number($('port').value) || undefined, tls: $('tls').getAttribute('aria-checked') === 'true', user: $('user').value.trim(), pass: $('pass').value, connections: Number($('connections').value) || undefined };
	tell('Trying…');
	$('save').disabled = true;
	try {
		await service.ask('api/server', { given, test: true });
		if(entering === mine) await use(given);
	} catch(e) { if(entering === mine) tell(e.message, true); }
	$('save').disabled = false;
	if(entering === mine) remote.focus($('save'), true);
};

// What to send to whoever helps: a photo of the screen has to do.
$('details').onclick = async () => {
	const ask = f => { try { return f(); } catch(e) { return '?'; } }, own = await service.ask('api/about').catch(e => ({ log: [e.message] }));
	const facts = [
		'TV ' + ask(() => webapis.productinfo.getRealModel()) + ', firmware ' + ask(() => webapis.productinfo.getFirmware()) + ', Tizen ' + ask(() => tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version')),
		'Browser ' + (/Chrom\w*\/[\d.]+/.exec(navigator.userAgent) || ['?'])[0] + ', service Node ' + own.node + ' (' + own.code + '), ' + own.minutes + ' min, ' + size(own.memory || 0) + ', screen up to ' + panel.name,
		'App ' + ask(() => tizen.application.getCurrentApplication().appInfo.version) + ', ' + plural(kept.list.length + seen.order().length, 'entry', 'entries')
	];
	$('log').hidden = !$('log').hidden;
	$('log').textContent = [...facts, ...[...notes.slice(-14), ...own.log.slice(-8).map(l => l.slice(0, 9) + '| ' + l.slice(9))].sort()].join('\n');
};

// --- Going back, and the start

async function back() {
	if(showing('enter')) {
		leaveEntering();
		return home();
	}
	if(showing('library') && chapter && inFolders()) {
		picked = '/' + chapter;
		return browse(reading, 'folders', above(chapter));
	}
	if(showing('library') && chapter) {
		picked = '~' + chapter;
		return browse(reading, sectionOf(shelf));
	}
	if(showing('library')) return home();
	if(await choose('Close DMID?', '', [['Close', true], ['Stay', false]])) tizen.application.getCurrentApplication().exit();
}
remote.keys.unshift(name => {
	if(name === 'back') back();
	else if(name === 'exit') tizen.application.getCurrentApplication().exit();
	else if(name === 'red' && showing('home')) remove();
	else return false;
	return true;
});
addEventListener('online', () => service.ask('api/retry', '').catch(() => {}));

note('Started');
service.start().catch(e => {
	note(e.message);
	if(!showing('watch')) choose(e.message, '', [['Close', null]]);
});
if(kept.server) home();
else enter('server');

// A TV does not let an app install anything, but it can say that there is something new.
setTimeout(async () => {
	try {
		const { version } = await service.ask('api/news', { version: tizen.application.getCurrentApplication().appInfo.version });
		$('news').textContent = version ? 'Version ' + version + ' of this app is there. It is installed from a computer, like this one.' : '';
		$('news').hidden = !version;
	} catch(e) { note('New versions: ' + e.message); }
}, 8000);
