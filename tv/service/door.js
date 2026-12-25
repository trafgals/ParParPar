"use strict";

// Typing a link or a password with a remote is no fun. So the TV shows a code, and a
// phone that reads it opens a page of this small web server, to enter them there. It is
// only there while the code is shown.
//
// The code holds a key, which stands behind the # of the address and so never goes over
// the network. What the phone sends is encrypted and signed with it: browsers have no
// encryption of their own to offer to a page that comes from a device at home.
//     nonce (16) | text ^ keystream | HMAC-SHA256(SHA256(key | "seal"), nonce | encrypted text)
//     keystream: SHA256(SHA256(key | "text") | nonce | n) for n = 0, 1, … as 4 bytes
// The page's half of this is in phone.html.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const MAX = 65536;
const sha256 = (...parts) => parts.reduce((h, p) => h.update(p), crypto.createHash('sha256')).digest();

// Returns the text, or null if it was not made with this key.
function unseal(key, sealed) {
	if(sealed.length < 48) return null;
	const nonce = sealed.slice(0, 16), body = sealed.slice(16, -32);
	const tag = crypto.createHmac('sha256', sha256(key, 'seal')).update(nonce).update(body).digest();
	if(!crypto.timingSafeEqual(tag, sealed.slice(-32))) return null;
	const secret = sha256(key, 'text'), n = Buffer.alloc(4), text = Buffer.from(body);
	for(let at = 0, block; at < text.length; at++) {
		if(at % 32 === 0) {
			n.writeUInt32BE(at / 32, 0);
			block = sha256(secret, nonce, n);
		}
		text[at] ^= block[at % 32];
	}
	return text.toString('utf8');
}

// Where other devices at home find this one, or null without a network. Not by way of
// Wi-Fi Direct (p2p…), which a TV also has.
function address(networks) {
	const all = Object.keys(networks).filter(name => !/^p2p/.test(name)).reduce((list, name) => list.concat(networks[name]), []).filter(a => !a.internal);
	const v4 = all.find(a => /4$/.test(a.family) && !a.address.startsWith('169.254.')), v6 = all.find(a => /6$/.test(a.family) && !/^fe[89ab]/i.test(a.address));
	return v4 ? v4.address : v6 ? `[${v6.address}]` : null;
}

class Door {
	// give(message, open): gets what somebody has entered, an object. Resolves to a text for
	// them, or rejects with what is wrong with it. They hear neither if open() is false then.
	constructor(give, log) {
		this.give = give;
		this.log = log;
		this.server = null;
	}

	// Resolves to the address for the code.
	async open(port) {
		this.close();
		const where = address(os.networkInterfaces());
		if(!where) throw new Error('The TV has no network');
		const key = crypto.randomBytes(16), used = new Set();
		const server = this.server = http.createServer((req, res) => {
			this._answer(req, res, key, used, () => this.server === server).catch(e => {
				this.log(`Entering on a phone: ${e.message}`);
				res.destroy();
			});
		});
		// One request each, so that nothing stays open when the door is shut.
		server.keepAliveTimeout = 1;
		const listen = p => new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(p, () => {
				server.removeListener('error', reject);
				resolve();
			});
		});
		await listen(port).catch(e => {
			if(e.code !== 'EADDRINUSE') throw e;
			return listen(0);
		});
		return `http://${where}:${server.address().port}/#${key.toString('base64url')}`;
	}
	close() {
		if(!this.server) return;
		this.server.close();
		this.server.closeAllConnections(); // also of somebody who has not sent all of it yet
		this.server = null;
	}

	async _answer(req, res, key, used, open) {
		const say = (status, type, text, more) => {
			res.writeHead(status, Object.assign({ 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', Connection: 'close' }, more));
			res.end(text);
		};
		if(req.method === 'GET' && req.url === '/') {
			const nonce = crypto.randomBytes(16).toString('base64');
			return say(200, 'text/html', fs.readFileSync(path.join(__dirname, 'phone.html'), 'utf8').replace(/NONCE/g, nonce), {
				'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
			});
		}
		if(req.method !== 'POST' || req.url !== '/') return say(404, 'text/plain', 'Not found');
		const parts = [];
		let size = 0;
		for await(const part of req) {
			size += part.length;
			if(size > MAX) return say(413, 'text/plain', 'This is too long.');
			parts.push(part);
		}
		const sealed = Buffer.from(Buffer.concat(parts).toString('latin1'), 'base64'), text = unseal(key, sealed), once = sealed.toString('latin1', 0, 16);
		// Each message counts once, in case somebody has listened in and repeats it.
		if(text === null || used.has(once)) return say(403, 'text/plain', 'This page is too old. Scan the code on the TV again.');
		used.add(once);
		try { return say(200, 'text/plain', await this.give(JSON.parse(text), open)); } catch(e) { return say(400, 'text/plain', e.message); }
	}
}

module.exports = { Door, unseal, address };
