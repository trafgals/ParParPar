"use strict";

// "Move into the library": what was chosen is uploaded from where it is, everything is read back from
// the news server and compared, and only then is it deleted on this computer. The library keeps it.

const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const curate = require('./curate');
const library = require('./library');
const links = require('./link');
const tree = require('./tree');
const { Reader } = require('./reader');
const { survey } = require('./health');
const { walk, align } = require('./folders');

const { LibraryError } = library;

// What the owner has to know before the only copy on this computer is gone.
const WARNING = 'Once they are moved, the files are only on Usenet:\n' +
	'- Damage can only be repaired from the repair data that was uploaded with them, not from an original.\n' +
	'- They last only as long as your news provider keeps articles.\n' +
	'- Keep a copy of the library file: without its key the library cannot be changed, and without the file or a link to it the files cannot be found.';

const realOf = file => { try { return fs.realpathSync(file); } catch(e) { return path.resolve(file); } };

// Puts the folders and files that are to be moved into the library file, and saves it. Files have to be
// uploaded already, with their link beside them. Returns { folders: [name], files: [{ file, link }] }.
// Nothing is changed if one of them cannot be moved.
const choose = (libFile, paths, what) => curate.edit(libFile, lib => chooseIn(lib, path.resolve(libFile), paths, what));
async function chooseIn(lib, libFile, paths, what) {
	const base = path.dirname(libFile), chosen = { folders: [], files: [] };
	const rootDir = f => realOf(path.resolve(base, String(f.path)));
	for(const arg of paths) {
		const full = realOf(arg), st = await fs.promises.stat(full).catch(() => null);
		if(!st) {
			// Moved before: there is nothing left to do for it.
			const gone = (lib.folders || []).find(f => f.moved && path.resolve(base, String(f.path)) === path.resolve(arg));
			if(!gone) throw new LibraryError(`${arg}: there is no such file or folder`);
			chosen.folders.push(gone.name);
			continue;
		}
		if(st.isDirectory()) {
			let entry = (lib.folders || []).find(f => rootDir(f) === full);
			if(!entry) entry = curate.addFolder(lib, libFile, arg, paths.length === 1 ? (what || {}).name : undefined);
			chosen.folders.push(entry.name);
			continue;
		}
		const root = (lib.folders || []).find(f => full.startsWith(rootDir(f) + path.sep));
		if(root) throw new LibraryError(`${arg} is in the folder "${root.name}" of this library. Move that folder as a whole`);
		if(full === libFile || curate.isLibraryFile(await head(full))) throw new LibraryError(`${arg} is a library file, with the key of its library. It stays here`);
		const { entry } = await curate.add(lib, libFile, full, base, {});
		chosen.files.push({ file: full, link: entry.link });
	}
	curate.check(lib, base);
	return chosen;
}
async function head(file) {
	const fd = await fs.promises.open(file, 'r');
	try {
		const { bytesRead, buffer } = await fd.read(Buffer.alloc(200), 0, 200, 0);
		return buffer.toString('utf8', 0, bytesRead).replace(/^\ufeff/, '');
	} finally { await fd.close(); }
}

// Reads what was uploaded and compares it with files on this computer. One for all files, because
// many small files share an upload.
class Proof {
	constructor(pools, opts) {
		this.pools = pools;
		this.opts = opts;
		this.id = null;
		this.complete = new Map();
		this.reader = null;
	}

	// Why the file is not the same as `size` bytes at `offset` of what the link leads to, or null.
	async problem(file, link, offset, size, onread) {
		const { signal } = this.opts, id = links.id(link);
		if(!this.complete.has(id)) {
			// Every article, including those that are only there for repairs.
			const r = await survey(link, this.pools, null, null, { signal });
			this.complete.set(id, r.unknown.length ? 'the news server could not say whether all of it is there' :
				r.missing.length ? 'some of its upload is missing on the news server. Run "dmid heal"' : null);
		}
		if(this.complete.get(id)) return this.complete.get(id);
		if(this.id !== id) {
			this.id = id;
			this.reader = new Reader(link, this.pools);
		}
		const fd = await fs.promises.open(file, 'r');
		try {
			const st = await fd.stat();
			if(st.size !== size) return 'it has changed';
			if(!size) return null;
			let at = 0;
			for await (const data of this.reader.stream(offset, offset + size - 1, { priority: 1, signal })) {
				const own = Buffer.alloc(data.length);
				for(let done = 0; done < own.length;) {
					const { bytesRead } = await fd.read(own, done, own.length - done, at + done);
					if(!bytesRead) return 'it has changed';
					done += bytesRead;
				}
				if(!own.equals(data)) return 'what is on the news server is not the same';
				at += data.length;
				if(onread) onread(data.length);
			}
			if(at !== size) return 'what is on the news server is shorter';
			// It may have been written to while it was compared.
			const after = await fd.stat();
			return after.size === st.size && after.mtimeMs === st.mtimeMs ? null : 'it has changed';
		} catch(e) {
			if(e.name === 'LostDataError') return 'its upload cannot be read back';
			throw e;
		} finally { await fd.close(); }
	}
}

// Publishes the library, and deletes what was chosen and can be read back from the news server.
//   chosen: see choose
//   conn:   see Placer
//   opts:   like curate.publish, and onstep also gets { step: 'verify', files, bytes, name }
//           onlisted(list): called with the list that readers get, before anything is deleted. If it
//           fails, nothing is
// Resolves to { published, files, bytes, kept: [{ file, why }] }: how many files were deleted and their
// size, and which stay here. A file is only deleted if the list that readers get has it, its upload is
// complete, and what is read from there is the same, byte for byte.
const move = (libFile, chosen, conn, opts) => curate.inTurn(libFile, () => moveNow(path.resolve(libFile), chosen, conn, opts), opts);
async function moveNow(libFile, chosen, conn, opts) {
	const { signal } = opts, step = opts.onstep || (() => {});
	const published = await curate.publish(libFile, conn, Object.assign({}, opts, { keepFolders: false, held: true, moving: chosen.folders }));
	const result = { published, files: 0, bytes: 0, kept: [] };
	const keep = (file, why) => result.kept.push({ file, why });

	const lib = await curate.load(libFile), want = curate.check(lib, path.dirname(libFile));
	const link = curate.readersOf(lib)[0].link;
	const list = await library.fetchLibrary(link, conn.read, { signal });
	const listed = new Set(list.files.map(f => links.id(f.link)));
	const roots = want.folders.filter(f => chosen.folders.includes(f.name));
	if(roots.some(f => !f.moved)) throw new LibraryError('The library file was changed by another program. Nothing was deleted. Try again');
	if(opts.onlisted) await opts.onlisted(list);

	// A picture that the library file names as a cover is needed to publish again.
	const covers = new Set([want, ...want.files].filter(f => f.cover && f.cover.file).map(f => realOf(f.cover.file)));
	const proof = new Proof(conn.read, { signal });
	let read = 0;
	// Deletes one file, if it is safe to. from: { link, offset, size }
	const take = async (file, from) => {
		if(signal) signal.throwIfAborted();
		const before = await fs.promises.stat(file).catch(() => null);
		if(!before) return;
		if(covers.has(realOf(file))) return keep(file, 'the library file names it as a cover picture');
		step({ step: 'verify', files: result.files, bytes: read, name: path.basename(file) });
		const why = await proof.problem(file, from.link, from.offset, from.size, n => {
			read += n;
			step({ step: 'verify', files: result.files, bytes: read, name: path.basename(file) });
		});
		if(why) return keep(file, why);
		const now = await fs.promises.lstat(file);
		if(!now.isFile() || now.size !== before.size || now.mtimeMs !== before.mtimeMs) return keep(file, 'it has changed');
		await fs.promises.unlink(file);
		result.files++;
		result.bytes += before.size;
	};

	for(const { file, link: text } of chosen.files) {
		const one = links.parse(text);
		if(!listed.has(links.id(one))) keep(file, 'it is not in the published list');
		else await take(file, { link: one, offset: 0, size: one.xl });
	}

	const there = roots.filter(r => fs.existsSync(r.dir));
	if(there.length) {
		const folders = library.openFolders(list.folders, conn.read, { signal });
		const skip = f => f === libFile || f === libFile + '.new' || f === libFile + '.work' || (!!opts.leave && opts.leave(f));
		const emptied = [];
		for await (const [now, listedAs] of align([walk(there.map(r => ({ name: r.name, dir: r.dir, moved: true })), { signal, skip, onskip: keep }), folders.all(signal)])) {
			if(now && now.folder && now.path && listedAs && listedAs.folder) emptied.push(now.file);
			if(!now || now.folder) continue;
			if(!listedAs || listedAs.folder || listedAs.size !== now.size || listedAs.time !== now.time) keep(now.file, 'it is not in the published list as it is now');
			else if(!now.size) {
				if((await fs.promises.lstat(now.file)).size) keep(now.file, 'it has changed');
				else {
					await fs.promises.unlink(now.file);
					result.files++;
				}
			} else await take(now.file, listedAs);
		}
		// The folders that are empty now go as well, but not the one that was moved, nor one that somebody
		// has just made: the library does not have that yet. Those further down come later in the list.
		for(const dir of emptied.reverse()) await fs.promises.rmdir(dir).catch(() => {}); // if there is something in it, it stays
	}
	return result;
}

// --- An inbox: a folder from which whatever is put there is moved into the library ---------------

// A file is taken when it has not changed for this long, so that one that is still being copied there is
// not uploaded half, and above all not deleted under the program that writes it.
const QUIET = 2 * 60000;
// What programs call files that they have not finished
const UNFINISHED = /\.(part|partial|crdownload|download|tmp)$|^~\$/i;

class Inbox {
	// dir: the folder. quiet: see QUIET, ms
	constructor(dir, quiet) {
		this.dir = dir;
		this.quiet = quiet === undefined ? QUIET : quiet;
		this.seen = new Map(); // file -> { as, since, tried }
	}

	// Looks what is there. Resolves to { ready, leave(file) }: how many files can be moved now, and which
	// are to be left alone.
	async look() {
		const now = Date.now(), seen = new Map(), waiting = new Set();
		let ready = 0;
		if(fs.existsSync(this.dir)) for await (const e of walk([{ name: 'inbox', dir: this.dir }])) {
			if(e.folder) continue;
			const as = `${e.size} ${e.mtimeMs}`, was = this.seen.get(e.file);
			const entry = was && was.as === as ? was : { as, since: now, tried: false };
			seen.set(e.file, entry);
			entry.waits = UNFINISHED.test(e.name) || now - entry.since < this.quiet;
			if(entry.waits) waiting.add(e.file);
			else if(!entry.tried) ready++;
		}
		this.seen = seen;
		// What has come since then waits too.
		return { ready, leave: file => file.startsWith(this.dir + path.sep) && (waiting.has(file) || (!seen.has(file) && isFile(file))) };
	}

	// Call after a move. What is still there is not tried again before it changes. A file with a name
	// that the library has already gets another one, and is moved later.
	//   Returns [[old, new]] of those.
	async after(result) {
		const renamed = [], taken = new Set((result.published.folders || {}).taken || []);
		for(const [file, entry] of this.seen) {
			if(entry.waits || !fs.existsSync(file)) continue;
			if(!taken.has(file)) {
				entry.tried = true;
				continue;
			}
			renamed.push([file, await setAside(file)]);
		}
		return renamed;
	}
}
// Gives a file another name because the library has one with its name already. Resolves to the new one.
async function setAside(file) {
	const { dir, name, ext } = path.parse(file), before = / \((\d+)\)$/.exec(name), base = before ? name.slice(0, -before[0].length) : name;
	// The number may be that of one that was moved before. Then it gets the next one.
	let n = before ? Number(before[1]) + 1 : 2, other;
	while(fs.existsSync(other = path.join(dir, `${base} (${n})${ext}`))) n++;
	await fs.promises.rename(file, other);
	return other;
}
const isFile = file => { try { return fs.lstatSync(file).isFile(); } catch(e) { return false; } };

// Makes `dir` an inbox of the library, and returns { folder, inbox }.
async function openInbox(libFile, dir, opts) {
	await fs.promises.mkdir(dir, { recursive: true });
	const { folders: [folder] } = await choose(libFile, [dir], opts);
	return { folder, inbox: new Inbox(realOf(dir), (opts || {}).quiet) };
}

// Moves whatever is put into the inbox, until opts.signal stops it.
//   opts: like move, and every (ms), quiet (ms), onmoved(result, renamed), onproblem(error)
async function watch(libFile, dir, conn, opts) {
	const { signal, every = 15000 } = opts, { folder, inbox } = await openInbox(libFile, dir, opts);
	while(!signal.aborted) {
		try {
			const { ready, leave } = await inbox.look();
			if(ready) {
				const result = await move(libFile, { folders: [folder], files: [] }, conn, Object.assign({}, opts, { leave }));
				const renamed = await inbox.after(result);
				if(opts.onmoved) opts.onmoved(result, renamed);
			}
		} catch(e) {
			if(signal.aborted) break;
			// What is wrong now may pass: the server, a file that is in use.
			if(!opts.onproblem) throw e;
			opts.onproblem(e);
		}
		await sleep(every, undefined, { signal }).catch(() => {});
	}
}

module.exports = { move, choose, watch, openInbox, setAside, Inbox, Proof, WARNING, QUIET, UNFINISHED };
