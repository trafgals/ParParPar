"use strict";

// Uploading: read, add repair data, encrypt, post, then check that every
// article can be read back. Interrupted uploads resume from a journal.

const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const links = require('./link');
const { Layout } = require('./layout');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const { NntpError } = require('./nntp');
const { writeNew } = require('./files');
const article = require('./article');
const parity = require('./parity');

class UploadError extends Error {
	constructor(message, extra) {
		super(message);
		this.name = 'UploadError';
		Object.assign(this, extra);
	}
}

// Runs fn over items with bounded concurrency; stops at the first error.
// limit: a number, or a function that says how many there may be at the moment.
async function forEachLimit(items, limit, fn) {
	const running = new Set();
	let failed = null;
	try {
		for await(const item of items) {
			if(failed) break;
			const p = fn(item).catch(e => { failed = failed || e; }).finally(() => running.delete(p));
			running.add(p);
			while(running.size >= (typeof limit === 'function' ? limit() : limit)) await Promise.race(running);
		}
	} finally {
		// Also when producing the items failed: nothing may still be running
		// when the caller cleans up.
		await Promise.all(running);
	}
	if(failed) throw failed;
}

// As many articles at a time that each connection finds the next one waiting.
// The number of connections can change on the way.
const keepBusy = pool => () => Math.max(1, pool.max) * 2;

// Posts single articles and makes sure they arrived.
class Placer {
	// post: pool to post with; read: pools a viewer would use, for checking.
	constructor(link, opts) {
		this.link = link;
		this.layout = link.library ? null : new Layout(link);
		this.sealer = new Sealer(link);
		this.pool = opts.post;
		this.read = opts.read;
		this.posting = opts.posting;
		this.priority = opts.priority === undefined ? 1 : opts.priority; // lower goes first
		this.retryDelay = opts.retryDelay === undefined ? 1000 : opts.retryDelay;
		// How long to wait for an accepted article to show up before posting
		// it again. Providers copy articles between servers, which takes time.
		this.verifyDelays = opts.verifyDelays || [2000, 10000, 30000, 60000, 120000];
		this.networkTries = opts.networkTries || 20;
		this.signal = opts.signal; // stops it between two articles
		this.log = opts.log || (() => {});
		this.stats = { posted: 0, bytes: 0, reposted: 0 };
	}

	_checkStopped() {
		if(this.signal && this.signal.aborted) throw this.signal.reason;
	}
	async _wait(ms) {
		// Rejects only if stopped.
		await sleep(ms, undefined, { signal: this.signal }).catch(() => {});
		this._checkStopped();
	}
	_exists(pool, type, index, attempt) {
		return pool.stat(this.sealer.messageId(type, index, attempt), { priority: 0, signal: this.signal });
	}
	// Whether this content is on the server under that number. Whoever has the link
	// can put something else there, so that there is something does not say enough.
	async _landed(type, index, attempt, plain) {
		if(!await this._exists(this.pool, type, index, attempt)) return false;
		const body = await this.pool.body(this.sealer.messageId(type, index, attempt), { priority: 0, signal: this.signal });
		const there = body && article.open(this.sealer, type, index, body);
		return !!there && there.equals(plain);
	}

	// Posts one article under the first attempt number that works, starting at
	// `attempt`. Returns the attempt number used.
	async place(type, index, plain, attempt) {
		let refusal = '';
		for(let a = attempt; a < MAX_ATTEMPTS; a++) {
			const id = this.sealer.messageId(type, index, a);
			const raw = article.build(this.sealer, type, index, a, plain, this.posting);
			let refused = 0, dropped = 0;
			while(refused < 2) {
				let r;
				this._checkStopped();
				try {
					r = await this.pool.post(raw, { priority: this.priority, signal: this.signal });
				} catch(e) {
					this._checkStopped();
					if(!e.ambiguous || e.permanent) throw e;
					if(++dropped >= this.networkTries) throw e;
					await this._wait(Math.min(30000, this.retryDelay * dropped));
					// The connection broke, so the article may or may not have
					// landed. Look before sending it again.
					if(await this._landed(type, index, a, plain)) r = { ok: true, line: '' };
					else continue;
				}
				if(r.ok) {
					const got = /<[^<>\s]+@[^<>\s]+>/.exec(r.line);
					if(got && got[0] !== id)
						throw new UploadError(`${this.pool.server.host} replaced the Message-ID of a posted article. Links cannot work with a server that does this`);
					this.stats.posted++;
					this.stats.bytes += raw.length;
					return a;
				}
				// A refusal can mean an earlier try of the same article landed.
				// The wording varies by server, so ask instead of parsing it.
				if(await this._landed(type, index, a, plain)) return a;
				refusal = r.line;
				refused++;
				await this._wait(this.retryDelay);
			}
		}
		throw new UploadError(`${this.pool.server.host} refused article ${type}${index}: ${refusal || `all ${MAX_ATTEMPTS} Message-IDs for it are used up`}`, { refused: true });
	}

	async _readable(type, index, attempt) {
		let error = null;
		for(const pool of this.read) {
			try {
				if(await this._exists(pool, type, index, attempt)) return true;
			} catch(e) { error = e; }
			this._checkStopped();
		}
		if(error) throw error;
		return false;
	}

	// Checks that placed articles can be read, re-posting any that never appear.
	// items: { type, index, attempt }; getPlain(item) supplies the content again.
	// opts: onplaced(item), onprogress(item), and onfailed(item, error) to carry
	// on when one article cannot be placed.
	async settle(items, getPlain, opts) {
		const { onplaced, onprogress, onfailed } = opts || {};
		let left = items;
		for(;;) {
			for(let round = 0; left.length; round++) {
				const missing = [];
				await forEachLimit(left, 200 * this.read.length, async item => {
					if(!await this._readable(item.type, item.index, item.attempt)) missing.push(item);
					else if(onprogress) onprogress(item);
				});
				left = missing;
				if(!left.length || round >= this.verifyDelays.length) break;
				this.log(`${left.length} article(s) not visible yet, checking again in ${this.verifyDelays[round] / 1000}s`);
				await this._wait(this.verifyDelays[round]);
			}
			if(!left.length) return;

			this.log(`${left.length} article(s) were accepted but never appeared; posting them again`);
			left.sort((a, b) => a.type < b.type ? -1 : a.type > b.type ? 1 : a.index - b.index);
			const again = [], failed = (item, e) => {
				this._checkStopped();
				if(!onfailed) throw e;
				onfailed(item, e);
			};
			// The content one after the other, because it comes from a file in order.
			const work = async function*() {
				for(const item of left) {
					let plain;
					try { plain = await getPlain(item); } catch(e) { failed(item, e); continue; }
					yield { item, plain };
				}
			};
			await forEachLimit(work(), keepBusy(this.pool), async ({ item, plain }) => {
				try { item.attempt = await this.place(item.type, item.index, plain, item.attempt + 1); } catch(e) { return failed(item, e); }
				this.stats.reposted++;
				if(onplaced) onplaced(item);
				again.push(item);
			});
			left = again;
		}
	}

	// Posts an article that no repair data protects under several attempt numbers,
	// so that there are `count` copies. have: the attempts that hold it already.
	// Returns the number posted.
	async copies(type, index, plain, count, have) {
		const items = [];
		for(let next = 0; have.size + items.length < count && next < MAX_ATTEMPTS; next++) {
			if(have.has(next)) continue;
			let attempt;
			try { attempt = await this.place(type, index, plain, next); } catch(e) {
				// Every Message-ID for it is used up. One copy is enough to work with.
				if(e.refused && have.size + items.length) break;
				throw e;
			}
			if(!have.has(attempt)) items.push({ type, index, attempt });
			next = attempt;
		}
		const lost = [];
		await this.settle(items, () => plain, { onfailed: item => lost.push(item) });
		if(lost.length === items.length && items.length && !have.size) throw new UploadError('The server accepted the articles, but they never appeared');
		return items.length - lost.length;
	}
}

// Uploads a small file that is in memory, without a journal: it is quicker to
// start over. layout: { cs, gs, gp }; conn: see Placer. Returns its link.
async function uploadBytes(data, layout, conn) {
	const link = links.create(Object.assign({ xl: data.length }, layout));
	const placer = new Placer(link, conn), l = placer.layout, items = [];
	const source = new Source({ read: async (to, at, length, from) => ({ bytesRead: data.copy(to, at, from, from + length) }) }, l, link);
	const all = async function*() {
		for(let g = 0; g < l.groups; g++)
			for(const [type, index] of l.groupArticles(g)) yield { type, index, plain: await source.plain(type, index) };
	};
	await forEachLimit(all(), keepBusy(conn.post), async ({ type, index, plain }) => {
		items.push({ type, index, attempt: await placer.place(type, index, plain, 0) });
	});
	await placer.settle(items, item => source.plain(item.type, item.index));
	return link;
}

// Reads a group of the source file, with repair blocks if wanted.
class Source {
	constructor(fd, layout, link) {
		this.fd = fd;
		this.layout = layout;
		this.link = link;
		this.cached = null;
	}

	async group(g, wantParity) {
		const l = this.layout;
		if(this.cached && this.cached.g === g && (this.cached.parity || !wantParity)) return this.cached;
		const k = l.groupCount(g), first = l.groupFirst(g), block = l.blockLength(g);
		const length = (k - 1) * l.chunkSize + l.chunkLength(first + k - 1);
		const data = Buffer.alloc(k * block); // zero-padded tail
		let done = 0;
		while(done < length) {
			const { bytesRead } = await this.fd.read(data, done, length - done, first * l.chunkSize + done);
			if(!bytesRead) throw new UploadError('The file became shorter while it was being read');
			done += bytesRead;
		}
		const out = { g, data, block, first, parity: null };
		if(wantParity) out.parity = parity.encode(data, k, this.link.gs, this.link.gp, block);
		this.cached = out;
		return out;
	}

	async plain(type, index) {
		if(type === 'd') {
			const grp = await this.group(this.layout.groupOf(index), false);
			const at = (index - grp.first) * grp.block;
			return grp.data.subarray(at, at + this.layout.chunkLength(index));
		}
		const gp = this.link.gp;
		const grp = await this.group(Math.floor(index / gp), true);
		const r = index % gp;
		return grp.parity.subarray(r * grp.block, (r + 1) * grp.block);
	}
}

// Append-only record of which articles have been posted. Losing the last few
// lines is harmless: those articles are recognised as already posted.
const JOURNAL_START = '{"dmid":1,"link":"';
class Journal {
	static async open(file, header, layout) {
		const j = new Journal();
		j.file = file;
		j.attempts = { d: new Int8Array(layout.chunks).fill(-1), p: new Int8Array(layout.parityArticles).fill(-1) };
		j.done = 0;
		j.verified = false;
		if(header) {
			// Never over another one: it may hold the only copy of a link.
			await writeNew(file, JSON.stringify(header) + '\n');
			j.fd = await fs.promises.open(file, 'a');
		} else {
			const text = await fs.promises.readFile(file, 'latin1');
			for(const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n').slice(1)) {
				const m = /^([dp]) (\d+) ([0-4])$/.exec(line);
				if(m && Number(m[2]) < j.attempts[m[1]].length) j._set(m[1], Number(m[2]), Number(m[3]));
			}
			j.fd = await fs.promises.open(file, 'a');
			if(!text.endsWith('\n')) await j.fd.write('\n');
		}
		j.pending = Promise.resolve();
		j.buffer = '';
		return j;
	}
	// What an upload began with. null if that was not written completely, as when
	// the power goes out in that moment: then nothing has been posted yet.
	static async header(file) {
		const text = await fs.promises.readFile(file, 'utf8'), end = text.indexOf('\n');
		if(end < 0 && JOURNAL_START.startsWith(text.replace(/\0+$/, '').slice(0, JOURNAL_START.length))) return null;
		let h;
		try { h = JSON.parse(text.slice(0, end)); } catch(e) { h = null; }
		if(!h || h.dmid !== 1 || typeof h.link !== 'string')
			throw new UploadError(`${file} is not a DMID upload journal`);
		return h;
	}
	_set(type, index, attempt) {
		if(this.attempts[type][index] < 0) this.done++;
		this.attempts[type][index] = attempt;
	}
	get(type, index) {
		return this.attempts[type][index];
	}
	mark(type, index, attempt) {
		this._set(type, index, attempt);
		this.buffer += `${type} ${index} ${attempt}\n`;
		if(!this.scheduled) {
			this.scheduled = true;
			this.pending = this.pending.then(async () => {
				this.scheduled = false;
				const b = this.buffer;
				this.buffer = '';
				if(b) await this.fd.write(b);
			});
			this.pending.catch(() => {}); // surfaced by flush()
		}
	}
	async flush() { await this.pending; }
	async close() {
		try { await this.flush(); } finally { await this.fd.close(); }
	}
}

const sameFile = (h, st) => h.size === st.size && h.mtimeMs === st.mtimeMs;

// Uploads opts.file and returns { link, text, linkFile, stats }.
//   post, read, posting: see Placer
//   journal, linkFile:   default to the source path + ".dmid-upload" / ".dmid"
//   cs, gs, gp, name:    layout and display name
//   restart:             discard an unfinished upload instead of resuming it
//   signal:              stops the upload; it can be resumed later
//   onlink:              async function(text), told the link before anything is posted
//   alongside:           async function(link, { size, mtimeMs }, signal), for work
//                        that needs the link and must end before the upload does
async function upload(opts) {
	const file = path.resolve(opts.file);
	const journalFile = opts.journal || file + '.dmid-upload';
	const linkFile = opts.linkFile || file + '.dmid';
	const log = opts.log || (() => {});
	const progress = opts.onprogress || (() => {});

	const fd = await fs.promises.open(file, 'r');
	const stop = new AbortController();
	const onabort = () => stop.abort(opts.signal.reason);
	if(opts.signal) opts.signal.addEventListener('abort', onabort, { once: true });
	let journal = null, side = null;
	try {
		const st = await fd.stat();
		if(!st.isFile()) throw new UploadError(`${file} is not a regular file`);
		if(st.size === 0) throw new UploadError(`${file} is empty`);
		const uploaded = () => new UploadError(`${linkFile} already exists, so this file looks uploaded. Move it away to upload again`, { code: 'uploaded' });
		if(fs.existsSync(linkFile)) throw uploaded();

		if(opts.restart) await fs.promises.rm(journalFile, { force: true });
		let link, header = null, resumed = false;
		const h = fs.existsSync(journalFile) ? await Journal.header(journalFile) : null;
		if(h) {
			if(!sameFile(h, st))
				throw new UploadError(`${file} changed since its upload was started. Use --restart to upload it from the beginning`, { code: 'changed' });
			link = links.parse(h.link);
			resumed = true;
		} else {
			link = links.create({
				xl: st.size, cs: opts.cs, gs: opts.gs, gp: opts.gp,
				dn: opts.name === undefined ? path.basename(file) : opts.name
			});
			header = { dmid: 1, link: links.format(link), size: st.size, mtimeMs: st.mtimeMs };
			await fs.promises.rm(journalFile, { force: true }); // one without a beginning
		}

		const placer = new Placer(link, opts);
		const layout = placer.layout;
		const source = new Source(fd, layout, link);
		journal = await Journal.open(journalFile, header, layout);
		if(resumed) log(`Resuming: ${journal.done} of ${layout.articles} articles were already posted`);
		const text = links.format(link);
		if(opts.onlink) await opts.onlink(text);

		if(opts.alongside) {
			side = opts.alongside(link, { size: st.size, mtimeMs: st.mtimeMs }, stop.signal);
			side.catch(() => stop.abort()); // reported below
		}
		const report = phase => progress({ phase, done: journal.done, total: layout.articles, stats: placer.stats });
		report('post');
		const todo = async function*() {
			for(let g = 0; g < layout.groups; g++) {
				if(opts.signal && opts.signal.aborted) throw opts.signal.reason;
				if(side && stop.signal.aborted) await side; // it failed, so this throws
				const list = Array.from(layout.groupArticles(g)).filter(([t, i]) => journal.get(t, i) < 0);
				if(!list.length) continue;
				await source.group(g, list.some(([t]) => t === 'p'));
				for(const [type, index] of list) yield { type, index, plain: await source.plain(type, index) };
			}
		};
		await forEachLimit(todo(), keepBusy(opts.post), async item => {
			const attempt = await placer.place(item.type, item.index, item.plain, 0);
			journal.mark(item.type, item.index, attempt);
			report('post');
		});
		await journal.flush();

		const checkUnchanged = async () => {
			if(!sameFile(st, await fd.stat()))
				throw new UploadError(`${file} changed while it was being uploaded. Use --restart to upload it again`, { code: 'changed' });
		};
		await checkUnchanged();

		if(opts.verify !== false) {
			let checked = 0;
			const all = [];
			for(let g = 0; g < layout.groups; g++)
				for(const [type, index] of layout.groupArticles(g)) all.push({ type, index, attempt: journal.get(type, index) });
			await placer.settle(all, async item => {
				// This reads the file again, so make sure it is still the same.
				const plain = await source.plain(item.type, item.index);
				await checkUnchanged();
				return plain;
			}, {
				onplaced: item => journal.mark(item.type, item.index, item.attempt),
				onprogress: () => progress({ phase: 'verify', done: ++checked, total: layout.articles, stats: placer.stats })
			});
		}

		if(side) await side;
		placer._checkStopped();

		// The link file is the only way back to the data, so make sure it is
		// on disk before dropping the journal.
		try { await writeNew(linkFile, text + '\n'); } catch(e) { throw e.code === 'EEXIST' ? uploaded() : e; }
		await journal.close();
		journal = null;
		await fs.promises.rm(journalFile, { force: true });
		return { link, text, linkFile, stats: placer.stats, articles: layout.articles };
	} finally {
		stop.abort();
		if(opts.signal) opts.signal.removeEventListener('abort', onabort);
		if(side) await side.catch(() => {});
		if(journal) await journal.close().catch(e => log(`Could not save the upload journal: ${e.message}`));
		await fd.close();
	}
}

// Finds out which articles still exist. Returns per-group results and the
// missing articles. By default it asks for each article's status; with a
// `reader` it downloads and authenticates every article instead. Articles that
// a server would not talk about end up in `unknown`, never in `missing`.
async function survey(link, pools, onprogress, reader) {
	const layout = new Layout(link);
	const sealer = new Sealer(link);
	const missing = [], unknown = [];
	let checked = 0;
	const has = async (type, index) => {
		if(reader) return await reader.article(type, index) !== null;
		let error = null;
		for(const pool of pools) {
			try {
				const stat = a => pool.stat(sealer.messageId(type, index, a));
				if(await stat(0)) return true;
				const later = [];
				for(let a = 1; a < MAX_ATTEMPTS; a++) later.push(stat(a));
				if((await Promise.all(later)).includes(true)) return true;
			} catch(e) { error = e; }
		}
		// Do not report an article as lost because a server was unreachable.
		if(error) throw error;
		return false;
	};
	const all = function*() {
		for(let g = 0; g < layout.groups; g++) yield* layout.groupArticles(g);
	};
	await forEachLimit(all(), reader ? 24 : 200, async ([type, index]) => {
		try {
			if(!await has(type, index)) missing.push({ type, index });
		} catch(e) {
			if(e.kind !== 'protocol') throw e;
			unknown.push({ type, index, error: e });
		}
		if(onprogress) onprogress({ phase: 'check', done: ++checked, total: layout.articles });
	});
	missing.sort((a, b) => a.type < b.type ? -1 : a.type > b.type ? 1 : a.index - b.index);

	const per = new Map();
	for(const { type, index } of missing) {
		const g = type === 'd' ? layout.groupOf(index) : Math.floor(index / link.gp);
		const e = per.get(g) || { group: g, d: 0, p: 0 };
		e[type]++;
		per.set(g, e);
	}
	const damaged = [], lost = [];
	for(const e of per.values()) (e.d > link.gp - e.p ? lost : damaged).push(e);
	// Groups with articles that could not be checked are not known to be fine.
	const doubtful = new Set(per.keys());
	for(const { type, index } of unknown) doubtful.add(type === 'd' ? layout.groupOf(index) : Math.floor(index / link.gp));
	return { layout, missing, unknown, damaged, lost, ok: layout.groups - doubtful.size };
}

// Re-posts whatever has gone missing from an upload, rebuilding it from the
// surviving articles. reader: a Reader for the same link. opts.full also finds
// articles that are still there but damaged, by downloading everything.
async function heal(link, reader, opts) {
	const placer = new Placer(link, opts);
	const layout = placer.layout;
	const found = await survey(link, opts.read, opts.onprogress, opts.full && reader);
	const lost = new Set(found.lost.map(e => e.group));
	const groupOf = m => m.type === 'd' ? layout.groupOf(m.index) : Math.floor(m.index / link.gp);
	const items = found.missing.filter(m => !lost.has(groupOf(m)));

	let last = null;
	const plain = async item => {
		if(item.type === 'd') return reader.chunk(item.index);
		const g = groupOf(item);
		if(!last || last.g !== g) {
			const k = layout.groupCount(g), block = layout.blockLength(g);
			const data = Buffer.alloc(k * block);
			await Promise.all(Array.from({ length: k }, async (_, j) =>
				(await reader.chunk(layout.groupFirst(g) + j)).copy(data, j * block)));
			last = { g, block, parity: parity.encode(data, k, link.gs, link.gp, block) };
		}
		const r = item.index % link.gp;
		return last.parity.subarray(r * last.block, (r + 1) * last.block);
	};
	// One article that cannot be placed must not keep the others from being
	// saved. A server that takes nothing at all is another matter.
	const failed = [];
	let done = 0, placed = 0, refused = 0;
	const onfailed = (item, e) => {
		if(e.name !== 'LostDataError' && !e.refused && e.kind !== 'protocol') throw e;
		failed.push({ type: item.type, index: item.index, error: e });
		item.failed = true;
		if(e.name !== 'LostDataError' && ++refused >= 10 && !placed) throw e;
	};
	const work = async function*() {
		for(const item of items) {
			let content;
			try { content = await plain(item); } catch(e) { onfailed(item, e); continue; }
			yield { item, content };
		}
	};
	await forEachLimit(work(), keepBusy(opts.post), async ({ item, content }) => {
		// A damaged copy still occupies its Message-ID: post after it.
		let from = 0;
		if(opts.full) {
			for(let a = 0; a < MAX_ATTEMPTS; a++)
				if(await placer._readable(item.type, item.index, a)) from = a + 1;
		}
		try {
			item.attempt = await placer.place(item.type, item.index, content, from);
			placed++;
		} catch(e) { onfailed(item, e); }
		if(opts.onprogress) opts.onprogress({ phase: 'heal', done: ++done, total: items.length });
	});
	await placer.settle(items.filter(i => !i.failed), plain, { onfailed });
	return { restored: items.length - failed.length, failed, unknown: found.unknown, lost: found.lost, layout, stats: placer.stats };
}

module.exports = { upload, uploadBytes, survey, heal, Placer, Journal, UploadError, NntpError, forEachLimit };
