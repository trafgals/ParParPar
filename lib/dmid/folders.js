"use strict";

// The owner's side of folders in a library, see tree.js: looks for what is in them on this computer,
// uploads what is new, and writes the list. Small files are packed: many of them are one upload.
//
// There can be millions of files, so nothing here keeps all of them in memory. Everything is read in
// the order of the list, side by side: what is on the disk, what is in the last list, and what was
// uploaded since then.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { once } = require('events');
const { setTimeout: sleep } = require('timers/promises');
const links = require('./link');
const tree = require('./tree');
const { forEachLimit } = require('./limit');
const { upload, dropJournal, UploadError } = require('./poster');
const small = require('./small');

const BIG = 64 << 20;                  // a file from this size on is an upload of its own
const VIDEO = 4 << 20;                 // and a video from this size on, because small versions belong to the link of an upload
const PACK = { bytes: 1e9, files: 20000 };
const FRESH = 2000;                    // a file that was changed this recently may still be written to, ms
const PASSES = 5;
const AT_ONCE = 3;                     // so many uploads of one file each. While one is converted or checked, another one goes up

// What systems leave behind in folders, and what does not belong to them.
const LITTER = /^(\.DS_Store|\.localized|\._.*|\.Spotlight-V100|\.Trashes|\.fseventsd|\.TemporaryItems|\.DocumentRevisions-V100|\.AppleDouble|Thumbs\.db|ehthumbs\.db|desktop\.ini|\$RECYCLE\.BIN|System Volume Information|lost\+found|\.nfs[0-9a-f]{16,})$/i;
// Links, what an upload keeps until it is finished, and what is still being written onto the drive (drive/intake.js)
const OURS = /\.dmid(-upload(\.tmp)?|-[0-9a-f]{8}\.part)?$/i;

const secondsOf = ms => Math.max(0, Math.floor(ms / 1000));
const join = (folder, name) => folder ? `${folder}/${name}` : name;

// --- What is on the disk --------------------------------------------------------

// Yields { path, name, folder, size, time, mtimeMs, file, linked } in the order of the list. linked: whether
// there is a link beside it, from `dmid post`
//   roots: [{ name, dir, moved }]: folders on this computer, and what they are called in the library.
//     moved: it was moved into the library, so it does not matter if it is gone
//   opts:  signal
//          skip(file): whether to leave it out
//          onskip(file, why): told what is left out for a reason that the owner may not know
async function* walk(roots, opts) {
	const { signal, skip = () => false, onskip = () => {} } = opts || {}, { promises } = fs;
	const read = async (dir, onskip) => {
		const out = [], names = new Set(), all = await promises.readdir(dir, { withFileTypes: true }), linked = new Set(all.filter(e => e.name.endsWith('.dmid')).map(e => e.name.slice(0, -5)));
		for(const e of all) {
			const file = path.join(dir, e.name), name = e.name.normalize('NFC');
			if(LITTER.test(name) || (e.isFile() && OURS.test(name)) || skip(file)) continue;
			if(!e.isDirectory() && !e.isFile()) onskip(file, e.isSymbolicLink() ? 'it is a link to something else' : 'it is not a file');
			else if(!tree.isName(name)) onskip(file, 'its name cannot be used');
			else if(names.has(name)) onskip(file, 'another file looks the same by name');
			else out.push({ name, file, folder: e.isDirectory(), linked: linked.has(e.name) });
			names.add(name);
		}
		return out;
	};
	// First the folders, because the list goes by their whole path.
	const folders = [{ path: '', dir: null }], known = new Map([['', 0]]), errors = new Map();
	const add = (folder, dir) => {
		if(!tree.isPath(folder)) return onskip(dir, 'there are too many folders in each other');
		known.set(folder, dir);
		folders.push({ path: folder, dir });
	};
	for(const r of roots) add(r.name, r.dir);
	for(let i = 1; i < folders.length;) {
		const some = folders.slice(i, i + 64); // it gets longer meanwhile
		i += some.length;
		if(signal) signal.throwIfAborted();
		await Promise.all(some.map(async f => {
			try {
				for(const e of await read(f.dir, () => {})) if(e.folder) add(join(f.path, e.name), e.file);
			} catch(e) {
				// Where a disk is gone, all files in it would seem to be gone.
				if(e.code === 'ENOENT' && !roots.some(r => r.dir === f.dir && !r.moved)) return known.delete(f.path);
				errors.set(f.path, e);
			}
		}));
	}
	for(const e of errors.values()) throw new UploadError(`This folder cannot be read: ${e.path || e.message} (${e.code || e.name})`);
	folders.sort((a, b) => a.path < b.path ? -1 : 1);
	for(const f of folders) {
		if(!known.has(f.path)) continue;
		if(signal) signal.throwIfAborted();
		let entries;
		try { entries = f.dir === null ? roots.map(r => ({ name: r.name, file: r.dir, folder: true })) : await read(f.dir, onskip); } catch(e) {
			if(e.code === 'ENOENT') continue; // just now
			throw new UploadError(`This folder cannot be read: ${f.dir} (${e.code})`);
		}
		entries = entries.filter(e => !e.folder || known.has(join(f.path, e.name))).sort((a, b) => tree.compare('', a.name, '', b.name));
		for(let i = 0; i < entries.length; i += 256) {
			const some = entries.slice(i, i + 256);
			await forEachLimit(some, 16, async e => {
				try { e.st = await promises.stat(e.file); } catch(err) { if(err.code !== 'ENOENT') throw err; }
			});
			for(const { name, file, folder, linked, st } of some) if(st) yield { path: f.path, name, folder, linked, size: folder ? 0 : st.size, time: secondsOf(st.mtimeMs), mtimeMs: st.mtimeMs, file };
		}
	}
}

// --- Side by side ---------------------------------------------------------------

// Reads several lists at the same time, all in the order of tree.js. Yields for each place an array with
// what is there in each of them, or undefined.
async function* align(sources) {
	const its = sources.map(s => (s[Symbol.asyncIterator] || s[Symbol.iterator]).call(s));
	try {
		const heads = await Promise.all(its.map(async it => (await it.next()).value));
		for(;;) {
			let first = null;
			for(const h of heads) if(h && (!first || tree.compare(h.path, h.name, first.path, first.name) < 0)) first = h;
			if(!first) return;
			const { path: folder, name } = first, here = heads.map(h => h && h.path === folder && h.name === name ? h : undefined);
			yield here;
			for(let i = 0; i < its.length; i++) if(here[i]) heads[i] = (await its[i].next()).value;
		}
	} finally { for(const it of its) if(it.return) await it.return(); }
}

// The same upload has to be the same object for writeTree.
function sameLinks() {
	const seen = new Map();
	return link => {
		const id = link.salt.toString('hex');
		if(!seen.has(id)) {
			if(seen.size > 100000) seen.clear();
			seen.set(id, link);
		}
		return seen.get(id);
	};
}

// Another name for a file, with a number. Different names never become the same one.
function numbered(name, n) {
	const { name: base, ext } = path.posix.parse(name), fits = s => Buffer.byteLength(s) <= tree.LIMITS.name, other = `${base} (${n})${ext}`;
	if(fits(other)) return other;
	const end = `~${tree.sha256(Buffer.from(name)).slice(0, 12)} (${n})${ext.length > 16 ? '' : ext}`, kept = [...base];
	while(!fits(kept.join('') + end)) kept.pop();
	return kept.join('') + end;
}

// Makes one list of several, with everything that is in any of them. If they have different files of one name, the
// first one keeps it, and the others get a number.
//   trees: as from library.openFolders
//   opts:  onclash(name, other): told about each of those. signal
//          work: the folder for unfinished work. What does not fit into memory is kept there meanwhile
//          most: how many of those to keep in memory
// Resolves to what writeTree does
async function mergeFolders(trees, post, { onclash, signal, work: dir, most = 100000 }) {
	const sameLink = sameLinks(), pathOf = e => join(e.path, e.name), work = new Work(dir), byName = (a, b) => tree.compare(a.path, a.name, b.path, b.name);
	// A folder keeps its name in any case: it is a part of all paths in it.
	const firstOf = all => all.find(o => o.folder) || all[0], lists = () => trees.map(t => t.all(signal));
	let others = [], written = 0;
	try {
		for await (const here of align(lists())) {
			const all = here.filter(Boolean), kept = [firstOf(all)];
			let n = 2;
			for(const e of all) {
				if(e.folder || !e.size || kept.some(k => !k.folder && k.size === e.size && k.time === e.time)) continue;
				kept.push(e);
				let name;
				do name = numbered(e.name, n++); while((await Promise.all(trees.map(t => t.find(e.path, name, { signal })))).some(Boolean));
				const other = Object.assign({}, e, { name });
				others.push(other);
				onclash(pathOf(e), pathOf(other));
				if(others.length < most) continue;
				await work.writeRenamed(written++, others.sort(byName));
				others = [];
			}
		}
		others.sort(byName);
		const entries = async function*() {
			for await (const here of align([...lists(), ...Array.from({ length: written }, (_, n) => work.readRenamed(n)), others])) {
				const e = firstOf(here.filter(Boolean));
				yield e.folder ? { path: e.path, name: e.name, folder: true, time: e.time } :
					{ path: e.path, name: e.name, folder: false, size: e.size, time: e.time, link: e.size ? sameLink(e.link) : null, offset: e.offset };
			}
		};
		return await tree.writeTree(entries(), post);
	} finally { if(written) await work.dropRenamed(); }
}

// --- What is uploaded ---------------------------------------------------------------

// Many files one after the other, to be uploaded like one.
//   files: [{ file, size, mtimeMs, offset }], without gaps
class Pack {
	constructor(files) {
		this.files = files;
		const last = files[files.length - 1];
		this.size = last.offset + last.size;
	}
	async stat() { return { isFile: () => true, size: this.size, mtimeMs: 0 }; }
	async close() {}
	// See whether everything is as it was when this was planned.
	async check() {
		await forEachLimit(this.files, 16, async f => {
			const st = await fs.promises.stat(f.file).catch(() => null);
			if(!st || st.size !== f.size || st.mtimeMs !== f.mtimeMs) throw this._changed(f);
		});
	}
	_changed(f) { return new UploadError(`${f.file} changed while it was being uploaded`, { code: 'changed', file: f.file }); }
	async read(data, at, length, position) {
		let low = 0, high = this.files.length - 1;
		while(low < high) {
			const mid = (low + high + 1) >> 1;
			if(this.files[mid].offset <= position) low = mid;
			else high = mid - 1;
		}
		const end = Math.min(this.size, position + length), wanted = [];
		for(let i = low; i < this.files.length && this.files[i].offset < end; i++) wanted.push(this.files[i]);
		await forEachLimit(wanted, 8, async f => {
			const from = Math.max(position, f.offset), to = Math.min(end, f.offset + f.size);
			let fd;
			try { fd = await fs.promises.open(f.file, 'r'); } catch(e) { throw e.code === 'ENOENT' ? this._changed(f) : Object.assign(new UploadError(`${f.file} cannot be read (${e.code})`), { code: 'changed', file: f.file }); }
			try {
				for(let done = from; done < to;) {
					const { bytesRead } = await fd.read(data, at + done - position, to - done, done - f.offset);
					if(!bytesRead) throw this._changed(f);
					done += bytesRead;
				}
				// Afterwards, because the time changes before the content does.
				const st = await fd.stat();
				if(st.size !== f.size || st.mtimeMs !== f.mtimeMs) throw this._changed(f);
			} finally { await fd.close(); }
		});
		return { bytesRead: end - position };
	}
}

// The folder in which an unfinished work is kept, next to the library file:
//   pack-<run>-<n>.jsonl   what is to be uploaded together: a line with the link once that is known, and a line
//                          [path, name, size, mtimeMs, offset, file] for each file
//   pack-<run>-<n>.upload  the journal of that upload
//   pack-<run>-<n>.dmid-small  a folder with the small versions of a video while they are made
//   done-<run>-<n>.jsonl   the same after it was uploaded
// Those of one run are in the order of the list, one after the other.
class Work {
	constructor(dir) { this.dir = dir; }
	file(kind, run, n, ext = 'jsonl') { return path.join(this.dir, `${kind}-${run}-${n}.${ext}`); }
	async names() {
		const all = await fs.promises.readdir(this.dir).catch(e => { if(e.code === 'ENOENT') return []; throw e; });
		return all.map(name => ({ name, m: /^(pack|done)-(\d+)-(\d+)\.jsonl$/.exec(name) })).filter(e => e.m)
			.map(({ m }) => ({ kind: m[1], run: Number(m[2]), n: Number(m[3]) })).sort((a, b) => a.run - b.run || a.n - b.n);
	}
	async drop(run, n) {
		await dropJournal(this.file('pack', run, n, 'upload'));
		await fs.promises.rm(this.file('pack', run, n, 'dmid-small'), { recursive: true, force: true });
		await fs.promises.rm(this.file('pack', run, n), { force: true });
	}
	// Forgets everything. Only what is known here is deleted.
	async clear() {
		// One that was being written when the program ended
		for(const name of await fs.promises.readdir(this.dir).catch(() => [])) if(/^(pack|done)-\d+-\d+\.new$/.test(name)) await fs.promises.rm(path.join(this.dir, name), { force: true });
		await this.dropRenamed();
		for(const { kind, run, n } of await this.names()) {
			if(kind === 'pack') await this.drop(run, n);
			else await fs.promises.rm(this.file(kind, run, n), { force: true });
		}
		await fs.promises.rmdir(this.dir).catch(() => {});
	}
	async write(kind, run, n, link, files) {
		await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
		const temp = this.file(kind, run, n, 'new'), fd = await fs.promises.open(temp, 'w', 0o600);
		try {
			await fd.writeFile(JSON.stringify({ link }) + '\n' + files.map(f => JSON.stringify([f.path, f.name, f.size, f.mtimeMs, f.offset, f.file]) + '\n').join(''));
			await fd.sync();
		} finally { await fd.close(); }
		await fs.promises.rename(temp, this.file(kind, run, n));
	}
	// Yields { path, name, size, time, mtimeMs, link, offset, file }
	async *read(kind, run, n) {
		const input = fs.createReadStream(this.file(kind, run, n)), lines = readline.createInterface({ input, crlfDelay: Infinity });
		await once(input, 'open');
		let link;
		try {
			for await (const line of lines) {
				const v = JSON.parse(line);
				if(!Array.isArray(v)) link = v.link ? links.parse(v.link) : null;
				else yield { path: v[0], name: v[1], folder: false, size: v[2], time: secondsOf(v[3]), mtimeMs: v[3], link, offset: v[4], file: v[5] };
			}
		} finally { input.destroy(); }
	}
	// Files that have another name in the list that mergeFolders makes, in its order
	renamed(n) { return path.join(this.dir, `renamed-${n}.jsonl`); }
	async writeRenamed(n, entries) {
		await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
		await fs.promises.writeFile(this.renamed(n), entries.map(e => JSON.stringify([e.path, e.name, e.size, e.time, links.format(e.link), e.offset]) + '\n').join(''), { mode: 0o600 });
	}
	async *readRenamed(n) {
		const input = fs.createReadStream(this.renamed(n)), lines = readline.createInterface({ input, crlfDelay: Infinity });
		await once(input, 'open');
		try {
			for await (const line of lines) {
				const [folder, name, size, time, link, offset] = JSON.parse(line);
				yield { path: folder, name, folder: false, size, time, link: links.parse(link), offset };
			}
		} finally { input.destroy(); }
	}
	async dropRenamed() {
		for(const name of await fs.promises.readdir(this.dir).catch(() => [])) if(/^renamed-\d+\.jsonl$/.test(name)) await fs.promises.rm(path.join(this.dir, name), { force: true });
		await fs.promises.rmdir(this.dir).catch(() => {}); // unless there is something else in it
	}
	// What was uploaded already: a list for each run
	async runs() {
		const by = new Map();
		for(const { kind, run, n } of await this.names()) if(kind === 'done') by.set(run, [...(by.get(run) || []), n]);
		const all = async function*(work, run, ns) { for(const n of ns) yield* work.read('done', run, n); };
		return [...by].map(([run, ns]) => all(this, run, ns));
	}
}

// --- Publishing ---------------------------------------------------------------

const same = (now, was) => !!was && !was.folder && was.size === now.size && was.time === now.time;

// Whether this is a library file, which nobody else may get to see: it holds the key.
async function isSecret(file) {
	const fd = await fs.promises.open(file, 'r');
	try {
		const { bytesRead, buffer } = await fd.read(Buffer.alloc(200), 0, 200, 0);
		return /^(\ufeff)?\s*\{\s*"dmidLibrary"/.test(buffer.toString('utf8', 0, bytesRead));
	} finally { await fd.close(); }
}

// Uploads everything in some folders that is new or has changed, and writes the list.
//   opts.roots:   see walk
//   opts.work:    the folder for unfinished work. It is gone when all is done
//   opts.before:  the Tree of the last list, or null
//   opts.skip:    see walk
//   opts.fresh:   upload everything again that is on this computer
//   opts.post(text): see writeTree
//   opts.conn:    see Placer
//   opts.small:   which small versions videos get, as small.DEFAULT, or null for none. opts.env: for ffmpeg
//   opts.signal, opts.log, opts.sizes ({ big, video, pack }, for tests)
//   opts.onprogress({ phase: 'look' | 'upload' | 'list', files, bytes, total, name, stats, making })
//     making: what is done for the small version of a video meanwhile, see addVersions
// Resolves to { top, added, bytes, kept, left, plain }: top as of writeTree, how many files and bytes were uploaded, how
// many stayed as they were, and left: [{ file, why }], what is not in the list or not in its newest version.
// plain: [{ file, why }], videos that are there without a small version because that could not be made.
async function publishFolders(opts) {
	// If one of several uploads fails, the others stop as well.
	const halt = new AbortController(), { signal } = opts, stop = () => halt.abort(signal.reason);
	if(signal) {
		signal.throwIfAborted();
		signal.addEventListener('abort', stop, { once: true });
	}
	try { return await publishAll(opts, halt); } finally { if(signal) signal.removeEventListener('abort', stop); }
}
async function publishAll(opts, halt) {
	const { roots, before, conn, log = () => {}, onprogress = () => {} } = opts, { big = BIG, video = VIDEO, pack: most = PACK } = opts.sizes || {};
	const { signal } = halt;
	const work = new Work(opts.work), left = new Map(), result = { added: 0, bytes: 0, kept: 0, plain: [] }, nameTaken = new Set();
	// A folder that was moved into the library is not on this computer any more. What the last list says
	// about it stays, except what its owner took out: root.forget.
	const moved = new Map(roots.filter(r => r.moved).map(r => [r.name, r]));
	const rootOf = e => moved.get(e.path ? e.path.split('/')[0] : e.name);
	const forgotten = (root, e) => {
		const inside = join(e.path, e.name).slice(root.name.length + 1);
		return (root.forget || []).some(f => inside === f || inside.startsWith(f + '/'));
	};
	const keptOf = e => {
		const root = e && rootOf(e);
		return root && !forgotten(root, e) ? root : null;
	};
	// The name of a file that was moved away is taken. Something else that gets the same name must not
	// take its place in the list, because there is no other copy of it.
	const taken = (now, was) => !!keptOf(was) && !was.folder && !now.folder && !same(now, was);
	const unchanged = (now, was) => same(now, was) && !(opts.fresh && !rootOf(now));
	const clash = (now, was) => {
		if(keptOf(was) && now.folder !== was.folder) throw new UploadError(`${now.file}: the library has a ${was.folder ? 'folder' : 'file'} of this name that was moved into it. Give this one another name`);
	};
	const leave = (file, why) => left.set(file, why), busy = new Set(), secret = new Set();
	const look = quiet => walk(roots, { signal, skip: opts.skip, onskip: quiet ? undefined : leave });
	const lists = async quiet => align([look(quiet), before ? before.all(signal) : [], ...await work.runs()]);
	const total = { files: 0, bytes: 0 };

	// What goes up together with a video: its small versions. They never stand in the way of the video itself.
	let noFfmpeg = false;
	const isVideo = f => !!opts.small && f.size >= video && small.looksLikeVideo(f.name);
	const versionsOf = async (f, r, n, step) => {
		if(noFfmpeg || !isVideo(f)) return undefined;
		const without = e => {
			if(signal.aborted || e.name === 'AbortError') throw e;
			if(e.missing && noFfmpeg) return undefined; // said already
			if(e.missing) noFfmpeg = true;
			else result.plain.push({ file: f.file, why: e.message });
			log(e.missing ? 'ffmpeg is not installed, so videos get no small version. On a slow connection they may not be watchable' : `${f.file} gets no small version: ${e.message}`);
		};
		const dir = work.file('pack', r, n, 'dmid-small'), how = { signal, env: opts.env };
		let plan;
		try { plan = await small.prepare(f.file, opts.small, how); } catch(e) { return without(e); }
		if(!small.isWorth(plan.want)) return undefined;
		return async (link, identity, stop, check) => {
			try {
				await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
				await small.addVersions(link, f.file, { size: f.size, mtimeMs: f.mtimeMs }, f.name, plan, conn, opts.small, { dir, signal: stop, log, debug: opts.debug, env: opts.env, check, onstep: step });
			} catch(e) {
				if(e.permanent || e.code === 'changed' || stop.aborted) throw e;
				without(e);
			} finally { step(null); }
		};
	};

	const run = async (r, n, link, files) => {
		const pack = new Pack(files), file = work.file('pack', r, n);
		await pack.check();
		const me = { now: 0, making: null };
		const tell = stats => onprogress({ phase: 'upload', files: total.files, bytes: total.bytes, now: [...going].reduce((sum, g) => sum + g.now, 0), name: join(files[0].path, files[0].name), count: files.length, stats, making: ([...going].find(g => g.making) || me).making });
		const alongside = files.length === 1 ? await versionsOf(files[0], r, n, s => { me.making = s; tell(); }) : undefined;
		going.add(me);
		try { await send(pack, file, r, n, files, alongside, p => { me.now = p.total ? p.done / p.total * pack.size : 0; tell(p.stats); }); } catch(e) {
			going.delete(me);
			throw e;
		}
		going.delete(me); // and counted as done in the same moment
		total.files += files.length;
		total.bytes += pack.size;
		result.added += files.length;
		result.bytes += pack.size;
		await work.drop(r, n);
	};
	const going = new Set(); // what is being uploaded
	const send = async (pack, file, r, n, files, alongside, progress) => {
		await upload(Object.assign({}, conn, {
			file, input: pack, journal: work.file('pack', r, n, 'upload'), signal, log,
			name: files.length === 1 ? files[0].name : '',
			alongside: alongside && ((link, identity, stop) => alongside(link, identity, stop, () => pack.check())), // names the file that has changed
			onprogress: progress,
			keep: text => work.write('done', r, n, text, files)
		}));
	};
	const alone = new Set();
	let trouble = null;
	// Begins an upload of one file as soon as there are not too many others.
	const begin = async fn => {
		while(alone.size >= AT_ONCE) await Promise.race(alone);
		if(trouble) throw trouble;
		const one = fn().catch(e => { trouble = trouble || e; halt.abort(e); }).finally(() => alone.delete(one));
		alone.add(one);
	};
	// Returns whether it was uploaded. If not, some file in it has changed.
	const attempt = async (r, n, files) => {
		try {
			await run(r, n, null, files);
			return true;
		} catch(e) {
			if(e.code !== 'changed') throw e;
			await work.drop(r, n);
			if(e.file) busy.add(e.file);
			return false;
		}
	};

	// Whether a new file is to be uploaded now.
	const isWanted = async now => {
		if(await linkBeside(now)) return false;
		if(Date.now() - now.mtimeMs < FRESH) {
			const rest = now.mtimeMs + FRESH - Date.now();
			if(rest < 2 * FRESH) await sleep(rest, undefined, { signal }); // or its time is one that is still to come
			const st = await fs.promises.stat(now.file).catch(() => null);
			if(!st || st.mtimeMs !== now.mtimeMs || st.size !== now.size) {
				busy.add(now.file);
				return false;
			}
		}
		try {
			if(!await isSecret(now.file)) return true;
			secret.add(now.file);
		} catch(e) {
			if(e.code !== 'ENOENT') leave(now.file, `it cannot be read (${e.code})`);
		}
		return false;
	};

	// What was interrupted the last time goes on first.
	for(const { kind, run: r, n } of await work.names()) if(kind === 'pack') {
		const files = [];
		for await (const f of work.read('pack', r, n)) files.push(f);
		// Not all of it may be wanted any more.
		if(!files.length || !roots.some(root => files[0].path === root.name || files[0].path.startsWith(root.name + '/')) || !await attempt(r, n, files)) {
			busy.clear();
			await work.drop(r, n);
		}
	}

	for(let pass = 0; ; pass++) {
		// Packs are one run. Those that are uploads of their own are another, so that they do not split the packs.
		const r = (await work.names()).reduce((m, e) => Math.max(m, e.run), 0) + 1, single = r + 1;
		let n = 0, singles = 0, files = [], size = 0, failed = false, seen = 0;
		const flush = async () => {
			if(!files.length) return;
			const all = files;
			files = [];
			size = 0;
			await work.write('pack', r, ++n, null, all);
			if(!await attempt(r, n, all)) failed = true;
		};
		// Looks at some files at once. Those that are to be uploaded go into packs, in the order of the list.
		let some = [];
		const examine = async () => {
			const all = some;
			some = [];
			await forEachLimit(all, 16, async now => { now.wanted = await isWanted(now); });
			for(const now of all) if(now.wanted) {
				const item = Object.assign(now, { offset: 0 });
				if(now.size >= big || isVideo(now)) {
					await work.write('pack', single, ++singles, null, [item]);
					const n = singles;
					await begin(async () => { if(!await attempt(single, n, [item])) failed = true; });
					continue;
				}
				if(files.length && (size + now.size > most.bytes || files.length >= most.files)) await flush();
				item.offset = size;
				files.push(item);
				size += now.size;
			}
		};
		try {
			for await (const [now, was, ...runs] of await lists(pass > 0)) {
				if(!now) continue;
				clash(now, was);
				if(now.folder || !now.size) continue;
				if(++seen % 1000 === 0) onprogress({ phase: 'look', files: seen });
				if(unchanged(now, was) || taken(now, was) || runs.some(d => same(now, d)) || busy.has(now.file)) continue;
				some.push(now);
				if(some.length === 256) await examine();
			}
			await examine();
			await flush();
		} catch(e) {
			trouble = trouble || e;
			halt.abort(trouble);
		}
		await Promise.all(alone); // in any case: nothing goes on after this has ended
		if(trouble) throw trouble;
		if(!failed) break;
		if(pass === PASSES) throw new UploadError('Too many files are changing all the time. Try again when nothing writes to these folders');
	}

	onprogress({ phase: 'list', files: 0 });
	let count = 0;
	const sameLink = sameLinks();
	const entries = async function*() {
		for await (const [now, was, ...runs] of await lists(true)) {
			const kept = was => was.folder ? { path: was.path, name: was.name, folder: true, time: was.time } :
				{ path: was.path, name: was.name, folder: false, size: was.size, time: was.time, link: was.size ? sameLink(was.link) : null, offset: was.offset };
			if(!now) {
				if(keptOf(was)) {
					if(!was.folder) result.kept++;
					yield kept(was);
				}
				continue;
			}
			clash(now, was);
			if(++count % 1000 === 0) onprogress({ phase: 'list', files: count });
			const { path: folder, name } = now;
			// Moving the files away changes the time of a folder, and that is no news about it.
			if(now.folder) yield { path: folder, name, folder: true, time: keptOf(was) ? was.time : now.time };
			else if(taken(now, was)) {
				leave(now.file, `the library keeps another file of this name that was moved into it. Rename this one, or take the other one out`);
				nameTaken.add(now.file);
				result.kept++;
				yield kept(was);
			}
			else if(secret.has(now.file)) leave(now.file, 'it holds the key of a library');
			else if(!now.size) yield { path: folder, name, folder: false, size: 0, time: now.time };
			else {
				const uploaded = runs.find(d => same(now, d)), link = unchanged(now, was) || uploaded ? null : await linkBeside(now);
				const from = uploaded || (unchanged(now, was) ? was : link ? { size: now.size, time: now.time, link, offset: 0 } : null);
				if(from && from === was) result.kept++;
				if(!from && !left.has(now.file)) leave(now.file, was && !was.folder ? 'it is being changed, so the library keeps the version before' : 'it is being changed');
				const use = from || (was && !was.folder ? was : null);
				if(use) yield { path: folder, name, folder: false, size: use.size, time: use.time, link: use.size ? sameLink(use.link) : null, offset: use.offset };
			}
		}
	};
	result.top = await tree.writeTree(entries(), opts.post);
	result.left = [...left].map(([file, why]) => ({ file, why }));
	result.taken = [...nameTaken];
	return result;
}

// The link of a file that was uploaded with `dmid post` before, if there is one beside it.
async function linkBeside(now) {
	if(!now.linked) return null;
	let text;
	try { text = await fs.promises.readFile(now.file + '.dmid', 'utf8'); } catch(e) { return null; }
	try {
		const link = links.parse(text.trim().split('\n')[0]);
		return link.xl === now.size ? link : null;
	} catch(e) { return null; }
}

module.exports = { publishFolders, mergeFolders, walk, align, Pack, Work, BIG, PACK, LITTER, OURS };
