"use strict";

// The owner's side of a library on the drive: what is pasted into its folders there is moved into the library.
//
// While it is written, it goes to a folder on this computer. Only then is it uploaded, read back, compared and
// deleted here, by ../move.js. So a program that has written a file is told the truth: a complete copy is there
// at any time, first on this computer and then on Usenet, and whoever cuts and pastes can delete the original.
// If the program ends in between, the next one finds what is left and goes on.
//
// Files can be put into the folders of the library that were moved into it, and into new ones. What is in a
// folder that the library gets from where it is (`dmid library folder`), or on the news server already, cannot be
// changed here.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const curate = require('../curate');
const mover = require('../move');
const tree = require('../tree');
const { walk, LITTER, OURS } = require('../folders');
const { DriveError, NO, hash, numberOf } = require('./volume');

const CLOSED = 30000;          // how long a file is left alone after the last program has closed it, ms
const QUIET = mover.QUIET;     // the same if nobody can say whether a program still has it open
const SETTLE = 3000;           // without closing, a file with all of its bytes is finished after this time, ms
const GAP = 5 * 60000;         // between two moves. Each one is a new list, and there can only be so many
const BATCH = { bytes: 64e9, age: 3600000 }; // so much, or something so old, is moved while more is still coming
const RESERVE = 1 << 30;       // of the disk, always left free
const SYNC_FROM = 8 << 20;     // files from this size on are written to the disk before they count as finished
const REMEMBER = 3600000;      // how long a program can go on with a file that it has open after that was moved, ms
const READ_AGAIN = 2000;       // the folders on this computer, because others can change them too, ms
const TRIES = 3;               // so many moves have to fail before nobody waits for room any more
const PART = /\.dmid-[0-9a-f]{8}\.part$/i;

const folded = name => name.normalize('NFC').toUpperCase();
const join = (folder, name) => folder ? `${folder}/${name}` : name;
const above = p => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const nameOf = p => p.slice(p.lastIndexOf('/') + 1);
const rootOf = p => p.split('/', 1)[0];
const gone = e => e.code === 'ENOENT' || e.code === 'ENOTDIR';
const no = (what, message) => new DriveError(message, NO[what]);
const secondsOf = ms => Math.max(0, Math.floor(ms / 1000)) * 1000; // the list of a library knows no more
const isUnfinished = p => mover.UNFINISHED.test(nameOf(p));
const isLitter = p => LITTER.test(nameOf(p)); // what systems leave in folders. It is never uploaded
// Whether the disk of this computer can have a file with that name
const fits = name => process.platform !== 'win32' || require('./windows').shown(name) === name;

// Adds a part to the parts of a file that were written: [[from, to]], in order
function cover(parts, from, to) {
	if(from >= to) return parts;
	const out = [];
	for(const [a, b] of parts) {
		if(b < from || a > to) out.push([a, b]);
		else [from, to] = [Math.min(a, from), Math.max(b, to)];
	}
	out.push([from, to]);
	return out.sort((a, b) => a[0] - b[0]);
}
const isComplete = w => !w.size || (w.parts.length === 1 && w.parts[0][0] === 0 && w.parts[0][1] >= w.size);

// Only one program at a time may look after what waits in a folder. Resolves to a function that lets go of it.
async function claim(dir) {
	const name = 'dmid-' + crypto.createHash('sha256').update(dir).digest('hex').slice(0, 24), at = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
	for(let tries = 0; ; tries++) {
		const server = net.createServer(s => s.destroy());
		try {
			await new Promise((resolve, reject) => { server.once('error', reject); server.listen(at, resolve); });
			server.unref();
			return () => new Promise(resolve => server.close(resolve));
		} catch(e) {
			if(e.code !== 'EADDRINUSE') throw e;
			const alive = process.platform === 'win32' || await new Promise(resolve => {
				const s = net.connect(at, () => { s.destroy(); resolve(true); });
				s.on('error', () => resolve(false));
			});
			if(alive || tries > 2) throw new DriveError('Another DMID has this library open for pasting already');
			await fs.promises.unlink(at).catch(() => {}); // of a program that has crashed
		}
	}
}

class Intake {
	// opts: folder:  where files wait until they are uploaded, in a folder of their own. If missing: beside the library file
	//       log(text), onchange(): something about status() is different
	//       closed, quiet, settle, gap, batch, reserve, free(dir): see above, for tests
	// Rejects if nothing can be written there.
	static async open(libFile, opts) {
		const it = new Intake(libFile, opts || {});
		it.release = await claim(it.folder);
		try { await it._begin(); } catch(e) {
			await it.release();
			throw e;
		}
		return it;
	}
	constructor(libFile, opts) {
		this.libFile = path.resolve(libFile);
		// Never the folder itself that somebody has chosen: what is in there would be uploaded and deleted.
		this.folder = path.join(path.resolve(opts.folder || path.dirname(this.libFile)), path.basename(this.libFile) + '.drive');
		this.log = opts.log || (() => {});
		this.onchange = opts.onchange || (() => {});
		const { closed = CLOSED, quiet = QUIET, settle = SETTLE, gap = GAP, batch = BATCH, reserve = RESERVE } = opts;
		Object.assign(this, { closed, quiet, settle, gap, batch, reserve });
		this.free = opts.free || (async dir => { const s = await fs.promises.statfs(dir); return s.bavail * s.bsize; });
		this.shelf = null;         // the library on the drive, see libraries.js, while there is one
		this.roots = new Map();    // the topmost folders: name -> { name, dir, open: can be written to, known: is in the library file }
		this.folders = new Map();  // what was read of the disk: path -> { names: Map name -> { seq, name, disk, born, gone }, read }
		this.seq = 0;
		this.idents = new Map();   // path -> { id, number, gone }
		this.paths = new Map();    // id as text -> path
		this.touched = new Map();  // path of a folder -> when something in it came or went
		this.writing = new Map();  // path -> a file that is not finished, see _start
		this.files = new Map();    // path -> { since, last, size, quiet }: finished, to be moved
		this.made = new Map();     // path -> when: folders that are new since the last move
		this.creating = new Set();
		this.spaces = new Map();   // folder -> { at, free }
		this.promised = 0;         // bytes that have got their room, and are being written
		this.moving = null;        // the topmost folders that are being moved now. What is in them stays as it is
		this.unsure = null;        // the files of a move that has failed, until the drive knows the newest list: they may be in it
		this.lookAt = 0;           // when to look for it again
		this.taking = null;        // the files that are moved now, as in `files`
		this.stuck = new Map();    // file on the disk -> why it was not moved
		this.leftovers = [];       // files that were not finished when an earlier program ended
		this.short = false;        // somebody waits for room
		this.tries = 0;            // how many moves have failed one after the other
		this.notBefore = this.lastMove = this.clock = 0;
		this.problem = '';
		this.closing = new AbortController();
	}

	async _begin() {
		const lib = await this._readRoots();
		const inside = curate.check(lib, path.dirname(this.libFile)).folders.find(f => curate.isWithin(this.folder, f.dir));
		if(inside) throw new DriveError(`Files that wait to be uploaded cannot be in ${this.folder}, because that is in the folder "${inside.name}" of the library. Choose another folder for them`);
		// What an earlier program has left.
		const now = Date.now();
		for(const r of this.roots.values()) if(r.open && fs.existsSync(r.dir)) {
			const own = this._isOwn(r);
			for await (const e of walk([{ name: r.name, dir: r.dir, moved: true }])) if(!e.folder) this.files.set(join(e.path, e.name), { since: now, last: own ? 0 : now, size: e.size, quiet: own ? 0 : this.quiet });
			for(const name of await fs.promises.readdir(r.dir, { recursive: true })) if(PART.test(name)) this._unfinished(path.join(r.dir, name));
		}
		this.timer = setInterval(() => this._tick(), Math.min(1000, this.settle));
		this.timer.unref();
	}
	_unfinished(file) {
		this.leftovers.push(file);
		this.log(`${file} was not finished when the drive was closed. It is not uploaded. If you do not have it elsewhere, take the end off its name and look at it.`);
	}
	_isOwn(root) { return root.dir.startsWith(this.folder + path.sep); }
	async _readRoots() {
		const lib = await curate.load(this.libFile), roots = new Map(), dirs = new Set(), names = new Set();
		this.libTime = (await fs.promises.stat(this.libFile)).mtimeMs;
		for(const { name, dir, moved } of curate.check(lib, path.dirname(this.libFile)).folders) {
			roots.set(name, { name, dir, open: moved, known: true });
			dirs.add(dir);
			names.add(folded(name));
		}
		// New ones that the library file does not know yet
		for(const e of await fs.promises.readdir(this.folder, { withFileTypes: true }).catch(e => { if(gone(e)) return []; throw e; })) {
			const name = e.name.normalize('NFC'), dir = path.join(this.folder, e.name);
			if(e.isDirectory() && tree.isName(name) && !dirs.has(dir) && !names.has(folded(name))) roots.set(name, { name, dir, open: true, known: false });
		}
		// One that was made just now
		for(const r of this.roots.values()) if(!r.known && !dirs.has(r.dir) && !roots.has(r.name) && fs.existsSync(r.dir)) roots.set(r.name, r);
		this.roots = roots;
		return lib;
	}
	// The library as it is on the drive now, or null
	attach(shelf) {
		this.shelf = shelf;
		this.idents.clear();
		this.paths.clear();
	}
	// Finishes what can be finished, and lets go of the folder. A move that is running has to be stopped before.
	async close() {
		clearInterval(this.timer);
		this.closing.abort();
		await this.detach();
		if(this.release) await this.release();
		this.release = null;
	}
	// The drive was closed. What was still being written then is only a part of something, however it looks.
	async detach() {
		for(const w of [...this.writing.values()]) {
			if(w.removed) continue;
			if(!w.writers && !w.blocked && isComplete(w)) {
				await this._finish(w).catch(e => this.log(`${w.path}: ${e.message}`));
				continue;
			}
			w.removed = true;
			await w.ready.catch(() => {});
			while(w.busy.size) await Promise.allSettled([...w.busy]);
			if(!w.fd) continue;
			await w.fd.close().catch(() => {});
			w.fd = null;
			this.writing.delete(w.path);
			this._leave(w.path);
			this._unfinished(w.temp);
		}
		this.onchange();
	}

	// --- Where things are

	// Whether something can be put into this folder of the library
	isOpen(p) {
		const r = this.roots.get(rootOf(p));
		return !!r && r.open;
	}
	// What is being moved into the library cannot be changed any more.
	isFrozen(p) {
		if(this.unsure && this.unsure.has(p)) return true;
		return !!this.moving && this.moving.has(rootOf(p)) && !isLitter(p) && !this.files.has(p) && !this.writing.has(p) && !this.made.has(p);
	}
	_disk(p) {
		const [first, ...rest] = p.split('/'), root = this.roots.get(first);
		if(!root) return null;
		let dir = root.dir, at = first;
		for(const name of rest) {
			const f = this.folders.get(at), e = f && f.names.get(name);
			dir = path.join(dir, e ? e.disk : name);
			at += '/' + name;
		}
		return dir;
	}
	// The other way round, or null
	_path(file) {
		for(const r of this.roots.values()) if(file.startsWith(r.dir + path.sep)) return `${r.name}/${file.slice(r.dir.length + 1).split(path.sep).join('/').normalize('NFC')}`;
		return null;
	}
	_stamp() { return this.clock = Math.max(Date.now(), this.clock + .001); }
	_touch(p) { this.touched.set(p, this._stamp()); }

	// The entries of a folder that are on this computer. Others can change that too, so it is read again from time to time.
	async _folder(p) {
		let f = this.folders.get(p);
		if(!f) this.folders.set(p, f = { names: new Map(), read: 0, reading: null });
		if(Date.now() - f.read > READ_AGAIN) {
			if(!f.reading) f.reading = this._read(p, f).finally(() => { f.reading = null; });
			await f.reading;
		}
		return f;
	}
	async _read(p, f) {
		const began = Date.now(), found = new Map();
		if(!p) {
			for(const r of this.roots.values()) if(r.open && fs.existsSync(r.dir)) found.set(r.name, r.name);
		} else for(const e of await fs.promises.readdir(this._disk(p), { withFileTypes: true }).catch(e => { if(gone(e)) return []; throw e; })) {
			const name = e.name.normalize('NFC');
			if((e.isFile() || e.isDirectory()) && !PART.test(name) && tree.isName(name)) found.set(name, e.name);
		}
		for(const e of f.names.values()) {
			if(found.has(e.name)) {
				e.gone = undefined;
				found.delete(e.name);
			} else if(e.gone === undefined && e.born < began && !this.writing.has(join(p, e.name))) e.gone = this.shelf ? this.shelf.changes : 0;
		}
		for(const [name, disk] of found) this._enter(f, name, disk);
		f.read = Date.now();
	}
	_enter(f, name, disk) {
		f.names.delete(name); // so that it comes last
		f.names.set(name, { seq: ++this.seq, name, disk: disk || name, born: Date.now(), gone: undefined });
	}
	_leave(p) {
		const f = this.folders.get(above(p));
		if(f) f.names.delete(nameOf(p));
	}

	// The node of a file or folder that is on this computer, or null
	async node(p) {
		const w = this.writing.get(p);
		if(w) return this._node(p, { folder: false, size: w.size, time: secondsOf(w.time), changed: w.changed, writable: true });
		const file = this._disk(p), st = file && this.isOpen(p) && await fs.promises.lstat(file).catch(e => { if(gone(e)) return null; throw e; });
		if(!st || !(st.isFile() || st.isDirectory())) return null;
		const time = secondsOf(st.mtimeMs);
		if(st.isDirectory()) return this._node(p, { folder: true, size: 0, time, changed: Math.max(st.mtimeMs, this.touched.get(p) || 0), writable: true });
		return this._node(p, { folder: false, size: st.size, time, changed: Math.max(st.mtimeMs, st.ctimeMs), writable: !this.isFrozen(p) });
	}
	_node(p, what) {
		let own = this.idents.get(p);
		if(!own) {
			// The number is that which it has in the list of the library later on.
			let h = hash('item', p);
			const id = Buffer.alloc(35);
			this.shelf.key.copy(id);
			id[16] = 2;
			for(;; h = crypto.randomBytes(16)) { // if the first one went on to another name with the file
				h.copy(id, 23, 0, 12);
				if(!this.paths.has(id.toString('hex'))) break;
			}
			this.idents.set(p, own = { id, number: numberOf(Buffer.concat([this.shelf.key, h])), gone: 0 });
			this.paths.set(id.toString('hex'), p);
		}
		return Object.assign({ id: own.id, number: own.number, shelf: this.shelf, path: p, local: true }, what);
	}
	// What has this id, which may be in the library by now
	async byId(id, signal) {
		const p = this.paths.get(id.toString('hex'));
		if(p === undefined) return null;
		const node = await this.shelf.at(p, signal);
		return node && Object.assign(node, { id, number: this.idents.get(p).number });
	}

	// What has this name in a folder, or null
	async find(folder, name, { anyCase }) {
		if(folder && !this.isOpen(folder)) return null;
		const { names } = await this._folder(folder), own = name.normalize('NFC');
		let e = names.get(own);
		if((!e || e.gone !== undefined) && anyCase) e = [...names.values()].find(e => e.gone === undefined && folded(e.name) === folded(name));
		if(!e || e.gone !== undefined) return null;
		return this.node(join(folder, e.name));
	}
	// The entries of a folder behind that with the number `after` that are not in this list of the library: { entries, end }
	async entries(folder, after, count, tree, signal) {
		const entries = [];
		if(folder && !this.isOpen(folder)) return { entries, end: true };
		const f = await this._folder(folder), any = tree && (!folder || await tree.find(above(folder), nameOf(folder), { signal }));
		for(const e of [...f.names.values()]) {
			if(e.seq <= after) continue;
			if(any) {
				if(e.tree !== tree) Object.assign(e, { listed: !!await tree.find(folder, e.name, { signal }), tree });
				if(e.listed) continue;
			}
			// Since somebody began to read this folder, it can have gone into the library.
			const node = await this.shelf.at(join(folder, e.name), signal);
			if(!node) continue;
			if(entries.length === count) return { entries, end: false };
			entries.push({ name: e.name, node, next: e.seq });
		}
		return { entries, end: true };
	}
	// Forgets what nobody can need any more.
	_forget() {
		const now = Date.now(), { changes } = this.shelf || { changes: 0 };
		for(const f of this.folders.values()) for(const e of f.names.values()) if(e.gone !== undefined && changes - e.gone > 5) f.names.delete(e.name);
		for(const [p, own] of this.idents) if(own.gone && now - own.gone > REMEMBER) {
			this.idents.delete(p);
			this.paths.delete(own.id.toString('hex'));
		}
	}

	// --- Changes

	// Whether something that is there can be changed: it is neither in the library nor on its way there.
	async _check(p, signal) {
		if(!this.isOpen(p)) throw no('readOnly', `${p} cannot be changed here`);
		if(this.isFrozen(p)) throw no('busy', `${p} is being moved into the library`);
		if(await this.shelf.published(p, signal)) throw no('readOnly', `${p} is in the library already`);
	}
	async create(folder, name, { folder: isFolder, writer, verifier, signal }) {
		name = name.normalize('NFC');
		const p = join(folder, name);
		if(!tree.isPath(p) || !tree.isName(name) || OURS.test(name) || !fits(name)) throw no('name', `"${name}" cannot be the name of something in a library`);
		if(!folder && !isFolder) throw no('readOnly', 'Files have to be put into a folder of the library');
		if(folder && !this.isOpen(folder)) throw no('readOnly', `Nothing can be put into ${folder}`);
		const w = this.writing.get(p);
		if(w && verifier && w.verifier && w.verifier.equals(verifier)) return this.node(p);
		const exists = () => no('exists', `There is a ${name} already`), key = join(folder, folded(name));
		if(this.creating.has(key)) throw exists();
		this.creating.add(key);
		try {
			if(await this.shelf.find(folder ? { path: folder } : this.shelf.top, name, { anyCase: true, signal })) throw exists();
			if(!folder && [...this.roots.keys()].some(n => folded(n) === folded(name))) throw exists();
			if(isFolder) {
				if(folder) await fs.promises.mkdir(path.join(await this._makeFolder(folder), name)).catch(e => { if(e.code !== 'EEXIST') throw e; });
				else {
					const dir = path.join(this.folder, name);
					await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
					this.roots.set(name, { name, dir, open: true, known: false });
				}
				this.made.set(p, Date.now());
			} else {
				const w = this._start(p, async w => {
					// A folder that is empty after a move is taken away, perhaps just now.
					for(let tries = 0; ; tries++) try {
						w.temp = this._part(await this._makeFolder(folder), name);
						return await fs.promises.open(w.temp, 'wx+', 0o600);
					} catch(e) { if(!gone(e) || tries > 2) throw e; }
				});
				w.verifier = verifier;
				if(writer) w.writers++;
				await w.ready;
			}
			this._enter(await this._folder(folder), name);
			this._touch(folder);
			return await this.node(p);
		} catch(e) { throw this._plain(e); } finally { this.creating.delete(key); }
	}
	_part(dir, name) {
		while(Buffer.byteLength(name) > 230) name = [...name].slice(0, -1).join('');
		return path.join(dir, `${name}.dmid-${crypto.randomBytes(4).toString('hex')}.part`);
	}
	// The folder on the disk. One that is only in the library is made again.
	async _makeFolder(p) {
		const root = this.roots.get(rootOf(p)), dir = this._disk(p);
		await fs.promises.mkdir(root.dir, { recursive: this._isOwn(root), mode: 0o700 }).catch(e => {
			if(e.code === 'EEXIST') return;
			throw gone(e) ? new DriveError(`${root.dir}, where files for "${root.name}" wait until they are uploaded, is not there. Is its disk missing?`) : e;
		});
		await fs.promises.mkdir(dir, { recursive: true });
		return dir;
	}
	_plain(e) {
		if(e.code === 'ENOSPC' || e.code === 'EDQUOT') return no('full', `The disk with ${this.folder} is full`);
		if(e.code === 'ENAMETOOLONG') return no('name', 'This name is too long');
		return e;
	}

	// A file that is being written, under another name on the disk so that nobody takes it for finished.
	//   ready: resolves when it is open. writers: how many programs have it open, as far as somebody says so
	//   parts: what of it was written. dirty: whether something of that is not on the disk for sure
	//   mtime: the time that a program gave it, or null. waits: how many writes wait for room. blocked: whether the last one did
	_start(p, open) {
		const now = Date.now(), w = { path: p, temp: null, fd: null, size: 0, parts: [], time: now, changed: this._stamp(), mtime: null, since: now, last: now, writers: 0, busy: new Set(), dirty: false, waits: 0, blocked: false, finishing: null, removed: false, by: 'quiet' };
		this.writing.set(p, w);
		this.onchange();
		w.ready = open(w).then(fd => { w.fd = fd; }, e => {
			if(this.writing.get(w.path) === w) this.writing.delete(w.path);
			this.onchange();
			throw e;
		});
		w.ready.catch(() => {});
		return w;
	}
	// The file as one that is being written. One that was finished before is opened again.
	async _open(p, signal) {
		for(;;) {
			const w = this.writing.get(p);
			if(w && w.finishing) await w.finishing.catch(() => {});
			else if(w) {
				await w.ready;
				return w;
			} else break;
		}
		await this._check(p, signal);
		if(this.writing.has(p)) return this._open(p, signal); // meanwhile
		const before = this.files.get(p), w = this._start(p, async w => {
			const file = this._disk(p), st = await fs.promises.lstat(file).catch(e => { throw gone(e) ? no('gone', `${p} is not there any more`) : e; });
			if(!st.isFile()) throw no('readOnly', `${p} is a folder`);
			w.temp = this._part(path.dirname(file), path.basename(file));
			await fs.promises.rename(file, w.temp);
			Object.assign(w, { size: st.size, parts: cover([], 0, st.size), time: st.mtimeMs, mtime: st.mtimeMs, since: before ? before.since : w.since });
			return fs.promises.open(w.temp, 'r+');
		});
		await w.ready;
		return w;
	}
	async _change(w, fn) {
		const now = fn();
		w.busy.add(now);
		try { return await now; } catch(e) { throw this._plain(e); } finally {
			w.busy.delete(now);
			w.last = Date.now();
			w.changed = this._stamp();
		}
	}
	async open(p, signal) {
		const w = await this._open(p, signal);
		w.writers++;
	}
	async shut(p) {
		const w = this.writing.get(p);
		if(!w || --w.writers > 0) return;
		w.writers = 0;
		w.by = 'closed';
		await this._finish(w);
	}
	async write(p, offset, data, { patience, signal }) {
		const w = await this._open(p, signal);
		if(!data.length) return;
		w.waits++;
		w.blocked = true;
		try { await this._room(p, data.length, patience, signal); } finally {
			w.waits--;
			w.last = Date.now();
		}
		const written = () => {
			const known = this.spaces.get(this.roots.has(rootOf(w.path)) && this.roots.get(rootOf(w.path)).dir);
			this.promised -= data.length;
			if(known) known.free -= data.length;
		};
		if(w.removed || !w.fd) {
			written();
			throw no('gone', `${w.path} is not there any more`);
		}
		w.blocked = false;
		await this._change(w, async () => {
			const at = offset === null ? w.size : offset, end = at + data.length, before = w.size;
			w.size = Math.max(before, end);
			w.dirty = true;
			try {
				for(let done = 0; done < data.length;) done += (await w.fd.write(data, done, data.length - done, at + done)).bytesWritten;
			} catch(e) {
				w.size = (await w.fd.stat()).size;
				throw e;
			}
			w.parts = cover(w.parts, at, end);
			w.time = Date.now();
			if(!w.writers) w.mtime = null; // Windows keeps the time that somebody has set
		}).finally(written);
	}
	async resize(p, size, signal) {
		const w = await this._open(p, signal);
		if(size > w.size) {
			// Nothing that could go away meanwhile makes room for as much as this.
			const waiting = this._leaving().reduce((n, f) => n + f.size, 0);
			if(size - w.size > await this._space(p) + waiting - this.reserve) throw no('full', `There is no room for ${p} on this computer until it is uploaded`);
		}
		await this._change(w, async () => {
			await w.fd.truncate(size);
			w.parts = size < w.size ? w.parts.filter(([a]) => a < size).map(([a, b]) => [a, Math.min(b, size)]) : w.parts;
			// Whoever has the file open says when it is finished. Otherwise it is not before all of it was written.
			w.size = size;
			w.dirty = true;
			w.time = Date.now();
		});
	}
	async setTime(p, time, signal) {
		const w = this.writing.get(p);
		if(w && !w.finishing) {
			w.time = w.mtime = time;
			w.last = Date.now();
			w.changed = this._stamp();
			return;
		}
		const node = await this.node(p);
		if(node && !node.folder) await this._check(p, signal);
		// The times of a folder are of no importance, so nothing fails because of them.
		await fs.promises.utimes(this._disk(p), new Date(), time / 1000).catch(e => { if(node && !node.folder) throw e; });
		const f = this.files.get(p);
		if(f) f.last = Date.now();
	}
	async sync(p) {
		const w = this.writing.get(p);
		if(!w || !w.dirty || w.finishing) return;
		await this._change(w, async () => {
			w.dirty = false;
			await w.fd.datasync().catch(e => { w.dirty = true; throw e; });
		});
	}

	// Gives a file its name on the disk. From then on it can be moved into the library.
	_finish(w) {
		if(!w.finishing) w.finishing = (async () => {
			await w.ready;
			while(w.busy.size) await Promise.allSettled([...w.busy]);
			if(w.removed) return;
			if(w.dirty && w.size >= SYNC_FROM) await w.fd.datasync();
			if(w.mtime !== null) await w.fd.utimes(new Date(), w.mtime / 1000);
			await w.fd.close();
			w.fd = null;
			const file = this._disk(w.path);
			for(let tries = 0; ; tries++) try {
				await fs.promises.rename(w.temp, file);
				break;
			} catch(e) { // on Windows, virus scanners open every new file for a moment
				if(tries > 30 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
				await sleep(100);
			}
			this.writing.delete(w.path);
			if(!isLitter(w.path)) this.files.set(w.path, { since: w.since, last: Date.now(), size: w.size, quiet: w.by === 'closed' ? this.closed : this.quiet });
			this.stuck.delete(file);
			const f = this.folders.get(above(w.path)), e = f && f.names.get(nameOf(w.path));
			if(e) e.born = Date.now();
			this.onchange();
		})().catch(async e => {
			// It stays as it is, and is tried again.
			if(!w.fd) w.fd = await fs.promises.open(w.temp, 'r+').catch(() => null);
			w.last = Date.now();
			w.finishing = null;
			throw e;
		});
		return w.finishing;
	}
	async _tick() {
		if(this.ticking) return;
		this.ticking = true;
		try {
			for(const w of [...this.writing.values()]) {
				if(w.writers || w.waits || w.busy.size || w.finishing || !w.fd) continue;
				const idle = Date.now() - w.last;
				// One with gaps, whose program has not said that it is done, is most likely a copy that has got stuck.
				const time = isComplete(w) && !w.blocked ? w.dirty ? 5 * this.settle : this.settle : w.dirty || w.blocked ? 10 * this.quiet : this.quiet;
				if(idle >= time) await this._finish(w).catch(e => this.log(`${w.path}: ${e.message}`));
			}
			if(!this.moving && Date.now() > this.lookAt) await this._makeSure();
			// Somebody else may have put another folder into the library.
			if(!this.moving && (await fs.promises.stat(this.libFile)).mtimeMs !== this.libTime) await this._readRoots();
		} catch(e) { this.log(e.message); } finally { this.ticking = false; }
	}

	async _isRemovable(p, signal) {
		while(this.writing.has(p) && this.writing.get(p).finishing) await this.writing.get(p).finishing.catch(() => {});
		await this._check(p, signal);
		if(!p.includes('/') && this.roots.get(p).known) throw no('readOnly', `${p} is a folder of the library`);
		const node = await this.node(p);
		if(!node) throw no('gone', `${p} is not there any more`);
		return node;
	}
	async canRemove(p, signal) {
		const node = await this._isRemovable(p, signal);
		if(node.folder && [...(await this._folder(p)).names.values()].some(e => e.gone === undefined)) throw no('notEmpty', `${p} is not empty`);
	}
	async remove(p, signal) {
		const node = await this._isRemovable(p, signal), w = this.writing.get(p);
		if(w) {
			w.removed = true;
			await w.ready;
			while(w.busy.size) await Promise.allSettled([...w.busy]);
			if(w.fd) await w.fd.close();
			w.fd = null;
			await fs.promises.unlink(w.temp);
			this.writing.delete(p);
		} else if(node.folder) {
			await fs.promises.rmdir(this._disk(p)).catch(e => { throw ['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(e.code) ? no('notEmpty', `${p} is not empty`) : e; });
			if(!p.includes('/')) this.roots.delete(p);
			this.folders.delete(p);
		} else await fs.promises.unlink(this._disk(p));
		this.files.delete(p);
		this.made.delete(p);
		this._leave(p);
		this._touch(above(p));
		this.onchange();
	}
	async rename(from, folder, name, { replace, signal }) {
		name = name.normalize('NFC');
		const to = join(folder, name), node = await this._isRemovable(from, signal);
		if(to === from) return;
		if(!tree.isPath(to) || !tree.isName(name) || OURS.test(name) || !fits(name)) throw no('name', `"${name}" cannot be the name of something in a library`);
		if(!folder && !node.folder) throw no('readOnly', 'Files have to be in a folder of the library');
		if(folder && !this.isOpen(folder)) throw no('readOnly', `Nothing can be put into ${folder}`);
		if((to + '/').startsWith(from + '/')) throw no('name', 'A folder cannot be put into itself');
		const there = await this.shelf.find(folder ? { path: folder } : this.shelf.top, name, { anyCase: true, signal });
		if(there && there.path !== from) {
			if(!replace || there.folder || node.folder) throw no('exists', `There is a ${name} already`);
			await this._isRemovable(there.path, signal);
		} else if(!there && !folder && [...this.roots.keys()].some(n => n !== from && folded(n) === folded(name))) throw no('exists', `There is a ${name} already`);
		// What is written to in a folder has to be finished first, because it cannot be found any more afterwards.
		for(const w of [...this.writing.values()]) if(node.folder && w.path.startsWith(from + '/')) {
			if(w.writers) throw no('busy', `${w.path} is still open`);
			await this._finish(w);
		}
		const target = folder ? path.join(await this._makeFolder(folder), name) : path.join(this.folder, name), w = this.writing.get(from);
		const disk = async dir => (await fs.promises.stat(dir)).dev, other = () => no('otherDisk', `${folder} is on another disk`);
		if(w) while(w.busy.size) await Promise.allSettled([...w.busy]);
		if(await disk(path.dirname(w ? w.temp : this._disk(from))) !== await disk(path.dirname(target))) throw other();
		// Only now, when little can go wrong any more
		if(there && there.path !== from) await this.remove(there.path, signal);
		if(!w) await fs.promises.rename(this._disk(from), target).catch(e => { throw e.code === 'EXDEV' ? other() : ['EPERM', 'EACCES', 'EBUSY'].includes(e.code) ? no('busy', `${from} is in use`) : e; });

		// From here on without a pause, so that nobody sees only a part of it.
		const now = Date.now(), moved = p => p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : null;
		for(const map of [this.files, this.made, this.writing, this.folders, this.touched, this.idents]) for(const [p, what] of [...map]) {
			const other = moved(p);
			if(other === null) continue;
			map.delete(p);
			if(map === this.idents) {
				// Whoever had asked for the new name before
				const before = map.get(other);
				if(before) this.paths.delete(before.id.toString('hex'));
				this.paths.set(what.id.toString('hex'), other);
			}
			if(map === this.files) what.last = now;
			if(map === this.writing) what.path = other;
			map.set(other, map === this.made ? now : what);
		}
		if(!from.includes('/')) this.roots.delete(from);
		if(!folder) this.roots.set(name, { name, dir: target, open: true, known: false });
		if(node.folder && !this.made.has(to)) this.made.set(to, now);
		this._leave(from);
		this._enter(await this._folder(folder), name);
		this._touch(above(from));
		this._touch(folder);
		this.onchange();
	}

	// The bytes of a file, or null if it is not on this computer any more
	async read(p, offset, length) {
		const w = this.writing.get(p);
		if(w) await w.ready;
		let fd = w && w.fd, own = null;
		if(!fd) {
			fd = own = await fs.promises.open(w ? w.temp : this._disk(p), 'r').catch(e => { if(gone(e)) return null; throw e; });
			if(!fd) return this.writing.has(p) && this.writing.get(p) !== w ? this.read(p, offset, length) : null;
		}
		try {
			const data = Buffer.alloc(length);
			let done = 0;
			while(done < length) {
				const { bytesRead } = await fd.read(data, done, length - done, offset + done);
				if(!bytesRead) break;
				done += bytesRead;
			}
			return data.subarray(0, done);
		} finally { if(own) await own.close(); }
	}

	// --- Room on the disk

	async _space(p) {
		const root = this.roots.get(rootOf(p)), known = this.spaces.get(root.dir);
		if(known && Date.now() - known.at < 1000) return known.free;
		const free = await this.free(root.dir);
		this.spaces.set(root.dir, { at: Date.now(), free });
		return free;
	}
	// The files that will be uploaded and deleted here without anybody doing something
	_leaving() { return [...this.files.values(), ...(this.taking ? this.taking.values() : []), ...[...this.writing.values()].filter(w => !w.writers && !w.blocked && isComplete(w) && !w.removed)]; }
	// Resolves once so many bytes can be written, and counts them as promised. If that needs something to be uploaded first, it takes until then.
	async _room(p, bytes, patience, signal) {
		const until = Date.now() + (patience === undefined ? Infinity : patience), { dir } = this.roots.get(rootOf(p));
		let last = false;
		for(;;) {
			if(await this._space(p) - this.promised - bytes >= this.reserve) {
				this.promised += bytes;
				if(this.short) this.short = false;
				return;
			}
			if(this.tries >= TRIES || !(this.taking || this._leaving().some(f => f.path !== p))) {
				// Something can have been deleted since the disk was asked.
				if(!last) {
					last = true;
					this.spaces.delete(dir);
					continue;
				}
				throw no('full', `The disk with ${this.folder} is full${this.problem ? `, and nothing can be uploaded: ${this.problem}` : ''}`);
			}
			last = false;
			if(!this.short) {
				this.short = true;
				this.onchange();
			}
			if(Date.now() > until) throw no('later', 'There is no room yet');
			await sleep(300, undefined, { signal: AbortSignal.any([this.closing.signal, ...(signal ? [signal] : [])]) });
		}
	}

	// --- Moving it into the library

	// Whether it is time to move what is there.
	isDue(now = Date.now()) {
		if(this.moving || now < this.notBefore) return false;
		let ready = 0, bytes = 0, oldest = now, more = this.writing.size > 0;
		for(const [p, f] of this.files) {
			if(this.writing.has(p)) continue;
			if(now - f.last < f.quiet || isUnfinished(p)) { more = true; continue; }
			ready++;
			bytes += f.size;
			oldest = Math.min(oldest, f.since);
		}
		if(!ready) return false;
		return this.short || bytes >= this.batch.bytes || now - oldest >= this.batch.age || (!more && now - this.lastMove >= this.gap);
	}
	// Call before move(). Resolves to { folders, files, leave, onlisted }: the first two are what to move, the others
	// belong to the options. From now on, what is moved cannot be changed on the drive. Call finished() afterwards.
	async start() {
		const now = Date.now(), taking = new Map();
		for(const [p, f] of this.files) if(!this.writing.has(p) && now - f.last >= f.quiet && !isUnfinished(p)) taking.set(p, f);
		for(const p of taking.keys()) this.files.delete(p);
		for(const [p, since] of this.made) if(now - since >= this.closed) this.made.delete(p);
		this.taking = taking;
		this.moving = new Set([...taking.keys()].map(rootOf));
		this.left = new Set();
		this.onchange();
		try {
			const lib = await curate.load(this.libFile), fresh = [...this.moving].map(name => this.roots.get(name)).filter(r => r && !r.known);
			for(const r of fresh) curate.addFolder(lib, this.libFile, r.dir, r.name).moved = true;
			if(fresh.length) {
				curate.check(lib, path.dirname(this.libFile));
				await curate.save(this.libFile, lib);
				for(const r of fresh) r.known = true;
			}
		} catch(e) {
			await this.finished(null, e);
			throw e;
		}
		return { folders: [...this.moving], files: [], leave: file => this._leaves(file), onlisted: list => this._listed(list) };
	}
	// Whether a file or folder has to wait for the next time
	_leaves(file) {
		const p = this._path(file);
		// A folder that the library gets from where it is loses what is left out, so nothing is there.
		if(p === null || !this.isOpen(p)) return false;
		if(this.left.has(file) || this.files.has(p) || this.writing.has(p) || this.made.has(p) || mover.UNFINISHED.test(path.basename(file))) return true;
		if(this.taking.has(p) || this._isOwn(this.roots.get(rootOf(p)))) return false;
		// Somebody can have put it there without the drive, and may be about to write to it.
		const st = fs.statSync(file, { throwIfNoEntry: false });
		if(!st || !st.isFile() || Date.now() - Math.max(st.mtimeMs, st.ctimeMs) >= this.quiet) return false;
		this.left.add(file);
		return true;
	}
	// Before anything is deleted here, the drive has to know the list that says where it is now.
	async _listed(list) {
		for(let tries = 0; this.shelf && list.folders && !this.shelf.has(list.folders); tries++) {
			if(tries > 2) throw new DriveError('The drive did not get the new list of the library');
			const { shelf } = this;
			await shelf._look().catch(e => { if(shelf === this.shelf) throw e; }); // the drive was closed, or opened again
		}
	}
	// result: what move() has resolved to, or null and the error
	async finished(result, error) {
		const { taking } = this, now = Date.now();
		if(error) {
			for(const [p, f] of taking) if(!this.files.has(p)) this.files.set(p, f);
			this.tries++;
			this.problem = error.message;
			this.unsure = new Set(taking.keys());
			this.notBefore = now + Math.min(10 * 60000, 15000 * 2 ** this.tries);
		} else {
			this.tries = 0;
			this.problem = '';
			this.lastMove = now;
			this.unsure = null;
			const folders = result.published.folders || {};
			for(const { file, why } of [...(folders.left || []), ...result.kept]) if(!LITTER.test(path.basename(file))) this.stuck.set(file, why);
			// The library can have got one with the same name from another computer.
			for(const file of folders.taken || []) if(fs.existsSync(file)) {
				const p = this._path(await mover.setAside(file));
				this.stuck.delete(file);
				if(p) this.files.set(p, { since: now, last: now, size: 0, quiet: this.closed });
			}
			for(const file of this.stuck.keys()) if(!fs.existsSync(file)) this.stuck.delete(file);
			for(const p of taking.keys()) {
				const own = this.idents.get(p);
				if(own) own.gone = now;
			}
		}
		this.taking = this.moving = null;
		this.spaces.clear();
		for(const f of this.folders.values()) f.read = 0;
		await this._readRoots().catch(e => this.log(e.message));
		await this._makeSure();
		this._forget();
		this.onchange();
	}
	async _makeSure() {
		if(!this.unsure) return;
		this.lookAt = Date.now() + 15000;
		if(this.shelf) await this.shelf._look().then(() => { this.unsure = null; }, () => {});
		else this.unsure = null;
	}
	// Moves what is there from time to time, until the signal stops it.
	//   move(libFile, chosen, opts): see ../move.js. onmoved(result), onproblem(error)
	async run(move, { signal, every = 1000, onmoved, onproblem }) {
		while(!signal.aborted) {
			if(this.isDue()) try {
				const { leave, onlisted, folders, files } = await this.start();
				let result;
				try { result = await move(this.libFile, { folders, files }, { signal, leave, onlisted }); } catch(e) {
					await this.finished(null, e);
					throw e;
				}
				await this.finished(result);
				if(onmoved) onmoved(result);
			} catch(e) { if(!signal.aborted && onproblem) onproblem(e); }
			await sleep(every, undefined, { signal }).catch(() => {});
		}
	}

	// { files, bytes: that wait here, or are being moved. writing: that are not finished. moving, short, problem,
	//   stuck: [{ file, why }], leftovers: [file] }
	status() {
		const all = [...this.files.values(), ...(this.taking ? this.taking.values() : [])];
		return { folder: this.folder, files: all.length, bytes: all.reduce((n, f) => n + f.size, 0), writing: this.writing.size, moving: !!this.moving, short: this.short, problem: this.problem,
			stuck: [...this.stuck].map(([file, why]) => ({ file, why })), leftovers: this.leftovers.filter(f => fs.existsSync(f)) };
	}
}

module.exports = { Intake, cover };
