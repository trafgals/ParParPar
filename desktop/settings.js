"use strict";

// The app's settings: a JSON file in the app's own folder. Passwords are
// encrypted with a key that the operating system keeps, where it can do that.

const fs = require('fs');
const path = require('path');
const dmid = require('./engine/dmid');

// crypt: { ready(), encrypt(text) -> Buffer, decrypt(Buffer) -> text }
class Settings {
	constructor(file, crypt) {
		this.file = file;
		this.crypt = crypt;
		this.values = {};
		this.isNew = true;
	}

	// Reads the file. If there is none yet, begins with what the command line tool uses.
	load(env) {
		let raw = null;
		try {
			raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
			this.isNew = false;
		} catch(e) {
			if(e.code !== 'ENOENT') try { fs.renameSync(this.file, this.file + '.damaged'); } catch(f) { /* then it is overwritten */ }
			try { raw = dmid.config.load({ env }).given; } catch(f) { /* not usable: then without it */ }
		}
		this.values = raw && typeof raw === 'object' ? raw : {};
		this.values.servers = (Array.isArray(this.values.servers) ? this.values.servers : []).map(s => {
			const { secret, ...server } = s;
			if(secret) try { server.pass = this.crypt.decrypt(Buffer.from(secret, 'base64')); } catch(e) { server.lost = true; } // another computer or user: ask again
			return server;
		});
		return this.values;
	}

	save() {
		const servers = this.values.servers.map(s => {
			const { pass, lost, ...server } = s;
			if(!pass) return server;
			return this.crypt.ready() ? Object.assign(server, { secret: this.crypt.encrypt(pass).toString('base64') }) : Object.assign(server, { pass });
		});
		dmid.config.save(this.file, Object.assign({}, this.values, { servers }));
		this.isNew = false;
	}

	// For the window, which has no need to know the passwords.
	shown() {
		const { servers, post, small, parity, care, downloads, updates } = this.values;
		return {
			servers: servers.map(({ pass, ...s }) => Object.assign(s, { hasPass: !!pass })),
			post: post || { groups: [] }, small, parity, care, downloads, updates
		};
	}
	// The other way round: puts back the passwords that were not typed again. A
	// password is only ever sent to the server that it was entered for.
	filled(given) {
		// Two on the same host can belong to different people, as with tunnels.
		const same = s => {
			const { host, port } = dmid.config.splitHost(String(s.host || '').trim()), tls = s.tls !== false;
			return JSON.stringify([host, Number(port || s.port || (tls ? 563 : 119)), s.user || '', tls]);
		};
		const servers = (given.servers || []).map(({ hasPass, lost, ...s }) => {
			const { host, port } = dmid.config.splitHost(String(s.host || '').trim());
			if(port !== undefined && s.port === undefined) Object.assign(s, { host, port });
			if(s.pass !== undefined || !hasPass) return s;
			const known = this.values.servers.find(k => same(k) === same(s));
			return Object.assign(s, { pass: known ? known.pass : '' });
		});
		return Object.assign({}, given, { servers });
	}
}

module.exports = { Settings };
