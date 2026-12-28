"use strict";

// Gets what the drive needs on Windows into tools/winfsp/: the installer of WinFsp, unmodified, and the small
// program between WinFsp and the app, made from lib/dmid/drive/windows/bridge.cs. That takes a Windows computer.
// Run: node desktop/scripts/winfsp.js

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSION = '2.2', BUILD = '2.2.26323';
const URL = `https://github.com/winfsp/winfsp/releases/download/v${VERSION}/winfsp-${BUILD}.msi`;
const SHA256 = '36ce01f9eedbbe6842b7fb4bedc79d7d4f71983e8aceb6877b46a07b331c7e19';
const DRIVE = path.join(__dirname, '..', '..', 'lib', 'dmid', 'drive'), SOURCE = path.join(DRIVE, 'windows', 'bridge.cs');
// Whatever changes something in that folder when it changes itself
const PARTS = [SOURCE, path.join(DRIVE, 'windows.js'), path.join(__dirname, 'gpl-3.0.txt'), __filename];
const FILES = ['winfsp.msi', 'dmid-drive.exe', 'COPYING.txt', 'README.txt', '.from'];
const NOTICE = `WinFsp - Windows File System Proxy, Copyright (C) Bill Zissimopoulos
https://github.com/winfsp/winfsp

winfsp.msi is the installer of WinFsp ${BUILD}, as its project has released it. Its licence is the GNU
General Public License, version 3 (see COPYING.txt), with a special exception for free software.

dmid-drive.exe is a part of DMID. It connects WinFsp with the app, and is free of copyright.
`;

const sum = data => crypto.createHash('sha256').update(data).digest('hex');
const stamp = (read = file => fs.readFileSync(file, 'utf8')) => [SHA256, ...PARTS.map(file => sum(read(file).replace(/\r\n/g, '\n')))].join('\n');
const complete = dir => FILES.every(f => fs.existsSync(path.join(dir, f))) && fs.readFileSync(path.join(dir, '.from'), 'utf8') === stamp();

async function get(dir) {
	if(complete(dir)) return console.log('WinFsp: already there');
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	const installer = path.join(dir, 'winfsp.msi'), inside = fs.mkdtempSync(path.join(os.tmpdir(), 'winfsp-'));
	try {
		execFileSync('curl', ['-fsSL', '--retry', '5', '--retry-all-errors', '-o', installer, URL], { stdio: 'inherit' });
		const is = sum(fs.readFileSync(installer));
		if(is !== SHA256) throw new Error(`${URL} is not what it was: its checksum is ${is}`);
		// Only takes the files out of it, without installing anything.
		execFileSync('msiexec', ['/a', installer, '/qn', `TARGETDIR=${inside}`]);
		const library = fs.readdirSync(inside, { recursive: true }).map(String).find(f => path.basename(f) === 'winfsp-msil.dll');
		if(!library) throw new Error('There is no winfsp-msil.dll in the installer');
		await require('../../lib/dmid/drive/windows').compile(path.join(inside, library), path.join(dir, 'dmid-drive.exe'));
	} finally { fs.rmSync(inside, { recursive: true, force: true }); }
	fs.copyFileSync(path.join(__dirname, 'gpl-3.0.txt'), path.join(dir, 'COPYING.txt'));
	fs.writeFileSync(path.join(dir, 'README.txt'), NOTICE);
	fs.writeFileSync(path.join(dir, '.from'), stamp());
	console.log(`WinFsp ${BUILD}, and the program for the drive`);
}

if(require.main === module) {
	if(process.platform !== 'win32') console.log('Nothing to fetch for the drive: only Windows needs something.');
	else get(path.join(__dirname, '..', 'tools', 'winfsp')).catch(e => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { FILES, PARTS, complete, stamp };
