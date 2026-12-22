"use strict";

// Local web server: a page to paste links into, and a URL per link that any
// browser or video player can seek in.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { once } = require('events');
const links = require('./link');
const media = require('./media');
const { Reader } = require('./reader');

const PAGE = path.join(__dirname, 'player.html');
const MAX_OPEN = 16;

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
	// pools: news servers to read from
	constructor(pools, opts) {
		opts = opts || {};
		this.pools = pools;
		this.opts = opts;
		this.log = opts.log || (() => {});
		// Every URL starts with this secret. Web pages the user visits can
		// send requests to local servers, but they cannot guess this.
		this.key = opts.key || crypto.randomBytes(16).toString('base64url');
		this.items = new Map();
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
		const link = links.parse(text);
		const id = crypto.createHash('sha256').update(links.format(Object.assign({}, link, { dn: '' })))
			.digest('hex').slice(0, 16);
		let item = this.items.get(id);
		if(!item) {
			for(const [key, old] of this.items) {
				// Do not let videos that are no longer being watched hold memory.
				if(!old.active) old.reader.reset();
				if(this.items.size >= MAX_OPEN && !old.active) this.items.delete(key);
			}
			item = {
				id, link, active: 0, problem: null,
				reader: new Reader(link, this.pools, { cacheBytes: this.opts.cacheBytes, ahead: this.opts.ahead, log: this.log })
			};
			this.items.set(id, item);
		}
		// The same upload can be shared under another name: show the latest.
		item.name = links.safeName(link);
		item.type = media.contentType(item.name);
		return item;
	}

	_describe(item) {
		return {
			id: item.id, name: item.name, size: item.link.xl, type: item.type,
			path: this.mediaPath(item), problem: item.problem && Date.now() - item.problem.time < 60000 ? item.problem.message : null,
			stats: Object.assign({ lost: item.reader.lostChunks.size }, item.reader.stats),
			lostParts: Array.from(item.reader.lostChunks, i => i * item.link.cs).sort((a, b) => a - b)
		};
	}

	_headers(res) {
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Referrer-Policy', 'no-referrer');
		res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
	}
	_text(res, status, text) {
		res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
		res.end(text + '\n');
	}
	_json(res, status, value) {
		res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
		res.end(JSON.stringify(value));
	}

	async _handle(req, res) {
		this._headers(res);
		const parts = req.url.split('?')[0].split('/');
		const given = Buffer.from(parts[1] || ''), key = Buffer.from(this.key);
		if(given.length !== key.length || !crypto.timingSafeEqual(given, key))
			return this._text(res, 404, 'Not found. Use the full address printed by dmid');
		const read = req.method === 'GET' || req.method === 'HEAD';

		if(parts.length === 3 && parts[2] === '' && read) return this._page(res);
		if(parts[2] === 'v' && parts.length === 5) {
			const item = this.items.get(parts[3]);
			if(!item) return this._text(res, 404, 'This link is not open any more. Open it again');
			if(!read) return this._text(res, 405, 'Method not allowed');
			return this._media(req, res, item);
		}
		if(parts.length === 4 && parts[2] === 'api' && parts[3] === 'state' && read)
			return this._json(res, 200, { items: Array.from(this.items.values(), i => this._describe(i)) });
		if(parts.length === 4 && parts[2] === 'api' && parts[3] === 'open' && req.method === 'POST') {
			let body = '';
			for await(const c of req) {
				body += c;
				if(body.length > 16384) return this._json(res, 413, { error: 'That is too long to be a link' });
			}
			try {
				return this._json(res, 200, this._describe(this.open(body)));
			} catch(e) {
				if(e.code !== 'DMID_LINK') throw e;
				return this._json(res, 400, { error: e.message });
			}
		}
		return this._text(res, 404, 'Not found');
	}

	async _page(res) {
		const nonce = crypto.randomBytes(16).toString('base64');
		const html = (await fs.promises.readFile(PAGE, 'utf8')).replaceAll('__NONCE__', nonce);
		res.writeHead(200, {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
			'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
				`media-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
		});
		res.end(html);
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
