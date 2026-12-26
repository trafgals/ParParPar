"use strict";

// Files that are there as a whole or not at all, even if the power goes out.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Gives a finished file its real name. If something else has that name by now,
// it throws an error with the code EEXIST, and both stay as they are.
async function settle(temp, file) {
	const { link, open, rename, rm } = fs.promises;
	try {
		await link(temp, file);
	} catch(e) {
		if(e.code === 'EEXIST') throw e;
		// Most memory cards and some network drives cannot give a file a second
		// name. There an empty file takes the name, and is then replaced.
		await (await open(file, 'wx')).close();
		try { await rename(temp, file); } catch(f) {
			await rm(file, { force: true });
			throw f;
		}
		return;
	}
	// If the first name stays, for example because a virus scanner looks at the file
	// just now, that is no reason to say that something went wrong.
	await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}

// Writes a new file that only its owner can read. Throws EEXIST if there is one.
async function writeNew(file, text) {
	const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.new`;
	try {
		const fd = await fs.promises.open(temp, 'wx', 0o600);
		try {
			await fd.writeFile(text);
			await fd.sync();
		} finally { await fd.close(); }
		await settle(temp, file);
	} catch(e) {
		await fs.promises.rm(temp, { force: true }).catch(() => {});
		throw e;
	}
}

// Replaces a file that only its owner can read, or makes it. After a power cut there is
// either the old one or the new one.
async function replace(file, text) {
	const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.new`;
	try {
		const fd = await fs.promises.open(temp, 'wx', 0o600);
		try {
			await fd.writeFile(text);
			await fd.sync();
		} finally { await fd.close(); }
		for(let ms = 20; ; ms *= 2) try {
			await fs.promises.rename(temp, file);
			break;
		} catch(e) {
			// There a virus scanner or a search index often holds a file for a moment.
			if(process.platform !== 'win32' || ms > 1000 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
			await new Promise(resolve => setTimeout(resolve, ms));
		}
	} catch(e) {
		await fs.promises.rm(temp, { force: true }).catch(() => {});
		throw e;
	}
}

// Fails early if the disk is too small. Some file systems do not say.
async function checkSpace(dir, needed, what = 'this') {
	const s = await fs.promises.statfs(dir).catch(() => null);
	if(!s || !s.blocks || s.bavail * s.bsize >= needed) return;
	const gb = n => (n / 1e9).toFixed(1) + ' GB';
	throw new Error(`Not enough space in ${path.resolve(dir)}: ${what} needs ${gb(needed)}, and ${gb(s.bavail * s.bsize)} are free`);
}

module.exports = { settle, writeNew, replace, checkSpace };
