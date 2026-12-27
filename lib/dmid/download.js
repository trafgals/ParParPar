"use strict";

// Saving the whole file that a link leads to, in a way that can go on after a
// stop or an outage.

const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { Reader, LostDataError } = require('./reader');
const { Sealer } = require('./seal');
const { settle, checkSpace } = require('./files');
const { asker, countRows, survey } = require('./health');
const { Holes, fill } = require('./holes');

class DownloadError extends Error {
	constructor(message) {
		super(message);
		this.name = 'DownloadError';
	}
}

// What is there so far. The name is tied to the link, so that one download
// never goes on with the data of another.
const partFile = (link, out) => `${out}.${new Sealer(link).address('part', 0, 0).slice(0, 8)}.part`;
// Which chunks are missing in there, see holes.js.
const holesFile = part => part + '.holes';

// Removes what there is of an unfinished download.
async function dropDownload(link, out) {
	const part = partFile(link, out);
	await fs.promises.rm(part, { force: true });
	await fs.promises.rm(holesFile(part), { force: true });
}

// Saves the file as `out`, which must not exist yet. If it is stopped, what is
// there stays, and the next try goes on from there.
//   opts: signal, log, priority (see Reader.stream), and
//     onprogress({ step, at, size, stats }): at: how much has been read so far. step is
//       'get'. If some groups have lost too much to repair themselves, there is also
//       'check' for finding out whether the extra rows can help, and 'rescue' for using
//       them in the end, both with { done, total } as well
// Returns { stats, resumed }: see Reader, and how much was there already.
async function download(link, pools, out, opts) {
	const { signal, log = () => {}, priority, onprogress = () => {}, retryDelay = 2000 } = opts || {};
	const taken = () => new DownloadError(`${out} already exists`);
	if(fs.existsSync(out)) throw taken();
	const part = partFile(link, out), reader = new Reader(link, pools, { log }), { stats } = reader;
	const fd = await fs.promises.open(part, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o666);
	let resumed, holes = null;
	try {
		let at = Math.floor(Math.min((await fd.stat()).size, link.xl) / link.cs) * link.cs;
		await fd.truncate(at); // first, because that makes room
		holes = await Holes.open(holesFile(part), at / link.cs);
		if(holes.damaged) {
			log('The notes about what is missing are damaged. Starting again from the beginning');
			await fd.truncate(at = 0);
			await holes.close();
			await fs.promises.rm(holesFile(part), { force: true });
			holes = await Holes.open(holesFile(part), 0);
		}
		resumed = at;
		await checkSpace(path.dirname(path.resolve(out)), link.xl - at);
		if(at) log(`Continuing at ${(at / link.xl * 100).toFixed(1)}%`);
		const tell = (step, more) => onprogress(Object.assign({ step, at, size: link.xl, stats }, more));
		tell('get');

		const write = async (data, position) => {
			for(let done = 0; done < data.length;) done += (await fd.write(data, done, data.length - done, position + done)).bytesWritten;
		};
		const saved = {
			async read(chunk) {
				const data = Buffer.alloc(reader.layout.chunkLength(chunk));
				for(let done = 0; done < data.length;) {
					const { bytesRead } = await fd.read(data, done, data.length - done, chunk * link.cs + done);
					if(!bytesRead) throw new DownloadError(`${part} became shorter`);
					done += bytesRead;
				}
				return data;
			},
			async write(chunks) {
				for(const [chunk, data] of chunks) await write(data, chunk * link.cs);
				await fd.datasync();
			}
		};
		// Before anything is read for nothing: can the extra rows bring back everything
		// that is gone? They are only used in the end, because that takes most of the file.
		const lookAhead = async reason => {
			const rows = await countRows(link, pools, false, { signal, priority });
			// If there are gaps from before, what is missing may have been posted again since.
			if(!rows && !holes.size) throw reason;
			log(`${reason.message}. Checking whether the extra repair data can bring it back`);
			const { layout, lost } = await survey(link, pools, p => tell('check', { done: p.done, total: p.total }), null, { signal, priority, rows });
			if(lost.length) throw new DownloadError(`This upload has lost too much: ${lost.length} of ${layout.groups} groups cannot be repaired any more, not even with the extra repair data`);
			reader.layout = layout;
		};
		let reason = holes.size ? new DownloadError('Parts of this file are missing') : null, able = false;
		for(let tries = 0; at < link.xl || holes.size;) {
			try {
				if(reason && !able) {
					await lookAhead(reason);
					able = true;
				}
				if(at < link.xl) for await(const data of reader.stream(at, link.xl - 1, { signal, priority, fillLost: able })) {
					const chunk = at / link.cs;
					if(reader.lostChunks.has(chunk)) await holes.add(chunk);
					await write(data, at);
					at += data.length;
					tries = 0;
					tell('get');
					if(signal && signal.aborted) throw signal.reason;
				}
				if(holes.size) {
					const lost = await fill(reader, holes, saved, asker(link, pools, { signal, priority }), {
						signal, priority, onprogress: share => { tries = 0; tell('rescue', { done: Math.floor(share * 1000), total: 1000 }); }
					});
					if(lost.length) throw new DownloadError(`This upload has lost too much: ${lost.length} of ${reader.layout.chunks} parts of the file cannot be brought back`);
				}
			} catch(e) {
				if(signal && signal.aborted) throw signal.reason;
				if(e instanceof LostDataError && !reason) {
					reason = e;
					continue;
				}
				// Ride out network outages of up to about 20 minutes, but not
				// one that was there from the start: that is a wrong setting.
				if(!['network', 'limit'].includes(e.kind) || !stats.fetched || ++tries > 40) throw e;
				log(`${e.message}. Trying again`);
				await sleep(Math.min(retryDelay * 15, retryDelay * tries), undefined, { signal }).catch(() => { throw signal.reason; });
			}
		}
		await fd.sync();
	} finally {
		if(holes) await holes.close();
		await fd.close();
	}
	await fs.promises.rm(holesFile(part), { force: true });
	try { await settle(part, out); } catch(e) { throw e.code === 'EEXIST' ? taken() : e; }
	return { stats, resumed };
}

// Saves a file that shares its upload with others, see folders.js. These are small, so that this starts
// from the beginning if it was stopped.
//   piece: { at, size }: where it is in the upload
//   opts:  see download
async function downloadPiece(link, piece, pools, out, opts) {
	const { signal, log = () => {}, priority, onprogress = () => {}, retryDelay = 2000 } = opts || {}, { size } = piece;
	const taken = () => new DownloadError(`${out} already exists`);
	if(fs.existsSync(out)) throw taken();
	await checkSpace(path.dirname(path.resolve(out)), size);
	const part = partFile(link, out), reader = new Reader(link, pools, { log }), { stats } = reader, fd = await fs.promises.open(part, 'w', 0o666);
	try {
		for(let at = 0, tries = 0; at < size;) try {
			for await(const data of reader.stream(piece.at + at, piece.at + size - 1, { signal, priority })) {
				await fd.writeFile(data);
				at += data.length;
				tries = 0;
				onprogress({ step: 'get', at, size, stats });
				if(signal) signal.throwIfAborted();
			}
		} catch(e) {
			if(signal && signal.aborted) throw signal.reason;
			if(!['network', 'limit'].includes(e.kind) || !stats.fetched || ++tries > 40) throw e;
			log(`${e.message}. Trying again`);
			await sleep(Math.min(retryDelay * 15, retryDelay * tries), undefined, { signal }).catch(() => { throw signal.reason; });
		}
		await fd.sync();
	} finally { await fd.close(); }
	try { await settle(part, out); } catch(e) { throw e.code === 'EEXIST' ? taken() : e; }
	return { stats, resumed: 0 };
}

module.exports = { download, downloadPiece, partFile, dropDownload, DownloadError };
