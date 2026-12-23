"use strict";

// Posts a file with the uploader of this repository to a mock news server, then
// obeys commands from the Kotlin tests: one JSON object per line on stdin, one
// answer per line on stdout.
// Usage: node server.js <file> <upload options as JSON>

const readline = require('readline');
const dmid = require('../../../../../lib/dmid');
const { MockNntp } = require('../../../../../test/support/mock-nntp');

(async () => {
	const mock = await new MockNntp({ user: 'user', pass: 'p\u00e4ss word', maxConnections: 8 }).start();
	const server = dmid.config.checkServer({ host: '127.0.0.1', port: mock.port, tls: false, user: 'user', pass: 'p\u00e4ss word' });
	const pool = new dmid.Pool(server);
	const how = pool => ({ post: pool, read: [pool], posting: { from: 'a@b.invalid', groups: ['alt.binaries.test'] }, verifyDelays: [5, 10] });
	const { link } = await dmid.upload(Object.assign({ file: process.argv[2] }, how(pool), JSON.parse(process.argv[3])));
	pool.close();
	const key = dmid.library.createKey(), shelf = dmid.library.linkOf(key, 'Name in the link');
	const text = typeof link === "string" ? link : dmid.link.format(link);
	const sealer = new dmid.Sealer(dmid.link.parse(text));
	const id = a => sealer.messageId(a[0], Number(a.slice(1)), 0);
	const answer = o => process.stdout.write(JSON.stringify(o) + '\n');
	answer({ link: text, port: mock.port });
	readline.createInterface({ input: process.stdin }).on('line', async line => {
		const c = JSON.parse(line), more = {};
		for(const a of c.lose || []) mock.articles.delete(id(a));
		for(const a of c.damage || []) mock.articles.get(id(a)).body[1000] ^= 1;
		if(c.post) { // an article of the original's link: { type, index, attempt, text }
			const { type, index, attempt, text } = c.post, plain = Buffer.from(text), article = require('../../../../../lib/dmid/article');
			const raw = article.build(sealer, type, index, attempt, plain, { from: 'a@b.invalid', groups: ['a.b'] });
			mock.articles.set(sealer.messageId(type, index, attempt), { body: raw.subarray(raw.indexOf('\r\n\r\n') + 4) });
		}
		// A library with a list that says this, as this revision: { revision, text }
		if(c.publish) {
			const pool = new dmid.Pool(Object.assign({}, server, { connections: 2 }));
			const head = await dmid.library.postCatalogue(key, c.publish.text, c.publish.revision, how(pool));
			pool.close();
			if(c.publish.revision !== head.revision) throw new Error(`published as ${head.revision}`);
			Object.assign(more, { library: dmid.link.formatLibrary(shelf), catalogue: dmid.link.format(head.catalogue) });
		}
		// Articles of any link: [link, type, index, attempt]
		for(const [l, type, index, attempt] of c.loseOf || []) mock.articles.delete(new dmid.Sealer(dmid.link.parseEither(l)).messageId(type, index, attempt));
		if('rate' in c) mock.opts.rate = c.rate;
		if('refuse' in c) mock.onbody = c.refuse ? () => c.refuse : null;
		answer(Object.assign(more, mock.count));
	}).on('close', () => process.exit(0));
})().catch(e => { console.error(e); process.exit(1); });
