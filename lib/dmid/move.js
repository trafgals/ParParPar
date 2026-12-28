"use strict";

// "Move into the library": what was chosen is uploaded from where it is, everything is read back from
// the news server and compared, and only then is it deleted on this computer. The library keeps it.

const fs = require('fs');
const path = require('path');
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
async function choose(libFile, paths, what) {
	libFile = path.resolve(libFile);
	const lib = await curate.load(libFile), base = path.dirname(libFile), chosen = { folders: [], files: [] };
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
	await curate.save(libFile, lib);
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
// Resolves to { published, files, bytes, kept: [{ file, why }] }: how many files were deleted and their
// size, and which stay here. A file is only deleted if the list that readers get has it, its upload is
// complete, and what is read from there is the same, byte for byte.
async function move(libFile, chosen, conn, opts) {
	libFile = path.resolve(libFile);
	const { signal } = opts, step = opts.onstep || (() => {});
	const published = await curate.publish(libFile, conn, Object.assign({}, opts, { keepFolders: false }));
	const result = { published, files: 0, bytes: 0, kept: [] };
	const keep = (file, why) => result.kept.push({ file, why });

	const lib = await curate.load(libFile), want = curate.check(lib, path.dirname(libFile));
	const link = curate.readersOf(lib)[0].link;
	const list = await library.fetchLibrary(link, conn.read, { signal });
	const listed = new Set(list.files.map(f => links.id(f.link)));
	const roots = want.folders.filter(f => chosen.folders.includes(f.name));
	// From now on these folders keep what is in the library, even if it is gone from here.
	if(roots.some(f => !f.moved)) {
		for(const f of lib.folders) if(chosen.folders.includes(f.name)) f.moved = true;
		await curate.save(libFile, lib);
	}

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
		const skip = f => f === libFile || f === libFile + '.new' || f === libFile + '.work';
		for await (const [now, listedAs] of align([walk(there.map(r => ({ name: r.name, dir: r.dir, moved: true })), { signal, skip, onskip: keep }), folders.all(signal)])) {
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
		// The folders that are empty now go as well, but not the one that was moved.
		for(const r of there) await prune(r.dir);
	}
	return result;
}
async function prune(dir) {
	const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
	for(const e of entries) if(e.isDirectory()) {
		const full = path.join(dir, e.name);
		await prune(full);
		await fs.promises.rmdir(full).catch(() => {}); // if there is something in it, it stays
	}
}

module.exports = { move, choose, Proof, WARNING };
