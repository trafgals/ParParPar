"use strict";

// Small versions of a video for slow connections: made with ffmpeg, uploaded
// under the same link, and watched in a real browser over a simulated slow line.
// Run: node test/e2e-dmid-small.js
//
// Needs ffmpeg, and Chrome or a Chromium that can play H.264 for the watching
// part. What cannot be run is skipped, unless DMID_REQUIRE_BROWSER=1.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const dmid = require('../lib/dmid');
const { MockNntp } = require('./support/mock-nntp');
const browser = require('./support/browser');

const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];
const MBIT = 1e6 / 8;
const SECONDS = 120;
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 26 });
// The middle pixel's colour. It is good if it is that of its time.
const colourAt = t => COLOURS[Math.floor(t / 2) % 10];
const off = (rgb, t) => Math.max(...rgb.map((c, k) => Math.abs(c - colourAt(t)[k])));

const missing = (() => {
	for(const tool of ['ffmpeg', 'ffprobe']) try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); } catch(e) { return tool + ' is not installed'; }
	return null;
})();
const blind = browser.find() ? false : 'no Chrome or Chromium found';
if((missing || blind) && process.env.DMID_REQUIRE_BROWSER) throw new Error(missing || blind);

test('a video with a small version', { skip: missing || false }, async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-small-'));
	const mock = await new MockNntp({ latency: 20 }).start();
	t.after(async () => {
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const bin = path.join(__dirname, '..', 'bin', 'dmid.js');
	const env = Object.assign({}, process.env, { DMID_CONFIG: '', XDG_CONFIG_HOME: dir, APPDATA: dir, DMID_HOST: '127.0.0.1',
		DMID_PORT: String(mock.port), DMID_TLS: 'no', DMID_GROUPS: 'alt.binaries.test', DMID_CONNECTIONS: '4' });
	const run = (...args) => new Promise(resolve =>
		execFile(process.execPath, [bin, ...args], { env, cwd: dir }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr })));
	const pool = new dmid.Pool(mock.config());
	t.after(() => pool.close());

	// A colour for every 2 seconds, with noise to make it large.
	const file = path.join(dir, 'reef.mp4');
	ffmpeg('-stream_loop', '5', '-i', path.join(__dirname, 'fixtures', 'dmid-colours.mp4'), '-vf', 'scale=1280:720,noise=alls=12:allf=t', '-t', String(SECONDS),
		'-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-b:v', '8M', '-maxrate', '8M', '-bufsize', '8M', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
		'-metadata', 'location=-16.92+145.77/', '-metadata', 'title=secret reef', '-movflags', '+faststart', file);
	const original = sha256(file);
	let link, list;

	await t.test('post makes and uploads a 480p version and still pictures', async () => {
		const r = await run('post', file);
		assert.strictEqual(r.code, 0, r.stderr);
		assert.match(r.stderr, /Making 480p and still pictures with/);
		assert.ok(!/ffmpeg failed/.test(r.stderr), 'chips that are not there are no news');
		assert.match(r.stderr, /Also in this link: 480p \(.*\) and 20 still pictures\./);
		link = dmid.link.parse(r.stdout.trim());
		assert.ok(!r.stdout.includes('480'), 'the link is like any other');
		assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['reef.mp4', 'reef.mp4.dmid'], 'nothing is left behind');
		list = await dmid.versions.fetchList(link, [pool], true);
		assert.strictEqual(list.copies, 3);
		assert.deepStrictEqual(list.versions.map(v => [v.width, v.height]), [[854, 480]]);
		assert.ok(list.versions[0].bitrate < 1.3e6 && list.original.bitrate > 6e6, JSON.stringify(list));
		assert.deepStrictEqual([list.original.duration, list.stills.every], [SECONDS, 6]);
	});

	await t.test('get --quality downloads the small version, get the original', async () => {
		assert.strictEqual((await run('get', dmid.link.format(link), '--quality', '480p')).code, 0);
		const small = path.join(dir, 'reef-480p.mp4');
		const about = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,height:format=duration:format_tags', '-of', 'json', small], { encoding: 'utf8' });
		assert.deepStrictEqual(JSON.parse(about).streams.map(s => s.codec_name), ['h264', 'aac']);
		assert.ok(Math.abs(JSON.parse(about).format.duration - SECONDS) < 0.5, about);
		// Whoever gets the link must not learn from it where it was filmed.
		assert.ok(!/16\.92|secret/.test(about + fs.readFileSync(small, 'latin1')));
		assert.strictEqual((await run('get', dmid.link.format(link), '-o', 'copy.mp4')).code, 0);
		assert.strictEqual(sha256(path.join(dir, 'copy.mp4')), original);
		const none = await run('get', dmid.link.format(link), '--quality', '1080p');
		assert.strictEqual(none.code, 64);
		assert.match(none.stderr, /There are: 480p and original/);
	});

	await t.test('every still picture belongs to its time', async () => {
		const reader = new dmid.Reader(list.stills.link, [pool]), { at, every } = list.stills;
		const all = Buffer.concat(await Promise.all(Array.from({ length: reader.layout.chunks }, (_, i) => reader.chunk(i))));
		for(let n = 0; n + 1 < at.length; n++) {
			const one = path.join(dir, 'one.jpg');
			fs.writeFileSync(one, all.subarray(at[n], at[n + 1]));
			const rgb = ffmpeg('-i', one, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
			// On the edge between two colours, either will do.
			assert.ok(Math.min(off([...rgb], n * every + 0.01), n ? off([...rgb], n * every - 0.1) : 255) < 24, `picture ${n} is ${[...rgb]}`);
		}
	});

	// Some of everything goes missing: a third of the small version, and the
	// first copy of the list.
	const gone = new Set();
	const lose = (l, type, index) => {
		const id = new dmid.Sealer(l).messageId(type, index, 0);
		assert.ok(mock.articles.delete(id));
		gone.add(id);
	};
	const small = () => list.versions[0].link;
	await t.test('check reports what is missing from the small version', async () => {
		for(let i = 0; i < new dmid.Layout(small()).chunks; i += 3) lose(small(), 'd', i);
		lose(link, 'm', 0);
		const r = await run('check', dmid.link.format(link));
		assert.strictEqual(r.code, 1);
		assert.match(r.stdout, /^(\d+) of \1 articles are available\.\n480p version: .*\n.*can still be rebuilt.*\nStill pictures: (\d+) of \2 articles are available\.\nOnly 2 of 3 copies/);
	});

	await t.test('watch over a slow line', { skip: blind }, async st => {
		const playing = spawn(process.execPath, [bin, 'play', dmid.link.format(link)], { env });
		const ended = new Promise(r => playing.on('exit', r));
		let b = null;
		const sealer = new dmid.Sealer(link), big = new Set();
		for(let i = 0; i < new dmid.Layout(link).chunks; i++) big.add(sealer.messageId('d', i, 0));
		let original = 0;
		mock.onbody = id => { if(big.has(id)) original++; };
		mock.opts.rate = 3 * MBIT;
		try {
			let out = '';
			await new Promise((resolve, reject) => {
				playing.stdout.on('data', d => { out += d; if(/Stream: .*\n/.test(out)) resolve(); });
				playing.on('exit', c => reject(new Error(`dmid play exited with ${c}`)));
			});
			b = await browser.Browser.launch(browser.find());
			await b.open(/Page: +(\S+)/.exec(out)[1]);
			await b.until('typeof view !== "undefined" && view && view.el', 'the player is there');
			await b.eval(`window.v = view.el; window.pauses = [];
				v.addEventListener('waiting', () => {
					if(v.currentTime > 0.2 && !v.seeking) pauses.push('at ' + v.currentTime + ' s, loaded until ' + (v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0) + ' s');
				});
				window.colour = async () => {
					const c = document.createElement('canvas'), x = c.getContext('2d');
					c.width = c.height = 1;
					x.drawImage(v, 0, 0, 1, 1);
					return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3).concat(v.currentTime);
				}; 0`);
			const says = async () => (await b.eval('document.getElementById("playing").textContent'));
			const good = async () => {
				await b.until('v.readyState >= 2 && !v.seeking', 'there is a picture');
				const [r, g, bl, at] = await b.eval('v.pause(), colour()');
				// Not right at a change, where either colour is fine.
				if(at % 2 > 0.15 && at % 2 < 1.85) assert.ok(off([r, g, bl], at) < 24, `at ${at}s the picture is ${[r, g, bl]}`);
				await b.eval('v.play()');
			};

			await st.test('starts soon with 480p and does not touch the original', async () => {
				await b.until('v.currentTime > 0.3', 'it plays');
				const started = await b.eval('performance.now()');
				assert.ok(started < 8000, `it took ${Math.round(started)} ms to start`);
				assert.strictEqual(await b.eval('v.videoHeight'), 480);
				await b.until('v.currentTime > 10', 'it plays for 10 seconds');
				// If it was loaded further than that, the computer was too slow and not the line.
				assert.strictEqual(await b.eval('pauses.join()'), '');
				await good();
				// cubic review 6471810380 P2: what these buttons lead to is not what plays.
				assert.strictEqual(await b.eval('document.getElementById("copy").textContent'), 'Copy address of original');
				assert.match(await says(), /^Playing 480p\. Your connection: [23]\.\d Mbit\/s$/);
				assert.strictEqual(original, 0);
			});

			await st.test('the strip shows pictures and jumps to them', async () => {
				await b.until('document.querySelector("#strip img").naturalWidth === 240', 'the first picture is loaded');
				assert.strictEqual(await b.eval('document.querySelectorAll("#strip button").length'), 20);
				await b.eval('document.querySelectorAll("#strip button")[6].click()'); // 36 s
				await b.until('!v.seeking && v.currentTime > 36.3 && v.currentTime < 41', 'it plays from there');
				await good();
				await b.until('document.querySelector("#strip [aria-current]").textContent === "0:36" || v.currentTime >= 42', 'the picture is marked');
			});

			await st.test('changes to the original once the line is fast enough, and goes on where it was', async () => {
				mock.opts.rate = 0;
				await b.eval('v.currentTime = 80');
				await b.until('v.videoHeight === 720 && v.currentTime > 80 && v.readyState >= 3', 'the original plays');
				assert.ok(await b.eval('v.currentTime') < 95);
				await good();
				assert.match(await says(), /^Playing Original \(720p\)/);
				assert.ok(original > 0);
			});

			await st.test('goes back to 480p when the line gets slow', async () => {
				mock.opts.rate = 1.5 * MBIT;
				mock.lineFree = 0;
				await b.eval('v.currentTime = 2');
				await b.until('view.source.label === "480p"', 'it steps down', 60000);
				await b.until('v.videoHeight === 480 && v.readyState >= 3', '480p plays', 60000);
				assert.ok(await b.eval('v.currentTime') < 45);
				await good();
			});

			await st.test('plays what the viewer chooses, also over a slow line', async () => {
				mock.opts.rate = 0;
				const pick = text => b.eval(`(() => {
					const s = document.getElementById('choice');
					s.value = [...s.options].find(o => o.textContent.startsWith('${text}')).value;
					s.dispatchEvent(new Event('change'));
				})()`);
				await b.eval('v.currentTime = 5');
				await pick('Original (720p), ');
				await b.until('v.videoHeight === 720 && v.currentTime > 5', 'the original plays');
				assert.match(await b.eval('document.getElementById("save").textContent'), /^Download original \(\d+ MB\)$/);
				await pick('480p');
				await b.until('v.videoHeight === 480 && v.currentTime > 5', '480p plays');
				assert.strictEqual(await b.eval('document.getElementById("copy").textContent'), 'Copy address of 480p');
				assert.match(await b.eval('document.getElementById("save").textContent'), /^Download 480p \(\d+(\.\d)? MB\)$/);
				assert.ok(decodeURIComponent(await b.eval('document.getElementById("url").value')).endsWith('/reef-480p.mp4'));
				await b.eval('refresh().then(() => new Promise(r => setTimeout(r, 300)))');
				assert.strictEqual(await b.eval('v.videoHeight'), 480, 'the choice stays');
				await b.eval('v.currentTime = 118; v.play()');
				await b.until('v.ended', 'it plays to the end');
				assert.strictEqual(await b.eval('document.getElementById("error").hidden'), true);
			});
		} finally {
			mock.onbody = null;
			mock.opts.rate = 0;
			playing.kill();
			await ended;
			if(b) await b.close();
		}
	});

	await t.test('heal restores the small version and the list', async () => {
		const h = await run('heal', dmid.link.format(link));
		assert.strictEqual(h.code, 0, h.stderr);
		assert.match(h.stdout, /^Nothing to re-post\.\n480p version: Re-posted \d+ articles\.\nStill pictures: Nothing to re-post\.\nRe-posted 1 copy of the list of small versions\.\n$/);
		const c = await run('check', dmid.link.format(link), '--full');
		assert.strictEqual(c.code, 0, c.stdout);
		assert.match(c.stdout, /The upload is complete\.\n$/);
	});

	await t.test('versions can be added later, from the file or from Usenet', async () => {
		const short = path.join(dir, 'short.mp4');
		ffmpeg('-i', file, '-t', '20', '-c', 'copy', short);
		const p = await run('post', short, '--sizes', 'none');
		assert.strictEqual(p.code, 0, p.stderr);
		const text = p.stdout.trim(), l = dmid.link.parse(text);
		assert.strictEqual(await dmid.versions.fetchList(l, [pool]), null);
		assert.match((await run('get', text, '--quality', 'smallest')).stderr, /has no smaller versions/);
		const first = await run('preview', text, short, '--sizes', '240,1440');
		assert.strictEqual(first.code, 0, first.stderr);
		assert.match(first.stderr, /Not made: 1440p\. The original \(1280 × 720, /);
		// cubic review 5057682353: only still pictures
		const { info, want } = await dmid.small.prepare(short, { sizes: [], stills: true, everywhere: false, subtitles: false }), alone = path.join(dir, 'alone');
		const { versions, stills } = await dmid.convert.convert(short, info, want, alone);
		assert.deepStrictEqual([versions, stills.every, stills.sizes.length], [[], 1, 20]);
		assert.strictEqual(fs.statSync(stills.file).size, stills.sizes.reduce((a, b) => a + b));
		fs.rmSync(alone, { recursive: true });
		const r = await run('preview', text, '--sizes', '360p', '--no-stills', '--encoder', 'software');
		assert.strictEqual(r.code, 0, r.stderr);
		assert.match(r.stderr, /Reading the original from Usenet/);
		const now = await dmid.versions.fetchList(l, [pool]);
		assert.deepStrictEqual(now.versions.map(dmid.versions.label), ['240p', '360p']);
		assert.strictEqual(now.stills.at.length, 21);
		assert.strictEqual((await run('preview', text, file)).code, 64, 'not the file of this link');
		assert.ok(!fs.readdirSync(dir).some(n => n.endsWith('.dmid-small')));
	});

	// cubic review 6471810380 P2
	await t.test('Auto does not choose an original of unknown bitrate', { skip: blind }, async () => {
		const other = path.join(dir, 'other.mp4');
		fs.copyFileSync(path.join(dir, 'short.mp4'), other);
		const p = await run('post', other, '--sizes', 'none');
		assert.strictEqual(p.code, 0, p.stderr);
		const text = JSON.parse(list.text);
		delete text.original;
		const placer = new dmid.Placer(dmid.link.parse(p.stdout.trim()), { post: pool, read: [pool], verifyDelays: [100],
			posting: { from: 'a@b.invalid', groups: ['alt.binaries.test'] } });
		await dmid.versions.postList(placer, JSON.stringify(text));
		const web = new dmid.StreamServer([pool], {});
		await web.listen(0);
		const b = await browser.Browser.launch(browser.find());
		try {
			await b.open(web.pageUrl(web.open(p.stdout.trim())));
			await b.until('typeof view !== "undefined" && view && view.el.currentTime > 6 && speed > 0', 'it has played for a while');
			assert.strictEqual(await b.eval('view.source.label'), '480p');
			// Nor when even the small version stops too often.
			await b.eval('view.moved = -3000; stalled(); stalled(); refresh().then(() => new Promise(r => setTimeout(r, 300)))');
			assert.strictEqual(await b.eval('view.source.label'), '480p');
		} finally {
			await b.close();
			web.close();
		}
	});

	await t.test('a browser that cannot play the original gets one that it can', { skip: blind }, async () => {
		const odd = path.join(dir, 'odd.mp4');
		ffmpeg('-i', file, '-t', '12', '-c:v', 'mpeg4', '-b:v', '8M', '-an', odd);
		const bare = path.join(dir, 'bare.mp4');
		fs.copyFileSync(odd, bare);
		const [p, q] = [await run('post', odd), await run('post', bare, '--no-everywhere')];
		for(const r of [p, q]) assert.strictEqual(r.code, 0, r.stderr);
		const web = new dmid.StreamServer([pool], { quality: 'original' });
		await web.listen(0);
		const b = await browser.Browser.launch(browser.find());
		try {
			// One as large as the original, for everything that cannot play that. Or else the small one.
			for(const [r, height] of [[p, 720], [q, 480]]) {
				await b.open(web.pageUrl(web.open(r.stdout.trim())));
				await b.until(`typeof view !== "undefined" && view && view.el.videoHeight === ${height} && view.el.currentTime > 1`, `${height}p plays`);
				assert.match(await b.eval('document.getElementById("playing").textContent'), /cannot play the original/);
				assert.strictEqual(await b.eval('document.getElementById("error").hidden'), true);
			}
		} finally {
			await b.close();
			web.close();
		}
	});
});
