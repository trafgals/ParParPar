"use strict";

// Fetches the ffmpeg that the finished app brings along, into tools/. An app
// started from the repository uses it too, else an installed one.
// Run: node desktop/scripts/tools.js [win32-x64] [darwin-arm64] [darwin-x64]
// Without a name: the one for this computer. On Linux there is nothing to fetch,
// because the app uses the ffmpeg of the system there.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const mac = (folder, ffmpeg, ffprobe) => ({
	version: '9.1',
	by: 'Martin Riedl, https://ffmpeg.martin-riedl.de/',
	archives: [['ffmpeg', ffmpeg], ['ffprobe', ffprobe]].map(([name, sha256]) => ({ url: `https://ffmpeg.martin-riedl.de/download/macos/${folder}/${name}.zip`, sha256, files: { [name]: name } }))
});
// For a newer version, take the checksums from the pages of those who built it.
const BUILDS = {
	// Not a newer one: those need an NVIDIA driver from 610 on, and the last one for a GeForce GTX 10 is 580. This one
	// takes any from 570 on. The test "the ffmpeg for Windows" looks for that.
	'win32-x64': {
		version: '8.1.1',
		by: 'Gyan Doshi, https://www.gyan.dev/ffmpeg/builds/',
		archives: [{
			url: 'https://github.com/GyanD/codexffmpeg/releases/download/8.1.1/ffmpeg-8.1.1-essentials_build.zip',
			sha256: '6f58ce889f59c311410f7d2b18895b33c03456463486f3b1ebc93d97a0f54541',
			files: { 'ffmpeg.exe': 'ffmpeg.exe', 'ffprobe.exe': 'ffprobe.exe', 'README.txt': 'libraries.txt' }
		}]
	},
	'darwin-arm64': mac('arm64/1795207104_9.1', '1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1', '6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd'),
	'darwin-x64': mac('amd64/1795212433_9.1', '35b3d82cccc2c1d644d49d15f5e57eb913a08ef68f798042c90eecec62c51f1e', '41ca7b7cba7992e33f1da3f1bf54db8ec103a4d387b1bfac3162062e8b1074ad')
};
const notice = ({ by, version }) => `This folder holds FFmpeg ${version}: https://ffmpeg.org/

DMID starts these programs to make small versions and pictures of videos. They
are programs of their own, and not part of DMID. Their licence is the GNU
General Public License, version 3: see COPYING.txt.

Built by ${by}
Source code: https://ffmpeg.org/releases/ffmpeg-${version}.tar.xz
`;

// What is in a zip archive, by the name without folders.
function unzip(zip) {
	const files = new Map(), end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
	for(let i = 0, at = zip.readUInt32LE(end + 16); i < zip.readUInt16LE(end + 10); i++) {
		const [method, packed, size, name, extra, comment, start] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 20), zip.readUInt32LE(at + 24),
			zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)];
		const from = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28), data = zip.subarray(from, from + packed);
		files.set(path.posix.basename(zip.toString('utf8', at + 46, at + 46 + name)), () => {
			const out = method === 8 ? zlib.inflateRawSync(data) : data;
			if(out.length !== size) throw new Error('The archive is damaged');
			return out;
		});
		at += 46 + name + extra + comment;
	}
	return files;
}

const stampOf = system => BUILDS[system].archives.map(a => a.sha256).join('\n');
// Whether everything is in that folder, from the archives in the list above.
function complete(system, dir) {
	const files = [...BUILDS[system].archives.flatMap(a => Object.values(a.files)), 'COPYING.txt', 'README.txt', '.from'];
	return files.every(f => fs.existsSync(path.join(dir, f))) && fs.readFileSync(path.join(dir, '.from'), 'utf8') === stampOf(system);
}

function get(system) {
	const build = BUILDS[system], dir = path.join(__dirname, '..', 'tools', system);
	if(!build) throw new Error(`There is no ffmpeg for ${system} in this list. Install ffmpeg instead.`);
	if(complete(system, dir)) return console.log(`${system}: already there`);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	for(const { url, sha256, files } of build.archives) {
		const file = path.join(dir, 'archive.zip');
		execFileSync('curl', ['-fsSL', '--retry', '5', '--retry-all-errors', '-o', file, url], { stdio: 'inherit' });
		const zip = fs.readFileSync(file), is = crypto.createHash('sha256').update(zip).digest('hex');
		fs.unlinkSync(file);
		if(is !== sha256) throw new Error(`${url} is not what it was: its checksum is ${is}`);
		const inside = unzip(zip);
		for(const [name, as] of Object.entries(files)) fs.writeFileSync(path.join(dir, as), inside.get(name)(), { mode: 0o755 });
	}
	fs.copyFileSync(path.join(__dirname, 'gpl-3.0.txt'), path.join(dir, 'COPYING.txt'));
	fs.writeFileSync(path.join(dir, 'README.txt'), notice(build));
	fs.writeFileSync(path.join(dir, '.from'), stampOf(system));
	console.log(`${system}: ffmpeg ${build.version}`);
}

if(require.main === module) try {
	const asked = process.argv.slice(2);
	if(!asked.length && process.platform === 'linux') console.log('Nothing to fetch: on Linux the app uses the ffmpeg that is installed.');
	else for(const s of asked.length ? asked : [`${process.platform}-${process.arch}`]) get(s);
} catch(e) { console.error(e.message); process.exitCode = 1; }

module.exports = { BUILDS, complete, stampOf };
