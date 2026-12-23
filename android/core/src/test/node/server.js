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
	const { link } = await dmid.upload(Object.assign({
		file: process.argv[2], post: pool, read: [pool], posting: { from: 'a@b.invalid', groups: ['alt.binaries.test'] },
		verifyDelays: [5, 10]
	}, JSON.parse(process.argv[3])));
	pool.close();
	const text = typeof link === "string" ? link : dmid.link.format(link);
	const sealer = new dmid.Sealer(dmid.link.parse(text));
	const id = a => sealer.messageId(a[0], Number(a.slice(1)), 0);
	const answer = o => process.stdout.write(JSON.stringify(o) + '\n');
	answer({ link: text, port: mock.port });
	readline.createInterface({ input: process.stdin }).on('line', line => {
		const c = JSON.parse(line);
		for(const a of c.lose || []) mock.articles.delete(id(a));
		for(const a of c.damage || []) mock.articles.get(id(a)).body[1000] ^= 1;
		if(c.post) { // an article of the original's link: { type, index, attempt, text }
			const { type, index, attempt, text } = c.post, plain = Buffer.from(text), article = require('../../../../../lib/dmid/article');
			const raw = article.build(sealer, type, index, attempt, plain, { from: 'a@b.invalid', groups: ['a.b'] });
			mock.articles.set(sealer.messageId(type, index, attempt), { body: raw.subarray(raw.indexOf('\r\n\r\n') + 4) });
		}
		if('rate' in c) mock.opts.rate = c.rate;
		if('refuse' in c) mock.onbody = c.refuse ? () => c.refuse : null;
		answer(mock.count);
	}).on('close', () => process.exit(0));
})().catch(e => { console.error(e); process.exit(1); });
