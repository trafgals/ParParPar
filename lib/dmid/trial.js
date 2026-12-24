"use strict";

// Finding out whether a news server works for this, before anything depends on it.

const crypto = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const links = require('./link');
const { Reader } = require('./reader');
const { Placer } = require('./poster');

// Connects and logs in. Rejects if that does not work.
async function reach(pool) {
	await pool.stat(`<${crypto.randomBytes(16).toString('hex')}@dmid.invalid>`);
}

// Posts one article of the usual size and waits until it can be read back.
//   conn: see Placer; opts: signal, log, onstep('post', 'read' or 'done', { ms, attempt })
// Rejects with what is wrong if it does not work.
async function tryPosting(conn, opts) {
	const { signal, log, onstep = () => {}, patience = 300000, wait: first = 1000 } = opts || {};
	const link = links.create({ xl: links.DEFAULTS.cs, gp: 0, dn: 'test' }), plain = crypto.randomBytes(link.xl);
	onstep('post', { size: link.xl });
	const attempt = await new Placer(link, Object.assign({}, conn, { log, signal })).place('d', 0, plain, 0);
	onstep('read', { attempt });
	const reader = new Reader(link, conn.read), started = Date.now();
	for(let wait = first; ; wait = Math.min(wait * 2, 30000)) {
		reader.gone.clear();
		const got = await reader.article('d', 0, 0, signal);
		const ms = Date.now() - started;
		if(got) {
			if(!got.equals(plain)) throw new Error('The article came back different');
			onstep('done', { ms, attempt });
			return;
		}
		if(ms > patience) throw new Error(`The server accepted the article but it did not become readable within ${Math.round(patience / 60000)} minutes. It may be blocking or renaming posts`);
		await sleep(wait, undefined, { signal });
	}
}

module.exports = { reach, tryPosting };
