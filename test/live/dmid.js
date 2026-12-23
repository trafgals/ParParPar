"use strict";

// The whole journey on a real news server: posts a short video with the
// command-line tool, checks it, downloads it, and plays it with as many
// articles missing as can be repaired. Posts about 10 MB (6 MB without
// ffmpeg), which stays there.
//
// Uses the settings of "dmid setup", or DMID_HOST, DMID_USER, DMID_PASS etc.
// (docs/dmid/README.md). In CI: .github/workflows/dmid-live.yml. This file is
// in a folder of its own so that "npm test" does not run it.
// Usage: node test/live/dmid.js
// Exit code: 0 passed, 75 this account may not post (yet), 1 failed.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const dmid = require('../../lib/dmid');

const GROUP = 'alt.binaries.test'; // unless the settings name another
const began = Date.now();
const log = s => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)}s  ${s}`);

// Runs the command-line tool. What it says is only shown if it fails.
async function tool(env, ...args) {
	const p = spawn(process.execPath, [path.join(__dirname, '../../bin/dmid.js'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
	let out = '';
	for(const s of [p.stdout, p.stderr]) s.setEncoding('utf8').on('data', d => out += d);
	const code = await new Promise((resolve, reject) => p.on('error', reject).on('close', resolve));
	if(code !== 0) throw new Error(`"dmid ${args[0]}" failed with code ${code}:\n${out}`);
	return out;
}

// Noise on a test picture, so that the file is not tiny. Without ffmpeg there is
// no video, and no small version either: then any file will do.
function makeFile(file) {
	const made = spawnSync(process.env.DMID_FFMPEG || 'ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=10,noise=alls=20:allf=t',
		'-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '2M', '-maxrate', '2M', '-bufsize', '2M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', file]);
	if(made.status === 0) return true;
	fs.writeFileSync(file, crypto.randomBytes(2500000));
	return false;
}

(async () => {
	const { servers, posting } = dmid.config.load();
	if(!servers.length) throw new Error('No news server is set. Run "dmid setup", or set DMID_HOST, DMID_USER and DMID_PASS');
	// GitHub hides a secret only where it appears word for word, so not a server's name without its port.
	if(process.env.GITHUB_ACTIONS) for(const s of servers) console.log(`::add-mask::${s.host}`);
	const env = Object.assign({}, process.env);
	if(!posting.groups.length) env.DMID_GROUPS = GROUP;

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-live-')), pools = [];
	try {
		const file = path.join(dir, 'live test.mp4'), linkFile = file + '.dmid';
		const isVideo = makeFile(file), data = fs.readFileSync(file);
		for(const s of servers) {
			const pool = new dmid.Pool(s);
			try { await pool.stat(`<${crypto.randomBytes(16).toString('hex')}@example.invalid>`); } finally { pool.close(); }
		}
		log('connected, login accepted');
		// Ask for 480p, whatever sizes the settings name.
		await tool(env, 'post', ...(isVideo ? ['--sizes', '480'] : []), file);
		log(`posted ${(data.length / 1e6).toFixed(1)} MB${isVideo ? ' and a small version' : ', without a small version because there is no ffmpeg'}, and every article arrived`);
		await tool(env, 'check', linkFile);
		log('the check finds it complete');
		await tool(env, 'get', linkFile, '-o', path.join(dir, 'original'));
		assert.ok(fs.readFileSync(path.join(dir, 'original')).equals(data), 'the download is the same as the original');
		log('downloaded, identical');

		const link = dmid.link.parse(fs.readFileSync(linkFile, 'utf8').trim());
		if(isVideo) {
			await tool(env, 'get', linkFile, '--quality', '480p', '-o', path.join(dir, 'small'));
			const { info } = await dmid.small.prepare(path.join(dir, 'small'), dmid.small.DEFAULT, {});
			assert.strictEqual(Math.min(info.width, info.height), 480);
			log('the same link leads to the 480p version');
		}

		// Articles cannot be taken away from a real server, so the reader is told that they are gone.
		const layout = new dmid.Layout(link), sealer = new dmid.Sealer(link), gone = new Set();
		const n = Math.min(link.gp, layout.groupCount(0));
		for(let i = 0; i < n; i++) for(let a = 0; a < dmid.MAX_ATTEMPTS; a++) gone.add(sealer.messageId('d', i, a));
		const lossy = servers.map(s => {
			const pool = new dmid.Pool(s);
			pools.push(pool);
			return Object.assign(Object.create(pool), { body: (id, o) => gone.has(id) ? Promise.resolve(null) : pool.body(id, o) });
		});
		const server = new dmid.StreamServer(lossy, {});
		try {
			await server.listen(0);
			const item = server.open(dmid.link.format(link)), from = link.cs - 1000, to = link.cs + 200000;
			const r = await fetch(server.mediaUrl(item), { headers: { Range: `bytes=${from}-${to}` } });
			assert.strictEqual(r.status, 206);
			assert.ok(Buffer.from(await r.arrayBuffer()).equals(data.subarray(from, to + 1)), 'the repaired part is the same as the original');
			assert.ok(item.reader.stats.repaired > 0, 'it was repaired');
			log(`played from the middle with ${n} of ${layout.groupCount(0)} data articles missing, repaired`);
		} finally { await server.close(); }

		// A library, changed once: whoever has its link has to see the change.
		const shelf = path.join(dir, 'library.json');
		// The account allows only so many connections, and the tool needs them too.
		for(const p of pools.splice(0)) p.close();
		const reading = async work => {
			const read = servers.map(s => new dmid.Pool(s));
			try { return await work(read); } finally { read.forEach(p => p.close()); }
		};
		await tool(env, 'library', 'new', shelf, '--title', 'Test', '--detail', 'Kind=test');
		await tool(env, 'library', 'add', shelf, linkFile, '--title', 'First');
		await tool(env, 'library', 'publish', shelf);
		const shared = dmid.curate.linkOf(await dmid.curate.load(shelf)), before = await reading(read => dmid.library.fetchLibrary(shared, read));
		assert.deepStrictEqual(before.files.map(f => f.title), ['First']);
		assert.strictEqual(dmid.link.id(before.files[0].link), dmid.link.id(link), 'the file has kept its link');
		if(isVideo) assert.ok(dmid.library.isJpeg(await reading(read => dmid.library.readBytes(before.files[0].cover, read))));
		const edited = JSON.parse(fs.readFileSync(shelf, 'utf8'));
		edited.files[0].title = 'Second';
		fs.writeFileSync(shelf, JSON.stringify(edited));
		await tool(env, 'library', 'publish', shelf);
		assert.deepStrictEqual((await reading(read => dmid.library.fetchLibrary(shared, read))).files.map(f => f.title), ['Second']);
		log(`published a library${isVideo ? ' with a cover' : ''} and changed it, under the same link`);
		log('passed');
	} finally {
		for(const p of pools) p.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
})().catch(e => {
	const notYet = /does not allow this account to post/.test(e.message);
	console.error(notYet ? 'Not tested any further: this account may not post. New accounts sometimes get that right only after some days.' : e.message);
	process.exitCode = notYet ? 75 : 1;
});
