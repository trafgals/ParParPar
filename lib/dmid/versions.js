"use strict";

// Smaller versions of a video, and a strip of still pictures, that belong to an
// upload. They are uploads of their own; a list of them is posted under the
// original's link. docs/dmid/PROTOCOL.md section 7.

const links = require('./link');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const article = require('./article');

const MAX_LISTS = 8;      // m:0 to m:7, the highest that exists counts
const COPIES = 3;         // nothing else protects a list, so post it several times
const MAX_LIST_BYTES = 256 * 1024;
const MAX_VERSIONS = 16;
const MAX_STILLS = 5000;

const whole = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

// Reads a list. Like a link it is untrusted input: what does not make sense is
// left out. Returns null if nothing is left.
function parseList(text) {
	let raw;
	try { raw = JSON.parse(text); } catch(e) { return null; }
	if(!raw || typeof raw !== 'object') return null;
	const link = s => { try { return links.parse(s); } catch(e) { return null; } };
	const picture = o => ({
		width: whole(o.width, 1, 100000) ? o.width : 0,
		height: whole(o.height, 1, 100000) ? o.height : 0,
		bitrate: whole(o.bitrate, 1, 1e12) ? o.bitrate : 0
	});

	const versions = [];
	for(const v of Array.isArray(raw.versions) ? raw.versions : []) {
		if(versions.length === MAX_VERSIONS) break;
		const l = v && typeof v === 'object' && link(v.link), p = l && picture(v);
		if(p && p.height && p.width && p.bitrate) versions.push(Object.assign(p, { link: l }));
	}
	versions.sort((a, b) => a.bitrate - b.bitrate);

	let stills = null;
	const s = raw.stills;
	if(s && typeof s === 'object' && Array.isArray(s.sizes) && s.sizes.length >= 1 && s.sizes.length <= MAX_STILLS) {
		const l = link(s.link), p = picture(s);
		const at = [0];
		for(const n of s.sizes) at.push(whole(n, 1, 1 << 20) ? at[at.length - 1] + n : NaN);
		if(l && p.width && p.height && whole(s.every, 1, 86400) && at[at.length - 1] === l.xl)
			stills = { link: l, every: s.every, width: p.width, height: p.height, at };
	}
	if(!versions.length && !stills) return null;
	const o = raw.original && typeof raw.original === 'object' ? raw.original : {};
	return { versions, stills, original: Object.assign(picture(o), { duration: whole(o.duration, 1, 1e8) ? o.duration : 0 }) };
}

function formatList(list) {
	const text = JSON.stringify({
		versions: list.versions.slice().sort((a, b) => a.bitrate - b.bitrate)
			.map(v => ({ width: v.width, height: v.height, bitrate: v.bitrate, link: links.format(v.link) })),
		stills: list.stills ? {
			every: list.stills.every, width: list.stills.width, height: list.stills.height,
			sizes: list.stills.at.slice(1).map((n, i) => n - list.stills.at[i]), link: links.format(list.stills.link)
		} : undefined,
		original: list.original
	});
	if(!parseList(text) || text.length > MAX_LIST_BYTES) throw new Error('This list of versions is not valid');
	return text;
}

// All good copies of lists: [{ index, attempt, text }]. Rejects if a server
// problem makes the answer uncertain, unless something was found and `strict`
// is not set. `signal` stops it.
async function findCopies(sealer, pools, wanted, strict, signal) {
	const found = [];
	let error = null;
	for(const pool of pools) {
		await Promise.all(wanted.map(async ({ index, attempt }) => {
			try {
				const body = await pool.body(sealer.messageId('m', index, attempt), { priority: 0, signal });
				const plain = body && article.open(sealer, 'm', index, body);
				if(plain && plain.length <= MAX_LIST_BYTES) found.push({ index, attempt, text: plain.toString('utf8') });
			} catch(e) { error = e; }
		}));
		if(signal && signal.aborted) throw signal.reason;
		if(found.length && !strict) return found;
	}
	if(error) throw error;
	return found;
}
const numbers = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
const every = (indexes, attempts) => indexes.flatMap(index => attempts.map(attempt => ({ index, attempt })));

// The current list of an upload (see parseList) with its `text` and the number
// of `copies` found of it, or null if it has none. With `all`, looks for every
// copy on every server, which finds the current list for certain. Without it,
// the first server that has one will do: any list is good enough to watch with,
// and a server that does not answer must not delay the start.
async function fetchList(link, pools, all, signal) {
	const sealer = new Sealer(link);
	// The first copies answer in one round trip. Look further only if they are gone.
	const rounds = all ? [numbers(0, MAX_ATTEMPTS)] : [[0], numbers(1, MAX_ATTEMPTS)];
	for(const attempts of rounds) {
		const found = await findCopies(sealer, pools, every(numbers(0, MAX_LISTS), attempts), all, signal);
		for(const c of found.sort((a, b) => b.index - a.index)) {
			const list = parseList(c.text);
			if(!list) continue;
			const copies = new Set(found.filter(o => o.index === c.index && o.text === c.text).map(o => o.attempt)).size;
			return Object.assign(list, { text: c.text, copies });
		}
	}
	return null;
}

// Makes `text` (from formatList) the current list of the placer's upload, or
// adds copies where some of it have gone missing. Returns the number posted.
async function postList(placer, text) {
	const plain = Buffer.from(text, 'utf8');
	const all = await findCopies(placer.sealer, placer.read, every(numbers(0, MAX_LISTS), numbers(0, MAX_ATTEMPTS)), true, placer.signal);
	const last = all.reduce((n, c) => Math.max(n, c.index), -1);
	const have = new Set(all.filter(c => c.index === last && c.text === text).map(c => c.attempt));
	const index = have.size ? last : last + 1;
	if(index >= MAX_LISTS) throw new Error(`The versions of an upload can only be changed ${MAX_LISTS - 1} times`);
	const items = [];
	for(let next = 0; have.size + items.length < COPIES && next < MAX_ATTEMPTS; next++) {
		if(have.has(next)) continue;
		let attempt;
		try { attempt = await placer.place('m', index, plain, next); } catch(e) {
			// Every Message-ID for it is used up. One copy is enough to work with.
			if(e.refused && have.size + items.length) break;
			throw e;
		}
		if(!have.has(attempt)) items.push({ type: 'm', index, attempt });
		next = attempt;
	}
	const lost = [];
	await placer.settle(items, () => plain, { onfailed: item => lost.push(item) });
	if(lost.length === items.length && items.length && !have.size) throw new Error('The server accepted the list of versions, but it never appeared');
	return items.length - lost.length;
}

const label = v => Math.min(v.width, v.height) + 'p';

// The version that `quality` names: "480p", "480", "smallest" or "original".
// Returns null for the original; throws if there is no such version.
function pick(list, quality) {
	if(quality === 'original') return null;
	const all = list ? list.versions : [];
	const v = quality === 'smallest' ? all[0] : all.find(o => label(o) === String(quality).replace(/p?$/, 'p'));
	if(v) return v;
	throw Object.assign(new Error(all.length ? `There is no "${quality}" version. There are: ${all.map(label).join(', ')} and original`
		: 'This upload has no smaller versions'), { code: 'DMID_QUALITY' });
}

module.exports = { label, pick, parseList, formatList, fetchList, postList, MAX_LISTS, COPIES, MAX_STILLS };
