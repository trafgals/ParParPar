"use strict";

// What needs no server but Usenet: links for each person, a watch list that one's own
// devices share, and new versions of the apps. All through the command line.
// Run: node test/e2e-dmid-private.js

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');

const VIDEO = path.join(__dirname, 'fixtures', 'dmid-colours.mp4');
const LINK = kind => new RegExp(`magnet:\\?xt=urn:dmid${kind}:\\S+`);

async function setUp(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-private-')), mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	t.after(async () => {
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const bin = path.join(__dirname, '..', 'bin', 'dmid.js');
	// Each device has settings of its own.
	const device = name => {
		const home = path.join(dir, name);
		fs.mkdirSync(home, { recursive: true });
		const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: home, APPDATA: home, DMID_HOST: '127.0.0.1', DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
		const exec = (...args) => new Promise(resolve => execFile(process.execPath, [bin, ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
		const run = async (...args) => {
			const r = await exec(...args);
			assert.strictEqual(r.code, 0, `${name}: ${args.join(' ')}\n${r.stdout}${r.stderr}`);
			return r.stdout;
		};
		// Plays until the work is done, and stops it as Ctrl+C does.
		const play = async (args, work, hard) => {
			const p = spawn(process.execPath, [bin, 'play', ...args], { env, cwd: dir });
			let said = '';
			p.stdout.on('data', d => { said += d; });
			p.stderr.on('data', d => { said += d; });
			const gone = new Promise(resolve => p.on('exit', resolve));
			try {
				for(const end = Date.now() + 20000; !/Press Ctrl\+C/.test(said);) {
					assert.ok(Date.now() < end && p.exitCode === null, said);
					await new Promise(resolve => setTimeout(resolve, 30));
				}
				const page = /Page: +(\S+)/.exec(said)[1].replace(/#.*/, '');
				return await work(async (what, body) => {
					const r = await fetch(page + what, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
					assert.ok(r.ok, `${what}: ${r.status} ${await r.clone().text()}`);
					return r.json();
				}, page);
			} finally {
				p.kill(hard ? 'SIGKILL' : process.platform === 'win32' ? undefined : 'SIGINT');
				await gone;
			}
		};
		return { home, exec, run, play };
	};
	return { dir, mock, pool, device };
}

test('a link for each person, and one that stops', async t => {
	const { dir, mock, pool, device } = await setUp(t), owner = device('owner'), films = ['One', 'Two', 'Three'].map(n => path.join(dir, `Reef.S01E0${n.length}.${n}.mp4`));
	films.forEach((f, i) => fs.writeFileSync(f, Buffer.concat([fs.readFileSync(VIDEO), Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, i])]))); // each is another file
	await owner.run('library', 'new', 'reef.json', '--title', 'Reef');
	await owner.run('post', films[0], '--library', 'reef.json', '--sizes', 'none');
	const shared = LINK('-library').exec(await owner.run('library', 'publish', 'reef.json'))[0];
	const give = async name => {
		const said = await owner.run('library', 'give', 'reef.json', name), all = said.match(new RegExp(LINK('-library'), 'g'));
		assert.strictEqual(all.length, 1, 'only the link that was asked for, so that nobody sends the wrong one');
		return all[0];
	};
	const anna = await give('Anna'), ben = await give('Ben');
	assert.strictEqual(new Set([shared, anna, ben].map(l => dmid.link.parseLibrary(l).library.toString('hex'))).size, 3);
	const titles = async link => (await dmid.library.fetchLibrary(dmid.link.parseLibrary(link), [pool])).files.map(f => f.title);
	for(const l of [shared, anna, ben]) assert.deepStrictEqual(await titles(l), ['One'], 'a new link works at once');
	assert.match(await owner.run('library', 'people', 'reef.json'), /Anna[\s\S]*Ben/);

	// Repairs reach everybody's link. Publishing again repairs several at once, and all of them count.
	const copies = link => { const s = new dmid.Sealer(dmid.link.parseLibrary(link)); return [0, 1, 2, 3, 4].map(a => s.messageId('h', 0, a)).filter(id => mock.articles.has(id)); };
	const lose = (...of) => of.forEach(l => mock.articles.delete(copies(l)[0]));
	lose(shared, anna, ben);
	assert.match((await owner.exec('library', 'publish', 'reef.json')).stderr, /Nothing has changed since this library was last published.* Restored 3 missing copies/);
	lose(anna, ben);
	const checked = await owner.exec('check', 'reef.json');
	assert.ok(checked.code === 1 && /Only 2 of 3 copies of the article that leads Anna to the list/.test(checked.stdout), checked.stdout + checked.stderr);
	assert.match(await owner.run('heal', 'reef.json'), /Re-posted 1 copy of the article that leads Ben to the list/);
	assert.deepStrictEqual([shared, anna, ben].map(l => copies(l).length), [3, 3, 3]);
	// cubic review 5057682268: all that leads from the first link to the list is gone. The rest is looked after all the same.
	for(const id of copies(shared)) mock.articles.delete(id);
	lose(ben);
	for(const what of ['check', 'heal']) {
		const lost = await owner.exec(what, 'reef.json');
		assert.ok(lost.code === 1 && /The article that leads to the list is lost\. .*publish/.test(lost.stdout) && /"One":/.test(lost.stdout), lost.stdout + lost.stderr);
		if(what === 'check') assert.match(lost.stdout, /Only 2 of 3 copies of the article that leads Ben/);
	}
	const first = dmid.link.parseLibrary(shared), people = [anna, ben].map(l => ({ name: 'x', link: dmid.link.parseLibrary(l) }));
	assert.deepStrictEqual((await dmid.care.lookAfter(first, { read: [pool] }, { people })).lost, [{ what: 'article that leads to the list', groups: 1, of: 1 }]);
	await assert.rejects(dmid.care.lookAfter(first, { read: [pool] }, {}), /Nothing was found/);
	await owner.run('library', 'publish', 'reef.json');
	assert.deepStrictEqual(await titles(shared), ['One']);

	await owner.run('library', 'stop', 'reef.json', 'Anna');
	await owner.run('post', films[1], '--library', 'reef.json', '--sizes', 'none');
	assert.deepStrictEqual(await titles(anna), ['One'], 'what she had stays, and nothing new comes');
	for(const l of [shared, ben]) assert.deepStrictEqual(await titles(l), ['One', 'Two']);

	await owner.run('library', 'stop', 'reef.json', '--shared');
	await owner.run('post', films[2], '--library', 'reef.json', '--sizes', 'none');
	assert.deepStrictEqual(await titles(shared), ['One', 'Two']);
	assert.deepStrictEqual(await titles(ben), ['One', 'Two', 'Three']);
	const shown = await owner.run('library', 'show', ben);
	// cubic review 5057883439: the newest list itself is lost, and Anna's link leads to an older one. That is not the same.
	const { catalogue } = await dmid.library.newest(dmid.link.parseLibrary(ben), [pool]), list = new dmid.Sealer(catalogue), taken = new Map();
	for(const type of ['d', 'p']) for(let i = 0; i < 9; i++) for(let a = 0; a < 5; a++) {
		const id = list.messageId(type, i, a);
		if(mock.articles.has(id)) taken.set(id, mock.articles.get(id));
		mock.articles.delete(id);
	}
	await assert.rejects(dmid.care.lookAfter(dmid.link.parseLibrary(ben), { read: [pool] }, { people: people.slice(0, 1) }), /The list of this library is lost/);
	for(const [id, article] of taken) mock.articles.set(id, article);
	assert.match(shown, /1\. One[^\n]*\n +Reef, season 1, episode 3/);
	const again = await owner.exec('library', 'give', 'reef.json', 'ben');
	assert.ok(again.code !== 0 && /has a link of their own already/.test(again.stderr), again.stderr);
	// The file has all keys in it, so nobody else may read it.
	if(process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dir, 'reef.json')).mode & 0o077, 0);
});

test('what somebody watches goes from one device to the next, and to nobody else', async t => {
	const { mock, dir, device } = await setUp(t), [pc, laptop] = [device('pc'), device('laptop')];
	const film = path.join(dir, 'Low tide.mp4');
	fs.copyFileSync(VIDEO, film);
	const link = LINK('').exec(await pc.run('post', film, '--sizes', 'none'))[0];
	const watch = (d, at, hard) => d.play([link], async api => {
		const [{ id }] = (await api('api/state')).items;
		await api(`api/diary/${id}`, { at, duration: 100, over: true });
		return id;
	}, hard);
	// Even if it is ended without a chance to do anything (CI of PR 129)
	const id = await watch(pc, 40, true), before = mock.count.POST;
	assert.match(await pc.run('devices'), /keeps to itself[\s\S]*Low tide[^\n]*: until 0:40 of 1:40/);
	assert.strictEqual(mock.count.POST, before, 'without a connection nothing is posted');
	const invitation = LINK('-sync').exec(await pc.run('devices', 'connect'))[0];
	assert.strictEqual(mock.count.POST, before + 1);
	assert.match(await laptop.run('devices', 'connect', invitation), /is connected[\s\S]*Low tide[^\n]*: until 0:40/);
	// The last thing that happens when it is stopped is that the others are told.
	await watch(laptop, 70);
	// There, a program that is ended by another one gets no chance to. It makes up for it the next time.
	if(process.platform === 'win32') await laptop.run('devices', 'look');
	assert.match(await pc.run('devices', 'look'), /Low tide[^\n]*: until 1:10/);
	await pc.play([], async api => assert.strictEqual((await api('api/diary')).entries.find(e => e.id === id).at, 70));

	// Sent to a TV: posted at once, and there until it is opened.
	const sent = mock.count.POST;
	assert.match(await pc.run('devices', 'send', link), /Sent\./);
	assert.strictEqual(mock.count.POST, sent + 1);
	await laptop.play([], async api => {
		// It looks for news by itself when it starts.
		let e;
		for(const end = Date.now() + 10000; !(e && e.sent) && Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) [e] = (await api('api/diary')).entries;
		assert.deepStrictEqual([e.id, e.at, e.sent > 0], [id, 70, true]);
		await api(`api/diary/arrived/${id}`, '');
		assert.strictEqual((await api('api/diary')).entries[0].sent, 0);
	});
	if(process.platform === 'win32') await laptop.run('devices', 'look'); // as above
	await pc.run('devices', 'look');
	await pc.play([], async api => assert.strictEqual((await api('api/diary')).entries.find(e => e.id === id).sent, 0));
	for(const args of [[], ['x'], [link, link]]) assert.notStrictEqual((await pc.exec('devices', 'send', ...args)).code, 0);

	// Others who are allowed to open the page do not see the list, and nothing of theirs gets into it.
	for(const args of [['--listen', '127.0.0.1'], ['--private']]) await pc.play([link, ...args], async api => {
		assert.deepStrictEqual((await api('api/diary')).entries, []);
		await api(`api/diary/${id}`, { at: 10, duration: 100, over: true });
	});
	assert.match(await pc.run('devices', 'look'), /Low tide[^\n]*: until 1:10/);
	assert.match(await laptop.run('devices', 'disconnect'), /keeps to itself/);
	await watch(laptop, 80);
	assert.match(await pc.run('devices', 'look'), /until 1:10/);
	assert.match((await laptop.exec('devices', 'send', link)).stderr, /not connected with your TV/);
	const wrong = await laptop.exec('devices', 'connect', link);
	assert.ok(wrong.code !== 0 && !/at Object|node:/.test(wrong.stderr), wrong.stderr);
	if(process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(pc.home, 'dmid', 'watched.json')).mode & 0o077, 0);
});

test('new versions of the apps are signed', async t => {
	const { dir, pool, device } = await setUp(t), owner = device('owner'), make = name => { fs.writeFileSync(path.join(dir, name), name.repeat(1000)); return name; };
	const link = LINK('-library').exec(await owner.run('release', 'updates.json', make('DMID-1.2.0-win-x64.exe'), make('dmid-2.2.apk')))[0];
	const find = (system, version) => dmid.updates.find(dmid.link.parseLibrary(link), [pool], { for: system, version });
	assert.strictEqual((await find('win-x64', '1.1.0')).version, '1.2.0');
	assert.strictEqual(await find('android', '2.2'), null);
	await owner.run('release', 'updates.json', make('DMID-1.3.0-win-x64.exe'));
	const found = await find('win-x64', '1.2.0');
	assert.strictEqual(fs.readFileSync(await dmid.updates.get(found, [pool], path.join(dir, 'new')), 'utf8'), 'DMID-1.3.0-win-x64.exe'.repeat(1000));
	assert.strictEqual((await find('android', '2.1')).version, '2.2', 'the other one is still there');
	for(const [args, re] of [[[make('dmid-tv.wgt')], /--version/], [[make('film.mp4')], /does not look like a package/], [['DMID-1.3.0-win-x64.exe', make('DMID-1.4.0-win-x64.exe')], /two packages for win-x64/], [[], /needs a library file/]]) {
		const r = await owner.exec('release', 'updates.json', ...args);
		assert.ok(r.code !== 0 && re.test(r.stderr), r.stderr);
	}
	await owner.run('release', 'updates.json', 'dmid-tv.wgt', '--version', '1.1.0');
	assert.strictEqual((await find('tv', '1.0.0')).version, '1.1.0');
});

test('a sender under which somebody can be reached is pointed out', async t => {
	const { dir, device } = await setUp(t), pc = device('pc');
	const post = async from => {
		const file = path.join(dir, `${dmid.link.safeName({ dn: from }) || 'x'}.bin`);
		fs.writeFileSync(file, from);
		const settings = path.join(pc.home, 'settings.json');
		fs.writeFileSync(settings, JSON.stringify({ servers: [{ host: 'x' }], post: { from, groups: ['alt.binaries.test'] } }));
		return (await pc.exec('post', file, '--config', settings)).stderr;
	};
	assert.match(await post('Some One <some.one@mail.org>'), /"some\.one@mail\.org" as its sender/);
	assert.doesNotMatch(await post('dmid <poster@dmid.invalid>'), /as its sender/);
});
