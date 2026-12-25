"use strict";

// NNTP client (RFC 3977, RFC 4643 for login) with a connection pool.
// Only what DMID needs: BODY, STAT and POST by Message-ID.

const net = require('net');
const tls = require('tls');

const TERMINATOR = Buffer.from('\r\n.\r\n');
const MAX_LINE = 4096;
// 430 and 423 are "no such article"; 451 is used for articles that were removed.
const MISSING = new Set([420, 423, 430, 451]);

// Mistakes that are easily made when a login is pasted, and hard to see. Must not
// give away anything else about the login, because logs can be public.
function loginMistake({ user, pass }) {
	if(!pass) return 'There is no password';
	for(const [what, value] of [['user name', user], ['password', pass]]) {
		if(value !== value.trim() || /[\u200b-\u200f\u2060\ufeff]/.test(value)) return `The ${what} has a stray space or invisible character, perhaps from pasting`;
		if(/^(["'`]).*\1$/.test(value)) return `The ${what} has quotes around it, which are sent as part of it`;
		const setting = /^DMID_(USER|PASS)=/.exec(value);
		if(setting) return `The ${what} starts with "${setting[0]}", which is sent as part of it`;
	}
	if(user.includes('@')) return 'The user name is an email address. Many providers use another one for the news server';
	return '';
}

// What went wrong with a connection, in words that help. The system's own say little to
// most people, and there are none if a server has several addresses.
function explain({ host, port }, e, worked) {
	const code = e.code || '';
	if(worked) return `The connection to ${host} broke off (${code || e.message})`;
	if(code === 'ENOTFOUND') return `Cannot find ${host}. Check its name and the internet connection (${code})`;
	// Nobody could be asked for it. That says nothing about the name.
	if(code === 'EAI_AGAIN') return `Cannot look up ${host} at the moment. Check the internet connection (${code})`;
	if(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ETIMEDOUT'].includes(code)) return `Cannot reach ${host}. Check the port and the internet connection (${code})`;
	if(code === 'EPROTO' || code.startsWith('ERR_SSL_')) return `No encrypted connection to ${host} is possible on port ${port}. Check the port (${code})`;
	if(['ECONNRESET', 'EPIPE'].includes(code)) return `The connection to ${host} broke off (${code})`;
	return `${host}: ${e.message || code}`;
}

class NntpError extends Error {
	// kind: auth, denied (permanent); limit, network, protocol (worth retrying);
	// aborted, closed (the caller gave up)
	constructor(kind, message, extra) {
		super(message);
		this.name = 'NntpError';
		this.kind = kind;
		Object.assign(this, extra);
	}
	get permanent() {
		return this.kind === 'auth' || this.kind === 'denied';
	}
}

// Certificates of its own are only read once for each server: for a long list of them,
// that takes a while.
const contexts = new WeakMap();
function trust(server) {
	if(!contexts.has(server)) contexts.set(server, tls.createSecureContext({ ca: server.ca }));
	return contexts.get(server);
}

class Connection {
	constructor(server, opts) {
		this.server = server;
		this.maxBody = opts.maxBody;
		this.meter = opts.meter;
		this.timeout = opts.timeout;
		this.pending = [];   // replies we are waiting for, in order
		this.jobs = 0;       // pool jobs running here
		this.bodies = 0;     // how many of them receive an article
		this.posting = false;
		this.closed = false;
		this.worked = false; // whether it was ever established, and encrypted if it should be
		this.onclose = null;
		this.buf = Buffer.allocUnsafe(65536);
		this.start = 0;      // first unparsed byte
		this.end = 0;        // end of received data
		this.scan = 0;       // where to continue looking for the end of a body
		this.reply = null;   // status of the multi-line reply being received
		this.bytesIn = 0;
	}

	async open() {
		const s = this.server;
		const greeting = new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
		const options = { host: s.host, port: s.port };
		if(s.tls) {
			if(!net.isIP(s.host)) options.servername = s.host;
			if(s.ca) options.secureContext = trust(s);
			this.socket = tls.connect(options);
		} else {
			this.socket = net.connect(options);
		}
		this.socket.setNoDelay(true);
		this.socket.setTimeout(this.timeout);
		this.socket.on(s.tls ? 'secureConnect' : 'connect', () => { this.worked = true; });
		this.socket.on('data', d => this._data(d));
		this.socket.on('error', e => this.destroy(new NntpError('network', explain(s, e, this.worked), { cause: e })));
		this.socket.on('close', () => this.destroy(new NntpError('network', `${s.host} closed the connection`)));
		this.socket.on('timeout', () => {
			if(this.pending.length) this.destroy(new NntpError('network', `${s.host} did not answer within ${this.timeout / 1000} seconds`));
			else this.quit();
		});

		const hello = await greeting;
		if(hello.code !== 200 && hello.code !== 201) throw this._refused(hello, 'refused the connection');
		if(s.user) {
			let r = await this._send(`AUTHINFO USER ${s.user}`);
			if(r.code === 381) r = await this._send(`AUTHINFO PASS ${s.pass || ''}`);
			if(r.code !== 281) {
				const e = this._refused(r, 'rejected the login', 'auth'), mistake = e.kind === 'auth' && loginMistake(s);
				if(mistake) e.message += `. ${mistake}`;
				throw e;
			}
		}
		return this;
	}

	_refused(reply, what, kind) {
		const text = `${this.server.host} ${what}: ${reply.line}`;
		// Providers report a full connection quota with various codes, some of
		// them the same as for a wrong password, so go by the wording.
		const limit = /too many|limit|exceed|max(imum)?\b.*conn|connections/i.test(reply.line);
		if(limit || reply.code === 400) return new NntpError('limit', text, { code: reply.code });
		return new NntpError(kind || 'denied', text, { code: reply.code });
	}

	_send(line, multi, use) {
		return new Promise((resolve, reject) => {
			if(this.closed) return reject(new NntpError('network', `${this.server.host}: connection is closed`));
			this.pending.push({ resolve, reject, multi, use });
			this.socket.write(line + '\r\n', 'utf8');
		});
	}

	_data(chunk) {
		if(this.closed) return;
		this.bytesIn += chunk.length;
		if(this.meter) this.meter.add(chunk.length);
		if(this.end + chunk.length > this.buf.length) {
			const used = this.end - this.start;
			const target = used + chunk.length > this.buf.length
				? Buffer.allocUnsafe(Math.max(this.buf.length * 2, used + chunk.length)) : this.buf;
			this.buf.copy(target, 0, this.start, this.end);
			this.buf = target;
			this.scan -= this.start;
			this.start = 0;
			this.end = used;
		}
		chunk.copy(this.buf, this.end);
		this.end += chunk.length;
		while(!this.closed && this._parse());
	}

	// Handles one complete reply; returns false if more data is needed.
	_parse() {
		if(!this.reply) {
			if(this.start === this.end) return false;
			const window = this.buf.subarray(this.start, this.end);
			const lf = window.indexOf(10);
			if((lf < 0 ? window.length : lf) > MAX_LINE) {
				this.destroy(new NntpError('protocol', `${this.server.host} sent an overlong reply`));
				return false;
			}
			if(lf < 0) return false;
			const line = window.toString('utf8', 0, lf).trimEnd();
			this.start += lf + 1;
			const m = /^([1-5][0-9][0-9])(?: |$)/.exec(line);
			if(!m) {
				this.destroy(new NntpError('protocol', `${this.server.host} sent something that is not NNTP`));
				return false;
			}
			const reply = { code: Number(m[1]), line };
			const p = this.pending[0];
			if(!p) {
				// Servers announce an idle disconnect this way.
				this.destroy(new NntpError('network', `${this.server.host}: ${line}`));
				return false;
			}
			if(p.multi !== reply.code) {
				this.pending.shift().resolve(reply);
				return true;
			}
			this.reply = reply;
			this.scan = this.start;
		}

		const window = this.buf.subarray(this.start, this.end);
		let length = -1, skip = 0;
		if(window.length >= 3 && window[0] === 46 && window[1] === 13 && window[2] === 10) {
			length = 0; skip = 3;
		} else {
			const from = Math.max(0, this.scan - this.start - TERMINATOR.length);
			const at = window.indexOf(TERMINATOR, from);
			if(at >= 0) { length = at + 2; skip = at + TERMINATOR.length; }
		}
		if((length < 0 ? window.length : length) > this.maxBody) {
			// None of ours is that large, so it counts as damaged. The rest of it is not worth reading.
			this._deliver(Buffer.alloc(0));
			this.destroy(new NntpError('network', `${this.server.host} sent an article larger than expected`));
			return false;
		}
		if(length < 0) {
			this.scan = this.end;
			return false;
		}
		this._deliver(window.subarray(0, length));
		this.start += skip;
		return true;
	}
	_deliver(body) {
		const { reply } = this, { resolve, reject, use } = this.pending.shift();
		this.reply = null;
		try {
			reply.body = use ? use(body) : Buffer.from(body);
		} catch(e) { return reject(e); }
		resolve(reply);
	}

	async body(id, use) {
		const r = await this._send(`BODY ${id}`, 222, use);
		if(r.code === 222) return r.body;
		if(MISSING.has(r.code)) return null;
		throw this._unexpected(r);
	}
	async stat(id) {
		const r = await this._send(`STAT ${id}`);
		if(r.code === 223) return true;
		if(MISSING.has(r.code)) return false;
		throw this._unexpected(r);
	}
	// article: complete and dot-stuffed, ending with CRLF.
	// Resolves to { ok, line }: ok is false if the server refused this article.
	async post(article) {
		const go = await this._send('POST');
		if(go.code !== 340) throw this._unexpected(go);
		const r = await new Promise((resolve, reject) => {
			if(this.closed) return reject(new NntpError('network', `${this.server.host}: connection is closed`));
			this.pending.push({ resolve, reject });
			this.socket.write(article);
			this.socket.write('.\r\n');
		});
		if(r.code === 240) return { ok: true, line: r.line };
		if(r.code === 441) return { ok: false, line: r.line };
		throw this._unexpected(r);
	}

	_unexpected(r) {
		const host = this.server.host;
		if(r.code === 440) return new NntpError('denied', `${host} does not allow this account to post: ${r.line}`, { code: r.code });
		if(r.code === 480) return new NntpError('auth', `${host} needs a login: ${r.line}`, { code: r.code });
		if(r.code === 502) return this._refused(r, 'refused the request');
		return new NntpError('protocol', `${host}: ${r.line}`, { code: r.code });
	}

	quit() {
		if(this.closed) return;
		try { this.socket.end('QUIT\r\n'); } catch(e) { /* already gone */ }
		this.destroy(new NntpError('closed', 'connection closed'), true);
	}

	destroy(err, graceful) {
		if(this.closed) return;
		this.closed = true;
		clearTimeout(this.idle); // see Pool._rest
		this.idle = null;
		if(this.socket) {
			if(graceful) setTimeout(s => s.destroy(), 1000, this.socket).unref();
			else this.socket.destroy();
		}
		const pending = this.pending;
		this.pending = [];
		pending.forEach(p => p.reject(err));
		if(this.onclose) this.onclose(err);
	}
}

// Measures how fast the line is, from data as it arrives while articles are
// being waited for: in pieces of half a megabyte that took at least 100 ms, or of
// a second on a slow line.
// When little is asked for the line is not kept busy, so the best of the last
// minute counts, not the average. A speed counts only if two pieces in a row
// reached it: after a stall, what was held up on the way arrives all at once.
class Meter {
	constructor(clock) {
		this.clock = clock || (() => performance.now());
		this.active = 0;
		this.since = 0;
		this.bytes = 0;
		this.ms = 0;
		this.pieces = []; // { at, bytes, ms }
	}
	start() {
		if(this.active++ === 0) this.since = this.clock();
	}
	stop() {
		this._tick();
		this.active--;
	}
	add(bytes) {
		if(!this.active) return;
		this.bytes += bytes;
		this._tick();
	}
	_tick() {
		const now = this.clock();
		this.ms += now - this.since;
		this.since = now;
		if(this.ms < 1000 && (this.bytes < 512 * 1024 || this.ms < 100)) return;
		this.pieces.push({ at: now, bytes: this.bytes, ms: this.ms });
		this.bytes = this.ms = 0;
		this._forget();
	}
	_forget() {
		const end = this.clock() - 60000;
		while(this.pieces.length && this.pieces[0].at < end) this.pieces.shift();
	}
	// Bytes per second, or 0 if not known: nothing was loaded in the last minute.
	get speed() {
		this._forget();
		const { pieces: [first, ...rest] } = this;
		if(!first) return 0;
		const of = p => p.bytes / p.ms * 1000;
		if(!rest.length) return Math.round(of(first));
		return Math.round(Math.max(...rest.map((p, i) => Math.min(of(p), of(this.pieces[i])))));
	}
}

const PRIORITIES = 4;
const STAT_DEPTH = 50;

// Runs jobs over up to server.connections connections, opened as needed.
class Pool {
	constructor(server, opts) {
		opts = opts || {};
		this.server = server;
		this.max = server.connections || 8;
		this.softMax = this.max;
		this.bodyDepth = opts.bodyDepth || 3;
		this.maxTries = opts.maxTries || 4;
		// How long to keep a connection that has nothing to do. An account only
		// allows so many, and its owner may be using it somewhere else too.
		this.maxIdle = opts.maxIdle || 45000;
		// Consecutive failed connection attempts before waiting jobs give up.
		this.maxConnectFailures = opts.maxConnectFailures || 4;
		// Patience is for outages. If the first connection never works, the
		// settings are probably wrong: say so soon.
		this.maxFirstFailures = Math.min(4, this.maxConnectFailures);
		this.connected = false;
		this.meter = new Meter();
		this.connOpts = { meter: this.meter, timeout: opts.timeout || 60000, maxBody: opts.maxBody || 12 * 1024 * 1024 };
		this.onlog = opts.onlog || (() => {});
		this.queues = Array.from({ length: PRIORITIES }, () => []);
		this.conns = new Set();
		this.halfOpen = new Set();
		this.opening = 0;
		this.leaving = 0;
		this.failures = 0;
		this.retryAt = 0;
		this.downUntil = 0;
		this.downError = null;
		this.timer = null;
		this.fatal = null;
		this.closed = false;
		this.bytesIn = 0;
	}

	// Resolves to the raw article body, or null if the server does not have it. With
	// opts.use, resolves to what that function makes of the body. It must not keep the
	// Buffer that it gets: that is where the next article will be received.
	body(id, opts) { return this._submit('body', id, opts); }
	stat(id, opts) { return this._submit('stat', id, opts); }
	// Rejects with err.ambiguous set if the connection was lost after the
	// article may have been delivered.
	post(article, opts) { return this._submit('post', article, opts); }

	_submit(kind, arg, opts) {
		opts = opts || {};
		return new Promise((resolve, reject) => {
			if(this.fatal) return reject(this.fatal);
			if(this.closed) return reject(new NntpError('closed', 'connection pool is closed'));
			if(Date.now() < this.downUntil) return reject(this.downError);
			const signal = opts.signal;
			if(signal && signal.aborted) return reject(new NntpError('aborted', 'cancelled'));
			const priority = opts.priority === undefined ? 1 : Math.min(PRIORITIES - 1, opts.priority);
			const job = { kind, arg, use: opts.use, signal, resolve, reject, tries: 0, priority };
			if(signal) {
				// Only jobs still waiting can be dropped. Once a request is on
				// the wire the reply arrives anyway, so let it be used.
				const onabort = () => {
					const q = this.queues[job.priority], i = q.indexOf(job);
					if(i >= 0) {
						q.splice(i, 1);
						reject(new NntpError('aborted', 'cancelled'));
					}
				};
				signal.addEventListener('abort', onabort, { once: true });
				const done = f => v => { signal.removeEventListener('abort', onabort); f(v); };
				job.resolve = done(resolve);
				job.reject = done(reject);
			}
			this.queues[job.priority].push(job);
			this._pump();
		});
	}

	get waiting() {
		return this.queues.reduce((n, q) => n + q.length, 0);
	}

	_canTake(conn, job) {
		if(conn.posting || conn.jobs >= STAT_DEPTH) return false;
		if(job.kind === 'post') return conn.jobs === 0;
		// Spread bodies over the connections still being opened before
		// queueing several on one. All else that is ahead of them is answered soon.
		return job.kind === 'stat' || conn.bodies < (this.opening ? 1 : this.bodyDepth);
	}

	_pump() {
		if(this.closed) return;
		// If there are too many since the last resize, the surplus only finishes what it has.
		const conns = [...this.conns].slice(0, this.max);
		for(const q of this.queues) {
			while(q.length) {
				let best = null;
				for(const c of conns)
					if((!best || (c.bodies - best.bodies || c.jobs - best.jobs) < 0) && this._canTake(c, q[0])) best = c;
				if(!best) break;
				this._run(best, q.shift());
			}
			if(q.length) break;
		}

		const waiting = this.waiting;
		let busy = 0;
		for(const c of this.conns) if(c.jobs) busy++;
		const wanted = Math.min(this.softMax - this.open, busy + waiting - this.conns.size - this.opening);
		if(waiting && wanted > 0) {
			const delay = this.retryAt - Date.now();
			if(delay > 0) {
				if(!this.timer) this.timer = setTimeout(() => { this.timer = null; this._pump(); }, delay);
				return;
			}
			// While the server is failing, probe with a single connection.
			for(let i = this.failures ? wanted - 1 : 0; i < wanted; i++) this._open();
		}
	}

	async _open() {
		this.opening++;
		const conn = new Connection(this.server, this.connOpts);
		this.halfOpen.add(conn);
		try {
			await conn.open();
			if(this.closed) return conn.quit();
			this.failures = 0;
			this.connected = true;
			conn.onclose = () => {
				this.bytesIn += conn.bytesIn;
				this.conns.delete(conn);
				if(!conn.socket.closed) {
					this.leaving++;
					conn.socket.once('close', () => { this.leaving--; this._pump(); });
				}
				this._pump();
			};
			if(conn.closed) throw new NntpError('network', `${this.server.host} closed the connection`);
			this.conns.add(conn);
			this._rest(conn);
		} catch(e) {
			conn.destroy(e);
			this._openFailed(e);
		} finally {
			this.halfOpen.delete(conn);
			this.opening--;
			this._pump();
		}
	}

	_openFailed(e) {
		if(this.closed) return;
		if(e.permanent) return this._fail(e);
		if(e.kind === 'limit' && this.conns.size) {
			// Work with the connections we were given, and try for more later.
			this.softMax = Math.max(1, this.conns.size);
			this.onlog(`${e.message} - continuing with ${this.softMax} connection(s)`);
			setTimeout(() => { this.softMax = this.max; this._pump(); }, 60000).unref();
			return;
		}
		// Always wait before the next try, or failures would chase each other.
		this.retryAt = Date.now() + Math.min(30000, 500 * 2 ** Math.min(this.failures, 6));
		// Others from the same batch are still trying: let the last one decide.
		if(this.opening > 1) return;
		this.failures++;
		this.onlog(`${e.message} (attempt ${this.failures})`);
		if(this.failures >= (this.connected ? this.maxConnectFailures : this.maxFirstFailures) && !this.conns.size) {
			// Fail new jobs at once for a while, so that a server that is down
			// does not hold up every request before the next one is asked.
			this.failures = 0;
			this.downUntil = Date.now() + 10000;
			this.downError = e;
			this._rejectQueued(e);
		}
	}

	_rejectQueued(e) {
		const jobs = this.queues.flat();
		this.queues = this.queues.map(() => []);
		jobs.forEach(j => j.reject(e));
	}

	_fail(e) {
		this.fatal = e;
		this._rejectQueued(e);
		for(const c of this.conns) c.destroy(e);
	}

	_rest(conn) {
		conn.idle = setTimeout(() => conn.quit(), this.maxIdle).unref();
	}

	async _run(conn, job) {
		conn.jobs++;
		clearTimeout(conn.idle);
		if(job.kind === 'post') conn.posting = true;
		if(job.kind === 'body') {
			conn.bodies++;
			this.meter.start();
		}
		try {
			job.resolve(await conn[job.kind](job.arg, job.use));
		} catch(e) {
			if(e.permanent) {
				job.reject(e);
				this._fail(e);
			} else if(this.closed) {
				job.reject(e);
			} else if(job.kind === 'post') {
				e.ambiguous = true;
				job.reject(e);
			} else if(++job.tries >= this.maxTries || (job.signal && job.signal.aborted)) {
				job.reject(e);
			} else {
				this.queues[job.priority].unshift(job);
			}
			// An error reply leaves the connection usable, but a server that
			// answers unexpectedly is better dealt with on a new connection.
			conn.destroy(e);
		} finally {
			if(job.kind === 'body') {
				conn.bodies--;
				this.meter.stop();
			}
			conn.jobs--;
			if(job.kind === 'post') conn.posting = false;
			this._shrink(); // before anything else gets this connection
			this._pump();
			if(!conn.jobs && !conn.closed) this._rest(conn);
		}
	}

	// Connections that exist, are being made, or are not quite gone: the server
	// counts all of them.
	get open() { return this.conns.size + this.opening + this.leaving; }
	// Forgets that the server could not be reached, to try again at once. Whoever
	// is waiting for the next try, up to half a minute, does not have to any longer.
	retry() {
		this.downUntil = this.retryAt = this.failures = 0;
		clearTimeout(this.timer);
		this.timer = null;
		this._pump();
	}
	// Changes how many connections there can be. Those that are too many are
	// closed as soon as they have nothing to do.
	resize(max) {
		this.max = this.softMax = max;
		this._shrink();
		this._pump();
	}
	_shrink() {
		for(const c of this.conns) {
			if(this.conns.size <= this.max) break;
			if(!c.jobs) c.quit();
		}
	}

	// Measured download speed in bytes per second, 0 if not known yet.
	get speed() { return this.meter.speed; }
	get totalBytesIn() {
		let n = this.bytesIn;
		for(const c of this.conns) n += c.bytesIn;
		return n;
	}

	close() {
		if(this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		this._rejectQueued(new NntpError('closed', 'connection pool is closed'));
		for(const c of this.conns) c.quit();
		for(const c of this.halfOpen) c.destroy(new NntpError('closed', 'connection pool is closed'));
	}
}

module.exports = { Pool, Connection, Meter, NntpError };
