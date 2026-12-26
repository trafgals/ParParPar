"use strict";

// New versions of these programs, from a library of the person who makes them.
// docs/dmid/PROTOCOL.md section 11. The library's signed list has the SHA-256 of
// every file, so nothing that somebody else has posted is ever installed.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const links = require('./link');
const library = require('./library');
const { download } = require('./download');

class UpdateError extends Error {
	constructor(message) {
		super(message);
		this.name = 'UpdateError';
	}
}

const VERSION = /^\d{1,6}(\.\d{1,6}){0,3}$/;
// The names of our packages say what they are for: DMID-1.2.0-win-x64.exe, dmid-2.2.apk …
const PACKAGES = [[/-(win-(?:x64|arm64))\.exe$/i], [/-(mac-(?:x64|arm64))\.dmg$/i], [/-(linux-(?:x64|arm64))\.AppImage$/i], [/\.apk$/i, 'android'], [/\.wgt$/i, 'tv']];

// { for, version } of a package, from its name. Each can be missing.
function inspect(file) {
	const name = path.basename(file), out = {};
	for(const [re, what] of PACKAGES) {
		const m = re.exec(name);
		if(m) out.for = what || m[1].toLowerCase();
	}
	const v = /-(\d+(?:\.\d+){1,3})(?=[-.][a-z])/i.exec(name);
	if(v && VERSION.test(v[1])) out.version = v[1];
	return out;
}

// Less than 0 if a is older than b.
function compare(a, b) {
	const x = a.split('.').map(Number), y = b.split('.').map(Number);
	for(let i = 0; i < Math.max(x.length, y.length); i++) if((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
	return 0;
}

// Looks for a later version. link: of the library; what: { for, version } of this program.
// Resolves to { version, sha256, link, title, details }, or null if there is none.
async function find(link, pools, what, opts) {
	const list = await library.fetchLibrary(link, pools, opts);
	let best = null;
	for(const { release, ...file } of list.files)
		if(release && release.for === what.for && compare(release.version, best ? best.version : what.version) > 0) best = Object.assign(file, release);
	// "There is none" would be a guess if a part of the list is missing.
	const lost = list.sections.find(s => s.problem);
	if(!best && lost) throw new UpdateError(lost.problem);
	return best && { version: best.version, sha256: best.sha256, link: best.link, title: best.title, details: best.details };
}

const hashOf = async file => {
	const hash = crypto.createHash('sha256');
	for await(const data of fs.createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(data);
	return hash.digest('hex');
};

// Downloads what `find` has found into a folder, and resolves to the name of the file once
// it has proved to be the right one. opts: see download
async function get(update, pools, dir, opts) {
	const name = links.safeName(update.link), out = path.join(dir, name);
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	if(fs.existsSync(out)) {
		if(await hashOf(out) === update.sha256) return out;
		await fs.promises.rm(out);
	}
	await download(update.link, pools, out, opts);
	if(await hashOf(out) === update.sha256) return out;
	await fs.promises.rm(out, { force: true });
	throw new UpdateError('The new version is not the file that its maker has signed, so it was deleted');
}

module.exports = { inspect, compare, find, get, hashOf, UpdateError, VERSION };
