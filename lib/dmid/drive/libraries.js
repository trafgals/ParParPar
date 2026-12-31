"use strict";

// The volume (see volume.js) that shows libraries: a folder for each of them, in that TV, Movies, Music
// and Other, and in those the series, albums and files. If a library has folders of its own, see
// tree.js, those are next to them. Nothing is read from the news server before somebody looks at it.
//
// The owner of a library can put files into these folders. What waits to be uploaded is on this computer, and is
// shown together with what is in the library, see intake.js.

const links = require('../link');
const library = require('../library');
const { Files } = require('./files');
const { DriveError, NO, hash, numberOf } = require('./volume');

const OLDER = 5;              // lists of folders to remember, because programs still use what they were told of them
const LOOK_AGAIN = 5 * 60000; // for a newer list of a library, ms
const LOCAL = 2 ** 40;        // numbers of entries of a folder that wait on this computer begin here
const PATIENCE = 30000;       // how long to go on trying if no server can be reached, ms

const folded = name => name.normalize('NFC').toUpperCase();

// A name for a folder that every system accepts
function folderName(text, other) {
	const name = links.safeName({ dn: String(text || '').slice(0, 200) + '/' }).replace(/_$/, '').replace(/[.\s]+$/, '');
	// Without what was taken off, it can be the name of a device on Windows after all.
	return !name || links.safeName({ dn: name }) === 'download.bin' ? other : name;
}
const ENDING = /\.[A-Za-z0-9]{1,10}$/;
// The same name with a number, if it is taken. Capital letters do not make a difference on Windows and macOS.
function unique(name, taken, folder) {
	const ext = folder ? '' : (ENDING.exec(name) || [''])[0], base = name.slice(0, name.length - ext.length);
	let out = name;
	for(let n = 2; taken.has(folded(out)); n++) out = `${base} (${n})${ext}`;
	taken.add(folded(out));
	return out;
}
// Names of the owner's files that only differ in capital letters: on Windows and macOS, these would be the same file. They
// are next to each other in the list, and all but the first of them get a number.
const { fold } = require('../tree');
const MOST_TWINS = 100;
const tooMany = () => new DriveError(`More than ${MOST_TWINS} names in this folder only differ in capital letters`);
const twins = (a, b) => a.path === b.path && fold(a.name) === fold(b.name);
async function nameOf(tree, e, signal) {
	const all = [e];
	for(let i = e.ordinal - 1; i >= 0; i--) {
		const before = await tree.entry(i, signal);
		if(!twins(before, e)) break;
		if(all.unshift(before) > MOST_TWINS) throw tooMany();
	}
	let name = e.name, n = 2;
	for(const twin of all.slice(1)) {
		const ext = twin.folder ? '' : (ENDING.exec(twin.name) || [''])[0], base = twin.name.slice(0, twin.name.length - ext.length);
		do { name = `${base} (${n++})${ext}`; } while(await tree.find(e.path, name, { anyCase: true, signal }));
	}
	return name;
}
// What is called that in a folder on the drive, or null
async function named(tree, path, name, { anyCase, signal }) {
	const fits = own => own === name || (anyCase && folded(own) === folded(name)), found = await tree.find(path, name, { anyCase: true, signal }), m = /^(.+) \(\d+\)(\.[A-Za-z0-9]{1,10})?$/.exec(name);
	let e = found || (m && await tree.find(path, m[1] + (m[2] || ''), { anyCase: true, signal }));
	for(let n = 0; e && e.ordinal > 0; n++) { // to the first one
		const before = await tree.entry(e.ordinal - 1, signal);
		if(!twins(before, e)) break;
		if(n > MOST_TWINS) throw tooMany();
		e = before;
	}
	if(!e || found) return e && fits(e.name) ? e : null;
	for(let next = e; next && twins(next, e); next = await tree.entry(next.ordinal + 1, signal)) if(fits(await nameOf(tree, next, signal))) return next;
	return null;
}
const again = () => new DriveError('The library has changed. Read the folder again', 'DMID_AGAIN');
const order = (a, b) => a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0;

// The folders that a file of a library is in, below that of its section
function foldersOf(f) {
	const out = [];
	if(f.category === 'music' && f.artist) out.push(folderName(f.artist, 'Unknown artist'));
	if(f.series) {
		out.push(folderName(f.series, 'Unknown'));
		if(f.category === 'tv' && f.season !== undefined) out.push(f.season ? `Season ${String(f.season).padStart(2, '0')}` : 'Specials');
	}
	return out;
}
function timeOf(f, other) {
	const m = f.date && /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d))?)?/.exec(f.date);
	return m ? Math.max(0, Date.UTC(m[1], m[2] - 1, m[3], m[4] || 12, m[5] || 0, m[6] || 0)) : other;
}

// One library on the drive
class Shelf {
	constructor(volume, link) {
		this.volume = volume;
		this.link = link;
		this.key = hash('library', links.id(link));
		this.list = null;
		this.looked = 0;
		this.changes = 0;
		this.nodes = new Map();
		this.sections = new Map(); // category -> its folder
		this.trees = []; // the folders, see tree.js: [{ tree, changes }], the newest first
		this.intake = null; // where its owner can put files, see intake.js
		this.top = this._folder(volume.top, 'library');
	}

	_node(id, more) { return Object.assign({ id: Buffer.concat([this.key, id]), number: numberOf(Buffer.concat([this.key, id])), shelf: this, size: 0, time: this.time || this.volume.began }, more); }
	_folder(parent, path, more) {
		const node = this._node(hash('folder', path), Object.assign({ folder: true, parent, path, entries: null }, more));
		this.nodes.set(node.id.toString('hex'), node);
		return node;
	}

	bytes() {
		const { files } = this.list;
		if(this.counted !== files) { // Windows asks for it all the time
			this.counted = files;
			this.size = files.reduce((n, f) => n + f.link.xl, 0);
		}
		return this.size + (this.list.folders ? this.list.folders.bytes : 0);
	}

	// --- Folders of the owner. There can be millions of files in them, so nothing about them is kept: the id
	// of a node says where it is in the list, and what it should be.

	_item(e) {
		const path = e.path ? `${e.path}/${e.name}` : e.name, own = hash('item', path), id = Buffer.alloc(35);
		this.key.copy(id);
		id[16] = 1;
		id.writeUIntBE(e.ordinal, 17, 6);
		own.copy(id, 23, 0, 12);
		const node = { id, number: numberOf(Buffer.concat([this.key, own])), shelf: this, folder: e.folder, size: e.size, time: e.time * 1000, item: e, path }, { intake } = this;
		if(intake && e.folder && intake.isOpen(path)) Object.assign(node, { writable: true, changed: Math.max(node.time, intake.touched.get(path) || 0) });
		return node;
	}
	// What the library has at this path, or null
	async published(path, signal) {
		await this.ready(signal);
		if(!this.trees.length) return null;
		const at = path.lastIndexOf('/');
		return this.volume.patiently(both => this.trees[0].tree.find(path.slice(0, Math.max(0, at)), path.slice(at + 1), { signal: both }), signal);
	}
	// What is there on the drive, or null. A file that is on this computer still goes before the same one in the library.
	async at(path, signal) {
		if(!path) return this.top;
		const own = this.intake && await this.intake.node(path);
		if(own && !own.folder) return own;
		const e = await this.published(path, signal);
		return e ? this._item(e) : own || null;
	}
	// Whether the drive shows this list of folders already
	has(folders) { return !!this.trees.length && this.trees[0].tree.top.hash === folders.hash; }
	// Lets the owner put files into it, or with null, no longer.
	takeIn(intake) {
		if(this.intake === intake) return;
		if(this.intake) this.intake.attach(null);
		this.intake = intake;
		if(intake) intake.attach(this);
		this.top.writable = !!intake;
	}
	// What has an id, or null. In a newer list it can be somewhere else, or not be there any more.
	async item(id, signal) {
		const ordinal = id.readUIntBE(17, 6), is = e => e && hash('item', e.path ? `${e.path}/${e.name}` : e.name).subarray(0, 12).equals(id.subarray(23, 35));
		await this.ready(signal);
		return this.volume.patiently(async both => {
			for(const { tree } of this.trees) {
				const e = await tree.entry(ordinal, both);
				if(!is(e)) continue;
				if(tree === this.trees[0].tree) return this._item(e);
				const now = await this.trees[0].tree.find(e.path, e.name, { signal: both });
				return now ? this._item(now) : null;
			}
			return null;
		}, signal);
	}
	async above(node, signal) {
		return this.at(node.path.slice(0, Math.max(0, node.path.lastIndexOf('/'))), signal);
	}
	async _within(path, name, opts) {
		const own = this.intake && await this.intake.find(path, name, opts);
		if(!this.trees.length || (own && !own.folder)) return own || null;
		const e = await this.volume.patiently(signal => named(this.trees[0].tree, path, name, { anyCase: opts.anyCase, signal }), opts.signal);
		return e ? this._item(e) : own || null;
	}
	async find(node, name, opts) {
		if(node !== this.top) return this._within(node.path, name, opts);
		const folder = await this.open(node, opts.signal), found = folder.names.get(folded(name));
		if(found && (opts.anyCase || folder.entries.some(e => e.node === found && e.name === name))) return found;
		return this._within('', name, opts);
	}
	// from: up to 1000 for what is not from the list of folders, 1001 and the number of an entry in that, or LOCAL
	// and the number of something that waits on this computer
	async entriesOf(node, from, count, { signal, version }) {
		const { intake } = this, path = node === this.top ? '' : node.path;
		let part = { entries: [], end: true, version: version || 0n };
		if(from < LOCAL) {
			part = await this._published(node, from, count, { signal, version });
			if(!intake || !part.end || part.entries.length === count) return Object.assign(part, { end: part.end && !intake });
			from = LOCAL;
		} else await this.ready(signal);
		if(!intake) return part;
		const now = part.version, at = this.trees.find(t => BigInt(t.changes) === now);
		if(!at && now !== BigInt(this.changes)) throw again();
		return this.volume.patiently(async both => {
			const { entries, end } = await intake.entries(path, from - LOCAL, count - part.entries.length, at ? at.tree : null, both);
			return { entries: part.entries.concat(entries.map(e => Object.assign(e, { next: e.next + LOCAL }))), end, version: now };
		}, signal);
	}
	async _published(node, from, count, { signal, version }) {
		const entries = [];
		await this.ready(signal);
		// A list that somebody has begun to read goes on as it was.
		const now = from ? version || BigInt(this.changes) : BigInt(this.changes);
		if(node === this.top) {
			const own = this._as(this.top, now).entries;
			if(from < own.length) entries.push(...own.slice(from, from + count));
			if(entries.length === count && from + count < own.length) return { entries, end: false, version: now };
		}
		const at = this.trees.find(t => BigInt(t.changes) === now);
		if(!at) {
			if(now !== BigInt(this.changes)) throw again();
			return { entries, end: true, version: now };
		}
		if(entries.length === count) return { entries, end: false, version: now };
		return this.volume.patiently(async both => {
			const s = await at.tree.slice(node === this.top ? '' : node.path, from > 1000 ? from - 1001 : undefined, count - entries.length, both), more = [];
			let before = from > 1000 && s.entries.length ? await at.tree.entry(s.entries[0].ordinal - 1, both) : null;
			for(const e of s.entries) {
				more.push({ name: before && twins(before, e) ? await nameOf(at.tree, e, both) : e.name, node: this._item(e), next: e.ordinal + 1002 });
				before = e;
			}
			return { entries: entries.concat(more), end: s.end, version: now };
		}, signal);
	}

	// Makes sure that the list is there, and not too old. A newer one is looked for while the old one is used.
	async ready(signal) {
		if(this.list) {
			if(Date.now() - this.looked > LOOK_AGAIN) this._look().catch(e => this.volume.log(`Drive: ${e.message}`));
			return;
		}
		await this.volume.patiently(() => this._look(), signal);
	}
	_look() {
		if(!this.looking) this.looking = this._newest().finally(() => { this.looking = null; });
		return this.looking;
	}
	async _newest() {
		const { log } = this.volume, before = this.list && this.list.head;
		// Only the sections that somebody has opened.
		const list = await library.fetchLibrary(this.link, this.volume.pools, { known: this.list || undefined, only: [...this.sections.values()].filter(s => s.entries).map(s => s.category), log });
		this.looked = Date.now();
		if(before && before.plain.equals(list.head.plain)) return;
		const { folders } = list, last = this.trees[0], names = new Map(); // category -> what its folder is called
		const tree = !folders ? null : !last ? library.openFolders(folders, this.volume.pools, { log }) : last.tree.top.hash === folders.hash ? last.tree : last.tree.follow(folders);
		// The owner may have a folder with that name, and even one with the number that it would get then.
		const taken = async name => (this.intake && [...this.intake.roots.keys()].some(n => folded(n) === folded(name))) || (tree && named(tree, '', name, { anyCase: true }).catch(e => { if(e.code !== 'DMID_LIBRARY') throw e; }));
		for(const { category: c } of list.sections) {
			let name = library.NAMES[c];
			for(let n = 2; await taken(name); n++) name = `${library.NAMES[c]} (${n})`;
			names.set(c, name);
		}
		this.list = list;
		this.time = list.updated ? list.updated * 1000 : this.volume.began;
		this.changes++;
		this.trees = tree ? [{ tree, changes: this.changes }, ...this.trees].slice(0, OLDER) : [];
		const old = this.sections;
		this.before = { changes: this.changes - 1, nodes: this.nodes, top: this.top.entries };
		this.sections = new Map();
		this.nodes = new Map([[this.top.id.toString('hex'), this.top]]);
		this.top.time = this.time;
		this.top.entries = [];
		for(const s of list.sections) {
			const name = names.get(s.category), node = this._folder(this.top, s.category, { category: s.category });
			this.sections.set(s.category, node);
			this.top.entries.push({ name, sort: folded(name), node });
			if(old.has(s.category) && old.get(s.category).entries && s.read && !s.problem) this._fill(node);
		}
		this._finish(this.top);
	}
	// Puts the files of a section into folders.
	_fill(section) {
		const files = this.list.files.filter(f => f.category === section.category), folders = new Map([['', section]]);
		section.entries = [];
		section.taken = new Set();
		// The folders come first, so that they are written as in the first file of the list that is in them.
		const within = files.map(f => {
			let parent = section, path = '';
			for(const folder of foldersOf(f)) {
				path += '/' + folded(folder);
				let node = folders.get(path);
				if(!node) {
					node = this._folder(parent, section.category + path, { entries: [], taken: new Set() });
					const own = unique(folder, parent.taken, true);
					parent.entries.push({ name: own, sort: folded(own), node });
					folders.set(path, node);
				}
				parent = node;
			}
			return { f, parent };
		});
		// Which of two files with the same name gets a number does not depend on the order of the list.
		for(const { f, parent } of within.sort((a, b) => a.f.id < b.f.id ? -1 : 1)) {
			const node = this._node(hash('file', f.id), { folder: false, parent, size: f.link.xl, time: timeOf(f, this.time), link: f.link });
			this.nodes.set(node.id.toString('hex'), node);
			const own = unique(links.safeName(f.link).normalize('NFC'), parent.taken, false);
			parent.entries.push({ name: own, sort: folded(own), node });
		}
		for(const node of folders.values()) this._finish(node);
	}
	_finish(node) {
		node.entries.sort(order);
		node.entries.forEach((e, i) => { e.next = i + 1; });
		node.names = new Map(node.entries.map(e => [e.sort, e.node]));
		node.taken = null;
	}

	// A folder with its entries as they were with this number of changes
	_as(node, version) {
		const { before } = this;
		if(version === BigInt(this.changes)) return node === this.top ? node : this.nodes.get(node.id.toString('hex'));
		if(!before || BigInt(before.changes) !== version) throw again();
		if(node === this.top) return { entries: before.top || [] };
		return before.nodes.get(node.id.toString('hex'));
	}
	// A part of a folder in one of the sections, see volume.js
	async slice(node, from, count, { signal, version }) {
		let folder = null;
		if(from && version) {
			await this.ready(signal);
			folder = this._as(node, version);
			if(!folder || !folder.entries) throw again();
		} else {
			folder = await this.open(node, signal);
			version = BigInt(this.changes);
		}
		return { entries: folder.entries.slice(from, from + count), end: from + count >= folder.entries.length, version };
	}

	// The folder with all of its entries
	async open(node, signal) {
		await this.ready(signal);
		// It may have been replaced while waiting.
		const current = () => this.nodes.get(node.id.toString('hex'));
		let now = current();
		if(now && !now.entries) { // a section that nobody has looked at yet
			await this.volume.patiently(async () => {
				const { list } = this;
				await library.readParts(list, this.volume.pools, { only: [now.category], log: this.volume.log });
				const s = list.sections.find(s => s.category === now.category);
				// Its files are not gone, so an empty or shorter folder would be a lie.
				if(s && s.problem) throw new DriveError(`${library.NAMES[now.category]} in ${this.list.title}: ${s.problem}`);
				if(this.list !== list) return;
				if(!now.entries) this._fill(now);
			}, signal);
			now = current();
		}
		if(!now) throw new DriveError('This folder is not in the library any more', 'DMID_GONE');
		if(!now.entries) throw new DriveError('The library has just changed. Try again');
		return now;
	}
}

class LibrariesVolume {
	// pools: news servers to read from
	// opts: name (of the drive), log, cacheBytes (see Files), patience, onchange([{ added, name }])
	constructor(pools, opts) {
		opts = opts || {};
		this.pools = pools;
		this.name = opts.name || 'DMID';
		this.log = opts.log || (() => {});
		this.patience = opts.patience === undefined ? PATIENCE : opts.patience;
		this.onchange = opts.onchange || (() => {});
		this.began = Date.now();
		this.nudged = 0;
		this.changes = 1;
		this.added = 0;
		const id = hash('drive');
		this.top = { id, number: numberOf(id), folder: true, size: 0, time: this.began };
		this.shelves = new Map(); // key -> { shelf, name }
		this.files = new Files(pools, opts);
		this.closing = new AbortController();
	}

	// Adds a library, by its link. Its folder is there at once, whether the news server can be reached or not.
	// name: of the folder, instead of that in the link. Returns the name that it got.
	add(text, name) {
		const link = typeof text === 'string' ? links.parseLibrary(text) : text, shelf = new Shelf(this, link), key = shelf.key.toString('hex');
		if(this.shelves.has(key)) return this.shelves.get(key).name;
		name = unique(folderName(name || link.dn, 'Library'), new Set([...this.shelves.values()].map(s => folded(s.name))), true);
		shelf.number = ++this.added;
		this.shelves.set(key, { shelf, name });
		this._changed([{ added: true, name }]);
		return name;
	}
	// Resolves once the list of a library was read, or rejects if that is not possible. name: see add
	async check(name) {
		const s = [...this.shelves.values()].find(s => s.name === name);
		if(!s) throw new DriveError(`There is no library ${name} on the drive`);
		await s.shelf._look();
		return s.shelf.list;
	}
	// Lets the owner of a library put files into it, see intake.js, or with null, no longer. name: see add
	takeIn(name, intake) {
		const s = [...this.shelves.values()].find(s => s.name === name);
		if(s) s.shelf.takeIn(intake);
	}
	// The list of a library as far as it was read, or null
	known(name) {
		const s = [...this.shelves.values()].find(s => s.name === name);
		return s ? s.shelf.list : null;
	}
	remove(name) {
		const e = [...this.shelves].find(([, s]) => s.name === name);
		if(!e) return false;
		this.shelves.delete(e[0]);
		e[1].shelf.takeIn(null);
		this._changed([{ added: false, name }]);
		return true;
	}
	_changed(changes) {
		this.changes++;
		this.top.time = Date.now();
		this.onchange(changes);
	}
	close() {
		this.closing.abort();
		this.files.close();
	}

	// Runs something that needs the news server, again and again if that cannot be reached: a short
	// interruption should not make a program fail that reads from the drive.
	async patiently(fn, signal) {
		const both = AbortSignal.any([this.closing.signal, ...(signal ? [signal] : [])]), until = Date.now() + this.patience;
		for(let pause = 500; ; pause = Math.min(5000, pause * 2)) {
			both.throwIfAborted();
			try { return await fn(both); } catch(e) {
				if(both.aborted || !(e.name === 'UnavailableError' || e.name === 'NntpError') || ['auth', 'denied', 'settings'].includes(e.kind) || Date.now() + pause > until) throw e;
			}
			await new Promise((resolve, reject) => {
				const stop = () => { clearTimeout(timer); reject(both.reason); };
				const timer = setTimeout(() => { both.removeEventListener('abort', stop); resolve(); }, pause);
				both.addEventListener('abort', stop, { once: true });
			});
			// The pool gives up for a while after some failures. Many programs can be waiting here at once.
			if(Date.now() - this.nudged > 1000) {
				this.nudged = Date.now();
				for(const p of this.pools) p.retry();
			}
		}
	}

	// --- What a volume has to be able to do, see volume.js

	root() { return this.top; }
	byId(id) {
		if(id.equals(this.top.id)) return this.top;
		const s = this.shelves.get(id.subarray(0, 16).toString('hex'));
		if(s && id.length === 35 && id[16] === 1) return s.shelf.item(id);
		if(s && id.length === 35 && id[16] === 2) return s.shelf.intake && s.shelf.intake.byId(id);
		return s && s.shelf.nodes.get(id.toString('hex')) || null;
	}
	parent(node) { return node.path !== undefined && (node.item || node.local) ? node.shelf.above(node) : node.parent || node; }
	async find(node, name, opts) {
		const { signal, anyCase } = opts || {}, sort = folded(name), same = own => anyCase || own.normalize('NFC') === name.normalize('NFC');
		if(node === this.top) {
			const s = [...this.shelves.values()].find(s => folded(s.name) === sort);
			return s && same(s.name) ? s.shelf.top : null;
		}
		if(node.item || node.local || node === node.shelf.top) return node.shelf.find(node, name, opts || {});
		const folder = await node.shelf.open(node, signal), found = folder.names.get(sort);
		return found && (anyCase || folder.entries.some(e => e.node === found && same(e.name))) ? found : null;
	}
	async list(node, from, count, opts) {
		if(node !== this.top) return node.item || node.local || node === node.shelf.top ? node.shelf.entriesOf(node, from, count, opts || {}) : node.shelf.slice(node, from, count, opts || {});
		// The number of a library stays the same, so that nothing is skipped or comes twice if others come or go meanwhile.
		const all = [...this.shelves.values()].map(s => ({ name: s.name, node: s.shelf.top, next: s.shelf.number })), rest = all.filter(e => e.next > from);
		return { entries: rest.slice(0, count), end: rest.length <= count, version: BigInt(this.changes) };
	}
	async read(node, offset, length, opts) {
		if(node.local) {
			const data = await node.shelf.intake.read(node.path, offset, length);
			if(data) return data;
			// It has just gone from here into the library.
			const e = await node.shelf.published(node.path, (opts || {}).signal);
			if(!e || e.folder || e.size !== node.size) throw new DriveError(`${node.path} is not there any more`, 'DMID_GONE');
			node = { item: e };
		}
		// Many small files can be in the same upload. What is read of that for one is there for the next.
		const { link, offset: at } = node.item || { link: node.link, offset: 0 };
		return this.patiently(signal => this.files.read(link.salt.toString('hex'), link, at + offset, length, signal), (opts || {}).signal);
	}
	// --- The same for the owner of a library

	writable() { return [...this.shelves.values()].some(s => s.shelf.intake); }
	// Where it can be done, and the path there
	_owned(node, folder) {
		const intake = node !== this.top && node.shelf.intake;
		if(!intake || !(node.local || node.item || (folder && node === node.shelf.top))) throw new DriveError('Only the owner of a library can change something, and only in some of its folders', NO.readOnly);
		return [intake, node === node.shelf.top ? '' : node.path];
	}
	async create(node, name, opts) {
		const [intake, path] = this._owned(node, true), out = await intake.create(path, name, opts || {});
		if(!path) node.shelf.top.changed = intake._stamp();
		return out;
	}
	beginWriting(node, opts) { const [intake, path] = this._owned(node); return intake.open(path, (opts || {}).signal); }
	endWriting(node) { const [intake, path] = this._owned(node); return intake.shut(path); }
	sync(node) { const [intake, path] = this._owned(node); return intake.sync(path); }
	async _after(node, fn) {
		const [intake, path] = this._owned(node);
		await fn(intake, path);
		const now = await node.shelf.at(path);
		if(!now) throw new DriveError(`${path} is not there any more`, NO.gone);
		return Object.assign(now, { id: node.id, number: node.number });
	}
	write(node, offset, data, opts) { return this._after(node, (intake, path) => intake.write(path, offset, data, opts || {})); }
	resize(node, size, opts) { return this._after(node, (intake, path) => intake.resize(path, size, (opts || {}).signal)); }
	setTime(node, time, opts) { return this._after(node, (intake, path) => intake.setTime(path, time, (opts || {}).signal)); }
	canRemove(node, opts) { const [intake, path] = this._owned(node); return intake.canRemove(path, (opts || {}).signal); }
	async removeNode(node, opts) {
		const [intake, path] = this._owned(node);
		await intake.remove(path, (opts || {}).signal);
		if(!path.includes('/')) node.shelf.top.changed = intake._stamp();
	}
	async rename(node, folder, name, opts) {
		const [intake, path] = this._owned(node), [other, target] = this._owned(folder, true);
		if(other !== intake) throw new DriveError('This is another library', NO.otherDisk);
		await intake.rename(path, target, name, opts || {});
		if(!target || !path.includes('/')) node.shelf.top.changed = intake._stamp();
	}

	totals() {
		// Of what is known: to find out more, all lists would have to be read.
		let bytes = 0, files = 0;
		for(const { shelf } of this.shelves.values()) if(shelf.list) {
			files += shelf.list.sections.reduce((n, s) => n + s.files, 0) + (shelf.list.folders ? shelf.list.folders.files : 0);
			bytes += shelf.bytes();
		}
		return { bytes, files };
	}
}

module.exports = { LibrariesVolume, folderName, unique };
