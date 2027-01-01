"use strict";

// The owner's side of a library: a file with its titles, covers and details, to
// be edited by hand or from a table, and publishing what it says.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const links = require('./link');
const library = require('./library');
const versions = require('./versions');
const converter = require('./convert');
const media = require('./media');
const { looksLikeVideo } = require('./small');
const { forEachLimit, uploadBytes } = require('./poster');
const { StreamServer } = require('./server');
const { writeNew } = require('./files');
const { describe } = require('./about');
const { hashOf } = require('./updates');
const { survey } = require('./health');
const tree = require('./tree');
const { publishFolders, mergeFolders, Work } = require('./folders');
const { alone } = require('./claim');

const { LibraryError } = library;
const { LIMITS } = links;
const COVER_SIDE = 640;
const MAX_PEOPLE = 200;
const ASK_AGAIN = 300; // files, about something that nobody knew the last time
const TIME = /^(?:(\d+):(?=[0-5]?\d:))?(\d+):([0-5]?\d(?:\.\d+)?)$/; // 12:30, 90:00 or 1:12:30

const isLibraryFile = text => /^\s*\{/.test(text) && /"dmidLibrary"/.test(text);

// --- The library file ---------------------------------------------------------

// What is in a library file, as JSON:
//   title, cover, details   of the library itself. Without a cover it shows the
//                           first one of its files; "none": no cover
//   files                   [{ title, link, file, cover, details }]
//     file: where the video is on this computer, if it is; only used for covers
//     cover: a picture file, a time in the video such as "1:30", or "none";
//            without it, a picture from the video
//     series, season, episode   what it is a part of, and its place in there. For music: album, disc, track
//     artist                    who made it
//     category                  "tv", "movies", "music" or "other", if it is not to be where
//                               it would be without that, see library.usualCategory
//     date, place               when and where it was filmed: "2026-05-03" or
//                               "2026-05-03T14:22", and "-16.25, 145.42"
//   folders                 [{ name, path }]: folders on this computer that are in the library as a whole, with
//                           everything in them. name: what it is called there
//     moved: true: it was moved into the library, see move.js. What was in it stays in the library
//     forget: ["a/b.jpg"]: of those, what is to be taken out the next time the library is published
//   places                  true: add also finds out where files were filmed
//   key                     what proves that changes come from the owner
//   shared                  false: the link that is the same for everybody gets no more changes
//   people                  [{ name, key, posted }]: who has a link of their own. Each of them is a
//                           library of its own that leads to the same list
//   posted                  what was uploaded already. revision: the number of the newest list that this file
//                           knows of. lists: the checksums of all lists with that number that it knows,
//                           next: that of a list that it was about to post
async function load(file) {
	let text;
	try { text = await fs.promises.readFile(file, 'utf8'); } catch(e) { throw new LibraryError(`Cannot read ${file}: ${e.message}`); }
	return parseFile(text.replace(/^\ufeff/, ''), file);
}

function parseFile(text, file) {
	let lib;
	try { lib = JSON.parse(text); } catch(e) { throw new LibraryError(`${file} has a mistake in it: ${e.message}`); }
	if(!lib || typeof lib !== 'object' || lib.dmidLibrary !== 1) throw new LibraryError(`${file} is not a library file`);
	if(!Array.isArray(lib.files)) throw new LibraryError(`${file}: "files" should be a list`);
	const revisionsOf = posted => {
		const { revision, next, lists } = posted || {};
		if((revision !== undefined && !Number.isSafeInteger(revision)) || (next !== undefined && typeof next !== 'string') || (lists !== undefined && !(Array.isArray(lists) && lists.every(h => typeof h === 'string')))) throw new LibraryError(`${file}: "posted" is damaged. Take it out`);
		return { revision, next, lists };
	};
	const key = keyFrom(lib.key);
	if(!key) throw new LibraryError(`${file}: "key" is missing or damaged. Without it this library cannot be changed any more. Use a backup of the file`);
	if(lib.folders !== undefined && !Array.isArray(lib.folders)) throw new LibraryError(`${file}: "folders" should be a list`);
	const { covers, durations, parts, folders } = lib.posted || {};
	lib.posted = Object.assign(revisionsOf(lib.posted), { folders: folders || undefined, covers: Object.assign({}, covers), durations: Object.assign({}, durations), parts: Object.assign({}, parts) });
	Object.defineProperty(lib, 'privateKey', { value: key });
	if(lib.people !== undefined && !Array.isArray(lib.people)) throw new LibraryError(`${file}: "people" should be a list`);
	if(lib.people && lib.people.length > MAX_PEOPLE) throw new LibraryError(`${file}: at most ${MAX_PEOPLE} people can have links of their own`);
	const names = new Set();
	for(const p of lib.people || []) {
		const own = p && typeof p === 'object' ? keyFrom(p.key) : null, name = p && typeof p.name === 'string' ? library.oneLine(p.name) : '';
		if(!own || !name) throw new LibraryError(`${file}: "people" is damaged. Each of them needs a "name" and a "key"`);
		if(names.has(name.toLowerCase())) throw new LibraryError(`${file}: there are two people with the name "${name}"`);
		names.add(name.toLowerCase());
		p.name = name;
		p.posted = revisionsOf(p.posted);
		Object.defineProperty(p, 'privateKey', { value: own });
	}
	return lib;
}
function keyFrom(text) {
	let key;
	try { key = crypto.createPrivateKey({ key: Buffer.from(String(text), 'base64url'), format: 'der', type: 'pkcs8' }); } catch(e) { return null; }
	return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1' ? key : null;
}
const newKey = () => library.createKey().export({ type: 'pkcs8', format: 'der' }).toString('base64url');

async function save(file, lib) {
	// Never leave half a file: it holds the only copy of the key.
	const fd = await fs.promises.open(file + '.new', 'w', 0o600);
	try {
		await fd.writeFile(JSON.stringify(lib, null, '\t') + '\n');
		await fd.sync();
	} finally { await fd.close(); }
	await fs.promises.rename(file + '.new', file);
}

const realOf = file => { try { return fs.realpathSync(file); } catch(e) { return path.resolve(file); } };
// Changes a library file, without undoing what somebody else changes in the same moment. Resolves to what
// fn(lib) does. If that fails, the file stays as it is.
const edit = (file, fn) => alone(`edit ${realOf(file)}`, async () => {
	const lib = await load(file), result = await fn(lib);
	await save(file, lib);
	return result;
});

async function create(file, { title, cover, details }) {
	const text = library.oneLine(title || path.basename(file, path.extname(file)));
	const lib = {
		dmidLibrary: 1, title: text, cover: coverFrom(file, '', cover, true), details: details || {}, files: [],
		key: newKey(), posted: {}
	};
	try { await writeNew(file, JSON.stringify(lib, null, '\t') + '\n'); } catch(e) {
		throw e.code === 'EEXIST' ? new LibraryError(`${file} already exists`) : e;
	}
	return parseFile(JSON.stringify(lib), file);
}

// The link that is the same for everybody, or that of one of the people.
const linkOf = (lib, person) => library.linkOf((person || lib).privateKey, library.oneLine(String(lib.title || '')));
// Whoever a change goes to: { name, link, key, posted }. The first has no name: it is for everybody.
const readersOf = lib => [...(lib.shared === false ? [] : [lib]), ...(lib.people || [])].map(p => ({ name: p === lib ? null : p.name, link: linkOf(lib, p), key: p.privateKey, posted: p.posted }));

// Gives somebody a link of their own. Returns it.
function give(lib, name) {
	const people = lib.people || (lib.people = []), wanted = library.oneLine(String(name));
	if(!wanted || wanted.length > 100) throw new LibraryError('The name of a person can have 1 to 100 characters');
	if(people.some(p => p.name.toLowerCase() === wanted.toLowerCase())) throw new LibraryError(`"${wanted}" has a link of their own already`);
	if(people.length >= MAX_PEOPLE) throw new LibraryError(`At most ${MAX_PEOPLE} people can have links of their own`);
	const person = { name: wanted, key: newKey(), posted: {} };
	Object.defineProperty(person, 'privateKey', { value: keyFrom(person.key) });
	people.push(person);
	return linkOf(lib, person);
}
// They get no more changes. What they have seen until then they can still watch.
function stop(lib, name) {
	const wanted = library.oneLine(String(name)).toLowerCase(), at = (lib.people || []).findIndex(p => p.name.toLowerCase() === wanted);
	if(at < 0) throw new LibraryError(`"${name}" has no link of their own to this library`);
	return lib.people.splice(at, 1)[0];
}

const relative = (dir, file) => (path.relative(dir, file) || file).split(path.sep).join('/');
// How the library file names a cover: a picture by where it is from there.
//   dir: what the name of the picture is relative to now
//   whole: it is that of the library itself, which has no video to take it from
function coverFrom(libFile, dir, cover, whole) {
	if(!cover) return undefined;
	if(cover === 'none' || (!whole && TIME.test(cover))) return cover;
	const name = relative(path.dirname(path.resolve(libFile)), path.resolve(dir, cover));
	return name === 'none' || TIME.test(name) ? './' + name : name; // or it would mean something else
}

// Finds out what `arg` means: a link, a .dmid file, or a file that was uploaded.
// Returns { link, file }.
async function resolve(arg, dir) {
	if(/^magnet:/i.test(arg)) return { link: links.parse(arg) };
	const file = path.resolve(dir, arg);
	const own = /\.dmid$/i.test(file) ? file : file + '.dmid';
	let text;
	try { text = await fs.promises.readFile(own, 'utf8'); } catch(e) {
		throw new LibraryError(fs.existsSync(file) ? `${arg} is not uploaded yet: there is no ${path.basename(own)} next to it. Run: dmid post "${arg}"` : `${arg}: there is no such file`);
	}
	const video = own.slice(0, -5);
	return { link: links.parse(text.trim().split('\n')[0]), file: fs.existsSync(video) ? video : undefined };
}

// Adds a file, or changes what is said about it if it is there already.
//   dir: what the file name in `arg` is relative to
//   what: { title, cover, category, details }, each of which can be left out, and
//         about: { places, env } to find out what a new file says about itself, see about.js
async function add(lib, libFile, arg, dir, what) {
	const base = path.dirname(path.resolve(libFile));
	const { link, file } = await resolve(arg, dir), id = links.id(link), index = indexOf(lib.files);
	let entry = index.get(id);
	const isNew = !entry;
	if(isNew) {
		const name = links.safeName(link);
		entry = { title: path.basename(name, path.extname(name)), link: links.format(link) };
		if(what.about) {
			const { places = lib.places === true, env } = what.about, look = !file ? null : looksLikeVideo(file) ? converter.probe : media.isSound(file) ? converter.listen : null;
			const info = look ? await look(file, { env }).catch(() => null) : null;
			const { cover, place, ...said } = await describe(file || name, info, { here: !!file, places });
			Object.assign(entry, said);
			if(cover) entry.cover = coverFrom(libFile, dir, cover);
			if(place) entry.place = place.join(', ');
			// "Greatest Hits" of somebody else is another album.
			const by = entry.albumArtist;
			if(by && lib.files.some(f => f.series === entry.series && f.albumArtist && f.albumArtist !== by)) entry.series = `${entry.series} (${by})`;
		}
		index.set(id, entry);
		index.count = lib.files.push(entry);
	}
	if(file) entry.file = relative(base, file);
	if(what.title) entry.title = library.oneLine(what.title); // as it is shown
	if(what.category) entry.category = what.category;
	if(what.cover) entry.cover = coverFrom(libFile, dir, what.cover);
	entry.details = Object.assign({}, entry.details, what.details);
	return { entry, isNew };
}
// Puts a package of one of the apps in, in place of the one before it for the same system.
//   what: { package, for, version }. Its upload has to be finished.
async function release(lib, libFile, what) {
	const file = path.resolve(what.package), link = links.parse((await fs.promises.readFile(file + '.dmid', 'utf8')).trim().split('\n')[0]);
	const { size } = await fs.promises.stat(file);
	if(size !== link.xl) throw new LibraryError(`${what.package} is not the file that was uploaded`);
	lib.files = lib.files.filter(f => !(f.release && f.release.for === what.for));
	lib.files.push({ title: `${path.basename(file)}`, link: links.format(link), cover: 'none', file: relative(path.dirname(path.resolve(libFile)), file),
		release: { for: what.for, version: what.version, sha256: await hashOf(file) } });
}

function idOf(entry) {
	try { return links.id(links.parse(entry.link)); } catch(e) { return null; }
}
// Which file has which id. This is kept, because a long table asks for it in every line.
const indexes = new WeakMap();
function indexOf(files) {
	let index = indexes.get(files);
	if(!index || index.count !== files.length) {
		index = new Map(files.map(f => [idOf(f), f]).reverse()); // the first one, if there are several
		index.count = files.length;
		indexes.set(files, index);
	}
	return index;
}

const statOf = file => { try { return fs.statSync(file, { bigint: true }); } catch(e) { return null; } };
// Whether folder a is folder b, or in it. By what is on the disk too, because one folder can have several names: "Data"
// and "data", or through a link
function isWithin(a, b) {
	[a, b] = [a, b].map(f => { try { return fs.realpathSync(f); } catch(e) { return f; } });
	if(a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep)) return true;
	const outer = statOf(b);
	for(let at = a; outer && outer.ino; at = path.dirname(at)) {
		const st = statOf(at);
		if(st && st.ino === outer.ino && st.dev === outer.dev) return true;
		if(path.dirname(at) === at) break;
	}
	return false;
}

// Puts a whole folder in. Returns its entry. name: what it is called in the library
function addFolder(lib, libFile, dir, name) {
	const named = path.resolve(dir), base = path.dirname(path.resolve(libFile));
	const st = statOf(named);
	if(!st || !st.isDirectory()) throw new LibraryError(`${dir} is not a folder`);
	// If this is a link to a folder, that is meant. Should the link lead to another one later, nobody has asked for that to be published.
	const full = fs.lstatSync(named).isSymbolicLink() ? fs.realpathSync(named) : named;
	const entry = { name: (name || path.basename(named) || 'Files').normalize('NFC'), path: relative(base, full) }, list = lib.folders || [];
	if(!tree.isName(entry.name)) throw new LibraryError(`"${entry.name}" cannot be the name of a folder`);
	if(list.some(f => tree.fold(String(f.name)) === tree.fold(entry.name))) throw new LibraryError(`There is a folder "${entry.name}" in this library already. Give this one another name with --name`);
	for(const f of list) {
		const other = path.resolve(base, String(f.path));
		if(isWithin(full, other) || isWithin(other, full)) throw new LibraryError(`${dir} and the folder "${f.name}" of this library are in each other`);
	}
	lib.folders = [...list, entry];
	return entry;
}

// Takes files out by title, link or file name, and folders by name. Returns their entries.
// What is in a folder that was moved into the library: "<folder>/<path in it>".
//   opts.forget: also take out a whole folder that was moved into the library
async function remove(lib, args, dir, opts) {
	const gone = [];
	for(const arg of args) {
		const folder = (lib.folders || []).findIndex(f => f.name === arg || path.basename(String(f.path)) === arg);
		if(folder >= 0) {
			const f = lib.folders[folder];
			if(f.moved && !(opts || {}).forget) throw new LibraryError(`"${f.name}" was moved into the library: its files may be nowhere else, and the library file cannot bring them back once they are out. To take it out anyway, add --forget`);
			gone.push(Object.assign({ title: `${lib.folders[folder].name}/` }, ...lib.folders.splice(folder, 1)));
			continue;
		}
		const slash = arg.indexOf('/'), moved = slash > 0 && (lib.folders || []).find(f => f.moved && f.name === arg.slice(0, slash)), inside = moved && arg.slice(slash + 1).replace(/\/+$/, '').normalize('NFC');
		if(moved && inside && tree.isPath(inside)) {
			moved.forget = [...new Set([...(moved.forget || []), inside])];
			gone.push({ title: arg });
			continue;
		}
		let found = lib.files.filter(f => library.oneLine(String(f.title)) === library.oneLine(arg));
		if(!found.length) {
			let id;
			try { id = links.id((await resolve(arg, dir)).link); } catch(e) { throw new LibraryError(`"${arg}" is not in this library`); }
			found = lib.files.filter(f => idOf(f) === id);
		}
		if(!found.length) throw new LibraryError(`"${arg}" is not in this library`);
		if(found.length > 1) throw new LibraryError(`There are ${found.length} files with the title "${arg}". Use the link instead`);
		lib.files.splice(lib.files.indexOf(found[0]), 1);
		gone.push(found[0]);
	}
	return gone;
}

// Details in the file can be { name: value } with text, numbers, true or false,
// or a list of those; returns [name, value] pairs.
function pairs(details, where) {
	if(details === undefined || details === null) return [];
	if(typeof details !== 'object' || Array.isArray(details)) throw new LibraryError(`${where}: "details" should look like { "Species": "Cassowary" }`);
	const out = [];
	for(const [key, given] of Object.entries(details)) for(const v of Array.isArray(given) ? given : [given]) {
		if(v === null || v === '') continue;
		if(!['string', 'number', 'boolean'].includes(typeof v)) throw new LibraryError(`${where}: the detail "${key}" should be text, a number or a list of those`);
		const name = library.oneLine(key), value = library.clean(String(v));
		if(!name || name.length > LIMITS.maxDetailName) throw new LibraryError(`${where}: names of details can have 1 to ${LIMITS.maxDetailName} characters`);
		if(value.length > LIMITS.maxDetailValue) throw new LibraryError(`${where}: the detail "${name}" is too long. It can have ${LIMITS.maxDetailValue} characters`);
		if(value) out.push([name, value]);
	}
	if(out.length > LIMITS.maxDetails) throw new LibraryError(`${where}: there can be at most ${LIMITS.maxDetails} details`);
	return out;
}

// What there can be besides the title and the details, as library.js wants it.
function fields(f, where) {
	const out = {}, given = v => v !== undefined && v !== null && v !== '';
	const fail = text => { throw new LibraryError(`${where}: ${text}`); };
	if(given(f.series)) {
		out.series = library.oneLine(String(f.series));
		if(!out.series || out.series.length > LIMITS.maxTitle) fail(`"series" can have 1 to ${LIMITS.maxTitle} characters`);
	}
	if(given(f.artist)) {
		out.artist = library.oneLine(String(f.artist));
		if(!out.artist || out.artist.length > LIMITS.maxTitle) fail(`"artist" can have 1 to ${LIMITS.maxTitle} characters`);
	}
	for(const name of ['season', 'episode']) if(given(f[name])) {
		if(!out.series) fail(`"${name}" needs the name of the "series"`);
		out[name] = Number(f[name]);
		if(!library.isNumber(out[name])) fail(`"${name}" should be a whole number`);
	}
	if(given(f.category)) {
		const said = String(f.category).trim().toLowerCase();
		out.category = said === 'movie' ? 'movies' : said;
		if(!library.CATEGORIES.includes(out.category)) fail('"category" should be TV, Movies, Music or Other');
	}
	if(given(f.date)) {
		out.date = String(f.date).trim().replace(' ', 'T');
		if(!library.isDate(out.date)) fail('"date" should look like 2026-05-03 or 2026-05-03T14:22');
	}
	if(f.release !== undefined) {
		const [one] = library.parseCatalogue(JSON.stringify({ files: [{ title: 'x', link: f.link, release: f.release }] })).files;
		if(!one || !one.release) fail('"release" is damaged');
		out.release = one.release;
	}
	if(given(f.place)) {
		out.place = Array.isArray(f.place) ? f.place : String(f.place).split(',').map(n => n.trim() ? Number(n) : NaN);
		if(!library.isPlace(out.place)) fail('"place" should be latitude and longitude, such as "-16.25, 145.42"');
	}
	return out;
}

// Checks everything an owner may have written, before anything is posted.
function check(lib, dir) {
	const seen = new Map();
	const cover = (entry, where) => {
		const c = entry.cover;
		if(c === undefined || c === null || c === '') return null;
		if(typeof c !== 'string') throw new LibraryError(`${where}: "cover" should be the name of a picture, a time such as "1:30", or "none"`);
		if(c === 'none') return { none: true };
		const m = TIME.exec(c);
		if(m) return { at: Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) };
		const file = path.resolve(dir, c);
		if(!fs.existsSync(file)) throw new LibraryError(`${where}: there is no picture ${file}`);
		return { file };
	};
	const title = (entry, where) => {
		const t = typeof entry.title === 'string' ? library.oneLine(entry.title) : '';
		if(!t) throw new LibraryError(`${where} has no title`);
		if(t.length > LIMITS.maxTitle) throw new LibraryError(`${where}: the title is too long. It can have ${LIMITS.maxTitle} characters`);
		return t;
	};
	const own = { title: title(lib, 'The library'), cover: cover(lib, 'The library'), details: pairs(lib.details, 'The library') };
	if(own.cover && own.cover.at !== undefined) throw new LibraryError('The library: "cover" should be the name of a picture');
	const files = lib.files.map((f, i) => {
		if(!f || typeof f !== 'object') throw new LibraryError(`File ${i + 1} of the library is not described properly`);
		const t = title(f, `File ${i + 1} of the library`), where = `"${t}"`;
		let link;
		try { link = links.parse(f.link); } catch(e) { throw new LibraryError(`${where}: ${e.message}`); }
		const id = links.id(link);
		if(seen.has(id)) throw new LibraryError(`${where} is in the library twice, also as "${seen.get(id)}"`);
		seen.set(id, t);
		return Object.assign({ id, link, title: t, cover: cover(f, where), details: pairs(f.details, where), file: typeof f.file === 'string' ? path.resolve(dir, f.file) : null }, fields(f, where));
	});
	for(const f of files) if(!f.category) f.category = library.usualCategory(links.safeName(f.link), f.series);
	for(const c of library.CATEGORIES) {
		const count = files.filter(f => f.category === c).length;
		if(count > LIMITS.maxInCategory) throw new LibraryError(`A library can have at most ${LIMITS.maxInCategory} files in "${library.NAMES[c]}", and this one has ${count}`);
	}
	const names = new Set(), folders = (lib.folders || []).map((f, i) => {
		const name = f && typeof f.name === 'string' ? f.name.normalize('NFC') : '';
		if(!tree.isName(name) || typeof f.path !== 'string' || !f.path) throw new LibraryError(`Folder ${i + 1} of the library needs a "name" and a "path"`);
		if(names.has(tree.fold(name))) throw new LibraryError(`There are two folders "${name}" in the library`);
		names.add(tree.fold(name));
		if(f.forget !== undefined && !(Array.isArray(f.forget) && f.forget.every(p => typeof p === 'string' && p && tree.isPath(p)))) throw new LibraryError(`The folder "${name}": "forget" should be a list of names`);
		return { name, dir: path.resolve(dir, f.path), moved: f.moved === true, forget: f.forget };
	});
	// The library file can be written by hand, too.
	folders.forEach((a, i) => { for(const b of folders.slice(0, i)) if(isWithin(a.dir, b.dir) || isWithin(b.dir, a.dir)) throw new LibraryError(`The folders "${b.name}" and "${a.name}" of the library are in each other`); });
	return Object.assign(own, { files, folders });
}

// --- Tables -------------------------------------------------------------------

const FIXED = ['title', 'cover', 'link'], FIELDS = ['series', 'season', 'episode', 'artist', 'date', 'place', 'category'];
// Which of the fields a column or a detail stands for, if any. "Date", "Place" and "Category" have
// always been good names for details, in which anything can be written.
const fieldOf = name => FIELDS.find(f => f === name || (f === name.toLowerCase() && !['date', 'place', 'category'].includes(f)));

// The files as comma-separated values, for a spreadsheet: a line for each, a
// column for each detail.
function toTable(lib) {
	const names = [], quote = s => /[",;\t\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
	const rows = lib.files.map((f, i) => {
		const details = new Map(), own = Object.fromEntries(FIELDS.map(k => [k, f[k] === undefined ? '' : Array.isArray(f[k]) ? f[k].join(', ') : String(f[k])]));
		for(const [name, value] of pairs(f.details, `File ${i + 1}`)) {
			const field = fieldOf(name);
			if(field && !own[field]) {
				own[field] = value;
				continue;
			}
			if(field || FIXED.includes(name.toLowerCase())) throw new LibraryError(`"${f.title}": a table cannot have a detail with the name "${name}"`);
			if(!names.includes(name)) names.push(name);
			details.set(name, details.has(name) ? details.get(name) + '\n' + value : value);
		}
		return { fixed: FIXED.map(k => String(f[k] === undefined ? '' : f[k])), own, details };
	});
	const used = FIELDS.filter(k => rows.some(r => r.own[k]));
	const lines = [[...FIXED, ...used, ...names], ...rows.map(r => [...r.fixed, ...used.map(k => r.own[k]), ...names.map(n => r.details.get(n) || '')])];
	// The mark at the start tells Excel that this is UTF-8.
	return '\ufeff' + lines.map(l => l.map(quote).join(',') + '\r\n').join('');
}

// Reads comma-, semicolon- or tab-separated values into rows of cells.
function parseTable(data) {
	let text;
	// What Excel calls just "CSV" is not UTF-8.
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); } catch(e) { text = new TextDecoder('windows-1252').decode(data); }
	const first = /^(?:"(?:[^"]|"")*"|[^"\r\n])*/.exec(text)[0].replace(/"(?:[^"]|"")*"/g, '');
	const count = c => first.split(c).length;
	const separator = [',', ';', '\t'].sort((a, b) => count(b) - count(a))[0];
	const rows = [[]];
	let cell = '', quoted = false, atStart = true;
	const endCell = () => { rows[rows.length - 1].push(cell); cell = ''; atStart = true; };
	for(let i = 0; i < text.length; i++) {
		const c = text[i];
		if(quoted) {
			if(c !== '"') cell += c;
			else if(text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
		} else if(c === '"' && atStart) { quoted = true; atStart = false; } else if(c === separator) endCell();
		else if(c === '\n' || c === '\r') {
			if(c === '\r' && text[i + 1] === '\n') i++;
			endCell();
			rows.push([]);
		} else { cell += c; atStart = false; }
	}
	if(quoted) throw new LibraryError('The table has a quotation mark without an end');
	if(cell || rows[rows.length - 1].length) endCell();
	return rows.filter(r => r.some(v => v.trim()));
}

// Takes titles, covers, details and the order from a table. Files that the table
// does not mention stay, after the others. Returns { changed, added }.
async function fromTable(lib, libFile, data, dir) {
	const [head, ...rows] = parseTable(data);
	const names = (head || []).map(n => n.trim()), lower = names.map(n => n.toLowerCase());
	const at = Object.fromEntries(FIXED.map(k => [k, lower.indexOf(k)]));
	if(at.link < 0) throw new LibraryError('The first line of the table should name its columns, and one of them should be "link"');
	const twice = names.find((n, i) => n && lower.indexOf(n.toLowerCase()) !== i);
	if(twice) throw new LibraryError(`The table has more than one column "${twice}"`);
	const next = { files: structuredClone(lib.files) }, order = new Set();
	const looks = f => JSON.stringify([f.title, f.cover, f.details || {}, ...FIELDS.map(k => String(f[k] === undefined ? '' : f[k]))]), before = new Map(lib.files.map(f => [idOf(f), looks(f)]));
	let changed = 0, added = 0;
	for(const [i, row] of rows.entries()) {
		const cell = n => n < 0 ? '' : (row[n] || '').trim();
		if(!cell(at.link)) throw new LibraryError(`Line ${i + 2} of the table has no link`);
		let result;
		const what = { title: cell(at.title), cover: '' };
		try { result = await add(next, libFile, cell(at.link), dir, what); } catch(e) { throw new LibraryError(`Line ${i + 2} of the table: ${e.message}`); }
		const { entry, isNew } = result;
		if(order.has(entry)) throw new LibraryError(`Line ${i + 2} of the table: this file was in an earlier line already`);
		// Pictures are named as in the library file: from where that is.
		if(at.cover >= 0) { if(cell(at.cover)) entry.cover = cell(at.cover); else delete entry.cover; }
		entry.details = {};
		names.forEach((name, n) => {
			if(!name || FIXED.includes(lower[n])) return;
			const field = fieldOf(name);
			if(field) {
				if(!cell(n)) delete entry[field];
				else entry[field] = /^\d{1,6}$/.test(cell(n)) && ['season', 'episode'].includes(field) ? Number(cell(n)) : cell(n);
				return;
			}
			const values = cell(n).split(/\r?\n/).map(v => v.trim()).filter(Boolean);
			if(values.length) entry.details[name] = values.length > 1 ? values : values[0];
		});
		order.add(entry);
		if(isNew) added++;
		else if(looks(entry) !== before.get(idOf(entry))) changed++;
	}
	lib.files = [...order, ...next.files.filter(f => !order.has(f))];
	return { changed, added };
}

// --- Covers -------------------------------------------------------------------

// Makes covers. For a video that is not on this computer, it reads the smallest
// version from Usenet, or as a last resort takes one of its still pictures.
class CoverMaker {
	constructor(pools, opts) {
		this.pools = pools;
		this.opts = opts;
		this.server = null;
		this.lists = new Map();
		this.seconds = new Map();
	}
	list(f) {
		if(!this.lists.has(f.id)) this.lists.set(f.id, versions.fetchList(f.link, this.pools, false, this.opts.signal));
		return this.lists.get(f.id);
	}
	kind(f) {
		const name = links.safeName(f.link);
		return looksLikeVideo(name) ? 'video' : media.isSound(name) ? 'audio' : /^image\//.test(media.contentType(name)) ? 'image' : '';
	}

	// In seconds, or 0 if it is not known. source: where to look if nothing says it.
	async duration(f, source) {
		const kind = this.kind(f);
		if(!['video', 'audio'].includes(kind)) return 0;
		if(!this.seconds.has(f.id)) {
			const list = kind === 'video' && await this.list(f), look = kind === 'video' ? converter.probe : converter.listen;
			if(list && list.original.duration) this.seconds.set(f.id, list.original.duration);
			else if(source || (f.file && fs.existsSync(f.file))) this.seconds.set(f.id, Math.max(1, Math.round((await look(source || f.file, this.opts)).duration)));
		}
		return this.seconds.get(f.id) || 0;
	}

	async _address(f) {
		if(f.file && fs.existsSync(f.file)) return f.file;
		if(!this.server) {
			this.server = new StreamServer(this.pools, { log: this.opts.debug });
			this.starting = this.server.listen(0);
		}
		await this.starting;
		const item = this.server.open(links.format(f.link));
		await this.server.lookup(item);
		return this.server.mediaUrl(item.versions[0] || item);
	}

	// Returns a JPEG, or null if this kind of file has none.
	async make(f) {
		if(f.cover && f.cover.file) return converter.picture(f.cover.file, undefined, COVER_SIDE, this.opts);
		const kind = this.kind(f);
		if(!kind) return null;
		if(kind === 'audio') return f.file && fs.existsSync(f.file) ? converter.attached(f.file, COVER_SIDE, this.opts) : null;
		try {
			const source = await this._address(f);
			if(kind === 'image') return await converter.picture(source, undefined, COVER_SIDE, this.opts);
			const at = f.cover ? f.cover.at : await this.duration(f, source) * 0.2;
			return await converter.picture(source, at, COVER_SIDE, this.opts);
		} catch(e) {
			if(e.name === 'AbortError' || (this.opts.signal && this.opts.signal.aborted)) throw e;
			const list = await this.list(f), s = list && list.stills;
			if(!s) throw e;
			const n = Math.min(s.at.length - 2, f.cover ? Math.round(f.cover.at / s.every) : Math.floor((s.at.length - 1) * 0.2));
			return (await library.readBytes(s.link, this.pools, this.opts)).subarray(s.at[n], s.at[n + 1]);
		}
	}
	close() { if(this.server) this.server.close(); }
}

// --- Publishing ---------------------------------------------------------------

// What a cover is known by in "posted". cover: as `check` returns it.
async function coverKey(id, cover) {
	return cover && cover.file ? crypto.createHash('sha256').update(await fs.promises.readFile(cover.file)).digest('hex').slice(0, 32) : `${id}@${cover ? cover.at : 'auto'}`;
}

// Uploads the parts of a long list that are not there yet, and gives them their links.
async function postParts(parts, posted, conn) {
	const before = posted.parts, now = {};
	let count = 0;
	await forEachLimit(parts, 4, async p => {
		const own = crypto.createHash('sha256').update(p.text).digest('hex').slice(0, 32);
		let there = null;
		if(before[own]) try { there = { link: links.parse(before[own].link), hash: before[own].sha256 }; } catch(e) { /* then it is posted again */ }
		if(there && (await survey(there.link, conn.read, undefined, null, { signal: conn.signal })).lost.length) there = null;
		if(!there) {
			const { catalogue, hash } = await library.postList(p.text, conn);
			there = { link: catalogue, hash };
			posted.parts = Object.assign({}, posted.parts, { [own]: { link: links.format(catalogue), sha256: hash } });
			count++;
		}
		now[own] = { link: links.format(there.link), sha256: there.hash };
		Object.assign(p, there);
	});
	posted.parts = now;
	return count;
}

// Uploads what is new in the folders of a library, and the list of what is in them. Notes down in
// `posted` where that is. Resolves to what publishFolders does, or null if there was nothing to do.
async function postFolders(file, roots, posted, conn, opts, step) {
	const { signal } = opts;
	if(!roots.length) {
		posted.folders = undefined;
		await new Work(file + '.work').clear(); // of an upload that was not finished
		return null;
	}
	const top = tree.parseTop(posted.folders);
	if(opts.keepFolders && top) return null;
	const before = top && library.openFolders(top, conn.read, { signal }), work = file + '.work', known = before ? await before.known(signal) : new Map(), checked = new Map();
	const there = link => { // whether a page can still be read
		const id = links.id(link);
		if(!checked.has(id)) checked.set(id, survey(link, conn.read, undefined, null, { signal }).then(r => !r.lost.length));
		return checked.get(id);
	};
	const result = await publishFolders({
		roots, work, before, conn, signal, log: opts.log, debug: opts.debug, small: opts.small, env: opts.env, sizes: opts.sizes, fresh: opts.restart,
		skip: f => f === file || f === file + '.new' || f === work || (!!opts.leave && opts.leave(f)),
		post: async text => {
			const data = tree.packPage(text), hash = tree.sha256(data), old = known.get(hash);
			if(old && await there(old)) return { link: old, hash };
			const link = await library.postPage(data, conn);
			known.set(hash, link);
			return { link, hash };
		},
		onprogress: p => step(Object.assign({}, p, { step: 'folders' }))
	});
	posted.folders = result.top ? tree.formatTop(result.top) : undefined;
	result.done = () => new Work(work).clear();
	return result;
}

// Only one program at a time may publish a library or move files into it: each of them has to know what
// the one before has put into the list. opts: signal, log, and held: if the caller sees to that itself
function inTurn(file, fn, opts) {
	const { held, signal, log = () => {} } = opts || {};
	return held ? fn() : alone(`publish ${realOf(file)}`, fn, { signal, onwait: () => log('Another program is changing this library right now. Waiting until it is finished') });
}

// The lists among those that readers find which this file knows nothing of. `posted` says what it knows. One with a
// higher number is from another copy of the file, even if it says the same: see `moving` below.
const isOwn = (r, h) => h.hash === r.posted.next || h.revision < r.posted.revision || (h.revision === r.posted.revision && (!r.posted.lists || r.posted.lists.includes(h.hash)));
const unknownTo = r => r.heads.filter(h => !isOwn(r, h));

// If this is an older copy of the library file, such as a backup or that of another computer, or if two of them were
// published in the same moment, readers have lists with things that it does not know. What was moved into the
// library is known only from there. So that goes into the library file first. What is taken out of it later stays out.
//   readers: see readersOf, with `heads`: all of the newest revision. Resolves to the library file as it is then, or null
async function catchUp(file, lib, readers, conn, { signal, log, restart }) {
	const ahead = readers.filter(r => unknownTo(r).length);
	if(!ahead.length) return null;
	const lists = [], unknown = ahead.flatMap(unknownTo);
	// The same list may have been uploaded more than once. Any of those will do.
	const readAny = async heads => {
		let error;
		for(const h of heads) try { return await library.readCatalogue(h, conn.read, { signal }); } catch(e) {
			if(e.code !== 'DMID_LIBRARY') throw e;
			error = e;
		}
		throw error;
	};
	for(const hash of new Set(unknown.map(h => h.hash))) try {
		const list = library.parseCatalogue(await readAny(unknown.filter(h => h.hash === hash)));
		if(!list) throw new LibraryError('The list of this library cannot be read');
		Object.assign(list, { own: list.files });
		await library.readParts(list, conn.read, { signal });
		const lost = list.parts.find(p => p.problem);
		if(lost) throw new LibraryError(lost.problem);
		lists.push(list);
	} catch(e) {
		if(e.code !== 'DMID_LIBRARY') throw e;
		if(restart) continue;
		throw new LibraryError(`The newest list of this library was published from another copy of the library file, and this one does not know what is in there. That list cannot be read now: ${e.message}. Use the other copy of the library file, or --restart to replace the list by what this one says`);
	}
	if(!lists.length) return null;
	// Where they differ, the newest one counts. Clocks may be wrong, so all of them are read: nothing is left out.
	lists.sort((a, b) => b.updated - a.updated);
	const trees = new Map(lists.filter(l => l.folders).map(l => [l.folders.hash, l.folders])), own = tree.parseTop(lib.posted.folders);
	// The own list is one of several with the same number, not one that came before them.
	if(own && ahead.some(r => r.heads.some(h => isOwn(r, h)))) trees.set(own.hash, own);
	const open = top => library.openFolders(top, conn.read, { signal });
	let clashes = 0;
	// In an order that is the same for every copy of the library file, so that all of them come to the same result.
	const top = trees.size < 2 ? [...trees.values()][0] || null : await mergeFolders([...trees.keys()].sort().map(h => open(trees.get(h))), async text => {
		const data = tree.packPage(text);
		return { link: await library.postPage(data, conn), hash: tree.sha256(data) };
	}, { signal, work: file + '.work', onclash: (name, other) => {
		if(++clashes <= 20) log(`${name}: two copies of the library file had different files of this name. One of them is called ${other} now`);
	} });
	if(clashes > 20) log(`The same is true for ${clashes - 20} more files`);
	// This may take a while, so the library file is not kept from others meanwhile.
	const tops = [], turned = new Set();
	if(top) {
		const unsure = new Map((lib.folders || []).filter(f => !f.moved).map(f => [String(f.name).normalize('NFC'), f]));
		for await (const e of open(top).all(signal)) {
			if(!e.path) {
				tops.push(e.name);
				continue;
			}
			if(!unsure.size) break; // the topmost ones come first
			// A folder that the library gets from where it is: if something in it is not here, it may have been moved in meanwhile.
			const [root, ...rest] = e.path.split('/'), own = unsure.get(root);
			if(!own || e.folder || fs.existsSync(path.join(path.resolve(path.dirname(file), String(own.path)), ...rest, e.name))) continue;
			turned.add(root);
			unsure.delete(root);
		}
	}
	return edit(file, async now => {
		const { posted } = now, known = indexOf(now.files), added = [];
		for(const f of lists.flatMap(l => l.files)) {
			if(known.has(f.id)) continue;
			const details = {};
			for(const [k, v] of f.details) details[k] = k in details ? [].concat(details[k], v) : v;
			const entry = { title: f.title, link: links.format(f.link), details };
			for(const k of FIELDS) if(f[k] !== undefined) entry[k] = k === 'place' ? f.place.join(', ') : f[k];
			if(entry.category === library.usualCategory(links.safeName(f.link), f.series)) delete entry.category;
			if(f.release) entry.release = f.release;
			if(f.cover) posted.covers[await coverKey(f.id, null)] = links.format(f.cover);
			if(f.duration) posted.durations[f.id] = f.duration;
			now.files.push(entry);
			known.set(f.id, entry);
			added.push(f.title);
		}
		if(top) {
			posted.folders = tree.formatTop(top);
			const names = new Set((now.folders || []).map(f => tree.fold(String(f.name))));
			for(const f of now.folders || []) if(turned.has(String(f.name).normalize('NFC'))) f.moved = true;
			for(const name of tops) if(!names.has(tree.fold(name))) {
				// Where more for it would wait, see drive/intake.js
				now.folders = [...(now.folders || []), { name, path: relative(path.dirname(file), path.join(file + '.drive', name)), moved: true }];
				added.push(`${name}/`);
			}
		}
		const after = readersOf(now);
		for(const r of ahead) {
			const same = after.find(o => links.id(o.link) === links.id(r.link));
			if(same) Object.assign(same.posted, { revision: r.head.revision, lists: r.heads.map(h => h.hash) });
		}
		log(`This is an older copy of the library file: another one has been published since then. What is in the library stays there${added.length ? `, and was put into this file: ${added.slice(0, 5).join(', ')}${added.length > 5 ? ` and ${added.length - 5} more` : ''}` : ''}`);
		return now;
	});
}

// Posts what the library file says, as the newest list of the library.
//   conn: see Placer
//   opts: signal, log, debug, env, onstep({ step: 'folders', 'covers' or 'list', done, total }),
//         restart (make and post everything again, also if nothing changed)
//         keepFolders (do not look for changes in the folders of the library)
//         leave(file): whether to leave a file of those folders alone for now
//         small: which small versions new videos in folders get, see small.DEFAULT. None if not given
//         moving: names of folders that stay in the library from now on, even if they are gone from here
//         held: see inTurn
// Returns { link, people, first, files, changed, copies, covers, without }: `link` is the one for
// everybody, or null if that gets no more changes, `people` are { name, link }, `changed` is
// false if everything was published already, `copies` how many copies were
// restored then, `covers` how many were uploaded, `parts` into how many parts the list is
// divided, `posted` how many of those had to be uploaded, `without` the titles of videos and
// pictures that have none, `folders` what publishFolders says, or null.
const publish = (file, conn, opts) => inTurn(file, async () => {
	for(let tries = 1; ; tries++) try { return await publishNow(path.resolve(file), conn, opts); } catch(e) {
		if(!e.rival || tries === 4) throw e;
		// Two computers did this in the same moment. Not both of them should try again in the same one.
		await sleep(Math.random() * 1000 * tries, undefined, { signal: opts.signal });
	}
}, opts);
async function publishNow(file, conn, opts) {
	let lib = await load(file);
	const readers = readersOf(lib);
	let want = check(lib, path.dirname(file));
	if(!readers.length) throw new LibraryError('Nobody can see this library: its shared link is stopped, and no person has a link of their own');
	const { signal } = opts, log = opts.log || (() => {}), step = opts.onstep || (() => {});
	conn = Object.assign({}, conn, { signal, log });
	const forgot = new Map(); // what was taken out of folders that were moved in
	// The owner may have edited the file in the meantime.
	const remember = change => edit(file, async now => {
		if(change) change(now);
		now.posted = lib.posted;
		for(const p of now.people || []) {
			const same = (lib.people || []).find(o => o.key === p.key);
			if(same) p.posted = same.posted;
		}
		for(const f of now.folders || []) {
			const done = forgot.get(f.name);
			if(!done || !Array.isArray(f.forget)) continue;
			f.forget = f.forget.filter(p => !done.includes(p));
			if(!f.forget.length) delete f.forget;
		}
	});
	// What each of them sees now.
	await forEachLimit(readers, 8, async r => {
		r.head = await library.newest(r.link, conn.read, { from: r.posted.revision || 0, strict: true, signal });
		r.heads = r.head ? await library.headsOf(r.link, r.head.revision, conn.read, signal) : [];
		if(r.head && !r.heads.some(h => h.hash === r.head.hash)) r.heads.push(r.head);
	});
	const caught = await catchUp(file, lib, readers, conn, { signal, log, restart: opts.restart });
	if(caught) {
		lib = caught;
		want = check(lib, path.dirname(file));
		for(const now of readersOf(lib)) for(const r of readers) if(links.id(r.link) === links.id(now.link)) r.posted = now.posted;
	}
	// What was moved into the library is known only from the last list, so that is not forgotten.
	if(opts.restart) Object.assign(lib.posted, { covers: {}, durations: {}, parts: {} }, want.folders.some(f => f.moved) ? null : { folders: undefined });
	const { posted } = lib, bare = want.cover && want.cover.none;
	// The list can be the same as before, but an older copy of the library file must not count as up to date: it would
	// take these folders for empty.
	const turning = (lib.folders || []).filter(f => !f.moved && (opts.moving || []).includes(f.name)).map(f => f.name);

	const maker = new CoverMaker(conn.read, { signal, env: opts.env, debug: opts.debug });
	const rememberSlowly = async () => { // that of a very large library takes a second or more
		const began = Date.now();
		await remember();
		lastSaved = Date.now();
		pause = Math.max(5000, 20 * (lastSaved - began));
	};
	let covers = 0, done = 0, lastSaved = Date.now(), pause = 5000, saving = Promise.resolve(), noFfmpeg = false;
	const without = [], making = new Map();
	const makeCover = async (f, cover, what) => {
		let picture = null;
		try { picture = await maker.make(Object.assign({}, f, { cover })); } catch(e) {
			if(signal && signal.aborted) throw e;
			if(cover) throw new LibraryError(`"${f.title}": its cover could not be made: ${e.message}`);
			if(e.missing) noFfmpeg = true;
			else log(`"${f.title}" gets no cover: ${e.message}`);
		}
		if(picture && library.isJpeg(picture) && picture.length <= LIMITS.maxCover) {
			// All tracks of an album bring the same one along.
			const own = 'picture ' + crypto.createHash('sha256').update(picture).digest('hex').slice(0, 32), once = !making.has(own);
			if(once) making.set(own, posted.covers[own] ? Promise.resolve(posted.covers[own]) : uploadBytes(picture, library.COVER_LAYOUT, conn).then(links.format));
			posted.covers[what] = await making.get(own);
			if(!once || posted.covers[own]) return;
			posted.covers[own] = posted.covers[what];
			covers++;
			if(Date.now() - lastSaved > pause) { lastSaved = Date.now(); saving = saving.then(rememberSlowly); saving.catch(() => {}); }
		} else if(picture === '') posted.covers[what] = ''; // not to look again
	};
	try {
		const all = [Object.assign(want, { id: 'library', whole: true }), ...want.files];
		// How long these are was not known the last time. Now there may be small versions, which say it. In a
		// very large library only some of them are asked for each time, others the next time.
		const again = want.files.filter(f => posted.durations[f.id] === 0).map(f => [Math.random(), f.id]).sort(([a], [b]) => a - b).slice(0, ASK_AGAIN).map(([, id]) => id), unknown = new Set(again);
		await forEachLimit(all, 4, async f => {
			if(signal && signal.aborted) throw signal.reason;
			const { cover } = f;
			f.cover = null;
			if(!(cover && cover.none) && !(f.whole && !cover)) {
				const what = await coverKey(f.id, cover);
				if(posted.covers[what] === undefined) {
					// Several files can have the same picture.
					if(!making.has(what)) making.set(what, makeCover(f, cover, what));
					await making.get(what);
				}
				f.cover = posted.covers[what] ? links.parse(posted.covers[what]) : null;
			}
			// Last, because making the cover may have shown it.
			if(!f.whole && !posted.durations[f.id] && (!(f.id in posted.durations) || unknown.has(f.id) || (f.file && fs.existsSync(f.file)))) try {
				posted.durations[f.id] = await maker.duration(f);
			} catch(e) { if(signal && signal.aborted) throw e; }
			f.duration = posted.durations[f.id] || 0;
			if(!f.whole && !f.cover && !(cover && cover.none) && ['video', 'image'].includes(maker.kind(f))) without.push(f.title);
			step({ step: 'covers', done: ++done, total: all.length });
		});
	} finally {
		maker.close();
		await saving;
		if(covers) await remember();
	}
	if(noFfmpeg) log('ffmpeg is not installed, so new covers cannot be made');
	if(!want.cover && !bare) want.cover = (want.files.find(f => f.cover) || { cover: null }).cover;

	const folders = await postFolders(file, want.folders, posted, conn, opts, step);
	if(folders) {
		for(const f of want.folders) if(f.forget && !opts.keepFolders) forgot.set(f.name, f.forget);
		await remember();
	}

	step({ step: 'list' });
	const parts = library.splitFiles(want.files);
	let posting = 0;
	try { posting = await postParts(parts, posted, conn); } finally { if(parts.length) await remember(); } // so that nothing has to be posted twice
	const text = updated => library.formatCatalogue({ title: want.title, updated, cover: want.cover, details: want.details, files: parts.length ? [] : want.files, parts, folders: tree.parseTop(posted.folders) });
	const shared = readers.find(r => !r.name), known = readers.filter(r => r.head);
	const result = { link: shared ? shared.link : null, people: readers.filter(r => r.name).map(({ name, link }) => ({ name, link })),
		first: !known.length, files: want.files.length, changed: true, copies: 0, covers, without, parts: parts.length, posted: posting, folders };
	const nameOf = head => head.hash + links.id(head.catalogue);
	let list = null; // that is posted already, and says the same
	if(!opts.restart) for(const { head } of new Map(known.map(r => [nameOf(r.head), r])).values()) {
		const same = await library.readCatalogue(head, conn.read, { signal }).then(t => text(library.parseCatalogue(t).updated) === t, e => {
			if(e.code !== 'DMID_LIBRARY') throw e; // a lost list is a reason to post it again
			return false;
		});
		if(!same) continue;
		list = head;
		result.changed = false;
		break;
	}
	if(!list) list = await library.postList(text(Math.floor(Date.now() / 1000)), conn);
	// If this ends before the file is saved again, the next time has to know that this list was its own.
	for(const r of readers) r.posted.next = list.hash;
	await remember();
	await forEachLimit(readers, 4, async r => {
		if(r.head && !result.changed && !turning.length && nameOf(r.head) === nameOf(list)) {
			const n = await library.restoreHead(r.link, r.head, conn); // others are counted meanwhile
			result.copies += n;
		}
		else {
			// If nothing is found, not even what was posted before, its Message-IDs may still be taken.
			const next = r.head ? r.head.revision + 1 : r.posted.revision === undefined ? 0 : r.posted.revision + 1;
			r.head = await library.postHead(r.key, list, next, conn, { first: true });
		}
		Object.assign(r.posted, { revision: r.head.revision, lists: [...new Set([...(r.posted.revision === r.head.revision && r.posted.lists || []), r.head.hash])], next: undefined });
		await library.keepWay(r.key, r.head, conn);
	});
	await remember(now => { for(const f of now.folders || []) if(turning.includes(f.name)) f.moved = true; });
	if(folders) await folders.done(); // what was uploaded is in the list from now on
	return result;
}

module.exports = { FIELDS, isWithin, isLibraryFile, parseFile, load, save, edit, create, linkOf, readersOf, give, stop, resolve, add, addFolder, remove, check, coverFrom, coverKey, toTable, fromTable, release, publish, inTurn };
