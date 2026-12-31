"use strict";

// A volume is what a drive shows: folders and files. Both ways to mount one
// (nfs.js, windows.js) need the following of it, all of which may return a promise:
//
//   root()                     the topmost folder
//   byId(id)                   the node with that id, or null if it is gone
//   parent(node)               the folder that it is in; of the root, the root itself
//   find(node, name, opts)     what has that name in a folder, or null
//                              opts.anyCase: capital letters make no difference
//   list(node, from, count, opts)  { entries: [{ name, node, next }], end, version }: up to `count` of
//                              what is in a folder. from: 0, or `next` of the entry to go on after
//                              version: a number that changes with what is in a folder (BigInt).
//                              opts.version: that of the part before. A folder that somebody has begun to
//                              read goes on as it was then, or nothing would be right about `from`
//   read(node, offset, length, opts)  the bytes of a file, never beyond its end
//   totals()                   { bytes, files }
//   name                       of the drive
//
// If something can be written there (only the owner of a library can do that, see intake.js), also:
//
//   writable()                 whether that is so now. Without the following, it never is
//   create(node, name, opts)   a file or folder in a folder. Resolves to its node
//                              opts.folder; opts.writer: like beginWriting(); opts.verifier: a Buffer. If there is a
//                              file that was made with the same one, that is meant (NFS asks twice at times)
//   beginWriting(node), endWriting(node)  between these, a program has a file open. Once all are done, it is
//                              finished. A file that nobody has opened is finished when it has not changed for a while
//   write(node, offset, data, opts)  offset null: at the end. opts.patience: wait no longer than this for room, ms
//   resize(node, size)
//   setTime(node, time)
//   sync(node)                 puts what was written on the disk
//   canRemove(node), removeNode(node)
//   rename(node, folder, name, opts)  opts.replace: whether a file with that name may be replaced
//   Those that change a node resolve to it as it is then.
//
// A node is { id, number, folder, size, time }, and at times { changed, writable }:
//   id      Buffer of up to 40 bytes. The same thing keeps its id for as long as the drive is there.
//   number  a BigInt that is most likely different for each node
//   time    when it was changed, in milliseconds since 1970
//   changed the same for whatever else was changed about it: of a folder, that something came or went
//   writable  a folder that something can be put into, or a file that can be written to, renamed or deleted
//
// Errors: code 'DMID_GONE' if the node is not there any more, 'DMID_AGAIN' if a folder has changed so often
// since somebody began to read it that they have to begin again. All others mean that something could not
// be read. That is never a reason to say that a file does not exist. What is not done has one of the codes in NO.

const crypto = require('crypto');

class DriveError extends Error {
	constructor(message, code) {
		super(message);
		this.name = 'DriveError';
		this.code = code || 'DMID_DRIVE';
	}
}

const NO = {
	readOnly: 'DMID_READONLY', exists: 'DMID_EXISTS', full: 'DMID_FULL', notEmpty: 'DMID_NOTEMPTY', name: 'DMID_NAME', gone: 'DMID_GONE',
	busy: 'DMID_BUSY',        // it is being uploaded, or another program has it open
	otherDisk: 'DMID_DISK',   // it has to be copied there
	later: 'DMID_LATER'       // there is no room yet, but there will be: ask again
};
const isNo = e => Object.values(NO).includes(e.code);

const hash = (...parts) => {
	const h = crypto.createHash('sha256');
	for(const p of parts) h.update(p).update('\0');
	return h.digest().subarray(0, 16);
};
const numberOf = id => crypto.createHash('sha256').update(id).digest().readBigUInt64BE() >> 1n;

// A volume in memory, for tests. tree: { name: tree or Buffer or { size, read(offset, length) } }
class MemoryVolume {
	constructor(name, tree, time) {
		this.name = name;
		this.nodes = new Map();
		this.time = time === undefined ? Date.UTC(2026, 0, 2, 3, 4, 5) : time;
		this.bytes = this.files = 0;
		this.top = this._add(tree, null, '');
	}
	_add(what, parent, name) {
		const plain = Buffer.isBuffer(what), file = plain || typeof what.read === 'function';
		const id = crypto.createHash('sha256').update(parent ? parent.id : '').update(name).digest().subarray(0, 16);
		const node = {
			id, number: numberOf(id), folder: !file, size: plain ? what.length : file ? what.size : 0, time: this.time, parent,
			read: plain ? (o, n) => what.subarray(o, o + n) : file ? (o, n) => what.read(o, n) : null
		};
		this.nodes.set(id.toString('hex'), node);
		if(file) {
			this.files++;
			this.bytes += node.size;
		} else node.entries = Object.keys(what).map((n, i) => ({ name: n, node: this._add(what[n], node, n), next: i + 1 }));
		return node;
	}
	root() { return this.top; }
	byId(id) { return this.nodes.get(id.toString('hex')) || null; }
	parent(node) { return node.parent || node; }
	find(node, name, opts) {
		const same = opts && opts.anyCase ? n => n.toUpperCase() === name.toUpperCase() : n => n === name;
		const e = node.entries.find(e => same(e.name));
		return e ? e.node : null;
	}
	list(node, from, count) {
		return { entries: node.entries.slice(from, from + count), end: from + count >= node.entries.length, version: 1n };
	}
	read(node, offset, length) { return node.read(offset, length); }
	totals() { return { bytes: this.bytes, files: this.files }; }
}

module.exports = { DriveError, MemoryVolume, NO, isNo, hash, numberOf };
