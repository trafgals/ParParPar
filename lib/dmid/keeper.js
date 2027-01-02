"use strict";

// Keeps a diary (see diary.js) in a file, and decides when to tell the other devices.
// Notes stay on Usenet for good, so there is one when somebody has stopped watching,
// not for every minute.

const fs = require('fs');
const path = require('path');
const { Diary } = require('./diary');
const { replace } = require('./files');

const QUIET = 10000;      // after somebody has stopped: they may go on at once
const APART = 60000;      // between two notes
const AGAIN = 5 * 60000;  // after a problem
const LOOK = 60000;       // between two looks for notes of other devices

const wait = (ms, work) => {
	const t = setTimeout(work, ms);
	if(t.unref) t.unref();
	return t;
};

class Keeper {
	// opts: file      where to keep it. Without one, it is forgotten in the end
	//       saved     what to begin with, if there is no file; see Diary
	//       conn()    { read, post, posting } for the notes, or null if that is not possible now
	//       onchange  called after every change
	//       log, quiet, apart
	constructor(opts) {
		const { file, saved, conn = () => null, onchange = () => {}, log = () => {}, quiet = QUIET, apart = APART } = opts || {};
		Object.assign(this, { file, conn, log, quiet, apart, changes: 0, heard: 0, problem: null, timer: null, active: null, untold: false, saving: null, written: Promise.resolve(), posted: 0, looked: 0, cannotPost: false });
		let from = saved;
		if(file) try { from = JSON.parse(fs.readFileSync(file, 'utf8')); } catch(e) {
			// Better to begin again than not at all, but not without a word.
			if(e.code !== 'ENOENT') log(`Could not read ${file}: ${e.message}`);
		}
		this.diary = new Diary(from, { onchange: () => {
			this.changes++;
			this._save();
			onchange();
		} });
	}

	_save() {
		if(this.file && !this.saving) this.saving = wait(500, () => this.flush());
	}
	// Writes down what there is to write. Resolves when it is there.
	flush() {
		if(this.saving) {
			clearTimeout(this.saving);
			this.saving = null;
			// One after the other, or an earlier state could be the one that stays.
			this.written = this.written.then(async () => {
				await fs.promises.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
				await replace(this.file, JSON.stringify(this.diary));
			}).catch(e => this.log(`Could not write ${this.file}: ${e.message}`));
		}
		return this.written;
	}

	opened(what) {
		const before = this.changes;
		this.diary.opened(what);
		if(this.changes !== before) this._soon(this.quiet);
	}
	// over: whether they have stopped watching. See Diary.
	watched(what, at, duration, over) {
		const before = this.changes, entry = this.diary.watched(what, at, duration);
		if(this.changes !== before) this.untold = true;
		if(over && this.untold) this._soon(this.quiet);
		else if(!over) this._hold();
		return entry;
	}
	// What comes after something that was watched to the end. See Diary.
	upNext(what) {
		this.diary.upNext(what);
		this._soon(this.quiet);
	}
	remove(id) {
		this.diary.remove(id);
		this._soon(this.quiet);
	}
	// Sends something to the user's TV. Resolves when the note is there, and rejects with what is wrong;
	// if that was only the connection, it is tried again later. See Diary.
	async send(what) {
		const alone = () => { if(!this.diary.link) throw Object.assign(new Error('This device is not connected with your TV'), { alone: true }); };
		alone();
		const conn = this.conn();
		if(!conn) throw new Error('No news server is set up');
		if(!conn.post) throw new Error('To send something to your TV, this device needs a news account and a newsgroup to post to');
		this.again(); // somebody is waiting for it, so a refusal of earlier does not count
		this.diary.send(what);
		const said = await this.sync();
		alone(); // somebody may have disconnected it in the meantime
		if(!said || !said.told) throw new Error(this.problem || 'It could not be sent. Try again in a moment');
	}
	arrived(id) {
		const before = this.changes;
		this.diary.arrived(id);
		if(this.changes !== before) this._soon(this.quiet);
	}
	// See Diary.
	adopt(saved) {
		this.diary.adopt(saved);
		this._afresh();
		this._soon(this.quiet); // the others may not know all of it
	}
	// link: see links.parseSync. null: this device keeps to itself from now on.
	connect(link) {
		this.diary.connect(link);
		this._afresh();
	}
	// Connects with other devices. See Diary.
	async meet(link) {
		const conn = this.conn();
		if(!conn) throw new Error('No news server is set up');
		this._afresh();
		await this.diary.meet(link, conn);
		this.looked = this.posted = Date.now();
	}
	// Tries again what the news server has refused: the settings may be others now.
	again() { this._afresh(); }
	_afresh() {
		clearTimeout(this.timer);
		this.timer = null;
		this.problem = null;
		this.cannotPost = false;
		this.looked = 0;
	}

	// Somebody has gone on after a pause.
	_hold() {
		if(!this.timer || this.problem) return;
		clearTimeout(this.timer);
		this.timer = null;
		this.untold = true;
	}

	_soon(ms) {
		if(!this.diary.link) return;
		clearTimeout(this.timer);
		this.timer = wait(Math.max(ms, this.posted + this.apart - Date.now()), () => { this.sync().catch(() => {}); });
	}
	// Reads and posts notes. Resolves to what Diary says about that, and rejects with what is wrong.
	async sync() {
		clearTimeout(this.timer);
		this.timer = null;
		const active = this.active = this._sync();
		try { return await active; } finally { if(this.active === active) this.active = null; }
	}
	async _sync() {
		const conn = this.diary.link && this.conn();
		if(!conn) return;
		this.untold = false;
		this.looked = Date.now();
		try {
			const result = await this.diary.sync(this.cannotPost ? { read: conn.read } : conn), { changed, posted } = result;
			if(changed) this.heard++; // so another device is there
			if(posted) this.posted = Date.now();
			if(!this.cannotPost) this.problem = null;
			return result;
		} catch(e) {
			this.problem = e.message;
			this.log(`Your other devices: ${e.message}`);
			// An account that may not post never will, but can still read.
			if(e.permanent && conn.post) this.cannotPost = true;
			this._soon(AGAIN);
			throw e;
		}
	}
	// Looks for news from other devices, but not all the time, and does not hold anybody up.
	async look() {
		if(this.diary.link && Date.now() - this.looked >= LOOK) await this._within(8000, false);
	}
	// holds: whether the program has to go on until then
	async _within(ms, holds) {
		let late;
		await Promise.race([this.sync().catch(() => {}), new Promise(resolve => { late = holds ? setTimeout(resolve, ms) : wait(ms, resolve); })]);
		clearTimeout(late); // or the program could not end before that
	}
	// Whether there is something that the others are to hear.
	get busy() { return !!this.diary.link && !!(this.timer || this.untold || this.active); }
	// Tells the others what they do not know yet, also if somebody still watches, and writes everything down.
	async close() {
		if(this.busy) await this._within(8000, true);
		clearTimeout(this.timer);
		await this.flush();
	}
}

module.exports = { Keeper };
