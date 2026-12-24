"use strict";

// The whole journey of one video, through the command line and a real browser:
// upload it, lose and damage articles on the server, then watch, download and
// heal it, all from the same link.
// Run: node test/e2e-dmid-video.js
//
// Needs Chrome or Chromium for the watching part (CHROME_PATH to choose one).
// Without it that part is skipped, unless DMID_REQUIRE_BROWSER=1.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');

// 20 seconds, with a different plain colour every 2 seconds, so that a picture
// can be recognised as belonging to its time.
const VIDEO = path.join(__dirname, 'fixtures', 'dmid-colours.mp4');
const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

// What the page does when playback fails (cubic review 6468820995 P2, P3).
async function checkErrors(b) {
	await b.eval(`window.v = document.querySelector('video');
		window.fail = code => { Object.defineProperty(v, 'error', { configurable: true, value: { code } }); v.dispatchEvent(new Event('error')); };
		window.seek = t => new Promise(r => { v.onseeked = r; v.currentTime = t; });
		// First the page has dmid forget that it could not reach the news server. Until it then loads the film again, all looks as if that was done.
		window.again = () => new Promise(r => { delete v.error; v.addEventListener('loadstart', r, { once: true }); document.querySelector('#again button').click(); });
		0`);
	const text = '(document.getElementById("error").hidden ? "" : document.getElementById("error").textContent)';
	const retried = async (code, expected, from, to) => {
		await b.eval(`fail(${code})`);
		await b.until(`${text} !== ""`, 'the error is shown');
		assert.match(await b.eval(text), expected);
		await b.eval('again()');
		await b.until(`${text} === "" && v.readyState >= 2 && !v.seeking && v.currentTime >= ${from} && v.currentTime < ${to}`, `playback goes on after ${from}s`);
		await b.eval('v.pause()');
	};
	await b.eval('seek(15)');
	await retried(2, /interrupted/, 15, 18);
	await b.eval('seek(0)');
	await retried(2, /interrupted/, 0, 3); // not where it was before
	await b.eval('seek(5)');
	await retried(3, /damaged/, 15, 18); // trying the same place again would not help

	// The viewer moves on while the page still asks what went wrong.
	await b.eval(`window.realFetch = fetch; window.fetch = async (...a) => { await new Promise(r => { window.release = r; }); return realFetch(...a); };
		fail(2); show(null); release(); new Promise(r => setTimeout(r, 300))`);
	assert.strictEqual(await b.eval(text), '');
}

test('one video, one link: upload, lose articles, watch, download, heal', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-video-'));
	const mock = await new MockNntp({ user: 'u', pass: 'p', maxConnections: 4 }).start();
	t.after(async () => {
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const file = path.join(dir, 'colours.mp4');
	fs.copyFileSync(VIDEO, file);
	const original = sha256(fs.readFileSync(file));

	const bin = path.join(__dirname, '..', 'bin', 'dmid.js');
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
		DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_USER: 'u', DMID_PASS: 'p', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
	const run = (...args) => new Promise(resolve =>
		execFile(process.execPath, [bin, ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	let link, lost;

	await t.test('upload', async () => {
		const r = await run('post', file, '--chunk-size', '4096', '--group-size', '12', '--parity', '4');
		assert.strictEqual(r.code, 0, r.stderr);
		link = r.stdout.trim();
	});

	await t.test('articles go missing or are damaged in every group', async () => {
		const parsed = dmid.link.parse(link), layout = new dmid.Layout(parsed), sealer = new dmid.Sealer(parsed);
		lost = 0;
		for(let g = 0; g < layout.groups; g++) {
			// Three gone, the first of the group among them, and one damaged:
			// exactly as many as can be repaired.
			const first = layout.groupFirst(g), n = Math.min(layout.groupCount(g), 4);
			for(let i = 0; i < n; i++, lost++) {
				const id = sealer.messageId('d', first + i, 0);
				assert.ok(mock.articles.has(id));
				if(i === 3) mock.articles.get(id).body[1000] ^= 1;
				else mock.articles.delete(id);
			}
		}
		assert.ok(layout.groups >= 3 && lost >= 9);
		assert.strictEqual((await run('check', link)).code, 1);
	});

	await t.test('watch in a browser, with repair', async st => {
		const chrome = browser.find();
		if(!chrome) {
			assert.ok(!process.env.DMID_REQUIRE_BROWSER, 'no Chrome or Chromium found');
			return st.skip('no Chrome or Chromium found');
		}
		const playing = spawn(process.execPath, [bin, 'play', link], { env });
		const ended = new Promise(r => playing.on('exit', r));
		let b = null;
		try {
			let out = '';
			await new Promise((resolve, reject) => {
				playing.stdout.on('data', d => { out += d; if(/Stream: .*\n/.test(out)) resolve(); });
				playing.on('exit', c => reject(new Error(`dmid play exited with ${c}`)));
			});
			const page = /Page: +(\S+)/.exec(out)[1];
			b = await browser.Browser.launch(chrome);
			await b.open(page);
			await b.until('(() => { const v = document.querySelector("video"); return !!v && v.currentTime > 0.5; })()', 'the video plays');
			assert.ok(await b.eval('document.querySelector("video").webkitAudioDecodedByteCount') > 0, 'sound is decoded too');

			// Jump around; every picture must be the one that belongs there.
			for(const i of [9, 0, 5, 2, 7, 1, 8, 3, 6, 4]) {
				const rgb = await b.eval(`(async () => {
					const v = document.querySelector('video');
					v.pause();
					await new Promise((resolve, reject) => { v.onseeked = resolve; v.onerror = () => reject(v.error); v.currentTime = ${i * 2 + 1}; });
					const c = document.createElement('canvas');
					c.width = c.height = 1;
					const x = c.getContext('2d');
					x.drawImage(v, 0, 0, 1, 1);
					return Array.from(x.getImageData(0, 0, 1, 1).data).slice(0, 3);
				})()`);
				const off = Math.max(...rgb.map((c, k) => Math.abs(c - COLOURS[i][k])));
				assert.ok(off < 24, `at ${i * 2 + 1}s the picture is ${rgb}, expected about ${COLOURS[i]}`);
			}
			const { stats } = (await b.eval('fetch(location.pathname + "api/state").then(r => r.json())')).items[0];
			assert.ok(stats.repaired === lost && stats.lost === 0, JSON.stringify(stats));
			assert.strictEqual(await b.eval('document.getElementById("error").hidden'), true);
			await checkErrors(b);
		} finally {
			playing.kill(); // frees its connections for the next step
			await ended;
			if(b) await b.close();
		}
	});

	await t.test('download the original with the same link, with repair', async () => {
		const r = await run('get', link, '-o', 'copy.mp4');
		assert.strictEqual(r.code, 0, r.stderr);
		assert.match(r.stderr, new RegExp(`${lost} missing parts were repaired`));
		assert.strictEqual(sha256(fs.readFileSync(path.join(dir, 'copy.mp4'))), original);
	});

	await t.test('heal, after which nothing needs repair', async () => {
		const h = await run('heal', link, '--full');
		assert.strictEqual(h.code, 0, h.stderr);
		assert.match(h.stdout, new RegExp(`Re-posted ${lost} articles`));
		assert.strictEqual((await run('check', link, '--full')).code, 0);
		const r = await run('get', link, '-o', 'healed.mp4');
		assert.ok(!/repaired/.test(r.stderr), r.stderr);
		assert.strictEqual(sha256(fs.readFileSync(path.join(dir, 'healed.mp4'))), original);
	});
});
