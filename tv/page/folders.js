"use strict";

// The folders of a library, as their owner has them. There can be millions of files in them, so
// this only ever knows as much of one folder as somebody has scrolled through.

const above = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const lastOf = path => path.slice(path.lastIndexOf('/') + 1);
const folder = (() => {
	const ENOUGH = 5000; // where somebody was is looked for in so many
	let now = null; // { library, hash, path, words, entries, next, looked, reading, problem }

	const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
	// A file in the form of one in the library's own list
	const asFile = e => Object.assign({ title: e.name, details: [], category: 'folders', cover: null }, e);

	const me = {
		get entries() { return now ? now.entries : []; },
		get problem() { return now && now.problem; },
		get complete() { return !!now && now.next === null; },
		// What is said about it, in words
		about() {
			const { entries, words, next, problem, looked } = now, n = entries.length;
			if(problem) return problem;
			if(words) return plural(n, 'result', 'results') + (next === null ? '' : ', looked at ' + plural(looked, 'file', 'files') + '…');
			if(next === undefined) return 'Reading the folder…';
			return (next === null ? '' : 'More than ') + plural(n, 'entry', 'entries');
		},
		// Begins with a folder, or with a search in it and below it. library: { id, link }
		open(library, path, words) { now = { library, hash: '', path, words, entries: [], next: undefined, looked: 0, reading: null, problem: '' }; },
		close() { now = null; },
		// Reads the next entries. Resolves to whether there may be more of them, and the folder is still wanted.
		//   changed(): the library has another list by now
		async more(changed) {
			const f = now;
			if(!f || f.next === null) return false;
			if(!f.reading) f.reading = (async () => {
				const query = Object.assign({}, f.words && { find: f.words }, f.next !== undefined && { from: f.next, hash: f.hash });
				const first = f.next === undefined;
				try {
					const more = await service.inside(f.library, f.path, '?' + new URLSearchParams(query));
					Object.assign(f, { hash: more.hash, next: more.next, looked: f.looked + (more.looked || 0), problem: '' });
					f.entries.push(...more.entries.map(asFile));
					// Of a longer folder, only the order of the list is known.
					if(first && f.next === null && !f.words) f.entries.sort((a, b) => b.folder - a.folder || names.compare(a.name, b.name));
				} catch(e) {
					if(now === f && e.status === 409) changed();
					else f.problem = e.message;
				}
				f.reading = null;
			})();
			await f.reading;
			return now === f && f.next !== null && !f.problem;
		},
		// Reads until something is there, or for as long as makes sense. is(entry): whether it is that
		async until(is, changed) {
			while(!me.entries.some(is) && me.entries.length < ENOUGH && await me.more(changed));
		},
		// The same until it is known what comes after a file
		async after(file) {
			for(const from = me.entries.length; !me.beside(file, 1) && me.entries.length < from + ENOUGH && await me.more(() => {}););
		},
		// The next or last file in the same folder that a TV can show
		beside(file, step) {
			const all = me.entries, at = all.findIndex(e => e.path === file.path);
			for(let i = at + step; at >= 0 && all[i]; i += step) if(all[i].id && /^(video|audio|image)\//.test(all[i].type)) return all[i];
			return null;
		}
	};
	return me;
})();

// What comes before and after a file in its library or folder.
const fileAfter = f => f.path === undefined ? nextOf(f) : folder.beside(f, 1);
const fileBefore = f => f.path === undefined ? beforeOf(f) : folder.beside(f, -1);
