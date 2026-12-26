"use strict";

// Smaller versions of a video, and a strip of still pictures, that belong to an
// upload. They are uploads of their own; a list of them is posted under the
// original's link. docs/dmid/PROTOCOL.md section 7.

const links = require('./link');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const article = require('./article');
const { oneLine } = require('./text');

const MAX_LISTS = 8;      // m:0 to m:7, the highest that exists counts
const COPIES = 3;         // nothing else protects a list, so post it several times
const MAX_LIST_BYTES = 256 * 1024;
const MAX_VERSIONS = 16;
const MAX_STILLS = 5000;
const MAX_SUBTITLES = 64;
const MAX_AUDIO = 16;     // sound tracks in one file

const label = v => Math.min(v.width, v.height) + 'p';
const whole = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,4}$/;

// Language and name of a sound track or of subtitles, each of which can be missing.
function spoken(o) {
	const out = { language: '', title: '' };
	if(typeof o.language === 'string' && LANGUAGE.test(o.language)) out.language = o.language;
	if(typeof o.title === 'string') out.title = oneLine(o.title).slice(0, 200);
	return out;
}
const sounds = list => Array.isArray(list) && list.length > 1 && list.length <= MAX_AUDIO && list.every(o => o && typeof o === 'object' && !Array.isArray(o)) ? list.map(spoken) : [];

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
		if(p && p.height && p.width && p.bitrate) versions.push(Object.assign(p, { link: l, audio: sounds(v.audio) }));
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
	const subtitles = [];
	for(const s of Array.isArray(raw.subtitles) ? raw.subtitles : []) {
		if(subtitles.length === MAX_SUBTITLES) break;
		const l = s && typeof s === 'object' && link(s.link);
		if(l && l.xl <= links.LIMITS.maxSubtitles) subtitles.push(Object.assign(spoken(s), { forced: s.forced === true, link: l }));
	}
	if(!versions.length && !stills && !subtitles.length) return null;
	const o = raw.original && typeof raw.original === 'object' ? raw.original : {};
	return { versions, stills, subtitles, original: Object.assign(picture(o), { duration: whole(o.duration, 1, 1e8) ? o.duration : 0, audio: sounds(o.audio) }) };
}

function formatList(list) {
	const said = s => ({ language: s.language || undefined, title: s.title || undefined });
	const audio = all => all && all.length > 1 ? all.map(said) : undefined;
	const text = JSON.stringify({
		versions: list.versions.slice().sort((a, b) => a.bitrate - b.bitrate)
			.map(v => ({ width: v.width, height: v.height, bitrate: v.bitrate, audio: audio(v.audio), link: links.format(v.link) })),
		stills: list.stills ? {
			every: list.stills.every, width: list.stills.width, height: list.stills.height,
			sizes: list.stills.at.slice(1).map((n, i) => n - list.stills.at[i]), link: links.format(list.stills.link)
		} : undefined,
		subtitles: list.subtitles && list.subtitles.length ? list.subtitles.map(s => Object.assign(said(s), { forced: s.forced || undefined, link: links.format(s.link) })) : undefined,
		original: list.original && Object.assign({}, list.original, { audio: audio(list.original.audio) })
	});
	if(!parseList(text) || Buffer.byteLength(text) > MAX_LIST_BYTES) throw new Error('This list of versions is not valid');
	return text;
}

// All good copies of lists: [{ index, attempt, text }]. Rejects if a server
// problem makes the answer uncertain, unless something was found and `strict`
// is not set. `signal` stops it. With `ask`, it first asks which of them there are: that
// goes for many at a time over one connection, but takes a round trip more.
async function findCopies(sealer, pools, wanted, { strict, ask, signal }) {
	const found = [];
	let error = null;
	for(const pool of pools) {
		await Promise.all(wanted.map(async ({ index, attempt }) => {
			try {
				if(ask && !await pool.stat(sealer.messageId('m', index, attempt), { priority: 0, signal })) return;
				const plain = await article.fetch(pool, sealer, 'm', index, attempt, { priority: 0, signal });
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
const newestFirst = (a, b) => b.index - a.index || a.attempt - b.attempt;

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
		const found = await findCopies(sealer, pools, every(numbers(0, MAX_LISTS), attempts), { strict: all, ask: all, signal });
		for(const c of found.sort(newestFirst)) {
			const list = parseList(c.text);
			if(!list) continue;
			const copies = new Set(found.filter(o => o.index === c.index && o.text === c.text).map(o => o.attempt)).size;
			return Object.assign(list, { text: c.text, copies });
		}
	}
	return null;
}

// Changes the list of the placer's upload. change(list) gets the current one, or
// null, and returns the text of the new one (from formatList). It is asked again if
// someone else posts a list in the meantime. If the new list is there already, adds
// the copies that have gone missing. Returns { text, posted }, the number of articles.
async function changeList(placer, change) {
	const all = every(numbers(0, MAX_LISTS), numbers(0, MAX_ATTEMPTS));
	for(let tried = -1, posted = 0;;) {
		// What cannot be read counts for nothing, or it could be in the way for ever.
		const found = (await findCopies(placer.sealer, placer.read, all, { strict: true, signal: placer.signal })).filter(c => parseList(c.text)).sort(newestFirst);
		const newest = found[0], text = change(newest ? parseList(newest.text) : null), plain = Buffer.from(text, 'utf8');
		const have = new Set(found.filter(c => c.index === newest.index && c.text === text).map(c => c.attempt));
		const index = Math.max(tried, newest ? newest.index : -1) + 1;
		// Readers look at the first copies first. They have to see this list there, not an
		// older one, or that of someone who was quicker.
		const seen = found.find(c => !c.attempt) || newest;
		if(have.size && (seen.text === text || (tried < 0 && index === MAX_LISTS))) return { text, posted: posted + await placer.copies('m', newest.index, plain, COPIES, have) };
		if(index >= MAX_LISTS) throw new Error(`The versions of an upload can only be changed ${MAX_LISTS - 1} times`);
		posted += await placer.copies('m', index, plain, COPIES, new Set());
		tried = index;
	}
}
// The same with a list that does not depend on the one before.
const postList = async (placer, text) => (await changeList(placer, () => text)).posted;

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

module.exports = { label, pick, parseList, formatList, fetchList, changeList, postList, MAX_LISTS, COPIES, MAX_STILLS, MAX_VERSIONS, MAX_SUBTITLES, MAX_AUDIO, LANGUAGE };
