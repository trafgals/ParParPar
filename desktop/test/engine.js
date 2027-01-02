"use strict";

// The app's engine against a mock news server: uploads, downloads, libraries,
// and going on after a stop. Also its settings, and finding video players. Needs
// no Electron, and ffmpeg for two tests only.
// Run: node desktop/test/engine.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const { Engine } = require('../engine/engine');
const dmid = require('../engine/dmid');
const { Settings } = require('../settings');
const players = require('../players');
const { notice } = require('../notices');
const { MockNntp } = require('../../test/support/mock-nntp');
const { fakeFfmpeg } = require('../../test/support/fake-ffmpeg');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-engine-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const noFake = process.platform === 'win32' && 'the stand-in for ffmpeg does not start on Windows';
const noFfmpeg = spawnSync(process.env.DMID_FFMPEG || 'ffmpeg', ['-version']).error && 'ffmpeg is not installed';
if(process.env.DMID_REQUIRE_FFMPEG) assert.ok(!noFfmpeg, 'ffmpeg has to be there');
// Makes a file with ffmpeg.
function draw(...args) {
	const made = spawnSync(process.env.DMID_FFMPEG || 'ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', ...args], { encoding: 'utf8' });
	assert.strictEqual(made.status, 0, made.stderr);
}
const none = { DMID_FFMPEG: path.join(root, 'no', 'ffmpeg') };
const quick = { retryDelay: 5, verifyDelays: [5, 10], cs: 4096, gs: 8 };

let names = 0;
const folder = () => { const d = path.join(root, 'd' + ++names); fs.mkdirSync(d); return d; };
function makeFile(dir, size, name) {
	const file = path.join(dir, name || `f${++names}.bin`), data = crypto.randomBytes(size);
	fs.writeFileSync(file, data);
	return { file, data };
}

// An engine with its own folder, and what it says about itself.
async function begin(mock, dir, more = {}) {
	const settings = more.settings || Object.assign({ servers: [{ host: '127.0.0.1', port: mock.port, tls: false, connections: more.connections || 6 }], post: { groups: ['alt.binaries.test'] }, small: false, parity: 3 }, more.set);
	const e = new Engine(dir, { env: more.env || none, how: Object.assign({}, quick, more.how), wait: more.wait, drive: more.drive, paste: more.paste, every: more.every, quiet: more.quiet, log: t => { e.lastLog = t; } });
	e.seen = [];
	e.on('event', (name, value) => e.seen.push([name, value]));
	e.settingsForTest = settings;
	Object.assign(e, await e.start(settings));
	return e;
}
async function until(what, ok, ms = 15000) {
	for(const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
		const r = await ok();
		if(r) return r;
	}
	throw new Error(`gave up waiting until ${what}`);
}
const job = (e, id) => e.list().find(j => j.id === id);
const over = (e, id) => until('the job is over', () => ['done', 'failed'].includes((job(e, id) || {}).state) && job(e, id));

async function withMock(opts, fn) {
	const mock = await new MockNntp(opts).start(), open = [];
	try { await fn(mock, async (...args) => { const e = await begin(mock, ...args); open.push(e); return e; }); } finally {
		for(const e of open) if(!e.stopped) await e.stop();
		await mock.stop();
	}
}
const readable = (dir, name) => fs.readFileSync(path.join(dir, name));

test('upload and download: the file comes back identical, and both are in the list', () => withMock({}, async (mock, start) => {
	const dir = folder(), { file, data } = makeFile(dir, 200000, 'heron.mkv'), e = await start(folder());
	const [found] = await e.examine([dir]);
	assert.deepStrictEqual([found.file, found.size, found.video, found.uploaded], [file, 200000, true, null]);
	const [id] = await e.upload([found]);
	const done = await over(e, id);
	assert.deepStrictEqual([done.state, done.name, done.error], ['done', 'heron.mkv', undefined]);
	assert.strictEqual(fs.readFileSync(file + '.dmid', 'utf8').trim(), done.link);
	assert.strictEqual(dmid.link.parse(done.link).gp, 3);
	assert.ok(!fs.existsSync(file + '.dmid-upload'));
	assert.ok(e.seen.some(([name, v]) => name === 'ended' && v.id === id));
	assert.deepStrictEqual(e.seen.filter(([name]) => name === 'status').pop()[1], { working: 0, waiting: 0, done: 0 });

	const to = folder(), got = await over(e, await e.download({ link: done.link }, to));
	assert.deepStrictEqual([got.state, got.file], ['done', path.join(to, 'heron.mkv')]);
	assert.ok(readable(to, 'heron.mkv').equals(data));
	// The same again gets a name of its own.
	const again = await over(e, await e.download({ link: done.link }, to));
	assert.strictEqual(again.name, 'heron (2).mkv');
	assert.ok(readable(to, 'heron (2).mkv').equals(data));

	// A file that is uploaded already is not sent again unless someone asks for it.
	assert.strictEqual((await e.examine([file]))[0].uploaded, done.link);
	const refused = await over(e, (await e.upload([{ file }]))[0]);
	assert.deepStrictEqual([refused.state, refused.error], ['failed', 'This file has been uploaded already.']);
	await e.remove(refused.id);
	const second = await over(e, (await e.upload([{ file, again: true }]))[0]);
	assert.strictEqual(second.state, 'done', second.error);
	assert.notStrictEqual(second.link, done.link);
	assert.strictEqual(fs.readFileSync(file + '.dmid.old', 'utf8').trim(), done.link, 'the first link is not lost');
	await e.clear('upload');
	assert.deepStrictEqual(e.list().map(j => j.kind), ['download', 'download']);
	assert.ok(fs.existsSync(file) && fs.existsSync(file + '.dmid'), 'only the entries are gone');
}));

test('download: a file from a folder of a library, which shares its upload with others', () => withMock({}, async (mock, start) => {
	const dir = folder(), own = path.join(dir, 'Papers'), e = await start(folder());
	fs.mkdirSync(own);
	const [a, b] = [makeFile(own, 30000, 'atlas.pdf'), makeFile(own, 50000, 'birds.pdf')], old = new Date(Date.now() - 100000);
	for(const { file } of [a, b]) fs.utimesSync(file, old, old);
	const lib = path.join(dir, 'archive.json');
	await dmid.curate.create(lib, { title: 'Archive' });
	const l = await dmid.curate.load(lib);
	dmid.curate.addFolder(l, lib, own);
	await dmid.curate.save(lib, l);
	await e.libraryOpen(lib);
	const published = await over(e, await e.libraryPublish(lib));
	assert.strictEqual(published.state, 'done', published.error);
	const { id: shelf } = e.server.open(dmid.link.formatLibrary(dmid.curate.linkOf(await dmid.curate.load(lib))));
	const open = async name => (await (await fetch(`${e.url}api/folder/${shelf}/${encodeURIComponent(`Papers/${name}`)}`, { method: 'POST' })).json()).id;
	const to = folder(), ids = [await open('atlas.pdf'), await open('birds.pdf')];
	// cubic review 5065118027: that is what this is about.
	const [first, second] = ids.map(id => e.server.items.get(id));
	assert.deepStrictEqual([dmid.link.id(first.link) === dmid.link.id(second.link), first.link.xl, first.at, second.at], [true, 80000, 0, 30000]);
	const jobs = [];
	for(const id of ids) jobs.push(await e.download({ id }, to));
	assert.strictEqual(new Set(jobs).size, 2, 'two files of one upload are two downloads');
	for(const [i, id] of jobs.entries()) {
		const done = await over(e, id);
		assert.deepStrictEqual([done.state, done.name, done.size, done.error], ['done', ['atlas.pdf', 'birds.pdf'][i], [30000, 50000][i], undefined]);
	}
	assert.ok(readable(to, 'atlas.pdf').equals(a.data) && readable(to, 'birds.pdf').equals(b.data));
	const again = await over(e, await e.download({ id: ids[1] }, to));
	assert.strictEqual(again.name, 'birds (2).pdf');
	assert.ok(readable(to, 'birds (2).pdf').equals(b.data));
	assert.deepStrictEqual(fs.readdirSync(to).sort(), ['atlas.pdf', 'birds (2).pdf', 'birds.pdf'], 'nothing is left over');
}));

test('upload: pausing, going on, and ending the program lose nothing', () => withMock({ latency: 15 }, async (mock, start) => {
	const { file, data } = makeFile(folder(), 400000), own = folder();
	let e = await start(own, { connections: 3 });
	const [id] = await e.upload([{ file }]);
	await until('a part is posted', () => mock.count.POST > 20);
	await e.pause(id);
	const { state, at } = job(e, id), sent = mock.count.POST;
	assert.ok(state === 'paused' && at > .1 && at < .9, `${state} at ${at}`);
	await sleep(100);
	assert.strictEqual(mock.count.POST, sent, 'nothing is sent while it is paused');
	e.resume(id);
	await until('more is posted', () => mock.count.POST > sent + 20);
	assert.ok(e.seen.some(([name, v]) => name === 'job' && v.progress && v.progress.phase === 'post' && v.progress.done > .1), 'tells about its progress');
	await e.stop();
	const kept = mock.count.POST, all = 98 + 13 * 3 + 11; // the file, its repair data, and an extra row
	assert.ok(kept < all - 4, 'not all of it was sent yet');

	e = await start(own, { connections: 3 }); // goes on by itself
	const done = await over(e, id);
	assert.strictEqual(done.state, 'done', done.error);
	assert.ok(mock.count.POST - kept < all - kept + 10, 'only what was missing is sent');
	const to = folder();
	await over(e, await e.download({ link: done.link }, to));
	assert.ok(readable(to, path.basename(file)).equals(data));
}));

test('upload: one that is paused stays paused, and removing it takes its traces away', () => withMock({ latency: 15 }, async (mock, start) => {
	const dir = folder(), { file } = makeFile(dir, 400000), other = makeFile(dir, 30000), own = folder();
	let e = await start(own);
	const [id, next] = await e.upload([{ file }, { file: other.file }]);
	await until('a part is posted', () => mock.count.POST > 20);
	assert.strictEqual(job(e, next).state, 'waiting', 'one at a time');
	await e.pause(id);
	assert.strictEqual((await over(e, next)).state, 'done', 'the next one has its turn');
	await e.stop();
	e = await start(own);
	await sleep(50);
	assert.strictEqual(job(e, id).state, 'paused');
	assert.ok(fs.existsSync(file + '.dmid-upload'));
	await e.remove(id);
	assert.deepStrictEqual(fs.readdirSync(dir).sort(), [path.basename(file), path.basename(other.file), path.basename(other.file) + '.dmid'].sort());
	assert.deepStrictEqual(e.list().map(j => j.id), [next]);
}));

test('download: goes on after a pause, and removing it leaves nothing behind', () => withMock({ latency: 5 }, async (mock, start) => {
	const { file, data } = makeFile(folder(), 600000), e = await start(folder(), { connections: 2 }), to = folder();
	const { link } = await over(e, (await e.upload([{ file }]))[0]);
	const id = await e.download({ link }, to);
	await until('a part is there', () => ((job(e, id).progress || {}).done || 0) > .2);
	await e.pause(id);
	assert.ok(job(e, id).at > .1 && job(e, id).at < 1);
	assert.strictEqual(await e.download({ link }, to), id, 'the same download is not started twice');
	const before = mock.count.BODY;
	e.resume(id);
	assert.strictEqual((await over(e, id)).state, 'done');
	assert.ok(mock.count.BODY - before < 135, 'it did not start over');
	assert.ok(readable(to, path.basename(file)).equals(data));

	const second = await e.download({ link }, to);
	await until('a part is there', () => ((job(e, second).progress || {}).done || 0) > .2);
	await e.remove(second);
	assert.deepStrictEqual(fs.readdirSync(to), [path.basename(file)]);
}));

test('removing what is going on ends it, and nothing else', () => withMock({ latency: 15 }, async (mock, start) => {
	const dir = folder(), to = folder(), e = await start(folder(), { connections: 3 });
	const [kept] = await e.upload([{ file: makeFile(dir, 400000, 'kept.bin').file }]), { link } = await over(e, kept), { file } = makeFile(dir, 400000, 'gone.bin');
	for(const [kind, begin] of [['POST', async () => (await e.upload([{ file }]))[0]], ['BODY', () => e.download({ link }, to)]]) {
		const before = mock.count[kind], id = await begin();
		await until('it is going on', () => mock.count[kind] > before + 20);
		await Promise.all([e.remove(id), e.remove(id)]); // as by someone who clicks twice
		const count = mock.count[kind];
		await sleep(200);
		assert.strictEqual(mock.count[kind], count, `${kind}: nothing goes on unseen`);
		assert.deepStrictEqual(e.list().map(j => j.id), [kept], 'the others are still there');
	}
	assert.deepStrictEqual(fs.readdirSync(to), []);
	assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['gone.bin', 'kept.bin', 'kept.bin.dmid']);
}));

test('a server that is away for a while: tries again by itself, or as soon as there is a reason to', () => withMock({}, async (mock, start) => {
	const { port } = mock, how = { '"Try now"': (e, id) => e.resume(id), 'the computer has a network again': e => e.wake() };
	await mock.stop();
	const all = await Promise.all(Object.keys(how).map(async what => {
		const e = await start(folder()), [id] = await e.upload([{ file: makeFile(folder(), 100000).file }]);
		const waiting = await until('it waits', () => job(e, id).retryAt && job(e, id));
		assert.ok(waiting.state === 'waiting' && /ECONNREFUSED/.test(waiting.error) && waiting.retryAt > Date.now() + 10000, JSON.stringify(waiting));
		return { what, e, id };
	}));
	await mock.start(port);
	for(const { what, e, id } of all) {
		const now = Date.now();
		how[what](e, id);
		assert.strictEqual((await over(e, id)).state, 'done');
		assert.ok(Date.now() - now < 3000, `${what}: after ${Date.now() - now} ms`);
	}
}));

test('what a TV can play is known, also if that is only a small version', () => withMock({}, async (mock, start) => {
	// cubic review 5120623641
	const e = await start(folder()), plays = job => e._describe(Object.assign({ kind: 'upload', state: 'done' }, job)).plays;
	assert.deepStrictEqual([{ name: 'a.wmv' }, { name: 'a.wmv', watchable: ['480p'] }, { name: 'a.mp4' }, { name: 'a.mp4', state: 'working' }, { name: 'a.mp4', state: 'working', watchable: ['480p'] }, { name: 'a.mp3' }, { name: 'a.jpg' }].map(plays),
		[false, true, true, false, true, true, false]);
}));

test('settings: mistakes are named and change nothing, and a new server is used at once', () => withMock({ user: 'u', pass: 'p', latency: 10 }, async (mock, start) => {
	const { file } = makeFile(folder(), 200000);
	const e = await start(folder(), { settings: { servers: [] } });
	await assert.rejects(e.upload([{ file }]), /First enter your news server/);
	const r = await fetch(e.url + 'api/open', { method: 'POST', body: 'magnet:?xt=urn:dmid:x' });
	assert.deepStrictEqual([r.status, (await r.json()).error], [409, 'First enter your news server in the settings.']);

	const server = { host: '127.0.0.1', port: mock.port, tls: false, connections: 4, user: 'u', pass: 'wrong' };
	await assert.rejects(e.configure({ servers: [{ host: 'no host' }] }), /The news server: the address is missing or not a host name/);
	await assert.rejects(e.test({ servers: [server] }, 'login'), /wrong user name or password/);
	server.pass = 'p';
	await e.test({ servers: [server] }, 'login');
	assert.strictEqual(mock.articles.size, 0, 'to log in, nothing is posted');
	await assert.rejects(e.test({ servers: [server] }, 'post'), /enter a newsgroup/);
	const all = { servers: [server], post: { groups: ['alt.binaries.test'] }, small: false };
	await e.test(all, 'post');
	assert.strictEqual(mock.articles.size, 1);
	assert.deepStrictEqual(e.seen.filter(([n]) => n === 'test').slice(-4).map(([, v]) => v.step), ['login', 'post', 'read', 'done']);

	await e.configure({ servers: [server] });
	await assert.rejects(e.upload([{ file }]), /first enter a newsgroup/);
	await e.configure(all);
	const [id] = await e.upload([{ file }]);
	await until('a part is posted', () => mock.count.POST > 10);
	await e.configure(Object.assign({}, all, { servers: [Object.assign({}, server, { connections: 2 })] })); // while it goes on
	assert.strictEqual((await over(e, id)).state, 'done');
}));

test('connections: uploading, downloading and watching together stay within the limit', () => withMock({ latency: 4 }, async (mock, start) => {
	const { file } = makeFile(folder(), 500000), e = await start(folder(), { connections: 6 }), to = folder();
	const { link } = await over(e, (await e.upload([{ file }]))[0]);
	const other = makeFile(folder(), 700000);
	const up = (await e.upload([{ file: other.file }]))[0], down = await e.download({ link }, to);
	const item = e.server.open(link);
	const seen = Buffer.from(await (await fetch(e.server.mediaUrl(item))).arrayBuffer());
	assert.ok(seen.equals(fs.readFileSync(file)));
	assert.deepStrictEqual([(await over(e, up)).state, (await over(e, down)).state], ['done', 'done']);
	assert.ok(mock.count.peak <= 6, `${mock.count.peak} at a time`);
	await until('all are for watching again', () => e.lines.main.max === 6 && e.lines.post.max === 0);
}));

test('small versions: can be watched early, are said to be there, and are optional', { skip: noFake }, () => withMock({}, async (mock, start) => {
	const tools = folder(), fake = fakeFfmpeg(tools), dir = folder(), { file } = makeFile(dir, 60000, 'crane.mp4');
	const settings = { servers: [mock.config({ connections: 6 })], post: { groups: ['alt.binaries.test'] }, small: { sizes: [480], stills: true }, parity: 3 };
	const e = await start(folder(), { env: fake.env({ speed: { libx264: 1 } }), settings, how: { cs: undefined, gs: undefined } });
	const [id] = await e.upload([{ file }]);
	const done = await over(e, id);
	// The original is a kind of video that not everything can play, so there is one more version.
	assert.deepStrictEqual([done.state, done.watchable, done.notes], ['done', ['480p', '1080p'], []], done.error);
	assert.ok(e.seen.some(([n, v]) => n === 'job' && v.progress && (v.progress.small || {}).step === 'ready'), 'it says when that can be watched');
	const list = await dmid.versions.fetchList(dmid.link.parse(done.link), e.lines.read);
	assert.strictEqual(list.versions.length, 2);
	assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['crane.mp4', 'crane.mp4.dmid']);
	assert.ok((await e.look(file)).info.duration === 10);

	const plain = await over(e, (await e.upload([{ file: makeFile(dir, 5000, 'a.mp4').file }], { sizes: [], stills: false, everywhere: false, subtitles: false }))[0]);
	assert.deepStrictEqual([plain.state, plain.watchable], ['done', undefined]);
	const single = await over(e, (await e.upload([{ file: makeFile(dir, 5000, 'c.mp4').file }], { sizes: [480], everywhere: false }))[0]);
	assert.deepStrictEqual([single.state, single.watchable], ['done', ['480p']]);
	const every = await over(e, (await e.upload([{ file: makeFile(dir, 5000, 'd.mp4').file }], { sizes: [], stills: false, everywhere: true }))[0]);
	assert.deepStrictEqual([every.state, every.watchable], ['done', ['1080p']]);

	// In what is moved into a library, and with them it says so if there can be none.
	const moving = async (name, env) => {
		const card = path.join(folder(), name), clip = (fs.mkdirSync(card), makeFile(card, 5000, 'clip.mp4').file), old = new Date(Date.now() - 100000);
		fs.utimesSync(clip, old, old);
		Object.assign(e.opts, { env, how: Object.assign({}, e.opts.how, { sizes: { video: 2000 } }) });
		const lib = await e.libraryCreate(name), job = await over(e, await e.libraryMove(lib, [card]));
		assert.deepStrictEqual([job.state, fs.readdirSync(card)], ['done', []], job.error);
		const l = await dmid.library.fetchLibrary(dmid.link.parseLibrary(job.link), e.lines.read), there = await dmid.library.openFolders(l.folders, e.lines.read).find(name, 'clip.mp4');
		return { list: await dmid.versions.fetchList(there.link, e.lines.read), job };
	};
	// Not every step gets to the window, some are too quick.
	const told = [], tell = e._tell;
	e._tell = function(j) { told.push(j.progress); return tell.call(this, j); };
	assert.deepStrictEqual((await moving('Card', fake.env({ speed: { libx264: 1 } }))).list.versions.map(v => v.height), [480, 1080]);
	assert.ok(told.some(p => p && p.phase === 'folders' && (p.small || {}).step === 'convert'), 'it says what it does');
	const bad = await moving('Other', fake.env({ speed: {} }));
	assert.deepStrictEqual([bad.list, bad.job.notes.filter(n => /no small version could be made of: .*clip\.mp4/.test(n)).length], [null, 1]);

	e.opts.env = none;
	const without = await over(e, (await e.upload([{ file: makeFile(dir, 5000, 'b.mp4').file }]))[0]);
	assert.deepStrictEqual([without.state, without.notes], ['done', ['There is no small version, because ffmpeg is not installed.']]);
	assert.strictEqual((await e.look(file)).noFfmpeg, true);
	assert.deepStrictEqual(await e.tools(), { ffmpeg: null });
}));

test('libraries: make one, add an upload to it, change it, publish it', () => withMock({}, async (mock, start) => {
	const dir = folder(), a = makeFile(dir, 20000, 'one.bin'), b = makeFile(dir, 30000, 'two.bin'), own = folder();
	let e = await start(own);
	const file = await e.libraryCreate('River birds / 2025');
	assert.strictEqual(path.basename(file), 'River birds  2025.json');
	assert.strictEqual(path.basename(await e.libraryCreate('River birds / 2025')), 'River birds  2025 2.json');
	assert.deepStrictEqual((await e.libraryList()).map(l => [l.title, l.files, l.published, l.changed]), [['River birds / 2025', 0, false, true], ['River birds / 2025', 0, false, true]]);

	// Uploading straight into it publishes it, too.
	const first = await over(e, (await e.upload([{ file: a.file }], { library: { file, title: 'Heron', details: { Place: 'River' } } }))[0]);
	assert.strictEqual(first.state, 'done', first.error);
	let lib = await e.libraryRead(file);
	assert.deepStrictEqual([lib.published, lib.changed, lib.entries.map(x => [x.title, x.details])], [true, false, [['Heron', { Place: 'River' }]]]);
	const seen = async () => (await dmid.library.fetchLibrary(dmid.link.parseLibrary(lib.link), e.lines.read, {})).files.map(f => f.title);
	assert.deepStrictEqual(await seen(), ['Heron']);

	await over(e, (await e.upload([{ file: b.file }]))[0]);
	assert.strictEqual(await e.libraryAdd(file, [b.file]), 1);
	assert.strictEqual(await e.libraryAdd(file, [fs.readFileSync(a.file + '.dmid', 'utf8')]), 0, 'known already');
	lib = await e.libraryRead(file);
	assert.deepStrictEqual([lib.changed, lib.files], [true, 2]);
	lib.entries.reverse()[0].title = 'Kingfisher';
	lib.entries[0].details = { Place: ['River', 'Lake'] };
	await e.libraryWrite(file, lib);
	await assert.rejects(e.libraryWrite(file, Object.assign({}, lib, { title: '' })), /has no title/);
	// What is added while somebody edits is not on the page, and stays.
	await e.libraryRead(file);
	const other = dmid.link.format(dmid.link.create({ xl: 5, dn: 'other.bin' }));
	await e.libraryAdd(file, [other]);
	await e.libraryWrite(file, lib);
	assert.deepStrictEqual((await e.libraryRead(file)).entries.map(f => f.link).slice(2), [other]);
	// cubic review 6580506001, 5114141718: the page also reads the library to see how it is, and goes on showing the old entries.
	await e.libraryWrite(file, lib);
	const now = await e.libraryRead(file);
	assert.deepStrictEqual(now.entries.map(f => f.link).slice(2), [other], 'only what was on the page can be taken out');
	await e.libraryWrite(file, Object.assign({}, now, { entries: now.entries.slice(0, 2) }));
	assert.strictEqual((await e.libraryRead(file)).entries.length, 2, 'now it was on the page, and was taken out');
	assert.deepStrictEqual(await seen(), ['Heron'], 'nobody sees that before it is published');
	const id = await e.libraryPublish(file), posted = await over(e, id);
	assert.deepStrictEqual([posted.state, posted.link, posted.notes], ['done', lib.link, []], posted.error);
	assert.deepStrictEqual(await seen(), ['Kingfisher', 'Heron']);
	assert.strictEqual((await e.libraryRead(file)).changed, false);

	// As a table and back.
	const table = path.join(dir, 't.csv');
	await e.libraryToTable(file, table);
	fs.writeFileSync(table, fs.readFileSync(table, 'utf8').replace('Heron', 'Grey heron'));
	assert.deepStrictEqual(await e.libraryFromTable(file, table), { changed: 1, added: 0 });

	// The list outlasts the program; a file that is gone is a problem of its own.
	await e.stop();
	e = await start(own);
	fs.renameSync((await e.libraryList())[1].file, path.join(dir, 'moved.json'));
	const list = await e.libraryList();
	assert.deepStrictEqual(list.map(l => [l.title, l.changed, !!l.problem]), [['River birds / 2025', true, false], ['River birds  2025 2.json', undefined, true]]);
	e.libraryForget(list[1].file);
	await e.libraryOpen(path.join(dir, 'moved.json'));
	assert.deepStrictEqual((await e.libraryList()).map(l => l.files), [2, 0]);
	e.libraryForget(file);
	assert.ok(fs.existsSync(file), 'the file with the key stays');
	await assert.rejects(e.libraryOpen(a.file), /has a mistake in it|is not a library file/);
}));

test('libraries: a link for each person, series, dates and places', () => withMock({}, async (mock, start) => {
	const dir = folder(), a = makeFile(dir, 20000, 'one.bin'), e = await start(folder()), file = await e.libraryCreate('Reef');
	await over(e, (await e.upload([{ file: a.file }], { library: { file, title: 'Clownfish' } }))[0]);
	const see = async link => (await dmid.library.fetchLibrary(dmid.link.parseLibrary(link), e.lines.read, {})).files;
	let lib = await e.libraryRead(file);
	assert.deepStrictEqual([lib.people, lib.shared, lib.open], [[], true, lib.link]);

	await e.libraryGive(file, 'Anna');
	await e.libraryGive(file, 'Ben');
	await assert.rejects(e.libraryGive(file, 'Anna'), /Anna/);
	lib = await e.libraryRead(file);
	assert.deepStrictEqual([lib.changed, lib.people.map(p => [p.name, p.ready])], [true, [['Anna', false], ['Ben', false]]]);
	Object.assign(lib.entries[0], { series: 'Coral gardens', season: '2', episode: '7', date: '2026-05-03 14:22', place: '-16.25, 145.42' });
	await e.libraryWrite(file, lib);
	await assert.rejects(e.libraryWrite(file, Object.assign({}, lib, { entries: [Object.assign({}, lib.entries[0], { episode: 'seven' })] })), /episode/);
	await over(e, await e.libraryPublish(file));
	lib = await e.libraryRead(file);
	assert.deepStrictEqual([lib.changed, lib.people.map(p => p.ready), lib.entries[0].series, lib.entries[0].season], [false, [true, true], 'Coral gardens', 2]);
	const [anna, ben] = lib.people.map(p => p.link), [f] = await see(anna);
	assert.deepStrictEqual([f.title, f.series, f.season, f.episode, f.date, f.place], ['Clownfish', 'Coral gardens', 2, 7, '2026-05-03T14:22', [-16.25, 145.42]]);
	// Emptied fields go away again.
	Object.assign(lib.entries[0], { season: '', place: '' });
	await e.libraryWrite(file, lib);
	assert.deepStrictEqual(Object.keys((await e.libraryRead(file)).entries[0]).filter(k => dmid.curate.FIELDS.includes(k)), ['series', 'episode', 'date']);

	// Everybody's link is looked after.
	const shelf = e.careList().find(c => c.library).id, heads = link => { const s = new dmid.Sealer(dmid.link.parseLibrary(link)); return [0, 1, 2, 3, 4].map(n => s.messageId('h', 0, n)).filter(id => mock.articles.has(id)); };
	for(const l of [anna, ben]) mock.articles.delete(heads(l)[0]);
	e.careCheck(shelf);
	const c = await looked(e, shelf, 0);
	assert.deepStrictEqual([c.state, c.result.restored, heads(anna).length, heads(ben).length], ['fine', 2, 3, 3]);

	// Who is stopped stays with what there was, also if that is the shared link.
	const looksAfter = () => e.careList().filter(o => o.library).map(o => o.id), idOf = l => dmid.link.id(dmid.link.parseLibrary(l));
	assert.deepStrictEqual(looksAfter(), [idOf(lib.link)]);
	await e.libraryStop(file, 'Anna');
	assert.deepStrictEqual(looksAfter(), [idOf(lib.link)]);
	await e.libraryStop(file);
	assert.deepStrictEqual(looksAfter(), [idOf(ben)], 'at once, and not only when it is published again'); // cubic review 5057883443
	lib = await e.libraryRead(file);
	assert.deepStrictEqual([lib.shared, lib.open, lib.people.map(p => p.name)], [false, ben, ['Ben']]);
	lib.entries[0].title = 'Anemonefish';
	await e.libraryWrite(file, lib);
	const posted = await over(e, await e.libraryPublish(file));
	assert.deepStrictEqual([posted.state, posted.link], ['done', undefined], posted.error);
	const titles = [];
	for(const l of [lib.link, anna, ben]) titles.push((await see(l))[0].title);
	assert.deepStrictEqual(titles, ['Clownfish', 'Clownfish', 'Anemonefish']);
	assert.deepStrictEqual(e.careList().filter(o => o.library).map(o => o.id), [dmid.link.id(dmid.link.parseLibrary(ben))], 'it is looked after under a link that goes on');
	// cubic review 5057682357: nobody gets updates any more, so there is nothing to look after.
	await e.libraryStop(file, 'Ben');
	assert.deepStrictEqual(e.careList().filter(o => o.library), []);
	await e.libraryShare(file);
	await over(e, await e.libraryPublish(file));
	assert.strictEqual(e.careList().filter(o => o.library).length, 1);
	assert.strictEqual((await see(lib.link))[0].title, 'Anemonefish');
}));

// Instead of a real drive: everything but the operating system. drive.volume is what programs would see.
function standIn(drive) {
	return Object.assign(drive, dmid.drive, { missing: async () => drive.lacks || '', async mount(volume, { at }) {
		if(drive.slow) await drive.slow;
		if(drive.fails) throw new Error(drive.fails);
		let ended;
		const closed = new Promise(resolve => { ended = resolve; });
		Object.assign(drive, { volume, isOpen: true, told: [], opened: (drive.opened || 0) + 1, end: () => { drive.isOpen = false; ended(); } });
		return { at: at || '/drive', closed, notice: changes => drive.told.push(...changes), close: async () => drive.end() };
	} });
}
const listOf = async (volume, node, names = []) => {
	for(let from = 0; ;) {
		const { entries, end } = await volume.list(node, from, 100, {});
		for(const e of entries) { names.push(e.name); from = e.next; }
		if(end) return names;
	}
};

test('folders are moved into a library: published, read back, and only then deleted here', () => withMock({}, async (mock, start) => {
	const own = folder(), card = path.join(folder(), 'Card'), old = new Date(Date.now() - 100000);
	fs.mkdirSync(card);
	const { file } = makeFile(card, 30000, 'clip.mkv');
	fs.utimesSync(file, old, old);
	const e = await start(own, {}), lib = await e.libraryCreate('Field');
	const done = await over(e, await e.libraryMove(lib, [card]));
	assert.strictEqual(done.state, 'done', done.error);
	assert.ok(done.notes.includes('1 file read back and deleted on this computer'), JSON.stringify(done.notes));
	assert.deepStrictEqual(fs.readdirSync(card), []);
	const [known] = await e.libraryList();
	assert.deepStrictEqual([known.folders.map(f => [f.name, f.moved]), known.inside, known.changed], [[['Card', true]], 1, false]);
}));

test('what is put into the inbox of a library is moved into it by itself', () => withMock({}, async (mock, start) => {
	const own = folder(), box = path.join(folder(), 'To Usenet'), old = new Date(Date.now() - 100000);
	const e = await start(own, { every: 100, quiet: 200 }), lib = await e.libraryCreate('Field');
	await e.libraryInbox(lib, box);
	assert.strictEqual((await e.libraryList())[0].inbox, box);
	const { file } = makeFile(box, 30000, 'clip.mkv');
	fs.utimesSync(file, old, old);
	await until('it is moved', async () => !fs.existsSync(file));
	const done = await until('the job is done', async () => e.list().find(j => j.inbox && j.state === 'done'));
	assert.ok(done.notes.includes('1 file read back and deleted on this computer'), JSON.stringify(done.notes));
	assert.strictEqual((await e.libraryList())[0].inside, 1);
	await e.libraryInbox(lib, null);
	const { file: next } = makeFile(box, 100, 'later.mkv');
	await new Promise(r => setTimeout(r, 600));
	assert.ok(fs.existsSync(next), 'a folder that is no inbox any more is left alone');
}));

test('what is pasted into an own library on the drive is moved into it by itself', () => withMock({}, async (mock, start) => {
	const own = folder(), drives = standIn({}), papers = path.join(folder(), 'Papers');
	fs.mkdirSync(papers);
	const { file: paper } = makeFile(papers, 5000, 'atlas.pdf'), old = new Date(Date.now() - 100000);
	fs.utimesSync(paper, old, old);
	const opts = { drive: { drives }, every: 100, paste: { closed: 100, quiet: 500, settle: 100, gap: 0, reserve: 0 } }, e = await start(own, opts), lib = await e.libraryCreate('Birds');
	await e.libraryAddFolders(lib, [papers]);
	const { link } = await over(e, await e.libraryPublish(lib)), mine = async (w = e) => (await w.driveState()).libraries[0];
	await e.driveAdd([link]);
	assert.deepStrictEqual(await mine().then(l => [l.own, l.paste, l.waits]), [lib, false, null]);
	await e.driveOpen();
	assert.strictEqual(drives.volume.writable(), false);
	await assert.rejects(drives.volume.create(await drives.volume.find(await drives.volume.root(), 'Birds', {}), 'Trip', { folder: true }), { code: 'DMID_READONLY' });

	const waiting = folder();
	makeFile(path.join(waiting), 100, 'mine.txt');
	await e.libraryPaste(lib, { folder: waiting });
	assert.strictEqual(drives.opened, process.platform === 'win32' ? 1 : 2, 'Macs are told at the beginning whether something can be written');
	const birds = async (d = drives) => d.volume.find(await d.volume.root(), 'Birds', {}), paste = async (to, name, data) => {
		const file = await drives.volume.create(to, name, { writer: true });
		await drives.volume.write(file, 0, data, {});
		await drives.volume.endWriting(file);
	};
	assert.ok(drives.volume.writable());
	const trip = await drives.volume.create(await birds(), 'Trip', { folder: true }), data = require('crypto').randomBytes(70000);
	await paste(trip, 'film.bin', data);
	const done = await until('it is moved', () => e.list().find(j => j.drive && j.state === 'done'));
	assert.deepStrictEqual([done.name, done.notes.includes('1 file read back and deleted on this computer')], ['Birds', true]);
	await until('nothing waits any more', async () => { const { waits } = await mine(); return !waits.files && !waits.moving; });
	const read = async (d, ...names) => { let n = await birds(d); for(const x of names) n = await d.volume.find(n, x, {}); return n && d.volume.read(n, 0, n.size, {}); };
	assert.ok((await read(drives, 'Trip', 'film.bin')).equals(data));
	assert.ok(fs.existsSync(path.join(waiting, 'mine.txt')), 'other files in the folder that was chosen are left alone');

	// A library that is written to stays where it is, and what was not finished when the drive closes is never uploaded.
	const half = await drives.volume.create(trip, 'half.bin', { writer: true });
	await drives.volume.write(half, 0, data, {});
	const { id } = await mine();
	await assert.rejects(async () => e.driveRemove(id), /being copied/);
	await assert.rejects(e.driveRename(id, 'Other'), /being copied/);
	await assert.rejects(e.libraryPaste(lib, null), /being copied/);
	await e.driveClose();
	const { waits } = await until('it was let go', async () => { const l = await mine(); return !l.waits.writing && l; });
	assert.deepStrictEqual([waits.files, waits.leftovers.length], [0, 1]);
	// What waits is moved also while the drive is closed, and after a restart.
	fs.writeFileSync(path.join(waiting, path.basename(lib) + '.drive', 'Trip', 'later.txt'), 'later');
	await e.stop();
	const again = standIn({}), f = await start(own, Object.assign({}, opts, { drive: { drives: again } }));
	await until('the rest is moved', async () => f.list().some(j => j.drive && j.state === 'done') && !(await mine(f)).waits.files);
	await f.driveOpen();
	assert.strictEqual(String(await read(again, 'Trip', 'later.txt')), 'later');
	assert.strictEqual(await read(again, 'Trip', 'half.bin'), null);
	await f.libraryPaste(lib, null);
	assert.deepStrictEqual([again.volume.writable(), (await mine(f)).paste], [false, false]);
}));

test('the drive: libraries come and go while it is open, and it is there again the next time', () => withMock({}, async (mock, start) => {
	const own = folder(), dir = folder(), drives = standIn({}), papers = path.join(folder(), 'Papers');
	fs.mkdirSync(papers);
	const { file: paper, data } = makeFile(papers, 5000, 'atlas.pdf'), old = new Date(Date.now() - 100000);
	fs.utimesSync(paper, old, old);
	const e = await start(own, { drive: { drives } }), state = () => e.driveState();
	assert.deepStrictEqual(await state().then(s => [s.state, s.at, s.auto, s.missing, s.libraries]), ['closed', '', false, '', []]);
	await assert.rejects(e.driveOpen(), /First add a library/);

	// Two libraries with the same name, one with a folder and one with a file
	const { file } = makeFile(dir, 20000, 'heron.mkv'), links = [];
	const [up] = await e.upload([{ file }]);
	await over(e, up);
	for(const what of [papers, file]) {
		const lib = await e.libraryCreate('Birds');
		if(what === papers) assert.deepStrictEqual(await e.libraryAddFolders(lib, [papers]), ['Papers']);
		else await e.libraryAdd(lib, [what]);
		const done = await over(e, await e.libraryPublish(lib));
		assert.strictEqual(done.state, 'done', done.error);
		links.push(done.link);
	}
	const known = await e.driveChoices();
	assert.deepStrictEqual(known.map(c => [c.name, c.link]).sort(), links.map(l => ['Birds', l]).sort(), 'the own libraries are offered');
	await assert.rejects(e.driveAdd([job(e, up).link]), /link of a file/);
	assert.deepStrictEqual(await e.driveAdd([links[0]]), ['Birds']);
	await e.driveOpen();
	assert.ok(drives.isOpen);
	const { volume } = drives, top = await volume.root();
	assert.deepStrictEqual(await listOf(volume, top), ['Birds']);
	// Another one while it is open. The system is told, so that it shows it at once.
	assert.deepStrictEqual(await e.driveAdd(links), ['Birds', 'Birds (2)']);
	assert.deepStrictEqual(drives.told, [{ added: true, name: 'Birds (2)' }]);
	assert.deepStrictEqual(await listOf(volume, top), ['Birds', 'Birds (2)']);
	assert.deepStrictEqual(await e.driveChoices(), [], 'both are on it');
	const read = await volume.find(await volume.find(await volume.find(top, 'Birds', {}), 'Papers', {}), 'atlas.pdf', {});
	assert.ok((await volume.read(read, 0, read.size, {})).equals(data));
	const counted = await until('both are counted', async () => { const s = await state(); return s.libraries.every(l => l.files === 1) && s; });
	assert.deepStrictEqual([counted.state, counted.at, counted.libraries.map(l => [l.name, l.problem])], ['open', '/drive', [['Birds', ''], ['Birds (2)', '']]]);
	const [first, second] = counted.libraries.map(l => l.id);
	assert.strictEqual(await e.driveRename(second, 'Films: 2026'), 'Films_ 2026');
	assert.deepStrictEqual(await listOf(volume, top), ['Birds', 'Films_ 2026']);
	await e.driveRemove(first);
	assert.deepStrictEqual(await listOf(volume, top), ['Films_ 2026']);
	await assert.rejects(async () => e.driveRemove(first), /not on the drive any more/);

	// Moving it opens it again somewhere else.
	const at = process.platform === 'win32' ? 'X:' : path.join(folder(), 'here');
	await e.driveSet({ place: at });
	assert.deepStrictEqual([drives.opened, (await state()).at], [2, at]);
	await assert.rejects(e.driveSet({ place: 'somewhere' }), /cannot be there/);
	if(process.platform !== 'win32') { // not on top of other files
		await e.driveSet({ place: papers });
		assert.strictEqual((await state()).at, path.join(papers, 'DMID'));
		await e.driveSet({ place: at });
	}
	await e.driveClose();
	assert.deepStrictEqual([drives.isOpen, (await state()).state], [false, 'closed']);

	// cubic review 5065156387: another place while it is being opened
	let go;
	drives.slow = new Promise(resolve => { go = resolve; });
	const other = process.platform === 'win32' ? 'Y:' : path.join(folder(), 'there'), opening = e.driveOpen(), moved = e.driveSet({ place: other });
	await sleep(20);
	drives.slow = null;
	go();
	await Promise.all([opening, moved]);
	assert.deepStrictEqual([drives.isOpen, (await state()).at], [true, other]);
	await e.driveSet({ place: at });
	await e.driveClose();
	// cubic review 5065156456: a place that cannot be changes nothing else either
	await assert.rejects(e.driveSet({ auto: true, place: 'somewhere' }), /cannot be there/);
	assert.strictEqual((await state()).auto, false);

	// It opens by itself if that is wanted, or if the program ended without closing it.
	await e.driveSet({ auto: true });
	await e.stop();
	let again = standIn({}), f = await start(own, { drive: { drives: again } });
	await until('it is open', () => again.isOpen);
	assert.deepStrictEqual(await listOf(again.volume, await again.volume.root()), ['Films_ 2026']);
	await f.driveSet({ auto: false });
	const crashed = folder();
	await f._save();
	fs.copyFileSync(path.join(own, 'state.json'), path.join(crashed, 'state.json'));
	await f.stop();
	assert.strictEqual(again.isOpen, false, 'it is closed when the app ends');
	again = standIn({});
	f = await start(own, { drive: { drives: again } });
	await sleep(50);
	assert.strictEqual(again.opened, undefined);
	await f.stop();
	again = standIn({});
	f = await start(crashed, { drive: { drives: again } });
	await until('it is open again after a crash', () => again.isOpen);

	// Somebody can also take it away with the system.
	again.end();
	const gone = await until('the app knows it', async () => { const s = await f.driveState(); return s.state === 'closed' && s; });
	assert.match(gone.problem, /closed by another program/);
	await until('the page is told', () => f.seen.some(([name, v]) => name === 'drive' && v.state === 'closed'));
}));

test('the drive: says what is wrong', () => withMock({}, async (mock, start) => {
	const drives = standIn({ lacks: 'winfsp' }), e = await start(folder(), { drive: { drives } });
	const file = path.join(folder(), 'library.json');
	await dmid.curate.create(file, { title: 'Nowhere' });
	await e.driveAdd([dmid.link.formatLibrary(dmid.curate.linkOf(await dmid.curate.load(file)))]);
	await assert.rejects(e.driveOpen(), /WinFsp/);
	assert.deepStrictEqual(await e.driveState().then(s => [s.state, s.missing, /WinFsp/.test(s.problem)]), ['closed', 'winfsp', true]);
	Object.assign(drives, { lacks: '', fails: 'X: cannot be used for the drive' });
	await assert.rejects(e.driveOpen(), /cannot be used/);
	drives.fails = '';
	await e.driveOpen();
	// Nobody has posted that library. Its folder is there, and the app says what is wrong with it.
	const s = await until('it has looked for it', async () => { const s = await e.driveState(); return s.libraries[0].problem && s; });
	assert.deepStrictEqual([s.state, s.problem, s.libraries[0].files], ['open', '', undefined]);
}));

test('the devices of one person know the same', () => withMock({}, async (mock, start) => {
	const dir = folder(), reef = { set: { servers: [] } }, a = await start(folder()), own = folder();
	let b = await start(own);
	const { link } = await over(a, (await a.upload([{ file: makeFile(dir, 9000, 'reef.mp4').file }]))[0]);
	await fetch(a.url + 'api/open', { method: 'POST', body: link });
	const id = dmid.link.id(dmid.link.parse(link)), told = async e => (await (await fetch(e.url + 'api/diary')).json()).entries;
	assert.strictEqual((await fetch(a.url + 'api/diary/' + id, { method: 'POST', body: JSON.stringify({ at: 300, duration: 1200 }) })).status, 200);
	assert.deepStrictEqual((await told(a)).map(e => [e.id, e.at]), [[id, 300]]);
	assert.deepStrictEqual([a.devices().link, a.devices().code], [null, null]);

	const { link: invitation, code, heard } = await a.devicesConnect();
	assert.match(invitation, /^magnet:\?xt=urn:dmid-sync:/);
	assert.ok(code.side > 30 && /^M/.test(code.path));
	await assert.rejects(b.devicesConnect('nonsense'), /link/);
	await b.devicesConnect(` ${invitation}\n`);
	assert.deepStrictEqual((await told(b)).map(e => [e.id, e.at]), [[id, 300]]);
	// The other way round, too. That is how the window knows that somebody has used the code.
	await fetch(b.url + 'api/open', { method: 'POST', body: link });
	assert.strictEqual((await fetch(b.url + 'api/diary/' + id, { method: 'POST', body: JSON.stringify({ at: 640, duration: 1200 }) })).status, 200);
	await b.devicesLook();
	assert.ok((await a.devicesLook()).heard > heard);
	assert.deepStrictEqual((await told(a)).map(e => e.at), [640]);

	// It is kept, and what was watched is forgotten everywhere at once.
	await b.stop();
	b = await start(own);
	assert.ok(b.devices().link);
	assert.deepStrictEqual((await told(b)).map(e => e.at), [640]);
	b.diaryClear();
	await b.devicesLook();
	await a.devicesLook();
	assert.deepStrictEqual([await told(a), await told(b)], [[], []]);
	b.devicesLeave();
	assert.strictEqual(b.devices().link, null);
	assert.ok(a.devices().link);

	// Without a server, and without a newsgroup.
	const none = await start(folder(), reef);
	await assert.rejects(none.devicesConnect(), /First enter your news server/);
	const quiet = await start(folder(), { set: { post: { groups: [] } } });
	await assert.rejects(quiet.devicesConnect(), /enter a newsgroup/);
	assert.strictEqual((await quiet.devicesConnect(invitation)).canPost, false, 'it can listen');
}));

test('new versions of the app: only what its maker has signed', () => withMock({}, async (mock, start) => {
	const dir = folder(), maker = await start(folder()), file = path.join(dir, 'updates.json');
	const release = async (name, version) => {
		const { file: pack, data } = makeFile(dir, 30000, name);
		await over(maker, (await maker.upload([{ file: pack }]))[0]);
		const lib = await dmid.curate.load(file);
		await dmid.curate.release(lib, file, { package: pack, for: 'linux-x64', version });
		await dmid.curate.save(file, lib);
		return { data, link: (await dmid.curate.publish(file, Object.assign({}, maker.lines.aside, quick), { env: none })).link };
	};
	await dmid.curate.create(file, { title: 'DMID' });
	const { link, data } = await release('DMID-1.3.0-linux-x64.AppImage', '1.3.0'), text = dmid.link.formatLibrary(link);
	const own = folder(), e = await start(own, { set: { updates: ` ${text} ` } }), me = { for: 'linux-x64', version: '1.2.0' };
	assert.deepStrictEqual(await e.updateFind(me), { version: '1.3.0', details: [], size: 30000 });
	for(const what of [{ for: 'linux-x64', version: '1.3.0' }, { for: 'linux-x64', version: '1.10' }, { for: 'win-x64', version: '1.0.0' }]) {
		assert.strictEqual(await e.updateFind(what), null, JSON.stringify(what));
		await assert.rejects(e.updateGet(), /no new version/);
	}
	await e.updateFind(me);
	const got = await e.updateGet();
	assert.ok(fs.readFileSync(got).equals(data));
	assert.ok(got.startsWith(own));
	// What is left of the last one goes when there is another.
	await release('DMID-1.4.0-linux-x64.AppImage', '1.4.0');
	assert.strictEqual((await e.updateFind(me)).version, '1.4.0');
	assert.deepStrictEqual([path.basename(await e.updateGet()), fs.readdirSync(path.dirname(got))], ['DMID-1.4.0-linux-x64.AppImage', ['DMID-1.4.0-linux-x64.AppImage']]);
	// Something else behind the same name is not installed.
	fs.rmSync(path.join(path.dirname(got), 'DMID-1.4.0-linux-x64.AppImage'));
	e.update.sha256 = 'ab'.repeat(32);
	await assert.rejects(e.updateGet(), /not the file that its maker has signed/);
	assert.deepStrictEqual(fs.readdirSync(path.dirname(got)), []);

	const without = await start(folder());
	assert.strictEqual(await without.updateFind(me), null);
	// cubic review 5057682216: what somebody else has offered cannot be installed any more.
	e.update.sha256 = 'ab'.repeat(32);
	await e.configure(Object.assign({}, e.settingsForTest, { parity: 4 }));
	assert.ok(e.update);
	await e.configure(Object.assign({}, e.settingsForTest, { updates: '' }));
	await assert.rejects(e.updateGet(), /no new version/);
	// 5057682341: nobody has looked, which is not the same as that there is none.
	await without.configure({ servers: [], updates: text });
	await assert.rejects(without.updateFind(me), /first enter your news server/);
	await assert.rejects(e.configure(Object.assign({}, e.settingsForTest, { updates: 'nonsense' })), /The link for updates/);
}));

test('links that were opened are still there the next time, until they are forgotten', () => withMock({}, async (mock, start) => {
	const dir = folder(), own = folder();
	let e = await start(own);
	const links = [];
	for(const n of ['a.bin', 'b.bin']) links.push((await over(e, (await e.upload([{ file: makeFile(dir, 5000, n).file }]))[0])).link);
	const names = async () => (await (await fetch(e.url + 'api/state')).json()).items.map(i => i.name);
	for(const l of links) await fetch(e.url + 'api/open', { method: 'POST', body: l });
	assert.deepStrictEqual(await names(), ['b.bin', 'a.bin'], 'the last one first');
	await fetch(e.url + 'api/open', { method: 'POST', body: links[0] });
	await e.stop();
	e = await start(own);
	assert.deepStrictEqual(await names(), ['a.bin', 'b.bin']);
	e.forget(dmid.link.id(dmid.link.parse(links[0])));
	assert.deepStrictEqual(await names(), ['b.bin']);
	e.forget();
	await e.stop();
	e = await start(own);
	assert.deepStrictEqual(await names(), []);
}));

test('a damaged list is set aside, not thrown away', () => withMock({}, async (mock, start) => {
	const own = folder();
	fs.writeFileSync(path.join(own, 'state.json'), '{"jobs": [');
	const e = await start(own);
	assert.deepStrictEqual(e.list(), []);
	assert.strictEqual(fs.readdirSync(own).filter(n => n.endsWith('.damaged')).length, 1);
}));

test('a cleaned copy: without where it was filmed, and with the index first', { skip: noFfmpeg }, () => withMock({}, async (mock, start) => {
	const dir = folder(), file = path.join(dir, 'clip.mov'), e = await start(folder(), { env: process.env });
	const picture = ['-i', 'testsrc2=s=320x180:r=25:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-metadata', 'title=secret reef'];
	draw(...picture, '-metadata', 'location=-16.92+145.77/', file);
	const before = fs.readFileSync(file), about = await e.look(file);
	assert.deepStrictEqual([about.location, about.late, about.info.width], [true, true, 320]);
	const done = await over(e, (await e.upload([{ file, clean: true }], { sizes: [] }))[0]);
	assert.deepStrictEqual([done.state, done.error], ['done', undefined]);
	assert.ok(fs.readFileSync(file).equals(before), 'the original stays as it is');
	assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['clip.mov', 'clip.mov.dmid'], 'the copy is gone');
	const to = folder(), got = await over(e, await e.download({ link: done.link }, to)), sent = fs.readFileSync(got.file);
	assert.strictEqual(got.name, 'clip.mov');
	assert.deepStrictEqual(await dmid.media.inspect(got.file), { indexFirst: true, location: false });
	for(const secret of ['145.77', 'secret reef']) assert.ok(before.includes(secret) && !sent.includes(secret), secret);

	// cubic review 5057682219: subtitles next to it are not next to the copy.
	const told = path.join(folder(), 'told.mov');
	fs.copyFileSync(file, told);
	fs.writeFileSync(told.replace('.mov', '.en.srt'), '1\n00:00:00,000 --> 00:00:01,000\nLow tide\n');
	const { link: whole } = await over(e, (await e.upload([{ file: told, clean: true }], { sizes: [], stills: true, everywhere: false, subtitles: true }))[0]);
	const { versions, stills, subtitles } = await dmid.versions.fetchList(dmid.link.parse(whole), e.lines.read);
	assert.deepStrictEqual([versions, !!stills, subtitles.map(s => s.language)], [[], true, ['en']]); // and 5057682353: still pictures without any version

	// Other kinds of files have no index to put first, and can be cleaned as well. Review 6487083503.
	for(const name of ['clip.mkv', 'clip.ts']) {
		const other = path.join(folder(), name);
		draw(...picture, other);
		const sentToo = await over(e, (await e.upload([{ file: other, clean: true }], { sizes: [] }))[0]);
		assert.deepStrictEqual([sentToo.state, sentToo.error], ['done', undefined], name);
		const copy = fs.readFileSync((await over(e, await e.download({ link: sentToo.link }, folder()))).file);
		assert.ok(fs.readFileSync(other).includes('secret reef') && !copy.includes('secret reef'), name);
	}
}));

// Review 6487083503, as the ones after it.
// Issue 139: HDR was only cut to 8 bits. Screens that do not know it showed white as grey.
const probeOf = ffmpeg => path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace('ffmpeg', 'ffprobe'));
const noProbe = noFfmpeg || (spawnSync(probeOf(process.env.DMID_FFMPEG || 'ffmpeg'), ['-version']).error && 'ffprobe is not installed');
// Without zscale HDR stays as it is, which test/dmid-unit.js looks at. Cubic review 6587142732 P2.
const noHdr = noProbe ||
	(!/ zscale /.test(spawnSync(process.env.DMID_FFMPEG || 'ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout) && 'this ffmpeg has no zscale');
if(process.env.DMID_REQUIRE_FFMPEG) assert.ok(!noHdr, 'the ffmpeg of the app has to be able to translate HDR');
// Four colours next to each other, as a picture to make videos from.
function patchwork() {
	const dir = folder(), ffmpeg = process.env.DMID_FFMPEG || 'ffmpeg', run = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 26 });
	const patches = [[255, 255, 255], [118, 118, 118], [180, 40, 40], [40, 60, 180]], ppm = path.join(dir, 'patches.ppm');
	const rows = Buffer.concat(patches.map(p => Buffer.concat(Array(160).fill(Buffer.from(p)))));
	fs.writeFileSync(ppm, Buffer.concat([Buffer.from('P6\n640 358\n255\n'), ...Array(358).fill(rows)]));
	const middles = (w, h, ...from) => { // the colour in the middle of each patch
		const all = run(...from, '-frames:v', '1', '-vf', `scale=${w}:${h},format=rgb24`, '-f', 'rawvideo', 'pipe:1');
		return patches.map((p, i) => [...all.subarray((Math.floor(h / 2) * w + Math.floor((i + .5) * w / 4)) * 3).subarray(0, 3)]);
	};
	return { dir, ffmpeg, run, patches, ppm, middles };
}
test('small versions and pictures of HDR videos have ordinary colours', { skip: noHdr }, async () => {
	const { dir, ffmpeg, run, patches, ppm, middles } = patchwork();
	const close = (is, what) => is.forEach((p, i) => p.forEach((v, c) => assert.ok(Math.abs(v - patches[i][c]) <= (i ? 12 : 30), `${what}: ${JSON.stringify(is)}`)));
	for(const [transfer, more] of [['smpte2084', ':master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400'], ['arib-std-b67', '']]) {
		const file = path.join(dir, `${transfer}.mp4`);
		run('-loop', '1', '-framerate', '25', '-t', '3', '-i', ppm, '-vf', `scale=out_color_matrix=bt709:out_range=tv,format=yuv444p10le,zscale=pin=bt709:tin=bt709:min=bt709:rin=tv:p=bt709:m=bt709:t=linear:npl=203,format=gbrpf32le,zscale=p=bt2020:t=${transfer}:m=bt2020nc:r=tv:npl=203,format=yuv420p10le`,
			'-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', `log-level=error:qp=4:colorprim=bt2020:transfer=${transfer}:colormatrix=bt2020nc${more}`, '-color_primaries', 'bt2020', '-color_trc', transfer, '-colorspace', 'bt2020nc', file);
		const info = await dmid.convert.probe(file);
		assert.strictEqual(info.hdr.transfer, transfer);
		const want = dmid.convert.plan(Object.assign({}, info, { bitrate: 1e8 }), { sizes: [240, 360], stills: true });
		for(const versions of [want.versions, []]) {
			const made = await dmid.convert.convert(file, info, Object.assign({}, want, { versions }), path.join(dir, 'made'), { encoder: 'software' });
			assert.strictEqual(made.versions.length, versions.length);
			for(const v of made.versions) {
				close(middles(640, 358, '-i', v.file), `${transfer} ${v.size}`);
				const says = JSON.parse(execFileSync(probeOf(ffmpeg), ['-v', 'error', '-of', 'json', '-show_streams', '-show_frames', '-read_intervals', '%+#1', '-select_streams', 'v', v.file], { encoding: 'utf8' }));
				assert.deepStrictEqual([says.streams[0].color_transfer, says.streams[0].color_primaries, says.streams[0].color_space], ['bt709', 'bt709', 'bt709']);
				assert.ok(!/Mastering|light level/i.test(JSON.stringify(says)), 'nothing says that it is HDR');
			}
			const still = path.join(dir, 'still.jpg');
			fs.writeFileSync(still, fs.readFileSync(made.stills.file).subarray(0, made.stills.sizes[0]));
			close(middles(640, 358, '-i', still), `${transfer} strip, with ${versions.length} versions`);
		}
		const cover = path.join(dir, 'cover.jpg');
		fs.writeFileSync(cover, await dmid.convert.picture(file, 1, 319)); // an odd size
		close(middles(640, 358, '-i', cover), `${transfer} cover`);
	}
	// A video that says no more than that it is HDR.
	const bare = path.join(dir, 'bare.mkv');
	run('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=2', '-vf', 'format=yuv420p10le,setparams=color_trc=smpte2084', '-c:v', 'ffv1', bare); // newer versions of ffmpeg ignore it as an option of the output
	const info = await dmid.convert.probe(bare);
	assert.deepStrictEqual(info.hdr, { transfer: 'smpte2084', primaries: null, matrix: null, range: info.hdr && info.hdr.range });
	await dmid.convert.convert(bare, info, dmid.convert.plan(info, { sizes: [240], stills: false }), path.join(dir, 'made'), { encoder: 'software' });
});

// Pictures of an ordinary HD video have its colours too: JPEG stores them in another way.
// A test of its own, because it needs no zscale. Cubic review 6587183090 P2.
test('pictures of an ordinary HD video have its colours', { skip: noProbe }, async () => {
	const { dir, run, patches, ppm, middles } = patchwork();
	const plain = path.join(dir, 'plain.mp4');
	run('-loop', '1', '-framerate', '25', '-t', '3', '-i', ppm, '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-qp', '4', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', plain);
	const shown = await dmid.convert.probe(plain), strip = await dmid.convert.convert(plain, shown, dmid.convert.plan(Object.assign({}, shown, { bitrate: 1e8 }), { sizes: [240], stills: true }), path.join(dir, 'made'), { encoder: 'software' });
	assert.strictEqual(shown.hdr, null);
	const jpegs = [fs.readFileSync(strip.stills.file).subarray(0, strip.stills.sizes[0]), await dmid.convert.picture(plain, 1, 319)];
	for(const [i, jpeg] of jpegs.entries()) {
		fs.writeFileSync(path.join(dir, 'plain.jpg'), jpeg);
		middles(640, 358, '-i', path.join(dir, 'plain.jpg')).forEach((p, n) => p.forEach((v, c) => assert.ok(Math.abs(v - patches[n][c]) <= 6, `picture ${i}: ${p}`)));
	}
});

test('libraries: covers that are chosen, and those of pictures', { skip: noFfmpeg }, () => withMock({}, async (mock, start) => {
	const dir = folder(), e = await start(folder(), { env: process.env }), photo = path.join(dir, 'reef.jpg'), front = path.join(dir, 'front.png');
	draw('-i', 'color=c=0x208040:s=320x240:d=1', '-frames:v', '1', photo);
	draw('-i', 'color=c=0x802040:s=320x240:d=1', '-frames:v', '1', front);
	const file = await e.libraryCreate('Reef');
	await over(e, (await e.upload([{ file: photo }]))[0]);
	await e.libraryAdd(file, [photo]);
	const lib = await e.libraryRead(file);
	assert.match(await e.libraryCover(file, lib.entries[0].id), /^data:image\/jpeg;base64,/, 'a picture is its own cover, as when it is published');

	// The library file can move to another computer together with its pictures.
	lib.cover = lib.entries[0].cover = front;
	await e.libraryWrite(file, lib);
	const written = JSON.parse(fs.readFileSync(file, 'utf8')), expected = path.relative(path.dirname(file), front).split(path.sep).join('/');
	assert.ok(!path.isAbsolute(expected));
	assert.deepStrictEqual([written.cover, written.files[0].cover], [expected, expected]);
	for(const cover of ['0:01', 'none', undefined]) {
		const again = await e.libraryRead(file);
		assert.strictEqual(again.cover, expected, 'it stays as it is when it is written again');
		again.entries[0].cover = cover;
		await e.libraryWrite(file, again);
		assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).files[0].cover, cover);
	}
}));

test('libraries: nothing that is saved takes the place of a library file', () => withMock({}, async (mock, start) => {
	const e = await start(folder()), dir = folder(), file = await e.libraryCreate('Reef'), other = await e.libraryCreate('Forest');
	const text = fs.readFileSync(file, 'utf8'), others = fs.readFileSync(other, 'utf8'), link = path.join(dir, 'table.csv');
	for(const out of [file, path.join(path.dirname(file), '..', path.basename(path.dirname(file)), path.basename(file)), other]) await assert.rejects(e.libraryToTable(file, out), /library file, with the only key/);
	let linked = true;
	try { fs.symlinkSync(file, link); } catch(err) { linked = false; } // not everybody may do that on Windows
	if(linked) await assert.rejects(e.libraryToTable(file, link), /library file/);
	await assert.rejects(e.libraryBackUp(file, other), /library file/);
	await e.libraryBackUp(file, file);
	assert.deepStrictEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(other, 'utf8')], [text, others]);

	const copy = path.join(dir, 'copy.json');
	for(let i = 0; i < 2; i++) await e.libraryBackUp(file, copy); // a newer copy of the same library is fine
	assert.strictEqual(fs.readFileSync(copy, 'utf8'), text);
	const table = path.join(dir, 'other.csv');
	for(let i = 0; i < 2; i++) await e.libraryToTable(file, table);
	assert.match(fs.readFileSync(table, 'utf8'), /title,cover,link/);
}));

test('a crash in the moment when something is done: it is done, not in the way of itself', () => withMock({}, async (mock, start) => {
	const { file, data } = makeFile(folder(), 50000), own = folder(), to = folder(), state = path.join(own, 'state.json');
	// Goes back to what was saved last before the job was over.
	const crash = async (e, id) => {
		await e.stop();
		const saved = JSON.parse(fs.readFileSync(state, 'utf8')), j = saved.jobs.find(o => o.id === id);
		for(const k of ['uploaded', 'link', 'linkFile', 'finished'].filter(k => j.kind === 'upload' || k !== 'link')) delete j[k];
		Object.assign(j, { state: 'working', at: 0 });
		fs.writeFileSync(state, JSON.stringify(saved));
		return start(own);
	};
	let e = await start(own);
	const [id] = await e.upload([{ file }]), first = await over(e, id);
	fs.writeFileSync(file + '.dmid-upload', '{"dmid":1}\n'); // not taken away yet
	e = await crash(e, id);
	const again = await over(e, id);
	assert.deepStrictEqual([again.state, again.link, again.linkFile], ['done', first.link, file + '.dmid'], again.error);
	assert.ok(!fs.existsSync(file + '.dmid-upload'));

	const got = await e.download({ link: first.link }, to), sent = mock.count.BODY;
	assert.strictEqual((await over(e, got)).state, 'done');
	const read = mock.count.BODY;
	assert.ok(read > sent);
	e = await crash(e, got);
	const there = await over(e, got);
	assert.deepStrictEqual([there.state, there.file, mock.count.BODY], ['done', path.join(to, path.basename(file)), read], there.error);
	assert.ok(fs.readFileSync(there.file).equals(data));
	// Another file with that name is not taken for it.
	fs.writeFileSync(there.file, 'something else');
	e = await crash(e, got);
	const other = await over(e, got);
	assert.deepStrictEqual([other.state, /already exists/.test(other.error)], ['failed', true]);
}));

test('settings: what the command line tool uses is there at the first start', () => {
	const crypt = { ready: () => true, encrypt: text => Buffer.from(text).reverse(), decrypt: data => Buffer.from(data).reverse().toString() };
	const dir = folder(), config = path.join(dir, 'config.json'), nothing = { XDG_CONFIG_HOME: dir, APPDATA: dir };
	const load = env => new Settings(path.join(folder(), 'settings.json'), crypt).load(env);
	const named = { DMID_HOST: 'news.example.com:443', DMID_USER: 'u', DMID_PASS: 'p', DMID_GROUPS: 'alt.binaries.test' };
	const first = v => { const { host, port, user, pass } = v.servers[0]; return [host, port, user, pass]; };
	assert.deepStrictEqual(load(nothing).servers, []);
	assert.deepStrictEqual(first(load(Object.assign({}, nothing, named))), ['news.example.com:443', undefined, 'u', 'p'], 'without a file');
	assert.deepStrictEqual(load(Object.assign({}, nothing, named)).post.groups, ['alt.binaries.test']);
	fs.writeFileSync(config, JSON.stringify({ servers: [{ host: 'a.example.com', port: 1119, user: 'a', pass: 'old', tls: false }, { host: 'b.example.com' }], small: { sizes: [720] } }));
	const both = load({ DMID_CONFIG: config, DMID_PASS: 'new' });
	assert.deepStrictEqual([first(both), both.servers.length, both.small], [['a.example.com', 1119, 'a', 'new'], 2, { sizes: [720] }]);
	fs.writeFileSync(config, '{"servers": [{"host": "not a host"}]}');
	assert.deepStrictEqual(load({ DMID_CONFIG: config }).servers, [], 'what cannot be used is left out');
});

test('settings: a password only goes to the server that it was entered for', () => {
	const s = new Settings(path.join(folder(), 'settings.json'), { ready: () => false });
	s.load({ DMID_CONFIG: path.join(root, 'none.json') });
	const known = { host: 'localhost', port: 1119, user: 'u', tls: false }, tls = { host: 'news.example.com', user: 'u' };
	s.values.servers = [Object.assign({ pass: 'secret' }, known), Object.assign({ pass: 'other' }, tls)];
	const pass = (server, more) => s.filled({ servers: [Object.assign({ hasPass: true }, server, more)] }).servers[0].pass;
	assert.strictEqual(pass(known), 'secret');
	assert.strictEqual(pass(known, { connections: 20 }), 'secret');
	assert.strictEqual(pass(known, { host: 'localhost:1119', port: undefined }), 'secret');
	for(const more of [{ host: 'other' }, { port: 1120 }, { port: undefined }, { user: 'v' }, { tls: true }]) assert.strictEqual(pass(known, more), '', JSON.stringify(more));
	assert.deepStrictEqual([pass(tls), pass(tls, { port: 563 }), pass(tls, { port: 443 }), pass(tls, { tls: false })], ['other', 'other', '', '']);
	assert.strictEqual(pass(known, { host: 'other', pass: 'typed' }), 'typed');
});

// --------------------------------------------------------------- looking after uploads

const GROUP = quick.cs * quick.gs;
// Takes articles off the server: whole groups, and single ones as [type, index]. Returns how many.
function lose(mock, text, groups, single = []) {
	const link = dmid.link.parse(text), l = new dmid.Layout(link, new dmid.Layout(link).rowsFor()), s = new dmid.Sealer(link), before = mock.articles.size;
	for(const [type, index] of [...groups.flatMap(g => [...l.groupArticles(g)]), ...single]) for(let a = 0; a < 5; a++) mock.articles.delete(s.messageId(type, index, a));
	return before - mock.articles.size;
}
const cared = (e, id) => e.careList().find(c => c.id === id);
const soon = { begin: 0, first: 200, limit: 200, doubt: 200 };
const looked = (e, id, after) => until('it was checked', () => { const c = cared(e, id); return c && !c.progress && !c.asked && c.checked > after && c; });

test('looking after uploads: they are checked and repaired by themselves', () => withMock({}, async (mock, start) => {
	const { file, data } = makeFile(folder(), GROUP * 12, 'heron.mkv'), own = folder();
	let e = await start(own, { wait: soon });
	const { link } = await over(e, (await e.upload([{ file }]))[0]), id = dmid.link.id(dmid.link.parse(link)), was = cared(e, id);
	assert.deepStrictEqual([was.name, was.size, was.file, was.state, was.library], ['heron.mkv', GROUP * 12, file, 'new', false]);
	assert.ok(was.next > was.added + 100);
	mock.opts.latency = 40; // or a fast computer has nothing to tell on the way
	let gone = lose(mock, link, [3, 7], [['p', 0], ['x', 2]]), c = await looked(e, id, 0);
	mock.opts.latency = 0;
	assert.deepStrictEqual([c.state, c.result.missing, c.result.restored, c.mended.parts, c.result.rows, c.result.articles], ['fine', gone, gone, gone, 1, 13 * 11]);
	assert.ok(e.seen.some(([name, v]) => name === 'care' && v.progress && v.progress.done > 0));
	assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).sort(), ['heron.mkv', 'heron.mkv.dmid']);
	// Something was missing, so it is looked at again soon. Taking the upload off its list changes nothing.
	await e.clear('upload');
	gone = lose(mock, link, [], [['d', 5]]);
	c = await looked(e, id, c.checked);
	assert.deepStrictEqual([e.list().length, c.result.restored], [0, gone]);
	c = await looked(e, id, c.checked);
	assert.ok(c.result.missing === 0 && c.next - c.checked === 14 * 86400000, `${c.next - c.checked}`);
	assert.ok(c.mended.parts === gone && c.mended.at < c.checked);
	await e.stop();

	// Without the original, more can be lost than can be repaired.
	const kept = file + '.kept';
	fs.renameSync(file, kept);
	lose(mock, link, [1, 2, 3], [['d', 80]]);
	e = await start(own, { wait: soon });
	e.careCheck(id);
	c = await looked(e, id, c.checked);
	assert.deepStrictEqual([c.state, c.result.lost, c.result.restored], ['lost', [{ what: '', groups: 3, of: 12 }], 1]);
	const told = () => e.seen.filter(([name]) => name === 'lost').length;
	assert.strictEqual(told(), 1);
	await assert.rejects(e.careOriginal(id, makeFile(folder(), 5).file), /not have the same size/);
	// A check that is going on does not know of the file. It is not the one to wait for.
	mock.opts.latency = 40;
	e.careCheck(id);
	await until('it is being checked', () => { const { progress } = cared(e, id); return progress && progress.done > 0; });
	await e.careOriginal(id, makeFile(folder(), GROUP * 12).file);
	mock.opts.latency = 0;
	c = await looked(e, id, c.checked);
	assert.match(c.result.problem, /is not the file that was uploaded/);
	assert.deepStrictEqual([c.state, told()], ['lost', 1], 'that is said once');
	await e.careOriginal(id, kept);
	c = await looked(e, id, c.checked);
	assert.deepStrictEqual([c.state, c.result.restored, c.result.problem], ['fine', 33, undefined]);
	const to = folder();
	await over(e, await e.download({ link }, to));
	assert.ok(readable(to, 'heron.mkv').equals(data));

	// Which file is the original is remembered at once, even if nothing can be checked now. cubic review 6501982138
	await e.configure(Object.assign({}, e.settingsForTest, { servers: [] }));
	const copy = makeFile(folder(), GROUP * 12).file;
	await e.careOriginal(id, copy);
	await until('that is saved', () => JSON.parse(fs.readFileSync(path.join(own, 'state.json'), 'utf8')).care[0].file.path === copy, 2000);

	await e.careRemove(id);
	assert.deepStrictEqual([e.careList(), e.seen.pop()], [[], ['uncared', id]]);
	assert.throws(() => e.careCheck(id), /not in the list/);
}));

test('what the app says to those who look at something else', () => { // cubic review 6501982138
	assert.deepStrictEqual(notice('ended', { kind: 'upload', state: 'done', name: 'Reef' }), { title: 'Uploaded Reef', body: '' });
	assert.deepStrictEqual(notice('ended', { kind: 'rows', state: 'failed', name: 'Reef', error: 'The disk is full' }), { title: 'Could not add repair data to Reef', body: 'The disk is full' });
	assert.match(notice('lost', { name: 'Reef' }).body, /The original file can bring it back/);
	const library = notice('lost', { name: 'Reef', library: true });
	assert.ok(!/original/.test(library.body) && library.place === 'care');
	assert.strictEqual(notice('status', { working: 1 }), undefined);
});

test('looking after uploads: only when and how the settings say', () => withMock({}, async (mock, start) => {
	const { file } = makeFile(folder(), GROUP * 12), own = folder(), never = { care: { every: 0, limit: 0 } };
	let e = await start(own, { wait: soon, set: never });
	const { link } = await over(e, (await e.upload([{ file }]))[0]), id = dmid.link.id(dmid.link.parse(link));
	assert.strictEqual(cared(e, id).next, null);
	const before = mock.count.STAT;
	await sleep(400);
	assert.deepStrictEqual([mock.count.STAT, cared(e, id).checked], [before, undefined]);
	// By hand it always can be.
	lose(mock, link, [5]);
	e.careCheck();
	let c = await looked(e, id, 0);
	assert.deepStrictEqual([c.state, c.result.restored, c.next], ['fine', 11, null]);
	// If that changes, it is due at once.
	await e.configure(Object.assign({}, e.settingsForTest, { care: { every: 7, limit: 0 } }));
	assert.strictEqual(cared(e, id).next, c.checked + 200);

	// A limit on what is read. The rest has its turn at the next check.
	fs.rmSync(file);
	const tiny = GROUP / 1e9;
	await e.configure(Object.assign({}, e.settingsForTest, { care: { every: 7, limit: tiny } }));
	c = await looked(e, id, c.checked);
	lose(mock, link, [], [['d', 0], ['d', 8], ['d', 16]]);
	e.careCheck(id);
	c = await looked(e, id, c.checked);
	assert.deepStrictEqual([c.state, c.result.restored, c.result.skipped], ['missing', 1, 2 * GROUP]);
	assert.strictEqual(c.next, c.checked + 200);
	c = await until('all is back', () => { const now = cared(e, id); return now.state === 'fine' && !now.progress && now; });

	// Without a newsgroup it can only look.
	await e.configure(Object.assign({}, e.settingsForTest, { post: { groups: [] }, care: { every: 7, limit: 0 } }));
	lose(mock, link, [], [['d', 0]]);
	const { size } = mock.articles;
	e.careCheck(id);
	c = await looked(e, id, c.checked);
	assert.deepStrictEqual([c.state, c.result.missing, c.result.restored, mock.articles.size], ['missing', 1, 0, size]);
	// If the server has a problem with a sample, nobody knows how it is. review 6502566386 P2
	const all = new Set(mock.articles.keys());
	mock.onbody = name => all.has(name) ? '403 internal fault' : null;
	e.careCheck(id);
	c = await looked(e, id, c.checked);
	mock.onbody = null;
	assert.deepStrictEqual([c.state, c.result.unread], ['unsure', 0]);
	assert.match(c.result.problem, /403 internal fault/);
	for(const care of [{ every: 1.5 }, { every: -1 }, { every: 400 }, { limit: '5' }, { limit: -1 }])
		await assert.rejects(e.configure(Object.assign({}, e.settingsForTest, { care })), /should be/, JSON.stringify(care));
}));

test('looking after uploads: a server that is away says nothing about them', () => withMock({}, async (mock, start) => {
	const { file } = makeFile(folder(), GROUP * 12), own = folder(), { port } = mock;
	// This one is not to check it: what was found to be fine is left alone for two weeks.
	let e = await start(own);
	const { link } = await over(e, (await e.upload([{ file }]))[0]), id = dmid.link.id(dmid.link.parse(link));
	await e.stop();
	lose(mock, link, [3]);
	await mock.stop();
	e = await start(own, { wait: soon });
	const c = await until('it has tried', () => cared(e, id).error && cared(e, id));
	assert.deepStrictEqual([c.state, c.tries, c.checked], ['new', 1, undefined]);
	assert.match(c.error, /ECONNREFUSED/);
	assert.ok(c.next > Date.now() + 200000);
	await mock.start(port);
	e.wake();
	const now = await looked(e, id, 0);
	assert.deepStrictEqual([now.state, now.error, now.result.restored], ['fine', undefined, 11]);
}));

test('looking after uploads: libraries, links from elsewhere, and what an older version left', () => withMock({}, async (mock, start) => {
	const own = folder(), dir = folder(), quiet = { set: { care: { every: 0 } } };
	let e = await start(own, quiet);
	const files = ['a.bin', 'b.bin', 'c.bin'].map(n => makeFile(dir, GROUP * 12, n).file), all = [];
	for(const file of files) all.push(await over(e, (await e.upload([{ file }]))[0]));
	const lib = await e.libraryCreate('Reef');
	await e.libraryAdd(lib, all.map(j => j.link));
	await over(e, await e.libraryPublish(lib));
	assert.deepStrictEqual(e.careList().map(c => [c.name, c.library]), [['a.bin', false], ['b.bin', false], ['c.bin', false], ['Reef', true]]);
	const [, , third, shelf] = e.careList().map(c => c.id);
	// Files that are looked after by themselves are left out there.
	await e.careRemove(third);
	const gone = lose(mock, all[0].link, [2]) && lose(mock, all[2].link, [4]);
	e.careCheck(shelf);
	const c = await looked(e, shelf, 0);
	assert.deepStrictEqual([c.state, c.result.restored], ['fine', gone]);
	await e.stop();

	// What the version before this one kept.
	const state = JSON.parse(fs.readFileSync(path.join(own, 'state.json'), 'utf8'));
	delete state.care;
	fs.writeFileSync(path.join(own, 'state.json'), JSON.stringify(state));
	e = await start(own, quiet);
	assert.deepStrictEqual(e.careList().map(o => [o.name, o.library, o.file]), [...files.map(f => [path.basename(f), false, f]), ['Reef', true, undefined]]);
	await e.careRemove(shelf);
	await e.stop();
	e = await start(own, quiet);
	assert.strictEqual(e.careList().length, 3, 'it stays away');

	// From the command line tool, or from someone else.
	const other = await start(folder(), quiet);
	assert.strictEqual(await other.careAdd(files[0] + '.dmid'), await other.careAdd(all[0].link));
	await other.careAdd(files[1]);
	assert.deepStrictEqual(other.careList().map(o => [o.name, o.file]), files.slice(0, 2).map(f => [path.basename(f), f]));
	await assert.rejects(other.careAdd('nonsense'), /no such file/);
	other.careCheck();
	const [first] = other.careList(), r = await looked(other, first.id, 0);
	assert.deepStrictEqual([r.state, r.result.restored], ['fine', 11]);
}));

test('looking after uploads: adding repair data and reading all of it are jobs', () => withMock({}, async (mock, start) => {
	const quiet = { set: { care: { every: 0 } } }, { file, data } = makeFile(folder(), GROUP * 12), own = folder();
	const e = await start(own, Object.assign({ how: { rows: 0 } }, quiet));
	const { link } = await over(e, (await e.upload([{ file }]))[0]), id = dmid.link.id(dmid.link.parse(link)), count = mock.articles.size;
	delete e.opts.how.rows;
	e.careCheck(id);
	let c = await looked(e, id, 0);
	assert.deepStrictEqual([c.result.rows, c.result.usual], [0, 1]);
	const added = await over(e, await e.careJob(id, 'rows'));
	assert.deepStrictEqual([added.state, added.error, added.name, added.kind], ['done', undefined, path.basename(file), 'rows']);
	assert.deepStrictEqual([mock.articles.size - count, cared(e, id).result.rows], [11, 1]);
	assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).length, 2);

	// From the server, if the original is gone. Leaving it half done leaves nothing behind.
	lose(mock, link, [], Array.from({ length: 8 }, (_, i) => ['x', i]).concat([['y', 0], ['y', 1], ['y', 2]]));
	fs.rmSync(file);
	// The server takes its time as soon as it has the first article. cubic review 6501982138
	const inTheMiddle = async () => {
		mock.onpost = articleId => { if(!mock.history.has(articleId)) mock.opts.latency = 700; };
		const before = mock.articles.size, begun = await e.careJob(id, 'rows');
		await until('it posts', () => mock.articles.size > before);
		assert.strictEqual(job(e, begun).state, 'working');
		assert.ok(fs.readdirSync(path.join(own, 'work')).length > 0);
		return begun;
	};
	const undisturbed = () => { mock.onpost = null; mock.opts.latency = 0; };
	const stopped = await inTheMiddle();
	assert.strictEqual(await e.careJob(id, 'rows'), stopped);
	await e.remove(stopped);
	undisturbed();
	assert.ok(mock.articles.size - count < 11, 'it was not done');
	assert.deepStrictEqual(fs.readdirSync(path.join(own, 'work')), []);

	// Whoever does not want to look after it any more does not want these jobs either: not
	// one that is going on, not one that waits, and not one that failed. The same review.
	await inTheMiddle();
	const waiting = await e.careJob(id, 'full');
	e.pause(waiting);
	await e.careRemove(id);
	undisturbed();
	assert.deepStrictEqual([e.careList(), e.list().filter(j => j.care && j.state !== 'done')], [[], []]);
	assert.deepStrictEqual(fs.readdirSync(path.join(own, 'work')), []);
	assert.strictEqual(e.list().find(j => j.id === added.id).state, 'done', 'what was done stays in the list');
	assert.strictEqual(await e.careAdd(link), id);
	assert.strictEqual((await over(e, await e.careJob(id, 'rows'))).state, 'done');
	assert.strictEqual(mock.articles.size - count, 11);

	// Articles that the server says it has, but that are broken.
	const l = new dmid.Layout(dmid.link.parse(link), 1), s = new dmid.Sealer(dmid.link.parse(link));
	for(const [type, index] of l.groupArticles(6)) mock.articles.set(s.messageId(type, index, 0), { body: Buffer.from('nothing\r\n') });
	const read = await over(e, await e.careJob(id, 'full'));
	assert.deepStrictEqual([read.state, read.repaired, read.lost], ['done', 11, undefined]);
	c = cared(e, id);
	assert.deepStrictEqual([c.state, c.result.full, c.mended.parts], ['fine', true, 11]);
	const to = folder();
	await over(e, await e.download({ link }, to));
	assert.ok(readable(to, path.basename(file)).equals(data));
	await assert.rejects(e.careJob(id, 'other'), /no such job/);
}));

test('a download with more damage than its groups can repair says what it is doing', () => withMock({}, async (mock, start) => {
	const { file, data } = makeFile(folder(), GROUP * 120), e = await start(folder(), { set: { care: { every: 0 } } }), to = folder();
	const { link } = await over(e, (await e.upload([{ file }]))[0]);
	lose(mock, link, [50, 51]);
	const id = await e.download({ link }, to), done = await over(e, id);
	assert.deepStrictEqual([done.state, done.error], ['done', undefined]);
	assert.ok(readable(to, path.basename(file)).equals(data));
	const steps = new Set(e.seen.filter(([name, v]) => name === 'job' && v.id === id && v.progress).map(([, v]) => v.progress.step));
	assert.ok(steps.has('get') || steps.has('rescue') || steps.has('check'), [...steps].join());
	assert.deepStrictEqual(fs.readdirSync(to), [path.basename(file)]);
	// Taken off the list while parts are missing, it leaves nothing behind.
	lose(mock, link, [20, 21, 22]);
	const again = await over(e, await e.download({ link }, to));
	assert.strictEqual(again.state, 'failed');
	assert.match(again.error, /lost too much/);
	await e.remove(again.id);
	assert.deepStrictEqual(fs.readdirSync(to), [path.basename(file)]);
}));

test('video players: only what can be started counts', { skip: process.platform === 'win32' && 'there every file can be started' }, () => {
	const [a, b, c] = [folder(), folder(), folder()], env = { PATH: [a, b, c].join(path.delimiter) };
	fs.mkdirSync(path.join(a, 'mpv'));
	fs.writeFileSync(path.join(b, 'mpv'), 'notes', { mode: 0o644 });
	assert.deepStrictEqual(players.find('linux', env), []);
	fs.writeFileSync(path.join(c, 'mpv'), '#!/bin/sh\n', { mode: 0o755 });
	assert.deepStrictEqual(players.find('linux', env), [{ name: 'mpv', file: path.join(c, 'mpv') }]);
});

// Review 6487083503: pictures and scripts that were not there.
test('the package: everything that the app and its scripts refer to is there', () => {
	const at = name => path.join(__dirname, '..', name), read = name => fs.readFileSync(at(name), 'utf8').replace(/\r\n/g, '\n'); // Git on Windows
	const build = read('electron-builder.yml'), files = [...build.matchAll(/^\t? *(?:- )?(?:(?:icon|include): )?((?:icons|scripts)\/[\w.@-]+)$/gm)].map(m => m[1]);
	for(const [call] of read('main.js').matchAll(/path\.join\(__dirname, .*?\)/g)) {
		const [first, ...rest] = [...call.matchAll(/'([^']+)'/g)].map(m => m[1]);
		if(first === 'icons') files.push(...rest.filter(n => n.includes('.')).map(n => `icons/${n}`));
	}
	for(const script of Object.values(JSON.parse(read('package.json')).scripts)) files.push(...Array.from(script.matchAll(/node (\S+)/g), m => m[1]));
	for(const name of ['scripts/winfsp.js', 'scripts/installer.nsh', 'icons/tray.png', 'icons/icon.png', 'icons/icon.ico', 'icons/icon.icns', 'scripts/tools.js', 'test/app.js']) assert.ok(files.includes(name), name);
	assert.deepStrictEqual(files.filter(name => !fs.existsSync(at(name))), []);
	// These two lines put into the package what is outside of this folder in the repository.
	assert.match(build, /- from: \.\.\/lib\/dmid\n {4}to: lib\/dmid\n/);
});

// On Windows, where the files of this come from, they are run as well. Elsewhere it looks at them if they were fetched.
const winTools = path.join(__dirname, '..', 'tools', 'win32-x64', 'ffmpeg.exe');
test('the ffmpeg for Windows: knows everything that it is told for a graphics card, and takes the last driver of older ones', { skip: !fs.existsSync(winTools) && 'it was not fetched' }, () => {
	const all = fs.readFileSync(winTools).toString('latin1'), needs = /\0(\d{3}\.\d+)\0+The minimum required Nvidia driver for nvenc/.exec(all);
	assert.ok(needs, 'it says which driver it needs');
	assert.ok(Number(needs[1]) <= 580, `a GeForce GTX 1080 Ti has the driver 580 at most, and this needs ${needs[1]}`);
	const info = { stream: 0, width: 3840, height: 2160, bitrate: 1e8, duration: 100, fps: { num: 30, den: 1 }, channels: 2 }, want = dmid.convert.plan(info, { sizes: [480], stills: true });
	const help = what => process.platform === 'win32' ? execFileSync(winTools, ['-hide_banner', '-h', what], { encoding: 'utf8' }) : null, asked = new Map();
	const said = what => { if(!asked.has(what)) asked.set(what, help(what)); return asked.get(what); };
	for(const m of dmid.convert.methods('auto', 'win32', [])) {
		const [encoder, ...options] = m.codec, [, filter, values] = /^([a-z0-9_]+)=(.*?)(,|$)/.exec(m.scale(854, 480));
		for(const name of [encoder, filter]) assert.ok(all.includes(`${name}\0`), name);
		if(process.platform !== 'win32') continue;
		const about = said(`encoder=${encoder}`);
		assert.match(about, /^Encoder /);
		for(let i = 0; i < options.length; i += 2) {
			const at = about.search(new RegExp(`^ +${options[i]} +<`, 'm'));
			assert.ok(at >= 0, `${encoder} does not know ${options[i]}`);
			const rest = about.slice(at).split(/\n {2}-/)[0];
			if(/^[a-z]/.test(options[i + 1]) && !/^ +\S+ +<string>/.test(rest)) assert.match(rest, new RegExp(`^ +${options[i + 1]} `, 'm'), `${encoder} ${options[i]} ${options[i + 1]}`);
		}
		for(const v of values.split(':')) if(v.includes('=')) assert.match(said(`filter=${filter}`), new RegExp(`^ +${v.split('=')[0]} +<`, 'm'), `${filter} ${v}`);
		const args = dmid.convert.command(m, 'in.mp4', info, want, 'out'); // the kinds of hardware that it can read with
		if(args.includes('-hwaccel') && m.input[1] !== 'auto') assert.match(execFileSync(winTools, ['-hide_banner', '-hwaccels'], { encoding: 'utf8' }), new RegExp(`^${m.input[1]}\\s*$`, 'm'));
	}
});

// Review 6487528007 P2 and P3.
test('the ffmpeg that comes with the app: fetched again if a part of it is gone', () => {
	const tools = require('../scripts/tools');
	for(const system of Object.keys(tools.BUILDS)) {
		const dir = folder(), all = [...tools.BUILDS[system].archives.flatMap(a => Object.values(a.files)), 'COPYING.txt', 'README.txt'];
		assert.ok(all.some(f => /^ffprobe/.test(f)) && !tools.complete(system, dir));
		for(const f of all) fs.writeFileSync(path.join(dir, f), 'x');
		assert.ok(!tools.complete(system, dir), 'nobody knows where these are from');
		fs.writeFileSync(path.join(dir, '.from'), 'another version');
		assert.ok(!tools.complete(system, dir));
		fs.writeFileSync(path.join(dir, '.from'), tools.stampOf(system));
		assert.ok(tools.complete(system, dir));
		for(const f of all) {
			fs.renameSync(path.join(dir, f), path.join(dir, 'away'));
			assert.ok(!tools.complete(system, dir), `${system} without ${f}`);
			fs.renameSync(path.join(dir, 'away'), path.join(dir, f));
		}
	}
	const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'tools.js'), ...args], { encoding: 'utf8' });
	assert.deepStrictEqual([run('amiga-m68k').status, run('amiga-m68k').stderr], [1, 'There is no ffmpeg for amiga-m68k in this list. Install ffmpeg instead.\n']);
	if(process.platform === 'linux') assert.deepStrictEqual([run().status, run().stdout], [0, 'Nothing to fetch: on Linux the app uses the ffmpeg that is installed.\n']);
});

test('what the drive needs on Windows: made again if a part of it is gone, or has changed', () => {
	const winfsp = require('../scripts/winfsp'), dir = folder();
	for(const f of winfsp.FILES) fs.writeFileSync(path.join(dir, f), 'x');
	assert.ok(!winfsp.complete(dir), 'it was made from something else');
	fs.writeFileSync(path.join(dir, '.from'), winfsp.stamp());
	assert.ok(winfsp.complete(dir));
	fs.rmSync(path.join(dir, 'dmid-drive.exe'));
	assert.ok(!winfsp.complete(dir));
	// cubic review 5065118012: from any of these
	assert.deepStrictEqual(winfsp.PARTS.map(f => path.basename(f)), ['bridge.cs', 'windows.js', 'gpl-3.0.txt', 'winfsp.js']);
	for(const part of winfsp.PARTS) assert.notStrictEqual(winfsp.stamp(f => fs.readFileSync(f, 'utf8') + (f === part ? ' ' : '')), winfsp.stamp(), part);
	// The licence of WinFsp asks for its notice and its address in the window and in the guides.
	const page = fs.readFileSync(path.join(__dirname, '..', 'page', 'sections.html'), 'utf8'), main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
	assert.ok(page.includes('WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos') && main.includes("'https://github.com/winfsp/winfsp'"));
	for(const guide of ['../README.md', '../../docs/dmid/README.md']) {
		const text = fs.readFileSync(path.join(__dirname, guide), 'utf8');
		assert.ok(text.includes('WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos') && text.includes('https://github.com/winfsp/winfsp'), guide);
	}
});

test('examining a folder leaves out what is no footage', async () => {
	const dir = folder(), inside = path.join(dir, 'day 1');
	fs.mkdirSync(inside);
	for(const n of ['clip10.mp4', 'clip2.mp4', 'clip2.mp4.dmid', 'clip3.mp4.dmid-upload', 'clip3.mp4.dmid.0a1b2c3d4e5f.new', 'clip3.mp4.dmid-upload.0a1b2c3d4e5f.new', 'clip3.mp4.dmid-upload.tmp', 'clip2.mp4.dmid-rows', 'clip2.mp4.dmid-rows.tmp',
		'.hidden', 'Thumbs.db', 'x.1234abcd.part', 'x.1234abcd.part.holes']) fs.writeFileSync(path.join(inside, n), 'x');
	fs.writeFileSync(path.join(inside, 'empty.mp4'), '');
	const e = new Engine(folder(), { env: none });
	const found = async () => (await e.examine([dir, path.join(inside, 'clip2.mp4'), path.join(dir, 'gone')])).map(f => f.name);
	assert.deepStrictEqual(await found(), ['clip2.mp4', 'clip10.mp4']);
	// A link that leads back into a folder around it. Review 6487083503.
	try { fs.symlinkSync(dir, path.join(inside, 'again'), 'junction'); } catch(err) { return; }
	assert.deepStrictEqual(await found(), ['clip2.mp4', 'clip10.mp4']);
});
