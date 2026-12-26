"use strict";

// What was watched, how far, and what comes next. dmid keeps that, and can keep it the
// same on several devices: see keeper.js and diary.js.
const watching = (() => {
	let entries = new Map(), changes = -1, shown = '';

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
		} catch(e) { return; /* the page notices by itself that dmid is gone */ }
		home();
		if(shelf) marks();
	}

	// Files that somebody has begun with, or that come next, on the start page.
	function home() {
		const all = [...entries.values()], begun = all.filter(e => !e.library && !e.done).slice(0, 12), libraries = all.filter(e => e.library).slice(0, 60);
		const now = JSON.stringify([begun, libraries]);
		if(now === shown) return;
		shown = now;
		const left = e => !e.at ? 'Next' : !(e.duration > e.at) ? 'Begun' : e.duration - e.at < 90 ? 'Almost at the end' : Math.round((e.duration - e.at) / 60) + ' min left';
		$('begun').replaceChildren(...begun.map(e => entry(e, icon('play'), left(e), () => resume(e))));
		$('known').replaceChildren(...libraries.map(e => entry(e, icon('library'), 'Library', () => openLink(e.link))));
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
		for(const f of shelf.files) if(f.card) {
			const box = f.card.querySelector('.cover'), e = entries.get(f.id), now = !e ? '' : e.done ? 'done' : e.at ? String(e.at) : '';
			if((box.dataset.seen || '') === now) continue;
			box.dataset.seen = now;
			box.querySelectorAll('.far, .seen').forEach(o => o.remove());
			if(now === 'done') {
				const seen = make('b', { className: 'seen', title: 'Watched' }, icon('check'));
				seen.setAttribute('role', 'img');
				seen.setAttribute('aria-label', 'Watched');
				box.append(seen);
			} else if(now && e.duration) box.append(far(e));
		}
	}

	return {
		read, resume, marks,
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

// The order of a series: seasons, and in them episodes. What is outside the seasons (0) comes last.
const seasonOf = f => f.season === 0 ? Infinity : f.season === undefined ? 1 : f.season;
const partsOf = series => shelf.files.filter(f => f.series === series).map((f, i) => [f, i])
	.sort(([a, i], [b, k]) => (seasonOf(a) > seasonOf(b)) - (seasonOf(a) < seasonOf(b)) || (a.episode === undefined ? 1e9 : a.episode) - (b.episode === undefined ? 1e9 : b.episode) || i - k).map(([f]) => f);
const numberOf = f => [f.season !== undefined && 'S' + f.season, f.episode !== undefined && 'E' + f.episode].filter(Boolean).join(' ');
// What comes after a file: in its series, or else in the library.
function nextOf(f) {
	const all = f.series ? partsOf(f.series) : shelf.files.filter(o => !o.series);
	return all[all.indexOf(f) + 1] || null;
}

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
