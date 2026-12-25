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

class StreamServer {
	// pools: news servers to read from. The list may change later.
	// opts: log, key, quality, cacheBytes (at most, but see Reader for the least), ahead, extra (see page.js),
	//       onopen(item) when a link is opened
	//       anywhere: pages from elsewhere that know the key can use it as well, for an
	//         app that brings its own page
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
			for(const [key, old] of this.items) {
				// Do not let videos that are no longer being watched hold memory.
				const all = [old, ...old.versions, ...(old.stills ? [old.stills] : [])];
				for(const i of all) if(!i.active) i.reader.reset();
				if(this.items.size >= MAX_OPEN && !all.some(i => i.active)) this.items.delete(key);
			}
			item = Object.assign(this._source(id, link, CACHE), { list: null, versions: [], stills: null, looking: null, lookAgain: 0, unknown: null });
			this.lookup(item).catch(() => {}); // tried again when the page asks
		}
		this._last(this.items, item);
		// The same upload can be shared under another name: show the latest.
		item.name = links.safeName(link);
		item.type = media.contentType(item.name);
		if(this.opts.onopen) this.opts.onopen(item);
		return item;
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

	// The current list of a library. Rejects if it cannot be had.
	async readLibrary(shelf) {
		if(shelf.list && Date.now() - shelf.looked < LOOK_AGAIN) return shelf.list;
		if(!shelf.looking) shelf.looking = library.fetchLibrary(shelf.link, this.pools, { known: shelf.list, log: this.log }).then(list => {
			shelf.looked = Date.now();
			shelf.list = list;
			shelf.name = list.title;
			shelf.covers = new Map([list, ...list.files].filter(f => f.cover).map(f => [links.id(f.cover), f.cover]));
			return list;
		}).finally(() => { shelf.looking = null; });
		try { return await shelf.looking; } catch(e) {
			if(!shelf.list) throw e;
			this.log(`Could not look for changes to the library: ${e.message}`);
			return shelf.list;
		}
	}

	_coverPath(shelf, link) {
		return `/${this.key}/c/${shelf.id}/${links.id(link)}`;
	}
	_describeLibrary(shelf) {
		const { list } = shelf, cover = l => l ? this._coverPath(shelf, l) : null;
		return {
			id: shelf.id, title: list.title, link: links.formatLibrary(Object.assign({}, shelf.link, { dn: list.title })), updated: list.updated, hash: list.head.hash, cover: cover(list.cover), details: list.details,
			files: list.files.map(f => ({ id: f.id, title: f.title, name: links.safeName(f.link), size: f.link.xl, duration: f.duration,
				link: links.format(f.link), cover: cover(f.cover), details: f.details }))
		};
	}

	_source(id, link, cacheBytes) {
		return { id, link, active: 0, problem: null,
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
			const { list } = item, picture = list && (list.cover || (list.files.find(f => f.cover) || {}).cover);
			return { id: item.id, name: item.name, library: true, files: list ? list.files.length : 0, cover: picture ? this._coverPath(item, picture) : null };
		}
		const problem = s => s.problem && Date.now() - s.problem.time < 60000 ? s.problem.message : null;
		const stats = { lost: 0 };
		for(const s of [item, ...item.versions]) {
			stats.lost += s.reader.lostChunks.size;
			for(const k in s.reader.stats) stats[k] = (stats[k] || 0) + s.reader.stats[k];
		}
		const { list } = item;
		return {
			id: item.id, name: item.name, size: item.link.xl, type: item.type,
			path: this.mediaPath(item), problem: problem(item), stats,
			lostParts: Array.from(item.reader.lostChunks, i => i * item.link.cs).sort((a, b) => a - b),
			looking: !!item.looking,
			known: item.lookAgain === Infinity, unknown: item.unknown, // which versions there are, or why that is not known yet
			bitrate: list ? list.original.bitrate : 0,
			label: list && list.original.height ? versions.label(list.original) : '',
			width: list ? list.original.width : 0, height: list ? list.original.height : 0, // 0: not known
			versions: item.versions.map(s => ({
				id: s.id, name: s.name, size: s.link.xl, type: s.type, path: this.mediaPath(s), problem: problem(s),
				bitrate: s.version.bitrate, label: versions.label(s.version), width: s.version.width, height: s.version.height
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
	// What was sent with a request, as text, or null if that is more than `most` bytes.
	async body(req, most) {
		const parts = [];
		let size = 0;
		for await(const part of req) {
			size += part.length;
			if(size > most) return null;
			parts.push(part);
		}
		return Buffer.concat(parts).toString('utf8');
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
			const item = this._find(parts[3]);
			if(!item) return this._text(res, 404, 'This link is not open any more. Open it again');
			if(!read) return this._text(res, 405, 'Method not allowed');
			return this._media(req, res, item);
		}
		if(parts[2] === 's' && parts.length === 5 && read) return this._still(req, res, this.items.get(parts[3]), parts[4]);
		if(parts[2] === 'c' && parts.length === 5 && read) return this._cover(req, res, this.libraries.get(parts[3]), parts[4]);
		if(parts.length === 5 && parts[2] === 'api' && parts[3] === 'library' && read) {
			const shelf = this.libraries.get(parts[4]);
			if(!shelf) return this.json(res, 404, { error: 'This library is not open any more. Open its link again.' });
			try { await this.readLibrary(shelf); } catch(e) {
				this.log(`${shelf.name}: ${e.message}`);
				return this.json(res, 502, { error: e.code === 'DMID_LIBRARY' ? e.message : `Could not read from the news server: ${e.message}` });
			}
			return this.json(res, 200, this._describeLibrary(shelf));
		}
		if(parts.length === 4 && parts[2] === 'api' && parts[3] === 'state' && read) {
			for(const i of this.items.values()) this.lookup(i).catch(() => {});
			// Once, for its picture and the number of files.
			for(const l of this.libraries.values()) if(!l.list && !l.looking && !(l.tryAgain > Date.now())) {
				l.tryAgain = Date.now() + 30000;
				this.readLibrary(l).catch(() => {});
			}
			return this.json(res, 200, {
				quality: this.quality, speed: this.speed,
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
		const start = at[Number(n)], end = at[Number(n) + 1] - 1;
		const gone = new AbortController(), { cs } = item.stills.link, parts = [];
		res.on('close', () => gone.abort());
		item.stills.active++;
		try {
			for(let i = Math.floor(start / cs); i <= Math.floor(end / cs); i++) {
				// After anything that is needed for playing.
				const data = await item.stills.reader.chunk(i, { priority: 2, signal: gone.signal });
				parts.push(data.subarray(Math.max(0, start - i * cs), Math.max(0, end - i * cs + 1)));
			}
		} catch(e) {
			if(!gone.signal.aborted) this._text(res, 502, `Could not read this picture: ${e.message}`);
			return;
		} finally {
			item.stills.active--;
		}
		this._picture(req, res, Buffer.concat(parts));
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

	async _media(req, res, item) {
		const size = item.link.xl;
		const etag = `"${item.reader.sealer.address('etag', 0, 0).slice(0, 32)}"`;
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
		if(req.method === 'HEAD') {
			res.writeHead(status, headers);
			return res.end();
		}

		const gone = new AbortController();
		res.on('close', () => gone.abort());
		item.active++;
		let at = start;
		try {
			for await(const data of item.reader.stream(start, end, { signal: gone.signal, fillLost: true })) {
				// Players read several places at once: only success where it
				// failed before means that the problem is over.
				if(item.problem && item.problem.at >= at && item.problem.at < at + data.length) item.problem = null;
				at += data.length;
				// Only now, so a failure to fetch anything can still be reported.
				if(!res.headersSent) res.writeHead(status, headers);
				if(!res.write(data)) await once(res, 'drain', { signal: gone.signal });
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
