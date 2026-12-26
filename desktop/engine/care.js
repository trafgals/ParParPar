"use strict";

// Looks after what was uploaded: checks now and then whether all of it is still
// there, and repairs what it can. This is a list of its own. An upload stays in it
// when it is taken off the list of uploads, and it can have links from elsewhere.
//
// An entry has
//   id, link, name, size   size: not for a library
//   added                  when it got into the list
//   file                   the original: { path, size, mtimeMs }, if there is one
//   checked, result        when all of it was checked the last time, and what
//                          lookAfter() in lib/dmid/care.js said then
//   mended                 { at, parts }: when something was put back the last time
//   asked                  someone wants to have it checked now
//   error, tries, retryAt  why it could not be checked, and when that is tried again

const fs = require('fs');
const dmid = require('./dmid');

const DAY = 86400000;
const WAIT = {
	begin: 60000,  // after the start of the program, which has other things to do first
	first: DAY,    // after an upload, which has checked itself
	limit: DAY,    // if more could be repaired than may be read at once
	doubt: 3 * DAY // if something was missing: there may be more to come
};
const DEFAULTS = { every: 14, limit: 20 };

// settings: { every: days between two checks, 0 for never by itself,
//             limit: how many GB may be read for repairs in a day, 0 for any amount }
function checkCare(given) {
	const c = Object.assign({}, DEFAULTS, given);
	if(!Number.isInteger(c.every) || c.every < 0 || c.every > 365) throw new dmid.config.ConfigError('The time between two checks should be from 1 to 365 days, or 0 to never check by itself');
	if(typeof c.limit !== 'number' || !(c.limit >= 0)) throw new dmid.config.ConfigError('What may be read for repairs should be a number of GB');
	return { every: c.every, limit: c.limit };
}

// In one word how it is. 'unsure': the server did not deliver something that it says it
// has, so there may be more of that.
function stateOf(r) {
	if(!r) return 'new';
	if(r.lost.length) return 'lost';
	if(r.unknown || (r.unread && !r.full)) return 'unsure';
	return r.missing > r.restored ? 'missing' : 'fine';
}

class Care {
	// engine: see engine.js. wait: other times than WAIT, for tests
	constructor(engine, wait) {
		this.engine = engine;
		this.wait = Object.assign({}, WAIT, wait);
		this.entries = [];
		this.running = null; // { entry, stop, ended, progress }
		this.timer = null;
		this.from = Date.now() + this.wait.begin;
	}

	load(saved) {
		this.entries = (Array.isArray(saved) ? saved : []).filter(e => e && typeof e.link === 'string' && typeof e.id === 'string');
	}

	list() { return this.entries.map(e => this.describe(e)); }
	has(id) { return this.entries.some(e => e.id === id); }
	get(id) {
		const e = this.entries.find(o => o.id === id);
		if(!e) throw new Error('This upload is not in the list any more.');
		return e;
	}
	describe(e) {
		const { tries, retryAt, ...shown } = e, run = this.running && this.running.entry === e ? this.running : null;
		const next = this._due(e);
		return Object.assign(shown, {
			library: !e.size, state: stateOf(e.result), progress: run ? run.progress : undefined, tries: tries || 0,
			next: next === Infinity ? null : Math.max(next, Date.now()), file: e.file && e.file.path
		});
	}
	_tell(e, now) {
		if(!this.entries.includes(e)) return;
		if(now) {
			clearTimeout(this.telling);
			this.telling = null;
			this.engine.emit('event', 'care', this.describe(e));
		} else if(!this.telling) this.telling = setTimeout(() => this._tell(e, true), 250);
	}

	// Takes something on, or what has become known about it since.
	// about: { name, file: path of the original }
	async add(text, about) {
		const link = dmid.link.parseEither(text), id = dmid.link.id(link), { name, file } = about || {};
		let e = this.entries.find(o => o.id === id);
		if(!e) {
			e = { id, link: link.library ? dmid.link.formatLibrary(link) : dmid.link.format(link), name: '', size: link.library ? undefined : link.xl, added: Date.now() };
			this.entries.push(e);
		}
		e.name = name || e.name || link.dn || (link.library ? 'Library' : dmid.link.safeName(link));
		if(file) await this._original(e, file);
		this.engine._save();
		this._tell(e, true);
		this.next();
		return id;
	}
	async _original(e, file) {
		const st = await fs.promises.stat(file).catch(() => null);
		e.file = st && st.size === e.size ? { path: file, size: st.size, mtimeMs: st.mtimeMs } : undefined;
		return !!e.file;
	}
	// The original of an entry, as long as nobody has changed it. Then nothing has to
	// be read from the server to repair it, and nothing can be lost for good.
	async originalOf(e) {
		if(!e.file) return undefined;
		const st = await fs.promises.stat(e.file.path).catch(() => null);
		return st && st.size === e.file.size && st.mtimeMs === e.file.mtimeMs ? e.file.path : undefined;
	}
	// Someone has found the original. Whether it is that turns out when it is used.
	async useOriginal(id, file) {
		const e = this.get(id);
		if(!await this._original(e, file)) throw new Error('This file does not have the same size as the upload, so it cannot be its original.');
		await this.leave(id); // one that is going on does not know of the file
		this.check(id);
		this.engine._save();
	}

	// Ends what is going on with an entry, for a job that does more for it.
	async leave(id) {
		const e = this.get(id), run = this.running;
		if(run && run.entry === e) {
			run.stop.abort(new Error('Something else is done with it'));
			await run.ended;
		}
		return e;
	}
	async remove(id) {
		const e = this.get(id);
		this.entries.splice(this.entries.indexOf(e), 1);
		const run = this.running;
		if(run && run.entry === e) {
			run.stop.abort(new Error('Not wanted any more'));
			await run.ended;
		}
		this.engine._save();
		this.engine.emit('event', 'uncared', id);
	}

	// Checks one of them now, or all.
	check(id) {
		for(const e of id === undefined ? this.entries : [this.get(id)]) {
			if(this.running && this.running.entry === e) continue;
			Object.assign(e, { asked: true, retryAt: undefined });
			this._tell(e, true);
		}
		this.next();
	}
	// There is a network again.
	wake() {
		for(const e of this.entries) if(e.retryAt) e.retryAt = Date.now();
		this.next();
	}

	// When an entry is to be checked the next time.
	_due(e) {
		if(e.retryAt) return e.retryAt;
		if(e.asked) return 0;
		const { every } = this.engine.settings.care, usual = every * DAY, r = e.result, { wait } = this;
		if(!every) return Infinity;
		if(!e.checked) return e.added + Math.min(wait.first, usual);
		return e.checked + Math.min(usual, r.skipped ? wait.limit : r.restored || r.unread || r.problem ? wait.doubt : usual);
	}

	// Checks what is due, one after the other.
	next() {
		clearTimeout(this.timer);
		const { engine } = this;
		if(engine.stopped || engine.changing || this.running || !engine.lines.ready) return;
		let first = null, at = Infinity;
		for(const e of this.entries) {
			if(engine.jobs.some(j => j.care === e.id && j.state === 'working')) continue; // that sees to it
			const due = e.asked || e.retryAt ? this._due(e) : Math.max(this.from, this._due(e));
			if(due < at) [first, at] = [e, due];
		}
		if(!first) return;
		const now = Date.now();
		if(at <= now) this._run(first);
		// Not longer, because a clock can be set, and a computer sleeps.
		else this.timer = setTimeout(() => this.next(), Math.min(600000, at - now + 1));
	}

	_run(e) {
		const { engine } = this, stop = new AbortController(), run = this.running = { entry: e, stop, progress: { what: '', phase: 'check', done: 0 } };
		engine._share();
		this._tell(e, true);
		run.ended = Promise.resolve().then(() => this.look(e, stop.signal, p => {
			run.progress = { what: p.what, phase: p.phase, done: p.done / p.total };
			this._tell(e);
		})).then(result => this.done(e, result), error => {
			if(stop.signal.aborted) return;
			engine.log(`Looking after ${e.name}: ${error.stack || error.message}`);
			const passes = !error.permanent && (error.kind === 'network' || error.kind === 'limit');
			e.tries = (e.tries || 0) + 1;
			Object.assign(e, { error: engine.plain(error), asked: undefined, retryAt: Date.now() + (passes ? Math.min(DAY / 4, 300000 * 2 ** Math.min(8, e.tries - 1)) : DAY) });
		}).then(() => {
			this.running = null;
			engine._share();
			engine._save();
			this._tell(e, true);
			this.next();
		});
	}

	// Checks one of them, and repairs it. more: see lookAfter
	async look(e, signal, onprogress, more) {
		const { engine } = this, { lines } = engine, { limit } = engine.settings.care, file = await this.originalOf(e);
		const link = dmid.link.parseEither(e.link), others = new Set(this.entries.map(o => o.id));
		return dmid.care.lookAfter(link, Object.assign({}, lines.canPost ? lines.conn : { read: lines.read }, engine.opts.how, { postPriority: 0 }), Object.assign({
			signal, onprogress, file, journal: file && await engine.notesFor(file, e.id), priority: 3, limit: limit ? limit * 1e9 : Infinity,
			log: text => engine.log(`${e.name}: ${text}`), skip: own => others.has(dmid.link.id(own)), people: link.library ? await engine.peopleOf(e.id) : []
		}, more));
	}
	done(e, result) {
		const before = e.result, now = Date.now();
		Object.assign(e, { checked: now, result, asked: undefined, error: undefined, tries: undefined, retryAt: undefined });
		if(result.restored) e.mended = { at: now, parts: result.restored };
		if(result.lost.length && !(before && before.lost.length)) this.engine.emit('event', 'lost', this.describe(e));
	}

	async stop() {
		clearTimeout(this.timer);
		clearTimeout(this.telling);
		if(!this.running) return;
		this.running.stop.abort(new Error('The program ends'));
		await this.running.ended;
	}
}

module.exports = { Care, checkCare };
