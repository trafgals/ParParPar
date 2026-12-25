"use strict";

// The pages of the app: the list of what was opened, a library, and entering something new.

const show = name => {
	for(const s of document.querySelectorAll('body > section')) s.hidden = s.id !== name;
	document.body.dataset.view = name;
};
const showing = name => document.body.dataset.view === name;

// --- The list

let opened = ''; // id of what was opened last, to find it again

// Something to choose, with a picture. Whatever comes from a link or a library is only ever set as text.
function card({ picture, instead, title, about, time, part, onclick }) {
	const cover = make('div', { className: 'cover' }, icon(instead));
	if(picture) cover.append(make('img', { alt: '', src: picture }));
	if(time) cover.append(make('span', {}, time));
	if(part) {
		const bar = make('i', {});
		bar.style.width = Math.max(2, Math.min(100, part * 100)) + '%';
		cover.append(bar);
	}
	const el = make('div', { className: 'card', tabIndex: 0, onclick }, cover, make('strong', { dir: 'auto' }, title), make('small', { dir: 'auto' }, about || ''));
	el.setAttribute('role', 'button');
	return el;
}
function home() {
	cinema.close();
	show('home');
	backdrop.plain();
	const { list } = kept, rows = [
		['Continue watching', list.filter(e => e.at)],
		['Libraries', list.filter(e => e.library)],
		['Links', list.filter(e => !e.library && !e.at && !e.from)]
	];
	$('rows').innerHTML = '';
	for(const [title, entries] of rows) if(entries.length) $('rows').append(make('div', { className: 'row' }, make('h2', {}, title), make('div', {}, ...entries.map(e => {
		const el = card({ picture: pictures.get(e.id), instead: e.library ? 'library' : 'play', title: e.title, about: e.at ? clock(e.length - e.at) + ' left' : e.about, part: e.length && e.at / e.length, onclick: () => open(e) });
		el.entry = e;
		return el;
	}))));
	if(!list.length) $('rows').append(make('p', { className: 'quiet', id: 'empty' }, 'Nothing here yet. “Add a link” opens a film or a library.'));
	$('keys').hidden = !list.length;
	const cards = [...$('rows').querySelectorAll('.card')];
	remote.focus(cards.find(c => c.entry.id === opened) || cards[0] || $('add'));
	// The service may have ended itself. It takes some seconds to start, which have passed
	// by the time that something was chosen.
	service.ask('api/about').catch(e => note(e.message));
}
// Puts an entry first, where it is found the next time.
function first(entry) {
	const old = kept.list.find(e => e.id === entry.id);
	if(old) {
		kept.list.splice(kept.list.indexOf(old), 1);
		entry = Object.assign(old, entry);
	}
	kept.list.unshift(entry);
	opened = entry.id;
	keep();
	return entry;
}
// What the player knows by now about where somebody stopped.
let cover = null; // of the film out of a library that is on: { id, data }
function remembered(entry) {
	// A film of a library that is over is found there again.
	if(entry.from && !entry.at) {
		pictures.set(entry.id, '');
		kept.list = kept.list.filter(e => e !== entry);
	} else if(!kept.list.includes(entry)) kept.list.unshift(entry);
	if(cover && cover.id === entry.id && entry.at && !pictures.get(entry.id)) pictures.set(entry.id, cover.data);
	keep();
}
function open(entry) {
	entry = first(entry);
	if(entry.library) return browse(entry);
	cinema.watch(entry, home);
	portrait(entry);
}
// Gets a picture for an entry, if there is one: a still out of the film.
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
	const item = await service.open(link);
	$('link').value = '';
	open({ id: item.id, link, library: !!item.library, title: item.name, about: item.library ? '' : size(item.size) });
}
async function remove() {
	const el = remote.now(), { entry } = el || {};
	if(!entry || !await choose('Take “' + entry.title + '” off this list?', 'Nothing is deleted. The link opens it again.', [['Take it off', true], ['Keep it', false]])) return;
	const next = el.nextSibling || el.previousSibling;
	opened = next ? next.entry.id : '';
	pictures.set(entry.id, '');
	kept.list = kept.list.filter(e => e !== entry);
	keep();
	home();
}
$('add').onclick = () => enter('link');
$('setup').onclick = () => enter('server');

// --- A library

const PORTION = 60; // so many cards at a time
// The library on show, what the search has found in it, the entry being read, and the id of the
// file where the remote was last.
let shelf = null, found = [], reading = null, picked = '';

async function browse(entry) {
	show('library');
	reading = entry;
	if(!shelf || shelf.id !== entry.id) {
		shelf = null;
		$('shelf').textContent = 'Library';
		$('title').textContent = entry.title;
		$('facts').textContent = 'Reading the list…';
		$('grid').innerHTML = '';
		$('nothing').hidden = true;
		$('words').value = '';
		remote.focus($('find'), true);
	} else {
		light();
		// How far somebody has got in it may have changed.
		const before = [...$('grid').children].find(c => c.file.id === picked);
		if(before) before.replaceWith(shelved(before.file));
		settle();
	}
	let list;
	try {
		await service.open(entry.link);
		list = await service.ask('api/library/' + entry.id);
	} catch(e) {
		if(reading !== entry || !showing('library')) return;
		if(shelf) return note(e.message); // an old list is better than none
		$('facts').textContent = '';
		const again = await choose(e.message, '', [['Try again', true], ['Back', false]]);
		if(reading !== entry || !showing('library')) return;
		if(!again) return home();
		await service.ask('api/retry', '').catch(() => {});
		return browse(entry);
	}
	if(reading !== entry || !showing('library') || (shelf && shelf.id === list.id && shelf.hash === list.hash)) return;
	const now = remote.now(), searching = !!shelf && (now === $('find') || now === $('words'));
	if(now && now.file) picked = now.file.id;
	shelf = list;
	for(const f of list.files) f.text = [f.title, f.name, ...f.details.map(d => d.join(' '))].join('\n').toLowerCase();
	Object.assign(entry, { title: list.title, about: plural(list.files.length, 'file', 'files') });
	keep();
	$('title').textContent = list.title;
	$('facts').textContent = [entry.about, ...list.details.map(d => d[1])].join(' · ');
	light();
	search();
	if(!searching) settle();
	const cover = list.cover || (list.files.find(f => f.cover) || {}).cover;
	if(cover) smallCopy(service.url(cover)).then(data => { if(data) pictures.set(entry.id, data); });
}
function settle() {
	const cards = [...$('grid').children];
	remote.focus(cards.find(c => c.file.id === picked) || cards[0] || $('find'));
}
// The colours of the library, behind it.
function light() {
	const picture = shelf.cover || (shelf.files.find(f => f.cover) || {}).cover;
	if(picture) backdrop.picture(service.url(picture));
	else backdrop.plain();
}
function shelved(f) {
	const seen = kept.list.find(e => e.id === f.id), about = f.details.map(d => d[1]).filter(v => v.length <= 40).slice(0, 2).join(' · ') || size(f.size);
	const el = card({ instead: 'play', title: f.title, about, time: f.duration ? clock(f.duration) : '', part: seen && seen.length && seen.at / seen.length, onclick: () => pick(f) });
	el.file = f;
	if(f.cover) near.observe(el);
	return el;
}
// Only what is close to the screen has its picture: a TV has little memory.
const near = new IntersectionObserver(changes => {
	for(const { target, isIntersecting } of changes) {
		const box = target.firstChild, img = box.querySelector('img');
		if(isIntersecting && !img) box.insertBefore(make('img', { alt: '', src: service.url(target.file.cover), onerror() { this.remove(); } }), box.children[1] || null);
		else if(!isIntersecting && img) img.remove();
	}
}, { root: $('grid'), rootMargin: '700px' });
function more() {
	const shown = $('grid').children.length;
	$('grid').append(...found.slice(shown, shown + PORTION).map(shelved));
}
function search() {
	const words = $('words').value.toLowerCase().split(/\s+/).filter(Boolean);
	found = shelf.files.filter(f => words.every(w => f.text.includes(w)));
	near.disconnect();
	$('grid').innerHTML = '';
	$('grid').scrollTop = 0;
	more();
	$('nothing').textContent = words.length ? 'Nothing in this library fits “' + $('words').value + '”.' : 'There is nothing in this library yet.';
	$('nothing').hidden = found.length > 0;
}
$('words').addEventListener('input', () => { if(shelf) search(); });
$('words').addEventListener('entered', () => { if($('grid').firstChild) remote.focus($('grid').firstChild); });
// The next ones, before somebody gets to the end.
$('grid').addEventListener('focusin', e => {
	const at = [...$('grid').children].indexOf(e.target);
	if(at >= 0 && at > $('grid').children.length - 13) more();
});
function pick(f) {
	const from = reading, known = kept.list.find(e => e.id === f.id);
	opened = picked = f.id;
	const entry = Object.assign(known || { id: f.id, library: false, at: 0, length: 0 }, { link: f.link, title: f.title, from: from.id, about: size(f.size) });
	cinema.watch(entry, () => {
		cinema.close();
		browse(from);
	});
	cover = null;
	if(f.cover) smallCopy(service.url(f.cover)).then(data => { if(data && picked === f.id) cover = { id: f.id, data }; });
}

// --- Entering a link, or the news server

let entering = null; // what is being entered: { what: 'link' or 'server' }
let early = '';      // a link that came before there was a news server to read it from
const tell = (text, bad) => {
	$('told').textContent = text;
	$('told').className = bad ? 'bad' : '';
};
async function enter(what) {
	const server = what === 'server', mine = entering = { what };
	show('enter');
	backdrop.plain();
	$('entertitle').textContent = server ? 'Your news server' : 'Add a link';
	$('what').textContent = server ? 'Enter the address, the user name and the password there.' : 'Paste the link of a film or of a library there, and send it.';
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
		}
		await pause(700);
	}
}
async function added(link) {
	if(!kept.server) {
		early = link;
		return tell('The link is here. The TV also needs your news server now.');
	}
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
	if(kept.list.length) home(); else enter('link');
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
		'Browser ' + (/Chrom\w*\/[\d.]+/.exec(navigator.userAgent) || ['?'])[0] + ', service Node ' + own.node + ', ' + own.minutes + ' min, ' + size(own.memory || 0) + ', screen up to ' + panel.long + ' x ' + panel.short,
		'App ' + ask(() => tizen.application.getCurrentApplication().appInfo.version) + ', ' + plural(kept.list.length, 'entry', 'entries')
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
