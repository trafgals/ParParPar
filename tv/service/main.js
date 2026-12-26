"use strict";

// The part of the app that runs in the background of the TV: it reads from Usenet,
// repairs what is missing, and hands it to the page and to the TV's player over HTTP,
// because neither can do that by itself. The page starts it and tells it what it has to
// know; nothing is kept here.

require('./node12');
const fs = require('fs');
const path = require('path');
const links = require('../../lib/dmid/link');
const { Pool } = require('../../lib/dmid/nntp');
const { StreamServer } = require('../../lib/dmid/server');
const { Keeper } = require('../../lib/dmid/keeper');
const updates = require('../../lib/dmid/updates');
const { checkServer } = require('../../lib/dmid/config');
const { reach } = require('../../lib/dmid/trial');
const wasm = require('../../lib/dmid/wasm');
const { Door } = require('./door');

// A TV has little memory, and ends what takes too much of it.
const CACHE = 32 * 1024 * 1024; // or as much as a repair takes, see Reader
const MAX_CONNECTIONS = 20;
const IDLE = 10 * 60000;        // after that time without a question, this ends
const MAX_GIVEN = 20;           // so much from phones waits for the page
const MAX_KEPT = 4 * 1024 * 1024; // of what the page keeps
const SENDER = 'dmid <poster@dmid.invalid>'; // of the notes for the viewer's other devices

// What the settings are called on the screen.
const NAMES = { host: 'the address', port: 'the port', user: 'the user name', pass: 'the password', connections: 'the number of connections' };

class Service {
	// quit(): ends the program
	constructor(port, key, quit, log) {
		this.log = log;
		this.pools = []; // always the same list, because readers hold on to it
		this.settings = '';
		this.given = []; // what was entered on a phone, until the page has fetched it
		this.door = new Door((what, open) => this._take(what, open), log);
		// What was watched. The page keeps it, and brings it with every start.
		this.keeper = new Keeper({ log, conn: () => this.pools.length ? { read: this.pools, post: this.pools[0], posting: { from: SENDER, groups: [] } } : null });
		this.port = port;
		this.server = new StreamServer(this.pools, { log, key, cacheBytes: CACHE, anywhere: true, lean: true, keeper: this.keeper, answer: (req, res, parts) => this._answer(req, res, parts) });
		this.ready = this.server.listen(port);
		this.asked = Date.now();
		this.timer = setInterval(() => {
			const busy = [...this.server.items.values()].some(i => i.active || i.versions.some(v => v.active)) || this.keeper.busy;
			if(busy) this.asked = Date.now();
			else if(Date.now() - this.asked > IDLE) quit();
		}, 30000);
	}
	// The page has started the app again and has another key.
	set key(key) { this.server.key = key; }

	// Settings as they were entered. Throws if something is wrong with them.
	_check(given) {
		const { host, port, tls, user, pass, connections } = given || {};
		let server;
		try { server = checkServer({ host, port, tls, user, pass, connections }, 'The news server'); } catch(e) {
			throw new Error(e.message.replace(/"(\w+)"/g, (all, name) => NAMES[name] || all));
		}
		server.connections = Math.min(MAX_CONNECTIONS, server.connections);
		if(server.tls) server.ca = Service.roots = Service.roots || fs.readFileSync(path.join(__dirname, 'roots.pem'), 'utf8');
		return server;
	}
	// Uses these settings from now on.
	_use(given) {
		const server = this._check(given), settings = JSON.stringify([server.host, server.port, server.tls, server.user, server.pass, server.connections]);
		if(settings === this.settings) return;
		this.settings = settings;
		const [before] = this.pools.splice(0, 1, new Pool(server, { onlog: this.log }));
		if(before) before.close();
		this.server.retry();
		this.keeper.again();
	}
	// Whether they work. Rejects with what is wrong.
	async _try(given) {
		const pool = new Pool(Object.assign(this._check(given), { connections: 1 }), { timeout: 30000, maxConnectFailures: 2, onlog: this.log });
		try { await reach(pool); } finally { pool.close(); }
	}

	// From a phone: { server } or { link }. See Door.
	async _take(what, open) {
		if(!what || typeof what !== 'object') throw new Error('This page is too old. Scan the code on the TV again.');
		if(this.given.length >= MAX_GIVEN) throw new Error('The TV has not looked at what you sent before. Is DMID still open there?');
		if(what.server) {
			await this._try(what.server);
			if(!open()) throw new Error('The code is not on the screen any more');
			this._use(what.server);
			this.given.push({ server: what.server }); // the page keeps it for the next time
			return 'It works. The TV uses this news server now.';
		}
		const text = String(what.link).trim();
		if(links.kindOf(text) === 'sync') {
			this.given.push({ devices: links.formatSync(links.parseSync(text)) });
			return 'Sent. The TV asks whether to connect.';
		}
		const link = links.parseEither(text);
		this.given.push({ link: link.library ? links.formatLibrary(link) : links.format(link) });
		return 'Sent. Have a look at the TV.';
	}

	// Requests besides those of the web server. Resolves to whether it was one.
	async _answer(req, res, parts) {
		this.asked = Date.now();
		const { server } = this, name = parts.join('/'), post = req.method === 'POST';
		if(name === 'api/about') {
			const memory = process.memoryUsage();
			server.json(res, 200, { node: process.version, code: wasm.uses(), minutes: Math.round(process.uptime() / 60), memory: memory.rss, ready: this.pools.length > 0, diary: this.keeper.changes, log: said });
			return true;
		}
		if(name === 'api/server' && post) {
			try {
				const { given, test } = JSON.parse(await server.body(req, 16384) || '{}');
				this._check(given);
				if(test) await this._try(given);
				this._use(given);
				server.json(res, 200, {});
			} catch(e) { server.json(res, 400, { error: e.message }); }
			return true;
		}
		if(name === 'api/kept') {
			// If it does not understand that, the page has to know, or it would take what there is here for all of it.
			if(post) try {
				const text = await server.body(req, MAX_KEPT), kept = text === null ? null : JSON.parse(text);
				if(!kept || !Array.isArray(kept.entries)) throw new Error(text === null ? 'too much' : 'nothing that makes sense');
				this.keeper.adopt(kept);
			} catch(e) {
				this.log(`What the page has kept: ${e.message}`);
				server.json(res, 400, { error: e.message });
				return true;
			}
			this._kept(res);
			return true;
		}
		// { link }: of the viewer's other devices. Without one: no longer
		if(name === 'api/devices' && post) {
			try {
				const { link } = JSON.parse(await server.body(req, 16384) || '{}');
				if(link) await this.keeper.meet(links.parseSync(link));
				else this.keeper.connect(null);
				this._kept(res);
			} catch(e) { server.json(res, 502, { error: e.message }); }
			return true;
		}
		// Whether there is a later version than this one. TVs do not let apps install anything.
		if(name === 'api/news' && post) {
			try {
				const { version } = JSON.parse(await server.body(req, 1024)), link = this._source();
				const found = link && updates.VERSION.test(version) ? await updates.find(link, this.pools, { for: 'tv', version }) : null;
				server.json(res, 200, { version: found ? found.version : null });
			} catch(e) { server.json(res, 502, { error: e.message }); }
			return true;
		}
		if(name === 'api/door' && post) {
			try { server.json(res, 200, { url: await this.door.open(this.port + 1) }); } catch(e) { server.json(res, 502, { error: e.message }); }
			return true;
		}
		if(name === 'api/door/shut' && post) {
			this.door.close();
			server.json(res, 200, {});
			return true;
		}
		if(name === 'api/given' && post) {
			server.json(res, 200, { given: this.given.splice(0), ready: this.pools.length > 0 });
			return true;
		}
		return false;
	}
	_kept(res) {
		const { changes, problem, diary } = this.keeper;
		this.server.json(res, 200, { changes, problem, connected: !!diary.link, diary });
	}
	// The library with new versions, if this was built with the link of one. See ../build.js
	_source() {
		try { return links.parseLibrary(fs.readFileSync(path.join(__dirname, 'updates.txt'), 'utf8').trim()); } catch(e) { return null; }
	}
	// Resolves when the other devices know what there is to know, or it has taken too long.
	async close() {
		clearInterval(this.timer);
		this.door.close();
		this.server.close();
		await this.keeper.close().catch(() => {});
		for(const p of this.pools) p.close();
	}
}

// What the TV calls. With every start the page sends the port to use and a key, which
// has to be in every address, so that nothing else on the TV can ask for anything.
let service = null;
const said = []; // the last messages, because nobody can look into the log of a TV
const log = text => {
	said.push(`${new Date().toTimeString().slice(0, 8)} ${text}`);
	if(said.length > 40) said.shift();
	console.log(`dmid: ${text}`);
};
const app = () => global.tizen.application.getCurrentApplication();
module.exports = {
	Service,
	onStart() {},
	onRequest() {
		const given = {};
		try { for(const d of app().getRequestedAppControl().appControl.data) given[d.key] = d.value[0]; } catch(e) { log(`No data came with the start: ${e.message}`); }
		if(!/^[\w-]{22}$/.test(given.key) || !/^\d{4,5}$/.test(given.port)) return;
		if(service) {
			service.key = given.key;
			return;
		}
		// Nothing waits for what `onExit` begins, so what there is to tell is told before that.
		service = new Service(Number(given.port), given.key, () => {
			const last = service;
			service = null;
			if(last) last.close().then(() => { if(!service) app().exit(); });
		}, log);
		service.ready.catch(e => {
			log(e.message);
			app().exit();
		});
	},
	onExit() {
		if(service) service.close();
		service = null;
	}
};
