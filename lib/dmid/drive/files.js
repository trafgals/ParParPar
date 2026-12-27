"use strict";

// Reads from many files at once, for a drive. Programs just ask for bytes from somewhere in a file, and
// nobody says when a file is opened or whether all of it is wanted. So this watches: who reads one part
// after the other gets more and more read ahead, and whoever only looks at the start of a file, like a
// file manager does with each of them, does not cause more than that.

const { Reader } = require('../reader');

const CACHE = 384 << 20;  // of all files together, bytes
const AHEAD = 48 << 20;   // in one file, bytes
const FORGET = 60000;     // files that nobody has read from for this long, ms
const PLACES = 4;         // in a file that are followed at the same time: a player also looks at the end of a film

class Place {
	constructor(file, chunk) {
		this.file = file;
		this.at = chunk;
		this.ahead = 0;
		this.asked = chunk;
		this.used = 0;
		this.ctl = new AbortController();
		this.reach = { from: 0, to: -1 }; // see Reader._needed
		file.reader.reading.add(this.reach);
	}
	// Whether a chunk is where a program would go on. Several requests are on their way at a time, in any order.
	fits(chunk) { return chunk >= this.at - 8 && chunk <= Math.max(this.at + 1, this.asked + 1); }
	move(chunk) {
		if(chunk <= this.at) return;
		const { reader } = this.file, last = reader.layout.chunks - 1;
		this.at = chunk;
		this.ahead = Math.min(reader.ahead, this.ahead * 2 + 1);
		const to = Math.min(last, chunk + this.ahead);
		this.reach.from = reader.layout.groupOf(chunk);
		this.reach.to = reader.layout.groupOf(to);
		for(let i = Math.max(this.asked, chunk) + 1; i <= to; i++) reader.chunk(i, { priority: 1, signal: this.ctl.signal }).catch(() => {}); // whoever needs it gets to know
		this.asked = Math.max(this.asked, to);
	}
	close() {
		this.ctl.abort();
		this.file.reader.reading.delete(this.reach);
	}
}

class Files {
	// opts: cacheBytes, log
	constructor(pools, opts) {
		opts = opts || {};
		this.pools = pools;
		this.limit = opts.cacheBytes || CACHE;
		this.log = opts.log || (() => {});
		this.open = new Map(); // key -> file, the one that was used last at the end
		this.timer = null;
		this.clock = 0;
	}

	_file(key, link) {
		let file = this.open.get(key);
		if(file) this.open.delete(key);
		else {
			const conns = this.pools.reduce((n, p) => Math.max(n, p.max), 1);
			file = { key, reader: new Reader(link, this.pools, { log: this.log, ahead: Math.max(2, Math.min(conns * 2, Math.ceil(AHEAD / link.cs))) }), places: [], active: 0, used: 0 };
		}
		this.open.set(key, file);
		file.used = Date.now();
		return file;
	}
	_drop(file) {
		for(const p of file.places) p.close();
		file.places = [];
		this.open.delete(file.key);
	}
	// Forgets what was not used for the longest time, if it is too much or too old.
	_tidy() {
		let size = 0;
		for(const f of this.open.values()) size += f.reader.cache.size;
		const old = Date.now() - FORGET;
		for(const f of [...this.open.values()]) {
			if(size <= this.limit && f.used > old) break;
			if(f.active) continue;
			size -= f.reader.cache.size;
			this._drop(f);
		}
		if(!this.open.size || this.timer) return;
		this.timer = setTimeout(() => { this.timer = null; this._tidy(); }, FORGET / 2);
		this.timer.unref();
	}

	async read(key, link, offset, length, signal) {
		const file = this._file(key, link), { reader } = file, first = Math.floor(offset / link.cs), last = Math.floor((offset + length - 1) / link.cs);
		file.active++;
		try {
			let place = file.places.find(p => p.fits(first));
			if(!place) {
				place = new Place(file, first);
				file.places.push(place);
				place.used = ++this.clock; // or the new one would be the one to go
				if(file.places.length > PLACES) file.places.sort((a, b) => a.used - b.used).shift().close();
			}
			place.used = ++this.clock;
			const data = reader.read(offset, offset + length, { priority: 0, signal });
			place.move(last);
			return await data;
		} finally {
			file.active--;
			this._tidy();
		}
	}
	close() {
		clearTimeout(this.timer);
		this.timer = null;
		for(const f of [...this.open.values()]) this._drop(f);
	}
}

module.exports = { Files };
