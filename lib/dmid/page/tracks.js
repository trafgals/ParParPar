"use strict";

// Which sound track is heard and which subtitles are shown.
const tracks = (() => {
	const button = $('tracks'), panel = $('choose');
	let item = null, el = null, heard = 0, read = -1, onsound = null;

	// Which languages somebody has chosen, for the next film.
	const wish = {
		get(name) { try { return localStorage.getItem(name); } catch(e) { return null; } },
		set(name, value) { try { localStorage.setItem(name, value); } catch(e) { /* not allowed: then not */ } }
	};
	const names = (() => { try { return new Intl.DisplayNames([navigator.language, 'en'], { type: 'language' }); } catch(e) { return null; } })();
	function named({ language, title, forced }, n, what) {
		let name = '';
		try { name = language && names ? names.of(language) : language; } catch(e) { name = language; }
		name = name.slice(0, 1).toUpperCase() + name.slice(1);
		return [name || (!title && what + ' ' + (n + 1)), title, forced && 'only what is foreign'].filter(Boolean).join(', ');
	}
	// All versions have the same sound tracks, but not everything can be served with another than the first.
	const sounds = i => [i, ...i.versions].map(s => s.audio || []).reduce((a, b) => b.length > a.length ? b : a, []);
	const texts = i => i.subtitles || [];
	const same = (a, b) => a.split('-')[0] === b.split('-')[0];

	function menu() {
		const column = (title, list, chosen, choose) => make('div', { role: 'group', ariaLabel: title }, make('h3', {}, title), ...list.map(([n, text]) => {
			const b = make('button', { type: 'button' }, text);
			b.setAttribute('aria-pressed', n === chosen);
			b.onclick = () => {
				const at = [...panel.querySelectorAll('button')].indexOf(b);
				choose(n);
				menu();
				panel.querySelectorAll('button')[at].focus(); // it is a new one
			};
			return b;
		}));
		const all = sounds(item), parts = [];
		if(all.length > 1) parts.push(column('Sound', all.map((a, n) => [n, named(a, n, 'Track')]), heard, n => {
			wish.set('sound', all[n].language);
			hear(n);
		}));
		if(texts(item).length) parts.push(column('Subtitles', [[-1, 'Off'], ...texts(item).map((s, n) => [n, named(s, n, 'Subtitles')])], read, n => {
			wish.set('subtitles', n < 0 ? '' : texts(item)[n].language);
			show(n);
		}));
		// Seen only where the panel covers the button that it came from.
		const closes = make('button', { type: 'button', className: 'closes', ariaLabel: 'Close', onclick: () => { open(false); button.focus(); } }, icon('close'));
		panel.replaceChildren(...parts, closes);
		button.hidden = !parts.length;
	}
	function hear(n) {
		if(n === heard) return;
		heard = n;
		onsound();
	}
	function show(n) {
		read = n;
		if(!el || el.tagName !== 'VIDEO') return;
		for(const t of el.querySelectorAll('track')) t.track.mode = 'disabled';
		if(n < 0) return;
		let t = el.querySelector(`track[data-n="${n}"]`);
		if(!t) {
			const { path, language } = texts(item)[n];
			t = make('track', { kind: 'subtitles', src: path, srclang: language, label: named(texts(item)[n], n, 'Subtitles') });
			t.dataset.n = n;
			t.addEventListener('load', () => {
				// Above the controls, unless they have a place of their own.
				for(const cue of t.track.cues) if(cue.line === 'auto') cue.line = -2 - cue.text.split('\n').length;
			});
			t.addEventListener('error', () => {
				t.remove();
				if(read !== n) return;
				read = -1;
				controls.say('These subtitles cannot be read', 2500);
				if(!panel.hidden) menu();
			});
			el.append(t);
		}
		t.track.mode = 'showing';
	}
	function open(on) {
		panel.hidden = !on;
		button.setAttribute('aria-expanded', on);
		if(on) panel.querySelector('[aria-pressed=true]').focus();
	}
	button.onclick = () => open(panel.hidden);
	panel.addEventListener('keydown', e => {
		if(e.key === 'Escape') { open(false); button.focus(); e.stopPropagation(); e.preventDefault(); return; }
		const all = [...panel.querySelectorAll('button')], at = all.indexOf(document.activeElement), by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
		if(!by) return;
		e.preventDefault();
		all[(at + by + all.length) % all.length].focus();
	});
	document.addEventListener('pointerdown', e => { if(!panel.hidden && !panel.contains(e.target) && !button.contains(e.target)) open(false); });

	return {
		// Decides what to begin with, for an item. changed: called when another sound track is chosen
		choose(next, changed) {
			item = next;
			el = null;
			onsound = changed;
			const all = sounds(item), sound = wish.get('sound'), text = wish.get('subtitles');
			heard = Math.max(0, sound ? all.findIndex(a => a.language && same(a.language, sound)) : 0);
			const spoken = (all[heard] || { language: '' }).language, find = (language, forced) => texts(item).findIndex(s => s.forced === forced && same(s.language, language));
			read = text ? find(text, false) : -1;
			// What is needed to understand the rest, such as signs.
			if(read < 0 && spoken) read = find(spoken, true);
			open(false);
			menu();
		},
		attach(media) { el = media; show(read); },
		// The same file, about which more may be known by now.
		update(next) {
			const more = JSON.stringify([sounds(item), texts(item)]) !== JSON.stringify([sounds(next), texts(next)]);
			item = next;
			if(more) menu();
		},
		// Whether this version can be had with the sound track that was chosen.
		has: source => !heard || (source.audio || []).length > heard,
		reset() { heard = 0; menu(); },
		path: source => heard ? source.path.replace('/v/' + source.id + '/', '/v/' + source.id + '+' + heard + '/') : source.path,
		get open() { return !panel.hidden; },
		// The key C: subtitles on and off.
		toggle() {
			const all = texts(item);
			if(!all.length) return controls.say('There are no subtitles', 1500);
			const wanted = wish.get('subtitles') || navigator.language, best = [all.findIndex(s => !s.forced && same(s.language, wanted)), all.findIndex(s => !s.forced), 0].find(n => n >= 0);
			show(read < 0 ? best : -1);
			wish.set('subtitles', read < 0 ? '' : all[read].language);
			controls.say(read < 0 ? 'Subtitles off' : named(all[read], read, 'Subtitles'), 1500);
			menu();
		}
	};
})();
