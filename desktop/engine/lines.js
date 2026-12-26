"use strict";

// The connections to the news servers. An account allows only so many at a
// time, so everything that the app does shares them.

const { Pool } = require('./dmid');

class Lines {
	constructor(log) {
		this.log = log;
		this.read = [];     // always the same list, because readers hold on to it
		this.post = null;
		this.posting = null;
	}
	get ready() { return this.read.length > 0; }
	get canPost() { return this.ready && this.posting.groups.length > 0; }
	// What the uploader wants to have.
	get conn() { return { read: this.read, post: this.post, posting: this.posting }; }
	// The same for the few small articles of a note to the user's other devices. The connections for
	// posting are only there during an upload, but these cannot wait for one.
	get aside() { return { read: this.read, post: this.main, posting: this.posting }; }

	// conf: { servers, posting }, as checked by lib/dmid/config.js
	set({ servers, posting }) {
		this.close();
		this.posting = posting;
		if(!servers.length) return;
		const at = Math.max(0, servers.findIndex(s => s.post)), target = servers[at];
		this.limit = target.connections;
		// An upload can wait out long outages. Whoever is watching wants to know soon.
		const quick = { onlog: this.log, timeout: 20000, maxConnectFailures: servers.length > 1 ? 3 : 6 };
		const patient = { onlog: this.log, timeout: 120000, maxConnectFailures: 45, maxTries: 20 };
		const single = this.limit < 2; // then one connection has to do for both
		this.read.push(...servers.map((s, i) => new Pool(s, single && i === at ? patient : quick)));
		this.main = this.read[at];
		this.post = single ? this.main : new Pool(target, patient);
		this.share(false, false);
	}

	// Divides the connections: posting gets most of them, but something is always
	// left for watching, and more for a download.
	share(posting, loading) {
		if(!this.ready || this.post === this.main) return;
		this.reading = !posting ? this.limit : loading ? Math.ceil(this.limit / 2) : Math.max(1, Math.floor(this.limit / 3));
		this._divide();
	}
	// Whoever gets fewer connections gives them up first: with too many, even for a
	// moment, the server refuses some.
	_divide() {
		clearTimeout(this.timer);
		const { main, post, limit, reading } = this, posting = limit - reading;
		main.resize(Math.max(0, Math.min(reading, limit - post.open)));
		post.resize(Math.max(0, Math.min(posting, limit - main.open)));
		if(main.max < reading || post.max < posting) this.timer = setTimeout(() => this._divide(), 50);
	}
	retry() { for(const p of [...this.read, ...(this.post ? [this.post] : [])]) p.retry(); }

	close() {
		clearTimeout(this.timer);
		for(const p of new Set([...this.read, ...(this.post ? [this.post] : [])])) p.close();
		this.read.length = 0;
		this.post = this.main = null;
	}
}

module.exports = { Lines };
