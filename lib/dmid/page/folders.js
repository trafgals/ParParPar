"use strict";

// The folders of a library, as their owner has them: there can be millions of files in them, so the
// page only ever knows what is in the folders that somebody has opened.
const folders = (() => {
	const FEW = 5000; // up to this many files, a folder is read as a whole, and can be sorted
	const kept = new Map(); // what was read last: key -> { hash, entries, next }
	let stretch = null;     // the same for what is around a file that is further down in a long folder than that
	const nameOf = path => path.slice(path.lastIndexOf('/') + 1), above = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
	const keyOf = path => JSON.stringify([shelf.id, shelf.folders.hash, path]);
	const address = path => base + 'api/folder/' + shelf.id + '/' + encodeURIComponent(path);
	let shown = null;  // the folder on show: { path, entries, next }
	let looking = 0;   // which search is the newest
	let found = null;  // what that has found so far: { words, entries, looked, next }

	async function ask(path, query, signal) {
		let r, said;
		try {
			r = await fetch(address(path) + '?' + new URLSearchParams(query), { signal });
			said = await r.json();
		} catch(e) { throw new Error(app.gone); }
		if(r.status === 409) { // a new list since the page was told of it
			shelf = null;
			entered = null;
			refresh();
		}
		if(!r.ok) throw new Error(said.error);
		return said;
	}
	// Reads more of a folder: all of it, or as much as the page can hold
	async function read(path, f, most) {
		do {
			const more = await ask(path, f.next === undefined ? {} : { from: f.next, hash: f.hash });
			f.hash = more.hash;
			f.next = more.next;
			f.entries.push(...more.entries);
		} while(f.next !== null && f.entries.length < most);
		return f;
	}
	async function load(path) {
		const key = keyOf(path), f = kept.get(key) || await read(path, { path, entries: [], next: undefined }, FEW);
		kept.delete(key);
		kept.set(key, f);
		if(kept.size > 20) kept.delete(kept.keys().next().value);
		return f;
	}

	const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
	const kind = e => e.folder ? 'folder' : e.sound ? 'music' : /^video\//.test(e.type) ? 'play' : /^image\//.test(e.type) ? 'picture' : 'file';
	// A line for a file or folder. where: whether to say in which folder it is
	function line(e, where) {
		const name = make('strong', { dir: 'auto' }, e.name), a = make(e.folder || e.id ? 'a' : 'span', {}, icon(kind(e)), name);
		if(e.folder) a.href = seriesAt(shelf.id, { category: 'folders', series: e.path });
		else if(e.id) a.href = fileAt(shelf.id, e);
		if(where && above(e.path)) a.append(make('small', { dir: 'auto' }, above(e.path)));
		a.append(make('i', {}, e.folder ? '' : size(e.size)), make('time', {}, e.time ? date.format(new Date(e.time * 1000)) : ''));
		return make('li', { className: 'song' }, a);
	}
	// In the order that somebody has chosen. Of a very long folder, only that of the list is known.
	function ordered(f, by) {
		if(f.next !== null) return f.entries;
		if(f.by === by) return f.ordered;
		const names = (a, b) => collator.compare(a.name, b.name);
		f.by = by;
		f.ordered = f.entries.slice().sort((a, b) => b.folder - a.folder || (by === 'size' ? b.size - a.size : by === 'date' ? b.time - a.time : 0) || names(a, b));
		return f.ordered;
	}

	// Looks in all folders below this one, step by step, because that can take a while.
	async function search(words) {
		const mine = ++looking, { path } = shown, on = networks, f = found = { words, entries: [], looked: 0, next: undefined }, still = () => mine === looking && shelf && $('library').dataset.shown === keyOf(path);
		await new Promise(resolve => setTimeout(resolve, 300)); // somebody is still typing
		try {
			while(still() && f.next !== null && f.entries.length < 1000) {
				const more = await ask(path, Object.assign({ find: words }, f.next === undefined ? {} : { from: f.next, hash: f.hash }));
				if(!still()) return;
				f.hash = more.hash;
				f.next = more.next;
				f.looked += more.looked;
				f.entries.push(...more.entries);
				if(more.entries.length || f.next === null) draw();
				else count();
			}
		} catch(e) {
			if(!still()) return;
			found = null;
			showError(e.message, tryAgain(still, () => search(words)), '', on);
		}
	}

	function count() {
		const n = (found || shown).entries.length, more = found ? found.next !== null && n < 1000 : shown.next !== null;
		$('count').textContent = found ? plural(n, 'result', 'results') + (more ? ', looked at ' + plural(found.looked, 'file', 'files') + '…' : '')
			: (more ? 'The first ' : '') + plural(n, 'entry', 'entries');
		$('nothing').textContent = more ? '' : found ? n ? '' : 'Nothing in this folder has all of these words in its name.' : n ? '' : 'This folder is empty.';
		if(found && n >= 1000 && found.next !== null) $('nothing').textContent = 'These are only the first 1,000 results. Add another word to find less.';
		$('nothing').hidden = !$('nothing').textContent;
	}
	function draw() {
		const all = found ? found.entries : ordered(shown, $('sort').value), lines = all.map(e => () => line(e, !!found));
		if(!found && shown.next !== null) lines.push(() => {
			const f = shown, more = make('button', { type: 'button', className: 'plain' }, 'Show more');
			more.onclick = async () => {
				const on = networks, y = scrollY;
				more.disabled = true;
				try { await read(f.path, f, f.entries.length + 1); } catch(e) {
					more.disabled = false;
					return showError(e.message, tryAgain(() => shown === f, () => more.click()), '', on);
				}
				if(shown !== f) return;
				$('sort').disabled = f.next !== null;
				if(found) return;
				draw();
				cardList.scroll(y);
			};
			return make('li', { className: 'more' }, more);
		});
		cardList.show(lines);
		count();
	}
	// After a change of the words or the order
	function filter() {
		if(!shown) return;
		const words = $('search').value.trim();
		if(!words) {
			looking++;
			found = null;
		} else if(!found || found.words !== words) search(words);
		draw();
	}

	// Down to where somebody was in this folder
	function goBack() {
		cardList.scroll(scrolled.get(hashNow()) || 0);
		if(picked) for(const a of $('cards').querySelectorAll('a')) if(a.hash.split('/')[1] === picked) return a.focus({ preventScroll: true });
	}
	// Shows a folder of the library that was read last. entering: whether something else was on show before
	async function show(path, entering) {
		const key = keyOf(path), on = networks, same = $('library').dataset.shown === key, title = path ? nameOf(path) : shelf.title;
		document.title = title;
		if(same) return void (shown && entering && goBack());
		$('library').dataset.shown = key;
		if($('library').dataset.filtered !== key) $('search').value = '';
		$('library').dataset.filtered = key;
		searchFor('names, also in the folders below');
		$('librarytitle').textContent = title;
		$('up').hidden = !path;
		$('up').firstChild.textContent = '← ' + (above(path) ? nameOf(above(path)) : several() ? sectionName('folders') : shelf.title);
		$('up').firstChild.href = above(path) ? seriesAt(shelf.id, { category: 'folders', series: above(path) }) : topOf('folders');
		if(shelf.cover && !path) showPicture($('librarycover'), shelf.cover);
		else noPicture($('librarycover'));
		details($('librarydetails'), path ? [] : shelf.details);
		Object.assign(shelf, { category: 'folders', series: path, album: false, rows: null });
		$('cards').classList.add('songs');
		if(shelf.cover) backdrop.picture(shelf.cover);
		else backdrop.plain();
		sections();
		const before = $('sort').value;
		setOptions($('sort'), [['', 'Name'], ['date', 'Date'], ['size', 'Size']]);
		$('sort').value = ['date', 'size'].includes(before) ? before : '';
		looking++;
		found = shown = null;
		cardList.show([]);
		$('nothing').hidden = true;
		$('count').textContent = 'Reading the folder…';
		const still = () => entered && shelf && $('library').dataset.shown === key;
		let f;
		try { f = await load(path); } catch(e) {
			if(!still()) return;
			$('count').textContent = '';
			delete $('library').dataset.shown;
			return showError(e.message, tryAgain(() => entered && !$('library').dataset.shown, () => show(path)), '', on);
		}
		if(!still()) return;
		shown = f;
		$('sort').disabled = f.next !== null;
		filter();
		goBack();
	}

	// What was read last of its folder, if this file is in it
	const partWith = path => { const key = keyOf(above(path)); return [kept.get(key), stretch && stretch.key === key ? stretch : null].find(f => f && f.entries.some(e => e.path === path)); };
	// Reads what is around a file, for what is said about it, and for what comes before and after it.
	// opened: a promise of what open() resolves to
	async function around(path, opened) {
		const key = keyOf(above(path)), f = await load(above(path));
		if(f.next === null || f.entries.some(e => e.path === path)) return;
		const { entry: { number, hash } } = await opened;
		if(hash === f.hash) stretch = await read(above(path), { key, hash, entries: [], next: Math.max(f.next, number - 300) }, 1);
	}
	// A file of a folder in the form of one in the library's own list, or null if nothing is known of it.
	function fileOf(path) {
		const f = shelf && shelf.folders && partWith(path), e = f && f.entries.find(e => e.path === path);
		return e && e.id ? asFile(e) : null;
	}
	const asFile = e => Object.assign({ title: e.name, details: [], category: 'folders', cover: null }, e);
	// The next or last file in the same folder that can be shown here, in the order of the page
	function beside(file, step) {
		const f = partWith(file.path);
		if(!f) return null;
		const all = f === stretch ? f.entries : ordered(f, f.by || ''), at = all.findIndex(e => e.path === file.path);
		for(let i = at + step; at >= 0 && all[i]; i += step) if(all[i].id && /^(video|audio|image)\//.test(all[i].type)) return asFile(all[i]);
		return null;
	}

	return { show, filter, fileOf, beside, around, above, nameOf,
		// Opens a file on the server. Resolves to it
		async open(path) {
			let r, item;
			try {
				r = await fetch(address(path), { method: 'POST' });
				item = await r.json();
			} catch(e) { throw new Error(app.gone); }
			if(!r.ok) throw new Error(item.error);
			return item;
		}
	};
})();
