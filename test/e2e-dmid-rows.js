"use strict";

// DMID's extra rows end to end: uploads that lose more than their groups can repair
// are saved, checked, healed and given extra rows, against a mock news server.
// docs/dmid/PROTOCOL.md section 9. Run: node test/e2e-dmid-rows.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const dmid = require('../lib/dmid');
const article = require('../lib/dmid/article');
const { MockNntp } = require('./support/mock-nntp');

// Groups of 4 + 2 small articles: 100 groups are a table of 400 kB.
const CS = 1024, GS = 4, GP = 2, GROUP = CS * GS;
const posting = { from: 'test <test@example.com>', groups: ['alt.binaries.test'] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-rows-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

let names = 0;
const newName = ext => path.join(dir, `f${++names}${ext || '.bin'}`);
function makeFile(size) {
	const file = newName(), data = crypto.randomBytes(size);
	fs.writeFileSync(file, data);
	return { file, data };
}
// Runs fn with a mock server; everything opened through `pool` is closed after.
async function withServer(opts, fn) {
	const mock = await new MockNntp(opts).start(), open = [];
	const pool = (extra, o) => {
		const p = new dmid.Pool(mock.config(Object.assign({ connections: 8 }, extra)), Object.assign({ timeout: 2000 }, o));
		open.push(p);
		return p;
	};
	try { await fn(mock, pool); } finally {
		open.forEach(p => p.close());
		await mock.stop();
	}
}
const conn = (p, more) => Object.assign({ post: p, read: [p], posting, retryDelay: 5, verifyDelays: [5, 10] }, more);
const up = (p, file, more) => dmid.upload(conn(p, Object.assign({ file, cs: CS, gs: GS, gp: GP }, more)));
const sealers = new WeakMap(); // making one takes a moment
const sealerOf = link => sealers.get(link) || sealers.set(link, new dmid.Sealer(link)).get(link);
const idsOf = (link, type, index) => Array.from({ length: 5 }, (_, a) => sealerOf(link).messageId(type, index, a));
// Deletes everything in some lines of the table, or single articles: [type, index].
function lose(mock, link, rows, lines, single) {
	const l = new dmid.Layout(link, rows);
	for(const [type, index] of [...(lines || []).flatMap(line => [...l.groupArticles(line)]), ...(single || [])])
		for(const id of idsOf(link, type, index)) mock.articles.delete(id);
}
// Everything of an upload, as [type, index], in the order in which it is posted.
const everything = (link, rows) => {
	const l = new dmid.Layout(link, rows);
	return Array.from({ length: l.lines }, (_, line) => [...l.groupArticles(line)]).flat();
};
const isThere = (mock, link, type, index) => idsOf(link, type, index).some(id => mock.articles.has(id));
// Puts an article there, as anyone can who has the link.
function put(mock, link, type, index, content) {
	const s = new dmid.Sealer(link), id = s.messageId(type, index, 0), whole = article.build(s, type, index, 0, content, posting);
	mock.articles.set(id, { head: 'From: someone else', body: whole.subarray(whole.indexOf('\r\n\r\n') + 4) });
	mock.history.add(id);
}
const save = async (link, p, more, out) => {
	out = out || newName();
	const { onprogress, ...rest } = more || {}, steps = new Set();
	const r = await dmid.download(link, [p], out, Object.assign({ retryDelay: 5, onprogress: s => {
		steps.add(s.step);
		assert.ok(s.at <= s.size);
		if(onprogress) onprogress(s);
	} }, rest));
	const data = fs.readFileSync(out);
	assert.ok(!fs.existsSync(dmid.partFile(link, out)) && !fs.existsSync(dmid.partFile(link, out) + '.holes'), 'nothing is left behind');
	return { data, steps: [...steps], stats: r.stats, resumed: r.resumed };
};
const survey = (link, p, more) => dmid.survey(link, [p], null, null, more);

test('upload: gets one extra row for every 100 groups, posted after the rest', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 149 + 300), order = [];
	mock.onpost = id => { order.push(id); };
	const { link, articles, rows } = await up(pool(), file), l = new dmid.Layout(link, 2);
	assert.strictEqual(rows, 2);
	assert.strictEqual(articles, l.articles);
	assert.strictEqual(mock.articles.size, l.articles);
	assert.ok(everything(link, 2).every(([type, index]) => isThere(mock, link, type, index)));
	const first = new Set(everything(link, 0).map(([type, index]) => idsOf(link, type, index)[0]));
	assert.ok(order.slice(0, first.size - 20).every(id => first.has(id)) && order.slice(-l.extraArticles).filter(id => first.has(id)).length < 20, 'after the groups');
	const left = fs.readdirSync(dir).filter(f => f.startsWith(path.basename(file)));
	assert.deepStrictEqual(left, [path.basename(file), path.basename(file) + '.dmid']);
	assert.ok((await save(link, pool())).data.equals(data));
	const s = await survey(link, pool());
	assert.deepStrictEqual([s.layout.rows, s.missing.length, s.ok], [2, 0, 150]);
	// Whoever does not want them, or has a small file, gets none.
	for(const [groups, percent, expected] of [[150, 0, 0], [9, undefined, 0], [20, undefined, 1], [30, 10, 3]]) {
		const r = await up(pool(), makeFile(GROUP * groups).file, { rows: percent });
		assert.strictEqual(r.rows, expected);
		assert.strictEqual((await survey(r.link, pool())).layout.rows, expected);
	}
}));

test('download: whole groups that are gone come back with the extra rows', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 149 + 300), { link, rows } = await up(pool(), file), p = pool();
	// Also the last group, which is short, and some that groups can repair themselves.
	lose(mock, link, rows, [70, 149], [['d', 8], ['p', 5], ['d', 300], ['d', 301]]);
	const r = await save(link, p);
	assert.ok(r.data.equals(data));
	assert.deepStrictEqual(r.steps, ['get', 'check', 'rescue']);
	assert.strictEqual(r.stats.repaired, 4 + 1 + 3);
	// While watching, the damage is skipped as before.
	const parts = [];
	for await(const b of new dmid.Reader(link, [p]).stream(0, link.xl - 1, { fillLost: true })) parts.push(b);
	const seen = Buffer.concat(parts);
	assert.ok(seen.subarray(0, 70 * GROUP).equals(data.subarray(0, 70 * GROUP)) && seen.subarray(70 * GROUP, 71 * GROUP).every(x => x === 0));

	// Three groups are more than two extra rows can bring back, and that is known before all of it is read.
	lose(mock, link, rows, [100]);
	const out = newName(), body = mock.count.BODY;
	await assert.rejects(dmid.download(link, [pool()], out), /lost too much: 3 of 150 groups/);
	assert.ok(mock.count.BODY - body < 72 * (GS + GP), `read ${mock.count.BODY - body}`);
	const s = await survey(link, pool());
	assert.deepStrictEqual([s.damaged.length, s.rescue.length, s.lost.map(g => g.group)], [2, 0, [70, 100, 149]]);
}));

test('download: gaps in a large upload, and losses all over it', () => withServer({}, async (mock, pool) => {
	// 803 groups are three sets with three extra rows each.
	const { file, data } = makeFile(GROUP * 802 + CS * 2 + 77), { link, rows } = await up(pool(), file), all = everything(link, rows), kept = new Map(mock.articles);
	assert.strictEqual(rows, 3);
	const back = () => { for(const [id, a] of kept) mock.articles.set(id, a); };
	// A gap of nine groups takes three of each set.
	lose(mock, link, rows, Array.from({ length: 9 }, (_, i) => 400 + i));
	assert.ok((await save(link, pool())).data.equals(data));
	back();
	// The same length somewhere else, and in the middle of groups.
	for(const from of [crypto.randomInt(all.length - 9 * 6), 802 * 6 - 11]) {
		lose(mock, link, rows, [], all.slice(from, from + 8 * 6));
		assert.ok((await save(link, pool())).data.equals(data), `from ${from}`);
		back();
	}
	// 2% of all articles, wherever they are.
	lose(mock, link, rows, [], all.filter(() => Math.random() < .02));
	// Also three of one group, which is one more than it can repair.
	lose(mock, link, rows, [], [['d', 40], ['d', 41], ['p', 20]]);
	const r = await save(link, pool());
	assert.ok(r.data.equals(data));
	assert.ok(r.steps.includes('rescue'));
}));

test('download: goes on after a stop, also with parts missing or while they are brought back', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 150), { link, rows } = await up(pool(), file), p = pool();
	lose(mock, link, rows, [30], [['d', 480], ['d', 481], ['d', 482]]);
	const out = newName(), part = dmid.partFile(link, out), holes = part + '.holes';
	const until = async ready => {
		const ctl = new AbortController();
		await assert.rejects(dmid.download(link, [p], out, { signal: ctl.signal, onprogress: s => { if(ready(s)) ctl.abort(new Error('enough')); } }), /enough/);
	};
	await until(s => s.step === 'check');
	assert.ok(!fs.existsSync(holes));
	await until(s => s.step === 'get' && s.at > 50 * GROUP);
	assert.strictEqual(fs.readFileSync(holes, 'utf8'), '+120\n+121\n+122\n+123\n');
	// The last note was cut off by a power cut, and the file is shorter than the notes say.
	fs.appendFileSync(holes, '+24');
	fs.truncateSync(part, 30 * GROUP + CS * 2 + 5);
	await until(s => s.at > 100 * GROUP);
	assert.deepStrictEqual(fs.readFileSync(holes, 'utf8').split('\n').slice(4, 8), ['+24?', '-122', '-123', '+122']);
	await until(s => s.step === 'rescue' && s.done > 0 && s.done < s.total);
	const before = mock.count.BODY, r = await save(link, p, {}, out);
	assert.ok(r.data.equals(data));
	assert.strictEqual(r.resumed, link.xl);
	assert.ok(mock.count.BODY - before < 100, 'what is there already is not read again');

	// Someone removed the file, but not the notes next to it.
	fs.writeFileSync(dmid.partFile(link, newName()) + '.holes', '+1\n+2\n');
	assert.ok((await save(link, p, {}, path.join(dir, `f${names}.bin`))).data.equals(data));
	await dmid.download(link, [p], out + 'x', { signal: AbortSignal.abort(new Error('enough')) }).catch(() => {});
	fs.writeFileSync(dmid.partFile(link, out + 'x') + '.holes', '+1\n');
	await dmid.dropDownload(link, out + 'x');
	assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.startsWith(path.basename(out))), [path.basename(out)]);
}));

test('download: a stopped one goes on with whatever there is now', () => withServer({}, async (mock, pool) => { // cubic review 6501982138
	const { file, data } = makeFile(GROUP * 150), { link, rows } = await up(pool(), file), p = pool(), kept = new Map(mock.articles);
	const stopped = async () => { // with the parts of a group missing
		for(const [id, a] of kept) mock.articles.set(id, a);
		lose(mock, link, rows, [30]);
		const out = newName(), ctl = new AbortController();
		await assert.rejects(dmid.download(link, [p], out, { signal: ctl.signal, onprogress: s => { if(s.step === 'get' && s.at > 50 * GROUP) ctl.abort(new Error('enough')); } }), /enough/);
		return out;
	};
	// Someone has repaired the upload since. But all of its extra rows are gone.
	let out = await stopped();
	for(const [id, a] of kept) mock.articles.set(id, a);
	lose(mock, link, rows, [150, 151], [['d', 120], ['p', 3]]);
	let r = await save(link, pool(), {}, out);
	assert.ok(r.data.equals(data));
	assert.ok(r.resumed > 50 * GROUP);
	// They are gone, and the parts are still missing.
	out = await stopped();
	lose(mock, link, rows, [150, 151]);
	await assert.rejects(dmid.download(link, [pool()], out), /lost too much: 1 of 150 groups/);

	// Something is wrong with the notes about what is missing. Then nobody can tell the gaps from the file.
	out = await stopped();
	const holes = dmid.partFile(link, out) + '.holes', notes = fs.readFileSync(holes);
	notes[5] ^= 64;
	fs.writeFileSync(holes, notes);
	r = await save(link, p, {}, out);
	assert.ok(r.data.equals(data));
	assert.strictEqual(r.resumed, 0);
}));

test('download: what someone posts again in the meantime is used', () => withServer({}, async (mock, pool) => { // cubic review 6502199771
	const { file, data } = makeFile(GROUP * 150), { link, rows } = await up(pool(), file), kept = new Map(mock.articles);
	// Parts of the file, or one of them and the repair articles that bring back the rest.
	for(const still of [[], [['d', 120], ['d', 121]]]) {
		lose(mock, link, rows, [30]);
		let again = false;
		const r = await save(link, pool(), { onprogress: s => {
			if(again || s.at < link.xl) return;
			again = true; // all else is saved, and now these are looked for
			for(const [id, a] of kept) mock.articles.set(id, a);
			lose(mock, link, rows, [150, 151], still);
		} });
		assert.ok(again && r.data.equals(data));
		for(const [id, a] of kept) mock.articles.set(id, a);
	}
}));

test('download: an outage while parts are brought back is waited out, and more damage leads to another way', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 150), { link, rows } = await up(pool(), file);
	lose(mock, link, rows, [30]);
	// One article of the first extra row exists, but the server does not hand it over. Then it is damaged.
	const [first] = idsOf(link, 'x', 1), refuse = id => id === first ? '451 removed' : null;
	for(const damaged of [false, true]) {
		let dropped = 0, rescuing = false;
		if(damaged) mock.articles.set(first, { body: Buffer.from('=ybegin line=128 size=3 name=a\r\nabc\r\n=yend size=3 crc32=00000000\r\n') });
		mock.onbody = id => rescuing && dropped < 20 ? (dropped++, 'drop') : damaged ? null : refuse(id);
		const r = await save(link, pool({}, { maxTries: 1, maxConnectFailures: 1 }), { onprogress: s => { if(s.at === link.xl) rescuing = true; } });
		assert.ok(r.data.equals(data));
		assert.strictEqual(dropped, 20);
	}
}));

test('download: extra rows that belong to something else do not get into the file', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(GROUP * 150), { link } = await up(pool(), file, { rows: 0 }), other = Object.assign({}, link);
	// Someone posts extra rows for this link that they have made from another file.
	const l = new dmid.Layout(link, 2), { makeRows } = require('../lib/dmid/rows');
	await makeRows(l, 0, async (g, c, n) => crypto.randomBytes(n * CS), async (type, index, plain) => put(mock, other, type, index, Buffer.from(plain)));
	lose(mock, link, 0, [30]);
	const out = newName();
	await assert.rejects(dmid.download(link, [pool()], out), /does not belong to this file/);
	assert.ok(!fs.existsSync(out));
	const r = await dmid.heal(link, new dmid.Reader(link, [pool()]), conn(pool()));
	assert.strictEqual(r.restored, 0);
	assert.strictEqual(r.failed[0].error.name, 'ForeignRowsError');
	assert.strictEqual(r.failed.length, GS + GP);
}));

test('download: without extra rows, too much damage ends it as before', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(GROUP * 150), { link } = await up(pool(), file, { rows: 0 }), out = newName(), steps = [];
	lose(mock, link, 0, [30]);
	await assert.rejects(dmid.download(link, [pool()], out, { onprogress: s => steps.push(s.step) }), e => e.name === 'LostDataError' && /Part 121 cannot be recovered/.test(e.message));
	assert.ok(steps.every(s => s === 'get'));
	const s = await survey(link, pool());
	assert.deepStrictEqual([s.layout.rows, s.rescue.length, s.lost.length, s.ok], [0, 0, 1, 149]);
}));

test('heal: brings back whole groups and extra rows, from what is left on the server', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 449 + 300), { link, rows } = await up(pool(), file), p = pool(), all = everything(link, rows);
	for(const [lines, single] of [
		[[10, 20, 30, 449]], // whole groups, also the short last one
		[[450, 451, 452, 5]], // extra rows
		[[], all.filter(() => Math.random() < .02)],
		[[], [['p', 0], ['p', 1], ['d', 1], ['x', 0], ['y', 3]]]
	]) {
		lose(mock, link, rows, lines, single);
		const gone = all.filter(([type, index]) => !isThere(mock, link, type, index));
		const before = await survey(link, p);
		assert.deepStrictEqual([before.missing.length, before.lost.length], [gone.length, 0]);
		const phases = new Set(), r = await dmid.heal(link, new dmid.Reader(link, [p]), conn(p, { onprogress: s => phases.add(s.phase) }));
		assert.deepStrictEqual([r.restored, r.failed.length, r.skipped, r.lost.length], [gone.length, 0, 0, 0]);
		assert.deepStrictEqual([...phases], ['check', 'heal']);
		assert.ok(all.every(([type, index]) => isThere(mock, link, type, index)));
		assert.strictEqual((await survey(link, p, { rows })).ok, 450);
	}
	// What was posted is right: every article can be opened, and the file still comes out if it is needed.
	const s = await dmid.survey(link, [p], null, new dmid.Reader(link, [p]));
	assert.deepStrictEqual([s.missing.length, s.layout.rows], [0, rows]);
	lose(mock, link, rows, [100, 101, 450, 451]);
	assert.ok((await save(link, pool())).data.equals(data));
}));

test('heal: from the original file, nothing is beyond repair', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 150 + 17), { link, rows } = await up(pool(), file), p = pool(), all = everything(link, rows);
	lose(mock, link, rows, [], all.filter(() => Math.random() < .5));
	const r = await dmid.heal(link, new dmid.Reader(link, [p]), conn(p, { file }));
	assert.deepStrictEqual([r.failed.length, r.lost.length, r.skipped], [0, 0, 0]);
	const s = await dmid.survey(link, [p], null, new dmid.Reader(link, [p]));
	assert.deepStrictEqual([s.missing.length, s.layout.rows], [0, rows]);
	lose(mock, link, rows, [3, 4]);
	assert.ok((await save(link, pool())).data.equals(data));
	assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.startsWith(path.basename(file) + '.')), [path.basename(file) + '.dmid']);

	// Another file, even of the same size, is not taken for it.
	const wrong = makeFile(link.xl);
	await assert.rejects(dmid.heal(link, new dmid.Reader(link, [p]), conn(p, { file: wrong.file })), /is not the file that was uploaded/);
	await assert.rejects(dmid.heal(link, new dmid.Reader(link, [p]), conn(p, { file: makeFile(5).file })), /is not the file that was uploaded/);
	const count = mock.articles.size;
	await assert.rejects(dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, { file: wrong.file, rows: 5 })), /is not the file that was uploaded/);
	assert.strictEqual(mock.articles.size, count);
}));

test('a file that is changed while it is read, and then is as it was: nothing of that counts', () => withServer({}, async (mock, pool) => {
	// review 6502566386 P1
	const p = pool(), changed = { code: 'changed' };
	const swap = (file, data, time) => { // in place, as an editor can do it
		fs.writeFileSync(file, data, { flag: 'r+' });
		if(time) fs.utimesSync(file, time, time);
	};
	// Before the extra rows are made from it, and in the middle of it.
	for(const from of [0, 200]) {
		const { file, data } = makeFile(GROUP * 99 + from), time = new Date(Date.now() - 60000), other = Buffer.alloc(data.length, 1), before = mock.articles.size;
		fs.utimesSync(file, time, time);
		await assert.rejects(up(p, file, {
			onlink: async () => { if(!from) swap(file, other); },
			onprogress: s => { if(from && s.phase === 'post' && s.done === from) swap(file, other); }
		}), changed);
		assert.ok(mock.articles.size - before <= from + 20, `it ends at once: ${mock.articles.size - before}`);
		swap(file, data, time);
		const { link, rows } = await up(p, file);
		assert.strictEqual(rows, 1);
		assert.ok((await save(link, p)).data.equals(data));
		lose(mock, link, rows, [40]);
		assert.ok((await save(link, p)).data.equals(data), 'the extra rows are right too');
	}
	// The same when they are added later.
	const { file, data } = makeFile(GROUP * 100), { link } = await up(p, file, { rows: 0 }), time = fs.statSync(file).mtime;
	let once = false;
	await assert.rejects(dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, { file, onprogress: s => {
		if(s.phase !== 'rows' || once) return;
		once = true;
		swap(file, Buffer.alloc(data.length, 1));
	} })), changed);
	assert.ok(once);
	swap(file, data, time);
	await dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, { file }));
	lose(mock, link, 1, [40]);
	assert.ok((await save(link, p)).data.equals(data));
}));

test('heal: a file in which something has changed since is not used', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 450), { link, rows } = await up(pool(), file), p = pool(), was = /has changed since it was uploaded|is not the file that was uploaded/;
	const heal = () => dmid.heal(link, new dmid.Reader(link, [p]), conn(p, { file }));
	const changed = Buffer.from(data);
	changed[GROUP * 41 + 5] ^= 1;
	fs.writeFileSync(file, changed);
	// In a group that has lost something: with a repair article left, and with none.
	for(const gone of [[['d', 41 * GS + 3]], [['p', 82], ['p', 83], ['d', 41 * GS + 2]], [['p', 82]]]) {
		lose(mock, link, rows, [], gone);
		const { size } = mock.articles;
		await assert.rejects(heal(), was);
		assert.strictEqual(mock.articles.size, size, 'nothing wrong gets posted');
		await dmid.heal(link, new dmid.Reader(link, [p]), conn(p));
	}
	// In other groups that does not matter, but in extra rows it does.
	lose(mock, link, rows, [300, 301]);
	// Unless what has changed is among the few chunks that are picked at random to compare the file. Then
	// nothing is restored, so this has to be tried again: the next one would do it.
	// That is so about once in 130 times, so five in a row are no accident (cubic review 6517438633, comment 5063111678).
	let r;
	for(let tries = 0; !r && tries < 5; tries++) r = await heal().catch(e => assert.match(e.message, was));
	assert.ok(r, 'refused five times');
	assert.strictEqual(r.restored, 2 * (GS + GP));
	const l = new dmid.Layout(link, rows), row = [...Array(rows * l.sets).keys()].map(i => l.groups + i).find(line => l.setOf(line) === l.setOf(41));
	lose(mock, link, rows, [row]);
	const { size } = mock.articles;
	await assert.rejects(heal(), was);
	assert.strictEqual(mock.articles.size, size);
	assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.startsWith(path.basename(file) + '.')), [path.basename(file) + '.dmid']);
	fs.writeFileSync(file, data);
	assert.ok((await heal()).restored >= GS + GP);
	assert.strictEqual((await survey(link, p)).missing.length, 0);
}));

test('heal: with a limit on what to read, the most urgent comes first', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(GROUP * 150), { link, rows } = await up(pool(), file), p = pool();
	const gone = [['d', 40], ['p', 40], ['p', 41], ['d', 100]]; // groups 10, 20 and 25
	lose(mock, link, rows, [], gone);
	const heal = limit => dmid.heal(link, new dmid.Reader(link, [p]), conn(p, { limit }));
	let r = await heal(GROUP - 1);
	assert.deepStrictEqual([r.restored, r.skipped], [0, 3 * GROUP]);
	r = await heal(GROUP);
	assert.deepStrictEqual([r.restored, r.skipped, isThere(mock, link, 'p', 40)], [2, 2 * GROUP, true]);
	// A group that needs the extra rows is more urgent than any other, and costs more.
	lose(mock, link, rows, [], [['d', 200], ['d', 201], ['p', 100]]);
	r = await heal(150 * CS + GROUP);
	assert.deepStrictEqual([r.restored, r.rescue.length], [3, 1]);
	assert.ok(isThere(mock, link, 'd', 200) && !isThere(mock, link, 'd', 40) && r.skipped > 0);
	r = await heal(1e9);
	assert.deepStrictEqual([r.restored, r.skipped], [2, 0]);
	assert.strictEqual((await survey(link, p)).missing.length, 0);
}));

test('heal: damaged articles are found with a full check, and a server that takes nothing ends it', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 150), { link } = await up(pool(), file), p = pool(), l = new dmid.Layout(link, 2);
	const garbage = Buffer.from('=ybegin line=128 size=3 name=a\r\nabc\r\n=yend size=3 crc32=00000000\r\n');
	for(const line of [9, 151]) for(const [type, index] of l.groupArticles(line)) mock.articles.set(idsOf(link, type, index)[0], { body: garbage });
	assert.strictEqual((await survey(link, p)).missing.length, 0);
	const others = Array.from({ length: 5 }, (_, i) => ['d', 200 + i * GS]);
	lose(mock, link, 2, [], others);
	mock.onpost = () => 'refuse';
	const heal = more => dmid.heal(link, new dmid.Reader(link, [p]), conn(p, Object.assign({ full: true }, more)));
	await assert.rejects(heal(), /refused article/);
	await assert.rejects(heal({ file }), /refused article/);
	mock.onpost = null;
	// A single article that cannot be posted does not keep the others from being saved.
	const never = new Set(idsOf(link, 'p', 18));
	mock.onpost = id => never.has(id) ? 'refuse' : null;
	const r = await heal();
	assert.deepStrictEqual([r.missing.length, r.restored, r.failed.map(f => f.type + f.index)], [2 * (GS + GP) + 5, 2 * (GS + GP) + 4, ['p18']]);
	mock.onpost = null;
	assert.strictEqual((await heal()).restored, 1);
	assert.strictEqual((await dmid.survey(link, [p], null, new dmid.Reader(link, [p]))).missing.length, 0);
	lose(mock, link, 2, [9, 10]);
	assert.ok((await save(link, pool())).data.equals(data));
}));

test('extra rows can be added to an upload that has none', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 450 + 99), { link } = await up(pool(), file, { rows: 0 }), p = pool(), plain = new Map(mock.articles);
	for(const from of [{ file }, { journal: newName() }]) {
		for(const [id] of mock.articles) if(!plain.has(id)) { mock.articles.delete(id); mock.history.delete(id); }
		const phases = new Set(), r = await dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, Object.assign({ onprogress: s => phases.add(s.phase) }, from)));
		assert.deepStrictEqual([r.rows, r.posted, [...phases]], [3, r.layout.extraArticles, ['rows', 'post', 'verify']]);
		lose(mock, link, 3, [100, 101, 102, 103, 104, 105]);
		assert.ok((await save(link, pool())).data.equals(data));
		for(const [id, a] of plain) mock.articles.set(id, a);
		// Another time there is nothing left to do.
		assert.strictEqual((await dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, from))).posted, 0);
	}
	// More of them than before.
	const more = await dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, { file, rows: 2 }));
	assert.deepStrictEqual([more.rows, more.posted], [5, 2 * 2 * (GS + GP)]);
	assert.strictEqual((await survey(link, p)).layout.rows, 5);
	const small = await up(pool(), makeFile(GROUP * 3).file);
	await assert.rejects(dmid.addRows(small.link, new dmid.Reader(small.link, [p]), conn(p)), /too small for extra repair data/);
	assert.ok(!fs.readdirSync(dir).some(f => /rows|\.tmp/.test(f)));
}));

test('adding extra rows goes on where it was stopped', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 450), { link } = await up(pool(), file, { rows: 0 }), p = pool(), before = mock.articles.size;
	const run = (ready, more) => {
		const ctl = new AbortController();
		return dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, Object.assign({ file, signal: ctl.signal, onprogress: s => { if(ready && ready(s)) ctl.abort(new Error('enough')); } }, more)));
	};
	await assert.rejects(run(s => s.phase === 'rows' && s.done > 600), /enough/); // in the second of two sets
	assert.match(fs.readFileSync(file + '.dmid-rows', 'utf8'), /\nr 0 0\n$/);
	const reads = [], open = fs.promises.open;
	fs.promises.open = async (...a) => {
		const fd = await open(...a);
		if(a[0] === file) { const read = fd.read; fd.read = (...b) => { reads.push(b[3]); return read.apply(fd, b); }; }
		return fd;
	};
	try { await assert.rejects(run(s => s.phase === 'post' && s.done === 9), /enough/); } finally { fs.promises.open = open; }
	assert.ok(reads.filter(at => at % GROUP === 0).length < 300, 'the first set is not calculated again');
	assert.ok(mock.articles.size > before && mock.articles.size < before + 2 * 3 * (GS + GP), 'not all are posted yet');
	const r = await run();
	assert.strictEqual(mock.articles.size, before + r.layout.extraArticles);
	const kept = new Map(mock.articles);
	lose(mock, link, 3, [7, 8, 9, 10, 11, 12]);
	assert.ok((await save(link, pool())).data.equals(data));
	assert.ok(!fs.readdirSync(dir).some(f => /rows|\.tmp/.test(f)));
	for(const [id, a] of kept) mock.articles.set(id, a);

	// If only those of one set are gone, only the groups of that set are read.
	lose(mock, link, 3, [450, 452, 454]);
	const bodies = mock.count.BODY, one = await dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, { journal: newName() }));
	assert.deepStrictEqual([one.posted, mock.articles.size], [3 * (GS + GP), before + r.layout.extraArticles]);
	assert.ok(mock.count.BODY - bodies < 230 * GS, `read ${mock.count.BODY - bodies} of ${450 * GS} parts`);
	lose(mock, link, 3, [8, 10, 12]);
	assert.ok((await save(link, pool())).data.equals(data));

	// The file is not the same any more, so what was calculated from it is not used.
	const second = await up(pool(), makeFile(GROUP * 120).file, { rows: 0 }), own = second.linkFile.replace(/\.dmid$/, '');
	const ctl = new AbortController();
	await assert.rejects(dmid.addRows(second.link, new dmid.Reader(second.link, [p]), conn(p, { file: own, signal: ctl.signal, onprogress: s => { if(s.phase === 'post') ctl.abort(new Error('enough')); } })), /enough/);
	fs.writeFileSync(own + '.dmid-rows.tmp', Buffer.alloc(fs.statSync(own + '.dmid-rows.tmp').size));
	fs.utimesSync(own, new Date(1e12), new Date(1e12));
	await dmid.addRows(second.link, new dmid.Reader(second.link, [p]), conn(p, { file: own }));
	lose(mock, second.link, 2, [1, 2]);
	assert.ok((await save(second.link, pool())).data.equals(fs.readFileSync(own)));
}));

test('upload: goes on where it was stopped, also while extra rows are calculated or posted', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 450), journal = file + '.dmid-upload', l = new dmid.Layout({ xl: data.length, cs: CS, gs: GS, gp: GP }, 3);
	const stopWhen = async (ready, more) => {
		const ctl = new AbortController();
		mock.onpost = (id, n) => { if(ready(n)) ctl.abort(new Error('enough')); };
		await assert.rejects(up(pool(), file, Object.assign({ signal: ctl.signal }, more)), /enough/);
		mock.onpost = null;
	};
	const posted = l.articles - l.extraArticles;
	await stopWhen(n => n >= posted - 200);
	assert.match(fs.readFileSync(journal, 'utf8'), /^\{.*"rows":3\}\n/);
	assert.ok(fs.existsSync(journal + '.tmp'));
	const count = mock.count.POST;
	await stopWhen(n => n >= count + 200 + 9);
	const size = mock.articles.size;
	assert.ok(size > posted && size < l.articles, `${size} of ${l.articles}`);
	assert.strictEqual((fs.readFileSync(journal, 'utf8').match(/^r \d 0$/gm) || []).length, 2, 'each set is calculated once');
	const { link, rows } = await up(pool(), file, { rows: 9 }); // what was begun counts
	assert.strictEqual(rows, 3);
	assert.strictEqual(mock.articles.size, l.articles);
	assert.ok(!fs.existsSync(journal) && !fs.existsSync(journal + '.tmp'));
	lose(mock, link, 3, [7, 8, 9, 10, 11, 12]);
	assert.ok((await save(link, pool())).data.equals(data));

	// The file with the rows is gone, or cut off: they are calculated again.
	const second = makeFile(GROUP * 120), notes = second.file + '.dmid-upload';
	for(const spoil of [() => fs.rmSync(notes + '.tmp'), () => fs.truncateSync(notes + '.tmp', 100)]) {
		const ctl = new AbortController();
		mock.onpost = id => { if(fs.existsSync(notes) && /^r 0 0$/m.test(fs.readFileSync(notes, 'utf8'))) ctl.abort(new Error('enough')); };
		await assert.rejects(up(pool(), second.file, { signal: ctl.signal }), /enough/);
		spoil();
	}
	mock.onpost = null;
	const again = await up(pool(), second.file);
	lose(mock, again.link, again.rows, [50, 51]);
	assert.ok((await save(again.link, pool())).data.equals(second.data));

	// The same, but then it is stopped again before all of them are there. What the notes said about the lost file does not count any more.
	const fourth = makeFile(GROUP * 450), last = fourth.file + '.dmid-upload', open = fs.promises.open;
	const stop = new AbortController();
	mock.onpost = () => { if(fs.existsSync(last) && /^r 1 0$/m.test(fs.readFileSync(last, 'utf8'))) stop.abort(new Error('enough')); };
	await assert.rejects(up(pool(), fourth.file, { signal: stop.signal }), /enough/);
	mock.onpost = null;
	fs.rmSync(last + '.tmp');
	fs.promises.open = async (...a) => {
		const fd = await open(...a);
		if(!/\.tmp$/.test(a[0])) return fd;
		const { write, datasync } = fd;
		let sets = 0;
		fd.datasync = async () => { await datasync.call(fd); sets++; };
		fd.write = async (...b) => {
			if(sets) throw new Error('enough');
			return write.apply(fd, b);
		};
		return fd;
	};
	try { await assert.rejects(up(pool(), fourth.file), /enough/); } finally { fs.promises.open = open; }
	const whole = await up(pool(), fourth.file);
	lose(mock, whole.link, 3, [7, 9, 11]); // of the second set
	assert.ok((await save(whole.link, pool())).data.equals(fourth.data));

	// One that was begun before there were extra rows gets them, too.
	const third = makeFile(GROUP * 120), ctl = new AbortController(), begun = mock.count.POST;
	mock.onpost = (id, n) => { if(n > begun + 100) ctl.abort(new Error('enough')); };
	await assert.rejects(up(pool(), third.file, { signal: ctl.signal, rows: 0 }), /enough/);
	mock.onpost = null;
	const old = third.file + '.dmid-upload';
	fs.writeFileSync(old, fs.readFileSync(old, 'utf8').replace(',"rows":0', ''));
	assert.strictEqual((await up(pool(), third.file)).rows, 2);
}));

test('upload: a problem with the extra rows ends it, and it can go on', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 150), open = fs.promises.open;
	fs.promises.open = async (...a) => {
		const fd = await open(...a);
		if(/\.tmp$/.test(a[0])) fd.write = async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); };
		return fd;
	};
	try { await assert.rejects(up(pool(), file), e => e.code === 'ENOSPC'); } finally { fs.promises.open = open; }
	assert.ok(!fs.existsSync(file + '.dmid'));
	fs.rmSync(file + '.dmid-upload.tmp'); // Windows has given it all of its room already
	const statfs = fs.promises.statfs;
	fs.promises.statfs = async () => ({ blocks: 10, bavail: 1, bsize: 4096 });
	try { await assert.rejects(up(pool(), file), /Not enough space in .*the extra repair data needs/); } finally { fs.promises.statfs = statfs; }
	const { link } = await up(pool(), file);
	lose(mock, link, 2, [1, 2]);
	assert.ok((await save(link, pool())).data.equals(data));
}));

test('check: a server that cannot be reached is an error, also when looking for extra rows', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(GROUP * 150), { link } = await up(pool(), file), p = pool();
	const closed = net.createServer().listen(0, '127.0.0.1');
	await new Promise(r => closed.on('listening', r));
	const { port } = closed.address();
	await new Promise(r => closed.close(r));
	const away = () => pool({ port }, { maxConnectFailures: 1, maxTries: 1 });
	await assert.rejects(dmid.survey(link, [away()]), e => e.kind === 'network');
	await assert.rejects(dmid.addRows(link, new dmid.Reader(link, [away()]), conn(p, { read: [away()] })), e => e.kind === 'network');
	// With all of it on the other server, that does not matter.
	const s = await dmid.survey(link, [away(), p]);
	assert.deepStrictEqual([s.layout.rows, s.missing.length], [2, 0]);
	// But what is on none of the others may be on this one.
	lose(mock, link, 2, [150, 151]);
	await assert.rejects(dmid.addRows(link, new dmid.Reader(link, [p]), conn(p, { read: [away(), p] })), e => e.kind === 'network');
	lose(mock, link, 2, [30]);
	await assert.rejects(dmid.survey(link, [away(), p]), e => e.kind === 'network');
}));

// ------------------------------------------------- looking after a link as a whole

// Posts a list of small versions for a file: another upload as its 480p version, and still pictures.
async function addSmall(p, link) {
	const small = await up(p, makeFile(GROUP * 20).file), stills = await up(p, makeFile(3000).file, { gs: 1 });
	const text = dmid.versions.formatList({
		versions: [{ width: 854, height: 480, bitrate: 900000, link: small.link }],
		stills: { every: 10, width: 240, height: 136, at: [0, 1000, 3000], link: stills.link }, original: { width: 3840, height: 2160, bitrate: 1e8, duration: 100 }
	});
	await dmid.versions.postList(new dmid.Placer(link, conn(p)), text);
	return { small: small.link, stills: stills.link };
}

test('looking after an upload: all that belongs to it is checked and repaired', () => withServer({}, async (mock, pool) => {
	const { file } = makeFile(GROUP * 150), p = pool(), { link } = await up(p, file), { small, stills } = await addSmall(p, link);
	const all = [[link, 2], [small, 1], [stills, 0]].reduce((n, [l, rows]) => n + new dmid.Layout(l, rows).articles, 3);
	const parts = new Set(), look = more => dmid.care.lookAfter(link, conn(p), Object.assign({ onprogress: s => parts.add(s.what) }, more));
	const fine = { articles: all, missing: 0, restored: 0, lost: [], skipped: 0, unread: 0, unknown: 0, problem: undefined, rows: 2, usual: 2 };
	assert.deepStrictEqual(await look(), fine);
	assert.deepStrictEqual([...parts], ['', '480p version', 'still pictures']);

	// Whatever goes missing comes back.
	const damage = () => {
		lose(mock, link, 2, [20], [['m', 0]].slice(1));
		lose(mock, small, 1, [3], [['y', 1]]);
		lose(mock, stills, 0, [], [['d', 1]]);
		mock.articles.delete(new dmid.Sealer(link).messageId('m', 0, 1));
		return GS + GP + GS + GP + 1 + 1 + 1;
	};
	let gone = damage();
	assert.deepStrictEqual(await dmid.care.lookAfter(link, { read: [p] }), Object.assign({}, fine, { missing: gone }), 'without posting');
	assert.deepStrictEqual(await look(), Object.assign({}, fine, { missing: gone, restored: gone }));
	assert.deepStrictEqual(await look(), fine);

	// Too much of it: with the original, that does not matter either.
	lose(mock, link, 2, [20, 21, 22]);
	gone = 3 * (GS + GP);
	assert.deepStrictEqual(await look(), Object.assign({}, fine, { missing: gone, lost: [{ what: '', groups: 3, of: 150 }] }));
	// Something else that has got the name of the original is not used, but what can be done without is.
	lose(mock, small, 1, [], [['p', 2]]);
	const r = await look({ file: makeFile(link.xl).file });
	assert.match(r.problem, /is not the file that was uploaded/);
	assert.deepStrictEqual([r.missing, r.restored, r.lost.length], [gone + 1, 1, 1]);
	assert.match((await look({ file: file + '.gone' })).problem, /ENOENT/);
	assert.deepStrictEqual(await look({ file }), Object.assign({}, fine, { missing: gone, restored: gone }));

	// No more is read than allowed. What is left over is said.
	lose(mock, link, 2, [20]);
	lose(mock, small, 1, [], [['d', 5]]);
	const limited = await look({ limit: GROUP, samples: 0 });
	assert.deepStrictEqual([limited.missing, limited.restored, limited.skipped > 100 * CS], [GS + GP + 1, 1, true]);
	assert.strictEqual((await look()).restored, GS + GP);

	// Without the usual extra rows, that is what it says.
	const old = await up(p, makeFile(GROUP * 150).file, { rows: 0 }), o = await dmid.care.lookAfter(old.link, conn(p));
	assert.deepStrictEqual([o.rows, o.usual], [0, 2]);
	const ctl = new AbortController();
	await assert.rejects(look({ signal: ctl.signal, onprogress: () => ctl.abort(new Error('enough')) }), /enough/);
}));

test('looking after an upload: a server that claims to have what it cannot deliver is found out', () => withServer({}, async (mock, pool) => {
	const { file, data } = makeFile(GROUP * 30), p = pool(), { link } = await up(p, file), l = new dmid.Layout(link, 1);
	// Two groups are there according to the server, but their articles cannot be read.
	const bad = new Set([4, 5, 30].flatMap(line => [...l.groupArticles(line)]).slice(0, 14).flatMap(([type, index]) => idsOf(link, type, index)[0]));
	mock.onbody = id => bad.has(id) ? '430 no such article' : null;
	assert.strictEqual((await survey(link, p)).missing.length, 0);
	let found = await dmid.care.lookAfter(link, { read: [p] }, { samples: 10000 });
	assert.ok(found.unread >= 12 && found.unread <= 14 && found.missing === found.unread, `${found.unread} of 14`);
	// What is found is posted anew, under the next number.
	for(let i = 0, restored = 0; restored < 14 && i < 20; i++) restored += (found = await dmid.care.lookAfter(link, conn(p), { samples: 10000, file })).restored;
	assert.deepStrictEqual([found.unread, found.problem], [found.restored, undefined]);
	assert.ok((await save(link, pool())).data.equals(data));
	const s = await dmid.survey(link, [p], null, new dmid.Reader(link, [p]));
	assert.strictEqual(s.missing.length, 0);
	// By default a check reads only a few.
	const before = mock.count.BODY;
	await dmid.care.lookAfter(link, conn(p));
	assert.ok(mock.count.BODY - before <= 16 * 5 + 40, `${mock.count.BODY - before}`); // up to 5 numbers of each, and the list
}));

test('looking after an upload: what the server will not hand over is not known to be fine', () => withServer({}, async (mock, pool) => {
	// It says that they exist, and has a problem when asked for them. review 6502566386 P2
	const p = pool({}, { maxTries: 1, bodyDepth: 1 }), { link } = await up(pool(), makeFile(GROUP * 30).file);
	const bad = new Set([['d', 1], ['p', 4], ['x', 2]].map(([type, index]) => idsOf(link, type, index)[0])), all = conn(p);
	mock.onbody = id => bad.has(id) ? '503 try again later' : null;
	const some = { samples: 100000 }; // all of them, as good as always
	for(const c of [all, { read: [p] }]) {
		const r = await dmid.care.lookAfter(link, c, some);
		assert.deepStrictEqual([r.missing, r.unread, r.unknown], [0, 0, 3]);
		assert.match(r.problem, /503 try again later/);
	}
	const s = await dmid.survey(link, [p], null, null, some);
	assert.deepStrictEqual([s.missing.length, s.unknown.length, s.ok], [0, 3, 28]);
	mock.onbody = null;
	const r = await dmid.care.lookAfter(link, all, some);
	assert.deepStrictEqual([r.unknown, r.problem], [0, undefined]);
}));

test('looking after a library: its list, the covers and all files', () => withServer({}, async (mock, pool) => {
	const p = pool(), key = dmid.library.createKey(), link = dmid.library.linkOf(key), files = [];
	for(let i = 0; i < 3; i++) {
		const { link: own } = await up(p, makeFile(GROUP * 30).file), cover = await up(p, makeFile(2000).file, { gs: 8 });
		files.push({ title: `File ${i}`, link: own, cover: cover.link, details: [], duration: 0 });
	}
	const { small } = await addSmall(p, files[1].link);
	const text = dmid.library.formatCatalogue({ title: 'All', updated: 1798000000, cover: null, details: [], files });
	const head = await dmid.library.postCatalogue(key, text, 0, conn(p));
	const parts = new Set(), look = more => dmid.care.lookAfter(link, conn(p), Object.assign({ onprogress: s => parts.add(s.what) }, more));
	let r = await look();
	assert.deepStrictEqual([r.missing, r.restored, r.problem, r.rows], [0, 0, undefined, undefined]);
	assert.deepStrictEqual([...parts], ['list of the library', 'covers', '"File 0"', '"File 1"', '"File 1", 480p version', '"File 1", still pictures', '"File 2"']);

	mock.articles.delete(new dmid.Sealer(link).messageId('h', head.revision, 2));
	lose(mock, head.catalogue, 0, [], [['d', 0]]);
	lose(mock, files[2].cover, 0, [], [['d', 1], ['p', 0]]);
	lose(mock, files[0].link, 1, [7]);
	lose(mock, small, 1, [], [['x', 0]]);
	lose(mock, files[1].link, 1, [1, 2]);
	r = await look();
	assert.deepStrictEqual([r.missing, r.restored], [1 + 1 + 2 + 6 + 1 + 12, 1 + 1 + 2 + 6 + 1]);
	assert.deepStrictEqual(r.lost, [{ what: '"File 1"', groups: 2, of: 30 }]);
	// All covers together may not read more than allowed either. How many uploads there are is
	// known before the first of them is checked. cubic review 6501982138
	for(const f of files) lose(mock, f.cover, 0, [], [['d', 0]]);
	r = await look({ limit: 5000, samples: 0, skip: () => true }); // each repair reads two parts
	assert.deepStrictEqual([r.missing, r.restored, r.skipped], [3, 2, 2 * CS]);
	assert.strictEqual((await look({ skip: () => true })).restored, 1);
	// What the check has found is repaired, even if a second look would not have found it.
	const bad = new dmid.Sealer(files[0].cover).messageId('d', 1, 0);
	let asked = 0;
	mock.onbody = id => id === bad && !asked++ ? '430 no such article' : null;
	r = await look({ samples: 10000, skip: () => true });
	mock.onbody = null;
	assert.deepStrictEqual([r.missing, r.unread, r.restored], [1, 1, 1]);
	for(const [own, count] of [[link, 1 + 3 + 3 + 2], [files[1].link, 3], [files[0].link, 1]]) {
		let said = 0, seen = 0;
		await dmid.care.visit(own, [p], { begin(n) { assert.strictEqual(seen, 0); said = n; }, upload() { seen++; }, copies() {}, covers(all) { seen += all.length; } });
		assert.deepStrictEqual([said, seen], [count, count]);
	}
	// Files that are looked after by themselves can be left out.
	const skipped = dmid.link.id(files[1].link);
	assert.deepStrictEqual((await look({ skip: own => dmid.link.id(own) === skipped })).lost, []);
}));

// --------------------------------------------------------- the command line tool

const cli = (config, args) => new Promise(resolve => {
	execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), ...args, '--config', config], { cwd: dir, env: Object.assign({}, process.env, { DMID_HOST: '' }) },
		(e, stdout, stderr) => resolve({ code: e ? e.code : 0, out: stdout, err: stderr }));
});

test('command line: post, check, heal, get and rows', () => withServer({}, async mock => {
	const config = newName('.json');
	fs.writeFileSync(config, JSON.stringify({ servers: [mock.config({ connections: 8 })], post: { groups: ['alt.binaries.test'] } }));
	const { file, data } = makeFile(GROUP * 150), layout = ['--chunk-size', String(CS), '--group-size', String(GS), '--parity', String(GP)];
	let r = await cli(config, ['post', file, ...layout]);
	assert.strictEqual(r.code, 0, r.err);
	const text = r.out.trim(), link = dmid.link.parse(text);
	assert.match((await cli(config, ['info', text])).out, /any 2 whole groups out of 150/);

	lose(mock, link, 2, [40, 41]);
	r = await cli(config, ['check', text]);
	assert.strictEqual(r.code, 1);
	assert.match(r.out, /2 of 150 groups have lost more than their own .* extra repair data can still bring them back/);
	r = await cli(config, ['get', text, '-o', newName()]);
	assert.strictEqual(r.code, 0, r.err);
	assert.ok(fs.readFileSync(path.join(dir, `f${names}.bin`)).equals(data));
	assert.match(r.err, /8 missing parts were repaired/);
	r = await cli(config, ['heal', text]);
	assert.deepStrictEqual([r.code, /Re-posted 12 articles/.test(r.out)], [0, true], r.out + r.err);

	lose(mock, link, 2, [40, 41, 42]);
	r = await cli(config, ['check', text]);
	assert.strictEqual(r.code, 2);
	assert.match(r.out, /3 of 150 groups have lost more than can be repaired/);
	r = await cli(config, ['heal', text]);
	assert.deepStrictEqual([r.code, /file/.test(r.out)], [2, true], r.out);
	r = await cli(config, ['heal', text, file]);
	assert.deepStrictEqual([r.code, /Re-posted 18 articles/.test(r.out)], [0, true], r.out + r.err);
	assert.strictEqual((await cli(config, ['check', text])).code, 0);

	// An upload without them, and one that is given some later.
	const other = makeFile(GROUP * 150);
	r = await cli(config, ['post', other.file, '--rows', '0', ...layout]);
	const second = r.out.trim();
	assert.strictEqual((await survey(dmid.link.parse(second), new dmid.Pool(mock.config()))).layout.rows, 0);
	r = await cli(config, ['rows', second, other.file]);
	assert.strictEqual(r.code, 0, r.err);
	assert.match(r.out, /Posted 12 articles\. Any 2 of 150 groups can now go missing/);
	r = await cli(config, ['rows', second]);
	assert.match(r.out, /already has 2 extra rows/);
	assert.strictEqual((await cli(config, ['post', other.file, '--rows', 'many'])).code, 64);
	assert.strictEqual((await cli(config, ['rows'])).code, 64);
}));
