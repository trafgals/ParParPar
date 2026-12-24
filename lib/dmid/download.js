"use strict";

// Saving the whole file that a link leads to, in a way that can go on after a
// stop or an outage.

const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { Reader } = require('./reader');
const { Sealer } = require('./seal');
const { settle } = require('./files');

class DownloadError extends Error {
	constructor(message) {
		super(message);
		this.name = 'DownloadError';
	}
}

// What is there so far. The name is tied to the link, so that one download
// never goes on with the data of another.
const partFile = (link, out) => `${out}.${new Sealer(link).address('part', 0, 0).slice(0, 8)}.part`;

// Fails early if the disk is too small. Some file systems do not say.
async function checkSpace(dir, needed) {
	const s = await fs.promises.statfs(dir).catch(() => null);
	if(!s || !s.blocks || s.bavail * s.bsize >= needed) return;
	const gb = n => (n / 1e9).toFixed(1) + ' GB';
	throw new DownloadError(`Not enough space in ${dir}: this needs ${gb(needed)}, and ${gb(s.bavail * s.bsize)} are free`);
}

// Saves the file as `out`, which must not exist yet. If it is stopped, what is
// there stays, and the next try goes on from there.
//   opts: signal, log, priority (see Reader.stream), onprogress({ at, size, stats })
// Returns { stats, resumed }: see Reader, and how much was there already.
async function download(link, pools, out, opts) {
	const { signal, log = () => {}, priority, onprogress = () => {}, retryDelay = 2000 } = opts || {};
	const taken = () => new DownloadError(`${out} already exists`);
	if(fs.existsSync(out)) throw taken();
	const part = partFile(link, out), reader = new Reader(link, pools, { log }), { stats } = reader;
	const fd = await fs.promises.open(part, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o666);
	let resumed;
	try {
		let at = resumed = Math.floor(Math.min((await fd.stat()).size, link.xl) / link.cs) * link.cs;
		await fd.truncate(at); // first, because that makes room
		await checkSpace(path.dirname(path.resolve(out)), link.xl - at);
		if(at) log(`Continuing at ${(at / link.xl * 100).toFixed(1)}%`);
		onprogress({ at, size: link.xl, stats });
		for(let tries = 0; at < link.xl;) {
			try {
				for await(const data of reader.stream(at, link.xl - 1, { signal, priority })) {
					let done = 0;
					while(done < data.length) done += (await fd.write(data, done, data.length - done, at + done)).bytesWritten;
					at += data.length;
					tries = 0;
					onprogress({ at, size: link.xl, stats });
					if(signal && signal.aborted) throw signal.reason;
				}
			} catch(e) {
				if(signal && signal.aborted) throw signal.reason;
				// Ride out network outages of up to about 20 minutes, but not
				// one that was there from the start: that is a wrong setting.
				if(!['network', 'limit'].includes(e.kind) || !stats.fetched || ++tries > 40) throw e;
				log(`${e.message}. Trying again`);
				await sleep(Math.min(retryDelay * 15, retryDelay * tries), undefined, { signal }).catch(() => { throw signal.reason; });
			}
		}
		await fd.sync();
	} finally {
		await fd.close();
	}
	try { await settle(part, out); } catch(e) { throw e.code === 'EEXIST' ? taken() : e; }
	return { stats, resumed };
}

module.exports = { download, partFile, checkSpace, DownloadError };
