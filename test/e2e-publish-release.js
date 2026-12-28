'use strict';

// scripts/publish-release.js against the mock news server: every file of a
// folder is posted encrypted, and the links in the notes bring the files back.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { MockNntp } = require('./support/mock-nntp');

const root = path.join(__dirname, '..');
function run(args, env) {
	return new Promise(resolve => {
		const p = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '', stderr = '';
		p.stdout.on('data', d => stdout += d);
		p.stderr.on('data', d => stderr += d);
		p.on('close', code => resolve({ code, stdout, stderr }));
	});
}

(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
	const mock = new MockNntp();
	await mock.start();
	try {
		const files = path.join(dir, 'files'), out = path.join(dir, 'got'), md = path.join(dir, 'notes.md');
		fs.mkdirSync(files);
		fs.mkdirSync(out);
		const data = { 'app.apk': crypto.randomBytes(2000000), 'music-1.zip': crypto.randomBytes(900000) };
		for(const [name, buf] of Object.entries(data)) fs.writeFileSync(path.join(files, name), buf);
		const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
			DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', GITHUB_ACTIONS: 'true' });

		const r = await run([path.join(root, 'scripts', 'publish-release.js'), files, md], env);
		assert.strictEqual(r.code, 0, r.stderr);
		const text = fs.readFileSync(md, 'utf8');
		assert.ok(text.startsWith('<!-- dmid-links -->'));
		const links = text.match(/^magnet:\S+$/gm);
		assert.strictEqual(links.length, 2);
		// every link is masked, and nothing else is printed
		assert.deepStrictEqual(r.stdout.trim().split('\n'), links.map(l => `::add-mask::${l}`));
		// neither the name nor the content can be read in an article
		for(const a of mock.articles.values()) assert.ok(!String(a.head).includes('app.apk') && !a.body.includes(Buffer.from('app.apk')));

		let i = 0;
		for(const [name, buf] of Object.entries(data)) {
			const to = path.join(out, name);
			const got = await run([path.join(root, 'bin', 'dmid.js'), 'get', links[i++], '-o', to], env);
			assert.strictEqual(got.code, 0, got.stderr);
			assert.ok(fs.readFileSync(to).equals(buf), name);
		}

		const empty = await run([path.join(root, 'scripts', 'publish-release.js'), path.join(dir, 'got', '..', 'nowhere'), md], env);
		assert.notStrictEqual(empty.code, 0);
		console.log('publish-release: passed');
	} finally {
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
})().catch(e => {
	console.error(e);
	process.exit(1);
});
