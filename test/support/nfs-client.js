"use strict";

// Just enough of an NFS 3 client to test lib/dmid/drive/nfs.js where nothing can be mounted.

const crypto = require('crypto');
const net = require('net');

const pad = n => (4 - n % 4) % 4;
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const opaque = b => { b = Buffer.from(b); return Buffer.concat([u32(b.length), b, Buffer.alloc(pad(b.length))]); };

class In {
	constructor(b) { this.b = b; this.at = 0; }
	u32() { this.at += 4; return this.b.readUInt32BE(this.at - 4); }
	u64() { this.at += 8; return this.b.readBigUInt64BE(this.at - 8); }
	opaque() { const n = this.u32(), at = this.at; this.at += n + pad(n); return this.b.subarray(at, at + n); }
	attributes() {
		const type = this.u32(), mode = this.u32(), links = this.u32(), uid = this.u32(), gid = this.u32(), size = Number(this.u64()), used = Number(this.u64());
		this.at += 8;
		const fsid = this.u64(), number = this.u64(), atime = this.u32();
		this.at += 4;
		const mtime = this.u32();
		this.at += 12;
		return { folder: type === 2, mode, links, uid, gid, size, used, fsid, number, atime, mtime };
	}
	maybe() { return this.u32() ? this.attributes() : null; }
}

class NfsClient {
	// fragment: send every call in pieces of this many bytes
	constructor(port, opts) {
		Object.assign(this, { port, fragment: 0 }, opts);
		this.xid = 1;
		this.waiting = new Map();
		let kept = Buffer.alloc(0);
		this.socket = net.connect(port, '127.0.0.1');
		this.socket.on('data', d => {
			kept = Buffer.concat([kept, d]);
			while(kept.length >= 4) {
				const n = kept.readUInt32BE(0) & 0x7fffffff;
				if(kept.length < 4 + n) break;
				const xid = kept.readUInt32BE(4);
				this.waiting.get(xid).resolve(kept.subarray(8, 4 + n));
				this.waiting.delete(xid);
				kept = kept.subarray(4 + n);
			}
		});
		this.socket.on('error', () => {});
		this.closed = new Promise(resolve => this.socket.on('close', () => {
			for(const w of this.waiting.values()) w.reject(new Error('The server has closed the connection'));
			this.waiting.clear();
			resolve();
		}));
	}
	raw(data) { this.socket.write(data); }
	// Resolves to what comes after the state of the call. Rejects if it was not accepted.
	async call(program, version, procedure, ...parts) {
		const xid = this.xid++, data = Buffer.concat([u32(xid), u32(0), u32(2), u32(program), u32(version), u32(procedure), u32(1), opaque(Buffer.alloc(20)), u32(0), u32(0), ...parts]);
		const reply = new Promise((resolve, reject) => this.waiting.set(xid, { resolve, reject })), size = this.fragment || data.length;
		for(let at = 0; at < data.length; at += size) {
			const piece = data.subarray(at, at + size);
			this.socket.write(Buffer.concat([u32((at + size >= data.length ? 0x80000000 : 0) + piece.length), piece]));
		}
		const input = new In(await reply);
		if(input.u32() !== 1) throw new Error('Not a reply');
		if(input.u32() !== 0) throw new Error('Denied');
		input.u32();
		input.opaque();
		const state = input.u32();
		if(state) throw Object.assign(new Error(`Not accepted: ${state}`), { state });
		return input;
	}
	async nfs(procedure, ...parts) {
		const input = await this.call(100003, 3, procedure, ...parts), status = input.u32();
		if(status) throw Object.assign(new Error(`NFS error ${status}`), { status, input });
		return input;
	}
	async mount(path) {
		const input = await this.call(100005, 3, 1, opaque(path)), status = input.u32();
		if(status) throw Object.assign(new Error(`Mount error ${status}`), { status });
		return input.opaque();
	}
	async stat(handle) { return (await this.nfs(1, opaque(handle))).attributes(); }
	async lookup(folder, name) {
		const input = await this.nfs(3, opaque(folder), opaque(name)), handle = input.opaque();
		return { handle, stat: input.maybe() };
	}
	async walk(root, path) {
		let at = { handle: root };
		for(const name of path.split('/').filter(Boolean)) at = await this.lookup(at.handle, name);
		return at;
	}
	// Resolves to [{ name, handle, stat }], like a file manager sees it. opts.between(count): called after each part
	async list(folder, opts) {
		const { plus = true, size = 8192, between } = opts || {}, out = [];
		for(let cookie = 0n, verifier = 0n, end = false; !end;) {
			const input = plus ? await this.nfs(17, opaque(folder), u64(cookie), u64(verifier), u32(size), u32(size * 4)) : await this.nfs(16, opaque(folder), u64(cookie), u64(verifier), u32(size));
			input.maybe();
			verifier = input.u64();
			while(input.u32()) {
				const number = input.u64(), name = input.opaque().toString();
				cookie = input.u64();
				const stat = plus ? input.maybe() : null, handle = plus && input.u32() ? input.opaque() : null;
				out.push({ name, number, handle, stat });
			}
			end = !!input.u32();
			if(between && !end) await between(out.length);
		}
		return out;
	}
	async readAt(handle, offset, count) {
		const input = await this.nfs(6, opaque(handle), u64(offset), u32(count));
		input.maybe();
		const n = input.u32(), end = !!input.u32(), data = input.opaque();
		if(n !== data.length) throw new Error('Two different lengths');
		return { data, end };
	}
	// Reads like the kernel does: several parts at a time.
	async readAll(handle, size, opts) {
		const { piece = 1 << 18, together = 8 } = opts || {}, out = Buffer.alloc(size);
		let next = 0;
		await Promise.all(Array.from({ length: together }, async () => {
			while(next < size) {
				const at = next;
				next += piece;
				const { data } = await this.readAt(handle, at, piece);
				if(data.length !== Math.min(piece, size - at)) throw new Error(`${data.length} bytes at ${at} of ${size}`);
				data.copy(out, at);
			}
		}));
		return out;
	}
	// --- Changes. sattr: { size, mtime } (seconds)
	_wishes({ size, mtime } = {}) {
		return Buffer.concat([u32(1), u32(0o644), u32(0), u32(0), size === undefined ? u32(0) : Buffer.concat([u32(1), u64(size)]), u32(0), mtime === undefined ? u32(0) : Buffer.concat([u32(2), u32(mtime), u32(0)])]);
	}
	async _made(input) {
		input.u32();
		const handle = input.opaque();
		return { handle, stat: input.maybe() };
	}
	// how: 0: also if it is there, 1: not then, or a Buffer of 8 bytes: only if it was not made with the same one
	async create(folder, name, how = 1, sattr) { return this._made(await this.nfs(8, opaque(folder), opaque(name), Buffer.isBuffer(how) ? Buffer.concat([u32(2), how]) : Buffer.concat([u32(how), this._wishes(sattr)]))); }
	async mkdir(folder, name) { return this._made(await this.nfs(9, opaque(folder), opaque(name), this._wishes())); }
	async set(handle, sattr) { await this.nfs(2, opaque(handle), this._wishes(sattr), u32(0)); }
	async writeAt(handle, offset, data, stable = 0) {
		const input = await this.nfs(7, opaque(handle), u64(offset), u32(data.length), u32(stable), opaque(data));
		input.u32();
		input.maybe();
		if(input.u32() !== data.length) throw new Error('Not all of it was written');
	}
	async commit(handle) { await this.nfs(21, opaque(handle), u64(0), u32(0)); }
	async remove(folder, name) { await this.nfs(12, opaque(folder), opaque(name)); }
	async rmdir(folder, name) { await this.nfs(13, opaque(folder), opaque(name)); }
	async rename(from, name, to, other) { await this.nfs(14, opaque(from), opaque(name), opaque(to), opaque(other)); }
	// Like `mv` from another disk: in pieces, some of them at the same time and not in order. Asks again while there is no room.
	async put(folder, name, data, mtime, together = 4) {
		const file = await this.create(folder, name, crypto.randomBytes(8)), pieces = [];
		for(let at = 0; at < data.length; at += 100000) pieces.push(at);
		const again = async fn => { for(;;) try { return await fn(); } catch(e) { if(e.status !== 10008) throw e; await new Promise(resolve => setTimeout(resolve, 50)); } };
		while(pieces.length) await Promise.all(pieces.splice(0, together).reverse().map(at => again(() => this.writeAt(file.handle, at, data.subarray(at, at + 100000)))));
		if(data.length) await this.commit(file.handle);
		if(mtime !== undefined) await this.set(file.handle, { mtime });
		return file.handle;
	}
	close() { this.socket.destroy(); }
}

module.exports = { NfsClient, u32, u64, opaque };
