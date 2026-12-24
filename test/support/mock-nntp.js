"use strict";

// In-memory NNTP server for tests, able to misbehave on request.

const net = require('net');
const tls = require('tls');
const { once } = require('events');

class MockNntp {
	// opts:
	//   user, pass         require this login
	//   maxConnections     refuse more than this many at a time
	//   latency            ms before each reply (replies still overlap, so
	//                      pipelining and parallel requests pay off)
	//   rate               bytes per second that all connections share
	//   tls                { key, cert }
	//   readOnly           do not allow posting
	constructor(opts) {
		this.opts = opts || {};
		this.articles = new Map(); // Message-ID -> { head, body } as on the wire
		this.history = new Set();  // every id ever accepted
		this.sockets = new Set();
		this.count = { BODY: 0, STAT: 0, POST: 0, connections: 0, peak: 0, refused: 0 };
		// Hooks. onpost(id, n) may return 'refuse', 'swallow' (accept, then
		// lose), 'drop-before' or 'drop-after' (cut the connection before or
		// after storing). onbody(id) may return 'drop', 'hang' or an error line.
		this.onpost = null;
		this.onbody = null;
		this.rewriteId = null;
		this.lineFree = 0; // when the shared line is done with what was sent so far
		this.server = this.opts.tls ? tls.createServer(this.opts.tls, s => this._client(s)) : net.createServer(s => this._client(s));
	}

	async start(port) {
		this.server.listen(port || 0, '127.0.0.1');
		await once(this.server, 'listening');
		this.port = this.server.address().port;
		return this;
	}
	config(extra) {
		return Object.assign({ host: '127.0.0.1', port: this.port, tls: false, connections: 4, user: '', pass: '' }, extra);
	}
	async stop() {
		for(const s of this.sockets) s.destroy();
		await new Promise(resolve => this.server.close(resolve)); // also resolves if already closed
	}
	disconnectAll() {
		for(const s of this.sockets) s.destroy();
	}

	_client(socket) {
		socket.on('error', () => {});
		const limit = this.opts.maxConnections;
		if(limit && this.sockets.size >= limit) {
			this.count.refused++;
			socket.end('502 Too many connections\r\n');
			return;
		}
		this.sockets.add(socket);
		this.count.connections++;
		this.count.peak = Math.max(this.count.peak, this.sockets.size);
		socket.on('close', () => this.sockets.delete(socket));

		let queue = Promise.resolve();
		const say = data => {
			const due = Date.now() + (this.opts.latency || 0);
			queue = queue.then(async () => {
				const wait = due - Date.now();
				if(wait > 0) await new Promise(r => setTimeout(r, wait));
				if(!this.opts.rate) return void(socket.destroyed || socket.write(data));
				const all = Buffer.from(data);
				for(let at = 0; at < all.length && !socket.destroyed; at += 8192) {
					const piece = all.subarray(at, at + 8192), now = Date.now();
					// The limit may have been lifted in the meantime.
					if(this.opts.rate) this.lineFree = Math.max(now, this.lineFree) + piece.length / this.opts.rate * 1000;
					if(this.opts.rate && this.lineFree > now + 1) await new Promise(r => setTimeout(r, this.lineFree - now));
					if(!socket.destroyed) socket.write(piece);
				}
			});
		};
		let authed = !this.opts.user, user = null, buf = Buffer.alloc(0), posting = false;
		say('200 mock ready\r\n');

		const command = line => {
			const [verb, ...args] = line.split(' ');
			const name = verb.toUpperCase();
			if(name === 'QUIT') { say('205 bye\r\n'); queue.then(() => socket.end()); return; }
			if(name === 'AUTHINFO') {
				if(args[0].toUpperCase() === 'USER') { user = args[1]; return say('381 password\r\n'); }
				authed = user === this.opts.user && args.slice(1).join(' ') === this.opts.pass;
				return say(authed ? '281 ok\r\n' : '481 wrong user name or password\r\n');
			}
			if(!authed) return say('480 login first\r\n');
			if(name in this.count) this.count[name]++;
			if(name === 'STAT') return say(this.articles.has(args[0]) ? `223 0 ${args[0]}\r\n` : '430 no such article\r\n');
			if(name === 'BODY') {
				const act = this.onbody && this.onbody(args[0]);
				if(act === 'drop') return void socket.destroy();
				if(act === 'hang') return;
				if(act) return say(act + '\r\n');
				const a = this.articles.get(args[0]);
				if(!a) return say('430 no such article\r\n');
				return say(Buffer.concat([Buffer.from(`222 0 ${args[0]}\r\n`), a.body, Buffer.from('.\r\n')]));
			}
			if(name === 'POST') {
				if(this.opts.readOnly) return say('440 posting not allowed\r\n');
				posting = true;
				return say('340 go ahead\r\n');
			}
			say('500 what?\r\n');
		};
		const received = raw => {
			const split = raw.indexOf('\r\n\r\n');
			const head = raw.toString('utf8', 0, split), body = raw.subarray(split + 4);
			let id = /^Message-ID: (\S+)$/m.exec(head)[1];
			const act = this.onpost && this.onpost(id, this.count.POST);
			if(act === 'drop-before') return void socket.destroy();
			if(act === 'refuse') return say('441 posting failed\r\n');
			if(this.history.has(id)) return say('441 435 duplicate\r\n');
			this.history.add(id);
			if(this.rewriteId) id = this.rewriteId(id);
			if(act !== 'swallow') this.articles.set(id, { head, body: Buffer.from(body) });
			if(act === 'drop-after') return void socket.destroy();
			say(`240 ${id} posted\r\n`);
		};
		socket.on('data', d => {
			buf = buf.length ? Buffer.concat([buf, d]) : d;
			for(;;) {
				if(posting) {
					const end = buf.indexOf('\r\n.\r\n');
					if(end < 0) return;
					posting = false;
					const raw = buf.subarray(0, end + 2);
					buf = buf.subarray(end + 5);
					received(raw);
				} else {
					const end = buf.indexOf('\r\n');
					if(end < 0) return;
					const line = buf.toString('utf8', 0, end);
					buf = buf.subarray(end + 2);
					command(line);
				}
			}
		});
	}
}

module.exports = { MockNntp };
