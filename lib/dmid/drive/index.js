"use strict";

// Drives: libraries as folders and files that every program can read. See volume.js for how the parts
// fit together.

const { LibrariesVolume } = require('./libraries');
const { Intake } = require('./intake');
const { DriveError, MemoryVolume } = require('./volume');

// Shows a volume as a drive.
//   opts.at:    where: a drive letter ("X:") on Windows, an empty folder elsewhere. If missing, a free
//               letter, or a folder with the name of the volume in the home folder
//   opts.log(text)
//   opts.built: on Windows, the bridge if it was compiled before, see windows.js
// Resolves to { at, notice(changes), closed, close() }. closed resolves when the drive has gone, however that came.
function mount(volume, opts) {
	const { mount } = process.platform === 'win32' ? require('./windows') : require('./posix');
	return mount(volume, Object.assign({ log() {} }, opts));
}

// What is missing for a drive on this computer: '', 'winfsp' (see windows.js), or on Linux
// 'administrator' or 'nfs' (the program mount.nfs)
async function missing() {
	if(process.platform === 'win32') return await require('./windows').findWinFsp() ? '' : 'winfsp';
	if(process.platform !== 'darwin' && process.getuid() !== 0) return 'administrator';
	return require('./posix').canMount() ? '' : 'nfs';
}

module.exports = { mount, missing, Intake, LibrariesVolume, MemoryVolume, DriveError };
