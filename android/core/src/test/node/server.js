"use strict";

// Posts a file with the uploader of this repository to a mock news server, then
// obeys commands from the Kotlin tests: one JSON object per line on stdin, one
// answer per line on stdout.
// Usage: node server.js [<file> <upload options as JSON>]

const fs = require('fs');
const readline = require('readline');
const dmid = require('../../../../../lib/dmid');
const article = require('../../../../../lib/dmid/article');
const parity = require('../../../../../lib/dmid/parity');
const { makeRows } = require('../../../../../lib/dmid/rows');
const { uploadBytes } = require('../../../../../lib/dmid/poster');
const { writeTree, packPage, sha256 } = require('../../../../../lib/dmid/tree');
const { LibrariesVolume } = require('../../../../../lib/dmid/drive/libraries');
const { MockNntp } = require('../../../../../test/support/mock-nntp');

const posting = { from: 'a@b.invalid', groups: ['alt.binaries.test'] };

// What the server does with articles: a function for MockNntp.onpost.
function trouble(kind) {
	const seen = new Map(), first = id => { seen.set(id, (seen.get(id) || 0) + 1); return seen.get(id) === 1; };
	switch(kind) {
		case 'mixed': return id => first(id) ? { 1: 'drop-after', 3: 'drop-before', 5: 'refuse', 7: 'swallow' }[seen.size % 10] : undefined;
		case 'drop-after-once': return id => first(id) ? 'drop-after' : undefined;
		default: return kind ? () => kind : null;
	}
}

// Compares every article of a link with what this repository makes of the same file.
async function compare(mock, link, file) {
	const layout = new dmid.Layout(link, new dmid.Layout(link).rowsFor()), sealer = new dmid.Sealer(link), data = fs.readFileSync(file);
	const result = { same: 0, different: [], attempts: {} };
	const look = (type, index, plain) => {
		for(let a = 0; a < dmid.MAX_ATTEMPTS; a++) {
			const there = mock.articles.get(sealer.messageId(type, index, a));
			if(!there) continue;
			const raw = Buffer.concat([Buffer.from(there.head + '\r\n\r\n'), there.body]);
			if(raw.equals(article.build(sealer, type, index, a, plain, posting))) result.same++;
			else result.different.push(type + index);
			result.attempts[a] = (result.attempts[a] || 0) + 1;
		}
	};
	for(let g = 0; g < layout.groups; g++) {
		const chunk = i => data.subarray(i * link.cs, i * link.cs + layout.chunkLength(i));
		const chunks = Array.from({ length: layout.groupCount(g) }, (_, j) => chunk(layout.groupFirst(g) + j));
		const repair = parity.encode(chunks, link.gs, link.gp, layout.blockLength(g));
		for(const [type, index] of layout.groupArticles(g)) look(type, index, type === 'd' ? chunk(index) : repair[index % link.gp]);
	}
	if(layout.rows) for(let set = 0; set < layout.sets; set++) await makeRows(layout, set, async (g, column, count) => {
		const at = (layout.groupFirst(g) + column) * link.cs;
		return data.subarray(at, at + count * link.cs);
	}, async (type, index, plain) => look(type, index, plain));
	return result;
}

(async () => {
	const mock = await new MockNntp({ user: 'user', pass: 'p\u00e4ss word', maxConnections: 8 }).start();
	const server = dmid.config.checkServer({ host: '127.0.0.1', port: mock.port, tls: false, user: 'user', pass: 'p\u00e4ss word' });
	const how = pool => ({ post: pool, read: [pool], posting, verifyDelays: [5, 10] });
	const withPool = async fn => {
		const pool = new dmid.Pool(Object.assign({}, server, { connections: 2 }));
		try { return await fn(pool); } finally { pool.close(); }
	};
	const answer = o => process.stdout.write(JSON.stringify(o) + '\n');
	let text = null, sealer = null;
	if(process.argv[2]) {
		const { link } = await withPool(pool => dmid.upload(Object.assign({ file: process.argv[2] }, how(pool), JSON.parse(process.argv[3]))));
		text = dmid.link.format(link);
		sealer = new dmid.Sealer(link);
	}
	const key = dmid.library.createKey(), shelf = dmid.library.linkOf(key, 'Name in the link');
	const id = a => sealer.messageId(a[0], Number(a.slice(1)), 0);
	const sealers = new Map(), sealerOf = l => sealers.get(l) || sealers.set(l, new dmid.Sealer(dmid.link.parseEither(l))).get(l);
	const idsOf = list => new Set(list.map(([l, type, index, attempt]) => sealerOf(l).messageId(type, index, attempt)));
	answer({ link: text, port: mock.port });
	// One after the other, so that the answers come in the order of the commands.
	for await(const line of readline.createInterface({ input: process.stdin })) {
		const c = JSON.parse(line), more = {};
		for(const a of c.lose || []) mock.articles.delete(id(a));
		for(const a of c.damage || []) mock.articles.get(id(a)).body[1000] ^= 1;
		// Articles of the original's link, or of another one: { type, index, attempt, text or hex, link }
		const put = ({ link, type, index, attempt, text, hex }) => {
			const s = link ? new dmid.Sealer(dmid.link.parse(link)) : sealer, id = s.messageId(type, index, attempt);
			const raw = article.build(s, type, index, attempt, hex ? Buffer.from(hex, 'hex') : Buffer.from(text), { from: 'a@b.invalid', groups: ['a.b'] });
			mock.articles.set(id, { head: '', body: raw.subarray(raw.indexOf('\r\n\r\n') + 4) });
			mock.history.add(id);
		};
		for(const one of [c.post, ...c.postMore || []].filter(Boolean)) put(one);
		// What another device of the same person knows, posted by this repository's code: { link, entries, more, number }
		const putNote = ({ link, entries, more: rest = {}, number, attempts = 1 }) => {
			const l = dmid.link.parseSync(link), s = new dmid.Sealer(l);
			for(const n of [].concat(number)) for(let a = 0; a < attempts; a++) {
				const raw = article.build(s, 'n', n, a, dmid.diary.formatNote({ entries, more: rest }), posting), id = s.messageId('n', n, a);
				mock.articles.set(id, { head: '', body: raw.subarray(raw.indexOf('\r\n\r\n') + 4) });
				mock.history.add(id);
			}
		};
		if(c.note) putNote(c.note);
		// The same right before somebody else posts one under this number.
		if(c.rivalNote) {
			const first = new dmid.Sealer(dmid.link.parseSync(c.rivalNote.link)).messageId('n', c.rivalNote.number, 0);
			mock.onpost = id => {
				if(id !== first || mock.articles.has(id)) return;
				putNote(c.rivalNote);
				return 'refuse';
			};
		}
		// The same person's other device looks for news, and tells its own: { link, saved }, where saved is what it said the last time
		if(c.device) await withPool(async pool => {
			const { Diary } = dmid.diary, d = new Diary(c.device.saved && JSON.parse(c.device.saved));
			for(const [link, at, duration] of c.device.watched || []) d.watched({ link: dmid.link.parse(link), title: 'Seen elsewhere' }, at, duration);
			if(c.device.meet) more.said = await d.meet(dmid.link.parseSync(c.device.meet), { post: pool, read: [pool], posting, verifyDelays: [5, 10] });
			else more.said = await d.sync({ post: pool, read: [pool], posting, verifyDelays: [5, 10] });
			more.saved = JSON.stringify(d);
		});
		// Someone else posts a list of versions right before the next one comes under this number: { link, index, text }
		if(c.rival) {
			const { link, index } = c.rival, first = new dmid.Sealer(dmid.link.parse(link)).messageId('m', index, 0);
			mock.onpost = id => {
				if(id !== first || mock.articles.has(id)) return;
				for(const attempt of [0, 1, 2]) put(Object.assign({ type: 'm', attempt }, c.rival));
				return 'refuse';
			};
		}
		// Parts of a long list, which say these: they are named { link, sha256 } in the answer
		if(c.lists) more.lists = await withPool(async pool => {
			const out = [];
			for(const text of c.lists) {
				const { catalogue, hash } = await dmid.library.postList(text, how(pool));
				out.push({ link: dmid.link.format(catalogue), sha256: hash });
			}
			return out;
		});
		// A library with a list that says this, as this revision: { revision, text }
		if(c.publish) {
			const head = await withPool(pool => dmid.library.postCatalogue(key, c.publish.text, c.publish.revision, how(pool)));
			if(c.publish.revision !== head.revision) throw new Error(`published as ${head.revision}`);
			Object.assign(more, { library: dmid.link.formatLibrary(shelf), catalogue: dmid.link.format(head.catalogue) });
		}
		// A library with a folder of this computer and everything in it, as its owner publishes it. Again with what has changed in there: { dir, as }
		if(c.folder) more.library = await withPool(async pool => {
			const { curate } = dmid, file = c.folder.dir + '.json';
			if(!fs.existsSync(file)) {
				await curate.create(file, { title: 'Whole folders' });
				const l = await curate.load(file);
				curate.addFolder(l, file, c.folder.dir, c.folder.as);
				await curate.save(file, l);
			}
			await curate.publish(file, how(pool), { sizes: { big: 300000, pack: { bytes: 500000, files: 100 } } });
			return dmid.link.formatLibrary(curate.linkOf(await curate.load(file)));
		});
		// A library with a list of these: { revision, entries: [[path, name, size or null, time]], files }. It is written in small pages, so
		// that there are indexes above indexes. The files are one after the other in an upload where byte n is n * 7 modulo 256.
		if(c.tree) await withPool(async pool => {
			const total = c.tree.entries.reduce((n, e) => n + (e[2] || 0), 0), conn = how(pool);
			const link = total && await uploadBytes(Buffer.from(Uint8Array.from({ length: total }, (_, n) => n * 7)), { cs: 4096, gs: 8, gp: 2 }, conn);
			const post = async text => { const data = packPage(text); return { link: await dmid.library.postPage(data, conn), hash: sha256(data) }; };
			let at = 0;
			const all = c.tree.entries.map(([path, name, size, time]) => ({ path, name, folder: size === null, size: size || 0, time, link, offset: (at += size || 0) - (size || 0) }));
			const top = await writeTree(all, post, { sizes: { page: { least: 3, about: 5, most: 9, text: 1e6 }, index: { least: 2, about: 3, most: 5 } } });
			const text = dmid.library.formatCatalogue({ title: 'In pages', updated: 1798000000, details: [], files: (c.tree.files || []).map(f => Object.assign({}, f, { link: dmid.link.parse(f.link), details: [] })), folders: top });
			await dmid.library.postCatalogue(key, text, c.tree.revision, conn);
			Object.assign(more, { library: dmid.link.formatLibrary(shelf), upload: link && dmid.link.format(link), page: top && dmid.link.format(top.link) });
		});
		// What the drive of this repository shows of a library: [[path, size or null for a folder]]
		if(c.drive) more.drive = await withPool(async pool => {
			const volume = new LibrariesVolume([pool]), out = [], look = async (node, path) => {
				for(let from = 0;;) {
					const { entries, end } = await volume.list(node, from, 1000);
					for(const e of entries) {
						out.push([path + e.name, e.node.folder ? null : e.node.size]);
						if(e.node.folder) await look(e.node, path + e.name + '/');
					}
					if(end) return;
					from = entries[entries.length - 1].next;
				}
			};
			for(const link of c.drive) volume.add(link);
			await look(volume.root(), '');
			volume.close();
			return out;
		});
		// Articles of any link: [link, type, index, attempt]
		for(const id of idsOf(c.loseOf || [])) mock.articles.delete(id);
		if('rate' in c) mock.opts.rate = c.rate;
		if('latency' in c) mock.opts.latency = c.latency;
		if('refuse' in c) mock.onbody = c.refuse ? () => c.refuse : null;
		// An error line in place of these articles: { line, of: [[link, type, index, attempt]] }
		if(c.refuseSome) {
			const some = idsOf(c.refuseSome.of);
			mock.onbody = id => some.has(id) ? c.refuseSome.line : null;
		}
		if('trouble' in c) mock.onpost = trouble(c.trouble);
		// The same for some articles only: { what, of: [[link, type, index, attempt]] }
		if(c.troubleWith) {
			const some = idsOf(c.troubleWith.of);
			mock.onpost = id => some.has(id) ? c.troubleWith.what : undefined;
		}
		// As soon as there are so many articles, each answer takes this long: [stored, latency]
		if(c.slowFrom) mock.onpost = () => { if(mock.articles.size >= c.slowFrom[0]) mock.opts.latency = c.slowFrom[1]; };
		if('readOnly' in c) mock.opts.readOnly = c.readOnly;
		if('rewrite' in c) mock.rewriteId = c.rewrite ? id => id.replace('@', '-changed@') : null;
		if(c.outage) { // the server is gone, for so many milliseconds
			mock.server.close();
			mock.disconnectAll();
			setTimeout(() => mock.server.listen(mock.port, '127.0.0.1'), c.outage);
		}
		// What the tools of this repository make of a link
		if(c.compare) more.compare = await compare(mock, dmid.link.parse(c.compare.link), c.compare.file);
		if(c.read) await withPool(async pool => { // { link, to }: saves the file
			const reader = new dmid.Reader(dmid.link.parse(c.read.link), [pool]), out = fs.openSync(c.read.to, 'w');
			for await(const b of reader.stream(0, reader.link.xl - 1)) fs.writeSync(out, b);
			fs.closeSync(out);
			more.repaired = reader.stats.repaired;
		});
		if(c.check) more.check = await withPool(async pool => {
			const s = await dmid.survey(dmid.link.parse(c.check), [pool]);
			return { missing: s.missing.length, damaged: s.damaged.length, lost: s.lost.length };
		});
		if(c.versions) more.versions = await withPool(async pool => {
			const list = await dmid.versions.fetchList(dmid.link.parse(c.versions), [pool], true);
			return list && { text: list.text, copies: list.copies };
		});
		if(c.format) more.format = dmid.versions.formatList(dmid.versions.parseList(c.format));
		// Uploads a small version, and makes a list of it: { link, file, width, height, bitrate }
		if(c.addVersion) await withPool(async pool => {
			const { link, file, width, height, bitrate } = c.addVersion, l = dmid.link.parse(link);
			const made = await dmid.upload(Object.assign({ file, cs: 128000, gs: 1, gp: 2, name: 'made elsewhere.mp4' }, how(pool)));
			more.added = made.text;
			const before = await dmid.versions.fetchList(l, [pool], true);
			const list = { versions: [...before ? before.versions : [], { width, height, bitrate, link: made.link }], stills: before && before.stills, original: before ? before.original : { width: 1, height: 1, bitrate: 1, duration: 1 } };
			await dmid.versions.postList(new dmid.Placer(l, how(pool)), dmid.versions.formatList(list));
		});
		answer(Object.assign(more, mock.count, { stored: mock.articles.size, open: mock.sockets.size }));
	}
	process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
