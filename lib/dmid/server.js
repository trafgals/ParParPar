"use strict";

// Local web server: a page to paste links into, which also shows libraries, and
// a URL per link that any browser or video player can seek in.

const crypto = require('crypto');
const http = require('http');
const { once } = require('events');
const links = require('./link');
const media = require('./media');
const versions = require('./versions');
const library = require('./library');
const tracks = require('./tracks');
const { isPath } = require('./tree');
const { isSubtitles } = require('./text');
const { Keeper } = require('./keeper');
const page = require('./page');
const { Reader } = require('./reader');

const MAX_OPEN = 16;
const MAX_LIBRARIES = 8;
const LOOK_AGAIN = 60000; // for a newer list of a library, ms
// How much of a film to keep, to go back in it without waiting. SMALL_CACHE: of a small version
const CACHE = 256 << 20, SMALL_CACHE = 64 << 20;

// Parses a Range header for a resource of the given size.
// Returns null (serve everything), 'unsatisfiable', or { start, end }.
function parseRange(header, size) {
	if(!header) return null;
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.replace(/\s/g, ''));
	// Several ranges at once, or another unit: ignoring the header is allowed.
	if(!m || (m[1] === '' && m[2] === '')) return null;
	let start, end;
	if(m[1] === '') {
		const last = Number(m[2]);
		if(last === 0) return 'unsatisfiable';
		start = Math.max(0, size - last);
		end = size - 1;
	} else {
		start = Number(m[1]);
		end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
		if(m[2] !== '' && Number(m[2]) < start) return null;
	}
	if(start >= size) return 'unsatisfiable';
	return { start, end };
}

// Tells files apart that are in the same upload.
const partId = e => crypto.createHash('sha256').update(`${links.id(e.link)} ${e.offset} ${e.size}`).digest('hex').slice(0, 16);
// The picture that stands for a library.
const pictureOf = list => list.cover || (list.files.find(f => f.cover) || {}).cover;

class StreamServer {
	// pools: news servers to read from. The list may change later.
	// opts: log, key, quality, cacheBytes (at most, but see Reader for the least), ahead, extra (see page.js),
	//       onopen(item) when a link is opened
	//       anywhere: pages from elsewhere that know the key can use it as well, for an
	//         app that brings its own page
	//       keeper: remembers what was watched, see keeper.js. Without it, only as long as this runs
	//       answer(req, res, parts) for requests besides the ones below, given what comes
	//         after the key. Resolves to whether it was one of them
	constructor(pools, opts) {
		opts = opts || {};
		this.pools = pools;
		this.opts = opts;
		this.log = opts.log || (() => {});
		// Every URL starts with this secret. Web pages the user visits can
		// send requests to local servers, but they cannot guess this.
		this.key = opts.key || crypto.randomBytes(16).toString('base64url');
		this.items = new Map();
		this.libraries = new Map();
		this.quality = opts.quality || 'auto'; // what the page starts with
		this.keeper = opts.keeper || new Keeper();
		this.server = http.createServer((req, res) => {
			this._handle(req, res).catch(e => {
				this.log(`Request failed: ${e.message}`);
				if(!res.headersSent) this._text(res, 500, 'Something went wrong');
				else res.destroy();
			});
		});
	}

	async listen(port, host) {
		this.server.listen(port, host || '127.0.0.1');
		await once(this.server, 'listening');
		const a = this.server.address();
		const name = a.address === '::' || a.address === '0.0.0.0' ? 'localhost'
			: a.family === 'IPv6' ? `[${a.address}]` : a.address;
		this.origin = `http://${name}:${a.port}`;
		return this.pageUrl();
	}
	close() {
		this.server.close();
		this.server.closeAllConnections();
	}

	pageUrl(item) {
		return `${this.origin}/${this.key}/` + (item ? '#' + item.id : '');
	}
	mediaPath(item) {
		return `/${this.key}/v/${item.id}/${encodeURIComponent(item.name)}`;
	}
	mediaUrl(item) {
		return this.origin + this.mediaPath(item);
	}

	// Makes a link available; returns its item. Throws LinkError if invalid.
	open(text) {
		const link = links.parseEither(text), id = links.id(link);
		if(link.library) return this._openLibrary(id, link);
		let item = this.items.get(id);
		if(!item) {
			this._makeRoom();
			item = Object.assign(this._source(id, link, CACHE), { list: null, versions: [], stills: null, looking: null, lookAgain: 0, unknown: null });
		}
		this._last(this.items, item);
		// The same upload can be shared under another name: show the latest.
		this._call(item, links.safeName(link));
		// Of music there are no small versions, and nobody wants to wait between two songs.
		const sound = media.isSound(item.name);
		if(sound) item.lookAgain = Infinity;
		else if(item.sound) item.lookAgain = 0;
		item.sound = sound;
		this.lookup(item).catch(() => {}); // tried again when the page asks
		if(this.opts.onopen) this.opts.onopen(item);
		return item;
	}
	_makeRoom() {
		for(const [key, old] of this.items) {
			// Do not let videos that are no longer being watched hold memory.
			const all = [old, ...old.versions, ...(old.stills ? [old.stills] : [])];
			for(const i of all) if(!i.active) i.reader.reset();
			if(this.items.size >= MAX_OPEN && !all.some(i => i.active)) this.items.delete(key);
		}
	}
	_call(item, name) {
		item.name = name;
		item.type = media.contentType(name);
	}
	// What was opened last is at the end, and what was not for longest goes first.
	_last(map, item) {
		map.delete(item.id);
		map.set(item.id, item);
	}
	// Closes a link again.
	forget(id) {
		this.items.delete(id);
		this.libraries.delete(id);
	}

	_openLibrary(id, link) {
		let shelf = this.libraries.get(id);
		if(!shelf) {
			if(this.libraries.size >= MAX_LIBRARIES) this.libraries.delete(this.libraries.keys().next().value);
			shelf = { id, link, isLibrary: true, name: '', list: null, covers: new Map(), looking: null, looked: 0 };
		}
		this._last(this.libraries, shelf);
		shelf.name = library.oneLine(link.dn) || shelf.name || 'Library';
		if(this.opts.onopen) this.opts.onopen(shelf);
		return shelf;
	}

	// Forgets that news servers could not be reached. Otherwise they are only asked
	// again after some seconds, and until then every request fails at once.
	retry() {
		for(const p of this.pools) p.retry();
		for(const i of this.items.values()) if(i.lookAgain < Infinity) {
			i.lookAgain = 0;
			i.unknown = null;
		}
	}

	// The current list of a library. Rejects if it cannot be had. A long one is not read as a
	// whole, but only what is needed of it.
	//   what: a category, or the id of a file: then that in which it is
	async readLibrary(shelf, what) {
		const before = shelf.looking, mine = shelf.looking = (async () => {
			if(before) await before.catch(() => {});
			return this._readLibrary(shelf, what);
		})();
		try { return await mine; } finally { if(shelf.looking === mine) shelf.looking = null; }
	}
	async _readLibrary(shelf, what) {
		const how = { log: this.log, lean: this.opts.lean };
		if(!shelf.list || Date.now() - shelf.looked >= LOOK_AGAIN) try {
			const list = await library.fetchLibrary(shelf.link, this.pools, { log: this.log, known: shelf.list, only: [] });
			shelf.looked = Date.now();
			if(shelf.list !== list) shelf.lacks = null;
			shelf.list = list;
			shelf.name = list.title;
			this.keeper.opened({ link: Object.assign({}, shelf.link, { dn: list.title }), title: list.title, cover: pictureOf(list) });
		} catch(e) {
			if(!shelf.list) throw e;
			shelf.looked = Date.now() - LOOK_AGAIN + 10000; // or each click would wait for a server that is not there
			this.log(`Could not look for changes to the library: ${e.message}`);
		}
		const { list } = shelf, there = () => list.files.some(f => f.id === what), { folders } = list;
		if(!folders) shelf.tree = null;
		else if(!shelf.tree || shelf.tree.top.hash !== folders.hash) shelf.tree = shelf.tree ? shelf.tree.follow(folders) : library.openFolders(folders, this.pools, { log: this.log });
		if(library.CATEGORIES.includes(what)) await library.readParts(list, this.pools, Object.assign(how, { only: [what] }));
		else if(what && !there()) for(const s of list.sections) if(!s.read) {
			await library.readParts(list, this.pools, Object.assign(how, { only: [s.category] }));
			if(there()) break;
		}
		if(shelf.covered !== list.files) {
			shelf.covered = list.files;
			shelf.covers = new Map([...new Set([list, ...list.files].map(f => f.cover))].filter(Boolean).map(l => [links.id(l), l]));
		}
		return list;
	}

	_coverPath(shelf, link) {
		return `/${this.key}/c/${shelf.id}/${links.id(link)}`;
	}
	// What the page shows of a library. `files` are all of them, or of a long list those of the
	// category that `what` stands for; `here` says which ones these are.
	// known: the hash of the list, if the page has these files already
	_describeLibrary(shelf, what, known) {
		const { list } = shelf, paths = new Map();
		const cover = l => {
			if(l && !paths.has(l)) paths.set(l, this._coverPath(shelf, l));
			return l ? paths.get(l) : null;
		};
		const one = library.CATEGORIES.includes(what) ? what : (list.files.find(f => f.id === what) || {}).category;
		const here = list.parts.length ? [one].filter(Boolean) : library.CATEGORIES;
		return {
			id: shelf.id, title: list.title, link: links.formatLibrary(Object.assign({}, shelf.link, { dn: list.title })), updated: list.updated, hash: list.head.hash, cover: cover(list.cover), details: list.details,
			sections: list.sections.map(s => ({ category: s.category, files: s.files, problem: s.problem })), here,
			folders: list.folders && { files: list.folders.files, hash: list.folders.hash },
			files: known === list.head.hash ? null : (list.parts.length ? list.files.filter(f => f.category === one) : list.files).map(f => ({ id: f.id, title: f.title, name: links.safeName(f.link), size: f.link.xl, duration: f.duration,
				link: links.format(f.link), cover: cover(f.cover), details: f.details, category: f.category,
				sound: media.isSound(links.safeName(f.link)), series: f.series, season: f.season, episode: f.episode, artist: f.artist, date: f.date, place: f.place }))
		};
	}

	// --- Folders of a library, see tree.js

	// What the page gets to know of something in a folder. A file has the link of its upload if there is
	// nothing else in that.
	_describeEntry(e) {
		const whole = !e.folder && e.size > 0 && e.offset === 0 && e.size === e.link.xl, name = links.safeName({ dn: e.name });
		return { name: e.name, path: e.path ? `${e.path}/${e.name}` : e.name, folder: e.folder, size: e.size, time: e.time,
			id: e.folder || !e.size ? null : whole ? links.id(e.link) : partId(e), link: whole ? links.format(Object.assign({}, e.link, { dn: name })) : null,
			type: e.folder ? null : media.contentType(name), sound: !e.folder && media.isSound(name) };
	}
	// What is in a folder, or, with words to find, what there is of that in it and below it.
	//   how: from: the number of the entry to go on with, in the list with this hash. find: the words
	async _readFolder(shelf, path, how, signal) {
		const { tree } = shelf, { hash, files } = tree.top, from = /^\d{1,12}$/.test(how.get('from') || '') ? Number(how.get('from')) : undefined;
		if(from !== undefined && how.get('hash') !== hash) return null;
		const words = (how.get('find') || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 20);
		if(words.length) {
			const r = await tree.search(path, words, { from, signal });
			return { hash, files, entries: r.entries.map(e => this._describeEntry(e)), next: r.next, looked: r.looked };
		}
		if(path && from === undefined && !await this._inFolder(shelf, path, signal, true)) throw new library.LibraryError('This folder is not in the library any more.');
		const r = await tree.slice(path, from, 1000, signal), last = r.entries[r.entries.length - 1];
		return { hash, files, entries: r.entries.map(e => this._describeEntry(e)), next: r.end ? null : last.ordinal + 1 };
	}
	async _inFolder(shelf, path, signal, folder) {
		const at = path.lastIndexOf('/'), e = await shelf.tree.find(path.slice(0, Math.max(0, at)), path.slice(at + 1), { signal });
		return e && e.folder === folder ? e : null;
	}
	// Makes a file in a folder available, like open. It can be a small part of an upload: then there is
	// no link that leads to it, and nothing else about it either.
	_openEntry(e) {
		const { id, link } = this._describeEntry(e);
		if(link) return this.open(link);
		let item = this.items.get(id);
		if(!item) {
			this._makeRoom();
			item = Object.assign(this._source(id, e.link, SMALL_CACHE), { part: true, at: e.offset, size: e.size, list: null, versions: [], stills: null, looking: null, lookAgain: Infinity, unknown: null });
		}
		this._last(this.items, item);
		this._call(item, links.safeName({ dn: e.name }));
		return item;
	}
	// api/folder/<library>/<path>: GET for what is in it, POST to open a file
	async _folder(req, res, id, path) {
		const shelf = this.libraries.get(id), gone = new AbortController(), post = req.method === 'POST';
		if(!shelf) return this.json(res, 404, { error: 'This library is not open any more. Open its link again.' });
		if(path && !isPath(path)) return this._text(res, 404, 'Not found');
		res.on('close', () => gone.abort());
		try {
			await this.readLibrary(shelf);
			if(!shelf.tree) throw new library.LibraryError('There are no folders in this library any more.');
			if(post) {
				const e = await this._inFolder(shelf, path, gone.signal, false);
				if(!e || !e.size) throw new library.LibraryError('This file is not in the library any more.');
				return this.json(res, 200, Object.assign(this._describe(this._openEntry(e)), { entry: { number: e.ordinal, hash: shelf.tree.top.hash } }));
			}
			const r = await this._readFolder(shelf, path, new URLSearchParams(req.url.split('?')[1] || ''), gone.signal);
			return this.json(res, r ? 200 : 409, r || { error: 'The library has just changed.' });
		} catch(e) {
			if(gone.signal.aborted) return;
			this.log(`${shelf.name}: ${e.message}`);
			this.json(res, 502, { error: e.code === 'DMID_LIBRARY' ? e.message : `Could not read from the news server: ${e.message}` });
		}
	}

	// at, size: where in the upload it is
	_source(id, link, cacheBytes) {
		return { id, link, at: 0, size: link.xl, active: 0, problem: null,
			reader: new Reader(link, this.pools, { cacheBytes: Math.min(cacheBytes, this.opts.cacheBytes || Infinity), ahead: this.opts.ahead, log: this.log }) };
	}

	// Finds out which smaller versions there are. Resolves to the list or null.
	lookup(item) {
		if(item.list || (!item.looking && item.lookAgain > Date.now())) return Promise.resolve(item.list);
		if(!item.looking) item.looking = versions.fetchList(item.link, this.pools).then(list => {
			item.lookAgain = Infinity;
			item.unknown = null;
			if(!list) return null;
			item.list = list;
			item.versions = list.versions.map((v, i) => {
				const s = this._source(`${item.id}-${i}`, v.link, SMALL_CACHE);
				// Whatever the list says, this is only ever shown as a video.
				return Object.assign(s, { version: v, type: 'video/mp4', name: links.safeName(v.link) });
			});
			if(list.stills) item.stills = this._source(`${item.id}-s`, list.stills.link, SMALL_CACHE);
			return list;
		}, e => {
			this.log(`Could not look for smaller versions: ${e.message}`);
			item.lookAgain = Date.now() + 10000;
			item.unknown = e.message;
			throw e;
		}).finally(() => { item.looking = null; });
		return item.looking;
	}

	// Of an item, the one to play for a quality (see versions.pick).
	choose(item, quality) {
		const v = versions.pick(item.list, quality);
		return v ? item.versions.find(s => s.version === v) : item;
	}

	get speed() { return this.pools.reduce((n, p) => Math.max(n, p.speed || 0), 0); }

	// Fetches some of a version while another one plays, to find out whether the
	// line is fast enough for it. What it gets is kept for when it is played.
	//   at: where the viewer is, from 0 to 1
	async tryOut(source, bitrate, at) {
		const { reader } = source, { chunks } = reader.layout, end = performance.now() + 2000;
		// Small articles can make a line seem several times slower than it is,
		// but not every line: do not spend data where there is no hope.
		const enough = () => this.speed * 8 * 0.7 >= bitrate;
		if(enough() || (this.speed && (reader.link.cs / this.speed > 1.5 || this.speed * 8 * 10 < bitrate))) return;
		// One part at first: on a slow line even that takes long. The first part
		// of a file is needed wherever playback begins.
		let next = Math.floor(Math.min(1, Math.max(0, at)) * (chunks - 1)), batch = [0];
		for(let n = 1; batch.length; n = Math.min(n * 2, reader.ahead)) {
			await Promise.all(batch.map(i => reader.chunk(i, { priority: 2 })));
			if(performance.now() > end || enough()) break;
			batch = Array.from({ length: Math.min(n, chunks - next) }, (_, i) => next + i);
			next += batch.length;
		}
	}

	_describe(item) {
		if(item.isLibrary) {
			const { list } = item, picture = list && pictureOf(list);
			return { id: item.id, name: item.name, library: true, files: list ? list.sections.reduce((n, s) => n + s.files, list.folders ? list.folders.files : 0) : 0, cover: picture ? this._coverPath(item, picture) : null };
		}
		const problem = s => s.problem && Date.now() - s.problem.time < 60000 ? s.problem.message : null;
		const stats = { lost: 0 };
		for(const s of [item, ...item.versions]) {
			stats.lost += s.reader.lostChunks.size;
			for(const k in s.reader.stats) stats[k] = (stats[k] || 0) + s.reader.stats[k];
		}
		const { list } = item;
		// Of an MP4 only, see tracks.js. All that matters is that they are in the order of the file.
		const audio = (s, all) => all.length > 1 && /^video\/(mp4|quicktime)$/.test(s.type) ? all.map(({ language, title }) => ({ language, title })) : [];
		return {
			id: item.id, name: item.name, size: item.size, type: item.type, part: !!item.part,
			audio: list ? audio(item, list.original.audio) : [],
			subtitles: list ? list.subtitles.map(({ language, title, forced }, n) => ({ language, title, forced, path: `/${this.key}/t/${item.id}/${n}` })) : [],
			path: this.mediaPath(item), problem: problem(item), stats,
			lostParts: Array.from(item.reader.lostChunks, i => Math.max(0, i * item.link.cs - item.at)).sort((a, b) => a - b),
			looking: !!item.looking,
			known: item.lookAgain === Infinity, unknown: item.unknown, // which versions there are, or why that is not known yet
			bitrate: list ? list.original.bitrate : 0,
			label: list && list.original.height ? versions.label(list.original) : '',
			width: list ? list.original.width : 0, height: list ? list.original.height : 0, // 0: not known
			versions: item.versions.map(s => ({
				id: s.id, name: s.name, size: s.link.xl, type: s.type, path: this.mediaPath(s), problem: problem(s),
				audio: audio(s, s.version.audio), bitrate: s.version.bitrate, label: versions.label(s.version), width: s.version.width, height: s.version.height
			})),
			stills: item.stills ? {
				path: `/${this.key}/s/${item.id}/`, count: list.stills.at.length - 1,
				every: list.stills.every, width: list.stills.width, height: list.stills.height
			} : null
		};
	}
	_find(id) {
		const item = this.items.get(id.split('-')[0]);
		return item && (item.id === id ? item : item.versions.find(s => s.id === id));
	}

	// What has to be changed in a file so that only its sound track n is heard. See tracks.js
	async _onlySound(source, n, signal) {
		if(!source.sounds) {
			source.sounds = await tracks.soundTracks((from, to) => source.reader.read(source.at + from, source.at + to, { priority: 0, signal }), source.size);
		}
		return n < source.sounds.length ? tracks.only(source.sounds, n) : null;
	}

	_headers(res) {
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Referrer-Policy', 'no-referrer');
		res.setHeader('Cross-Origin-Resource-Policy', this.opts.anywhere ? 'cross-origin' : 'same-origin');
		if(this.opts.anywhere) res.setHeader('Access-Control-Allow-Origin', '*');
	}
	_text(res, status, text) {
		res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
		res.end(text + '\n');
	}
	json(res, status, value) {
		res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		res.end(JSON.stringify(value));
	}
	// What was sent with a request, as text, or null if that is more than `most` bytes. Then the rest
	// is read too, but not kept: to stop in the middle would close the connection, and whoever has
	// sent it would not hear why it was refused.
	async body(req, most) {
		const parts = [];
		let size = 0;
		for await(const part of req) {
			size += part.length;
			if(size > most) parts.length = 0;
			else parts.push(part);
		}
		return size > most ? null : Buffer.concat(parts).toString('utf8');
	}

	async _handle(req, res) {
		this._headers(res);
		const parts = req.url.split('?')[0].split('/');
		const given = Buffer.from(parts[1] || ''), key = Buffer.from(this.key);
		if(given.length !== key.length || !crypto.timingSafeEqual(given, key))
			return this._text(res, 404, 'Not found. Use the full address printed by dmid');
		const read = req.method === 'GET' || req.method === 'HEAD';
		if(this.opts.answer && await this.opts.answer(req, res, parts.slice(2))) return;

		if(parts.length === 3 && parts[2] === '' && read) return this._page(res);
		if(parts[2] === 'v' && parts.length === 5) {
			// With the number of a sound track behind the id, if it is not to be the first: id+2
			const [id, sound] = parts[3].split('+'), item = (sound === undefined || /^\d{1,2}$/.test(sound)) && this._find(id);
			if(!item) return this._text(res, 404, 'This link is not open any more. Open it again');
			if(!read) return this._text(res, 405, 'Method not allowed');
			return this._media(req, res, item, Number(sound || 0));
		}
		if(parts[2] === 's' && parts.length === 5 && read) return this._still(req, res, this.items.get(parts[3]), parts[4]);
		if(parts[2] === 't' && parts.length === 5 && read) return this._subtitles(req, res, this.items.get(parts[3]), parts[4]);
		if(parts[2] === 'c' && parts.length === 5 && read) return this._cover(req, res, this.libraries.get(parts[3]), parts[4]);
		if(parts.length === 6 && parts[2] === 'api' && parts[3] === 'folder' && (read || req.method === 'POST')) {
			let path;
			try { path = decodeURIComponent(parts[5]); } catch(e) { return this._text(res, 404, 'Not found'); }
			return this._folder(req, res, parts[4], path);
		}
		if((parts.length === 5 || parts.length === 6) && parts[2] === 'api' && parts[3] === 'library' && read) {
			const shelf = this.libraries.get(parts[4]);
			if(!shelf) return this.json(res, 404, { error: 'This library is not open any more. Open its link again.' });
			try { await this.readLibrary(shelf, parts[5]); } catch(e) {
				this.log(`${shelf.name}: ${e.message}`);
				return this.json(res, 502, { error: e.code === 'DMID_LIBRARY' ? e.message : `Could not read from the news server: ${e.message}` });
			}
			return this.json(res, 200, this._describeLibrary(shelf, parts[5], (/[?&]known=([0-9a-f]{64})$/.exec(req.url) || [])[1]));
		}
		if(parts[2] === 'api' && parts[3] === 'diary') return this._diary(req, res, parts.slice(4));
		if(parts[2] === 'p' && parts.length === 4 && read) return this._portrait(req, res, parts[3]);
		if(parts.length === 4 && parts[2] === 'api' && parts[3] === 'state' && read) {
			for(const i of this.items.values()) this.lookup(i).catch(() => {});
			// Once, for its picture and the number of files.
			for(const l of this.libraries.values()) if(!l.list && !l.looking && !(l.tryAgain > Date.now())) {
				l.tryAgain = Date.now() + 30000;
				this.readLibrary(l).catch(() => {});
			}
			return this.json(res, 200, {
				quality: this.quality, speed: this.speed, diary: this.keeper.changes,
				items: Array.from(this.items.values(), i => this._describe(i)).reverse(),
				libraries: Array.from(this.libraries.values(), i => this._describe(i)).reverse()
			});
		}
		if(parts.length === 4 && parts[2] === 'api' && parts[3] === 'open' && req.method === 'POST') {
			const body = await this.body(req, 16384);
			if(body === null) return this.json(res, 413, { error: 'That is too long to be a link' });
			if(!this.pools.length) return this.json(res, 409, { error: 'First enter your news server in the settings.' });
			this.retry();
			try {
				return this.json(res, 200, this._describe(this.open(body)));
			} catch(e) {
				if(e.code !== 'DMID_LINK') throw e;
				return this.json(res, 400, { error: e.message });
			}
		}
		if(parts.length === 4 && parts[2] === 'api' && parts[3] === 'retry' && req.method === 'POST') {
			this.retry();
			return this.json(res, 200, {});
		}
		if(parts.length === 6 && parts[2] === 'api' && parts[3] === 'try' && req.method === 'POST') {
			const source = this._find(parts[4]), item = this.items.get(parts[4].split('-')[0]);
			if(!source || !item.list || !/^[01](\.\d{1,20})?$/.test(parts[5])) return this._text(res, 404, 'Not found');
			// It is only a try: a problem shows when it is played.
			if(!source.trying) source.trying = this.tryOut(source, source === item ? item.list.original.bitrate : source.version.bitrate, Number(parts[5]))
				.catch(e => this.log(`Trying ${source.name}: ${e.message}`)).finally(() => { source.trying = null; });
			await source.trying;
			return this.json(res, 200, { speed: this.speed });
		}
		return this._text(res, 404, 'Not found');
	}

	// What was watched and which libraries there are. With `look`, asks the other devices' notes too.
	//   GET  diary             { entries, … }
	//   POST diary/look        looks for notes of other devices
	//   POST diary/remove/<id>
	//   POST diary/send/<id>   { from }: to the user's TV, a library or file that is open, or a file of the library `from`
	//   POST diary/arrived/<id>  this is the TV, and it was opened there
	//   POST diary/<id>        { at, duration, over, from, next }: how far somebody has got in an open file.
	//                          from: the library it was picked in, over: whether they have stopped,
	//                          next: what comes after it in the library, if it was watched to the end
	async _diary(req, res, parts) {
		const { keeper } = this, post = req.method === 'POST', { diary } = keeper;
		if(!parts.length && !post) {
			return this.json(res, 200, { changes: keeper.changes, connected: !!diary.link, problem: keeper.problem, entries: diary.list().map(e => ({
				id: e.id, link: e.link, title: e.title, library: e.link.startsWith('magnet:?xt=urn:dmid-library:'), at: e.at || 0, duration: e.duration || 0, done: !!e.done, sent: e.sent || 0, from: e.from, time: e.time,
				picture: `/${this.key}/p/${e.id}`
			})) });
		}
		if(!post || !parts.length) return this._text(res, 404, 'Not found');
		if(parts[0] === 'look') await keeper.look();
		else if(parts[0] === 'remove') keeper.remove(parts[1]);
		else if(parts[0] === 'arrived') {
			keeper.arrived(parts[1]);
			await keeper.flush();
		}
		else if(parts[0] === 'send') {
			let said = null;
			try { said = JSON.parse(await this.body(req, 4096)); } catch(e) { /* not from the page */ }
			const what = said && this._toSend(parts[1], said.from);
			if(!what) return this._text(res, 404, 'Not found');
			try { await keeper.send(what); } catch(e) { return this.json(res, 502, { error: e.message, alone: !!e.alone }); }
			await keeper.flush();
		}
		else {
			const item = this.items.get(parts[0]), body = await this.body(req, 4096);
			let said = null;
			try { said = JSON.parse(body); } catch(e) { /* not from the page */ }
			if(!item || !said) return this._text(res, 404, 'Not found');
			if(item.part) return this.json(res, 200, { changes: keeper.changes }); // it has no link that others could go on with
			const shelf = this.libraries.get(said.from), has = () => shelf.list && shelf.list.files.some(f => f.id === item.id);
			// Of a long list, the part in which this file is may not have been read yet.
			if(shelf && !has() && shelf.lacks !== item.id) try {
				await this.readLibrary(shelf, item.id);
				if(!has()) shelf.lacks = item.id; // it was taken out: do not read all of it again every few seconds
			} catch(e) { this.log(`${shelf.name}: ${e.message}`); }
			const files = (shelf && shelf.list && shelf.list.files) || [];
			const what = id => { const f = files.find(f => f.id === id); return f && { link: f.link, title: f.title, from: shelf.id, cover: f.cover }; };
			const entry = keeper.watched(what(item.id) || { link: item.link, title: diary.get(item.id) ? '' : item.name }, Number(said.at), Number(said.duration), !!said.over);
			const next = entry && entry.done && what(said.next);
			if(next) keeper.upNext(next);
			if(said.over) await keeper.flush(); // whoever stops watching may end the program right away
		}
		return this.json(res, 200, { changes: keeper.changes });
	}
	// What to put into the diary for something that is sent, or null. A small part of an upload has
	// no link that a TV could do anything with.
	_toSend(id, from) {
		const whole = this.libraries.get(id), shelf = this.libraries.get(from), f = shelf && shelf.list && shelf.list.files.find(f => f.id === id), item = this.items.get(id);
		if(whole) return { link: Object.assign({}, whole.link, { dn: whole.name || whole.link.dn }), title: whole.name, cover: whole.list && pictureOf(whole.list) };
		if(f) return { link: f.link, title: f.title, from: shelf.id, cover: f.cover };
		return item && !item.part ? { link: item.link, title: this.keeper.diary.get(id) ? '' : item.name } : null;
	}
	// A picture for something in the diary: its cover, or else one of its still pictures.
	async _portrait(req, res, id) {
		const entry = this.keeper.diary.get(id), gone = new AbortController();
		if(!entry) return this._text(res, 404, 'Not found');
		res.on('close', () => gone.abort());
		const how = { priority: 2, signal: gone.signal, log: this.log };
		let data = null;
		try {
			if(entry.cover) data = await library.readBytes(links.parse(entry.cover), this.pools, how);
			else if(!links.parseEither(entry.link).library) {
				const list = await versions.fetchList(links.parse(entry.link), this.pools, false, gone.signal), s = list && list.stills;
				const n = s && Math.floor((s.at.length - 1) * 0.2);
				if(s) data = await new Reader(s.link, this.pools, { log: this.log }).read(s.at[n], s.at[n + 1], how);
			}
		} catch(e) {
			if(!gone.signal.aborted) this._text(res, 502, `Could not read this picture: ${e.message}`);
			return;
		}
		if(!data || !library.isJpeg(data)) return this._text(res, 404, 'There is no picture of this');
		this._picture(req, res, data);
	}

	async _page(res) {
		const nonce = crypto.randomBytes(16).toString('base64');
		const html = await page.build(nonce, this.opts.extra);
		res.writeHead(200, {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
			'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
				`media-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
		});
		res.end(html);
	}

	// Picture n of the strip.
	async _still(req, res, item, n) {
		const at = item && item.stills && item.list.stills.at;
		if(!at || !/^\d{1,5}$/.test(n) || Number(n) >= at.length - 1) return this._text(res, 404, 'Not found');
		const gone = new AbortController();
		res.on('close', () => gone.abort());
		item.stills.active++;
		let data;
		try {
			// After anything that is needed for playing.
			data = await item.stills.reader.read(at[Number(n)], at[Number(n) + 1], { priority: 2, signal: gone.signal });
		} catch(e) {
			if(!gone.signal.aborted) this._text(res, 502, `Could not read this picture: ${e.message}`);
			return;
		} finally {
			item.stills.active--;
		}
		this._picture(req, res, data);
	}
	_picture(req, res, data) {
		res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=86400' });
		res.end(req.method === 'HEAD' ? undefined : data);
	}

	// Cover of a file in a library, or of the library.
	async _cover(req, res, shelf, id) {
		const link = shelf && shelf.covers.get(id), gone = new AbortController();
		if(!link) return this._text(res, 404, 'Not found');
		res.on('close', () => gone.abort());
		let data;
		try { data = await library.readBytes(link, this.pools, { priority: 2, signal: gone.signal, log: this.log }); } catch(e) {
			if(!gone.signal.aborted) this._text(res, 502, `Could not read this picture: ${e.message}`);
			return;
		}
		if(!library.isJpeg(data)) return this._text(res, 502, 'This cover is not a picture');
		this._picture(req, res, data);
	}

	// Subtitles number n of a file, in the format of the web.
	async _subtitles(req, res, item, n) {
		const s = item && item.list && /^\d{1,2}$/.test(n) && item.list.subtitles[Number(n)], gone = new AbortController();
		if(!s) return this._text(res, 404, 'Not found');
		res.on('close', () => gone.abort());
		let text;
		try { text = (await library.readBytes(s.link, this.pools, { priority: 1, signal: gone.signal, log: this.log })).toString('utf8'); } catch(e) {
			if(!gone.signal.aborted) this._text(res, 502, `Could not read these subtitles: ${e.message}`);
			return;
		}
		if(!isSubtitles(text)) return this._text(res, 502, 'These are no subtitles');
		res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=86400' });
		res.end(req.method === 'HEAD' ? undefined : text);
	}

	// sound: the number of the sound track to be heard. 0: whichever the file begins with
	async _media(req, res, item, sound) {
		const { size } = item;
		const etag = `"${item.reader.sealer.address('etag', item.at, sound).slice(0, 32)}"`;
		const ifRange = req.headers['if-range'];
		const range = ifRange && ifRange !== etag ? null : parseRange(req.headers.range, size);
		const headers = {
			'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': 'private, no-cache',
			'Content-Type': item.type || 'application/octet-stream',
			'Content-Disposition': `${item.type ? 'inline' : 'attachment'}; filename*=UTF-8''` +
				encodeURIComponent(item.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
		};
		if(range === 'unsatisfiable') {
			res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' });
			return res.end();
		}
		if(!range && req.headers['if-none-match'] === etag) {
			res.writeHead(304, headers);
			return res.end();
		}
		const start = range ? range.start : 0, end = range ? range.end : size - 1;
		headers['Content-Length'] = end - start + 1;
		if(range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
		const status = range ? 206 : 200;
		const gone = new AbortController();
		res.on('close', () => gone.abort());
		item.active++;
		let at = start;
		try {
			const changes = sound ? await this._onlySound(item, sound, gone.signal) : [];
			if(!changes) return this._text(res, 404, 'This file has no such sound track');
			if(req.method === 'HEAD') {
				res.writeHead(status, headers);
				return res.end();
			}
			for await(const data of item.reader.stream(item.at + start, item.at + end, { signal: gone.signal, fillLost: true })) {
				// Players read several places at once: only success where it
				// failed before means that the problem is over.
				if(item.problem && item.problem.at >= at && item.problem.at < at + data.length) item.problem = null;
				const out = tracks.patch(data, at, changes);
				at += data.length;
				// Only now, so a failure to fetch anything can still be reported.
				if(!res.headersSent) res.writeHead(status, headers);
				if(!res.write(out)) await once(res, 'drain', { signal: gone.signal });
			}
			res.end();
		} catch(e) {
			if(gone.signal.aborted) return; // the viewer closed the page or jumped elsewhere
			this.log(`${item.name}: ${e.message}`);
			item.problem = { message: e.message, at, time: Date.now() }; // for the page, which cannot see why a stream broke off
			if(!res.headersSent) this._text(res, 502, `Could not read from the news server: ${e.message}`);
			else res.destroy();
		} finally {
			item.active--;
		}
	}
}

module.exports = { StreamServer, parseRange };
