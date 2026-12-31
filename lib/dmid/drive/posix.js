"use strict";

// Shows a volume (see volume.js) as a drive on macOS, and on Linux for the administrator. Both can
// mount an NFS server by themselves, so this starts one that only this computer reaches (nfs.js).

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const { NfsServer } = require('./nfs');
const { DriveError } = require('./volume');

const run = (command, args) => new Promise((resolve, reject) => execFile(command, args, { timeout: 60000 }, (e, out, err) => e ? reject(Object.assign(e, { text: `${out}${err}`.trim() || e.message })) : resolve(out)));
const isMac = process.platform === 'darwin';

// soft and the times: if this program is gone, others get an error in the end instead of waiting for ever.
// But whoever reads a file may have to wait for a news server, so that must not be too soon.
const options = (port, write) => isMac
	? `${write ? 'rw' : 'ro'},vers=3,tcp,port=${port},mountport=${port},nolocks,nosuid,nodev,noexec,nfc,soft,intr,timeo=300,retrans=4,deadtimeout=120,rsize=262144,wsize=262144,readahead=16,actimeo=5`
	: `${write ? 'rw' : 'ro'},vers=3,tcp,mountproto=tcp,port=${port},mountport=${port},nolock,nosuid,nodev,noexec,soft,timeo=1200,retrans=2,rsize=262144,wsize=262144,actimeo=5`;

// In /proc/mounts, some characters are written as numbers.
const inMounts = (text, at) => (text.split('\n').map(l => l.split(' ')).filter(l => l[1] && l[1].replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))) === at).pop() || [''])[0];
// What is mounted at this place, or '' if nothing is. A drive whose program is gone still counts.
async function mountedAt(at) {
	if(!isMac) return inMounts(fs.readFileSync('/proc/mounts', 'utf8'), at);
	const line = (await run('/sbin/mount', [])).split('\n').reverse().find(l => l.includes(` on ${at} (`));
	return line ? line.slice(0, line.indexOf(` on ${at} (`)) : '';
}
// Takes away a drive that was left behind when its program ended without closing it.
async function clear(at) {
	const what = await mountedAt(at);
	if(!what) return;
	const own = /^127\.0\.0\.1:\/[0-9a-f]{32}-(\d+)$/.exec(what);
	const alive = own && await new Promise(resolve => {
		const s = net.connect(Number(own[1]), '127.0.0.1', () => { s.destroy(); resolve(true); });
		s.on('error', () => resolve(false));
	});
	if(!own || alive) throw new DriveError(`There is ${own ? 'a drive' : 'something'} at ${at} already`);
	await unmount(at, what, true);
}
// what: only if that is mounted there, see mountedAt. Another program may have opened a drive in the same place since.
// force: do not try it the friendly way first, which would wait for an answer
//
// Never use diskutil for this. If there is no drive at this place any more, it takes the disk that the
// folder is on, which can be somebody's external disk. umount only takes what is at exactly this place.
async function unmount(at, what, force, tools) {
	const { run, mountedAt } = tools || own, command = isMac ? '/sbin/umount' : 'umount', end = Date.now() + 10000;
	for(let first = !force; ; first = false) {
		if(await mountedAt(at).catch(() => what) !== what) return;
		let error;
		try { return void await run(command, first ? [at] : isMac ? ['-f', at] : ['-f', '-l', at]); } catch(e) { error = e; }
		// Somebody else may have been faster, or be at it: the program that was here before, or the Finder.
		if(await mountedAt(at).catch(() => what) !== what) return;
		if(!first && Date.now() > end) throw new DriveError(`The drive at ${at} could not be closed: ${error.text}`);
		if(!first) await sleep(300);
	}
}

const own = { run, mountedAt };

// Opens a drive at a place that has just been cleared. again(): clears it once more.
// If a program ends while the system opens a drive for it, the system goes on with that for some seconds,
// and calls the place busy as long as it does. Then it may have a drive there whose program is gone.
async function patiently(open, again, patience = 40000, pause = 500) {
	for(const end = Date.now() + patience; ;) try { return await open(); } catch(e) {
		if(!/\bbusy\b/i.test(e.text || '') || Date.now() > end) throw e;
		await sleep(pause);
		await again();
	}
}

// Whether the system has what it takes to mount an NFS server
const canMount = (dirs = ['/sbin', '/usr/sbin', '/usr/local/sbin', ...(process.env.PATH || '').split(':')]) => isMac || dirs.some(d => d && fs.existsSync(path.join(d, 'mount.nfs')));

// opts: at: an empty folder, which is made if it is not there. Without it: one with the name of the volume,
// in the home folder. log(text)
// Resolves to { at, notice(changes), closed, close() }, see windows.js
async function mount(volume, opts) {
	if(!isMac && process.getuid() !== 0) throw new DriveError('On Linux, only the administrator can open a drive: use sudo');
	if(!canMount()) throw new DriveError('A drive needs the program mount.nfs. It comes with the package nfs-common (Debian, Ubuntu) or nfs-utils (Fedora, Arch)');
	const wanted = path.resolve(opts.at || path.join(os.homedir(), volume.name));
	fs.mkdirSync(path.dirname(wanted), { recursive: true });
	const at = path.join(fs.realpathSync(path.dirname(wanted)), path.basename(wanted));
	await clear(at);
	let made = true;
	try { fs.mkdirSync(at); } catch(e) {
		if(e.code !== 'EEXIST') throw e;
		made = false;
		if(fs.readdirSync(at).some(f => f !== '.DS_Store')) throw new DriveError(`${at} is not empty`);
	}
	const server = new NfsServer(volume, opts);
	const cleanUp = async () => {
		await server.close();
		if(made) try { fs.rmdirSync(at); } catch(e) { /* somebody has put something there */ }
	};
	let ended;
	const closed = new Promise(resolve => { ended = resolve; });
	try {
		const port = await server.listen();
		const args = [...(isMac ? [] : ['-t', 'nfs']), '-o', options(port, !!volume.writable && volume.writable()), `127.0.0.1:${server.path}`, at];
		await patiently(() => run(isMac ? '/sbin/mount_nfs' : 'mount', args), () => clear(at));
	} catch(e) {
		await cleanUp();
		throw new DriveError(`The drive could not be opened: ${e.text || e.message}`);
	}
	server.lock();
	// Somebody can also eject it, in the Finder for example.
	let closing = null;
	const watch = setInterval(async () => {
		if(closing || await mountedAt(at).catch(() => 'unknown')) return;
		clearInterval(watch);
		if(closing) return;
		closing = closed;
		await cleanUp();
		ended();
	}, 3000);
	return {
		at, closed, notice() {},
		// If that is not possible, the drive goes on, and it can be tried again.
		close() {
			if(closing) return closing;
			const going = closing = (async () => {
				await (opts.unmount || unmount)(at, `127.0.0.1:${server.path}`);
				clearInterval(watch);
				await cleanUp();
				ended();
			})();
			going.catch(() => { closing = null; });
			return going;
		}
	};
}

module.exports = { mount, patiently, unmount, mountedAt, inMounts, canMount };
