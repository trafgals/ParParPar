"use strict";

// An NFS server, version 3 (RFC 1813), for this computer only. macOS can mount that by itself, without
// a driver and without an administrator. Whether something can be written depends on the volume.
//
// What it serves is a volume, as described in volume.js.

const net = require('net');
const os = require('os');
const crypto = require('crypto');
const { NO, isNo } = require('./volume');

const PROGRAMS = { nfs: 100003, mount: 100005 };
const OK = 0, PERM = 1, NOENT = 2, IO = 5, ACCES = 13, EXIST = 17, XDEV = 18, NOTDIR = 20, ISDIR = 21, INVAL = 22, NOSPC = 28, ROFS = 30, NOTEMPTY = 66, STALE = 70, BADHANDLE = 10001, BADCOOKIE = 10003, NOTSUPP = 10004, TOOSMALL = 10005, JUKEBOX = 10008;
const MAX_CALL = 1 << 17;      // of what a client sends: it has nothing long to say if nothing can be written
const MAX_READ = 1 << 20, MAX_WRITE = 1 << 20;
const FREE = 2 ** 44;          // room that is said to be there. A library has no limit, and what is written waits until there is some
const PATIENCE = 5000;         // so long somebody who writes waits for room before being told to ask again, ms
const FAVOURITE_READ = 1 << 18; // a client reads and caches in pieces of this size
const SECRET = 16;

class Damaged extends Error {}

class Input {
	constructor(data) { this.data = data; this.at = 0; }
	_take(n) {
		if(this.at + n > this.data.length) throw new Damaged('A request ends too early');
		const from = this.at;
		this.at += n;
		return from;
	}
	u32() { return this.data.readUInt32BE(this._take(4)); }
	u64() { return this.data.readBigUInt64BE(this._take(8)); }
	bytes(most) {
		const n = this.u32();
		if(n > most) throw new Damaged('A request has too long a field');
		const from = this._take(n);
		this._take((4 - n % 4) % 4);
		return this.data.subarray(from, from + n);
	}
}

class Output {
	constructor(size) { this.data = Buffer.allocUnsafe(size || 512); this.at = 0; }
	_room(n) {
		const from = this.at;
		this.at += n;
		if(this.at > this.data.length) {
			const more = Buffer.allocUnsafe(Math.max(this.at, this.data.length * 2));
			this.data.copy(more, 0, 0, from);
			this.data = more;
		}
		return from;
	}
	u32(n) { const at = this._room(4); this.data.writeUInt32BE(n >>> 0, at); return this; }
	u64(n) { const at = this._room(8); this.data.writeBigUInt64BE(BigInt.asUintN(64, BigInt(n)), at); return this; }
	bytes(b) {
		this.u32(b.length);
		const at = this._room(b.length + (4 - b.length % 4) % 4);
		b.copy(this.data, at);
		this.data.fill(0, at + b.length, this.at);
		return this;
	}
	get length() { return this.at; }
	done() { return this.data.subarray(0, this.at); }
}

class NfsServer {
	// opts: log(text)
	constructor(volume, opts) {
		this.volume = volume;
		this.log = (opts || {}).log || (() => {});
		// The way in, and a part of every handle. Other people on this computer can connect
		// to the port too, but nothing answers them without it.
		this.secret = crypto.randomBytes(SECRET);
		this.path = '/' + crypto.randomBytes(16).toString('hex'); // and the port, see listen
		this.open = true; // to be mounted, see close()
		this.boot = crypto.randomBytes(8).readBigUInt64BE(); // tells a client whether what it has written may have been lost
		const user = os.userInfo();
		this.uid = Math.max(0, user.uid);
		this.gid = Math.max(0, user.gid);
		this.fsid = crypto.randomBytes(8).readBigUInt64BE();
		this.sockets = new Set();
		this.server = net.createServer(socket => this._connected(socket));
	}

	// Resolves to the port
	listen() {
		return new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(0, '127.0.0.1', () => {
				this.port = this.server.address().port;
				this.path += '-' + this.port; // so that posix.js can see whether a drive is a leftover
				resolve(this.port);
			});
		});
	}
	// Once the volume is mounted, nobody else has to be able to do that. The path can be seen
	// by everybody on this computer then: `mount` shows it.
	lock() { this.open = false; }
	close() {
		for(const s of this.sockets) s.destroy();
		return new Promise(resolve => this.server.close(resolve));
	}

	_connected(socket) {
		this.sockets.add(socket);
		const ctl = new AbortController();
		socket.setNoDelay(true);
		socket.on('error', () => {});
		socket.on('close', () => {
			this.sockets.delete(socket);
			ctl.abort();
		});
		let kept = [], size = 0, parts = [], partSize = 0, need = 4;
		socket.on('data', data => {
			kept.push(data);
			size += data.length;
			if(size < need) return;
			let all = kept.length === 1 ? kept[0] : Buffer.concat(kept), at = 0;
			for(;;) {
				if(all.length - at < 4) { need = 4; break; }
				// A call comes in one or more fragments; the highest bit marks the last.
				const head = all.readUInt32BE(at), length = head & 0x7fffffff;
				// Pieces with nothing in them could go on for ever.
				if(partSize + length > (this._writable() ? MAX_CALL + MAX_WRITE : MAX_CALL) || head === 0) return socket.destroy();
				if(all.length - at < 4 + length) { need = 4 + length; break; }
				parts.push(all.subarray(at + 4, at + 4 + length));
				partSize += length;
				at += 4 + length;
				if(head & 0x80000000) {
					const call = Buffer.concat(parts);
					parts = [];
					partSize = 0;
					this._call(call, ctl.signal).then(reply => {
						if(!reply || socket.destroyed) return;
						const mark = Buffer.allocUnsafe(4);
						mark.writeUInt32BE((0x80000000 | reply.length) >>> 0);
						socket.cork();
						socket.write(mark);
						socket.write(reply);
						socket.uncork();
					}, e => {
						if(!(e instanceof Damaged)) this.log(`Drive: ${e.stack || e}`);
						socket.destroy();
					});
				}
			}
			all = all.subarray(at);
			kept = all.length ? [all] : [];
			size = all.length;
		});
	}

	async _call(data, signal) {
		const input = new Input(data), xid = input.u32();
		if(input.u32() !== 0) throw new Damaged('Not a call');
		const version = input.u32(), program = input.u32(), programVersion = input.u32(), procedure = input.u32();
		for(let i = 0; i < 2; i++) { // who asks, and a checksum: not used
			input.u32();
			input.bytes(400);
		}
		const out = new Output(program === PROGRAMS.nfs && procedure === 6 ? 256 : 512);
		out.u32(xid).u32(1);
		if(version !== 2) return out.u32(1).u32(0).u32(2).u32(2).done(); // denied: only RPC version 2
		out.u32(0).u32(0).u32(0); // accepted, no checksum
		const table = program === PROGRAMS.nfs ? NFS : program === PROGRAMS.mount ? MOUNT : null;
		if(!table) return out.u32(1).done();
		if(programVersion !== 3) return out.u32(2).u32(3).u32(3).done();
		if(!table[procedure]) return out.u32(3).done();
		out.u32(0);
		await table[procedure].call(this, input, out, signal);
		return out.done();
	}

	// --- Handles and attributes

	_handle(node) { return Buffer.concat([this.secret, node.id]); }
	// The node that a handle stands for, or the number of an error
	async _node(input) {
		const handle = input.bytes(64);
		if(handle.length <= SECRET || !crypto.timingSafeEqual(handle.subarray(0, SECRET), this.secret)) return BADHANDLE;
		try { return await this.volume.byId(handle.subarray(SECRET)) || STALE; } catch(e) { return this._error(e); }
	}
	_error(e) {
		if(e.name !== 'AbortError' && !isNo(e)) this.log(`Drive: ${e.message}`);
		return ERRORS[e.code] || IO;
	}
	_writable() { return !!this.volume.writable && this.volume.writable(); }
	_attributes(out, node) {
		// A system reads a folder again when its time has changed.
		const changed = Math.max(node.time, node.changed || 0), time = node.folder ? changed : node.time;
		// Nobody else on this computer can look into it, and nothing in it can be started.
		out.u32(node.folder ? 2 : 1).u32((node.folder ? 0o500 : 0o400) | (node.writable ? 0o200 : 0)).u32(node.folder ? 2 : 1).u32(this.uid).u32(this.gid)
			.u64(node.size).u64(Math.ceil(node.size / 512) * 512).u32(0).u32(0).u64(this.fsid).u64(node.number);
		for(const t of [time, time, changed]) out.u32(Math.max(0, Math.floor(t / 1000))).u32(Math.max(0, Math.floor(t % 1000 * 1000)) * 1000);
	}
	_maybe(out, node) {
		if(!node) return void out.u32(0);
		out.u32(1);
		this._attributes(out, node);
	}
}

const ERRORS = {
	DMID_AGAIN: BADCOOKIE, [NO.gone]: STALE, [NO.readOnly]: ROFS, [NO.exists]: EXIST, [NO.full]: NOSPC, [NO.notEmpty]: NOTEMPTY,
	[NO.name]: INVAL, [NO.busy]: ACCES, [NO.otherDisk]: XDEV, [NO.later]: JUKEBOX
};

const MOUNT = {
	0() {},
	async 1(input, out) { // MNT
		const path = input.bytes(1024).toString();
		if(!this.open || !(path + '/').startsWith(this.path + '/')) return void out.u32(ACCES);
		let node = await this.volume.root();
		for(const name of path.slice(this.path.length).split('/').filter(Boolean)) node = node && node.folder ? await this.volume.find(node, name) : null;
		if(!node || !node.folder) return void out.u32(NOENT);
		out.u32(OK).bytes(this._handle(node)).u32(1).u32(1); // only the usual kind of identification
	},
	2(input, out) { out.u32(0); }, // DUMP
	3() {}, // UMNT
	4() {},
	5(input, out) { out.u32(0); } // EXPORT: does not tell
};

const refuse = (changes, status = ROFS) => async function(input, out) {
	out.u32(this._writable() ? status : ROFS);
	for(let i = 0; i < changes * 2; i++) out.u32(0);
};

// --- What the owner of a library can change

// What a client wants to change about a file: { size, time }, each of them null if it stays. Who owns it and
// what they may do is the same for everything here, so nobody is told that this was not done.
function wishes(input) {
	const when = () => { const s = input.u32(), n = input.u32(); return s * 1000 + n / 1e6; };
	for(let i = 0; i < 3; i++) if(input.u32()) input.u32();
	const size = input.u32() ? Number(input.u64()) : null, times = [];
	for(let i = 0; i < 2; i++) {
		const kind = input.u32();
		times.push(kind === 1 ? Date.now() : kind === 2 ? when() : null);
	}
	return { size, time: times[1] };
}
async function apply(volume, node, { size, time }, opts) {
	if(size !== null && !node.folder) node = await volume.resize(node, size, opts);
	if(time !== null) node = await volume.setTime(node, time, opts);
	return node;
}
// Before and after a change. What was before is not said, so that a client asks again.
const changed = (server, out, node) => { out.u32(0); server._maybe(out, node); };
// For calls that change something. fn resolves to what is written after the state, or throws. nodes: how many folders or
// files are said to have changed: fn gets a function to name them
const change = (nodes, fn) => async function(input, out, signal) {
	const about = Array(nodes).fill(null), node = async i => {
		const n = await this._node(input);
		if(typeof n === 'number') throw { status: n };
		return about[i] = n;
	};
	let status = OK, more = null;
	if(!this._writable()) status = ROFS;
	else try { more = await fn.call(this, input, node, { signal, patience: PATIENCE }, about); } catch(e) {
		if(e instanceof Damaged) throw e;
		status = e.status !== undefined ? e.status : this._error(e);
	}
	out.u32(status);
	if(status === OK && more && more.first) more.first(out);
	// Their times are different now.
	for(const n of about) changed(this, out, n && (await Promise.resolve(this.volume.byId(n.id)).catch(() => null)));
	if(status === OK && more && more.last) more.last(out);
};
const made = (server, node) => ({ first: out => { out.u32(1).bytes(server._handle(node)); server._maybe(out, node); } });
const nameIn = input => input.bytes(4096).toString();

const NFS = {
	0() {},
	async 1(input, out) { // GETATTR
		const node = await this._node(input);
		if(typeof node === 'number') return void out.u32(node);
		out.u32(OK);
		this._attributes(out, node);
	},
	2: change(1, async function(input, node, opts, about) { // SETATTR
		const file = await node(0), wanted = wishes(input);
		if(!file.writable && wanted.size === null && wanted.time === null) return; // only who may do what
		if(!file.writable) throw { status: ROFS };
		about[0] = await apply(this.volume, file, wanted, opts);
	}),
	async 3(input, out, signal) { // LOOKUP
		const folder = await this._node(input), name = input.bytes(4096).toString();
		if(typeof folder === 'number') return void out.u32(folder).u32(0);
		if(!folder.folder) {
			out.u32(NOTDIR);
			return this._maybe(out, folder);
		}
		let found, error = NOENT;
		try {
			found = name === '.' ? folder : name === '..' ? await this.volume.parent(folder) : await this.volume.find(folder, name, { signal });
		} catch(e) { error = this._error(e); }
		if(!found) out.u32(error);
		else {
			out.u32(OK).bytes(this._handle(found));
			this._maybe(out, found);
		}
		this._maybe(out, folder);
	},
	async 4(input, out) { // ACCESS
		const node = await this._node(input), wanted = input.u32();
		if(typeof node === 'number') return void out.u32(node).u32(0);
		out.u32(OK);
		this._maybe(out, node);
		// Read and look up; change, add and delete
		out.u32(wanted & (node.folder ? node.writable ? 0x1f : 3 : node.writable ? 0xd : 1));
	},
	async 5(input, out) { // READLINK
		out.u32(INVAL).u32(0);
	},
	async 6(input, out, signal) { // READ
		const node = await this._node(input), offset = input.u64(), count = Math.min(input.u32(), MAX_READ);
		if(typeof node === 'number') return void out.u32(node).u32(0);
		if(node.folder) {
			out.u32(ISDIR);
			return this._maybe(out, node);
		}
		const from = offset > BigInt(node.size) ? node.size : Number(offset), length = Math.min(count, node.size - from);
		let data;
		try { data = length ? await this.volume.read(node, from, length, { signal }) : Buffer.alloc(0); } catch(e) {
			out.u32(this._error(e));
			return this._maybe(out, node);
		}
		out.u32(OK);
		this._maybe(out, node);
		out.u32(data.length).u32(from + data.length >= node.size ? 1 : 0).bytes(data);
	},
	7: change(1, async function(input, node, opts, about) { // WRITE
		const file = await node(0), offset = Number(input.u64()), count = input.u32(), stable = input.u32(), data = input.bytes(MAX_WRITE).subarray(0, count);
		if(file.folder) throw { status: ISDIR };
		about[0] = await this.volume.write(file, offset, data, opts);
		if(stable) await this.volume.sync(file);
		return { last: out => { out.u32(data.length).u32(stable ? 2 : 0).u64(this.boot); } };
	}),
	8: change(1, async function(input, node, opts) { // CREATE
		const folder = await node(0), name = nameIn(input), how = input.u32();
		const wanted = how === 2 ? { size: null, time: null } : wishes(input), verifier = how === 2 ? Buffer.from(input.data.subarray(input._take(8), input.at)) : undefined;
		let file;
		try { file = await this.volume.create(folder, name, Object.assign({ verifier }, opts)); } catch(e) {
			if(e.code !== NO.exists || how !== 0) throw e;
			file = await this.volume.find(folder, name, opts);
			if(!file) throw e;
			if(!file.writable || file.folder) throw { status: file.folder ? ISDIR : ROFS };
		}
		return made(this, await apply(this.volume, file, wanted, opts));
	}),
	9: change(1, async function(input, node, opts) { // MKDIR
		const folder = await node(0);
		return made(this, await this.volume.create(folder, nameIn(input), Object.assign({ folder: true }, opts)));
	}),
	10: refuse(1, NOTSUPP), 11: refuse(1, NOTSUPP), // SYMLINK, MKNOD
	12: change(1, function(input, node, opts) { return take.call(this, input, node, opts, false); }), // REMOVE
	13: change(1, function(input, node, opts) { return take.call(this, input, node, opts, true); }), // RMDIR
	14: change(2, async function(input, node, opts) { // RENAME
		const from = await node(0), name = nameIn(input), to = await node(1), other = nameIn(input), what = await this.volume.find(from, name, opts);
		if(!what) throw { status: NOENT };
		await this.volume.rename(what, to, other, Object.assign({ replace: true }, opts));
	}),
	async 15(input, out) { out.u32(this._writable() ? NOTSUPP : ROFS).u32(0).u32(0).u32(0); }, // LINK
	16(input, out, signal) { return readFolder.call(this, input, out, signal, false); },
	17(input, out, signal) { return readFolder.call(this, input, out, signal, true); },
	async 18(input, out) { // FSSTAT
		const node = await this._node(input);
		if(typeof node === 'number') return void out.u32(node).u32(0);
		const { bytes, files } = await this.volume.totals();
		out.u32(OK);
		this._maybe(out, node);
		const free = this._writable() ? FREE : 0;
		out.u64(bytes + free).u64(free).u64(free).u64(files + (free && 1e9)).u64(free && 1e9).u64(free && 1e9).u32(0);
	},
	async 19(input, out) { // FSINFO
		const node = await this._node(input);
		if(typeof node === 'number') return void out.u32(node).u32(0);
		out.u32(OK);
		this._maybe(out, node);
		out.u32(MAX_READ).u32(FAVOURITE_READ).u32(4096).u32(MAX_WRITE).u32(FAVOURITE_READ).u32(4096).u32(65536)
			.u64(Number.MAX_SAFE_INTEGER).u32(0).u32(1e6).u32(0x8); // the same everywhere
	},
	async 20(input, out) { // PATHCONF
		const node = await this._node(input);
		if(typeof node === 'number') return void out.u32(node).u32(0);
		out.u32(OK);
		this._maybe(out, node);
		out.u32(1).u32(255).u32(1).u32(1).u32(0).u32(1); // longest name in bytes; capital letters matter, and are kept
	},
	21: change(1, async function(input, node) { // COMMIT
		const file = await node(0);
		if(file.local) await this.volume.sync(file);
		return { last: out => { out.u64(this.boot); } };
	})
};
async function take(input, node, opts, folder) {
	const what = await this.volume.find(await node(0), nameIn(input), opts);
	if(!what) throw { status: NOENT };
	if(what.folder !== folder) throw { status: folder ? NOTDIR : ISDIR };
	await this.volume.removeNode(what, opts);
}

// READDIR and READDIRPLUS. The number that marks a place in a folder is 1 for ".", 2 for "..", and
// from there on that of the volume plus 2.
async function readFolder(input, out, signal, plus) {
	const node = await this._node(input), cookie = input.u64(), verifier = input.u64(), first = input.u32(), most = Math.min(plus ? input.u32() : first, MAX_READ);
	if(typeof node === 'number') return void out.u32(node).u32(0);
	if(!node.folder) {
		out.u32(NOTDIR);
		return this._maybe(out, node);
	}
	const entries = [];
	let from = Number(cookie), end = false, version;
	try {
		if(from < 1) entries.push({ name: '.', node, at: 1 });
		if(from < 2) entries.push({ name: '..', node: await this.volume.parent(node), at: 2 });
		// An entry takes at least 32 bytes, or 136 with its attributes and handle.
		const { entries: more, end: last, version: now } = await this.volume.list(node, Math.max(0, from - 2), Math.max(1, Math.min(2000, Math.floor(most / (plus ? 150 : 40)))), { signal, version: from > 2 ? verifier : 0n });
		for(const e of more) entries.push({ name: e.name, node: e.node, at: e.next + 2 });
		end = last;
		version = now;
	} catch(e) {
		out.u32(this._error(e));
		return this._maybe(out, node);
	}
	const start = out.length;
	out.u32(OK);
	this._maybe(out, node);
	out.u64(version);
	let names = 0, written = 0;
	for(const e of entries) {
		const name = Buffer.from(e.name), handle = plus && this._handle(e.node);
		const nameSize = 24 + Math.ceil(name.length / 4) * 4, size = nameSize + (plus ? 88 + 8 + Math.ceil(handle.length / 4) * 4 : 0);
		if(out.length - start + size + 8 > most || (plus && names + nameSize > first)) { end = false; break; }
		out.u32(1).u64(e.node.number).bytes(name).u64(e.at);
		if(plus) {
			this._maybe(out, e.node);
			out.u32(1).bytes(handle);
		}
		names += nameSize;
		written++;
	}
	if(!written && entries.length) { // not even one fits
		out.at = start;
		out.u32(TOOSMALL);
		return this._maybe(out, node);
	}
	out.u32(0).u32(end ? 1 : 0);
}

module.exports = { NfsServer };
