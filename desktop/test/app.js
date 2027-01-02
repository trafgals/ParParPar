"use strict";

// Drives the real app, window and all, against a mock news server: entering the
// server, dropping files, uploading, watching, downloading, making a library, and
// what the page must not be able to do.
// Run: node desktop/test/app.js
//
// DMID_APP     the program to test. Otherwise the app in this folder, with the
//              Electron from "npm install" in desktop/
// DMID_SHOTS   folder for pictures of every part of the window
// DMID_REQUIRE_FFMPEG   fail if the app does not have it
// DMID_REQUIRE_DRIVE    open a real drive on Windows and macOS, and install WinFsp on Windows if it is not there
// On Linux without a screen it uses Xvfb.

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFile, execFileSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const { promisify } = require('util');
const { MockNntp } = require('../../test/support/mock-nntp');
const { Browser } = require('../../test/support/browser');
const looks = require('../../test/support/looks');
const dmid = require('../../lib/dmid');
const { Engine } = require('../engine/engine');

const program = process.env.DMID_APP || (() => { try { return require('electron'); } catch(e) { return null; } })();
const VIDEO = path.join(__dirname, '..', '..', 'test', 'fixtures', 'dmid-colours.mp4');
const shots = process.env.DMID_SHOTS;
const linux = process.platform === 'linux', windows = process.platform === 'win32';
// To make a video that is large enough to need a small version.
const ffmpegFile = [process.env.DMID_FFMPEG, process.env.DMID_APP && path.join(path.dirname(program), process.platform === 'darwin' ? '../Resources' : 'resources', 'ffmpeg', windows ? 'ffmpeg.exe' : 'ffmpeg')]
	.find(f => f && fs.existsSync(f)) || 'ffmpeg';

// The process that does the work for the app with this folder for its own files.
function engineOf(folder) {
	const list = windows
		? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8' })
		: execFileSync('ps', ['-axww', '-o', 'pid=,args='], { encoding: 'utf8' });
	return Number(/^\d+/.exec(list.split('\n').map(l => l.trim()).find(l => l.includes(folder) && l.includes('node.mojom.NodeService')))[0]);
}

// If the window does not answer for a long time, tells where the app stands still.
// That has happened on a Mac of GitHub's, where nobody can look.
let looked = false;
async function hung(app, answer) {
	const timer = setTimeout(() => {
		if(process.platform !== 'darwin' || looked) return;
		looked = true;
		const look = [String(app), '2', '-mayDie'], how = { encoding: 'utf8', maxBuffer: 1e8 };
		execFile('sudo', ['-n', 'sample', ...look], how, (e, out) => {
			if(e) try { out = execFileSync('sample', look, how); } catch(e) { out = e.message; }
			// The thread that everything waits for is the first.
			const main = out.slice(Math.max(0, out.indexOf('Call graph:'))).split(/\n(?= +\d+ Thread_)/).slice(0, 2).join('\n');
			console.log(`The app has not answered for 15 seconds. This is where it is:\n${main.split('\n').slice(0, 150).join('\n')}`);
		});
	}, 15000);
	try { return await answer; } finally { clearTimeout(timer); }
}

async function screen() {
	if(!linux || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return null;
	const x = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '2000x1200x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
	const number = await new Promise((resolve, reject) => { x.on('error', reject); x.stdio[3].once('data', d => resolve(String(d).trim())); });
	process.env.DISPLAY = ':' + number;
	return x;
}

test('the app', { skip: program ? false : 'run "npm install" in desktop/ first' }, async t => {
	const x = await screen(), mock = await new MockNntp({ user: 'field', pass: 'reef-2026' }).start();
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-app-')), own = path.join(root, 'own'), saved = path.join(root, 'saved'), log = path.join(root, 'net.json');
	fs.mkdirSync(own);
	fs.mkdirSync(saved);
	const args = [...(linux ? ['--no-sandbox'] : []), '--mute-audio', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${own}`, `--log-net-log=${log}`, ...(process.env.DMID_APP ? [] : [path.join(__dirname, '..')])];
	// Without the settings of the command line tool of whoever runs this. auto_proxy
	// makes Linux look for a proxy, as Windows does by itself.
	const env = { DMID_CONFIG: path.join(root, 'none.json'), APPDATA: root, XDG_CONFIG_HOME: root, auto_proxy: '' };
	// What the app shows in the file manager. Where there is none, as on GitHub's Linux, xdg-open starts a whole browser
	// instead: that covers the window, which then is not drawn any more.
	const shown = path.join(root, 'shown.txt');
	if(linux) {
		fs.mkdirSync(path.join(root, 'bin'));
		fs.writeFileSync(path.join(root, 'bin', 'xdg-open'), `#!/bin/sh\ncd "$1" && pwd -P >> '${shown}'\n`, { mode: 0o755 });
		Object.assign(env, { PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH, DBUS_SESSION_BUS_ADDRESS: 'disabled:' });
	}
	let b = null, failed = false;
	t.afterEach(part => { failed = failed || part.passed === false; });
	const begin = async () => {
		b = await Browser.app(program, args, env);
		const ask = b.eval.bind(b), app = b.proc.pid;
		b.eval = expression => hung(app, ask(expression));
		await b.until('document.documentElement && document.documentElement.dataset.platform', 'the page has begun', 30000);
		await wish();
	};
	// Always with the glass: the Macs that run this for GitHub are set to do without.
	const wish = (scheme = '', motion = '') => b.send('Emulation.setEmulatedMedia', { features: Object.entries({ 'prefers-color-scheme': scheme, 'prefers-reduced-motion': motion, 'prefers-reduced-transparency': 'no-preference', 'prefers-contrast': 'no-preference' }).map(([name, value]) => ({ name, value })) });
	t.after(async () => {
		if(b) await b.close();
		await mock.stop();
		if(x) x.kill();
		if(failed || process.env.DMID_LOG) console.log(fs.readFileSync(path.join(own, 'log.txt'), 'utf8').slice(-4000));
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	const run = expression => b.eval(expression);
	const call = (method, ...a) => run(`desktop.call(${[method, ...a].map(v => JSON.stringify(v)).join(', ')})`);
	const refused = (method, ...a) => run(`desktop.call(${[method, ...a].map(v => JSON.stringify(v)).join(', ')}).then(() => 'allowed', e => e.message)`);
	const type = (selector, value) => run(`(e => { e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); })(document.querySelector(${JSON.stringify(selector)}))`);
	const press = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
	const go = async (tab, until = 'true') => { await run(`location.hash = '${tab}'; 0`); await b.until(`document.querySelector('[data-tab=${{ '': 'watch', care: 'upload' }[tab] || tab}]').getAttribute('aria-current') === 'page' && (${until})`, `${tab || 'watch'} is there`); };
	const text = id => run(`document.getElementById('${id}').innerText`);
	const shot = async name => {
		if(!shots) return;
		await sleep(400);
		fs.mkdirSync(shots, { recursive: true });
		fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from((await b.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
	};
	// The whole screen, because the page does not know what the frame of its window looks like.
	const outside = async name => {
		if(!shots) return;
		await sleep(400);
		const file = path.join(shots, name + '.png'), grab = windows ? ['-f', 'gdigrab', '-i', 'desktop'] : ['-f', 'x11grab', '-i', process.env.DISPLAY];
		try {
			if(windows || linux) execFileSync(ffmpegFile, ['-loglevel', 'error', '-y', ...grab, '-frames:v', '1', file]);
			else execFileSync('screencapture', ['-x', file]);
		} catch(e) { console.log(`No picture of the screen: ${e.message}`); }
	};
	// Comes in over the tabs, and lets go as soon as there is something else below: that has to be enough.
	const drop = async files => {
		const data = { items: [], files, dragOperationsMask: 1 };
		const [x, y] = await run('(r => [r.left + r.width / 2, r.top + r.height / 2])(document.querySelector("[data-tab=libraries]").getBoundingClientRect())');
		await b.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
		await b.send('Input.dispatchDragEvent', { type: 'drop', x: 500, y: 300, data });
	};

	await begin();
	await t.test('the first start asks for the news server', async () => {
		await b.until('location.hash === "#settings" && /first enter your news server/i.test(document.getElementById("settingsstate").innerText)', 'it asks for it');
		await shot('1-first-start');
		await type('[data-key=host]', `127.0.0.1:${mock.port}`);
		await type('[data-key=user]', 'field');
		await type('[data-key=pass]', 'wrong');
		await run('document.querySelector("[data-key=tls]").click()');
		await type('#groups', 'alt.binaries.test');
		// The first thing that a new page is told, while it is busy: "Connecting…" must not come after the answer, and stay.
		await run('document.getElementById("testlogin").click(); for(const end = performance.now() + 500; performance.now() < end;); new Promise(r => setTimeout(r, 300))');
		await b.until('/rejected the login|check/i.test(document.getElementById("settingsstate").innerText) && document.getElementById("settingsstate").className === "bad"', 'a wrong password is noticed');
		await type('[data-key=pass]', 'reef-2026');
		await press('#testpost');
		await b.until('/came back complete/.test(document.getElementById("settingsstate").innerText)', 'a test article came back');
		await press('#savesettings');
		await b.until('/Saved\\. Connected to/.test(document.getElementById("settingsstate").innerText)', 'it is saved');
		const file = fs.readFileSync(path.join(own, 'settings.json'), 'utf8'), { servers: [s] } = JSON.parse(file);
		assert.deepStrictEqual([s.host, s.port, s.user, s.tls], ['127.0.0.1', mock.port, 'field', false]);
		// Linux may have nothing that keeps a key for the app.
		if(!linux) assert.ok(!file.includes('reef-2026'), 'the password is encrypted');
		if(!windows) assert.strictEqual(fs.statSync(path.join(own, 'settings.json')).mode & 0o77, 0, 'nobody else can read it');
		assert.strictEqual(await run('document.querySelector("[data-key=pass]").value'), '', 'the page does not get to know it');
		assert.ok(!JSON.stringify(await call('begin')).includes('reef-2026'));
		const known = Object.assign((await call('begin')).settings, { downloads: saved });
		await call('saveSettings', known); // with the password that it knows already
		await call('testSettings', known, 'login');
		// It does not go along to another server, so the form asks for it again. Review 6487083503.
		const hint = () => run('document.querySelector("[data-key=pass]").placeholder');
		assert.strictEqual(await hint(), 'unchanged');
		await type('[data-key=host]', 'news.example.com');
		assert.strictEqual(await hint(), 'enter it again');
		await type('[data-key=host]', '127.0.0.1');
		assert.strictEqual(await hint(), 'unchanged');
		assert.match(await refused('saveSettings', Object.assign({}, known, { servers: [Object.assign({}, known.servers[0], { port: 70000 })] })), /^The news server: the port should be a number/);
	});

	const media = path.join(root, 'media'), names = ['heron.mp4', 'owl.mp4'];
	fs.mkdirSync(media);
	for(const n of names) fs.copyFileSync(VIDEO, path.join(media, n));
	const heron = path.join(media, 'heron.mp4');
	fs.writeFileSync(path.join(media, 'notes.csv'), crypto.randomBytes(100000));
	const { ffmpeg } = await call('tools');
	if(process.env.DMID_REQUIRE_FFMPEG) assert.ok(ffmpeg, 'ffmpeg has to be there');
	if(ffmpeg) execFileSync(ffmpegFile, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=8', '-f', 'lavfi', '-i', 'sine=d=8',
		'-vf', 'noise=alls=20:allf=t', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '5M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', heron]);
	// Where somebody stops is only worth remembering in films that are not over in a moment.
	if(ffmpeg) execFileSync(ffmpegFile, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=5:d=200', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(media, 'owl.mp4')]);

	await t.test('files dropped on the window are uploaded, and get a link', async () => {
		await go('downloads');
		await drop([media]);
		await b.until('location.hash === "#upload" && document.querySelectorAll("#chosen li").length === 3', 'they are listed');
		if(ffmpeg) await b.until('document.querySelectorAll("#chosen img").length === 2', 'with pictures');
		await shot('2-chosen');
		assert.match(await text('startupload'), /^Upload 3 files, [\d.]+ [kM]B$/);
		mock.opts.latency = 600;
		await press('#startupload');
		await b.until('parseInt(document.querySelector("[data-tab=upload] b").textContent) > 0', 'the first one is on its way', 60000);
		await outside('2-uploading-window');
		if(process.platform === 'darwin') console.log(`On its icon: ${spawnSync('lsappinfo', ['info', '-only', 'StatusLabel', 'DMID'], { encoding: 'utf8' }).stdout}`);
		mock.opts.latency = 0;
		await b.until('document.querySelectorAll("#uploads .job[data-state=done]").length === 3', 'all are done', 90000);
		await shot('3-uploaded');
		assert.strictEqual(await run('document.getElementById("prepare").hidden'), true);
		for(const n of names) assert.match(fs.readFileSync(path.join(media, n + '.dmid'), 'utf8'), /^magnet:\?xt=urn:dmid:/);
		if(ffmpeg) assert.match(await text('uploads'), /with 480p/);
	});

	await t.test('an upload can be watched', async () => {
		await run('[...document.querySelectorAll("#uploads .job")].find(j => j.innerText.includes("heron")).querySelector("[title=Watch]").click()');
		await b.until('view && view.el && view.el.currentTime > 1 && document.title === "heron.mp4"', 'it plays');
		assert.strictEqual(await run('document.querySelector("[data-tab=watch]").getAttribute("aria-current")'), 'page');
		await shot('4-watching');
		await outside('4-watching-window');
	});

	const watchOwl = async () => {
		await go('upload');
		await run('[...document.querySelectorAll("#uploads .job")].find(j => j.innerText.includes("owl")).querySelector("[title=Watch]").click()');
		await b.until('view && view.el && view.item.name === "owl.mp4" && view.el.readyState > 2', 'it is open');
	};
	await t.test('where someone stopped watching is remembered', { skip: !ffmpeg && 'ffmpeg is not installed' }, async () => {
		await watchOwl();
		await run('view.el.currentTime = 40; 0');
		await b.until('view.el.currentTime > 40.5', 'it plays from there');
		await go('libraries', '!view');
		await go('');
		await b.until('/owl\\.mp4\\s+3 min left/.test(document.getElementById("begun").innerText)', 'it is on the start page');
		await watchOwl();
		await b.until('view.el.currentTime >= 40', 'it goes on from there');
		// An earlier version kept that in the page.
		const id = await run('view.item.id');
		await go('libraries', '!view');
		await call('diaryClear');
		await run(`localStorage.setItem('stops', '[["${id}",25.5]]'); 0`);
		await b.until('!document.getElementById("begun").childElementCount', 'it is forgotten');
		await watchOwl();
		await b.until('view.el.currentTime >= 25 && view.el.currentTime < 40', 'that still counts');
		await run('localStorage.removeItem("stops"); 0');
		await go('downloads', '!view');
		await run('[...document.querySelectorAll("#uploads .job")].find(j => j.innerText.includes("heron")).querySelector("[title=Watch]").click()');
		await b.until('view && view.el && view.item.name === "heron.mp4" && view.el.readyState > 2', 'the other one is open');
	});

	await t.test('download: into the folder that was chosen, as a whole', async () => {
		await press('#save');
		await b.until('/being downloaded/.test(document.getElementById("toast").innerText)', 'it says so');
		await go('downloads', 'document.querySelector("#gets .job[data-state=done]")');
		assert.ok(fs.readFileSync(path.join(saved, 'heron.mp4')).equals(fs.readFileSync(heron)));
		await type('#fetchlink', fs.readFileSync(path.join(media, 'notes.csv.dmid'), 'utf8'));
		await press('#fetch button');
		await b.until('document.querySelectorAll("#gets .job[data-state=done]").length === 2', 'the other one is there too');
		assert.ok(fs.readFileSync(path.join(saved, 'notes.csv')).equals(fs.readFileSync(path.join(media, 'notes.csv'))));
		await shot('5-downloads');
		await type('#fetchlink', 'magnet:?xt=urn:btih:abc');
		await press('#fetch button');
		await b.until('/not a DMID link|no DMID link|DMID/i.test(document.getElementById("toast").innerText)', 'something else is refused');
	});

	// Chromium draws what is new into an older picture of the page. While the page was shorter than before, it did not notice
	// that this picture was out of date below its end: when the list grew, a black piece of the player was there again.
	await t.test('nothing of the player stays behind in a list that grows', async () => {
		await wish('light', 'reduce'); // it only happened without animations
		const black = async () => run(`(async () => {
			const png = Uint8Array.from(atob('${(await b.send('Page.captureScreenshot', { format: 'png' })).data}'), c => c.charCodeAt(0));
			const picture = await createImageBitmap(new Blob([png])), { width, height } = picture, x = new OffscreenCanvas(width, height).getContext('2d');
			x.drawImage(picture, 0, 0);
			const d = x.getImageData(0, 0, width, height).data;
			let n = 0;
			for(let i = 0; i < d.length; i += 4) if(d[i] < 6 && d[i + 1] < 6 && d[i + 2] < 6) n++;
			return n;
		})()`);
		for(let i = 1; i <= 3; i++) {
			await run('for(const j of document.querySelectorAll("#gets .job")) if(/notes/.test(j.innerText)) j.querySelector(".buttons button:last-child").click()');
			await b.until('document.querySelectorAll("#gets .job").length === 1', 'the list is short');
			fs.rmSync(path.join(saved, 'notes.csv')); // or the next one gets another name
			await press('[data-tab=watch]');
			await b.until('view && view.el && view.el.readyState > 2 && !document.getElementById("watch").hidden', 'the film is there');
			if(i === 1) {
				await run('view.el.style.visibility = "hidden"; 0');
				assert.ok(await black() > 5000, 'the player is black behind the film');
				await run('view.el.style.visibility = ""; 0');
			}
			await sleep(300);
			await go('downloads');
			await sleep(100);
			await type('#fetchlink', fs.readFileSync(path.join(media, 'notes.csv.dmid'), 'utf8'));
			await press('#fetch button');
			await b.until('document.querySelectorAll("#gets .job[data-state=done]").length === 2', 'the list has grown');
			await sleep(300);
			assert.ok(await black() < 100, `round ${i}`);
		}
		await wish();
	});

	await t.test('uploads are looked after: checked, repaired, and said to be lost only if they are', async () => {
		const link = dmid.link.parse(fs.readFileSync(path.join(media, 'heron.mp4.dmid'), 'utf8').trim()), id = dmid.link.id(link), layout = new dmid.Layout(link), sealer = new dmid.Sealer(link);
		const lose = articles => { for(const [type, index] of articles) for(let a = 0; a < 5; a++) mock.articles.delete(sealer.messageId(type, index, a)); };
		const row = '[...document.querySelectorAll("#cares .job")].find(j => j.innerText.includes("heron.mp4"))', says = (what, name) => b.until(`${what}.test((${row} || {}).innerText)`, name);
		await go('upload');
		await b.until('/^3 uploads looked after\\. Not checked yet\\./.test(document.getElementById("caresummary").innerText)', 'the card says so');
		await shot('9-uploads-and-card');
		await press('#carecard');
		await b.until('location.hash === "#care" && document.querySelectorAll("#cares .job").length === 3', 'they are listed');
		await says('/It is checked for the first time (today|tomorrow)/', 'it says when it is their turn');
		const all = [...layout.groupArticles(0)];
		lose([...all.slice(0, 2), ['p', 1]]);
		await press('#checkall');
		await b.until('document.querySelectorAll("#cares .job[data-state=fine]").length === 3', 'all are checked');
		await says('/Complete.*Checked today\\s+3 missing parts were put back today/', 'it says what it has done');
		assert.match(await text('carestate'), /^3 uploads looked after, all complete\. Next check in \d+ days\.$/);
		await shot('10-looked-after');

		// Without the original, a group that has lost this much is lost.
		fs.renameSync(heron, heron + '.away');
		lose(all.slice(0, 6));
		await run(`${row}.querySelector('[title="Check it now"]').click()`);
		await says('/Lost: 1 of 1 section/', 'it is lost');
		assert.deepStrictEqual(await run(`[${row}.dataset.state, document.querySelector('#cares .job') === ${row}, document.getElementById('carecard').classList.contains('bad')]`), ['lost', true, true], 'it comes first');
		assert.ok(await run(`[...${row}.querySelectorAll('button')].some(e => e.innerText === 'Choose the original')`));
		for(const scheme of ['dark', 'light']) {
			await wish(scheme);
			await shot(`11-lost-${scheme}`);
			assert.deepStrictEqual(await run(looks.faint), [], scheme);
		}
		await wish();
		fs.renameSync(heron + '.away', heron);
		await run(`${row}.querySelector('[title="Check it now"]').click()`);
		await says('/Complete/', 'the original brings it back');
		for(const [type, index] of all) assert.ok([0, 1, 2, 3, 4].some(a => mock.articles.has(sealer.messageId(type, index, a))), type + index);

		// Links from elsewhere, and leaving one of them.
		await type('#lookafterlink', 'nonsense');
		await press('#lookafter button');
		await b.until('/no such file/.test(document.getElementById("toast").innerText)', 'that is refused');
		await run(`${row}.querySelector('[title="Do not look after it any more"]').click()`);
		await b.until('document.getElementById("sheet").open', 'it asks first');
		await press('#sheet .actions button:last-child');
		await b.until('document.querySelectorAll("#cares .job").length === 2', 'it is gone');
		await type('#lookafterlink', fs.readFileSync(path.join(media, 'heron.mp4.dmid'), 'utf8'));
		await press('#lookafter button');
		await b.until('document.querySelectorAll("#cares .job").length === 3', 'it is there again');
		await call('careCheck', id);

		// How often is a setting.
		await go('settings');
		assert.deepStrictEqual(await run('[document.getElementById("every").value, document.getElementById("readlimit").value]'), ['14', '20']);
		await shot('12-settings');
		await run('for(const [id, v] of [["every", "0"], ["readlimit", "100"]]) { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); }');
		await press('#savesettings');
		await b.until('/Saved\\. Connected to/.test(document.getElementById("settingsstate").innerText)', 'it is saved');
		assert.deepStrictEqual((await call('begin')).settings.care, { every: 0, limit: 100 });
		await go('care', '/Checked only when you ask for it/.test(document.getElementById("carestate").innerText)');
	});

	let library = '';
	await t.test('a library: made, filled, edited and published', async () => {
		await go('libraries', '!document.getElementById("shelves").hidden');
		await press('#newlibrary');
		await b.until('document.getElementById("sheet").open', 'it asks for a name');
		await type('#sheet input', 'Reef 2026');
		await press('#sheet .actions button:last-child');
		await b.until('document.getElementById("ownertitle").textContent === "Reef 2026"', 'it opens');
		await press('#addfiles');
		await b.until('document.querySelectorAll("#sheet .picks input").length === 3', 'it offers what was uploaded');
		await run('for(const l of document.querySelectorAll("#sheet .picks label")) if(l.innerText.includes("mp4")) l.querySelector("input").checked = true');
		await press('#sheet .actions button:last-child');
		await b.until('document.querySelectorAll("#entries li").length === 2', 'they are in it');
		// The event of a dialog that has closed comes late. It must not empty the one that opened in the meantime.
		await run(`document.querySelector('#entries li [title=Edit]').click(); document.querySelector('#sheet .actions button').click(); document.querySelector('#entries li [title=Edit]').click();
			new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 100))))`);
		assert.deepStrictEqual(await run('[document.getElementById("sheet").open, document.querySelectorAll("#sheet .actions button").length]'), [true, 2]);
		await b.press('Escape');
		await b.until('!document.getElementById("sheet").open && !document.getElementById("sheet").firstChild', 'the Escape key closes it');
		await press('#entries li [title=Edit]');
		await b.until('document.getElementById("sheet").open', 'it can be edited');
		await type('#sheet input', 'Great blue heron');
		await run('[...document.querySelectorAll("#sheet .aslink")].find(a => a.textContent === "Add a detail").click()');
		await type('#sheet .pairs li:last-child input', 'Species');
		await type('#sheet .pairs li:last-child .field + .field input', 'Ardea herodias');
		for(const scheme of ['dark', 'light']) {
			await wish(scheme);
			await sleep(400);
			assert.deepStrictEqual(await run(looks.faint), [], scheme);
			await shot(`6-edit-${scheme}`);
		}
		await wish();
		await shot('6-edit');
		await press('#sheet .actions button:last-child');
		await b.until('/Ardea herodias/.test(document.getElementById("entries").innerText)', 'it is changed');
		assert.match(await text('ownerstate'), /Nobody can see this yet/);
		await press('#publish');
		await b.until('/published\\. Its link/.test(document.getElementById("ownerstate").innerText)', 'it is published', 30000);
		await shot('7-library');
		library = (await call('libraryList'))[0].link;
		await press('#ownerwatch');
		await b.until('document.querySelectorAll("#cards li").length === 2 && /Great blue heron/.test(document.getElementById("cards").innerText)', 'others see it like this');
		await shot('8-as-others-see-it');
		await outside('8-as-others-see-it-window');
	});

	// Another program of the same person, or of whoever makes the app.
	const others = [];
	t.after(() => Promise.all(others.filter(e => !e.stopped).map(e => e.stop()))); // cubic review 5057682221: also if a part has failed
	const other = async post => {
		const e = new Engine(fs.mkdtempSync(path.join(root, 'other-')), { env: { DMID_FFMPEG: path.join(root, 'none') }, how: { verifyDelays: [5, 10] }, log() {} });
		others.push(e);
		await e.start({ servers: [{ host: '127.0.0.1', port: mock.port, tls: false, user: 'field', pass: 'reef-2026', connections: 4 }], post: { groups: post ? ['alt.binaries.test'] : [] }, small: false });
		return e;
	};
	await t.test('a library: a link for each person, and what belongs to a series', async () => {
		// At once, because the list can be made anew at any time.
		await go('libraries', '(() => { const a = [...document.querySelectorAll("#shelflist a")].find(e => e.textContent.includes("Reef 2026")); if(a) a.click(); return !!a; })()');
		await b.until('!document.getElementById("editor").hidden && document.querySelectorAll("#people li").length === 1', 'it is open');
		assert.match(await text('people'), /The shared link/);
		await type('#personname', 'Anna');
		await press('#addperson button');
		await b.until('document.querySelectorAll("#people li").length === 2 && /Anna\\s+Their link works as soon as you publish/.test(document.getElementById("people").innerText)', 'there is one for Anna');
		assert.ok(await run('[...document.querySelectorAll("#people li:last-child button")].find(e => e.innerText === "Copy link").disabled'));
		await press('#entries li [title=Edit]');
		await b.until('document.getElementById("sheet").open', 'it can be edited');
		for(const [key, value] of [['series', 'Wetlands'], ['season', '1'], ['episode', '3'], ['date', '2026-05-03']]) await type(`#sheet [data-key=${key}]`, value);
		await shot('13-edit-series');
		await press('#sheet .actions button:last-child');
		await b.until('/Wetlands S1 E3/.test(document.getElementById("entries").innerText)', 'it says so');
		// It is among the series now, and the other one still among the films.
		const sections = '[...document.querySelectorAll("#ownersections button")].map(e => e.textContent + (e.getAttribute("aria-current") ? "*" : ""))', entries = '[...document.querySelectorAll("#entries strong")].map(e => e.textContent)';
		assert.deepStrictEqual(await run(sections), ['TV 1*', 'Movies 1']);
		assert.deepStrictEqual(await run(`${entries}.length`), 1);
		// Of music, other things are asked.
		await press('#addfiles');
		await b.until('document.getElementById("sheet").open', 'files can be added');
		await run('for(const i of document.querySelectorAll("#sheet .picks input")) i.checked = false; 0');
		await type('#sheet [aria-label=Link]', dmid.link.format(dmid.link.create({ xl: 5e6, dn: '03 - Low tide.mp3' })));
		await press('#sheet .actions button:last-child');
		await b.until(`${sections}.length === 3`, 'there is music');
		await run('document.querySelector("#ownersections button:last-child").click()');
		assert.deepStrictEqual(await run(`[${sections}, ${entries}]`), [['TV 1', 'Movies 1', 'Music 1*'], ['Low tide']]);
		await press('#entries li [title=Edit]');
		await b.until('document.getElementById("sheet").open', 'the song can be edited');
		assert.deepStrictEqual(await run('[...document.querySelectorAll("#sheet .facts label")].map(e => e.textContent)'), ['Album', 'Disc', 'Track', 'Artist', 'Recorded on', 'Section']);
		assert.strictEqual(await run('document.querySelector("#sheet [data-key=category]").selectedOptions[0].text'), 'Automatic (Music)');
		for(const [key, value] of [['series', 'Tides'], ['episode', '3'], ['artist', 'The Herons']]) await type(`#sheet [data-key=${key}]`, value);
		await shot('13-edit-song');
		// Somebody can also want it elsewhere.
		await run('(() => { const s = document.querySelector("#sheet [data-key=category]"); s.value = "other"; s.dispatchEvent(new Event("change")); })()');
		await press('#sheet .actions button:last-child');
		await b.until(`${sections}.join("|") === "TV 1|Movies 1|Other 1*" && /The Herons\\s· Tides, track 3/.test(document.getElementById("entries").innerText)`, 'it is among the other files');
		await shot('13-sections');
		// cubic review 5058286341: it shows a film at a certain time as its cover, which a song cannot be given here, but keeps.
		const at = (await call('libraryList'))[0].file, whole = await call('libraryRead', at), song = whole.entries.findIndex(e => e.sound);
		whole.entries[song].cover = '0:01';
		await call('libraryWrite', at, whole);
		await go('');
		await go('libraries', '(() => { const a = [...document.querySelectorAll("#shelflist a")].find(e => e.textContent.includes("Reef 2026")); if(a) a.click(); return !!a; })()');
		await b.until(`!document.getElementById("editor").hidden && ${sections}.length === 3`, 'it is open again');
		await run('document.querySelector("#ownersections button:last-child").click()');
		await press('#entries li [title=Edit]');
		await b.until('document.getElementById("sheet").open', 'the song can be edited once more');
		assert.strictEqual(await run('document.querySelector("#sheet select").value'), 'time');
		await press('#sheet .actions button:last-child');
		await b.until('!document.getElementById("sheet").open', 'it is done');
		await sleep(300);
		assert.strictEqual((await call('libraryRead', at)).entries[song].cover, '0:01');
		await press('#entries li [title="Take it out"]');
		await b.until('document.getElementById("sheet").open', 'it asks first');
		await press('#sheet .actions button:last-child');
		await b.until(`${sections}.length === 2`, 'it is gone again');
		await press('#publish');
		await b.until('/Anna\\s+Has a link of their own/.test(document.getElementById("people").innerText)', 'it works', 30000);
		await shot('14-people');
		const [reef] = await call('libraryList'), { people } = await call('libraryRead', reef.file), e = await other(false);
		const list = await dmid.library.fetchLibrary(dmid.link.parseLibrary(people[0].link), e.lines.read, {});
		assert.deepStrictEqual(list.files.filter(f => f.series).map(f => [f.series, f.season, f.episode, f.date]), [['Wetlands', 1, 3, '2026-05-03']]);
		await e.stop();
		await run('[...document.querySelectorAll("#people li:last-child button")].find(e => e.innerText === "Stop").click()');
		await b.until('document.getElementById("sheet").open', 'it asks first');
		assert.match(await text('sheet'), /nobody can take that back/);
		await press('#sheet .actions button:last-child');
		await b.until('document.querySelectorAll("#people li").length === 1', 'Anna gets no more updates');
	});

	await t.test('other devices of the same person: connected with a code', async () => {
		await go('settings');
		await b.until('/keeps to itself/.test(document.getElementById("devicesstate").innerText)', 'there are none yet');
		// Without a connection, sending something to a TV explains how to get one.
		await go('upload');
		const send = '[aria-label="Send to my TV"]';
		await b.until(`document.querySelector('#uploads ${send}')`, 'an upload can be sent to a TV');
		await press(`#uploads ${send}`);
		await b.until('/^Connect your TV first/.test(document.getElementById("sheet").innerText)', 'it says what comes first');
		await press('#sheet .actions button:last-child');
		await b.until('location.hash === "#settings" && (r => r.top >= 0 && r.bottom <= innerHeight)(document.getElementById("adddevice").getBoundingClientRect())', 'it leads there');
		await press('#adddevice');
		await b.until('document.querySelector("#sheet .code path")', 'it shows a code');
		await shot('15-code');
		for(const scheme of ['dark', 'light']) {
			await wish(scheme);
			await sleep(300);
			assert.deepStrictEqual(await run(looks.faint), [], scheme);
			assert.deepStrictEqual(await run('[getComputedStyle(document.querySelector("#sheet .code")).backgroundColor, getComputedStyle(document.querySelector("#sheet .code path")).fill]'), ['rgb(255, 255, 255)', 'rgb(0, 0, 0)'], 'a camera can read it');
		}
		await wish();
		const phone = await other(true), { link } = await call('devices');
		phone.keeper.watched({ link: dmid.link.parse(fs.readFileSync(path.join(media, 'owl.mp4.dmid'), 'utf8').trim()), title: 'Owl at dusk' }, 100, 1000, true);
		await phone.devicesConnect(link);
		await b.until('/Another device has answered/.test(document.getElementById("sheet").innerText)', 'it hears from the other one', 30000);
		await press('#sheet .copylink button');
		await b.until('document.querySelector("#sheet .copylink button").innerText === "Copied"', 'the link can be copied');
		await press('#sheet .actions:last-child button');
		await b.until('!document.getElementById("sheet").open', 'the code is gone');
		await b.until('/This computer is connected/.test(document.getElementById("devicesstate").innerText)', 'it says so');
		await go('');
		await b.until('/Owl at dusk/.test(document.getElementById("begun").innerText)', 'it can go on here');
		await shot('16-continue');
		await go('upload');
		await press(`#uploads ${send}`);
		await b.until('/^Sent\\. It is at the top/.test(document.getElementById("toast").innerText)', 'it is sent', 30000);
		await phone.devicesLook();
		assert.strictEqual(phone.keeper.diary.list().filter(e => e.sent).length, 1, 'the TV would know');
		await phone.stop();
		await go('settings');
		await press('#leavedevices');
		await b.until('document.getElementById("sheet").open', 'it asks first');
		await press('#sheet .actions button:last-child');
		await b.until('/keeps to itself/.test(document.getElementById("devicesstate").innerText)', 'it is alone again');
		await press('#joindevice');
		await b.until('document.getElementById("sheet").open', 'it asks for a link');
		await type('#sheet input', link);
		await press('#sheet .actions button:last-child');
		await b.until('/This computer is connected/.test(document.getElementById("devicesstate").innerText)', 'that is another way', 30000);
	});

	await t.test('new versions, and a sender that others could know', async () => {
		const maker = await other(true), file = path.join(root, 'updates.json'), name = `DMID-9.1.0-${{ win32: 'win', darwin: 'mac' }[process.platform] || 'linux'}-${process.arch}`, pack = path.join(root, name + (windows ? '.exe' : linux ? '.AppImage' : '.dmg'));
		fs.writeFileSync(pack, crypto.randomBytes(50000));
		const [id] = await maker.upload([{ file: pack }]);
		for(const end = Date.now() + 20000; maker.list().find(j => j.id === id).state !== 'done'; await sleep(50)) assert.ok(Date.now() < end, 'it is uploaded');
		await dmid.curate.create(file, { title: 'DMID' });
		const lib = await dmid.curate.load(file);
		await dmid.curate.release(lib, file, Object.assign({ package: pack }, dmid.updates.inspect(pack)));
		await dmid.curate.save(file, lib);
		const { link } = await dmid.curate.publish(file, Object.assign({}, maker.lines.aside, { verifyDelays: [5, 10] }), { env: maker.opts.env });
		await maker.stop();

		await go('settings');
		// Unless this package was built with a link.
		if(!(await call('begin')).settings.updates) {
			await press('#lookfornews');
			await b.until('/Enter where new versions come from/.test(document.getElementById("news").innerText)', 'it needs to know where from');
		}
		const known = Object.assign((await call('begin')).settings, { downloads: saved, updates: dmid.link.formatLibrary(link) });
		known.post = Object.assign({}, known.post, { from: 'Robin Reed <robin.reed@reef-photos.net>' });
		await call('saveSettings', known);
		await run('location.reload(); 0');
		await b.until('document.documentElement && document.documentElement.dataset.platform && document.getElementById("updates").value', 'the page is there again', 20000);
		await wish();
		await go('settings');
		await press('#lookfornews');
		await b.until('/DMID 9\\.1\\.0 is there/.test(document.getElementById("news").innerText) && !document.getElementById("install").hidden', 'there is one');
		assert.match(await text('install'), /^Install 9\.1\.0, 50 kB$/);
		assert.match(await text('sender'), /Everybody on Usenet can read.*robin\.reed@/);
		await shot('17-news-and-sender');
		if(linux) { // elsewhere this would really start it
			await press('#install');
			await b.until('/It is downloaded/.test(document.getElementById("news").innerText)', 'it is downloaded');
			assert.ok(fs.readFileSync(path.join(own, 'engine', 'updates', path.basename(pack))).equals(fs.readFileSync(pack)));
			for(const end = Date.now() + 10000; !fs.existsSync(shown); await sleep(50)) assert.ok(Date.now() < end, 'its folder is shown');
			// Without a file manager, Electron asks for the folder above the one that the file is in.
			assert.ok(fs.readFileSync(shown, 'utf8').startsWith(fs.realpathSync(path.join(own, 'engine'))), 'and it is that one');
		}
		// cubic review 5057682216: what one maker offers is not there any more once another is asked.
		await type('#updates', '');
		await press('#sender button');
		await press('#savesettings');
		await b.until('/Saved\\. Connected to/.test(document.getElementById("settingsstate").innerText)', 'it is saved');
		assert.strictEqual(JSON.parse(fs.readFileSync(path.join(own, 'settings.json'), 'utf8')).post.from, undefined);
		assert.strictEqual(await run('document.getElementById("sender").hidden'), true);
		assert.deepStrictEqual(await run('[document.getElementById("news").hidden, document.getElementById("install").hidden]'), [true, true]);
	});

	const papers = path.join(root, 'Papers'), paper = crypto.randomBytes(300000), file = path.join('Papers', 'old', 'atlas.pdf');
	await t.test('a library: whole folders', async () => {
		fs.mkdirSync(path.join(papers, 'old'), { recursive: true });
		for(const [name, data] of [['readme.txt', 'About these papers'], [path.join('old', 'atlas.pdf'), paper]]) {
			fs.writeFileSync(path.join(papers, name), data);
			fs.utimesSync(path.join(papers, name), new Date(Date.now() - 1e5), new Date(Date.now() - 1e5));
		}
		await go('libraries', '!document.getElementById("shelves").hidden');
		const { file, files } = (await call('libraryList')).find(l => l.title === 'Reef 2026');
		assert.deepStrictEqual(await call('libraryAddFolders', file, [papers]), ['Papers']); // the button asks the system for a folder
		await b.until('(() => { const a = [...document.querySelectorAll("#shelflist a")].find(e => e.textContent.includes("Reef 2026")); if(a) a.click(); return !!a; })()', 'the libraries are listed');
		await b.until('/Papers/.test(document.getElementById("ownerfolders").innerText) && /do not see your changes/.test(document.getElementById("ownerstate").innerText)', 'it is in the library');
		await press('#publish');
		// With the files in the folders, cubic review 5065156373
		await b.until(`/^${files + 2} files, published\\. If something in the folders has changed/.test(document.getElementById("ownerstate").innerText)`, 'it is published', 30000);
		await shot('folders');
		await press('#ownerwatch');
		await b.until('[...document.querySelectorAll("#sections a")].some(a => /Folders/.test(a.innerText))', 'whoever opens it can look into the folders');
	});

	// What a program finds on the drive. Never synchronously: the news server is in this process.
	const reading = async () => {
		const { at, state } = await call('driveState');
		assert.strictEqual(state, 'open');
		const top = windows ? at + '\\' : at;
		assert.deepStrictEqual((await fs.promises.readdir(top)).filter(n => !n.startsWith('.')), ['Reef 2026']);
		assert.ok((await fs.promises.readFile(path.join(top, 'Reef 2026', file))).equals(paper));
		return top;
	};
	const real = !linux && !!process.env.DMID_REQUIRE_DRIVE;
	await t.test('the drive: not offered where only the administrator can open one', { skip: !(linux && process.getuid() !== 0) }, async () => {
		assert.strictEqual(await run('document.querySelector("[data-tab=drive]").hidden'), true);
		// cubic review 5065118087: nor does its address lead there.
		await run('location.hash = "drive"; 0');
		await b.until('location.hash === "" && document.getElementById("drive").hidden && document.querySelector("[data-tab=watch]").getAttribute("aria-current") === "page"', 'the start page is there instead');
	});
	await t.test('the drive: a library is a folder that every program can read', { skip: !real && 'only with DMID_REQUIRE_DRIVE, on Windows and macOS' }, async () => {
		if(!windows) await call('driveSet', { place: path.join(root, 'drive') });
		await go('drive');
		await press('#addtodrive');
		await b.until('/Reef 2026/.test(document.getElementById("sheet").innerText)', 'it offers the library');
		await run('for(const l of document.querySelectorAll("#sheet .picks label")) l.querySelector("input").checked = /Reef 2026/.test(l.innerText)');
		await press('#sheet .actions button:last-child');
		await b.until('document.querySelectorAll("#ondrive li").length === 1', 'it is on the list');
		if(await run('!document.getElementById("installwinfsp").hidden')) {
			await shot('drive-needs-winfsp');
			await press('#installwinfsp'); // the drive opens by itself then
		} else await press('#opendrive');
		await b.until('document.querySelector("#drivecard.open") && /\\d files/.test(document.getElementById("ondrive").innerText)', 'the drive is open', 180000);
		await shot('drive');
		const top = await reading();
		await assert.rejects(fs.promises.writeFile(path.join(top, 'Reef 2026', 'new.txt'), 'x'), 'nothing can be written');
		// Into an own library files can be pasted, if that is allowed.
		const button = text => `[...document.querySelectorAll("#ondrive button")].find(b => b.textContent.trim() === ${JSON.stringify(text)})`, says = text => `document.getElementById("ondrive").innerText.includes(${JSON.stringify(text)})`;
		await run(`${button('Allow pasting')}.click(); 0`);
		await b.until('document.getElementById("sheet").open && /only on Usenet/.test(document.getElementById("sheet").innerText)', 'it says what that means');
		await shot('drive-paste');
		await press('#sheet .actions button:last-child');
		await b.until(`${says('You can paste files into its folders')} && !!document.querySelector("#drivecard.open")`, 'it can be done now', 60000);
		const pasted = path.join(top, 'Reef 2026', 'Pasted'), script = 'const fs = require("fs"), f = process.argv[1]; fs.mkdirSync(f); fs.writeFileSync(f + "/new.txt", "pasted"); console.log(fs.readFileSync(f + "/new.txt", "utf8"))';
		assert.strictEqual((await promisify(execFile)(process.execPath, ['-e', script, pasted])).stdout.trim(), 'pasted');
		await b.until(says('1 file (6 bytes) waiting to be uploaded'), 'it says what waits', 30000);
		await shot('drive-pasted');
		await fs.promises.unlink(path.join(pasted, 'new.txt'));
		await fs.promises.rmdir(pasted);
		await b.until(says('You can paste files into its folders'), 'nothing waits any more', 30000);
		await press('#driveauto');
		await b.until('desktop.call("driveState").then(s => s.auto)', 'it is noted down');
	});

	await t.test('everything fits and can be read, in every part and size', async () => {
		const apart = `(() => {
			const { left, right } = document.getElementById('places').getBoundingClientRect(), gear = document.getElementById('gear').getBoundingClientRect(), free = navigator.windowControlsOverlay.getTitlebarAreaRect();
			return left > free.left && gear.left > right && gear.right <= (free.right || innerWidth);
		})()`;
		// Where only the administrator can open a drive, there is no such tab: whoever goes there is sent back.
		const tabs = ['', 'upload', 'care', 'downloads', 'libraries', 'drive', 'settings'].filter(t => t !== 'drive' || process.platform !== 'linux' || process.getuid() === 0);
		for(const scheme of ['light', 'dark']) for(const tab of tabs) {
			await wish(scheme);
			await go(tab);
			await sleep(100);
			assert.deepStrictEqual(await run(looks.faint), [], `${scheme}: #${tab}`);
			// The window itself, because its buttons need their place too.
			if(scheme === 'light') for(const [width, height] of [[780, 560], [1000, 700], [1900, 1080]]) {
				if(await run(`screen.availWidth < ${width}`)) continue;
				await run(`resizeTo(${width}, ${height})`);
				await b.until(`Math.abs(innerWidth - ${width}) < 20`, `the window is ${width} wide`);
				// The page learns a little later where the buttons of the window are now.
				await b.until(apart, `the tabs and the settings are apart at ${width}`);
				assert.deepStrictEqual(await run(looks.outside), { more: 0, parts: [] }, `#${tab} at ${width}x${height}`);
				if(width !== 780 || tab) continue;
				// With the widest buttons, those of Windows, and while an upload and a download are going on.
				await run('for(const b of document.querySelectorAll("#places b")) { b.hidden = false; b.textContent = "100%"; } if(desktop.platform !== "darwin") document.documentElement.style.setProperty("--after", "146px"); 0');
				assert.ok(await run(apart), 'they are apart while things are going on');
				assert.ok(await run('desktop.platform === "darwin" || document.getElementById("gear").getBoundingClientRect().right <= innerWidth - 146'), 'and leave room for the buttons');
				await run('for(const b of document.querySelectorAll("#places b")) b.hidden = true; document.documentElement.style.removeProperty("--after"); 0');
			}
		}
		await wish();
		await run('resizeTo(1280, 860)');
	});

	await t.test('every drawing that is used exists', async () => {
		const missing = 'names => names.filter(n => !document.getElementById("i-" + n))';
		assert.deepStrictEqual(await run(`(${missing})([...document.querySelectorAll('use')].map(u => u.getAttribute('href').slice(3)))`), []);
		const source = fs.readFileSync(path.join(__dirname, '..', 'page', 'desktop.js'), 'utf8');
		const names = [...source.matchAll(/(?:icon\((?:l\.problem \? )?|round\(|\? |: )'([a-z]+)'/g)].map(m => m[1]).filter(n => /^(play|folder|close|pause|check|place|warning|library|higher|lower|pencil)$/.test(n));
		assert.ok(names.length >= 10);
		assert.deepStrictEqual(await run(`(${missing})(${JSON.stringify([...new Set(names)])})`), []);
	});

	await t.test('the page can do no more than it has to', async () => {
		assert.deepStrictEqual(await run('[typeof require, typeof process, typeof module, Object.keys(desktop).sort().join()]'), ['undefined', 'undefined', 'undefined', 'call,listen,pathOf,platform']);
		for(const method of ['start', 'stop', 'configure', 'constructor', '__proto__', 'nothing']) assert.match(await refused(method), /There is no/, method);
		const job = (await call('list')).find(j => j.kind === 'download' && j.name === 'notes.csv');
		assert.match(await refused('openFile', job.id), /cannot be opened/, 'only pictures, sound and video');
		assert.match(await refused('play', 'VLC', 'file:///etc/passwd'), /not installed|not an address/);
		assert.match(await refused('libraryRead', path.join(own, 'settings.json')), /not in the list/);
		const { url } = await run('({ url: location.href })');
		assert.strictEqual(await run('window.open("https://example.com") === null'), true);
		await run('location.href = "https://example.com/"; 0').catch(() => {});
		await sleep(300);
		assert.strictEqual(await run('location.href'), url, 'it stays where it is');
	});

	await t.test('starting it again opens the link in the window that is there', async () => {
		await go('settings');
		await run('window.been = []; addEventListener("hashchange", e => been.push(new URL(e.newURL).hash)); 0');
		const second = spawn(program, [...args.filter(a => !a.startsWith('--log')), '', library], { env: Object.assign({}, process.env, env), stdio: 'ignore' });
		const code = await new Promise(r => second.on('exit', r));
		assert.strictEqual(code, 0);
		await b.until('document.body.dataset.scene === "library" && document.querySelectorAll("#sections a").length === 3 && document.querySelectorAll("#cards li").length === 1', 'the library is open');
		assert.ok(!await run('been.includes("#upload")'), 'nothing is not the name of the current folder, which would be offered for upload');
	});

	await t.test('if the engine dies, it starts again and goes on', async () => {
		const big = path.join(root, 'big.bin'), data = crypto.randomBytes(40e6);
		fs.writeFileSync(big, data);
		mock.opts.latency = 120;
		await go('upload');
		const [id] = await call('upload', [{ file: big }], {}), before = mock.count.POST;
		await b.until(`(document.querySelector('#uploads .job[data-state=working] .meter i') || { style: { getPropertyValue: () => 0 } }).style.getPropertyValue('--at') > 0.1`, 'some of it is sent');
		process.kill(engineOf(own), 'SIGKILL');
		await sleep(100);
		mock.opts.latency = 5;
		await b.until(`desktop.call('list').then(l => l.find(j => j.id === '${id}').state === 'done', () => false)`, 'it is uploaded', 30000);
		assert.ok(mock.count.POST - before < 90, `${mock.count.POST - before} articles`); // 53 + 4, and the ones that were on their way
		await b.until('/big\\.bin\\s+Uploaded/.test(document.getElementById("uploads").innerText)', 'the window knows it');
	});

	// Review 6487083503, as the one after it.
	await t.test('a list that cannot be read just now is a problem that is told', { skip: windows && 'a process cannot be held there' }, async () => {
		await go('settings');
		await run('window.unhandled = []; addEventListener("unhandledrejection", e => unhandled.push(String(e.reason))); document.querySelector("#toast span").textContent = ""; 0');
		const id = engineOf(own);
		process.kill(id, 'SIGSTOP');
		await go('libraries');
		process.kill(id, 'SIGKILL');
		await b.until('/has stopped, and starts again/.test(document.getElementById("toast").textContent)', 'it says so');
		assert.deepStrictEqual(await run('unhandled'), []);
		await call('libraryList');
	});

	await t.test('if something else takes its port in the meantime, the window follows it to another', async () => {
		await go('libraries');
		const port = Number(await run('location.port')), thief = net.createServer(s => s.destroy());
		process.kill(engineOf(own), 'SIGKILL');
		for(let taken = false, end = Date.now() + 10000; !taken; await sleep(5)) {
			assert.ok(Date.now() < end, 'the port is free until the engine is back');
			taken = await new Promise(r => { thief.once('error', () => r(false)); thief.listen(port, '127.0.0.1', () => r(true)); });
		}
		try {
			const there = `location.port !== '${port}' && document.documentElement.dataset.platform && location.port`;
			for(const end = Date.now() + 20000; !await run(there).catch(() => ''); await sleep(50)) assert.ok(Date.now() < end, 'the window is at the new address');
			assert.ok((await call('list')).length > 3);
		} finally { thief.close(); }
	});

	// The part of the app that has ended twice by now also had the drive.
	await t.test('the drive: is there again after that', { skip: !real }, async () => {
		await b.until('desktop.call("driveState").then(s => s.state === "open")', 'it is open', 60000);
		await reading();
	});

	await t.test('an upload that waits for the news server goes on when the computer has a network again', async () => {
		const { port } = mock, file = path.join(root, 'ebb.bin'), job = '[...document.querySelectorAll("#uploads .job")].find(j => j.innerText.includes("ebb.bin"))';
		const network = there => b.send('Network.emulateNetworkConditions', { offline: !there, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
		fs.writeFileSync(file, crypto.randomBytes(20000));
		await mock.stop();
		await go('upload');
		await call('upload', [{ file }], {});
		await b.until(`/Cannot reach 127\\.0\\.0\\.1.* It is tried again by itself/.test((${job} || {}).innerText)`, 'it says why it waits');
		await mock.start(port);
		await network(false);
		await network(true);
		await b.until(`${job}.dataset.state === 'done'`, 'it is uploaded', 10000); // by itself, only after half a minute
	});

	await t.test('after a restart everything is still there', async () => {
		const known = { port: await run('location.port'), link: (await call('devices')).link, watched: await run('fetch(base + "api/diary").then(r => r.json()).then(d => d.entries.map(e => [e.id, e.at]))') };
		await b.close();
		assert.ok(known.link && known.watched.length > 0);
		await begin();
		assert.strictEqual(await run('location.port'), known.port, 'at the same address');
		assert.deepStrictEqual([(await call('devices')).link, await run('fetch(base + "api/diary").then(r => r.json()).then(d => d.entries.map(e => [e.id, e.at]))')], [known.link, known.watched], 'it still knows where someone stopped watching');
		await b.until('document.querySelectorAll("#uploads .job[data-state=done]").length >= 3 && document.querySelectorAll("#gets .job").length === 2', 'the lists are there');
		assert.notStrictEqual(await run('location.hash'), '#settings');
		await b.until('document.querySelectorAll("#list li").length >= 2', 'and what was open');
		let top = null;
		if(real) {
			await b.until('desktop.call("driveState").then(s => s.state === "open")', 'the drive opens by itself', 60000);
			top = await reading();
		}
		await b.close();
		b = null;
		if(real) assert.ok(!await fs.promises.stat(path.join(top, 'Reef 2026')).catch(() => null), 'and is gone with the app');
	});

	await t.test('it talks to nobody but the news server', () => {
		const hosts = new Set([...fs.readFileSync(log, 'utf8').matchAll(/"host":"([^"]*)"/g)].map(m => m[1].replace(/^\w+:\/\/|:\d+$/g, '')));
		assert.deepStrictEqual([...hosts], ['127.0.0.1']);
	});
});
