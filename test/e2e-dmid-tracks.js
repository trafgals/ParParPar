"use strict";

// A film that browsers, phones and TVs cannot play as it is, with two sound tracks and
// subtitles in it and next to it. The upload adds a version that all of them can play,
// with everything that belongs to it.
// Run: node test/e2e-dmid-tracks.js. Needs ffmpeg.

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');

const missing = (() => {
	for(const tool of ['ffmpeg', 'ffprobe']) try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); } catch(e) { return tool + ' is not installed'; }
	return false;
})();
if(missing && process.env.DMID_REQUIRE_BROWSER) throw new Error(missing);

test('sound tracks, subtitles and a version that plays everywhere', { skip: missing }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-tracks-')), mock = await new MockNntp().start(), pool = new dmid.Pool(mock.config());
	t.after(async () => {
		pool.close();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1', DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
	const exec = (...args) => new Promise(resolve => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'dmid.js'), ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	const run = async (...args) => {
		const r = await exec(...args);
		assert.strictEqual(r.code, 0, args.join(' ') + '\n' + r.stderr);
		return r;
	};
	const srt = (...lines) => lines.map((l, i) => `${i + 1}\n00:00:0${i * 2},000 --> 00:00:0${i * 2 + 1},500\n${l}\n`).join('\n');
	const write = (name, text, enc) => { fs.writeFileSync(path.join(dir, name), text, enc); return path.join(dir, name); };
	const film = path.join(dir, 'reef.mkv'), en = write('1.srt', srt('Low tide.', '<i>Quiet</i>')), signs = write('2.srt', srt('Kein Zutritt'));
	execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=10:d=8', '-f', 'lavfi', '-i', 'sine=440:d=8', '-f', 'lavfi', '-i', 'sine=880:d=8', '-i', en, '-i', signs,
		'-map', '0', '-map', '1', '-map', '2', '-map', '3', '-map', '4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', '-c:s', 'srt',
		'-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=ger', '-metadata:s:a:1', 'title=Commentary', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=ger', '-disposition:s:1', 'forced', film]);
	fs.rmSync(en);
	fs.rmSync(signs);
	write('reef.fr.srt', Buffer.from(srt('Marée basse, été'), 'latin1')); // as old programs write them
	write('other.es.srt', srt('No'));

	const r = await run('post', film), link = dmid.link.parse(r.stdout.trim());
	assert.match(r.stderr, /Also in this link: [^\n]*360p[^\n]*subtitles/);
	const list = await dmid.versions.fetchList(link, [pool], true), sounds = [{ language: 'en', title: '' }, { language: 'de', title: 'Commentary' }];
	assert.deepStrictEqual(list.versions.map(v => [v.width, v.height, v.audio]), [[640, 360, sounds]], 'in its own size, because 480p would be larger');
	assert.deepStrictEqual(list.original.audio, sounds);
	assert.deepStrictEqual(list.subtitles.map(s => [s.language, s.forced]), [['en', false], ['de', true], ['fr', false]]);

	const server = new dmid.StreamServer([pool]);
	t.after(() => server.close());
	await server.listen(0);
	const item = server.open(dmid.link.format(link));
	await server.lookup(item);
	const base = server.mediaUrl(item).replace(/\/v\/.*/, ''), get = async p => { const a = await fetch(base + p); return { status: a.status, type: a.headers.get('content-type'), text: await a.text() }; };
	const texts = await Promise.all([0, 1, 2].map(n => get(`/t/${item.id}/${n}`)));
	for(const one of texts) assert.ok(one.status === 200 && /^text\/vtt/.test(one.type) && one.text.startsWith('WEBVTT'), JSON.stringify(one));
	assert.match(texts[0].text, /00:00\.0\d\d --> 00:01\.5\d\d\nLow tide\.\n\n00:02\.0\d\d --> 00:03\.5\d\d\n<i>Quiet<\/i>/);
	assert.match(texts[2].text, /Marée basse, été/);
	assert.strictEqual((await get(`/t/${item.id}/3`)).status, 404);
	// cubic review 5057682363: both ways to ask give the same answer.
	for(const sound of ['+1', '+2']) {
		const { id } = item.versions[0], ask = method => fetch(`${base}/v/${id}${sound}/x.mp4`, { method }).then(async r => { await r.arrayBuffer(); return [r.status, r.headers.get('content-length')]; });
		const [head, whole] = await Promise.all(['HEAD', 'GET'].map(ask));
		assert.deepStrictEqual([head[0], whole[0]], sound === '+1' ? [200, 200] : [404, 404], sound);
		if(sound === '+1') assert.strictEqual(head[1], whole[1]);
	}

	// What ffmpeg finds in the version, all of it and with one track chosen.
	const small = path.join(dir, 'small.mp4');
	await run('get', dmid.link.format(link), '--quality', '360p', '-o', small);
	const probe = what => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', what])).streams.map(s => [s.codec_name, s.pix_fmt || (s.tags || {}).language]);
	assert.deepStrictEqual(probe(small), [['h264', 'yuv420p'], ['aac', 'eng'], ['aac', 'ger']]);

	// They are looked after like all the rest.
	const s = new dmid.Sealer(list.subtitles[2].link);
	for(const a of [0, 1, 2, 3, 4]) mock.articles.delete(s.messageId('d', 0, a));
	const checked = await exec('check', dmid.link.format(link));
	assert.ok(checked.code === 1 && /subtitles \(fr\)[^\n]*2 of 3/i.test(checked.stdout), checked.stdout);
	await run('heal', dmid.link.format(link));
	assert.ok([1, 2, 3, 4].some(a => mock.articles.has(s.messageId('d', 0, a))) || mock.articles.has(s.messageId('d', 0, 0)));

	// Without all that.
	const other = path.join(dir, 'other.mkv');
	fs.copyFileSync(film, other);
	const plain = await run('post', other, '--no-everywhere', '--no-subtitles', '--no-stills');
	assert.strictEqual(await dmid.versions.fetchList(dmid.link.parse(plain.stdout.trim()), [pool], true), null);
});
