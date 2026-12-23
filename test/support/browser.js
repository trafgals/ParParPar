"use strict";

// Drives an installed Chrome or Chromium through its debugging protocol, so
// that browser tests need no extra packages.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');

function find() {
	const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].flatMap(n => [n, n + '.exe']);
	const onPath = (process.env.PATH || '').split(path.delimiter).flatMap(d => names.map(n => path.join(d, n)));
	const windows = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)
		.map(d => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'));
	return [process.env.CHROME_PATH, ...onPath, ...windows,
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/opt/pw-browsers/chromium']
		.find(f => f && fs.existsSync(f) && fs.statSync(f).isFile()) || null;
}

class Browser {
	static launch(file) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-chrome-'));
		return Browser._start(file, ['--headless=new', '--no-sandbox', '--disable-gpu', '--mute-audio', '--no-first-run', '--disable-dev-shm-usage',
			'--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], process.env, dir);
	}
	// Starts another program that is built on Chromium, such as an Electron app,
	// and takes hold of its window.
	static async app(file, args, env) {
		const b = await Browser._start(file, ['--remote-debugging-port=0', ...args], Object.assign({}, process.env, env), null);
		try {
			await b.attach();
		} catch(e) {
			await b.close();
			throw e;
		}
		return b;
	}
	static async _start(file, args, env, dir) {
		const b = new Browser();
		b.dir = dir;
		b.said = '';
		b.proc = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'], env });
		// 'close', not 'exit': helper processes share the pipe, and still
		// write to the profile until they are gone too.
		b.gone = new Promise(r => b.proc.on('close', r));
		b.waiting = new Map();
		b.next = 0;
		try {
			await b._connect();
		} catch(e) {
			await b.close();
			throw e;
		}
		return b;
	}
	async _connect() {
		const b = this;
		const url = await new Promise((resolve, reject) => {
			b.proc.stderr.on('data', d => {
				b.said += d;
				const m = /DevTools listening on (ws:\S+)/.exec(b.said);
				if(m) resolve(m[1]);
			});
			b.proc.on('error', reject);
			b.proc.on('exit', c => reject(new Error(`the browser exited with ${c}: ${b.said.slice(-500)}`)));
			setTimeout(() => reject(new Error(`the browser did not start: ${b.said.slice(-500)}`)), 30000).unref();
		});
		const ws = new WebSocket(url);
		await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cannot talk to the browser')); });
		b.ws = ws;
		b.ws.onmessage = e => {
			const m = JSON.parse(e.data), w = b.waiting.get(m.id);
			if(!w) return;
			b.waiting.delete(m.id);
			if(m.error) w.reject(new Error(m.error.message));
			else w.resolve(m.result);
		};
	}
	_send(method, params, sessionId) {
		return new Promise((resolve, reject) => {
			const id = ++this.next;
			this.waiting.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params: params || {}, sessionId }));
		});
	}
	async open(url) {
		const { targetId } = await this._send('Target.createTarget', { url });
		this.session = (await this._send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
	}
	// Takes hold of a page that is open already, once there is one.
	async attach(ms = 30000) {
		for(const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
			const { targetInfos } = await this._send('Target.getTargets'), t = targetInfos.find(t => t.type === 'page' && /^http/.test(t.url));
			if(!t) continue;
			this.session = (await this._send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
			return;
		}
		throw new Error(`no window has opened: ${this.said.slice(-500)}`);
	}
	// Evaluates an expression in the page and returns its (awaited) value.
	async eval(expression) {
		const r = await this._send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.session);
		if(r.exceptionDetails) throw new Error(r.exceptionDetails.exception.description);
		return r.result.value;
	}
	send(method, params) {
		return this._send(method, params, this.session);
	}
	// The size of the window, and what the person has chosen in their system,
	// such as { 'prefers-color-scheme': 'dark' }.
	async look(width, height, wishes = {}) {
		await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
		await this.send('Emulation.setEmulatedMedia', { features: Object.entries(wishes).map(([name, value]) => ({ name, value })) });
	}
	async press(key) {
		// The browser itself goes by the number, for example to close a dialog.
		const text = key.length === 1 ? key : undefined, windowsVirtualKeyCode = { Escape: 27 }[key];
		await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text, windowsVirtualKeyCode });
		await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode });
	}
	// Moves the pointer to a part of an element, and clicks if wanted.
	async point(selector, x = .5, y = .5, click) {
		const at = await this.eval(`(() => {
			const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
			return { x: r.left + r.width * ${x}, y: r.top + r.height * ${y} };
		})()`);
		for(const type of click ? ['mouseMoved', 'mousePressed', 'mouseReleased'] : ['mouseMoved'])
			await this.send('Input.dispatchMouseEvent', Object.assign({ type, button: click ? 'left' : 'none', clickCount: click ? 1 : 0 }, at));
	}
	async until(expression, what, ms = 20000) {
		for(const end = Date.now() + ms; Date.now() < end; await sleep(50))
			if(await this.eval(expression)) return;
		throw new Error(`gave up waiting until ${what}: ${await this.eval('document.body && document.body.innerText')}`);
	}
	async close() {
		if(this.ws) this._send('Browser.close').catch(() => {});
		const kill = setTimeout(() => this.proc.kill('SIGKILL'), this.ws ? 5000 : 0);
		await this.gone;
		clearTimeout(kill);
		if(this.dir) try {
			fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch(e) { /* a leftover temporary profile must not fail a test */ }
	}
}

module.exports = { find, Browser };
