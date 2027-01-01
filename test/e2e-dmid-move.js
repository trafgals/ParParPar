"use strict";

// "Move into the library": uploaded from where it is, read back, compared, then deleted here.
// Run: node test/e2e-dmid-move.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');
const { fakeFfmpeg } = require('./support/fake-ffmpeg');

const { library, curate, move } = dmid;
const old = new Date(Date.now() - 100000);

async function setUp(t) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-move-')));
	const mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	t.after(async () => {
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const at = name => path.join(dir, name);
	const write = (name, data) => {
		fs.mkdirSync(path.dirname(at(name)), { recursive: true });
		fs.writeFileSync(at(name), data);
		fs.utimesSync(at(name), old, old);
		return at(name);
	};
	const lib = at('archive.json'), sizes = { big: 300000, pack: { bytes: 500000, files: 100 } };
	await curate.create(lib, { title: 'Archive' });
	const how = more => Object.assign({ sizes }, more);
	const publish = more => curate.publish(lib, conn, how(more));
	const moveIn = async (names, more) => move.move(lib, await move.choose(lib, names.map(at), more), conn, how(more));
	const link = async () => curate.linkOf(await curate.load(lib));
	// What a reader finds in the folders: { path: content }
	const seen = async () => {
		const list = await library.fetchLibrary(await link(), [pool]), out = {};
		if(!list.folders) return out;
		for await (const e of library.openFolders(list.folders, [pool]).all()) if(!e.folder)
			out[`${e.path}/${e.name}`] = e.size ? Buffer.from(await new dmid.Reader(e.link, [pool]).read(e.offset, e.offset + e.size, {})) : Buffer.alloc(0);
		return out;
	};
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
		DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
	const run = (...args) => new Promise(resolve => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	return { dir, at, write, mock, pool, conn, lib, how, publish, moveIn, link, seen, run };
}

// Some files of all kinds, and what a reader is to find of them.
function footage(write) {
	const out = {};
	const files = { 'big.bin': crypto.randomBytes(450000), 'empty': Buffer.alloc(0), 'a/one.txt': Buffer.from('one'), 'a/b/two.txt': crypto.randomBytes(5000) };
	for(let i = 0; i < 30; i++) files[`many/${i}.jpg`] = crypto.randomBytes(2000 + i);
	for(const [n, data] of Object.entries(files)) {
		write('card/' + n, data);
		out['card/' + n] = data;
	}
	return out;
}
const filesIn = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? filesIn(path.join(dir, e.name)) : [e.name]);

test('a folder is moved in: gone from here, and it stays in the library', async t => {
	const { at, write, lib, moveIn, publish, seen } = await setUp(t);
	const want = footage(write);
	const r = await moveIn(['card']);
	assert.deepStrictEqual([r.kept, r.files], [[], Object.keys(want).length]);
	assert.strictEqual(r.bytes, Object.values(want).reduce((a, b) => a + b.length, 0));
	assert.deepStrictEqual(fs.readdirSync(at('card')), [], 'the folder itself stays, what was in it is gone');
	assert.strictEqual((await curate.load(lib)).folders[0].moved, true);
	assert.deepStrictEqual(await seen(), want);

	// Publishing again, also from scratch, does not take out what is not here any more.
	assert.strictEqual((await publish()).changed, false);
	await publish({ restart: true });
	assert.deepStrictEqual(await seen(), want);
	// Not even when the folder itself is gone.
	fs.rmdirSync(at('card'));
	await publish();
	assert.deepStrictEqual(await seen(), want);
	assert.deepStrictEqual((await moveIn(['card'])).files, 0);

	// What comes into it later is moved the next time.
	want['card/new.txt'] = Buffer.from('new');
	write('card/new.txt', want['card/new.txt']);
	const next = await moveIn(['card']);
	assert.deepStrictEqual([next.files, next.kept, fs.readdirSync(at('card'))], [1, [], []]);
	assert.deepStrictEqual(await seen(), want);
});

// What was moved in has no other copy, so a list that does not know it must never take the place of the newest one.
test('a video that is moved in has its small version before it is deleted here', { skip: process.platform === 'win32' && 'a stand-in for ffmpeg cannot be started on Windows' }, async t => {
	const { dir, at, write, pool, moveIn, link } = await setUp(t), env = fakeFfmpeg(dir).env({ speed: { libx264: 1 } }), data = crypto.randomBytes(5000);
	write('card/clip.mp4', data);
	let early = null;
	const r = await moveIn(['card'], { env, small: dmid.small.DEFAULT, sizes: { big: 300000, video: 2000, pack: { bytes: 500000, files: 100 } }, onlisted: async list => {
		early = [fs.existsSync(at('card/clip.mp4')), (await dmid.versions.fetchList((await library.openFolders(list.folders, [pool]).find('card', 'clip.mp4')).link, [pool])).versions.length];
	} });
	assert.deepStrictEqual([r.files, r.kept, early], [1, [], [true, 2]]);
	assert.deepStrictEqual(fs.readdirSync(at('card')), []);
	const e = await library.openFolders((await library.fetchLibrary(await link(), [pool])).folders, [pool]).find('card', 'clip.mp4');
	assert.deepStrictEqual((await dmid.versions.fetchList(e.link, [pool])).versions.map(v => v.height), [480, 1080]);
});

test('publishing from an older copy of the library file takes nothing out', async t => {
	const { at, write, lib, conn, moveIn, publish, seen, link, pool } = await setUp(t), want = {}, backup = at('backup.json');
	const add = (name, data) => { want[name] = Buffer.from(data); write(name, data); };
	add('card/one.txt', 'one');
	await moveIn(['card']);
	fs.copyFileSync(lib, backup);
	// Since then: more in the same folder, a folder of its own, and a file.
	add('card/two.txt', 'two');
	add('later/three.txt', 'three');
	await moveIn(['card', 'later']);
	const film = write('film.bin', crypto.randomBytes(50000)), { link: filmLink } = await dmid.upload(Object.assign({}, conn, { file: film }));
	const edited = await curate.load(lib);
	edited.files.push({ title: 'Film', link: dmid.link.format(filmLink), series: 'Reef', season: 1, episode: 2, details: { Place: 'Cairns' } });
	await curate.save(lib, edited);
	await publish();
	assert.deepStrictEqual(await seen(), want);

	fs.copyFileSync(backup, lib);
	const said = [];
	await publish({ log: text => said.push(text) });
	assert.deepStrictEqual(await seen(), want, 'everything is still in the list');
	const { files } = await library.fetchLibrary(await link(), [pool]);
	assert.deepStrictEqual(files.map(f => [f.title, f.series, f.season, f.episode, f.details]), [['Film', 'Reef', 1, 2, [['Place', 'Cairns']]]]);
	assert.ok(said.some(s => /older copy of the library file/.test(s)), JSON.stringify(said));
	// The library file knows it all again, so what is taken out from now on stays out.
	const now = await curate.load(lib);
	assert.deepStrictEqual([now.files.map(f => f.title), now.folders.map(f => [f.name, f.moved])], [['Film'], [['card', true], ['later', true]]]);
	await curate.remove(now, ['Film', 'card/two.txt'], at('.'));
	await curate.save(lib, now);
	await publish();
	delete want['card/two.txt'];
	assert.deepStrictEqual(await seen(), want);
	assert.strictEqual((await library.fetchLibrary(await link(), [pool])).files.length, 0);
});

// An even older copy: the folder was in the library, but its files were still here.
test('a folder that was moved in after the copy of the library file was made stays too', async t => {
	const { at, write, lib, moveIn, publish, seen } = await setUp(t), want = {}, backup = at('backup.json');
	for(const n of ['card/one.txt', 'card/two.txt', 'desk/stays.txt']) {
		want[n] = Buffer.from(n);
		write(n, n);
	}
	const own = await curate.load(lib);
	for(const n of ['card', 'desk']) curate.addFolder(own, lib, at(n));
	await curate.save(lib, own);
	await publish();
	fs.copyFileSync(lib, backup);
	await moveIn(['card']);
	await publish();
	assert.deepStrictEqual(fs.readdirSync(at('card')), []);

	fs.copyFileSync(backup, lib);
	// Another one is still where it was, so it is as on the disk: what is deleted here is taken out.
	write('desk/new.txt', 'new');
	want['desk/new.txt'] = Buffer.from('new');
	await publish({ restart: true });
	assert.deepStrictEqual(await seen(), want);
	assert.deepStrictEqual((await curate.load(lib)).folders.map(f => [f.name, !!f.moved]), [['card', true], ['desk', false]]);
});

test('two programs that publish the same library at once take nothing from each other', { timeout: 60000 }, async t => {
	const { at, write, seen, lib, conn } = await setUp(t), want = {};
	for(const n of ['a', 'b', 'c']) {
		want[`${n}/file.txt`] = Buffer.from(n);
		write(`${n}/file.txt`, n);
	}
	// Each of them begins while the others are at it: the first one posts nothing before they wait for it (cubic review 6580507478, 5114142971).
	let waiting = 0, go;
	const others = new Promise(resolve => { go = resolve; }), log = text => { if(/Another program is changing/.test(text) && ++waiting === 2) go(); };
	const slow = Object.assign({}, conn, { post: new Proxy(conn.post, { get: (o, k) => k === 'post' ? async (...a) => { await others; return o.post(...a); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k] }) });
	const all = await Promise.all(['a', 'b', 'c'].map(async n => move.move(lib, await move.choose(lib, [at(n)]), slow, { log })));
	assert.strictEqual(waiting, 2);
	assert.deepStrictEqual(all.map(r => r.kept), [[], [], []]);
	assert.deepStrictEqual(await seen(), want);
	for(const n of ['a', 'b', 'c']) assert.deepStrictEqual(fs.readdirSync(at(n)), [], 'and each of them has moved its own');
});

test('two copies of the library file are published in the same moment after something was moved in with each of them (cubic review 6580506001)', async t => {
	const { at, write, moveIn, publish, seen, lib, conn } = await setUp(t), other = at('other.json'), want = {};
	for(const n of ['both/old.txt', 'a/file.txt', 'b/file.txt']) {
		want[n] = Buffer.from(n);
		write(n, n);
	}
	await moveIn(['both']);
	await publish();
	fs.copyFileSync(lib, other);
	const all = await Promise.all([[lib, 'a'], [other, 'b']].map(async ([file, n]) => move.move(file, await move.choose(file, [at(n)]), conn, {})));
	assert.deepStrictEqual(all.map(r => r.kept), [[], []]);
	await curate.publish(lib, conn, {});
	assert.deepStrictEqual(await seen(), want);
	await curate.publish(other, conn, {});
	assert.deepStrictEqual(await seen(), want);
});

test('two copies of the library file have different files of one name: both stay (cubic review 6580592826, 5114219167)', { timeout: 60000 }, async t => {
	const { at, write, moveIn, publish, seen, lib, conn } = await setUp(t), other = at('other.json');
	write('here/card/one.txt', 'old');
	await moveIn(['here/card']);
	await publish();
	fs.copyFileSync(lib, other);
	write('here/card/clip.txt', 'from here');
	write('there/card/clip.txt', 'from there, too');
	const o = JSON.parse(fs.readFileSync(other, 'utf8'));
	o.folders[0].path = 'there/card';
	fs.writeFileSync(other, JSON.stringify(o));
	// Both are about to post their list before either of them has.
	const { postHead } = library;
	let waiting = 0, go;
	const both = new Promise(resolve => { go = resolve; });
	library.postHead = async (...args) => {
		if(++waiting === 2) go();
		await both;
		return postHead(...args);
	};
	try {
		await Promise.all([[lib, 'here/card'], [other, 'there/card']].map(async ([file, n]) => move.move(file, await move.choose(file, [at(n)]), conn, {})));
	} finally { library.postHead = postHead; }
	assert.ok(waiting > 2, 'and one of them has to do it again');
	for(const file of [lib, other, lib]) await curate.publish(file, conn, {});
	const found = await seen(), all = Object.values(found).map(String);
	for(const [n, text] of [['here/card/clip.txt', 'from here'], ['there/card/clip.txt', 'from there, too']]) assert.ok(all.includes(text) || (fs.existsSync(at(n)) && fs.readFileSync(at(n), 'utf8') === text), `${n} is gone: ${Object.keys(found)}`);
	assert.ok(all.includes('old'));
});

test('another file with the name of one that was moved does not take its place', async t => {
	const { at, write, moveIn, seen } = await setUp(t);
	const first = crypto.randomBytes(1000), second = crypto.randomBytes(2000);
	write('card/IMG_0001.jpg', first);
	await moveIn(['card']);
	write('card/IMG_0001.jpg', second);
	const r = await moveIn(['card']);
	assert.strictEqual(r.files, 0);
	assert.ok(r.published.folders.left.some(l => /keeps another file of this name/.test(l.why)), JSON.stringify(r.published.folders.left));
	assert.ok(fs.readFileSync(at('card/IMG_0001.jpg')).equals(second), 'the new one stays here');
	assert.ok((await seen())['card/IMG_0001.jpg'].equals(first), 'and the old one stays in the library');
	// A folder where a file was
	fs.unlinkSync(at('card/IMG_0001.jpg'));
	write('card/IMG_0001.jpg/x', 'x');
	await assert.rejects(moveIn(['card']), /has a file of this name that was moved into it/);
	assert.ok(fs.existsSync(at('card/IMG_0001.jpg/x')));
});

test('what cannot be read back stays here', async t => {
	const { at, write, mock, lib, conn, how, publish, seen } = await setUp(t);
	const want = footage(write);
	const chosen = await move.choose(lib, [at('card')]);
	await publish(); // uploaded and checked
	// Then the server loses one article of the big file.
	const list = await seen();
	assert.strictEqual(Object.keys(list).length, Object.keys(want).length);
	const tree = library.openFolders((await library.fetchLibrary(curate.linkOf(await curate.load(lib)), conn.read)).folders, conn.read);
	const film = await tree.find('card', 'big.bin');
	const id = new dmid.Sealer(film.link).messageId('d', 0, 0);
	assert.ok(mock.articles.delete(id) || mock.articles.delete(`<${id}>`), 'there is such an article');
	const r = await move.move(lib, chosen, conn, how());
	assert.deepStrictEqual(r.kept.map(k => path.basename(k.file)), ['big.bin']);
	assert.match(r.kept[0].why, /missing on the news server/);
	assert.ok(fs.readFileSync(at('card/big.bin')).equals(want['card/big.bin']));
	assert.strictEqual(r.files, Object.keys(want).length - 1);
});

test('a file that differs from what was uploaded stays here', async t => {
	const { write, pool, at, conn } = await setUp(t);
	const data = crypto.randomBytes(100000), file = write('x.bin', data);
	const { link } = await dmid.upload(Object.assign({}, conn, { file }));
	const proof = new move.Proof([pool], {});
	assert.strictEqual(await proof.problem(file, link, 0, data.length), null);
	data[data.length - 1] ^= 1;
	write('x.bin', data);
	assert.strictEqual(await proof.problem(at('x.bin'), link, 0, data.length), 'what is on the news server is not the same');
});

test('single files are moved, and single files are taken out of a moved folder', async t => {
	const { at, dir, write, lib, conn, moveIn, publish, seen, link, pool } = await setUp(t);
	const data = crypto.randomBytes(40000);
	write('talk.mp3', data);
	await assert.rejects(moveIn(['talk.mp3']), /not uploaded yet/);
	await dmid.upload(Object.assign({}, conn, { file: at('talk.mp3') }));
	const r = await moveIn(['talk.mp3']);
	assert.deepStrictEqual([r.files, r.kept, fs.existsSync(at('talk.mp3'))], [1, [], false]);
	await publish();
	assert.strictEqual((await library.fetchLibrary(await link(), [pool])).files.length, 1);

	write('card/a/one.txt', 'one');
	write('card/a/two.txt', 'two');
	write('card/three.txt', 'three');
	await assert.rejects(moveIn(['nothing']), /no such file/);
	await moveIn(['card']);
	write('card/four.txt', 'four');
	await assert.rejects(moveIn(['card/four.txt']), /Move that folder as a whole/);
	fs.unlinkSync(at('card/four.txt'));

	const l = await curate.load(lib);
	await assert.rejects(curate.remove(l, ['card'], dir), /--forget/);
	await curate.remove(l, ['card/a'], dir);
	await curate.save(lib, l);
	await publish();
	assert.deepStrictEqual(Object.keys(await seen()), ['card/three.txt']);
	assert.strictEqual((await curate.load(lib)).folders[0].forget, undefined, 'done, so it is forgotten');
	const again = await curate.load(lib);
	await curate.remove(again, ['card'], dir, { forget: true });
	assert.strictEqual(again.folders.length, 0);
});

test('a library file and a cover picture are not deleted', async t => {
	const { at, write, lib, moveIn, seen } = await setUp(t);
	write('card/other.json', '{\n "dmidLibrary": 1, "key": "secret" }');
	const poster = write('card/poster.jpg', 'picture');
	write('card/x.txt', 'x');
	const l = await curate.load(lib);
	l.cover = 'card/poster.jpg';
	// As if it had been tried before, so that this needs no ffmpeg.
	l.posted.covers[await curate.coverKey(null, { file: poster })] = '';
	await curate.save(lib, l);
	await assert.rejects(moveIn(['archive.json']), /library file/);
	await moveIn(['card']);
	assert.ok(fs.existsSync(at('card/other.json')), 'it holds a key');
	assert.ok(fs.existsSync(at('card/poster.jpg')), 'the library needs it');
	assert.ok(!fs.existsSync(at('card/x.txt')));
	assert.deepStrictEqual(Object.keys(await seen()).sort(), ['card/poster.jpg', 'card/x.txt']);
});

test('an inbox takes what has stopped changing, and gives a second file of a name another one', async t => {
	const { at, write, lib, conn, how, seen } = await setUp(t);
	const { folder, inbox } = await move.openInbox(lib, at('Inbox'), { quiet: 300 });
	const round = async () => {
		const { ready, leave } = await inbox.look();
		if(!ready) return null;
		const result = await move.move(lib, { folders: [folder], files: [] }, conn, how({ leave }));
		return { result, renamed: await inbox.after(result) };
	};
	const wait = () => new Promise(r => setTimeout(r, 350));
	const first = crypto.randomBytes(3000);
	write('Inbox/a.jpg', first);
	write('Inbox/film.mp4.part', 'half');
	assert.strictEqual(await round(), null, 'it may still be written to');
	await wait();
	// One that has just come waits, the other goes.
	write('Inbox/big.bin', 'x');
	let r = await round();
	assert.deepStrictEqual([r.result.files, r.result.kept, fs.readdirSync(at('Inbox')).sort()], [1, [], ['big.bin', 'film.mp4.part']]);
	assert.deepStrictEqual(Object.keys(await seen()), ['Inbox/a.jpg']);
	await wait();
	r = await round();
	assert.strictEqual(r.result.files, 1);
	assert.strictEqual(await round(), null, 'an unfinished file is never taken');

	const second = crypto.randomBytes(4000);
	write('Inbox/a.jpg', second);
	assert.strictEqual(await round(), null);
	await wait();
	r = await round();
	assert.deepStrictEqual(r.renamed.map(p => p.map(f => path.basename(f))), [['a.jpg', 'a (2).jpg']]);
	assert.strictEqual(await round(), null);
	await wait();
	await round();
	const found = await seen();
	assert.ok(found['Inbox/a.jpg'].equals(first) && found['Inbox/a (2).jpg'].equals(second));
	assert.deepStrictEqual(fs.readdirSync(at('Inbox')), ['film.mp4.part']);
});

test('on the command line', async t => {
	const { at, write, run, seen } = await setUp(t);
	write('card/a.txt', 'a');
	write('card/b.bin', crypto.randomBytes(20000));
	write('note.txt', 'note');
	const r = await run('library', 'move', 'archive.json', 'card', 'note.txt');
	assert.strictEqual(r.code, 0, r.stderr);
	assert.match(r.stdout, /only on Usenet/);
	assert.match(r.stderr, /Moved into the library: 3 files/);
	assert.ok(!fs.existsSync(at('note.txt')) && !filesIn(at('card')).length);
	assert.deepStrictEqual(Object.keys(await seen()), ['card/a.txt', 'card/b.bin']);
	const no = await run('library', 'remove', 'archive.json', 'card');
	assert.ok(no.code && /--forget/.test(no.stderr), no.stderr);
	assert.strictEqual((await run('library', 'remove', 'archive.json', 'card', '--forget')).code, 0);
});
