"use strict";

// What lib/dmid expects of Node.js, for the version on TVs of 2021 and 2022: 12.4 lacks it.
// Where it is there, this leaves it alone.

const crypto = require('crypto');
const events = require('events');
const http = require('http');
const zlib = require('zlib');

if(!global.performance) global.performance = require('perf_hooks').performance;
if(!Object.hasOwn) Object.hasOwn = (o, name) => Object.prototype.hasOwnProperty.call(o, name);
if(!Promise.allSettled) Promise.allSettled = all => Promise.all(Array.from(all, p => Promise.resolve(p).then(
	value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }))));

// Of what this device posts itself, which is only its notes: they are small.
if(!zlib.crc32) {
	const table = Int32Array.from({ length: 256 }, (_, n) => {
		for(let bit = 0; bit < 8; bit++) n = n & 1 ? n >>> 1 ^ 0xedb88320 : n >>> 1;
		return n;
	});
	zlib.crc32 = (data, before = 0) => {
		let c = ~before;
		for(const b of data) c = table[(c ^ b) & 255] ^ c >>> 8;
		return ~c >>> 0;
	};
}

// RFC 5869
if(!crypto.hkdfSync) crypto.hkdfSync = (hash, key, salt, info, length) => {
	const hmac = (k, ...data) => data.reduce((h, d) => h.update(d), crypto.createHmac(hash, k)).digest();
	const secret = hmac(salt.length ? salt : Buffer.alloc(crypto.createHash(hash).digest().length), key), out = [];
	let last = Buffer.alloc(0);
	for(let have = 0; have < length; have += last.length) out.push(last = hmac(secret, last, info, Buffer.from([out.length + 1])));
	return Buffer.concat(out).slice(0, length);
};

// 'base64' reads both kinds, but only writes the usual one.
if(!Buffer.isEncoding('base64url')) {
	const { from } = Buffer, { toString } = Buffer.prototype;
	Buffer.from = (what, how, ...more) => from.call(Buffer, what, how === 'base64url' ? 'base64' : how, ...more);
	Buffer.prototype.toString = function(how, ...more) {
		return how === 'base64url' ? toString.call(this, 'base64', ...more).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : toString.call(this, how, ...more);
	};
}

if(!http.Server.prototype.closeAllConnections) {
	const { createServer } = http;
	http.createServer = (...given) => {
		const server = createServer(...given), open = new Set();
		server.on('connection', s => {
			open.add(s);
			s.on('close', () => open.delete(s));
		});
		server.closeAllConnections = () => { for(const s of open) s.destroy(); };
		return server;
	};
}

if(!global.AbortController) {
	class AbortSignal extends events {
		constructor() {
			super();
			this.setMaxListeners(0);
			this.aborted = false;
			this.reason = undefined;
		}
		addEventListener(name, f, opts) { if(opts && opts.once) this.once(name, f); else this.on(name, f); }
		removeEventListener(name, f) { this.removeListener(name, f); }
		throwIfAborted() { if(this.aborted) throw this.reason; }
		static any(signals) {
			const all = new AbortController(), over = signals.find(s => s.aborted);
			if(over) all.abort(over.reason);
			else for(const s of signals) s.once('abort', () => all.abort(s.reason));
			return all.signal;
		}
	}
	global.AbortSignal = AbortSignal;
	global.AbortController = class AbortController {
		constructor() { this.signal = new AbortSignal(); }
		abort(reason) {
			const { signal } = this;
			if(signal.aborted) return;
			signal.aborted = true;
			signal.reason = reason === undefined ? Object.assign(new Error('This operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }) : reason;
			signal.emit('abort');
		}
	};

	// It knows nothing of signals either: whoever waits for a viewer who has left would wait for ever.
	const { once } = events;
	events.once = (emitter, name, opts) => {
		const signal = opts && opts.signal;
		if(!signal) return once(emitter, name);
		return new Promise((resolve, reject) => {
			if(signal.aborted) return reject(signal.reason);
			const over = () => {
				emitter.removeListener(name, come);
				emitter.removeListener('error', broken);
				signal.removeEventListener('abort', stopped);
			};
			const come = (...what) => { over(); resolve(what); };
			const broken = e => { over(); reject(e); };
			const stopped = () => { over(); reject(signal.reason); };
			emitter.on(name, come);
			emitter.on('error', broken);
			signal.addEventListener('abort', stopped);
		});
	};
}
