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

const { LIMITS } = links;
const MAX_REVISIONS = 4096;
const MAX_HEAD = 4096;
const COPIES = 3;
const POINT_BYTES = 65;
// How far ahead a reader looks for a newer revision: at the next few, and in
// larger and larger steps.
const NEAR = [1, 2, 3, 4, 5, 6, 7, 8], FAR = [16, 32, 64, 128, 256, 512, 1024, 2048];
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

// Finds the newest head, or null if there is none. Rejects if a server problem
// makes that uncertain: only if nothing was found, unless `strict` is set, which
// also asks every server.
//   opts: from (a revision that is known to exist), strict, signal
async function newest(link, pools, opts) {
	const { from = 0, strict, signal } = opts || {};
	const sealer = new Sealer(link);
	let best = null, error = null;
	const ask = async (revisions, attempts) => {
		let found = false;
		for(const pool of pools) {
			await Promise.all(revisions.flatMap(r => attempts.map(async attempt => {
				try {
					const body = await pool.body(sealer.messageId('h', r, attempt), { priority: 0, signal });
					const plain = body && article.open(sealer, 'h', r, body), head = plain && openHead(link, r, plain);
					if(!head || (best && best.revision >= r)) return;
					best = head;
					found = true;
				} catch(e) { error = e; }
			})));
			if(signal && signal.aborted) throw signal.reason;
			if(found && !strict) break;
		}
		return found;
	};
	// Each round at least halves the way to the newest.
	for(let at = from - 1; ; at = best.revision) {
		const ahead = steps => steps.map(n => at + n).filter(n => n < MAX_REVISIONS);
		if(await ask(ahead([...NEAR, ...FAR]), [0])) continue;
		// The first copy of the next one may be gone.
		if(!await ask(ahead([...(strict ? NEAR : NEAR.slice(0, 4)), ...FAR]), range(1, MAX_ATTEMPTS))) break;
	}
	if(!best && from) return newest(link, pools, Object.assign({}, opts, { from: 0 }));
	if(error && (strict || !best)) throw error;
	return best;
}

// Which attempts hold a copy of this head, on any server.
async function copiesOf(link, head, pools, signal) {
	const sealer = new Sealer(link), have = new Set();
	for(const pool of pools) await Promise.all(range(0, MAX_ATTEMPTS).map(async a => {
		const body = await pool.body(sealer.messageId('h', head.revision, a), { priority: 0, signal });
		const plain = body && article.open(sealer, 'h', head.revision, body);
		if(plain && plain.equals(head.plain)) have.add(a);
	}));
	return have;
}

// Adds copies of the current head where some have gone missing. Anyone who has
// the link can do that. Returns the number posted.
async function restoreHead(link, head, conn) {
	return new Placer(link, conn).copies('h', head.revision, head.plain, COPIES, await copiesOf(link, head, conn.read, conn.signal));
}

// The revisions over which `newest` gets to revision n, from nothing. Only with
// steps that it also asks for further copies of.
function wayTo(n) {
	const way = [], steps = [...NEAR.slice(0, 4), ...FAR].reverse();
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
				const body = await pool.body(sealer.messageId('h', r, a), { priority: 0, signal: conn.signal });
				const plain = body && article.open(sealer, 'h', r, body);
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

// Text to show: nothing that could change how other text on the screen reads.
const clean = s => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
const oneLine = s => clean(s).replace(/\s+/g, ' ');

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
		files.push({
			id, link: l, title: title(f.title, links.safeName(l)), cover: cover(f.cover), details: checkedDetails(f.details),
			duration: Number.isSafeInteger(f.duration) && f.duration > 0 && f.duration <= 1e8 ? f.duration : 0
		});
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
		files: c.files.map(f => ({ title: f.title, link: links.format(f.link), cover: f.cover ? links.format(f.cover) : undefined, details: some(f.details), duration: f.duration || undefined }))
	});
	if(Buffer.byteLength(text) > LIMITS.maxCatalogueText) throw new LibraryError('The titles and details of this library are too long: together they may take up 16 MB');
	return text;
}

// Reads all of a small upload. opts: priority, signal, log
async function readBytes(link, pools, opts) {
	const how = Object.assign({ priority: 0 }, opts);
	const reader = new Reader(link, pools, { cacheBytes: 1, log: how.log });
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
	return Object.assign(list, { head, title: list.title || link.dn || 'Library' });
}

// Posts a catalogue as the newest one, as revision `revision` or the next one
// that is free. Returns the new head.
async function postCatalogue(key, text, revision, conn) {
	const link = linkOf(key), data = zlib.gzipSync(text, { level: 9 });
	if(data.length > LIMITS.maxCatalogue) throw new LibraryError('The list of this library is too long: compressed, it may take up 8 MB');
	const catalogue = await uploadBytes(data, LIST_LAYOUT, conn);
	const placer = new Placer(link, conn);
	// Someone else may have got in between: the same owner on another computer, or
	// someone who has the link and occupies Message-IDs. So see what readers find.
	let last = revision - 1;
	for(let next = [...NEAR, ...FAR]; next.length;) {
		// Only where readers look from the last one that they know.
		const n = last + next.shift();
		if(n >= MAX_REVISIONS) break;
		const plain = makeHead(key, n, catalogue, sha256(data));
		try { await placer.copies('h', n, plain, COPIES, new Set()); } catch(e) {
			if(!e.refused) throw e;
			continue;
		}
		const found = await newest(link, conn.read, { from: n, strict: true, signal: conn.signal });
		if(found && found.plain.equals(plain)) return found;
		if(found && found.revision >= n) {
			last = found.revision;
			next = [...NEAR, ...FAR];
		}
	}
	if(last + 1 >= MAX_REVISIONS) throw new LibraryError(`A library can be changed ${MAX_REVISIONS - 1} times, and that is used up`);
	throw new LibraryError('The new list could not be posted: its Message-IDs are in use already');
}

const isJpeg = data => data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;

module.exports = {
	LibraryError, MAX_REVISIONS, COPIES, COVER_LAYOUT, createKey, linkOf, makeHead, openHead, newest, copiesOf, restoreHead, wayTo, keepWay,
	clean, oneLine, parseCatalogue, formatCatalogue, readBytes, readCatalogue, fetchLibrary, postCatalogue, isJpeg
};
