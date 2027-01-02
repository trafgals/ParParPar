"use strict";

// What somebody has watched, how far, and which libraries they have: kept on this
// device and, if they want that, the same on all of their devices. The devices tell
// each other with encrypted notes on Usenet. docs/dmid/PROTOCOL.md section 10.

const crypto = require('crypto');
const zlib = require('zlib');
const links = require('./link');
const { Sealer } = require('./seal');
const { Placer } = require('./poster');
const { oneLine } = require('./text');
const { isSound } = require('./media');
const numbered = require('./numbered');

const { LIMITS } = links;
const MAX_ENTRIES = 500;
const MAX_BYTES = 256 * 1024, MAX_TEXT = 4 * 1024 * 1024; // of a note, sealed and as text
const MAX_MORE = 10000;     // characters of what a note says besides its entries: it has to fit into every later one
const PAD = 8192;           // notes are filled up to a multiple of this, so that their size says little
const FORGET = 180 * 86400; // for so many seconds a note says that something was taken out
const STEPS = numbered.steps(65536);
const ID = /^[0-9a-f]{16}$/;

const now = () => Math.floor(Date.now() / 1000);
const whole = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max;

// How long something would be as text. What nests too deeply for that is too long.
const lengthOf = o => { try { return JSON.stringify(o).length; } catch(e) { return Infinity; } };

// Checks an entry of a note, which is untrusted input like a link. Returns null if it makes no
// sense. What it does not know stays in it, because newer versions on other devices may need it.
function checked(raw) {
	if(!raw || typeof raw !== 'object' || !whole(raw.time, 1e11)) return null;
	const { time, link: text, id, title, at, duration, done, sent, from, cover, ...rest } = raw, more = lengthOf(rest) <= 1000 ? rest : {};
	if(text === undefined) return typeof id === 'string' && ID.test(id) ? Object.assign(more, { id, time }) : null; // was taken out
	let link, picture = null;
	try { link = links.parseEither(text); } catch(e) { return null; }
	if(cover !== undefined) try { picture = links.parse(cover); } catch(e) { /* then without */ }
	const entry = { id: links.id(link), time, link: (link.library ? links.formatLibrary : links.format)(link),
		title: (typeof title === 'string' && oneLine(title).slice(0, LIMITS.maxTitle)) || (link.library ? oneLine(link.dn) || 'Library' : links.safeName(link)) };
	if(whole(at, 1e8) && at) entry.at = at;
	if(whole(duration, 1e8) && duration) entry.duration = duration;
	if(done === true) entry.done = true;
	if(whole(sent, 1e11) && sent) entry.sent = sent;
	if(typeof from === 'string' && ID.test(from)) entry.from = from;
	if(picture && picture.xl <= LIMITS.maxCover) entry.cover = links.format(picture);
	return Object.assign(more, entry);
}

// Reads a note: { entries, more }, or null if it is none.
function parseNote(plain) {
	if(plain.length < 5 || plain.length > MAX_BYTES) return null;
	const n = plain.readUInt32BE(0);
	if(n > plain.length - 4) return null;
	let raw;
	try { raw = JSON.parse(zlib.gunzipSync(plain.subarray(4, 4 + n), { maxOutputLength: MAX_TEXT }).toString('utf8')); } catch(e) { return null; }
	if(!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) return null;
	const { entries, ...rest } = raw, more = lengthOf(rest) <= MAX_MORE ? rest : typeof rest.move === 'string' && rest.move.length <= MAX_MORE ? { move: rest.move } : {};
	return { entries: entries.slice(0, MAX_ENTRIES * 4).map(checked).filter(Boolean), more };
}
const formatNote = note => packNote(note).plain;
// Returns { plain, entries }: the note, and which entries there was room for.
function packNote({ entries, more }) {
	for(let list = entries; ; list = list.slice(0, Math.floor(list.length * 0.9))) {
		const text = JSON.stringify(Object.assign({}, more, { entries: list.map(e => {
			if(!e.link) return e;
			const { id, ...rest } = e; // the link says it
			return rest;
		}) }));
		const data = zlib.gzipSync(text, { level: 9 }), length = Math.ceil((4 + data.length) / PAD) * PAD;
		if(length > MAX_BYTES && list.length) continue;
		const plain = Buffer.alloc(length);
		plain.writeUInt32BE(data.length, 0);
		data.copy(plain, 4);
		return { plain, entries: list };
	}
}

// Nobody wants to go on in the middle of a song, but of a book that is read to them.
const SONG = 600;
// How far somebody has got: { at, done }, or null if it is not worth remembering.
// at and duration in seconds.
function progressOf(at, duration) {
	if(!(duration > 0) || !(at >= 0)) return null;
	if(at >= duration - (duration > 60 ? Math.max(15, duration * 0.03) : duration * 0.1)) return { at: 0, done: true };
	return duration > 60 && at > 20 ? { at: Math.floor(at), done: false } : null;
}

const nameOf = link => crypto.createHash('sha256').update(link.sync).digest('hex').slice(0, 16);
const seriesOf = link => ({ sealer: new Sealer(link), type: 'n', steps: STEPS, end: LIMITS.maxNote + 1, open(number, plain) {
	const note = parseNote(plain);
	return note && Object.assign(note, { revision: number, plain });
} });

class Diary {
	// saved: what toJSON gave, or nothing
	// opts: onchange(), called after every change
	constructor(saved, opts) {
		const { entries, more, link, number, left } = saved || {};
		this.onchange = (opts && opts.onchange) || (() => {});
		this.entries = new Map();
		this.more = more && typeof more === 'object' ? more : {};
		for(const e of Array.isArray(entries) ? entries : []) {
			const entry = checked(e);
			if(entry) this.entries.set(entry.id, entry);
		}
		this.link = null;
		try { this.link = links.parseSync(link); } catch(e) { /* the devices are not connected */ }
		this.number = this.link && Number.isSafeInteger(number) ? number : -1; // of the newest note that is known
		this.left = Array.isArray(left) ? left.filter(l => typeof l === 'string').slice(-20) : []; // connections that were given up for another
		this.running = Promise.resolve();
	}
	toJSON() {
		return { entries: this._all(), more: this.more, link: this.link ? links.formatSync(this.link) : undefined, number: this.link ? this.number : undefined, left: this.left.length ? this.left : undefined };
	}

	// Takes over what was kept elsewhere, as toJSON gave it: what is later counts, and what is here stays.
	adopt(saved) {
		const { entries, link, number, left, more } = new Diary(saved);
		if(link && !this.link) Object.assign(this, { link, number, left, more });
		for(const [id, e] of entries) if(!this.entries.has(id) || this.entries.get(id).time < e.time) this.entries.set(id, e);
		this.onchange();
	}

	// What there is to write down, the latest first.
	_all() {
		const since = now() - FORGET;
		return [...this.entries.values()].filter(e => e.link || e.time > since).sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : 1)).slice(0, MAX_ENTRIES);
	}
	list() { return this._all().filter(e => e.link); }
	get(id) {
		const e = this.entries.get(id);
		return e && e.link ? e : null;
	}

	_put(entry) {
		const old = this.entries.get(entry.id);
		// Also right if the clock of this device is behind.
		entry.time = Math.max(now(), old ? old.time + 1 : 0);
		this.entries.set(entry.id, entry);
		this.onchange();
	}
	_about({ link, title, from, cover }) {
		const what = Object.assign({}, this.get(links.id(link))), text = (link.library ? links.formatLibrary : links.format)(link);
		return checked(Object.assign(what, { link: text, title: title || what.title, time: 0 }, from ? { from } : {}, cover ? { cover: links.format(cover) } : {}));
	}
	// A library was opened: { link, title, cover }.
	opened(what) {
		const old = this.get(links.id(what.link)), entry = this._about(what);
		if(!old || old.title !== entry.title || old.cover !== entry.cover) this._put(entry);
	}
	// Somebody has got so far in a file: { link, title, from, cover }. from: id of the library it is from.
	// Returns its entry, or null.
	watched(what, at, duration) {
		if(isSound(links.safeName(what.link)) && !(duration >= SONG)) return null;
		const id = links.id(what.link), old = this.get(id), progress = progressOf(at, duration);
		if(!(duration > 0) || !(at >= 0)) return old; // it is not known yet
		if(!progress && !old) return null;
		const entry = this._about(what), { at: next, done } = progress || { at: 0, done: old.done }, seen = !!progress && done;
		// Not for every second.
		if(old && !(seen && old.sent) && !!old.done === !!done && (old.at ? next && Math.abs(old.at - next) < 5 : !next)) return old;
		delete entry.at;
		delete entry.done;
		if(next) entry.at = next;
		if(done) entry.done = true;
		if(seen) delete entry.sent; // nobody waits for it any more
		entry.duration = Math.max(1, Math.round(duration));
		this._put(entry);
		return entry;
	}
	// The next part of a series: worth showing, although nobody has begun with it. The same as for watched.
	upNext(what) {
		if(!this.entries.has(links.id(what.link)) || !this.get(links.id(what.link))) this._put(this._about(what));
	}
	remove(id) { if(this.get(id)) this._put({ id }); }

	// Puts a file or a library at the top of the user's TV. The same as for watched. Whoever sends a film
	// that they have seen wants to see it again, so it has to be among those to go on with there.
	send(what) {
		const { done, ...entry } = this._about(what);
		this._put(Object.assign(entry, { sent: now() }));
	}
	// This is the TV, and somebody has opened it there.
	arrived(id) {
		const old = this.get(id);
		if(!old || !old.sent) return;
		const { sent, ...entry } = old, link = links.parseEither(old.link);
		// Nobody goes on with a song, so it would stay among what comes next for good.
		this._put(!link.library && !entry.at && !entry.done && isSound(links.safeName(link)) ? { id } : entry);
	}

	// Connects this device with others, or begins to: link is theirs. null: no longer.
	connect(link) {
		this.left = [];
		this._connect(link);
	}
	_connect(link) {
		const same = link && this.link && link.sync.equals(this.link.sync);
		if(!same) this.number = link && link.note ? link.note : -1;
		this.link = link;
		this.onchange();
	}
	// Connects with the devices that have this link. If this one is connected with others already,
	// it stays there, and tells those with the link to come there too. So it does not matter
	// which of two devices reads the code of the other.
	async meet(link, conn, opts) {
		if(!this.link || this.link.sync.equals(link.sync)) {
			this.connect(link);
			return this.sync(conn, opts);
		}
		if(!conn.post) throw new Error('To connect two devices, this one needs a news account that may post');
		const there = new Diary({ link: links.formatSync(link), more: { move: this.invitation() } });
		await there._sync(conn, Object.assign({ say: true }, opts));
		return this.sync(conn, opts);
	}
	// The link for the next device.
	invitation() { return this.link && links.formatSync(Object.assign({}, this.link, { note: Math.max(0, this.number) })); }

	// Takes over what is in a note. Returns whether anything was new.
	// keep: what goes along with the entries from now on, if it is not what the note says
	_take({ entries, more, revision }, keep) {
		let changed = false;
		for(const e of entries) {
			const mine = this.entries.get(e.id);
			// Of two at the same time that in the note counts, so that all devices end up with the same.
			if(mine && (mine.time > e.time || JSON.stringify(mine) === JSON.stringify(e))) continue;
			this.entries.set(e.id, e);
			changed = true;
		}
		if(revision > this.number || changed) {
			this.number = Math.max(this.number, revision);
			this.more = keep || more;
			this.onchange();
		}
		return changed;
	}
	// Where a note says that the devices have moved to, or null.
	_moved({ more }) {
		let to = null;
		try { to = links.parseSync(more.move); } catch(e) { return null; }
		// Not back, or two that send each other away would never stop.
		return to.sync.equals(this.link.sync) || this.left.includes(nameOf(to)) ? null : to;
	}
	// Whether this device knows something that the note does not say. If there is no room for all
	// of it, the oldest does not count, or there would be another note every time.
	_ahead(note) {
		const there = new Map(note ? note.entries.map(e => [e.id, e.time]) : []);
		return packNote({ entries: this._all(), more: this.more }).entries.some(e => !there.has(e.id) || there.get(e.id) < e.time);
	}

	// Reads the newest note, and posts one if this device has something to add. One after the other.
	//   conn: see Placer; only reads if it has no `post`. opts: signal
	// Resolves to { changed, posted, told }: whether something new came, how many notes were posted, and
	// whether the newest note says all that this device knows.
	sync(conn, opts) {
		const next = this.running.then(() => this._sync(conn, opts || {}));
		this.running = next.catch(() => {});
		return next;
	}
	async _sync(conn, opts) {
		const { signal, say } = opts, { link } = this; // say: post even if it is no news
		if(!link) return { changed: false, posted: 0, told: false };
		const series = seriesOf(link), look = from => numbered.newest(series, conn.read, { from: Math.max(0, from), signal });
		const { more } = this; // which says where to go, if that is what has to be told
		let note = await look(this.number), changed = false, posted = 0, told = !say;
		const take = n => {
			note = n;
			changed = this._take(n, say && more) || changed;
			if(say) told = JSON.stringify(n.more) === JSON.stringify(more);
		};
		if(note) {
			take(note);
			const to = this._moved(note);
			if(to && !say) {
				this.left = [...this.left, nameOf(link)].slice(-20);
				this._connect(to);
				const there = await this._sync(conn, opts);
				return Object.assign(there, { changed: changed || there.changed });
			}
		}
		const result = () => ({ changed, posted, told: told && this.link === link && !this._ahead(note) });
		if(!conn.post) return result();
		const placer = new Placer(link, Object.assign({ priority: 1 }, conn, { signal, posting: { from: conn.posting.from, groups: link.groups } }));
		for(let n = Math.max(this.number, note ? note.revision : -1) + 1, refused = 0; this.link === link && (!told || this._ahead(note));) {
			if(say && posted >= 8) throw new Error('The other devices are too busy. Try again in a moment');
			if(n > LIMITS.maxNote) throw new Error('This connection between devices is used up. Begin a new one in the settings');
			const plain = formatNote({ entries: this._all(), more: this.more });
			try { await placer.copies('n', n, plain, 1, new Set()); } catch(e) {
				// Another device was quicker, or its Message-IDs are used up. What it says must not get
				// lost behind the next one, above all not that the devices have moved.
				if(!e.refused || ++refused >= 8) throw e;
				const theirs = await look(n);
				if(this.link !== link) break;
				if(theirs && theirs.revision >= n) take(theirs);
				n = Math.max(n, theirs ? theirs.revision : 0) + 1;
				continue;
			}
			refused = 0;
			posted++;
			// Two devices may have done so at the same time. What counts is what the others see.
			const seen = await look(n);
			if(!seen || seen.revision < n) throw new Error('The note was posted, but cannot be read');
			if(this.link !== link) break;
			take(seen);
			n = seen.revision + 1;
		}
		return result();
	}
}

// A new connection between devices. groups: the newsgroups for the notes
const newLink = groups => ({ v: links.VERSION, sync: crypto.randomBytes(32), groups, note: 0 });

module.exports = { Diary, newLink, parseNote, formatNote, progressOf, MAX_ENTRIES };
