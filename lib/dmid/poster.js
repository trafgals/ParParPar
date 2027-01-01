"use strict";

// Uploading: read, add repair data, encrypt, post, then check that every
// article can be read back. Interrupted uploads resume from a journal.

const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const links = require('./link');
const { Layout, MAX_ROWS } = require('./layout');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const { NntpError } = require('./nntp');
const { writeNew, checkSpace } = require('./files');
const { makeRows, RowsFile } = require('./rows');
const { forEachLimit, keepBusy } = require('./limit');
const article = require('./article');
const parity = require('./parity');

class UploadError extends Error {
	constructor(message, extra) {
		super(message);
		this.name = 'UploadError';
		Object.assign(this, extra);
	}
}

// Posts single articles and makes sure they arrived.
class Placer {
	// post: pool to post with; read: pools a viewer would use, for checking.
	constructor(link, opts) {
		this.link = link;
		this.layout = link.library || link.sync ? null : new Layout(link);
		this.sealer = new Sealer(link);
		this.pool = opts.post;
		this.read = opts.read;
		this.posting = opts.posting;
		const { priority = 1, postPriority = priority } = opts;
		this.priority = postPriority; // lower goes first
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
		const there = await article.fetch(this.pool, this.sealer, type, index, attempt, { priority: 0, signal: this.signal });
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

// Reads the file that is uploaded.
class Source {
	constructor(fd, layout, link) {
		this.fd = fd;
		this.layout = layout;
		this.link = link;
		this.cached = null;
		this.busy = null; // while a group is being read
	}

	async _read(data, length, position) {
		let done = 0;
		while(done < length) {
			const { bytesRead } = await this.fd.read(data, done, length - done, position + done);
			if(!bytesRead) throw new UploadError('The file became shorter while it was being read');
			done += bytesRead;
		}
		return data;
	}

	// A group, with its repair blocks if wanted.
	async group(g, wantParity) {
		const l = this.layout;
		if(this.cached && this.cached.g === g && (this.cached.parity || !wantParity)) return this.cached;
		const k = l.groupCount(g), first = l.groupFirst(g), block = l.blockLength(g);
		const length = (k - 1) * l.chunkSize + l.chunkLength(first + k - 1);
		const reading = this._read(Buffer.allocUnsafeSlow(length), length, first * l.chunkSize);
		const over = reading.then(() => {}, () => {}).then(() => { if(this.busy === over) this.busy = null; });
		this.busy = over;
		const data = await reading;
		const out = { g, data, block, first, parity: null };
		if(wantParity) out.parity = parity.encode(Array.from({ length: k }, (_, c) => data.subarray(c * block, (c + 1) * block)), this.link.gs, this.link.gp, block);
		this.cached = out;
		return out;
	}

	// Several chunks of a group that follow each other, for the extra rows. Whole
	// groups go first, because the connections to the server wait for them.
	async part(g, column, count) {
		while(this.busy) await this.busy;
		const l = this.layout, first = l.groupFirst(g) + column;
		const length = (count - 1) * l.chunkSize + l.chunkLength(first + count - 1);
		return this._read(Buffer.allocUnsafeSlow(length), length, first * l.chunkSize);
	}

	async plain(type, index) {
		if(type === 'd') {
			const grp = await this.group(this.layout.groupOf(index), false);
			const at = (index - grp.first) * grp.block;
			return grp.data.subarray(at, at + this.layout.chunkLength(index));
		}
		const gp = this.link.gp;
		return (await this.group(Math.floor(index / gp), true)).parity[index % gp];
	}
}

// Append-only record of which articles have been posted. Losing the last few
// lines is harmless: those articles are recognised as already posted.
// Lines of type r tell which sets of extra rows are in the file that keeps them:
// 0 if a set is there, and 1 if it is not there any more.
const JOURNAL_START = '{"dmid":1,"link":"';
class Journal {
	static async open(file, header, layout) {
		const j = new Journal();
		j.file = file;
		const extra = layout.lines - layout.groups, none = n => new Int8Array(n).fill(-1);
		j.attempts = {
			d: none(layout.chunks), p: none(layout.parityArticles),
			x: none(extra * layout.groupData), y: none(extra * layout.groupParity), r: none(extra ? layout.sets : 0)
		};
		j.done = 0;
		j.verified = false;
		if(header) {
			// Never over another one: it may hold the only copy of a link.
			await writeNew(file, JSON.stringify(header) + '\n');
			j.fd = await fs.promises.open(file, 'a');
		} else {
			const text = await fs.promises.readFile(file, 'latin1');
			for(const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n').slice(1)) {
				const m = /^([dpxyr]) (\d+) ([0-4])$/.exec(line);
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
		if(this.attempts[type][index] < 0 && type !== 'r') this.done++;
		this.attempts[type][index] = attempt;
	}
	get(type, index) {
		return this.attempts[type][index];
	}
	// Whether a set of extra rows is in the file that keeps them.
	hasRows(set) { return this.get('r', set) === 0; }
	// For a file with extra rows that is not what the journal says about it. This has to
	// be on the disk before there is a new one, which looks the same but is empty.
	async forgetRows() {
		this.attempts.r.forEach((there, set) => { if(there === 0) this.mark('r', set, 1); });
		await this.flush();
		await this.fd.datasync();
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

// To be asked after reading from a file: its time changes before its content does.
const sameFile = (h, st) => h.size === st.size && h.mtimeMs === st.mtimeMs;

// Next to the journal: where the extra rows are kept until they are posted.
const rowsFileOf = journalFile => journalFile + '.tmp';

// Calculates the extra rows, except for those that are in `file` already according
// to the journal. Returns a RowsFile. opts: signal, memory, onprogress(share), and
//   sets:  a Set of those that are needed, if that is not all
//   check: called before a set of them counts as made, and can reject to keep it from that
async function prepareRows(file, layout, journal, read, opts) {
	const fd = await fs.promises.open(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
	try {
		const out = new RowsFile(fd, layout);
		if((await fd.stat()).size !== out.size) {
			await journal.forgetRows();
			await fd.truncate(out.size);
		}
		const todo = Array.from({ length: layout.sets }, (_, set) => set).filter(set => !journal.hasRows(set) && (!opts.sets || opts.sets.has(set)));
		let done = 0;
		const count = async (g, column, n) => {
			const data = await read(g, column, n);
			done += n;
			if(opts.onprogress) opts.onprogress(Math.min(1, done / (layout.chunks / layout.sets * todo.length)));
			return data;
		};
		for(const set of todo) {
			await makeRows(layout, set, count, (type, index, plain) => out.write(type, index, plain), opts);
			if(opts.check) await opts.check();
			await fd.datasync(); // before the journal says that they are there
			journal.mark('r', set, 0);
		}
		return out;
	} catch(e) {
		await fd.close();
		throw e;
	}
}

// Uploads opts.file and returns { link, text, linkFile, stats, articles, rows }.
//   post, read, posting: see Placer
//   journal, linkFile:   default to the source path + ".dmid-upload" / ".dmid"
//   cs, gs, gp, name:    layout and display name
//   rows:                extra rows for every 100 groups, 1 by default
//   restart:             discard an unfinished upload instead of resuming it
//   signal:              stops the upload; it can be resumed later
//   onlink:              async function(text), told the link before anything is posted
//   alongside:           async function(link, { size, mtimeMs }, signal, check), for work
//                        that needs the link and must end before the upload does.
//                        check(): throws if the file has changed
//   input:               what to upload if it is not one file: { read, stat, close }, like a file handle.
//                        `file` is only a name for it then
//   keep:                async function(text), to note down the link of the finished upload in place of
//                        a link file. Before that the upload can be resumed, afterwards nothing is left of it
async function upload(opts) {
	const file = path.resolve(opts.file);
	const journalFile = opts.journal || file + '.dmid-upload', rowsFile = rowsFileOf(journalFile);
	const linkFile = opts.linkFile || file + '.dmid';
	const log = opts.log || (() => {});
	const progress = opts.onprogress || (() => {});

	const fd = opts.input || await fs.promises.open(file, 'r');
	const stop = new AbortController();
	const onabort = () => stop.abort(opts.signal.reason);
	if(opts.signal) opts.signal.addEventListener('abort', onabort, { once: true });
	let journal = null, side = null, making = null;
	try {
		const st = await fd.stat();
		if(!st.isFile()) throw new UploadError(`${file} is not a regular file`);
		if(st.size === 0) throw new UploadError(`${file} is empty`);
		const uploaded = () => new UploadError(`${linkFile} already exists, so this file looks uploaded. Move it away to upload again`, { code: 'uploaded' });
		if(!opts.keep && fs.existsSync(linkFile)) throw uploaded();

		if(opts.restart) await fs.promises.rm(journalFile, { force: true });
		let link, header = null, resumed = false, rows;
		const h = fs.existsSync(journalFile) ? await Journal.header(journalFile) : null;
		if(h) {
			if(!sameFile(h, st))
				throw new UploadError(`${file} changed since its upload was started. Use --restart to upload it from the beginning`, { code: 'changed' });
			link = links.parse(h.link);
			resumed = true;
			rows = h.rows;
		} else {
			link = links.create({
				xl: st.size, cs: opts.cs, gs: opts.gs, gp: opts.gp,
				dn: opts.name === undefined ? path.basename(file) : opts.name
			});
			rows = new Layout(link).rowsFor(opts.rows);
			header = { dmid: 1, link: links.format(link), size: st.size, mtimeMs: st.mtimeMs, rows };
			await fs.promises.rm(journalFile, { force: true }); // one without a beginning
			await fs.promises.rm(rowsFile, { force: true });
		}
		// Uploads that were begun before there were extra rows get them as well.
		if(!Number.isInteger(rows) || rows < 0 || rows > MAX_ROWS) rows = new Layout(link).rowsFor(opts.rows);

		const placer = new Placer(link, opts);
		const layout = new Layout(link, rows);
		if(rows) {
			const there = (await fs.promises.stat(rowsFile).catch(() => null) || { blocks: 0 }).blocks * 512;
			await checkSpace(path.dirname(rowsFile), layout.extraArticles * layout.blockLength(0) - there, 'the extra repair data');
		}
		// What was read from a file that somebody is changing must neither be posted nor count
		// as done. It could look the same again later, and then nobody would know.
		const checkUnchanged = async () => {
			if(!sameFile(st, await fd.stat()))
				throw new UploadError(`${file} changed while it was being uploaded. Use --restart to upload it again`, { code: 'changed' });
		};
		const source = new Source(fd, layout, link);
		journal = await Journal.open(journalFile, header, layout);
		if(resumed) log(`Resuming: ${journal.done} of ${layout.articles} articles were already posted`);
		const text = links.format(link);
		if(opts.onlink) await opts.onlink(text);

		// Work next to the posting. If it fails, that ends the upload.
		let trouble = null, waiting = false;
		const alsoDo = work => {
			work.catch(e => { trouble = trouble || e; stop.abort(); });
			return work;
		};
		if(opts.alongside) side = alsoDo(opts.alongside(link, { size: st.size, mtimeMs: st.mtimeMs }, stop.signal, checkUnchanged));
		if(rows) {
			making = alsoDo(prepareRows(rowsFile, layout, journal, (g, column, n) => source.part(g, column, n), {
				signal: stop.signal, check: checkUnchanged, onprogress: share => { if(waiting) progress({ phase: 'rows', done: Math.floor(share * 1000), total: 1000, stats: placer.stats }); }
			}));
		}
		const plainOf = async (type, index) => type === 'x' || type === 'y' ? (await making).read(type, index) : source.plain(type, index);
		const report = phase => progress({ phase, done: journal.done, total: layout.articles, stats: placer.stats });
		report('post');
		const todo = async function*() {
			for(let line = 0; line < layout.lines; line++) {
				if(opts.signal && opts.signal.aborted) throw opts.signal.reason;
				if(trouble) throw trouble;
				const list = Array.from(layout.groupArticles(line)).filter(([t, i]) => journal.get(t, i) < 0);
				if(!list.length) continue;
				if(line < layout.groups) await source.group(line, list.some(([t]) => t === 'p'));
				else {
					waiting = true;
					await making;
					waiting = false;
				}
				for(const [type, index] of list) yield { type, index, plain: await plainOf(type, index) };
			}
		};
		await forEachLimit(todo(), keepBusy(opts.post), async item => {
			await checkUnchanged();
			const attempt = await placer.place(item.type, item.index, item.plain, 0);
			journal.mark(item.type, item.index, attempt);
			report('post');
		});
		await journal.flush();
		await checkUnchanged();

		if(opts.verify !== false) {
			let checked = 0;
			const all = [];
			for(let line = 0; line < layout.lines; line++)
				for(const [type, index] of layout.groupArticles(line)) all.push({ type, index, attempt: journal.get(type, index) });
			await placer.settle(all, async item => {
				const plain = await plainOf(item.type, item.index);
				await checkUnchanged();
				return plain;
			}, {
				onplaced: item => journal.mark(item.type, item.index, item.attempt),
				onprogress: () => progress({ phase: 'verify', done: ++checked, total: layout.articles, stats: placer.stats })
			});
		}

		if(side) await side;
		if(trouble) throw trouble;
		placer._checkStopped();

		// The link file is the only way back to the data, so make sure it is
		// on disk before dropping the journal.
		if(opts.keep) await opts.keep(text);
		else try { await writeNew(linkFile, text + '\n'); } catch(e) { throw e.code === 'EEXIST' ? uploaded() : e; }
		if(making) {
			await (await making).fd.close();
			making = null;
		}
		await journal.close();
		journal = null;
		await dropJournal(journalFile);
		return { link, text, linkFile, stats: placer.stats, articles: layout.articles, rows };
	} finally {
		stop.abort();
		if(opts.signal) opts.signal.removeEventListener('abort', onabort);
		if(side) await side.catch(() => {});
		if(making) await making.then(r => r.fd.close(), () => {});
		if(journal) await journal.close().catch(e => log(`Could not save the upload journal: ${e.message}`));
		await fd.close();
	}
}

// Removes what an upload keeps for the case that it is interrupted.
async function dropJournal(journalFile) {
	await fs.promises.rm(rowsFileOf(journalFile), { force: true });
	await fs.promises.rm(journalFile, { force: true });
}

module.exports = { upload, uploadBytes, Placer, Source, Journal, prepareRows, rowsFileOf, dropJournal, sameFile, UploadError, NntpError, forEachLimit };
