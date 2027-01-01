"use strict";

// Libraries: one link that stands for a list of files with titles, covers and
// details, which its owner can change. docs/dmid/PROTOCOL.md section 8.
// This is the format and how it is read and posted. What an owner works with is
// in curate.js.

const crypto = require('crypto');
const zlib = require('zlib');
const links = require('./link');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const { Reader } = require('./reader');
const { uploadBytes, Placer } = require('./poster');
const article = require('./article');
const numbered = require('./numbered');
const { clean, oneLine } = require('./text');
const { isSound, looksLikeVideo } = require('./media');
const { forEachLimit } = require('./limit');
const tree = require('./tree');

const { LIMITS } = links;
const MAX_REVISIONS = 4096;
const MAX_HEAD = 4096;
const COPIES = 3;
const POINT_BYTES = 65;
// How far ahead a reader looks for a newer revision: at the next few, and in
// larger and larger steps.
const STEPS = numbered.steps(2048);
const COVER_LAYOUT = { cs: 128000, gs: 8, gp: 2 };
// Four pieces and four repair articles for a short list, or it would mostly consist of the latter.
const listLayout = size => ({ cs: Math.min(128000, Math.max(8192, Math.ceil(size / 32) * 8)), gs: 8, gp: 4 });
// What comes before the 65 bytes of a P-256 public key in the usual format (SPKI).
const SPKI = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

class LibraryError extends Error {
	// unpublished: whether it is because nothing leads from the link to a list
	constructor(message, unpublished) {
		super(message);
		this.name = 'LibraryError';
		this.code = 'DMID_LIBRARY';
		this.unpublished = !!unpublished;
	}
}

const sha256 = data => crypto.createHash('sha256').update(data).digest();
const range = (from, to) => Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);

// --- Keys -------------------------------------------------------------------

// The private key of a new library. Whoever has it can change the library.
const createKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const pointOf = key => crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(SPKI.length);
const linkOf = (key, name) => ({ v: links.VERSION, library: sha256(pointOf(key)), dn: name || '' });

// --- Head: the signed article that names the current catalogue ----------------

const signedPart = (revision, text) => Buffer.concat([Buffer.from(`dmid-library-v1:${revision}:`, 'ascii'), text]);

function makeHead(key, revision, catalogue, hash) {
	const text = Buffer.from(JSON.stringify({ catalogue: links.format(catalogue), sha256: hash.toString('hex') }));
	const signature = crypto.sign('sha256', signedPart(revision, text), key);
	return Buffer.concat([pointOf(key), Buffer.from([signature.length]), signature, text]);
}

// Returns { revision, catalogue, hash, plain }, or null unless the owner of the
// library made this for this revision.
function openHead(link, revision, plain) {
	if(plain.length > MAX_HEAD || plain.length <= POINT_BYTES) return null;
	const point = plain.subarray(0, POINT_BYTES), end = POINT_BYTES + 1 + plain[POINT_BYTES], text = plain.subarray(end);
	if(!sha256(point).equals(link.library)) return null;
	try {
		const key = crypto.createPublicKey({ key: Buffer.concat([SPKI, point]), format: 'der', type: 'spki' });
		if(!crypto.verify('sha256', signedPart(revision, text), key, plain.subarray(POINT_BYTES + 1, end))) return null;
		const head = JSON.parse(text), catalogue = links.parse(head.catalogue);
		if(catalogue.xl > LIMITS.maxCatalogue || !/^[0-9a-f]{64}$/.test(head.sha256)) return null;
		return { revision, catalogue, hash: head.sha256, plain };
	} catch(e) {
		return null;
	}
}

const seriesOf = link => ({ sealer: new Sealer(link), type: 'h', steps: STEPS, end: MAX_REVISIONS, open: (revision, plain) => openHead(link, revision, plain) });
// Finds the newest head, or null if there is none. opts: see numbered.js
const newest = (link, pools, opts) => numbered.newest(seriesOf(link), pools, opts);

// Which attempts hold a copy of this head, on any server.
async function copiesOf(link, head, pools, signal) {
	const sealer = new Sealer(link), have = new Set();
	for(const pool of pools) await Promise.all(range(0, MAX_ATTEMPTS).map(async a => {
		const plain = await article.fetch(pool, sealer, 'h', head.revision, a, { priority: 0, signal });
		if(plain && plain.equals(head.plain)) have.add(a);
	}));
	return have;
}

// All heads of one revision that name different uploads of a list. There can be several if two copies of the library file were
// published in the same moment.
async function headsOf(link, revision, pools, signal) {
	const sealer = new Sealer(link), all = new Map();
	for(const pool of pools) for(const plain of await Promise.all(range(0, MAX_ATTEMPTS).map(a => article.fetch(pool, sealer, 'h', revision, a, { priority: 0, signal })))) {
		const head = plain && openHead(link, revision, plain);
		const id = head && head.hash + links.id(head.catalogue);
		if(head && !all.has(id)) all.set(id, head);
	}
	return [...all.values()];
}

// Adds copies of the current head where some have gone missing. Anyone who has
// the link can do that. Returns the number posted.
async function restoreHead(link, head, conn) {
	return new Placer(link, conn).copies('h', head.revision, head.plain, COPIES, await copiesOf(link, head, conn.read, conn.signal));
}

// The revisions over which `newest` gets to revision n, from nothing.
function wayTo(n) {
	const way = [], steps = STEPS.slice().reverse();
	for(let at = -1; at < n; way.push(at)) at += steps.find(s => at + s <= n);
	return way;
}

// Servers drop old articles after some time. If one of those that lead to the
// newest head is gone, posts another in its place, which names the same catalogue.
async function keepWay(key, head, conn) {
	const link = linkOf(key), sealer = new Sealer(link), placer = new Placer(link, conn);
	const gone = async r => {
		for(const attempts of [[0], range(1, MAX_ATTEMPTS)]) for(const pool of conn.read) {
			const found = await Promise.all(attempts.map(async a => {
				const plain = await article.fetch(pool, sealer, 'h', r, a, { priority: 0, signal: conn.signal });
				return plain && openHead(link, r, plain);
			}));
			if(found.some(Boolean)) return false;
		}
		return true;
	};
	const way = wayTo(head.revision).slice(0, -1), missing = await Promise.all(way.map(gone));
	for(const r of way.filter((_, i) => missing[i])) try {
		await placer.copies('h', r, makeHead(key, r, head.catalogue, Buffer.from(head.hash, 'hex')), COPIES, new Set());
	} catch(e) {
		if(!e.refused) throw e; // its Message-IDs are used up: the others may do
	}
}

// --- Catalogue ----------------------------------------------------------------

function checkedDetails(raw) {
	const out = [];
	for(const d of Array.isArray(raw) ? raw : []) {
		if(out.length === LIMITS.maxDetails) break;
		if(!Array.isArray(d) || d.length !== 2 || typeof d[0] !== 'string' || typeof d[1] !== 'string') continue;
		const name = oneLine(d[0]), value = clean(d[1]);
		if(name && value && name.length <= LIMITS.maxDetailName && value.length <= LIMITS.maxDetailValue) out.push([name, value]);
	}
	return out;
}

// When it was filmed, by the clock there: "2026-05-03" or "2026-05-03T14:22:05".
function isDate(s) {
	const m = typeof s === 'string' && /^(\d{4})-(\d\d)-(\d\d)(?:T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(s);
	if(!m) return false;
	const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
	return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
// Latitude and longitude in degrees.
const isPlace = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180;
const isNumber = n => Number.isInteger(n) && n >= 0 && n <= 100000; // of a season or an episode

// What there can be besides the title and the details. All of it is optional.
function extras(f) {
	const out = {}, series = typeof f.series === 'string' ? oneLine(f.series).slice(0, LIMITS.maxTitle) : '';
	if(series) {
		out.series = series;
		if(isNumber(f.season)) out.season = f.season;
		if(isNumber(f.episode)) out.episode = f.episode;
	}
	const artist = typeof f.artist === 'string' ? oneLine(f.artist).slice(0, LIMITS.maxTitle) : '';
	if(artist) out.artist = artist;
	if(isDate(f.date)) out.date = f.date;
	if(isPlace(f.place)) out.place = f.place;
	const r = f.release;
	if(r && typeof r === 'object' && typeof r.for === 'string' && /^[a-z0-9-]{1,40}$/.test(r.for) && typeof r.version === 'string' && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(r.version) && /^[0-9a-f]{64}$/.test(r.sha256))
		out.release = { for: r.for, version: r.version, sha256: r.sha256 };
	return out;
}

// The sections of a library, in the order in which they are shown.
const CATEGORIES = ['tv', 'movies', 'music', 'other'];
const NAMES = { tv: 'TV', movies: 'Movies', music: 'Music', other: 'Other' };
// Where a file belongs if nobody has said it. name: from its link
const usualCategory = (name, series) => isSound(name) ? 'music' : !looksLikeVideo(name) ? 'other' : series ? 'tv' : 'movies';

const asLink = s => { try { return links.parse(s); } catch(e) { return null; } };
const asTitle = (s, other) => (typeof s === 'string' && oneLine(s).slice(0, LIMITS.maxTitle)) || other;
function asCover(s) {
	const l = typeof s === 'string' ? asLink(s) : null;
	return l && l.xl <= LIMITS.maxCover ? l : null;
}
// The files of a list. If this is a part of a longer one, category: of all of them, and first: how many
// entries count, whether they make sense or not
function readFiles(raw, category, first) {
	const files = [], seen = new Set(), covers = new Map();
	// All tracks of an album have the same one.
	const cover = s => {
		if(!covers.has(s)) covers.set(s, asCover(s));
		return covers.get(s);
	};
	for(const f of first ? raw.slice(0, first) : raw) {
		if(files.length === LIMITS.maxFiles) break;
		const l = f && typeof f === 'object' && typeof f.link === 'string' ? asLink(f.link) : null;
		if(!l) continue;
		const id = links.id(l);
		if(seen.has(id)) continue;
		seen.add(id);
		const file = Object.assign({
			id, link: l, title: asTitle(f.title, links.safeName(l)), cover: cover(f.cover), details: checkedDetails(f.details),
			duration: Number.isSafeInteger(f.duration) && f.duration > 0 && f.duration <= 1e8 ? f.duration : 0
		}, extras(f));
		file.category = category || (CATEGORIES.includes(f.category) ? f.category : usualCategory(links.safeName(l), file.series));
		files.push(file);
	}
	return files;
}

// Reads a catalogue. It is untrusted input, like a link: what does not make sense
// is left out. Returns null if it is not a catalogue at all.
//   files: those that are in this list itself
//   parts: [{ category, files, link, hash }], further lists. files: how many there are said to be
//   folders: what openFolders needs, or null if there are none
function parseCatalogue(text) {
	let raw;
	try { raw = JSON.parse(text); } catch(e) { return null; }
	if(!raw || typeof raw !== 'object' || !Array.isArray(raw.files)) return null;
	const files = readFiles(raw.files), parts = [], room = Object.fromEntries(CATEGORIES.map(c => [c, LIMITS.maxInCategory]));
	for(const f of files) room[f.category]--;
	for(const p of Array.isArray(raw.parts) ? raw.parts.slice(0, LIMITS.maxParts) : []) {
		if(!p || !CATEGORIES.includes(p.category) || !Number.isInteger(p.files) || p.files < 1 || p.files > LIMITS.maxFiles || typeof p.link !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) continue;
		const link = asLink(p.link);
		if(!link || link.xl > LIMITS.maxCatalogue || (room[p.category] -= p.files) < 0) continue;
		parts.push({ category: p.category, files: p.files, link, hash: p.sha256 });
	}
	return {
		title: asTitle(raw.title, ''), updated: Number.isSafeInteger(raw.updated) && raw.updated > 0 && raw.updated < 1e11 ? raw.updated : 0,
		cover: asCover(raw.cover), details: checkedDetails(raw.details), files, parts, folders: tree.parseTop(raw.folders)
	};
}

const some = d => d.length ? d : undefined;
const formatFile = (f, inPart) => JSON.stringify(Object.assign({ title: f.title, link: links.format(f.link), cover: f.cover ? links.format(f.cover) : undefined, details: some(f.details), duration: f.duration || undefined }, extras(f),
	!inPart && CATEGORIES.includes(f.category) && f.category !== usualCategory(links.safeName(f.link), f.series) ? { category: f.category } : {}));
// The list of a library as text. parts and folders: see parseCatalogue
function formatCatalogue(c) {
	const start = JSON.stringify({ title: c.title, updated: c.updated, cover: c.cover ? links.format(c.cover) : undefined, details: some(c.details),
		parts: some((c.parts || []).map(p => ({ category: p.category, files: p.files, link: links.format(p.link), sha256: p.hash }))), folders: c.folders ? tree.formatTop(c.folders) : undefined });
	const text = `${start.slice(0, -1)},"files":[${c.files.map(f => formatFile(f)).join(',')}]}`;
	if(Buffer.byteLength(text) > LIMITS.maxCatalogueText) throw new LibraryError('The titles and details of this library are too long: together they may take up 16 MB');
	return text;
}

// A list that is as long as this is posted in parts, of about 2000 files each. Then a change
// only takes the part that it is in, and whoever looks at the films does not have to read the
// list of the music as well.
const SPLIT = { files: 5000, bytes: 8 << 20 };
const PART = { least: 1000, most: 5000, bytes: 4 << 20 };
// The parts of a list: [{ category, files, text }], or none if it is not that long. Where one
// ends depends on the files around it only, so all others stay as they are after a change.
function splitFiles(files) {
	const texts = files.map(f => formatFile(f, true)), all = new Map(CATEGORIES.map(c => [c, []])), parts = [];
	if(files.length <= SPLIT.files && texts.reduce((n, t) => n + Buffer.byteLength(t), 0) <= SPLIT.bytes) return [];
	files.forEach((f, i) => all.get(CATEGORIES.includes(f.category) ? f.category : usualCategory(links.safeName(f.link), f.series)).push([links.id(f.link), texts[i]]));
	for(const [category, list] of all) {
		if(list.length > LIMITS.maxInCategory) throw new LibraryError(`A library can have at most ${LIMITS.maxInCategory} files of one kind`);
		let part = [], bytes = 0;
		const end = () => {
			if(part.length) parts.push({ category, files: part.length, text: `{"files":[${part.join(',')}]}` });
			part = [];
			bytes = 0;
		};
		for(const [id, text] of list) {
			const size = Buffer.byteLength(text);
			if(bytes + size > PART.bytes) end();
			part.push(text);
			bytes += size;
			if(part.length === PART.most || (part.length >= PART.least && parseInt(id.slice(0, 8), 16) % 1000 === 0)) end();
		}
		end();
	}
	if(parts.length > LIMITS.maxParts) throw new LibraryError('The titles and details of this library are too long');
	return parts;
}

// Reads all of a small upload. opts: priority, signal, log
async function readBytes(link, pools, opts) {
	const how = Object.assign({ priority: 0 }, opts);
	const reader = new Reader(link, pools, { log: how.log });
	return Buffer.concat(await Promise.all(range(0, reader.layout.chunks).map(i => reader.chunk(i, how))));
}

// The text of a list. Rejects if it cannot be had. what: what it is, for people
async function readList(link, hash, what, pools, opts) {
	let data;
	try { data = await readBytes(link, pools, opts); } catch(e) {
		throw e.name === 'LostDataError' ? new LibraryError(`${what} is lost: too many of its articles are missing. Its owner can publish it again`) : e;
	}
	if(sha256(data).toString('hex') !== hash) throw new LibraryError(`${what} is damaged. Its owner can publish it again`);
	try { return zlib.gunzipSync(data, { maxOutputLength: LIMITS.maxCatalogueText }).toString('utf8'); } catch(e) {
		throw new LibraryError(`${what} cannot be read`);
	}
}
// The catalogue that a head names, as text.
const readCatalogue = (head, pools, opts) => readList(head.catalogue, head.hash, 'The list of this library', pools, opts);

// The library as it is now: what parseCatalogue returns, with `head`, and the files of all parts
// in `files`, too.
//   opts: see newest, and
//     known: an earlier result, which is returned if it is still current
//     only:  the categories that are needed, if not all of them; see readParts
// If a part is lost or damaged, it has a `problem`, and its files are missing.
async function fetchLibrary(link, pools, opts) {
	const { known } = opts || {};
	const head = await newest(link, pools, Object.assign({}, opts, known ? { from: known.head.revision } : {}));
	if(!head) throw new LibraryError('Nothing was found for this library. It may not be published yet, or be gone from this news server', true);
	let list = known;
	if(!known || !known.head.plain.equals(head.plain)) {
		list = parseCatalogue(await readCatalogue(head, pools, opts));
		if(!list) throw new LibraryError('The list of this library cannot be read');
		Object.assign(list, { head, title: list.title || oneLine(link.dn) || 'Library', own: list.files });
		// What has not changed does not have to be read again. The files in a part know their section.
		const same = p => [p.category, p.files, p.hash].join(), before = new Map((known ? known.parts : []).map(p => [same(p), p.read]));
		for(const p of list.parts) p.read = before.get(same(p));
		collect(list);
	}
	return readParts(list, pools, opts);
}
// Reads the parts of a list that are needed.
//   opts.only: of these categories only
//   opts.lean: forget those of all others
async function readParts(list, pools, opts) {
	const { only, lean } = opts || {}, needed = p => !only || only.includes(p.category);
	const missing = list.parts.filter(p => needed(p) && !p.read), forgotten = lean ? list.parts.filter(p => !needed(p) && p.read) : [];
	for(const p of forgotten) p.read = undefined;
	await forEachLimit(missing, 6, async p => {
		p.problem = '';
		let raw = null;
		try { raw = JSON.parse(await readList(p.link, p.hash, 'A part of the list of this library', pools, opts)); } catch(e) {
			if(!(e instanceof SyntaxError || e.code === 'DMID_LIBRARY')) throw e;
			p.problem = e.code ? e.message : '';
		}
		if(raw && typeof raw === 'object' && Array.isArray(raw.files)) p.read = readFiles(raw.files, p.category, p.files);
		else p.problem = p.problem || 'A part of the list of this library cannot be read';
	});
	if(missing.length || forgotten.length) collect(list);
	return list;
}
// Puts together what was read of a list so far.
function collect(list) {
	const seen = new Set(), all = [list.own, ...list.parts.map(p => p.read || [])], counts = Object.fromEntries(CATEGORIES.map(c => [c, 0]));
	list.files = all.length === 1 ? list.own : [].concat(...all).filter(f => !seen.has(f.id) && seen.add(f.id));
	for(const f of list.files) counts[f.category]++;
	for(const p of list.parts) if(!p.read) counts[p.category] += p.files;
	// What there is in each category, whether it was read already or not.
	list.sections = CATEGORIES.filter(c => counts[c]).map(c => {
		const parts = list.parts.filter(p => p.category === c);
		return { category: c, files: counts[c], read: parts.every(p => p.read || p.problem), problem: (parts.find(p => p.problem) || { problem: '' }).problem };
	});
}

// The folders of a library, as a Tree. top: `folders` of its list
function openFolders(top, pools, opts) {
	return new tree.Tree(top, async link => {
		try { return await readBytes(link, pools, opts); } catch(e) {
			throw e.name === 'LostDataError' ? new LibraryError('A part of the list of folders of this library is lost: too many of its articles are missing. Its owner can publish it again') : e;
		}
	}, opts);
}
// Uploads a page of the list of folders, see writeTree.
const postPage = async (data, conn) => uploadBytes(data, listLayout(data.length), conn);

// Uploads a list: { catalogue, hash }, for postHead.
async function postList(text, conn) {
	const data = zlib.gzipSync(text, { level: 9 });
	if(data.length > LIMITS.maxCatalogue) throw new LibraryError('The list of this library is too long: compressed, it may take up 8 MB');
	return { catalogue: await uploadBytes(data, listLayout(data.length), conn), hash: sha256(data).toString('hex') };
}

// Makes an uploaded catalogue the newest one of a library, as revision `revision` or
// the next one that is free. Returns the new head.
//   opts.first: if somebody else has posted this revision with another list, that is an error with `rival`, because
//     going past it would take out of the library what only that list knows
async function postHead(key, { catalogue, hash }, revision, conn, opts) {
	const link = linkOf(key), placer = new Placer(link, conn);
	// Someone else may have got in between: the same owner on another computer, or
	// someone who has the link and occupies Message-IDs. So see what readers find.
	const alone = async n => {
		if(!(opts || {}).first || (await headsOf(link, n, conn.read, conn.signal)).every(h => h.hash === hash)) return;
		throw Object.assign(new LibraryError('Another copy of the library file was published at the same moment. Publish again: then what it has put into the library stays there'), { rival: true });
	};
	let last = revision - 1;
	for(let next = STEPS.slice(); next.length;) {
		// Only where readers look from the last one that they know.
		const n = last + next.shift();
		if(n >= MAX_REVISIONS) break;
		const plain = makeHead(key, n, catalogue, Buffer.from(hash, 'hex'));
		try { await placer.copies('h', n, plain, COPIES, new Set()); } catch(e) {
			if(!e.refused) throw e;
			await alone(n);
			continue;
		}
		await alone(n);
		const found = await newest(link, conn.read, { from: n, strict: true, signal: conn.signal });
		if(found && found.plain.equals(plain)) return found;
		if(found) await alone(found.revision); // it may have gone on already
		if(found && found.revision >= n) {
			last = found.revision;
			next = STEPS.slice();
		}
	}
	if(last + 1 >= MAX_REVISIONS) throw new LibraryError(`A library can be changed ${MAX_REVISIONS - 1} times, and that is used up`);
	throw new LibraryError('The new list could not be posted: its Message-IDs are in use already');
}

// Both of them.
const postCatalogue = async (key, text, revision, conn) => postHead(key, await postList(text, conn), revision, conn);

const isJpeg = data => data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

module.exports = {
	LibraryError, MAX_REVISIONS, COPIES, COVER_LAYOUT, createKey, linkOf, makeHead, openHead, newest, copiesOf, headsOf, restoreHead, wayTo, keepWay,
	CATEGORIES, NAMES, usualCategory, clean, oneLine, isDate, isPlace, isNumber, parseCatalogue, formatCatalogue, splitFiles, readBytes, readCatalogue, fetchLibrary, readParts, openFolders, postPage, postList, postHead, postCatalogue, isJpeg
};
