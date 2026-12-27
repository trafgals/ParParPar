"use strict";

// The folders of a library: any number of files, in a list that is divided into pages, of which
// a reader only needs those on the way to what it looks for. docs/dmid/PROTOCOL.md section 8, "Folders".
//
// This is the format, how it is read, and how it is written. What goes into it is up to folders.js.

const crypto = require('crypto');
const zlib = require('zlib');
const links = require('./link');

const LIMITS = {
	entries: 10000,        // in a page, or pages in an index
	text: 4 << 20,         // of a page, bytes
	packed: 2 << 20,       // of a page as it is uploaded
	depth: 6,              // indexes above a page
	links: 10000,          // that a page can use
	name: 255,             // of a file or folder, bytes
	path: 4000,            // of a folder, characters
	total: 2 ** 40,        // entries
	bytes: Number.MAX_SAFE_INTEGER // of an upload
};

const NAMES = 1e6; // of uploads in one library, that are kept apart when all of them are looked for

class TreeError extends Error {
	constructor(message) {
		super(message);
		this.name = 'TreeError';
		this.code = 'DMID_LIBRARY';
	}
}

// --- Order --------------------------------------------------------------------

// Entries are sorted by the path of their folder, and in that by name without regard to A-Z and a-z, so
// that a reader can find "README.TXT" where only "readme.txt" is. Other letters are different in different
// versions of Unicode, so they are not treated alike here. All texts compare by their UTF-16 units.
const fold = name => name.replace(/[A-Z]+/g, s => s.toLowerCase());
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const compare = (folderA, nameA, folderB, nameB) => cmp(folderA, folderB) || cmp(fold(nameA), fold(nameB)) || cmp(nameA, nameB);

const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// Whether something can be the name of a file or folder in the list.
const isName = s => typeof s === 'string' && s !== '' && s !== '.' && s !== '..' && s.length <= LIMITS.name && !/[\u0000-\u001f\u007f/]/.test(s) && !lone.test(s) && Buffer.byteLength(s) <= LIMITS.name;
const isPath = s => typeof s === 'string' && s.length <= LIMITS.path && (s === '' || s.split('/').every(isName));
const isCount = (n, most) => Number.isSafeInteger(n) && n >= 0 && n <= most;
const isTime = n => isCount(n, 2 ** 40);

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

// --- Pages --------------------------------------------------------------------

// A page of files, in memory: { folders: [{ path, from }], entries: [[name, size, time, link, offset]], links }.
// from: the first entry in that folder. size is -1 for a folder.
class Page {
	constructor(raw) {
		const bad = why => { throw new TreeError(`A page of the list of this library makes no sense (${why})`); };
		if(!raw || typeof raw !== 'object') bad('no page');
		if(Array.isArray(raw.pages)) {
			if(!raw.pages.length || raw.pages.length > LIMITS.entries) bad('number of pages');
			this.pages = [];
			this.starts = [0]; // how many entries come before each page
			this.count = 0;
			for(const p of raw.pages) {
				if(!Array.isArray(p)) bad('page');
				const [path, name, entries, link, hash] = p, before = this.pages[this.pages.length - 1];
				if(!isPath(path) || !isName(name) || !isCount(entries, LIMITS.total) || !entries || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) bad('page');
				if(before && compare(before.path, before.name, path, name) >= 0) bad('order of pages');
				this.pages.push({ path, name, entries, link: asLink(link) || bad('link of a page'), hash });
				this.starts.push(this.count += entries);
			}
			return;
		}
		if(!Array.isArray(raw.folders) || !raw.folders.length) bad('no folders');
		const urls = Array.isArray(raw.links) ? raw.links : [];
		if(urls.length > LIMITS.links) bad('number of links');
		this.links = urls.map(l => asLink(l, LIMITS.bytes) || bad('link'));
		this.folders = [];
		this.entries = [];
		let last = null, at = null;
		for(const f of raw.folders) {
			if(!f || typeof f !== 'object' || !isPath(f.path) || !Array.isArray(f.entries) || !f.entries.length) bad('folder');
			if(this.entries.length + f.entries.length > LIMITS.entries) bad('number of entries');
			this.folders.push({ path: f.path, from: this.entries.length });
			for(const e of f.entries) {
				if(!Array.isArray(e) || !isName(e[0]) || !(e[2] === undefined || isTime(e[2]))) bad('entry');
				if(last && compare(last.path, last.name, f.path, e[0]) >= 0) bad('order');
				last = { path: f.path, name: e[0] };
				if(e[1] === null) {
					this.entries.push([e[0], -1, e[2] || 0]);
					continue;
				}
				if(!isCount(e[1], LIMITS.bytes)) bad('size');
				if(!e[1]) { // nothing in it, so it is nowhere
					this.entries.push([e[0], 0, e[2] || 0]);
					continue;
				}
				// Without a place, a file comes right behind the one before it.
				if(e.length > 3) {
					if(!isCount(e[3], this.links.length - 1) || !isCount(e[4] === undefined ? 0 : e[4], LIMITS.bytes)) bad('place');
					at = { link: e[3], offset: e[4] || 0 };
				}
				if(!at || at.offset + e[1] > this.links[at.link].xl) bad('place');
				this.entries.push([e[0], e[1], e[2] || 0, at.link, at.offset]);
				at = { link: at.link, offset: at.offset + e[1] };
			}
		}
		this.count = this.entries.length;
	}

	folderOf(i) {
		let low = 0, high = this.folders.length - 1;
		while(low < high) {
			const mid = (low + high + 1) >> 1;
			if(this.folders[mid].from <= i) low = mid;
			else high = mid - 1;
		}
		return this.folders[low].path;
	}
	// The number of the first entry that is not before this one.
	seek(path, name) {
		let low = 0, high = this.folders.length;
		while(low < high) {
			const mid = (low + high) >> 1;
			if(this.folders[mid].path < path) low = mid + 1;
			else high = mid;
		}
		if(low === this.folders.length) return this.count;
		let from = this.folders[low].from, to = low + 1 < this.folders.length ? this.folders[low + 1].from : this.count;
		if(this.folders[low].path !== path || !name) return from;
		while(from < to) {
			const mid = (from + to) >> 1;
			if(compare(path, this.entries[mid][0], path, name) < 0) from = mid + 1;
			else to = mid;
		}
		return from;
	}
	// The number of the last page that does not begin behind this place. name '': the start of the folder
	pageFor(path, name) {
		let low = 0, high = this.pages.length - 1;
		while(low < high) {
			const mid = (low + high + 1) >> 1, p = this.pages[mid];
			if((cmp(p.path, path) || (name ? compare(path, p.name, path, name) : 1)) <= 0) low = mid;
			else high = mid - 1;
		}
		return low;
	}
	pageAt(ordinal) {
		let low = 0, high = this.pages.length - 1;
		while(low < high) {
			const mid = (low + high + 1) >> 1;
			if(this.starts[mid] <= ordinal) low = mid;
			else high = mid - 1;
		}
		return low;
	}
}
function asLink(text, most) {
	if(typeof text !== 'string') return null;
	try {
		const link = links.parse(text);
		return link.xl <= (most || LIMITS.packed) ? link : null;
	} catch(e) { return null; }
}

function unpack(data, hash) {
	if(sha256(data) !== hash) throw new TreeError('A page of the list of this library is damaged. Its owner can publish it again');
	let raw;
	try { raw = JSON.parse(zlib.gunzipSync(data, { maxOutputLength: LIMITS.text }).toString('utf8')); } catch(e) {
		throw new TreeError('A page of the list of this library cannot be read');
	}
	return new Page(raw);
}

// --- Reading ------------------------------------------------------------------

const KEEP = 400000; // entries in memory, about 100 MB
const AHEAD = 6;     // pages to read ahead in a long folder

// top: { link, hash, entries }, from the catalogue
// load(link): resolves to the content of an upload
class Tree {
	constructor(top, load, opts) {
		this.top = top;
		this.load = load;
		// pages: hash -> { page (a promise), size }, the one that was used last at the end. kept: their entries
		this.store = { keep: (opts || {}).keep || KEEP, pages: new Map(), kept: 0 };
	}
	// The next version of the same list. Most of its pages are the same, and were read already.
	follow(top) { return Object.assign(new Tree(top, this.load), { store: this.store }); }

	_page(p, signal) {
		let e = this.store.pages.get(p.hash);
		if(e) this.store.pages.delete(p.hash);
		else {
			e = { size: 0 };
			// Several can wait for the same page, so nobody of them can stop it.
			e.page = this.load(p.link, p.hash).then(data => {
				const page = unpack(data, p.hash);
				// Or the numbers of all entries behind it would be wrong.
				if(page.count !== p.entries) throw new TreeError('A page of the list of this library has not the length that it should have');
				e.size = page.pages ? page.pages.length : page.count;
				this.store.kept += e.size;
				this._forget();
				return page;
			});
			e.page.catch(() => { if(this.store.pages.get(p.hash) === e) this.store.pages.delete(p.hash); });
		}
		this.store.pages.set(p.hash, e);
		if(!signal) return e.page;
		signal.throwIfAborted();
		return new Promise((resolve, reject) => {
			const stop = () => reject(signal.reason);
			signal.addEventListener('abort', stop, { once: true });
			e.page.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
		});
	}
	_forget() {
		for(const [hash, e] of this.store.pages) {
			if(this.store.kept <= this.store.keep) return;
			if(!e.size) continue; // still on its way
			this.store.pages.delete(hash);
			this.store.kept -= e.size;
		}
	}

	// Goes down to a page of files. choose(index) tells which way. ahead(page): which of the pages
	// behind it to read as well. Resolves to { page, start }; start: how many entries there are before it
	async _down(choose, signal, ahead) {
		let start = 0, p = this.top, index = null, i = 0;
		for(let depth = 0; ; depth++) {
			const page = await this._page(p, signal);
			if(!page.pages) {
				if(ahead && index) for(let n = i + 1; n <= i + AHEAD && n < index.pages.length && ahead(index.pages[n]); n++) this._page(index.pages[n]).catch(() => {});
				return { page, start };
			}
			if(depth === LIMITS.depth) throw new TreeError('The list of this library is nested too deeply');
			index = page;
			i = choose(page, start);
			start += page.starts[i];
			p = page.pages[i];
		}
	}
	// The number of the first entry that is not before this one, in the whole list. name '': the first of a folder
	async seek(path, name, signal) {
		const { page, start } = await this._down(index => index.pageFor(path, name), signal);
		return start + page.seek(path, name);
	}
	// Entry number `ordinal`: { ordinal, path, name, folder, size, time, link, offset }, or null
	async entry(ordinal, signal) {
		if(!(ordinal >= 0 && ordinal < this.top.entries)) return null;
		const { page, start } = await this._down((index, before) => index.pageAt(ordinal - before), signal);
		return this._entry(page, start, ordinal - start, page.folderOf(ordinal - start));
	}
	_entry(page, start, i, path) {
		const [name, size, time, link, offset] = page.entries[i];
		return { ordinal: start + i, path, name, folder: size < 0, size: Math.max(0, size), time, link: size > 0 ? page.links[link] : null, offset: offset || 0 };
	}
	// What has this name in a folder, or null. anyCase: A-Z and a-z are the same, if there is none that fits exactly
	async find(path, name, opts) {
		const { anyCase, signal } = opts || {};
		// All that differ only in that are next to each other, and "" as a name would be the start of the folder.
		const folded = fold(name), first = await this.seek(path, anyCase ? folded.replace(/[a-z]+/g, s => s.toUpperCase()) : name, signal);
		let other = null;
		for(let i = first; ; i++) {
			const e = await this.entry(i, signal);
			if(!e || e.path !== path || fold(e.name) !== folded) return anyCase ? other : null;
			if(e.name === name) return e;
			if(!anyCase) return null;
			other = other || e;
		}
	}
	// Up to `count` entries of a folder, from number `from` in the whole list, or from the start of the folder
	// if that is undefined. Resolves to { entries, end }
	async slice(path, from, count, signal) {
		const entries = [];
		let i = from === undefined ? await this.seek(path, '', signal) : from;
		while(entries.length < count && i < this.top.entries) {
			// Whoever reads one part wants the rest of the folder too.
			const { page, start } = await this._down((index, before) => index.pageAt(i - before), signal, next => next.path === path);
			for(; i - start < page.count && entries.length < count; i++) {
				const here = page.folderOf(i - start);
				if(here !== path) return { entries, end: true };
				entries.push(this._entry(page, start, i - start, here));
			}
		}
		// Whether there is more in it
		const next = i < this.top.entries ? await this.entry(i, signal) : null;
		return { entries, end: !next || next.path !== path };
	}
	// All entries, in order, or those from number `from` on
	async *all(signal, from = 0) {
		for(let i = from; i < this.top.entries;) {
			const { page, start } = await this._down((index, before) => index.pageAt(i - before), signal, () => true);
			let f = -1;
			for(let j = i - start; j < page.count; j++, i++) {
				while(f + 1 < page.folders.length && page.folders[f + 1].from <= j) f++;
				yield this._entry(page, start, j, page.folders[f].path);
			}
		}
	}
	// Looks in a folder, and in all folders in it, for what has all of these words in its path, and at least
	// one of them in its name. A list can be very long, so this stops after a while.
	//   words: in small letters
	//   opts:  from: the number of the entry to go on with. most: how many to find, time: how long to look, ms. signal
	// Resolves to { entries, next, looked }. next: where to go on, or null if that was all of it
	async search(path, words, opts) {
		const { most = 200, time = 2000, signal } = opts, first = opts.from === undefined ? await this.seek(path, '', signal) : opts.from, entries = [], until = Date.now() + time;
		let looked = 0;
		for await (const e of this.all(signal, first)) {
			if(path && e.path !== path && !e.path.startsWith(path + '/')) {
				// "a b" is between "a" and "a/b".
				if(e.path > path + '/') break;
				continue;
			}
			if(entries.length === most || (looked % 256 === 255 && Date.now() > until)) return { entries, next: e.ordinal, looked };
			looked++;
			const name = e.name.toLowerCase(), whole = `${e.path.slice(path.length).toLowerCase()}/${name}`;
			if(words.some(w => name.includes(w)) && words.every(w => whole.includes(w))) entries.push(e);
		}
		return { entries, next: null, looked };
	}
}

// What belongs to a list: { pages: [{ link, hash }], uploads: [{ link, first, files }] }. first: the path of the first file in it
// Of a page that is lost, only the page itself is there, and not what it leads to.
Tree.prototype.parts = async function(signal) {
	const pages = [], uploads = new Map(), go = async (p, depth) => {
		pages.push({ link: p.link, hash: p.hash });
		if(depth > LIMITS.depth) throw new TreeError('The list of this library is nested too deeply');
		let page;
		try { page = await this._page(p, signal); } catch(e) {
			if(e.code === 'DMID_LIBRARY') return;
			throw e; // it may be there
		}
		if(page.pages) {
			for(let i = 0; i < page.pages.length; i++) {
				for(const next of page.pages.slice(i + 1, i + 1 + AHEAD)) this._page(next).catch(() => {});
				await go(page.pages[i], depth + 1);
			}
			return;
		}
		let f = -1;
		const known = [];
		for(let i = 0; i < page.count; i++) {
			while(f + 1 < page.folders.length && page.folders[f + 1].from <= i) f++;
			const [name, size, , link] = page.entries[i];
			if(size <= 0) continue;
			if(!known[link]) {
				const l = page.links[link], id = l.salt.toString('base64url');
				if(!uploads.has(id)) {
					if(uploads.size === NAMES) throw new TreeError('This library consists of too many uploads');
					uploads.set(id, { link: l, first: page.folders[f].path ? `${page.folders[f].path}/${name}` : name, files: 0 });
				}
				known[link] = uploads.get(id);
			}
			known[link].files++;
		}
	};
	await go(this.top, 0);
	return { pages, uploads: [...uploads.values()] };
};
// The pages of a list: hash -> link. Reads the indexes only.
Tree.prototype.known = async function(signal) {
	const out = new Map(), go = async (p, depth) => {
		out.set(p.hash, p.link);
		if(depth > LIMITS.depth) return;
		const page = await this._page(p, signal);
		if(!page.pages) return true; // those next to it are not indexes either
		for(const next of page.pages) out.set(next.hash, next.link);
		for(const next of page.pages) if(await go(next, depth + 1)) return;
	};
	await go(this.top, 0);
	return out;
};

// --- Writing ------------------------------------------------------------------

// Where a page ends depends on the names around that place only, so all others stay as they are when
// something is added or taken out. Not a part of the protocol: any other way is fine too.
// text: in bytes. What cannot be compressed at all is still within the limits then, also with one more entry than that.
const PAGE = { least: 1000, about: 3000, most: 8000, text: 2e6 }, INDEX = { least: 100, about: 300, most: 2000, text: 2e6 };
function mix(...texts) {
	let h = 0x811c9dc5;
	for(const s of texts) {
		for(let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
		h = Math.imul(h ^ 0x2f, 0x01000193);
	}
	h ^= h >>> 15; // the lower bits of the above are not very random
	h = Math.imul(h, 0x2c1b3c6d);
	return (h ^ h >>> 12) >>> 0;
}

const LINK = 300; // of a page, with its hash: characters

// Writes a list.
//   entries: sorted { path, name, folder, size, time, link, offset }, from anything that can be iterated. link: an object
//            as from link.js; the same upload has to be the same object
//   post(text): uploads a page, if there is not one with that text already. Resolves to { link, hash }
//   opts.sizes: PAGE and INDEX, for tests
// Resolves to { link, hash, entries, files, bytes } for the catalogue, or null if there are no entries.
async function writeTree(entries, post, opts) {
	const { page: P, index: I } = Object.assign({ page: PAGE, index: INDEX }, (opts || {}).sizes);
	const levels = []; // of indexes, from the bottom: [{ path, name, entries, done }], with the size of their text
	const running = new Set();
	let files = 0, bytes = 0, total = 0;
	const send = async (level, first, count, text) => {
		if(running.size >= 8) await Promise.race(running);
		const done = post(text), entry = { path: first.path, name: first.name, entries: count, done }, quiet = done.catch(() => {}).then(() => running.delete(quiet));
		running.add(quiet);
		if(!levels[level]) levels[level] = Object.assign([], { size: 0 });
		levels[level].push(entry);
		levels[level].size += Buffer.byteLength(JSON.stringify([first.path, first.name, count])) + LINK;
		if(levels[level].length >= I.most || levels[level].size > I.text || (levels[level].length >= I.least && mix(first.path, first.name) % I.about === 0)) await close(level);
	};
	const close = async level => {
		const all = levels[level];
		levels[level] = Object.assign([], { size: 0 });
		const pages = [];
		for(const p of all) {
			const { link, hash } = await p.done;
			pages.push(JSON.stringify([p.path, p.name, p.entries, links.format(link), hash]));
		}
		await send(level + 1, all[0], all.reduce((n, p) => n + p.entries, 0), `{"pages":[${pages.join(',\n')}]}`);
	};

	let first = null, last = null, folders = [], inFolder = [], used = new Map(), count = 0, size = 0, next = null;
	const flush = async () => {
		if(!count) return;
		folders.push(inFolder);
		const text = `{"links":${JSON.stringify([...used.keys()].map(l => links.format(l)))},"folders":[${folders.map(f => `{"path":${JSON.stringify(f.path)},"entries":[${f.join(',\n')}]}`).join(',')}]}`;
		const [start, n] = [first, count];
		first = next = null;
		folders = [];
		inFolder = [];
		used = new Map();
		count = size = 0;
		await send(0, start, n, text);
	};
	for await (const e of entries) {
		if(!isPath(e.path) || !isName(e.name)) throw new TreeError(`"${e.path}/${e.name}" cannot be a name in a library`);
		if(last && compare(last.path, last.name, e.path, e.name) >= 0) throw new TreeError(`"${e.path}/${e.name}" is in the wrong place`);
		if(!first || last.path !== e.path) {
			if(first) folders.push(inFolder);
			inFolder = [];
			inFolder.path = e.path;
			size += Buffer.byteLength(JSON.stringify(e.path)) + 30;
		}
		first = first || e;
		last = e;
		const item = [e.name, e.folder ? null : e.size, e.time || 0];
		if(!e.folder) {
			if(e.size) {
				if(!next || next.link !== e.link || next.offset !== e.offset) {
					if(!used.has(e.link)) {
						used.set(e.link, used.size);
						size += Buffer.byteLength(links.format(e.link)) + 10;
					}
					item.push(used.get(e.link), e.offset);
				}
				next = { link: e.link, offset: e.offset + e.size };
			}
			files++;
			bytes += e.size;
		}
		const text = JSON.stringify(item);
		inFolder.push(text);
		size += Buffer.byteLength(text) + 2;
		total++;
		if(++count >= P.most || size > P.text || (count >= P.least && mix(e.path, e.name) % P.about === 0)) await flush();
	}
	await flush();
	if(!total) return null;
	// Indexes on top of indexes, until there is only one page left
	for(let level = 0; ; level++) {
		if(levels[level].length === 1 && level === levels.length - 1) {
			const { link, hash } = await levels[level][0].done;
			return { link, hash, entries: total, files, bytes };
		}
		if(levels[level].length) await close(level);
	}
}
const packPage = text => zlib.gzipSync(text, { level: 9 });

// What a catalogue says about the list, see "Folders" in section 8. Returns null if that makes no sense.
function parseTop(raw) {
	if(!raw || typeof raw !== 'object' || !isCount(raw.entries, LIMITS.total) || !raw.entries || typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sha256)) return null;
	const link = asLink(raw.link), count = n => isCount(n, Number.MAX_SAFE_INTEGER) ? n : 0;
	return link ? { link, hash: raw.sha256, entries: raw.entries, files: Math.min(count(raw.files), raw.entries), bytes: count(raw.bytes) } : null;
}
const formatTop = t => ({ link: links.format(t.link), sha256: t.hash, entries: t.entries, files: t.files, bytes: t.bytes });

module.exports = { LIMITS, TreeError, Tree, Page, compare, fold, isName, isPath, writeTree, packPage, parseTop, formatTop, sha256 };
