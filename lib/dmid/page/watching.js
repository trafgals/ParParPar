"use strict";

// What was watched, how far, and what comes next. dmid keeps that, and can keep it the
// same on several devices: see keeper.js and diary.js.
const watching = (() => {
	let entries = new Map(), changes = -1, shown = '', connected = false;

	async function tell(path, body) {
		const r = await fetch(base + 'api/diary/' + path, { method: 'POST', body, keepalive: true });
		return r.ok;
	}
	async function read(now) {
		if(now === changes) return;
		try {
			const said = await (await fetch(base + 'api/diary')).json();
			entries = new Map(said.entries.map(e => [e.id, e]));
			changes = said.changes;
			connected = said.connected;
		} catch(e) { return; /* the page notices by itself that dmid is gone */ }
		home();
		if(shelf) marks();
	}

	// Files that somebody has begun with, or that come next, on the start page.
	// What was sent to the TV is not pushed out by what is newer. What was sent last comes first, as there.
	const first = list => list.sort((a, b) => b.sent - a.sent);
	function home() {
		const all = [...entries.values()], begun = first(all.filter(e => !e.library && (!e.done || e.sent))).slice(0, 12), libraries = first(all.filter(e => e.library)).slice(0, 60);
		const now = JSON.stringify([begun, libraries]);
		if(now === shown) return;
		shown = now;
		$('begun').replaceChildren(...begun.map(e => entry(e, icon('play'), leftOf(e), () => resume(e))));
		$('known').replaceChildren(...libraries.map(e => entry(e, icon('library'), e.sent ? 'Library, sent to your TV' : 'Library', () => openLink(e.link))));
	}
	function entry(e, instead, about, open) {
		const picture = cover(e.picture, instead), a = make('a', { href: '#' + e.id }, picture, make('strong', { dir: 'auto' }, e.title), make('small', {}, about));
		if(e.at && e.duration) picture.append(far(e));
		a.onclick = event => { event.preventDefault(); open(); };
		const out = make('button', { type: 'button', className: 'out', title: 'Take out of this list' }, icon('close'));
		out.setAttribute('aria-label', 'Take ' + e.title + ' out of this list');
		out.onclick = async () => { await tell('remove/' + e.id).catch(() => {}); refresh(); };
		return make('li', {}, a, out);
	}
	function far(e) {
		const bar = make('i', { className: 'far' }, make('i'));
		bar.firstChild.style.width = Math.min(100, e.at / e.duration * 100) + '%';
		return bar;
	}
	// Goes on with a file, in its library if that is known.
	async function resume(e) {
		const from = entries.get(e.from);
		showError('');
		try {
			if(from && (await fetch(base + 'api/open', { method: 'POST', body: from.link })).ok) {
				location.hash = e.from + '/' + e.id;
				return;
			}
		} catch(err) { return showError(app.gone); }
		openLink(e.link);
	}
	// Shows in a library what was watched, and how far.
	function marks() {
		for(const [f, el] of [...(shelf.rows || []), ...songs]) {
			const e = entries.get(f.id);
			el.querySelector('time').textContent = e && e.at && e.duration ? clock(e.duration - e.at) + ' left' : f.duration ? clock(f.duration) : '';
			el.classList.toggle('done', !!(e && e.done));
		}
		for(const f of shelf.files) if(f.card) mark(f);
	}
	function mark(f) {
		const box = f.card.querySelector('.cover'), e = entries.get(f.id), now = !e ? '' : e.done ? 'done' : e.at ? String(e.at) : '';
		if((box.dataset.seen || '') === now) return;
		box.dataset.seen = now;
		box.querySelectorAll('.far, .seen').forEach(o => o.remove());
		if(now === 'done') {
			const seen = make('b', { className: 'seen', title: 'Watched' }, icon('check'));
			seen.setAttribute('role', 'img');
			seen.setAttribute('aria-label', 'Watched');
			box.append(seen);
		} else if(now && e.duration) box.append(far(e));
	}

	// Puts a file or a library at the top of the user's TV. from: the library that it is from. Resolves to
	// whether it was sent. If this device is not connected with others yet, the app explains how to do that.
	async function send(id, from) {
		const r = await fetch(base + 'api/diary/send/' + id, { method: 'POST', body: JSON.stringify({ from }) }).catch(() => { throw new Error(app.gone); });
		if(r.ok) return true;
		const { error, alone } = await r.json().catch(() => ({ error: 'This cannot be sent to a TV.' }));
		if(!alone || !app.connect) throw new Error(error);
		app.connect();
		return false;
	}
	// The same for a button that says so.
	async function sendWith(button, id, from) {
		const label = labelIn(button), usual = 'Send to my TV';
		let said = usual;
		showError('');
		button.disabled = true;
		label.textContent = 'Sending…';
		try { if(await send(id, from)) said = 'Sent to your TV'; } catch(e) { showError(e.message); }
		label.textContent = said;
		button.disabled = false;
		if(said !== usual) setTimeout(() => { if(label.textContent === said) label.textContent = usual; }, 4000);
	}

	return {
		read, resume, marks, mark, send, sendWith,
		get connected() { return connected; },
		get: id => entries.get(id),
		// Where to go on in a file. Before dmid kept that, this page did.
		from(id) {
			const e = entries.get(id);
			if(e) return e.at;
			try { return (JSON.parse(localStorage.getItem('stops')).find(s => s[0] === id) || [])[1]; } catch(err) { return 0; }
		},
		// Asks for what other devices have posted. Takes a moment, and nobody waits for it.
		look() { tell('look').then(() => refresh(), () => {}); },
		// Tells dmid how far somebody has got. over: whether they have stopped.
		note(v, over) {
			const { el, at, item } = v, long = el.duration;
			if(!(long > 0) || !isFinite(long) || !v.played.size || (Math.abs(at - (v.noted || 0)) < (over ? 1 : 10) && !(over && !v.told))) return;
			v.noted = at;
			v.told = over;
			tell(item.id, JSON.stringify({ at, duration: long, over: !!over, from: v.from, next: v.next })).catch(() => {});
		}
	};
})();

// The tracks of the album that is playing: file -> its row.
let songs = new Map();
// Of these files, with a line for each. album: whose name needs not be said again
const rowsOf = (files, album) => new Map(files.map(f => [f, row(f, album)]));
function row(f, album) {
	const number = make('b', {}, f.episode === undefined ? '' : String(f.episode)), a = make('a', { href: '#' + shelf.id + '/' + f.id }, number, make('strong', { dir: 'auto' }, f.title));
	if(f.artist && f.artist !== album) a.append(make('small', { dir: 'auto' }, f.artist));
	a.append(make('time'));
	return make('li', { className: 'song' }, a);
}

// What the system shows while music plays, and the keys for it on keyboards and headphones.
const system = {
	show(f, item, picture, before, next) {
		const { mediaSession } = navigator;
		if(!mediaSession) return;
		mediaSession.metadata = item ? new MediaMetadata({ title: f ? f.title : item.name, artist: (f && f.artist) || '', album: (f && f.series) || '', artwork: picture ? [{ src: picture }] : [] }) : null;
		for(const [name, to] of [['previoustrack', before], ['nexttrack', next]]) mediaSession.setActionHandler(name, to || null);
	}
};

// After an episode, the next one begins by itself unless somebody does not want that.
const afterwards = (() => {
	const box = $('after');
	let timer = 0;
	function stop() {
		clearInterval(timer);
		box.hidden = true;
	}
	$('afterno').onclick = () => { stop(); $('play').focus(); };
	return {
		stop,
		offer(f, go) {
			let left = 10;
			stop();
			$('aftertitle').textContent = [numberOf(f), f.title].filter(Boolean).join(' · ');
			const tick = () => { $('aftertime').textContent = 'Next in ' + left + ' s'; };
			tick();
			$('afteryes').onclick = () => { stop(); go(); };
			box.hidden = false;
			$('afteryes').focus({ preventScroll: true });
			timer = setInterval(() => {
				if(--left > 0) return tick();
				stop();
				go();
			}, 1000);
		}
	};
})();
