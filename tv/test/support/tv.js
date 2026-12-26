"use strict";

// A stand-in for a TV: the packaged app, with its page in a browser and its service in a
// Node.js of its own. DMID_TV_BROWSER and DMID_TV_NODE say which ones. TVs of 2021 have
// those of Chrome 76 and of Node.js 12.4.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { setTimeout: sleep } = require('timers/promises');
const browser = require('../../../test/support/browser');
const { parts } = require('../../build');

const NODE = process.env.DMID_TV_NODE || process.execPath, CHROME = process.env.DMID_TV_BROWSER || browser.find();
const KEYS = { left: 37, up: 38, right: 39, down: 40, ok: 13, back: 10009, exit: 10182, playpause: 10252, red: 403, done: 65376, next: 10233, previous: 10232 };

// The app as it is on the TV, in a folder of its own.
function unpack() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-tv-'));
	for(const [name, content] of parts()) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), content);
	}
	return dir;
}

class Service {
	constructor(dir, node = NODE) {
		this.node = node;
		this.file = path.join(dir, 'service', 'main.js');
		this.proc = null;
		this.starts = 0;
		this.said = '';
	}
	// What the TV does when the page asks for the service.
	launch(data) {
		this.starts++;
		if(!this.proc) {
			const p = this.proc = spawn(this.node, [path.join(__dirname, 'service.js'), this.file], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
			for(const s of [p.stdout, p.stderr]) s.on('data', d => { this.said += d; });
			this.gone = new Promise(resolve => {
				const over = code => {
					this.code = code;
					if(this.proc === p) this.proc = null;
					resolve();
				};
				p.on('exit', over);
				p.on('error', e => {
					this.said += e.message;
					if(!p.pid) over(null); // it has not even begun
				});
			});
		}
		this.proc.send(data);
	}
	// What the TV does when it needs the memory.
	async end() {
		if(this.proc) this.proc.kill('SIGKILL');
		await this.gone;
	}
	async close() {
		if(this.proc && this.proc.connected) this.proc.disconnect();
		await this.gone;
	}
}

class Tv {
	static async start() {
		const tv = new Tv(), b = tv.browser = await browser.Browser.launch(CHROME, [process.env.DMID_TV_BROWSER ? '--headless' : '--headless=new']);
		tv.dir = unpack();
		tv.service = new Service(tv.dir);
		b.onevent = (method, params) => {
			if(method === 'Runtime.bindingCalled' && params.name === 'launchService') tv.service.launch(JSON.parse(params.payload));
			if(method === 'Runtime.exceptionThrown') tv.errors.push(params.exceptionDetails.exception ? params.exceptionDetails.exception.description : params.exceptionDetails.text);
			if(/^Network\.(requestWillBeSent|responseReceived|loadingFinished|loadingFailed)$/.test(method)) tv.loads.push([method.slice(8), params]);
			// The one file that only a TV has.
			if(method === 'Log.entryAdded' && !/webapis\.js/.test(params.entry.url || params.entry.text)) tv.errors.push(params.entry.text + ' ' + (params.entry.url || ''));
		};
		tv.errors = [];
		tv.loads = [];
		await b.open('about:blank');
		await b.send('Page.enable');
		await b.send('Runtime.enable');
		await b.send('Log.enable');
		await b.send('Network.enable');
		await b.send('Runtime.addBinding', { name: 'launchService' });
		await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {\n${fs.readFileSync(path.join(__dirname, 'device.js'), 'utf8')}\n})()` });
		await b.look(1920, 1080);
		return tv;
	}
	// Opens the app, as somebody does who chooses it in the menu of the TV.
	async open() {
		await this.browser.send('Page.navigate', { url: pathToFileURL(path.join(this.dir, 'index.html')).href });
		await this.until('document.readyState === "complete" && typeof cinema !== "undefined"', 'the app is there');
	}
	eval(text) { return this.browser.eval(text); }
	until(text, what, ms) { return this.browser.until(text, what, ms); }
	async press(...names) {
		for(const name of names) {
			const [, key, times] = /^(\w+?)(?:x(\d+))?$/.exec(name), code = { windowsVirtualKeyCode: KEYS[key], key: key === 'ok' ? 'Enter' : key };
			for(let i = 0; i < (times || 1); i++) {
				await this.browser.send('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown', autoRepeat: i > 0 }, code));
				if(times) await sleep(60);
			}
			await this.browser.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, code));
			await sleep(30);
		}
	}
	async type(text) { await this.browser.send('Input.insertText', { text }); }
	// What is written on the screen, and where the remote is.
	text() { return this.eval('[...document.querySelectorAll("body > section:not([hidden]), #sheet:not([hidden])")].pop().innerText'); }
	focus() { return this.eval('(document.activeElement.closest("button, .card, .field, #bar") || document.activeElement).innerText.trim() || document.activeElement.id'); }
	// Goes to what has this text, as somebody with a remote does: in the direction where it is.
	async go(text) {
		for(let n = 0; n < 40; n++) {
			const way = await this.eval(`(() => {
				const area = remote.area(), el = [...area.querySelectorAll('button, .card, .field, #bar')].find(e => e.offsetParent !== null && (e.id === ${JSON.stringify(text)} || e.innerText.includes(${JSON.stringify(text)})));
				if(!el) return 'missing';
				const now = remote.now();
				if(el === now) return '';
				if(!now || !area.contains(now)) return 'down';
				const a = now.getBoundingClientRect(), b = el.getBoundingClientRect();
				return b.top > a.bottom - 5 ? 'down' : b.bottom < a.top + 5 ? 'up' : b.left > a.left ? 'right' : 'left';
			})()`);
			if(!way) return;
			assert.notStrictEqual(way, 'missing', `“${text}” is not there: ${await this.text()}`);
			await this.press(way);
		}
		throw new Error(`the remote does not get to “${text}”, but to “${await this.focus()}”`);
	}
	async choose(text) {
		await this.go(text);
		await this.press('ok');
	}
	// What it takes to understand a failure on a machine that nobody can look at.
	async evidence() {
		const loads = new Map(), about = p => loads.get(p.requestId) || {};
		let first = 0;
		for(const [what, p] of this.loads) {
			first = first || p.timestamp;
			const t = (p.timestamp - first).toFixed(1);
			if(what === 'requestWillBeSent') loads.set(p.requestId, { text: `${t} ${p.request.method} ${p.request.url.replace(/^http:\/\/[^/]+\/[^/]*/, '')} ${p.request.headers.Range || ''}` });
			else if(what === 'responseReceived') about(p).text += ` | ${t} ${p.response.status} ${p.response.headers['Content-Range'] || ''}${p.response.fromDiskCache ? ' from the cache' : ''}`;
			else about(p).text += ` | ${t} ${what === 'loadingFinished' ? 'whole' : p.errorText}`;
		}
		const page = await this.eval(`JSON.stringify({ time: new Date().toTimeString().slice(0, 8), notes: notes.slice(-25), calls: device.calls.slice(-30).join(' '), wrong: device.wrong,
			videos: [...document.querySelectorAll('video')].map(v => ({ at: v.currentTime, paused: v.paused, seeking: v.seeking, ready: v.readyState, network: v.networkState, error: v.error && v.error.message, has: [...Array(v.buffered.length)].map((_, i) => [v.buffered.start(i), v.buffered.end(i)]) })) }, null, 1)`);
		return `${page}\n${[...loads.values()].slice(-40).map(l => l.text).join('\n')}\n${this.service.said.slice(-3000)}`;
	}
	async shot(name) {
		if(!process.env.DMID_SHOTS) return;
		fs.mkdirSync(process.env.DMID_SHOTS, { recursive: true });
		const { data } = await this.browser.send('Page.captureScreenshot', { format: 'png' });
		fs.writeFileSync(path.join(process.env.DMID_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
	}
	async close() {
		await this.browser.close();
		await this.service.close();
		fs.rmSync(this.dir, { recursive: true, force: true });
	}
}

module.exports = { Tv, Service, unpack, CHROME, NODE };
