"use strict";

// Something that only one program on this computer may do at a time. If that ends, or crashes, others can.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');

// The system itself has to let go of it when a program crashes: clearing away what such a program left behind could
// hit the next one that has just taken it. So this uses, on each system, what disappears by itself.
// what: any text. Resolves to a function that lets go of it, or to null if somebody else has it.
async function claim(what) {
	const name = 'dmid-' + crypto.createHash('sha256').update(what).digest('hex').slice(0, 24);
	if(/bsd$|^darwin$/.test(process.platform)) {
		// macOS empties the folders for temporary files and caches by itself.
		const O_EXLOCK = 0x20, { O_CREAT, O_RDWR, O_NONBLOCK } = fs.constants, dir = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'dmid', 'locks') : os.tmpdir();
		await fs.promises.mkdir(dir, { recursive: true });
		try {
			const fd = await fs.promises.open(path.join(dir, name + '.lock'), O_CREAT | O_RDWR | O_NONBLOCK | O_EXLOCK, 0o600);
			return () => fd.close(); // the file stays, for the same reason
		} catch(e) {
			if(e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK') return null;
			throw e;
		}
	}
	const server = net.createServer(s => s.destroy());
	try {
		await new Promise((resolve, reject) => { server.once('error', reject); server.listen(process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : `\0${name}`, resolve); });
	} catch(e) {
		if(e.code === 'EADDRINUSE') return null;
		throw e;
	}
	server.unref();
	return () => new Promise(resolve => server.close(resolve));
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
