"use strict";

// The drive: libraries as folders that every program on this computer can read. See lib/dmid/drive/.

const fs = require('fs');
const os = require('os');
const path = require('path');
const dmid = require('./dmid');

const NAME = 'DMID';
const NEEDS = {
	winfsp: 'Windows needs WinFsp for a drive. It is free, and has to be installed once.',
	administrator: 'On Linux, only the administrator can open a drive.',
	nfs: 'A drive needs the program mount.nfs. It comes with the package nfs-common (Debian, Ubuntu) or nfs-utils (Fedora, Arch).'
};

class Drive {
	// opts: built: see lib/dmid/drive/windows.js. drives: instead of that module, for tests
	constructor(engine, opts) {
		this.engine = engine;
		this.opts = opts || {};
		this.drives = this.opts.drives || dmid.drive;
		this.libraries = [];  // { id, link, name }: name: of its folder
		this.place = '';      // where it should be: "X:" on Windows, a folder elsewhere. Empty: wherever there is room
		this.auto = false;    // whether to open it when the app starts
		this.wanted = false;  // it is open, or was when the app ended without closing it
		this.state = 'closed';
		this.problem = '';
		this.problems = new Map(); // id -> why a library cannot be read
		this.mounted = null;
		this._renew();
	}

	load(saved) {
		const { libraries, place, auto, wanted } = saved || {};
		this.libraries = (Array.isArray(libraries) ? libraries : []).filter(l => { try { return dmid.link.id(dmid.link.parseLibrary(l.link)) === l.id && typeof l.name === 'string'; } catch(e) { return false; } });
		if(typeof place === 'string') this.place = place;
		this.auto = auto === true;
		this.wanted = wanted === true;
		this._renew();
	}
	saved() { return { libraries: this.libraries, place: this.place, auto: this.auto, wanted: this.wanted }; }
	// What was read for the last time that the drive was open is not kept.
	_renew() {
		if(this.volume) {
			this.volume.close();
			this.letting = this.engine.detachIntakes(); // nobody writes any more
		}
		this.volume = new this.drives.LibrariesVolume(this.engine.lines.read, { name: NAME, log: this.engine.log, onchange: changes => { if(this.mounted) this.mounted.notice(changes); } });
		for(const l of this.libraries) l.name = this.volume.add(l.link, l.name);
		this._takeIn();
	}
	// Says to the volume into which libraries can be pasted.
	_takeIn() {
		const seen = new Set();
		for(const l of this.libraries) {
			// The same library can be there twice, under the links of two people.
			const intake = this.engine.intakeOf(l.id), first = intake && !seen.has(intake);
			this.volume.takeIn(l.name, first ? intake : null);
			seen.add(intake);
		}
	}
	// Something else can be pasted into now, or not any more.
	async pasting() {
		this._takeIn();
		// macOS and Linux are told when a drive is opened whether something can be written to it.
		if(this.mounted && process.platform !== 'win32' && this.volume.writable() && !this.canWrite) {
			await this.close();
			await this.open();
		} else await this._tell();
	}
	// While something is written there, its folder has to stay where it is.
	_free(l) {
		const intake = this.engine.intakeOf(l.id);
		if(this.mounted && intake && intake.status().writing) throw new Error('Something is being copied into this library right now. Try again when that is finished.');
	}

	async describe() {
		this.missing = await this.drives.missing();
		const { state, place, auto, problem, missing, mounted } = this, libraries = [...this.libraries];
		return {
			state, place, auto, problem, missing, at: mounted ? mounted.at : '', usual: process.platform === 'win32' ? '' : path.join(os.homedir(), NAME),
			libraries: (await Promise.all(libraries.map(l => this.engine.pasteState(l.id)))).map((paste, i) => {
				const l = libraries[i], list = this.volume.known(l.name);
				return Object.assign({}, l, paste, { problem: this.problems.get(l.id) || '', files: list ? list.sections.reduce((n, s) => n + s.files, 0) + (list.folders ? list.folders.files : 0) : undefined });
			})
		};
	}
	async _tell() {
		const now = this.telling = (this.telling || 0) + 1, about = await this.describe();
		if(now === this.telling) this.engine.emit('event', 'drive', about); // otherwise something newer is about to be said
	}
	_changed() {
		this.engine._save();
		return this._tell();
	}

	// When the app starts.
	async begin() {
		if((this.auto || this.wanted) && this.libraries.length) await this.open().catch(e => this.engine.log(`The drive could not be opened: ${e.message}`));
	}
	open() {
		if(!this.opening) this.opening = this._open().finally(() => { this.opening = null; });
		return this.opening;
	}
	async _open() {
		if(this.state === 'closing') await this.closing;
		if(this.mounted) return;
		this.state = 'opening';
		this.problem = '';
		await this._tell();
		try {
			if(!this.libraries.length) throw new Error('First add a library.');
			if(!this.engine.lines.ready) throw new Error('First enter your news server in the settings.');
			if(this.missing) throw new Error(NEEDS[this.missing]);
			await this.letting;
			this.canWrite = this.volume.writable();
			const mounted = this.mounted = await this.drives.mount(this.volume, { at: this.place || undefined, log: this.engine.log, built: this.opts.built });
			mounted.closed.then(() => {
				if(this.mounted !== mounted || this.state === 'closing') return;
				this._over('It was closed by another program.');
				this._changed();
			});
		} catch(e) {
			this.state = 'closed';
			this.problem = this.engine.plain(e);
			await this._tell();
			throw e;
		}
		this.state = 'open';
		this.wanted = true;
		await this._changed();
		for(const l of this.libraries) this._look(l);
	}
	_over(problem = '') {
		this.mounted = null;
		this.state = 'closed';
		this.wanted = false;
		this.problem = problem;
		this._renew();
	}
	// Reads the list of a library, so that whoever looks at it does not have to wait, and to say what is wrong.
	async _look(l) {
		let problem = '';
		try { await this.volume.check(l.name); } catch(e) { problem = this.engine.plain(e); }
		if(!this.mounted || !this.libraries.includes(l)) return;
		if(problem) this.problems.set(l.id, problem);
		else this.problems.delete(l.id);
		await this._tell();
	}

	close() {
		if(!this.closing) this.closing = this._close().finally(() => { this.closing = null; });
		return this.closing;
	}
	async _close() {
		if(this.opening) await this.opening.catch(() => {});
		if(!this.mounted) return;
		this.state = 'closing';
		await this._tell();
		try { await this.mounted.close(); } catch(e) {
			this.state = 'open';
			this.problem = this.engine.plain(e);
			await this._tell();
			throw e;
		}
		this._over();
		await this._changed();
	}
	// When the app ends. It has not failed then, so nothing has to be opened again the next time.
	async stop() {
		await this.close().catch(e => this.engine.log(e.message));
		if(this.volume) this.volume.close();
	}

	// texts: links of libraries. Returns the names of their folders.
	async add(texts) {
		const links = texts.map(t => dmid.link.parseEither(t.trim()));
		if(links.some(l => !l.library)) throw new Error('This is the link of a file. The drive shows libraries.');
		const names = [];
		let added = false;
		for(const link of links) {
			const id = dmid.link.id(link), known = this.libraries.find(l => l.id === id);
			if(known) { names.push(known.name); continue; }
			const l = { id, link: dmid.link.formatLibrary(link), name: this.volume.add(link) };
			this.libraries.push(l);
			added = true;
			names.push(l.name);
			if(this.mounted) this._look(l);
		}
		if(added) {
			await this.engine.pasteState(); // the links to the own libraries as they are now
			await this.pasting();
		}
		await this._changed();
		return names;
	}
	_library(id) {
		const l = this.libraries.find(l => l.id === id);
		if(!l) throw new Error('This library is not on the drive any more.');
		return l;
	}
	remove(id) {
		const l = this._library(id);
		this._free(l);
		this.libraries.splice(this.libraries.indexOf(l), 1);
		this.problems.delete(id);
		this.volume.remove(l.name);
		return this._changed();
	}
	// Gives the folder of a library another name. Returns the one that it got.
	async rename(id, name) {
		const l = this._library(id);
		if(!name.trim() || name === l.name) return l.name;
		this._free(l);
		this.volume.remove(l.name);
		l.name = this.volume.add(l.link, name);
		this._takeIn();
		if(this.mounted) this._look(l);
		await this._changed();
		return l.name;
	}
	// auto, place: see above
	async set({ auto, place }) {
		let again = false;
		if(place !== undefined) {
			if(place && !(process.platform === 'win32' ? /^[D-Z]:$/.test(place) : path.isAbsolute(place))) throw new Error('The drive cannot be there.');
			// In a folder with other files, it gets one of its own.
			if(place && process.platform !== 'win32' && path.basename(place) !== NAME && fs.existsSync(place) && fs.readdirSync(place).some(f => f !== '.DS_Store')) place = path.join(place, NAME);
		}
		if(auto !== undefined) this.auto = !!auto;
		if(place !== undefined) {
			// One that is just being opened would stay where it was wanted before.
			if(this.opening) await this.opening.catch(() => {});
			again = !!this.mounted && place !== this.place;
			if(again) await this.close();
			this.place = place;
		}
		await this._changed();
		if(again) await this.open();
	}
	// Libraries that this app knows, and that are not on the drive: [{ id, name, link }]
	async choices() {
		const out = new Map(), { engine } = this;
		for(const l of await engine.libraryList()) if(l.published && l.open) out.set(dmid.link.id(dmid.link.parseLibrary(l.open)), { name: l.title, link: l.open });
		for(const { id, link } of engine.recent) try {
			const l = dmid.link.parseEither(link);
			if(l.library && !out.has(id)) out.set(id, { name: dmid.library.oneLine(l.dn) || 'Library', link });
		} catch(e) { /* not valid any more */ }
		return [...out].filter(([id]) => !this.libraries.some(l => l.id === id)).map(([id, l]) => Object.assign({ id }, l));
	}
}

module.exports = { Drive };
