"use strict";

// Something that only one program on this computer may do at a time. If that ends, or crashes, others can.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');

// what: any text. Resolves to a function that lets go of it, or to null if somebody else has it.
async function claim(what) {
	const name = 'dmid-' + crypto.createHash('sha256').update(what).digest('hex').slice(0, 24), at = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), name);
	for(let tries = 0; ; tries++) {
		const server = net.createServer(s => s.destroy());
		try {
			await new Promise((resolve, reject) => { server.once('error', reject); server.listen(at, resolve); });
			server.unref();
			return () => new Promise(resolve => server.close(resolve));
		} catch(e) {
			if(e.code !== 'EADDRINUSE') throw e;
			const alive = process.platform === 'win32' || await new Promise(resolve => {
				const s = net.connect(at, () => { s.destroy(); resolve(true); });
				s.on('error', () => resolve(false));
			});
			if(alive || tries > 2) return null;
			await fs.promises.unlink(at).catch(() => {}); // of a program that has crashed
		}
	}
}

// Does something as soon as nobody else is at it, and resolves to what it does.
//   opts: signal, onwait(): called once if it has to wait
async function alone(what, fn, opts) {
	const { signal, onwait } = opts || {};
	let release, told = false;
	while(!(release = await claim(what))) {
		if(!told && onwait) onwait();
		told = true;
		await sleep(200, undefined, { signal });
	}
	try { return await fn(); } finally { await release(); }
}

module.exports = { claim, alone };
