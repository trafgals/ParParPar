"use strict";

// Video players on this computer that can open an address.

const fs = require('fs');
const path = require('path');

function places(platform, env) {
	const onPath = names => (env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(d => names.map(n => path.join(d, n)));
	if(platform === 'win32') {
		const folders = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
		const at = (...parts) => folders.map(f => path.join(f, ...parts));
		return [
			{ name: 'VLC', files: at('VideoLAN', 'VLC', 'vlc.exe') },
			{ name: 'mpv', files: [...at('mpv', 'mpv.exe'), ...onPath(['mpv.exe'])] },
			{ name: 'MPC-HC', files: [...at('MPC-HC', 'mpc-hc64.exe'), ...at('K-Lite Codec Pack', 'MPC-HC64', 'mpc-hc64.exe')] },
			{ name: 'PotPlayer', files: at('DAUM', 'PotPlayer', 'PotPlayerMini64.exe') }
		];
	}
	if(platform === 'darwin') return [
		{ name: 'VLC', files: ['/Applications/VLC.app/Contents/MacOS/VLC'] },
		{ name: 'IINA', files: ['/Applications/IINA.app/Contents/MacOS/iina-cli'] },
		{ name: 'mpv', files: ['/Applications/mpv.app/Contents/MacOS/mpv', '/opt/homebrew/bin/mpv', '/usr/local/bin/mpv'] }
	];
	return [{ name: 'VLC', files: onPath(['vlc']) }, { name: 'mpv', files: onPath(['mpv']) }];
}

function canRun(file) {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch(e) { return false; }
}

// Returns [{ name, file }].
function find(platform, env) {
	return places(platform, env).map(({ name, files }) => ({ name, file: files.find(canRun) })).filter(p => p.file);
}

module.exports = { find };
