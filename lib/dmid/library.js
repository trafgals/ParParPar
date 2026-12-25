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

const { LIMITS } = links;
const MAX_REVISIONS = 4096;
const MAX_HEAD = 4096;
const COPIES = 3;
const POINT_BYTES = 65;
// How far ahead a reader looks for a newer revision: at the next few, and in
// larger and larger steps.
const STEPS = numbered.steps(2048);
const COVER_LAYOUT = { cs: 128000, gs: 8, gp: 2 };
const LIST_LAYOUT = { cs: 128000, gs: 8, gp: 4 };
// What comes before the 65 bytes of a P-256 public key in the usual format (SPKI).
const SPKI = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

class LibraryError extends Error {
	constructor(message) {
		super(message);
		this.name = 'LibraryError';
		this.code = 'DMID_LIBRARY';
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
	if(isDate(f.date)) out.date = f.date;
	if(isPlace(f.place)) out.place = f.place;
	const r = f.release;
	if(r && typeof r === 'object' && typeof r.for === 'string' && /^[a-z0-9-]{1,40}$/.test(r.for) && typeof r.version === 'string' && /^\d{1,6}(\.\d{1,6}){0,3}$/.test(r.version) && /^[0-9a-f]{64}$/.test(r.sha256))
		out.release = { for: r.for, version: r.version, sha256: r.sha256 };
	return out;
}

// Reads a catalogue. It is untrusted input, like a link: what does not make sense
// is left out. Returns null if it is not a catalogue at all.
function parseCatalogue(text) {
	let raw;
	try { raw = JSON.parse(text); } catch(e) { return null; }
	if(!raw || typeof raw !== 'object' || !Array.isArray(raw.files)) return null;
	const link = s => { try { return links.parse(s); } catch(e) { return null; } };
	const title = (s, other) => (typeof s === 'string' && oneLine(s).slice(0, LIMITS.maxTitle)) || other;
	const cover = s => {
		const l = typeof s === 'string' ? link(s) : null;
		return l && l.xl <= LIMITS.maxCover ? l : null;
	};
	const files = [], seen = new Set();
	for(const f of raw.files) {
		if(files.length === LIMITS.maxFiles) break;
		const l = f && typeof f === 'object' && typeof f.link === 'string' ? link(f.link) : null;
		if(!l) continue;
		const id = links.id(l);
		if(seen.has(id)) continue;
		seen.add(id);
		files.push(Object.assign({
			id, link: l, title: title(f.title, links.safeName(l)), cover: cover(f.cover), details: checkedDetails(f.details),
			duration: Number.isSafeInteger(f.duration) && f.duration > 0 && f.duration <= 1e8 ? f.duration : 0
		}, extras(f)));
	}
	return {
		title: title(raw.title, ''), updated: Number.isSafeInteger(raw.updated) && raw.updated > 0 && raw.updated < 1e11 ? raw.updated : 0,
		cover: cover(raw.cover), details: checkedDetails(raw.details), files
	};
}

function formatCatalogue(c) {
	const some = d => d.length ? d : undefined;
	const text = JSON.stringify({
		title: c.title, updated: c.updated, cover: c.cover ? links.format(c.cover) : undefined, details: some(c.details),
		files: c.files.map(f => Object.assign({ title: f.title, link: links.format(f.link), cover: f.cover ? links.format(f.cover) : undefined, details: some(f.details), duration: f.duration || undefined }, extras(f)))
	});
	if(Buffer.byteLength(text) > LIMITS.maxCatalogueText) throw new LibraryError('The titles and details of this library are too long: together they may take up 16 MB');
	return text;
}

// Reads all of a small upload. opts: priority, signal, log
async function readBytes(link, pools, opts) {
	const how = Object.assign({ priority: 0 }, opts);
	const reader = new Reader(link, pools, { log: how.log });
	return Buffer.concat(await Promise.all(range(0, reader.layout.chunks).map(i => reader.chunk(i, how))));
}

// The catalogue that a head names, as text. Rejects if it cannot be had.
async function readCatalogue(head, pools, opts) {
	let data;
	try { data = await readBytes(head.catalogue, pools, opts); } catch(e) {
		throw e.name === 'LostDataError' ? new LibraryError('The list of this library is lost: too many of its articles are missing. Its owner can publish it again') : e;
	}
	if(sha256(data).toString('hex') !== head.hash) throw new LibraryError('The list of this library is damaged. Its owner can publish it again');
	try { return zlib.gunzipSync(data, { maxOutputLength: LIMITS.maxCatalogueText }).toString('utf8'); } catch(e) {
		throw new LibraryError('The list of this library cannot be read');
	}
}

// The library as it is now: what parseCatalogue returns, with `head`.
//   opts: see newest, and known, an earlier result, which is returned if it is still current
async function fetchLibrary(link, pools, opts) {
	const { known } = opts || {};
	const head = await newest(link, pools, Object.assign({}, opts, known ? { from: known.head.revision } : {}));
	if(!head) throw new LibraryError('Nothing was found for this library. It may not be published yet, or be gone from this news server');
	if(known && known.head.plain.equals(head.plain)) return known;
	const list = parseCatalogue(await readCatalogue(head, pools, opts));
	if(!list) throw new LibraryError('The list of this library cannot be read');
	return Object.assign(list, { head, title: list.title || oneLine(link.dn) || 'Library' });
}

// Uploads a catalogue: { catalogue, hash }, for postHead.
async function postList(text, conn) {
	const data = zlib.gzipSync(text, { level: 9 });
	if(data.length > LIMITS.maxCatalogue) throw new LibraryError('The list of this library is too long: compressed, it may take up 8 MB');
	return { catalogue: await uploadBytes(data, LIST_LAYOUT, conn), hash: sha256(data).toString('hex') };
}

// Makes an uploaded catalogue the newest one of a library, as revision `revision` or
// the next one that is free. Returns the new head.
async function postHead(key, { catalogue, hash }, revision, conn) {
	const link = linkOf(key), placer = new Placer(link, conn);
	// Someone else may have got in between: the same owner on another computer, or
	// someone who has the link and occupies Message-IDs. So see what readers find.
	let last = revision - 1;
	for(let next = STEPS.slice(); next.length;) {
		// Only where readers look from the last one that they know.
		const n = last + next.shift();
		if(n >= MAX_REVISIONS) break;
		const plain = makeHead(key, n, catalogue, Buffer.from(hash, 'hex'));
		try { await placer.copies('h', n, plain, COPIES, new Set()); } catch(e) {
			if(!e.refused) throw e;
			continue;
		}
		const found = await newest(link, conn.read, { from: n, strict: true, signal: conn.signal });
		if(found && found.plain.equals(plain)) return found;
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
	LibraryError, MAX_REVISIONS, COPIES, COVER_LAYOUT, createKey, linkOf, makeHead, openHead, newest, copiesOf, restoreHead, wayTo, keepWay,
	clean, oneLine, isDate, isPlace, isNumber, parseCatalogue, formatCatalogue, readBytes, readCatalogue, fetchLibrary, postList, postHead, postCatalogue, isJpeg
};
