"use strict";

// Reading an upload: fetch, check, repair and cache chunks, with read-ahead
// for playback.

const { Layout } = require('./layout');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const article = require('./article');
const parity = require('./parity');
const { NntpError } = require('./nntp');

class LostDataError extends Error {
	// line, column: where it is in the table, see Layout. missing, repairs: how many
	// articles that line has lost, and how many of its repair articles are left
	constructor(layout, line, column, missing, repairs) {
		const row = line - layout.groups, where = row < 0 ? `group ${line + 1}` : `extra row ${row + 1}`;
		super(`${row < 0 ? `Part ${layout.groupFirst(line) + column + 1}` : `Article ${column + 1} of ${where}`} cannot be recovered: ${missing} articles of ${where} are missing and only ${repairs} repair article(s) are left`);
		this.name = 'LostDataError';
		if(row < 0) this.chunk = layout.groupFirst(line) + column;
	}
}

// An article could not be fetched, which does not mean that it is gone.
class UnavailableError extends Error {
	// repairable: some server did answer, so fetching repair data makes sense
	constructor(cause, repairable) {
		super(cause.message);
		this.name = 'UnavailableError';
		this.kind = cause.kind;
		this.cause = cause;
		this.repairable = repairable;
	}
}

// How long to believe that an article does not exist. Articles do appear
// later: a provider may still be receiving them, or someone re-posts them.
const GONE_MS = 60000;

// Shares one running operation between callers that want the same thing, and
// cancels it once none of them does.
class Shared {
	constructor() { this.running = new Map(); }

	run(key, signal, start) {
		if(signal && signal.aborted) return Promise.reject(signal.reason);
		let e = this.running.get(key);
		if(!e) {
			const ctl = new AbortController();
			e = { ctl, waiters: 0 };
			this.running.set(key, e);
			const drop = () => { if(this.running.get(key) === e) this.running.delete(key); };
			e.promise = start(ctl.signal).finally(drop);
			e.promise.catch(() => {});
			e.drop = drop;
		}
		e.waiters++;
		if(!signal) return e.promise; // counts as a waiter that never leaves
		return new Promise((resolve, reject) => {
			const onabort = () => {
				if(--e.waiters === 0) {
					e.drop(); // so that a new caller starts afresh
					e.ctl.abort();
				}
				reject(signal.reason);
			};
			signal.addEventListener('abort', onabort, { once: true });
			e.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onabort));
		});
	}
}

class Cache {
	// needed(key): whether something is going to ask for that again. All else goes first.
	constructor(limit, needed) {
		this.limit = limit;
		this.needed = needed;
		this.size = 0;
		this.map = new Map();
	}
	clear() {
		this.map.clear();
		this.size = 0;
	}
	peek(key) { return this.map.get(key); }
	get(key) {
		const v = this.map.get(key);
		if(v) { // move to the recently used end
			this.map.delete(key);
			this.map.set(key, v);
		}
		return v;
	}
	set(key, v) {
		if(this.map.has(key)) return;
		this.map.set(key, v);
		this.size += v.length;
		for(const spare of [k => !this.needed(k), k => k !== key]) for(const [k, old] of this.map) {
			if(this.size <= this.limit) return;
			if(!spare(k)) continue;
			this.map.delete(k);
			this.size -= old.length;
		}
	}
}

class Reader {
	// pools: news servers to try, in order of preference.
	constructor(link, pools, opts) {
		opts = opts || {};
		this.link = link;
		this.layout = new Layout(link);
		this.sealer = new Sealer(link);
		this.pools = pools;
		const conns = pools.reduce((n, p) => Math.max(n, p.max), 1);
		this.ahead = opts.ahead || Math.max(8, Math.min(conns * 2, Math.ceil(64 * 1024 * 1024 / link.cs)));
		// A repair fetches a whole group ahead of when most of it is played, and several can
		// run at once. The cache holds all groups that reading ahead can touch, so that nothing
		// is downloaded twice. opts.cacheBytes can only make it larger.
		const groups = Math.ceil(this.ahead / link.gs) + 1;
		this.cache = new Cache(Math.max(opts.cacheBytes || 0, link.cs * groups * (link.gs + Math.min(link.gs, link.gp))), key => this._needed(key));
		this.reading = new Set(); // { from, to }: the lines in reach of each stream
		this.gone = new Map(); // "d12" -> when no server had a good copy of it
		this.fetching = new Shared();
		this.repairing = new Shared();
		this.stats = { fetched: 0, bytes: 0, missing: 0, corrupt: 0, repaired: 0 };
		this.lostChunks = new Set();
		this.repairedChunks = new Set(); // so that repairing one again does not count again
		this.log = opts.log || (() => {});
	}

	// Forgets everything that was fetched or learned, to free memory.
	reset() {
		this.cache.clear();
		this.gone.clear();
		this.lostChunks.clear();
		this.repairedChunks.clear();
		this.stats.repaired = 0;
	}

	_attempt(pool, type, index, attempt, opts) {
		return article.fetch(pool, this.sealer, type, index, attempt, Object.assign({ expectedLength: this.layout.articleLength(type, index), ondamaged: () => {
			this.stats.corrupt++;
			this.log(`Article ${type}${index} from ${pool.server.host} is damaged`);
		} }, opts));
	}

	// Content of one article, or null if no server has a good copy. Rejects
	// with UnavailableError if that is not certain.
	article(type, index, priority, signal) {
		// Without a server nothing is known to be missing.
		if(!this.pools.length) return Promise.reject(new UnavailableError(new NntpError('settings', 'No news server is set up'), false));
		const key = type + index;
		if(Date.now() - this.gone.get(key) < GONE_MS) return Promise.resolve(null);
		const hit = this.cache.get(key);
		if(hit) return Promise.resolve(hit);
		return this.fetching.run(key, signal, async sig => {
			let error = null, answered = false;
			for(const pool of this.pools) {
				try {
					let plain = await this._attempt(pool, type, index, 0, { priority, signal: sig });
					answered = true; // so if looking for re-posts fails, repair can still help
					if(!plain) {
						// Look for re-posts under the other attempt numbers all
						// at once: one round trip instead of four.
						const later = [];
						for(let a = 1; a < MAX_ATTEMPTS; a++)
							later.push(this._attempt(pool, type, index, a, { priority, signal: sig }));
						const got = await Promise.allSettled(later);
						const good = got.find(r => r.status === 'fulfilled' && r.value);
						const bad = got.find(r => r.status === 'rejected');
						if(good) plain = good.value;
						else if(bad) throw bad.reason;
					}
					if(plain) {
						this.stats.fetched++;
						this.stats.bytes += plain.length;
						this.cache.set(key, plain);
						this.gone.delete(key);
						return plain;
					}
				} catch(e) {
					if(sig.aborted) throw e;
					// 'protocol': the server is there, but will not hand over
					// this article.
					if(e.kind === 'protocol') answered = true;
					error = e;
				}
			}
			if(error) throw new UnavailableError(error, answered);
			if(!this.gone.has(key)) this.stats.missing++;
			this.gone.set(key, Date.now());
			return null;
		});
	}

	// Content of data chunk i, repaired if necessary.
	chunk(i, opts) {
		return this.cell(this.layout.groupOf(i), i % this.layout.groupData, opts);
	}
	// The bytes from `from` up to `to`, for small parts of a file.
	async read(from, to, opts) {
		const { cs } = this.link, numbers = [];
		for(let i = Math.floor(from / cs); i * cs < to; i++) numbers.push(i);
		const parts = await Promise.all(numbers.map(i => this.chunk(i, opts)));
		return Buffer.concat(parts.map((data, n) => data.subarray(Math.max(0, from - numbers[n] * cs), Math.min(data.length, to - numbers[n] * cs))));
	}

	// Like chunk, for a chunk of any line: of a group, or of an extra row if this.layout
	// has them. See Layout.
	async cell(line, column, opts) {
		opts = opts || {};
		const priority = opts.priority === undefined ? 1 : opts.priority, [type, index] = this.layout.articleAt(line, column);
		const fixed = this.cache.get(type + index);
		if(fixed) return fixed;
		try {
			const plain = await this.article(type, index, priority, opts.signal);
			if(plain) return plain;
		} catch(e) {
			if(!e.repairable) throw e;
		}
		const found = await this.repairing.run(line, opts.signal, sig => this._repair(line, priority, sig));
		const out = found.chunks.get(column);
		if(out) return out;
		if(found.error) throw found.error;
		throw new LostDataError(this.layout, line, column, found.missing, found.repairs);
	}

	// Gets the chunks of a line, rebuilding those that cannot be fetched.
	// Resolves to { chunks: Map column -> content, missing, repairs, error }.
	// If too much is gone, chunks lacks some; error is then set if a server
	// problem had a part in that, so it is not certain that they are lost.
	async _repair(line, priority, signal) {
		const l = this.layout, k = l.groupCount(line), block = l.blockLength(line), gp = this.link.gp;
		this.log(line < l.groups ? `Repairing group ${line + 1} of ${l.groups}` : `Repairing extra row ${line - l.groups + 1}`);

		let error = null;
		const tryArticle = column => this.article(...l.articleAt(line, column), priority, signal).catch(e => {
			if(signal.aborted) throw e;
			error = e;
			return null;
		});
		const repairs = new Map();
		let nextRepair = 0;
		const fetchRepair = async () => {
			while(nextRepair < gp) {
				const r = nextRepair++;
				const plain = await tryArticle(l.groupData + r);
				if(plain) return repairs.set(r, plain);
			}
		};
		// At least one is certainly needed, so ask for it straight away.
		const early = fetchRepair();
		early.catch(() => {});
		// That a group is repaired is no reason to keep it longer: most of it has been read.
		const blocks = await Promise.all(Array.from({ length: k }, (_, j) =>
			this.cache.peek(l.articleAt(line, j).join('')) || tryArticle(j))); // may have just been repaired
		const missing = blocks.reduce((n, b) => n + (b ? 0 : 1), 0);
		const more = [early];
		for(let n = 1; n < missing; n++) more.push(fetchRepair());
		await Promise.all(more);

		const chunks = new Map();
		blocks.forEach((b, j) => { if(b) chunks.set(j, b); });
		const result = { chunks, missing, repairs: repairs.size, error };
		if(!missing || repairs.size < missing) return result;
		for(const [j, buf] of await parity.rebuild(blocks, repairs, this.link.gs, block, signal)) {
			const [type, index] = l.articleAt(line, j), plain = buf.subarray(0, l.articleLength(type, index));
			this.cache.set(type + index, plain);
			chunks.set(j, plain);
			if(type === 'd') this.wasRepaired(index);
		}
		return result;
	}
	// Whether an article belongs to a line that is being read or repaired. When it was used
	// last does not tell: a repair needs what was read long ago.
	_needed(key) {
		const [line] = this.layout.placeOf(key[0], Number(key.slice(1)));
		if(this.repairing.running.has(line)) return true;
		for(const { from, to } of this.reading) if(line >= from && line <= to) return true;
		return false;
	}
	// Counts a chunk of the file that had to be calculated, each only once.
	wasRepaired(chunk) {
		this.repairedChunks.add(chunk);
		this.stats.repaired = this.repairedChunks.size;
	}
	// Someone has posted this article again.
	isBack(type, index) {
		this.gone.delete(type + index);
	}

	// Yields the bytes start..end (inclusive) in order, reading ahead.
	// opts.priority: 0 (watching, the default) or more, if others should go first.
	// With opts.fillLost, unrecoverable parts come out as zeros, so a player
	// can skip over the damage instead of stopping.
	async *stream(start, end, opts) {
		opts = opts || {};
		const cs = this.layout.chunkSize;
		const last = Math.floor(end / cs), first = opts.priority || 0;
		const ctl = new AbortController();
		const signal = opts.signal ? AbortSignal.any([opts.signal, ctl.signal]) : ctl.signal;
		const window = new Map(), reach = { from: 0, to: -1 };
		this.reading.add(reach);
		try {
			// Start narrow and widen: on a slow connection everything requested
			// at once shares the line, and the first part would arrive last.
			let ahead = Math.min(1, this.ahead);
			for(let i = Math.floor(start / cs); i <= last; i++, ahead = Math.min(this.ahead, ahead * 2 + 1)) {
				reach.from = this.layout.groupOf(i);
				reach.to = this.layout.groupOf(Math.min(last, i + ahead));
				for(let j = i; j <= Math.min(last, i + ahead); j++) {
					if(window.has(j)) continue;
					const p = this.chunk(j, { priority: first + (j === i ? 0 : 1), signal });
					p.catch(() => {}); // reported when its turn comes
					window.set(j, p);
				}
				let data;
				try {
					data = await window.get(i);
					this.lostChunks.delete(i);
				} catch(e) {
					if(!(e instanceof LostDataError) || !opts.fillLost) throw e;
					if(!this.lostChunks.has(i)) {
						this.lostChunks.add(i);
						this.log(e.message);
					}
					data = Buffer.alloc(this.layout.chunkLength(i));
				}
				window.delete(i);
				const from = Math.max(0, start - i * cs), to = Math.min(data.length, end - i * cs + 1);
				yield data.subarray(from, to);
			}
		} finally {
			ctl.abort(); // stop reading ahead
			this.reading.delete(reach);
		}
	}
}

module.exports = { Reader, LostDataError, UnavailableError };
