"use strict";

// What the app does: it keeps a list of uploads and downloads that go on where
// they stopped, checks and repairs what was uploaded (see care.js), manages
// libraries, and runs the local web server that the window shows. There is no
// Electron in here, so plain Node can test it.
//
// It tells about itself with this.emit('event', name, value):
//   job       one entry of the list, when something about it has changed
//   removed   the id of an entry that is gone
//   ended     an entry that is done, or has failed for good
//   status    { working, waiting, done }, for the taskbar and the power settings
//   libraries the list of libraries has changed
//   care      something that is looked after, when something about it has changed
//   uncared   the id of something that is not looked after any more
//   lost      something that is looked after and has now lost more than can be repaired
//   test      how far a test of the settings is
//   devices   something about the connection with the user's other devices has changed
//   update    how far the download of a new version of the app is
//   drive     what Drive.describe() says, when something about it has changed

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const dmid = require('./dmid');
const { Lines } = require('./lines');
const { Care, checkCare } = require('./care');
const { Drive } = require('./drive');

const { curate, move, convert, media, small, versions, updates } = dmid;
// rows: adds extra repair data to an upload that has none. full: reads and checks all of one
const LANES = { upload: 'post', publish: 'post', rows: 'post', full: 'post', download: 'get' };
const LEFTOVERS = /(\.dmid(-\w+)?(\.\w+\.new|\.tmp)?|\.part(\.holes)?|^\..*|^thumbs\.db|^desktop\.ini)$/i;
const MAX_FOUND = 2000;

// Why a job was stopped, if not by a problem.
class Stopped extends Error {}

// How fast something goes on: from what was done in the last 20 seconds.
class Pace {
	constructor() { this.points = []; }
	add(done) {
		const now = Date.now();
		this.points.push([now, done]);
		while(this.points.length > 2 && this.points[1][0] < now - 20000) this.points.shift();
	}
	get perSecond() {
		const [first] = this.points, last = this.points[this.points.length - 1];
		const ms = first ? Date.now() - first[0] : 0;
		return ms < 1000 ? 0 : (last[1] - first[1]) / ms * 1000;
	}
}

// How much of a job is done as a single number. Sending or reading the original
// takes by far the longest, and it is not over before all of it is.
function overall({ kind, progress }) {
	const { phase, done = 0 } = progress || {};
	if(phase === 'verify') return .97 + done * .02;
	if(phase === 'readback') return .99;
	if(kind === 'rows') return phase === 'rows' ? done * .6 : phase === 'post' ? .6 + done * .37 : 0;
	if(phase === 'rows' || phase === 'heal') return .97;
	return ['post', 'get', 'publish', 'full'].includes(phase) ? done * .97 : 0;
}

async function writeWhole(file, text) {
	await fs.promises.writeFile(file + '.new', text, { mode: 0o600 });
	await fs.promises.rename(file + '.new', file);
}
const statOf = file => fs.promises.stat(file).catch(() => null);
async function canWriteIn(dir) {
	const probe = path.join(dir, `.dmid-${crypto.randomBytes(6).toString('hex')}`);
	try {
		await (await fs.promises.open(probe, 'wx')).close();
		await fs.promises.rm(probe);
		return true;
	} catch(e) { return false; }
}

// What went wrong, for people. Most messages can be shown as they are.
function plain(e) {
	if(e.code === 'uploaded') return 'This file has been uploaded already.';
	if(e.code === 'changed') return 'This file is not the same any more as when its upload began.';
	if(e.code === 'ENOENT' && e.path) return `${e.path} is not there any more.`;
	if((e.code === 'EACCES' || e.code === 'EPERM') && e.path) return `This app may not use ${e.path}.`;
	if(e.code === 'ENOSPC') return 'The disk is full.';
	return e.message;
}

// The settings are entered in a window, where they have other names than in a file.
const NAMES = { host: 'the address', port: 'the port', user: 'the user name', pass: 'the password', connections: 'the number of connections' };
function named(work) {
	try { return work(); } catch(e) {
		if(e instanceof dmid.config.ConfigError) e.message = e.message.replace(/"(\w+)"/g, (all, name) => NAMES[name] || all);
		throw e;
	}
}

class Engine extends EventEmitter {
	// dir: where to keep what has to outlast the program. opts:
	//   log(text), extra (see lib/dmid/page.js), env (for ffmpeg)
	//   drive: see drive.js
	//   how: more options for uploads, for tests. wait: see care.js, also for tests
	constructor(dir, opts) {
		super();
		this.dir = dir;
		this.opts = opts || {};
		this.log = this.opts.log || (() => {});
		this.lines = new Lines(this.log);
		this.care = new Care(this, this.opts.wait);
		this.plain = plain;
		this.jobs = [];
		this.running = new Map(); // id of a job -> { stop, ended, lane }
		this.recent = [];         // links that were opened, the last one first
		this.libraries = [];      // { file, published, care: id of the link under which it is looked after, inbox: a folder, paste: { folder }: see libraryPaste }
		this.inboxes = new Map(); // library file -> Inbox
		this.pasting = new Map(); // library file -> { intake, ids: of its links, problem }: those into which can be pasted on the drive
		this.owners = new Map();  // library file -> { time, ids, title }
		this.drive = new Drive(this, this.opts.drive);
		this.infos = new Map();   // file -> what ffprobe says about it
		this.settings = null;
		this.timer = null;
		// What was watched, and how far, also on the user's other devices.
		this.keeper = new dmid.Keeper({ file: path.join(dir, 'watched.json'), log: this.log, conn: () => this.lines.ready ? this.lines.canPost ? this.lines.aside : { read: this.lines.read } : null });
	}

	// Returns { url, port, key } of the page. port, key: what to use if possible.
	async start(settings, port, key) {
		await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
		await this._load();
		this.server = new dmid.StreamServer(this.lines.read, { log: this.log, key, extra: this.opts.extra, keeper: this.keeper, onopen: item => this._remember(item) });
		const url = await this.server.listen(port || 0).catch(e => {
			if(e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
			return this.server.listen(0);
		});
		await this.configure(settings);
		if(this.older) await this._takeOn();
		for(const known of this.libraries.filter(l => l.paste)) await this._openIntake(known).catch(() => {}); // the page says so
		this.drive._takeIn();
		this.drive.begin(); // the window does not wait for it
		this._watchInboxes();
		return { url, port: this.server.server.address().port, key: this.server.key };
	}

	// Stops everything so that it can go on the next time.
	async stop() {
		this.stopped = true;
		clearTimeout(this.timer);
		clearTimeout(this.watching);
		const all = [...this.running.values()];
		for(const r of all) r.stop.abort(new Stopped());
		await Promise.all([...all.map(r => r.ended), this.care.stop(), this.keeper.close(), this.drive.stop()]);
		clearTimeout(this.pasteTold);
		for(const { intake } of this.pasting.values()) if(intake) await intake.close();
		await this._save();
		if(this.server) this.server.close();
		await this.keeper.flush(); // what the window said in the meantime
		this.lines.close();
	}

	// --- Settings -----------------------------------------------------------

	_check(settings) {
		const { servers = [], post, small: versionsToMake, parity = dmid.link.DEFAULTS.gp, care, updates: news } = settings || {};
		if(!Number.isInteger(parity) || parity < 1 || parity > 32) throw new dmid.config.ConfigError('The number of repair articles should be from 1 to 32');
		return {
			servers: servers.map((s, i) => named(() => dmid.config.checkServer(s, servers.length > 1 ? `News server ${i + 1}` : 'The news server'))),
			posting: dmid.config.checkPosting(post), small: dmid.config.checkSmall(versionsToMake), parity, care: checkCare(care), updates: this._newsLink(news)
		};
	}

	// Takes new settings. Rejects, and changes nothing, if something is wrong with
	// them. What is going on is interrupted for a moment if the servers changed.
	async configure(settings) {
		const next = this._check(settings), before = this.settings;
		const same = before && JSON.stringify([before.servers, before.posting]) === JSON.stringify([next.servers, next.posting]);
		this.settings = next;
		if(before && before.updates !== next.updates) this.update = null; // whoever that was from is not asked any more
		if(same) return this.care.next(); // how often that is done may be another
		this.changing = true;
		const all = [...this.running.entries()];
		for(const [id, r] of all) {
			this._job(id).state = 'waiting';
			r.stop.abort(new Stopped());
		}
		await Promise.all([...all.map(([, r]) => r.ended), this.care.stop()]);
		this.lines.set(next);
		this.changing = false;
		for(const i of this.server.items.values()) if(!i.list) i.lookAgain = 0;
		if(this.lines.ready && !(before && before.servers.length)) for(const r of this.recent.slice().reverse()) try { this.server.open(r.link); } catch(e) { /* not valid any more */ }
		for(const j of this.jobs) j.retryAt = 0;
		this._next();
		this.care.wake();
		this.keeper.again();
		this.keeper.look().catch(() => {});
	}

	// Tries settings without using them. what: 'login', or 'post' to post one
	// article as well and wait until it can be read back.
	async test(settings, what) {
		const conf = this._check(settings);
		if(!conf.servers.length) throw new dmid.config.ConfigError('Enter the name of your news server');
		const step = (name, more) => this.emit('event', 'test', Object.assign({ step: name }, more));
		const pools = conf.servers.map(s => new dmid.Pool(Object.assign({}, s, { connections: 1 }), { timeout: 30000, maxConnectFailures: 2, onlog: this.log }));
		try {
			for(const p of pools) {
				step('login', { host: p.server.host });
				await dmid.trial.reach(p);
			}
			if(what !== 'post') return;
			if(!conf.posting.groups.length) throw new dmid.config.ConfigError('To upload, enter a newsgroup to post to');
			const post = pools[Math.max(0, conf.servers.findIndex(s => s.post))];
			await dmid.trial.tryPosting({ read: pools, post, posting: conf.posting }, { log: this.log, onstep: step, patience: 180000 });
		} finally { pools.forEach(p => p.close()); }
	}

	// What it has to work with.
	async tools() {
		return { ffmpeg: await convert.version({ env: this.opts.env }).catch(() => null) };
	}

	// --- What outlasts the program --------------------------------------------

	async _load() {
		let saved = null;
		const file = path.join(this.dir, 'state.json');
		try { saved = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch(e) {
			if(e.code !== 'ENOENT') {
				// Rather start empty than not at all, but keep it: it may hold links.
				this.log(`Could not read ${file}: ${e.message}`);
				await fs.promises.rename(file, `${file}.${Date.now()}.damaged`).catch(() => {});
			}
		}
		if(!saved || typeof saved !== 'object') return;
		this.care.load(saved.care);
		this.drive.load(saved.drive);
		this.jobs = Array.isArray(saved.jobs) ? saved.jobs.filter(j => j && LANES[j.kind]) : [];
		for(const j of this.jobs) if(j.state === 'working') j.state = 'waiting';
		this.recent = Array.isArray(saved.recent) ? saved.recent : [];
		this.libraries = Array.isArray(saved.libraries) ? saved.libraries : [];
		this.older = !saved.care; // it was written by a version of the app that did not look after uploads
	}
	// Then what it has uploaded and published is looked after from now on.
	async _takeOn() {
		for(const j of this.jobs) if(j.kind === 'upload' && j.uploaded) await this._lookAfter(j.link, { name: j.name, file: j.clean ? undefined : j.file });
		for(const l of this.libraries) if(l.published) {
			await curate.load(l.file).then(lib => this._lookAfterLibrary(l, lib), e => this.log(`${l.file}: ${e.message}`));
		}
	}
	_lookAfter(link, about) { return this.care.add(link, about).catch(e => this.log(`${about.name} cannot be looked after: ${e.message}`)); }
	// A library is looked after under the first of its links that gets updates, and leads somewhere already.
	async _lookAfterLibrary(known, lib) {
		const [first] = curate.readersOf(lib).filter(r => r.posted && r.posted.revision !== undefined), before = known.care || dmid.link.id(curate.linkOf(lib));
		if(!first) {
			// Nobody gets updates any more. What is in it is looked after by itself.
			known.care = undefined;
			if(this.care.has(before)) await this.care.remove(before);
			return;
		}
		known.care = dmid.link.id(first.link);
		if(before !== known.care && this.care.has(before)) await this.care.remove(before);
		return this._lookAfter(dmid.link.formatLibrary(first.link), { name: lib.title });
	}
	// The other links to one of the user's own libraries, for repairs.
	async peopleOf(id) {
		for(const { file } of this.libraries) {
			const lib = await curate.load(file).catch(() => null), readers = lib ? curate.readersOf(lib) : [];
			if(readers.some(r => dmid.link.id(r.link) === id)) return readers.filter(r => dmid.link.id(r.link) !== id);
		}
		return [];
	}
	_save() {
		if(this.saveWanted) return this.saving;
		this.saveWanted = true;
		this.saving = Promise.resolve(this.saving).then(async () => {
			this.saveWanted = false;
			const { recent, libraries } = this, jobs = this.jobs.map(j => Object.assign({}, j, { progress: undefined }));
			await writeWhole(path.join(this.dir, 'state.json'), JSON.stringify({ jobs, recent, libraries, care: this.care.entries, drive: this.drive.saved() }, null, '\t'));
		}).catch(e => this.log(`Could not save the list of uploads and downloads: ${e.message}`));
		return this.saving;
	}

	_remember(item) {
		const link = item.isLibrary ? dmid.link.formatLibrary(item.link) : dmid.link.format(item.link);
		this.recent = [{ id: item.id, link }, ...this.recent.filter(r => r.id !== item.id)].slice(0, 24);
		this._save();
	}
	// Takes links off the start page: one, or all without an id.
	forget(id) {
		for(const r of this.recent) if(id === undefined || r.id === id) this.server.forget(r.id);
		this.recent = id === undefined ? [] : this.recent.filter(r => r.id !== id);
		this._save();
	}

	// --- The list of jobs -------------------------------------------------------

	list() { return this.jobs.map(j => this._describe(j)); }
	_job(id) {
		const job = this.jobs.find(j => j.id === id);
		if(!job) throw new Error('This entry is not in the list any more');
		return job;
	}
	_describe(job) {
		const { place, journal, tries, copied, begun, ...shown } = job;
		if(job.progress) shown.progress = Object.assign({ all: overall(job) }, job.progress);
		const type = media.contentType(job.name) || '', smaller = (job.watchable || []).length > 0;
		// plays: whether a TV can play it now. What none of them knows may have a small version that it does.
		return Object.assign(shown, { video: small.looksLikeVideo(job.name), shows: !!type, plays: smaller || (job.state === 'done' && /^(video|audio)\//.test(type)) });
	}
	// Tells about a job, a few times a second at most.
	_tell(job, now) {
		if(now) {
			clearTimeout(job.telling);
			Object.defineProperty(job, 'telling', { value: null, writable: true, configurable: true });
			this.emit('event', 'job', this._describe(job));
			this._status();
		} else if(!job.telling)
			Object.defineProperty(job, 'telling', { value: setTimeout(() => { if(this.jobs.includes(job)) this._tell(job, true); }, 250), writable: true, configurable: true });
	}
	// What the app keeps the computer awake for, and shows in the taskbar. Checks that it makes
	// by itself do not count: they go on another time, and nobody waits for them.
	_status() {
		const working = this.jobs.filter(j => j.state === 'working'), open = this.jobs.filter(j => j.state === 'working' || j.state === 'waiting');
		const done = working.reduce((n, j) => n + overall(j), 0) / (working.length || 1);
		const status = { working: working.length, waiting: open.length - working.length, done };
		if(JSON.stringify(status) === this.told) return;
		this.told = JSON.stringify(status);
		this.emit('event', 'status', status);
	}

	_add(job) {
		job = Object.assign({ id: crypto.randomBytes(8).toString('hex'), state: 'waiting', added: Date.now(), at: 0, notes: [] }, job);
		this.jobs.push(job);
		this._save();
		this._tell(job, true);
		return job;
	}

	// Starts what can be started: one upload and one download at a time, because
	// two would only share the line.
	_next() {
		if(this.stopped || this.changing) return;
		clearTimeout(this.timer);
		this.timer = null;
		if(!this.lines.ready) return;
		let soon = Infinity;
		for(const lane of ['post', 'get']) {
			if([...this.running.values()].some(r => r.lane === lane)) continue;
			const waiting = this.jobs.filter(j => j.state === 'waiting' && !j.removed && LANES[j.kind] === lane);
			const job = waiting.find(j => !(j.retryAt > Date.now()));
			if(job) this._run(job, lane);
			else for(const j of waiting) soon = Math.min(soon, j.retryAt);
		}
		if(soon < Infinity) this.timer = setTimeout(() => this._next(), Math.max(100, soon - Date.now()));
	}

	_share() {
		const all = [...this.running.values()], caring = !!this.care.running;
		this.lines.share(caring || all.some(r => r.lane === 'post'), caring || all.some(r => r.lane === 'get' || r.reads));
	}

	_run(job, lane) {
		const stop = new AbortController(), run = { stop, lane, reads: ['rows', 'full'].includes(job.kind) };
		Object.assign(job, { state: 'working', error: undefined, startAgain: undefined, retryAt: 0, progress: { phase: 'start', done: job.at || 0 } });
		this.running.set(job.id, run);
		this._share();
		this._save();
		this._tell(job, true);
		const work = { upload: this._upload, download: this._download, publish: this._publish, rows: this._addRows, full: this._readAll }[job.kind];
		run.ended = Promise.resolve().then(() => work.call(this, job, stop.signal)).then(() => {
			Object.assign(job, { state: 'done', finished: Date.now(), tries: 0, at: 1 });
		}, e => {
			if(stop.signal.aborted) {
				if(job.state === 'working') job.state = 'waiting'; // the program ends
				return;
			}
			this.log(`${job.name}: ${e.stack || e.message}`);
			job.error = plain(e);
			if(!e.permanent && (e.kind === 'network' || e.kind === 'limit')) {
				// The server cannot be reached. That passes, so do not give up.
				job.tries = (job.tries || 0) + 1;
				job.state = 'waiting';
				job.retryAt = Date.now() + Math.min(600000, 15000 * 2 ** Math.min(6, job.tries));
			} else {
				job.state = 'failed';
				job.startAgain = e.code === 'changed' || undefined;
			}
		}).then(() => {
			if(job.state !== 'done' && job.progress) job.at = job.progress.done;
			delete job.progress;
			this.running.delete(job.id);
			this._share();
			this._save();
			if(!job.removed) this._tell(job, true);
			if(['done', 'failed'].includes(job.state) && !job.removed) this.emit('event', 'ended', this._describe(job));
			this._next();
			if(job.care) this.care.next();
		});
	}

	// The computer has a network again: what is waiting for the server can go on.
	wake() {
		this.lines.retry();
		for(const j of this.jobs) if(j.state === 'waiting' && j.retryAt) this.resume(j.id);
		this.care.wake();
	}

	async pause(id) {
		const job = this._job(id), run = this.running.get(id);
		if(job.state !== 'working' && job.state !== 'waiting') return;
		job.state = 'paused';
		if(run) {
			run.stop.abort(new Stopped());
			await run.ended;
		} else { this._save(); this._tell(job, true); }
	}
	// Goes on, or tries again. fresh: from the beginning, for a file that changed.
	resume(id, fresh) {
		const job = this._job(id);
		if(!['paused', 'failed', 'waiting'].includes(job.state) || this.running.has(id)) return;
		Object.assign(job, { state: 'waiting', error: undefined, retryAt: 0, tries: 0 });
		if(fresh) Object.assign(job, { restart: true, copied: undefined, link: undefined, begun: undefined, at: 0 });
		this.lines.retry();
		this._save();
		this._tell(job, true);
		this._next();
	}
	// Takes an entry off the list. What is unfinished cannot go on after that; a
	// finished file and its link file stay where they are.
	async remove(id) {
		const job = this._job(id), run = this.running.get(id);
		if(job.removed) return; // that is going on
		Object.defineProperty(job, 'removed', { value: true });
		if(run) {
			run.stop.abort(new Stopped());
			await run.ended;
		}
		clearTimeout(job.telling);
		this.jobs.splice(this.jobs.indexOf(job), 1);
		const drop = f => fs.promises.rm(f, { recursive: true, force: true }).catch(e => this.log(`Could not remove ${f}: ${e.message}`));
		if(job.kind === 'upload' && job.place) {
			await drop(job.place.own);
			if(!job.uploaded) {
				await dmid.dropJournal(job.place.journal);
				for(const f of [job.place.workDir, job.place.copy]) await drop(f);
			}
		}
		if(job.kind === 'rows' && job.journal) await dmid.dropJournal(job.journal);
		if(job.kind === 'download' && job.state !== 'done') await dmid.dropDownload(dmid.link.parse(job.link), job.file);
		await drop(this._pictureFile(id));
		this._save();
		this.emit('event', 'removed', id);
		this._status();
		this._next();
	}
	// Takes everything off the list that is done.
	async clear(kind) {
		for(const j of this.jobs.filter(o => o.state === 'done' && LANES[o.kind] === LANES[kind])) await this.remove(j.id);
	}

	// --- Uploads ------------------------------------------------------------------

	// Finds out what there is to upload in what someone chose: files and folders.
	async examine(paths) {
		const found = [], been = new Set();
		let queue = paths.map(p => ({ file: path.resolve(p), chosen: true }));
		while(queue.length && found.length < MAX_FOUND) {
			const { file, chosen } = queue.shift(), st = await statOf(file), name = path.basename(file);
			if(!st || (!chosen && LEFTOVERS.test(name))) continue;
			if(st.isDirectory()) {
				// A link can lead back to a folder that it is in.
				const real = await fs.promises.realpath(file).catch(() => file);
				if(been.has(real)) continue;
				been.add(real);
				const names = await fs.promises.readdir(file).catch(() => []);
				queue = names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map(n => ({ file: path.join(file, n) })).concat(queue);
			} else if(st.isFile() && st.size && !found.some(f => f.file === file)) {
				const link = await fs.promises.readFile(file + '.dmid', 'utf8').catch(() => '');
				found.push({
					file, name, size: st.size, video: small.looksLikeVideo(file), uploaded: link.trim() || null,
					listed: this.jobs.some(j => j.kind === 'upload' && j.file === file && j.state !== 'done')
				});
			}
		}
		return found;
	}

	// More about one of them, which takes a moment: { info, picture, location, late,
	// noFfmpeg }. location: it says where it was filmed. late: its index comes last.
	async look(file) {
		const about = await media.inspect(file).catch(() => null);
		const out = { location: !!about && about.location, late: !!about && !about.indexFirst };
		try {
			if(small.looksLikeVideo(file)) {
				const info = await convert.probe(file, { env: this.opts.env });
				this.infos.set(file, info);
				out.info = { width: info.width, height: info.height, duration: info.duration, bitrate: info.bitrate };
			}
			out.picture = asUrl(await this._drawing(file));
		} catch(e) {
			if(e.missing) out.noFfmpeg = true;
			else this.log(`${file}: ${e.message}`);
		}
		return out;
	}
	async _drawing(file) {
		const { env } = this.opts, info = this.infos.get(file);
		if(info) return convert.picture(file, info.duration * .2, 320, { env });
		return /^image\//.test(media.contentType(file) || '') ? convert.picture(file, undefined, 320, { env }) : null;
	}

	_pictureFile(id) { return path.join(this.dir, 'pictures', id + '.jpg'); }
	// A small picture of what a job is about, as a data: address, or null.
	async picture(id) {
		const job = this._job(id), kept = this._pictureFile(id);
		const known = await fs.promises.readFile(kept).catch(() => null);
		if(known) return asUrl(known);
		if(!job.file || (job.kind === 'download' && job.state !== 'done')) return null;
		try {
			if(small.looksLikeVideo(job.file) && !this.infos.has(job.file)) this.infos.set(job.file, await convert.probe(job.file, { env: this.opts.env }));
			const data = await this._drawing(job.file);
			if(!data) return null;
			await fs.promises.mkdir(path.dirname(kept), { recursive: true });
			await fs.promises.writeFile(kept, data);
			return asUrl(data);
		} catch(e) { return null; }
	}

	// Puts files on the list. files: [{ file, name, clean, again }]
	//   clean: upload a copy without location data and with the index first
	//   again: also if there is a link for it already, which is then set aside
	// how: { sizes, stills, encoder, parity, library: { file, title, details } }
	async upload(files, how) {
		if(!this.lines.canPost) throw new Error(this.lines.ready ? 'To upload, first enter a newsgroup to post to in the settings.' : 'First enter your news server in the settings.');
		how = Object.assign({ parity: this.settings.parity }, this.settings.small || NONE, how);
		this._check(Object.assign({}, { servers: [] }, { small: { sizes: how.sizes, stills: how.stills, everywhere: how.everywhere, subtitles: how.subtitles, encoder: how.encoder }, parity: how.parity }));
		if(how.library) await curate.load(how.library.file); // better known before a long upload
		const added = [];
		for(const f of files) {
			const file = path.resolve(f.file), st = await fs.promises.stat(file);
			if(!st.isFile() || !st.size) throw new Error(`${path.basename(file)} is empty, or not a file.`);
			if(this.jobs.some(j => j.kind === 'upload' && j.file === file && j.state !== 'done')) continue;
			added.push(this._add({
				kind: 'upload', file, name: f.name || path.basename(file), size: st.size, clean: f.clean || undefined, again: f.again || undefined,
				sizes: how.sizes, stills: how.stills, everywhere: how.everywhere, subtitles: how.subtitles, encoder: how.encoder, parity: how.parity, library: how.library
			}));
		}
		this._next();
		return added.map(j => j.id);
	}

	// Where to keep what belongs to an upload: next to the file, as the command line
	// tool does, or in the app's own folder if nothing can be written there.
	async _place(job) {
		if(job.place) return job.place;
		const own = path.join(this.dir, 'work', job.id), { dir, name, ext } = path.parse(job.file);
		if(await canWriteIn(dir)) {
			job.place = { own, journal: job.file + '.dmid-upload', linkFile: job.file + '.dmid', workDir: job.file + '.dmid-small', copy: path.join(dir, `${name}.dmid-copy${ext}`) };
		} else {
			await fs.promises.mkdir(own, { recursive: true });
			await fs.promises.mkdir(path.join(this.dir, 'links'), { recursive: true });
			job.place = { own, journal: path.join(own, 'journal'), linkFile: path.join(this.dir, 'links', `${name}${ext}.${job.id}.dmid`), workDir: path.join(own, 'small'), copy: path.join(own, 'copy' + ext) };
		}
		this._save();
		return job.place;
	}

	async _upload(job, signal) {
		if(!job.uploaded) await this._post(job, signal);
		if(!job.library || job.inLibrary) return;
		// From here on a problem has nothing to do with the upload, which is done.
		const { file, title, details, cover } = job.library;
		job.progress = { phase: 'publish', done: 0 };
		this._tell(job, true);
		const beside = job.place.linkFile === job.file + '.dmid';
		await curate.edit(file, async lib => {
			const { entry } = await curate.add(lib, file, beside ? job.file : job.link, path.dirname(job.file), { title, details, cover, about: { env: this.opts.env } });
			if(!beside) entry.file = job.file;
		});
		await this._publishNow(file, job, signal, true);
		job.inLibrary = true;
	}

	async _post(job, signal) {
		const place = await this._place(job), { env } = this.opts, pace = new Pace();
		const note = text => { if(!job.notes.includes(text)) job.notes.push(text); };
		const phase = (name, done) => {
			job.progress = Object.assign({}, job.progress, { phase: name, done: done || 0, speed: 0, left: 0 });
			this._tell(job);
		};
		// This upload is done, once its link is in the link file.
		const finish = async (link, more) => {
			Object.assign(job, { uploaded: true, link, linkFile: place.linkFile }, more);
			await this._lookAfter(link, { name: job.name, file: job.clean ? undefined : job.file });
			await this._save();
			for(const f of [place.own, ...(job.clean ? [place.copy] : [])]) await fs.promises.rm(f, { recursive: true, force: true });
		};
		// The program may have ended in that very moment, before it could note that.
		if(job.begun && (await fs.promises.readFile(place.linkFile, 'utf8').catch(() => '')).trim() === job.begun) {
			await dmid.dropJournal(place.journal);
			await fs.promises.rm(place.workDir, { recursive: true, force: true });
			return finish(job.begun);
		}
		job.notes = [];
		if(job.again && fs.existsSync(place.linkFile)) {
			for(let n = 1; ; n++) {
				const old = `${place.linkFile}.old` + (n > 1 ? n : '');
				if(fs.existsSync(old)) continue;
				await fs.promises.rename(place.linkFile, old);
				break;
			}
			job.again = undefined;
			this._save();
		}

		let source = job.file;
		if(job.clean) {
			const now = await fs.promises.stat(job.file), copy = await statOf(place.copy);
			const task = [now.size, now.mtimeMs, copy && copy.size, copy && copy.mtimeMs].join();
			if(!copy || job.copied !== task) {
				phase('copy');
				const info = await convert.probe(job.file, { env, signal });
				await dmid.checkSpace(path.dirname(place.copy), now.size);
				await convert.remux(job.file, place.copy, info, { env, signal, onprogress: p => { job.progress.done = p.done; this._tell(job); } });
				const made = await fs.promises.stat(place.copy);
				job.copied = [now.size, now.mtimeMs, made.size, made.mtimeMs].join();
				job.restart = true; // whatever was sent before was something else
				this._save();
			}
			source = place.copy;
		}

		let extra = null;
		if((job.sizes.length || job.everywhere || job.subtitles || job.stills) && small.looksLikeVideo(job.file)) {
			phase('look');
			const settings = { sizes: job.sizes, stills: job.stills, everywhere: job.everywhere !== false, subtitles: job.subtitles !== false, encoder: job.encoder || 'auto' };
			try {
				const plan = await small.prepare(source, settings, { env, signal, beside: job.file });
				if(small.isWorth(plan.want)) extra = Object.assign(plan, { settings });
				else note('This video is small enough already, so it needs no small version.');
			} catch(e) {
				if(signal.aborted || e.name !== 'ConvertError') throw e;
				note(e.missing ? 'There is no small version, because ffmpeg is not installed.' : `There is no small version: ${e.message}`);
			}
		}

		const options = Object.assign({}, this.lines.conn, this.opts.how, {
			file: source, name: job.name, gp: job.parity, restart: job.restart, signal, env,
			journal: place.journal, linkFile: place.linkFile, workDir: place.workDir,
			log: text => this.log(`${job.name}: ${text}`), debug: text => this.log(`${job.name}: ${text}`),
			onlink: text => { job.begun = text; return this._save(); },
			onprogress: ({ phase: name, done, total }) => {
				const p = job.progress;
				if(p.phase !== name) { phase(name); pace.points = []; }
				job.progress.done = done / total;
				if(name === 'post') {
					pace.add(done);
					const speed = pace.perSecond;
					Object.assign(job.progress, { speed: Math.round(speed / total * job.size), left: speed ? Math.round((total - done) / speed) : 0 });
				}
				this._tell(job);
			},
			onstep: s => {
				const was = job.progress.small || {};
				job.progress.small = s.step === 'convert' ? { step: 'convert', done: s.done, speed: s.speed, how: s.method ? s.method.name : was.how }
					: s.step === 'upload' ? { step: 'upload', done: s.done } : { step: 'list', done: 1 };
				this._tell(job);
			},
			onwatchable: (text, list) => {
				job.link = text;
				job.watchable = list.versions.map(versions.label);
				job.progress.small = { step: 'ready', done: 1 };
				this._save();
				this._tell(job, true);
			}
		});
		const starting = extra ? small.uploadVideo(options, extra) : dmid.upload(options);
		job.restart = undefined; // it has begun anew, so from now on it goes on
		const result = await starting;
		if(result.smallError) note(`The small version could not be made: ${plain(result.smallError)} The original is fine.`);
		await finish(result.text, { watchable: result.list ? result.list.versions.map(versions.label) : undefined });
	}

	// --- Downloads ------------------------------------------------------------------

	// Puts a file on the list. what: { id } of something that is open in the
	// window, or { link }; folder: where to save it
	async download(what, folder) {
		const open = what.id && this.server._find(what.id);
		const link = open ? open.link : dmid.link.parse(what.link || '');
		// Of a file in a folder of a library, others can be in the same upload.
		const piece = open && open.part ? { at: open.at, size: open.size } : undefined;
		const text = dmid.link.format(link), same = this.jobs.find(j => j.kind === 'download' && j.link === text && j.state !== 'done' && (j.piece || {}).at === (piece || {}).at);
		if(same) return same.id;
		await fs.promises.mkdir(folder, { recursive: true });
		const name = piece ? open.name : dmid.link.safeName(link), { name: stem, ext } = path.parse(name);
		let file;
		for(let n = 1; ; n++) {
			file = path.join(folder, n > 1 ? `${stem} (${n})${ext}` : name);
			if(!fs.existsSync(file) && !this.jobs.some(j => j.kind === 'download' && j.state !== 'done' && j.file === file)) break;
		}
		const job = this._add({ kind: 'download', name: path.basename(file), file, link: text, size: piece ? piece.size : link.xl, piece });
		this._next();
		return job.id;
	}

	async _download(job, signal) {
		const pace = new Pace(), link = dmid.link.parse(job.link);
		job.progress.phase = 'get';
		// The program may have ended in the moment when this was done, before it could
		// note that. The name was free when it began.
		if(job.begun && !fs.existsSync(dmid.partFile(link, job.file)) && ((await statOf(job.file)) || {}).size === job.size) return;
		job.begun = true;
		await this._save();
		const get = job.piece ? (pools, file, opts) => dmid.downloadPiece(link, job.piece, pools, file, opts) : (pools, file, opts) => dmid.download(link, pools, file, opts);
		const { stats } = await get(this.lines.read, job.file, {
			signal, priority: 2, log: text => this.log(`${job.name}: ${text}`), retryDelay: (this.opts.how || {}).retryDelay,
			onprogress: ({ step, at, size, stats: now, done, total }) => {
				// Parts that are missing are looked for, and calculated after all others are there.
				const p = Object.assign(job.progress, { done: at / size, step, part: step === 'get' ? undefined : done / total, repaired: now.repaired });
				if(step === 'get') {
					pace.add(at);
					const speed = pace.perSecond;
					Object.assign(p, { speed: Math.round(speed), left: speed ? Math.round((size - at) / speed) : 0 });
				} else pace.points = [];
				this._tell(job);
			}
		});
		job.repaired = stats.repaired || undefined;
		// Lets Windows know where the file comes from, as browsers do, so that it
		// asks before a program from a stranger is started.
		if(process.platform === 'win32') await fs.promises.writeFile(job.file + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => {});
	}

	// --- Looking after uploads ----------------------------------------------------------

	careList() { return this.care.list(); }
	// what: a link, or a file: one that holds a link, or that was uploaded
	async careAdd(what) {
		if(/^\s*magnet:/i.test(what)) return this.care.add(what);
		const { link, file } = await curate.resolve(what, '/');
		return this.care.add(dmid.link.format(link), { file });
	}
	careCheck(id) { this.care.check(id); }
	async careRemove(id) {
		for(const j of this.jobs.filter(o => o.care === id && o.state !== 'done')) await this.remove(j.id);
		return this.care.remove(id);
	}
	careOriginal(id, file) { return this.care.useOriginal(id, file); }

	// Where to keep notes while extra repair data is made, and that data itself: next
	// to the original, or in the app's own folder if nothing can be written there.
	async notesFor(file, id) {
		if(file && await canWriteIn(path.dirname(file))) return file + '.dmid-rows';
		await fs.promises.mkdir(path.join(this.dir, 'work'), { recursive: true });
		return path.join(this.dir, 'work', `${id}.dmid-rows`);
	}
	// Puts something that takes long on the list of jobs, for something that is looked
	// after. kind: 'rows' or 'full', see LANES
	async careJob(id, kind) {
		const e = this.care.get(id), same = this.jobs.find(j => j.kind === kind && j.care === id && j.state !== 'done');
		if(kind !== 'full' && kind !== 'rows') throw new Error('There is no such job');
		if(kind === 'rows' && !this.lines.canPost) throw new Error(this.lines.ready ? 'To add repair data, first enter a newsgroup to post to in the settings.' : 'First enter your news server in the settings.');
		if(same) {
			this.resume(same.id);
			return same.id;
		}
		const file = await this.care.originalOf(e), job = this._add({ kind, care: id, name: e.name, link: e.link, size: e.size, file });
		this._next();
		return job.id;
	}
	// How far one of these jobs is.
	_onstep(job) {
		return p => {
			job.progress = Object.assign({ phase: p.phase, done: p.done / p.total }, p.what ? { what: p.what } : {});
			this._tell(job);
		};
	}
	async _addRows(job, signal) {
		const e = await this.care.leave(job.care), link = dmid.link.parse(job.link), log = text => this.log(`${job.name}: ${text}`);
		const add = async file => {
			const journal = await this.notesFor(file, e.id);
			if(job.journal && job.journal !== journal) await dmid.dropJournal(job.journal); // of another try
			job.journal = journal;
			await this._save();
			return dmid.addRows(link, new dmid.Reader(link, this.lines.read, { log }), Object.assign({}, this.lines.conn, this.opts.how, { file, journal, signal, log, priority: 2, onprogress: this._onstep(job) }));
		};
		const { rows } = await add(await this.care.originalOf(e));
		if(e.result) e.result = Object.assign({}, e.result, { rows });
		this.care._tell(e, true);
	}
	async _readAll(job, signal) {
		const e = await this.care.leave(job.care), step = this._onstep(job);
		const result = await this.care.look(e, signal, p => step(Object.assign({}, p, { phase: p.phase === 'check' ? 'full' : p.phase })), { full: true, limit: Infinity });
		this.care.done(e, Object.assign(result, { full: true }));
		job.repaired = result.restored || undefined;
		job.lost = result.lost.length ? result.lost : undefined;
		this.care._tell(e, true);
	}

	// --- Libraries --------------------------------------------------------------------

	_library(file) {
		const known = this.libraries.find(l => l.file === file);
		if(!known) throw new Error('This library is not in the list any more.');
		return known;
	}
	_librariesChanged() {
		this._save();
		this.emit('event', 'libraries');
	}
	// What of a library others get to see, to know whether that has changed.
	_mark(lib) {
		return crypto.createHash('sha256').update(JSON.stringify([lib.title, lib.cover, lib.details, lib.files.map(f => [f.title, f.link, f.cover, f.details, ...(curate.FIELDS.some(k => f[k] !== undefined) ? [curate.FIELDS.map(k => f[k])] : [])]), ...(lib.people || lib.shared === false ? [lib.shared !== false, (lib.people || []).map(p => p.key)] : []), ...((lib.folders || []).length ? [lib.folders.map(f => [f.name, f.path])] : [])])).digest('hex').slice(0, 24);
	}
	_describeLibrary({ file, published }, lib) {
		const link = curate.linkOf(lib), [first] = curate.readersOf(lib), inside = dmid.tree.parseTop(lib.posted.folders);
		return { file, id: dmid.link.id(link), title: lib.title, link: dmid.link.formatLibrary(link), open: first ? dmid.link.formatLibrary(first.link) : null, shared: lib.shared !== false,
			people: (lib.people || []).map(p => ({ name: p.name, link: dmid.link.formatLibrary(curate.linkOf(lib, p)), ready: !!p.posted && p.posted.revision !== undefined })), files: lib.files.length, folders: (lib.folders || []).map(f => ({ name: f.name, path: path.resolve(path.dirname(file), f.path), moved: f.moved === true })), inside: inside ? inside.files : 0, published: !!published, changed: published !== this._mark(lib), inbox: (this.libraries.find(l => l.file === file) || {}).inbox || '' };
	}

	async libraryList() {
		return Promise.all(this.libraries.map(async known => {
			try { return this._describeLibrary(known, await curate.load(known.file)); } catch(e) { return { file: known.file, title: path.basename(known.file), problem: plain(e) }; }
		}));
	}
	// Starts a library, in the app's own folder.
	async libraryCreate(title) {
		const dir = path.join(this.dir, 'libraries');
		await fs.promises.mkdir(dir, { recursive: true });
		const name = title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 80) || 'library';
		for(let n = 1; ; n++) {
			const file = path.join(dir, `${name}${n > 1 ? ' ' + n : ''}.json`);
			if(fs.existsSync(file)) continue;
			await curate.create(file, { title });
			this.libraries.push({ file, published: null });
			this._librariesChanged();
			return file;
		}
	}
	// Takes on a library that was made before, perhaps on another computer.
	async libraryOpen(file) {
		file = path.resolve(file);
		const lib = await curate.load(file);
		if(!this.libraries.some(l => l.file === file)) {
			this.libraries.push({ file, published: lib.posted.revision === undefined ? null : 'before' });
			this._librariesChanged();
		}
		return file;
	}
	// Takes a library off the list. Its file stays: it holds the only key.
	async libraryForget(file) {
		if(this._library(file).paste) await this.libraryPaste(file, null);
		this.libraries.splice(this.libraries.indexOf(this._library(file)), 1);
		this._librariesChanged();
	}

	// A library as the page can edit it.
	async libraryRead(file) {
		const known = this._library(file), lib = await curate.load(file);
		return Object.assign(this._describeLibrary(known, lib), {
			shown: lib.files.map(f => f.link), // for libraryWrite: what somebody who edits this knows of
			cover: lib.cover || '', details: lib.details || {}, places: lib.places === true,
			entries: lib.files.map(f => {
				let link = null;
				try { link = dmid.link.parse(f.link); } catch(e) { /* said when it is published */ }
				// usual: the section where it is unless somebody says something else
				const usual = link ? dmid.library.usualCategory(dmid.link.safeName(link), f.series) : 'other';
				return { title: f.title, link: f.link, cover: f.cover || '', details: f.details || {}, ...pickFields(f), usual, section: dmid.library.CATEGORIES.includes(f.category) ? f.category : usual, id: link && dmid.link.id(link), name: link && dmid.link.safeName(link), sound: !!link && media.isSound(dmid.link.safeName(link)), size: link && link.xl };
			})
		});
	}
	// Writes what was edited: { title, cover, details, places, entries: [{ title, link, cover, details, series, … }] }
	libraryWrite(file, data) {
		return this._change(file, lib => {
			const before = new Map(lib.files.map(f => [f.link, f])), dir = path.dirname(file), shown = data.shown && new Set(data.shown), written = new Set(data.entries.map(e => e.link));
			// What came into the library while somebody was editing was not on the page, so nobody has taken it out.
			const since = shown ? lib.files.filter(f => !shown.has(f.link) && !written.has(f.link)) : [];
			Object.assign(lib, { title: data.title, cover: curate.coverFrom(file, dir, data.cover, true), details: data.details, places: data.places || undefined, files: [...data.entries.map(e =>
				Object.assign({}, before.get(e.link), pickFields(e, true), { title: e.title, link: e.link, cover: curate.coverFrom(file, dir, e.cover), details: e.details })), ...since] });
			curate.check(lib, dir);
		});
	}
	// Adds what was uploaded: links, .dmid files, or files with one of those next to them.
	libraryAdd(file, what) {
		return this._change(file, async lib => {
			let added = 0;
			for(const w of what) if((await curate.add(lib, file, w.trim(), path.dirname(file), { about: { env: this.opts.env } })).isNew) added++;
			curate.check(lib, path.dirname(file));
			return added;
		});
	}
	// Whole folders, with everything that is in them now and later. Returns their names in the library.
	libraryAddFolders(file, dirs) {
		return this._change(file, lib => dirs.map(dir => {
			let name = path.basename(path.resolve(dir)) || 'Files';
			for(let n = 2; (lib.folders || []).some(f => f.name.toLowerCase() === name.toLowerCase()); n++) name = `${path.basename(path.resolve(dir)) || 'Files'} (${n})`;
			return curate.addFolder(lib, file, dir, name).name;
		}));
	}
	libraryDropFolder(file, name) { return this._change(file, lib => { lib.folders = lib.folders.filter(f => f.name !== name); if(!lib.folders.length) delete lib.folders; }); }
	// Links for single people. A new one works when the library has been published.
	async _change(file, work) {
		this._library(file);
		const result = await curate.edit(file, work);
		this._librariesChanged();
		return result;
	}
	libraryGive(file, name) { return this._change(file, lib => { curate.give(lib, name); }); }
	// No more updates for this person, or without a name, for the link that is the same for everybody.
	async libraryStop(file, name) {
		await this._change(file, lib => { if(name === undefined) lib.shared = false; else curate.stop(lib, name); });
		const known = this._library(file);
		if(known.published) await this._lookAfterLibrary(known, await curate.load(file));
	}
	libraryShare(file) { return this._change(file, lib => { delete lib.shared; }); }

	async libraryToTable(file, out) {
		await this._notALibrary(out);
		await fs.promises.writeFile(out, curate.toTable(await curate.load(file)), { mode: 0o600 });
	}
	// A copy of the library file, to be kept somewhere safe.
	async libraryBackUp(file, out) {
		this._library(file);
		await this._notALibrary(out, (await curate.load(file)).key);
		if(path.resolve(out) !== file) await fs.promises.copyFile(file, out);
	}
	// A library file has the only key to its library, so nothing else may take its
	// place, not even if someone chose it by mistake. key: except for this library
	async _notALibrary(out, key) {
		const st = await statOf(out), text = st && st.size < 1e8 ? await fs.promises.readFile(out, 'utf8').catch(() => '') : '';
		if(!curate.isLibraryFile(text) || (key && text.includes(JSON.stringify(key)))) return;
		throw new Error(`${path.basename(out)} is a library file, with the only key to that library. Choose another name.`);
	}
	libraryFromTable(file, table) {
		return this._change(file, async lib => {
			const result = await curate.fromTable(lib, file, await fs.promises.readFile(table), path.dirname(table));
			curate.check(lib, path.dirname(file));
			return result;
		});
	}

	// The cover of a file in a library (id: of its link), or of the library itself, as
	// a data: address. null if there is none, or none that can be had quickly.
	async libraryCover(file, id) {
		const st = await fs.promises.stat(file), was = this.checked;
		if(!was || was.file !== file || was.time !== st.mtimeMs) {
			const lib = await curate.load(file);
			this.checked = { file, time: st.mtimeMs, posted: lib.posted, want: curate.check(lib, path.dirname(file)) };
		}
		const { want, posted } = this.checked, f = id ? want.files.find(o => o.id === id) : want, { env } = this.opts;
		if(!f || (f.cover && f.cover.none)) return null;
		if(!id && !f.cover) { // then it shows the first one of its files
			for(const { id: one } of want.files.slice(0, 5)) {
				const src = await this.libraryCover(file, one).catch(() => null);
				if(src) return src;
			}
			return null;
		}
		const key = await curate.coverKey(f.id, f.cover), kept = this._pictureFile(crypto.createHash('sha256').update(key).digest('hex').slice(0, 24));
		const known = await fs.promises.readFile(kept).catch(() => null);
		if(known) return asUrl(known);
		let data = null;
		if(posted.covers[key]) data = await dmid.library.readBytes(dmid.link.parse(posted.covers[key]), this.lines.read, { priority: 2, log: this.log });
		else if(f.cover && f.cover.file) data = await convert.picture(f.cover.file, undefined, 640, { env });
		else if(f.file && fs.existsSync(f.file) && small.looksLikeVideo(f.file)) data = await convert.picture(f.file, f.cover ? f.cover.at : (await convert.probe(f.file, { env })).duration * .2, 640, { env });
		else if(f.file && fs.existsSync(f.file) && /^image\//.test(media.contentType(f.file) || '')) data = await convert.picture(f.file, undefined, 640, { env });
		else if(f.file && fs.existsSync(f.file) && media.isSound(f.file)) data = await convert.attached(f.file, 640, { env });
		if(!data || !dmid.library.isJpeg(data)) return null;
		await fs.promises.mkdir(path.dirname(kept), { recursive: true });
		await fs.promises.writeFile(kept, data);
		return asUrl(data);
	}

	// Puts posting a library on the list, or its changes.
	async libraryPublish(file) {
		this._library(file);
		if(!this.lines.canPost) throw new Error(this.lines.ready ? 'To publish, first enter a newsgroup to post to in the settings.' : 'First enter your news server in the settings.');
		const lib = await curate.load(file);
		curate.check(lib, path.dirname(file));
		const same = this.jobs.find(j => j.kind === 'publish' && j.library === file && j.state !== 'done');
		if(same) this.resume(same.id);
		const job = same || this._add({ kind: 'publish', library: file, name: lib.title });
		this._next();
		return job.id;
	}
	// Folders that are moved into a library: published, read back, and only then deleted here.
	async libraryMove(file, dirs) {
		this._library(file);
		if(!this.lines.canPost) throw new Error(this.lines.ready ? 'To move files into a library, first enter a newsgroup to post to in the settings.' : 'First enter your news server in the settings.');
		const { folders } = await move.choose(file, dirs), lib = await curate.load(file);
		const job = this._add({ kind: 'publish', library: file, name: lib.title, move: folders });
		this._librariesChanged();
		this._next();
		return job.id;
	}
	// A folder from which whatever is put there is moved into the library, or with null, none any more.
	async libraryInbox(file, dir) {
		const known = this._library(file);
		this.inboxes.delete(file);
		if(!dir) delete known.inbox;
		else {
			if(!this.lines.canPost) throw new Error(this.lines.ready ? 'To move files into a library, first enter a newsgroup to post to in the settings.' : 'First enter your news server in the settings.');
			await move.openInbox(file, dir);
			known.inbox = path.resolve(dir);
		}
		await this._save();
		this._librariesChanged();
	}
	// Whether files can be pasted into a library on the drive. They are moved into it then, like those in an inbox.
	// how: { folder }: where they wait until they are uploaded, if not beside the library file. null: not any more
	async libraryPaste(file, how) {
		const known = this._library(file), before = this.pasting.get(file);
		if(before && before.intake) {
			const { writing, moving } = before.intake.status();
			if(writing || moving) throw new Error(writing ? 'Something is being copied into this library right now. Try again when that is finished.' : 'Files are being moved into this library right now. Try again when that is finished.');
			await before.intake.close();
		}
		this.pasting.delete(file);
		try {
			if(!how) return void delete known.paste;
			if(!this.lines.canPost) throw new Error(this.lines.ready ? 'To move files into a library, first enter a newsgroup to post to in the settings.' : 'First enter your news server in the settings.');
			const old = known.paste;
			known.paste = how.folder ? { folder: how.folder } : {};
			try { await this._openIntake(known); } catch(e) {
				this.pasting.delete(file);
				if(old) known.paste = old;
				else delete known.paste;
				throw e;
			}
		} finally {
			await this._save();
			await this.drive.pasting();
			this._librariesChanged();
		}
	}
	async _openIntake(known) {
		const entry = { intake: null, ids: new Set(), problem: '' };
		this.pasting.set(known.file, entry);
		try {
			Object.assign(entry, await this._linksOf(known.file));
			entry.intake = await dmid.drive.Intake.open(known.file, Object.assign({ folder: known.paste.folder, log: this.log, onchange: () => this._pasted(entry) }, this.opts.paste));
		} catch(e) {
			entry.problem = plain(e);
			throw e;
		}
	}
	// { ids: of the links under which one of the user's own libraries can be seen, title }
	async _linksOf(file) {
		const time = (await fs.promises.stat(file)).mtimeMs, before = this.owners.get(file);
		if(before && before.time === time) return before;
		const lib = await curate.load(file), now = { time, ids: new Set(curate.readersOf(lib).map(r => dmid.link.id(r.link))), title: lib.title };
		this.owners.set(file, now);
		if(this.pasting.has(file)) Object.assign(this.pasting.get(file), now);
		return now;
	}
	intakeOf(id) {
		for(const { intake, ids } of this.pasting.values()) if(ids.has(id)) return intake;
		return null;
	}
	detachIntakes() { return Promise.all([...this.pasting.values()].map(({ intake }) => intake && intake.detach())); }
	// What the page has to know about pasting into the library with this id: { own: its file, if it is one of the user's,
	// paste: whether that is on, waits: see Intake.status(), pasteProblem }
	async pasteState(id) {
		for(const { file, paste } of this.libraries) {
			const links = await this._linksOf(file).catch(() => null);
			if(!links || !links.ids.has(id)) continue;
			const { intake, problem } = this.pasting.get(file) || {};
			return { own: file, paste: !!paste, waits: intake ? intake.status() : null, pasteProblem: problem || '' };
		}
		return { own: '', paste: false, waits: null, pasteProblem: '' };
	}
	// Something about what waits is different. With many small files, that is often so.
	_pasted({ intake }) {
		if(this.stopped) return;
		if(!this.pasteTold) this.pasteTold = setTimeout(() => {
			this.pasteTold = null;
			this.drive._tell().catch(e => this.log(e.message));
		}, 500);
		if(intake && intake.status().short) this._lookIntoIntakes();
	}
	// Puts moving what was pasted on the list, if it is time for that.
	_lookIntoIntakes() {
		for(const [file, { intake, title }] of this.pasting) {
			if(!intake || !this.lines.canPost || !intake.isDue() || this.jobs.some(j => j.library === file && j.kind === 'publish' && j.state !== 'done')) continue;
			for(const j of this.jobs.filter(o => o.drive && o.library === file && o.state === 'done')) this.remove(j.id).catch(e => this.log(e.message));
			this._add({ kind: 'publish', library: file, name: title, move: [], drive: true });
			this._next();
		}
	}
	// Moves what was pasted. Returns what move() says, or null if there is nothing any more.
	async _movePasted(intake, file, conn, how) {
		const { folders, files, leave, onlisted } = await intake.start();
		let result = null;
		try {
			if(folders.length) result = await move.move(file, { folders, files }, conn, Object.assign({}, how, { leave, onlisted }));
		} catch(e) {
			await intake.finished(null, e);
			throw e;
		}
		await intake.finished(result || { published: {}, kept: [] });
		return result;
	}
	// The inbox of a library, and what the folder is called in it. null if it is none any more.
	async _inbox(known) {
		const lib = await curate.load(known.file), real = f => { try { return fs.realpathSync(f); } catch(e) { return path.resolve(f); } };
		const entry = (lib.folders || []).find(f => real(path.resolve(path.dirname(known.file), String(f.path))) === real(known.inbox));
		if(!entry) return null;
		if(!this.inboxes.has(known.file)) this.inboxes.set(known.file, new move.Inbox(real(known.inbox), this.opts.quiet));
		return { lib, folder: entry.name, inbox: this.inboxes.get(known.file) };
	}
	// Looks into the inboxes from time to time, and puts moving what is there on the list.
	async lookIntoInboxes() {
		for(const known of this.libraries.filter(l => l.inbox)) try {
			if(!this.lines.canPost || this.jobs.some(j => j.library === known.file && j.kind === 'publish' && j.state !== 'done')) continue;
			const there = await this._inbox(known);
			if(!there || !(await there.inbox.look()).ready) continue;
			// Those that are done would pile up.
			for(const j of this.jobs.filter(o => o.inbox && o.library === known.file && o.state === 'done')) await this.remove(j.id);
			this._add({ kind: 'publish', library: known.file, name: there.lib.title, move: [there.folder], inbox: true });
			this._next();
		} catch(e) { this.log(`${known.inbox}: ${e.message}`); }
	}
	_watchInboxes() {
		this.watching = setTimeout(() => this.lookIntoInboxes().then(() => this._lookIntoIntakes()).finally(() => { if(!this.stopped) this._watchInboxes(); }), this.opts.every || 15000);
	}
	async _publish(job, signal) { await this._publishNow(job.library, job, signal); }
	// keepFolders: do not look for changes in its folders
	async _publishNow(file, job, signal, keepFolders) {
		const known = this.libraries.find(l => l.file === file), mark = this._mark(await curate.load(file));
		job.progress = { phase: 'publish', done: 0 };
		const how = {
			signal, env: this.opts.env, small: this.settings.small, log: text => this.log(`${job.name}: ${text}`), debug: this.log, keepFolders, sizes: (this.opts.how || {}).sizes,
			onstep: s => {
				if(s.step === 'covers') job.progress = { phase: 'publish', done: s.done / s.total };
				else if(s.step === 'folders') job.progress = { phase: 'folders', part: s.phase, files: s.files, bytes: (s.bytes || 0) + (s.now || 0), name: s.name, small: s.making ? { step: s.making.step, done: s.making.done || 0, speed: s.making.speed } : undefined };
				else if(s.step === 'verify') job.progress = { phase: 'readback', files: s.files, bytes: s.bytes };
				else return;
				this._tell(job);
			}
		};
		const conn = Object.assign({}, this.lines.conn, this.opts.how);
		const there = job.inbox && known && known.inbox ? await this._inbox(known) : null;
		if(there) how.leave = (await there.inbox.look()).leave;
		// Without its inbox, such a job only publishes: nothing is to be deleted in a folder that is none any more.
		const { intake } = job.drive && this.pasting.get(file) || {};
		const moved = job.drive ? intake && await this._movePasted(intake, file, conn, how) : job.move && (!job.inbox || there) && await move.move(file, { folders: job.move, files: [] }, conn, how);
		if(there) for(const [from, to] of await there.inbox.after(moved)) job.notes = [...(job.notes || []), `The library has a ${path.basename(from)} already, so this one is now ${path.basename(to)}`];
		const result = moved ? moved.published : await curate.publish(file, conn, how);
		if(result.without.length) job.notes = [`No cover could be made for: ${result.without.slice(0, 5).join(', ')}${result.without.length > 5 ? ` and ${result.without.length - 5} more` : ''}`];
		const left = result.folders ? result.folders.left : [];
		if(left.length) job.notes = [...(job.notes || []), `Not uploaded: ${left.slice(0, 5).map(l => `${l.file} (${l.why})`).join(', ')}${left.length > 5 ? ` and ${left.length - 5} more` : ''}`];
		const plain = result.folders ? result.folders.plain : [];
		if(plain.length) job.notes = [...(job.notes || []), `Uploaded, but no small version could be made of: ${plain.slice(0, 5).map(l => `${l.file} (${l.why})`).join(', ')}${plain.length > 5 ? ` and ${plain.length - 5} more` : ''}`];
		if(moved) {
			const { files, kept } = moved;
			job.notes = [...(job.notes || []), `${files} ${files === 1 ? 'file' : 'files'} read back and deleted on this computer`];
			if(kept.length) job.notes.push(`Still here: ${kept.slice(0, 5).map(l => `${l.file} (${l.why})`).join(', ')}${kept.length > 5 ? ` and ${kept.length - 5} more` : ''}`);
		}
		if(known) known.published = moved ? this._mark(await curate.load(file)) : mark;
		// So that whoever looks at it in this window sees the new list at once.
		const all = [result.link, ...result.people.map(p => p.link)].filter(Boolean);
		for(const l of all) {
			const shelf = this.server.libraries.get(dmid.link.id(l));
			if(shelf) shelf.looked = 0;
		}
		if(job.kind === 'publish') job.link = result.link ? dmid.link.formatLibrary(result.link) : undefined;
		await this._lookAfterLibrary(known || {}, await curate.load(file));
		this._librariesChanged();
	}

	// --- The drive ------------------------------------------------------------------------

	driveState() { return this.drive.describe(); }
	driveOpen() { return this.drive.open(); }
	driveClose() { return this.drive.close(); }
	driveAdd(links) { return this.drive.add(links); }
	driveRemove(id) { return this.drive.remove(id); }
	driveRename(id, name) { return this.drive.rename(id, name); }
	driveSet(what) { return this.drive.set(what); }
	driveChoices() { return this.drive.choices(); }

	// --- The user's other devices ---------------------------------------------------------

	devices() {
		const { keeper } = this, link = keeper.diary.invitation();
		return { link, code: link && { path: dmid.qr.path(dmid.qr.encode(link)), side: dmid.qr.encode(link).length + 2 * dmid.qr.BORDER }, problem: keeper.problem, heard: keeper.heard, canPost: this.lines.canPost && !keeper.cannotPost, ready: this.lines.ready };
	}
	// With a link: of another device. Without one, this is the first.
	async devicesConnect(link) {
		if(!this.lines.ready) throw new Error('First enter your news server in the settings.');
		if(link) await this.keeper.meet(dmid.link.parseSync(link));
		else {
			if(!this.lines.canPost) throw new Error('To connect devices, first enter a newsgroup to post to in the settings.');
			this.keeper.connect(dmid.diary.newLink(this.lines.posting.groups.slice(0, dmid.link.LIMITS.maxGroups)));
			await this.keeper.sync();
		}
		return this.devices();
	}
	devicesLeave() { this.keeper.connect(null); }
	async devicesLook() {
		await this.keeper.sync();
		return this.devices();
	}
	// Forgets what was watched, here and on the devices that are connected.
	diaryClear() { for(const e of this.keeper.diary.list()) this.keeper.remove(e.id); }

	// --- New versions of this app ------------------------------------------------------------

	_newsLink(text) {
		if(!text) return null;
		try { return dmid.link.formatLibrary(dmid.link.parseLibrary(text)); } catch(e) { throw new dmid.config.ConfigError(`The link for updates: ${e.message}`); }
	}
	// what: { for, version } of this app. Resolves to the new version, or null.
	async updateFind(what) {
		const link = this.settings.updates;
		if(!link) return null;
		if(!this.lines.ready) throw new Error('Nobody can look for a new version yet: first enter your news server.');
		return updates.find(dmid.link.parseLibrary(link), this.lines.read, what, { priority: 2, log: this.log }).then(found => {
			if(this.settings.updates !== link) return null; // changed in the meantime
			this.update = found;
			return found && { version: found.version, details: found.details, size: found.link.xl };
		});
	}
	// Downloads it. Resolves to the name of the file, which has proved to be from its maker.
	async updateGet() {
		if(!this.update) throw new Error('There is no new version.');
		const dir = path.join(this.dir, 'updates'), name = dmid.link.safeName(this.update.link);
		// What is left of an earlier one is of no use any more.
		for(const f of await fs.promises.readdir(dir).catch(() => [])) if(!f.startsWith(name)) await fs.promises.rm(path.join(dir, f), { force: true });
		let told = 0;
		return updates.get(this.update, this.lines.read, dir, { priority: 2, log: this.log, onprogress: ({ at, size }) => {
			if(Date.now() - told < 250) return;
			told = Date.now();
			this.emit('event', 'update', { done: at / size });
		} });
	}
}

const NONE = { sizes: [], stills: false, everywhere: false, subtitles: false };
// What can be said about a file in a library besides its details. empty: also what is not there
const NUMBERS = ['season', 'episode'];
const pickFields = (f, empty) => {
	const out = {};
	for(const k of curate.FIELDS) if(empty || (f[k] !== undefined && f[k] !== '')) out[k] = f[k] === '' ? undefined : NUMBERS.includes(k) && /^\d+$/.test(f[k]) ? Number(f[k]) : f[k];
	return out;
};
const asUrl = data => data ? 'data:image/jpeg;base64,' + data.toString('base64') : null;

module.exports = { Engine };
