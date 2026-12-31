"use strict";

// Shows a volume (see volume.js) as a network drive on Windows. The part that speaks to WinFsp is a
// small program of its own, windows/bridge.cs, which asks this one for everything.
//
// WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos, https://github.com/winfsp/winfsp

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { DriveError, NO, isNo } = require('./volume');

const KIND = { find: 1, list: 2, read: 3, totals: 4, mounted: 5, failed: 6, create: 7, write: 8, resize: 9, time: 10, canRemove: 11, close: 12, rename: 13, sync: 14, open: 15, stat: 16 };
const STATUS = { ok: 0, notFound: 1, error: 2, notAFolder: 3, gone: 4, exists: 5, readOnly: 6, full: 7, notEmpty: 8, name: 9, busy: 10, otherDisk: 11 };
const FREE = 2 ** 44; // room that is said to be there, see nfs.js
const SOURCE = path.join(__dirname, 'windows', 'bridge.cs');
const MAX_QUESTION = (1 << 20) + (1 << 17); // the bridge writes at most 1 MiB at a time

const run = (command, args, opts) => new Promise((resolve, reject) => execFile(command, args, Object.assign({ windowsHide: true }, opts), (e, out, err) => e ? reject(Object.assign(e, { text: `${out}${err}` })) : resolve(out)));

// Where WinFsp's files are, or null if it is not installed
async function findWinFsp() {
	const places = [];
	try { places.push(/InstallDir\s+REG_SZ\s+(.+)/.exec(await run('reg', ['query', 'HKLM\\SOFTWARE\\WinFsp', '/reg:32', '/v', 'InstallDir']))[1].trim()); } catch(e) { /* not there */ }
	places.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'WinFsp'));
	return places.map(p => path.join(p, 'bin')).find(p => fs.existsSync(path.join(p, 'winfsp-msil.dll'))) || null;
}

// The bridge as a program. Windows has the compiler; the result is kept for the next time.
//   built: where a package of the desktop app has brought it already
async function bridge(winfsp, built) {
	if(built && fs.existsSync(built)) return built;
	const source = fs.readFileSync(SOURCE), library = path.join(winfsp, 'winfsp-msil.dll');
	const key = crypto.createHash('sha256').update(source).update(fs.readFileSync(library)).digest('hex').slice(0, 16);
	const folder = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'dmid'), out = path.join(folder, `drive-${key}.exe`);
	if(fs.existsSync(out)) return out;
	fs.mkdirSync(folder, { recursive: true });
	await compile(library, out);
	return out;
}
async function compile(library, out) {
	const windows = process.env.SystemRoot || 'C:\\Windows';
	const compiler = ['FrameworkArm64', 'Framework64', 'Framework'].map(f => path.join(windows, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find(f => fs.existsSync(f));
	if(!compiler) throw new DriveError('.NET Framework 4 is needed for the drive. It is a part of Windows 10 and 11');
	const own = `${out}.${process.pid}-${crypto.randomBytes(4).toString('hex')}`, part = `${own}.exe`, source = `${own}.cs`; // several can do this at once
	fs.writeFileSync(source, fs.readFileSync(SOURCE)); // in a package of the desktop app, only this program can read it
	try { await run(compiler, ['/nologo', '/optimize', '/platform:anycpu', '/target:exe', `/reference:${library}`, `/out:${part}`, source]); } catch(e) {
		throw new DriveError(`The part of the drive that speaks to Windows could not be made: ${e.text || e.message}`);
	} finally { fs.rmSync(source, { force: true }); }
	try { fs.renameSync(part, out); } catch(e) { // another process was quicker, and is using it
		if(!fs.existsSync(out)) throw e;
		fs.rmSync(part, { force: true });
	}
}

class Writer {
	constructor() { this.parts = []; }
	byte(n) { this.parts.push(Buffer.from([n])); return this; }
	u32(n) { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(n); this.parts.push(b); return this; }
	u64(n) { const b = Buffer.allocUnsafe(8); b.writeBigUInt64LE(BigInt(n)); this.parts.push(b); return this; }
	text(s) { const b = Buffer.from(s); this.u32(b.length); this.parts.push(b); return this; }
	node(n) {
		this.byte(n.id.length).parts.push(n.id);
		return this.byte((n.folder ? 1 : 0) | (n.writable ? 2 : 0)).u64(n.size).u64((BigInt(Math.floor(n.time)) + 11644473600000n) * 10000n).u64(n.number);
	}
}

// Answers the questions of the bridge.
// Files can have names that Windows does not allow. Such characters are shown as others from a range that is
// free for this, the same ones that Windows takes for the files of its Linux subsystem. What is in that range
// already gets a mark before it, so that it is not taken for one of these. In a name that means a device, like
// "nul.txt", the third letter is one of them.
const hidden = c => String.fromCharCode(0xf000 + c.charCodeAt(0)), DEVICE = /^(?:(?:con|prn|aux|nul)(?= *(?:\.|$))|(?:com|lpt)(?=[0-9\u00b9\u00b2\u00b3] *(?:\.|$)))/i;
const shown = name => name.replace(/[\uf020-\uf07f]/g, '\uf07f$&').replace(/[<>:"|?*\\]|[. ]$/g, hidden).replace(DEVICE, s => s.slice(0, 2) + hidden(s[2]));
const real = name => name.replace(/\uf07f([\uf020-\uf07f])|[\uf020-\uf07e]/g, (c, own) => own || String.fromCharCode(c.charCodeAt(0) - 0xf000));

class Partner {
	constructor(volume, child, log) {
		this.volume = volume;
		this.child = child;
		this.log = log;
		this.ctl = new AbortController();
		this.mounted = new Promise((resolve, reject) => { this.told = { resolve, reject }; });
		this.mounted.catch(() => {});
		let kept = Buffer.alloc(0), more = [], size = 0, need = 4;
		child.stdin.on('error', () => {});
		child.stdout.on('data', data => {
			more.push(data);
			if((size += data.length) < need) return; // the rest of something long
			kept = Buffer.concat([kept, ...more]);
			more = [];
			while(kept.length >= 4) {
				const length = kept.readUInt32LE(0);
				if(length < 5 || length > MAX_QUESTION) return child.kill();
				need = 4 + length;
				if(kept.length < need) break;
				need = 4;
				this._question(kept.readUInt32LE(4), kept[8], kept.subarray(9, 4 + length));
				kept = kept.subarray(4 + length);
			}
			size = kept.length;
		});
	}
	stop() { this.ctl.abort(); }

	_answer(number, status, parts) {
		const size = parts.reduce((n, p) => n + p.length, 0), head = Buffer.allocUnsafe(9);
		head.writeUInt32LE(5 + size, 0);
		head.writeUInt32LE(number, 4);
		head[8] = status;
		if(!this.child.stdin.writable) return;
		this.child.stdin.cork();
		this.child.stdin.write(head);
		for(const p of parts) this.child.stdin.write(p);
		this.child.stdin.uncork();
	}
	// Tells windows that show the topmost folder about what is new in it. changes: [{ added, name }]
	notice(changes) {
		const out = new Writer().u32(changes.length);
		for(const c of changes) out.byte(c.added ? 1 : 0).text(c.name);
		this._answer(0, STATUS.ok, out.parts);
	}

	async _question(number, kind, data) {
		let status = STATUS.ok, parts = [];
		try {
			[status, parts] = await this._work(kind, data);
		} catch(e) {
			if(e.name !== 'AbortError' && !isNo(e)) this.log(`Drive: ${e.message}`);
			const no = Object.keys(NO).find(k => NO[k] === e.code);
			status = STATUS[no] || STATUS.error;
		}
		this._answer(number, status, parts);
	}
	async _work(kind, data) {
		const { volume } = this, opts = { signal: this.ctl.signal, anyCase: true };
		if(kind === KIND.mounted) {
			this.told.resolve(data.toString('utf8', 4));
			return [STATUS.ok, []];
		}
		if(kind === KIND.failed) {
			this.told.reject(Object.assign(new DriveError('Windows could not open the drive'), { status: data.readUInt32LE(0) }));
			return [STATUS.ok, []];
		}
		if(kind === KIND.totals) {
			const { bytes } = await volume.totals(), free = volume.writable && volume.writable() ? FREE : 0;
			return [STATUS.ok, new Writer().u64(bytes + free).u64(free).parts];
		}
		const changes = ![KIND.find, KIND.list, KIND.read, KIND.stat].includes(kind);
		if(changes && !(volume.writable && volume.writable())) return [STATUS.readOnly, []];
		// The folder that something is to be in, and what it is to be called there
		const place = async path => {
			const names = path.split('\\').filter(Boolean), name = real(names.pop() || '');
			let folder = await volume.root();
			for(const n of names) folder = folder && folder.folder ? await volume.find(folder, real(n), opts) : null;
			return [folder && folder.folder ? folder : null, name];
		};
		if(kind === KIND.create) {
			const [folder, name] = await place(data.toString('utf8', 5));
			return folder ? [STATUS.ok, new Writer().node(await volume.create(folder, name, Object.assign({ folder: data[0] === 1, writer: true }, opts))).parts] : [STATUS.notAFolder, []];
		}
		if(kind === KIND.find) {
			let node = await volume.root();
			const names = data.toString('utf8', 4).split('\\').filter(Boolean);
			for(let i = 0; i < names.length; i++) {
				node = node.folder ? await volume.find(node, real(names[i]), opts) : null;
				// Windows tells apart whether the last name is missing, or a folder before it.
				if(!node) return [i === names.length - 1 ? STATUS.notFound : STATUS.notAFolder, []];
			}
			return [STATUS.ok, new Writer().node(node).parts];
		}
		const id = data.subarray(1, 1 + data[0]), rest = data.subarray(1 + data[0]), node = await volume.byId(Buffer.from(id));
		if(!node) return [STATUS.gone, []];
		if(kind === KIND.read) {
			// Since it was opened, it may have become shorter in a newer list.
			const from = Number(rest.readBigUInt64LE(0)), length = Math.min(rest.readUInt32LE(8), node.size - from);
			return [STATUS.ok, length > 0 ? [await volume.read(node, from, length, opts)] : []];
		}
		if(kind === KIND.list) {
			const { entries, end, version } = await volume.list(node, Number(rest.readBigUInt64LE(0)), rest.readUInt32LE(8), Object.assign({ version: rest.readBigUInt64LE(12) }, opts));
			const out = new Writer().u64(version).byte(end ? 1 : 0).u32(entries.length);
			for(const e of entries) out.text(shown(e.name)).u64(e.next).node(e.node);
			return [STATUS.ok, [Buffer.concat(out.parts)]];
		}
		const answer = n => [STATUS.ok, new Writer().node(n).parts];
		if(kind === KIND.stat) return answer(node);
		if(kind === KIND.write) {
			// Flags: 1: at the end, 2: only what is there already, not beyond its end
			let offset = Number(rest.readBigUInt64LE(1)), what = rest.subarray(9);
			if(rest[0] & 1) offset = null;
			else if(rest[0] & 2) what = what.subarray(0, Math.max(0, node.size - offset));
			return answer(await volume.write(node, offset, what, opts));
		}
		if(kind === KIND.resize) return answer(await volume.resize(node, Number(rest.readBigUInt64LE(0)), opts));
		if(kind === KIND.time) return answer(await volume.setTime(node, Number(rest.readBigUInt64LE(0)) / 10000 - 11644473600000, opts));
		if(kind === KIND.canRemove) return [STATUS.ok, void await volume.canRemove(node, opts) || []];
		if(kind === KIND.open) return [STATUS.ok, void await volume.beginWriting(node, opts) || []];
		if(kind === KIND.sync) return [STATUS.ok, void await volume.sync(node) || []];
		// 1: it is deleted, 2: it was open for writing
		if(kind === KIND.close) return [STATUS.ok, void await (rest[0] & 1 ? volume.removeNode(node, opts) : volume.endWriting(node)) || []];
		if(kind === KIND.rename) {
			const [folder, name] = await place(rest.toString('utf8', 5));
			if(!folder) return [STATUS.notAFolder, []];
			await volume.rename(node, folder, name, Object.assign({ replace: rest[0] === 1 }, opts));
			return [STATUS.ok, []];
		}
		throw new Error(`The bridge asked something unknown (${kind})`);
	}
}

// opts: at: "X:", or a free letter if there is none. log(text). built: see bridge
// Resolves to { at, notice(changes), closed, close() }. closed resolves when the drive has gone, however that came.
async function mount(volume, opts) {
	const winfsp = await findWinFsp();
	if(!winfsp) throw new DriveError('WinFsp is needed for a drive on Windows. It is free: https://winfsp.dev/rel/', 'DMID_WINFSP');
	const program = await bridge(winfsp, opts.built);
	// Another program can have a drive open under the same name: \\dmid\DMID, \\dmid\DMID 2 and so on.
	// WinFsp has no status of its own for that, so the next one is tried whatever Windows has against it.
	let first = null;
	for(let n = 1; n <= 5; n++) try { return await start(volume, opts, winfsp, program, n); } catch(e) {
		if(!e.status) throw e;
		opts.log(`Drive: Windows refused it with the status ${e.status.toString(16)}`);
		first = first || e;
	}
	throw first;
}
async function start(volume, opts, winfsp, program, n) {
	const child = spawn(program, [opts.at || '*', volume.name, `\\dmid\\${volume.name.replace(/[^A-Za-z0-9 _-]/g, '_')}${n > 1 ? ' ' + n : ''}`], { windowsHide: true, env: Object.assign({}, process.env, { DMID_WINFSP: winfsp }) });
	const partner = new Partner(volume, child, opts.log);
	child.stderr.on('data', d => opts.log(`Drive: ${String(d).trim()}`));
	const closed = new Promise(resolve => {
		child.on('error', e => { partner.told.reject(new DriveError(`The drive could not be started: ${e.message}`)); resolve(); });
		child.on('exit', code => { partner.stop(); partner.told.reject(new DriveError(`The drive ended (${code})`)); resolve(); });
	});
	let at;
	try { at = await partner.mounted; } catch(e) {
		child.stdin.end();
		// STATUS_OBJECT_NAME_COLLISION and STATUS_ACCESS_DENIED: the letter is taken
		if(opts.at && e.status) e.message = `${opts.at} cannot be used for the drive. Is something else there already?`;
		throw e;
	}
	return {
		at, closed, notice: changes => partner.notice(changes),
		async close() {
			child.stdin.end(); // it takes the drive away then, and ends
			const timer = setTimeout(() => child.kill(), 10000);
			await closed;
			clearTimeout(timer);
		}
	};
}

module.exports = { mount, findWinFsp, compile, shown, real, Partner, STATUS, KIND };
