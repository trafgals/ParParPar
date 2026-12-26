"use strict";

// Puts the app for Samsung TVs together: dmid-tv.wgt, which is a zip archive.
// Run: node tv/build.js [folder]
//
// A TV only takes it with a signature that its owner has to make. See README.md.

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const zlib = require('zlib');

const links = require('../lib/dmid/link');

const SHARED = path.join(__dirname, '..', 'lib', 'dmid', 'page');
// The scripts of the page, in this order, because they share one global scope.
const own = f => path.join(__dirname, 'page', f);
const SCRIPTS = [path.join(SHARED, 'common.js'), own('service.js'), own('seen.js'), ...['backdrop.js', 'languages.js', 'series.js'].map(f => path.join(SHARED, f)),
	...['qr.js', 'remote.js', 'subtitles.js', 'video.js', 'folders.js', 'player.js', 'main.js'].map(own)];

// One script with everything in it that `entry` requires, as text. What comes with
// Node.js is left out, except for what the old version on the TV lacks: `instead` says
// which file to take for it.
function bundle(entry, instead) {
	const parts = new Map(); // file -> its number and text
	const add = file => {
		if(parts.has(file)) return parts.get(file).n;
		const part = { n: parts.size, text: '' };
		parts.set(file, part);
		part.text = fs.readFileSync(file, 'utf8').replace(/\brequire\('([^']+)'\)/g, (all, name) => {
			if(instead[name]) return `require(${add(instead[name])})`;
			return /^\.\.?\//.test(name) ? `require(${add(require.resolve(path.resolve(path.dirname(file), name)))})` : all;
		});
		return part.n;
	};
	add(entry);
	return `"use strict";
const own = [${[...parts.values()].map(p => `\n(module, exports, require) => {\n${p.text}\n}`).join(',')}
];
const made = [];
const load = name => {
	if(typeof name !== 'number') return require(name);
	if(!made[name]) {
		made[name] = { exports: {} };
		own[name](made[name], made[name].exports, load);
	}
	return made[name].exports;
};
module.exports = load(0);
`;
}

// files: Map name -> content. Returns the archive. The same files always give the same one.
function zip(files) {
	const all = [], index = [];
	let at = 0;
	for(const [name, content] of files) {
		const data = Buffer.from(content), packed = zlib.deflateRawSync(data, { level: 9 }), title = Buffer.from(name), head = Buffer.alloc(30), entry = Buffer.alloc(46);
		head.writeUInt32LE(0x04034b50, 0);
		head.writeUInt16LE(20, 4);         // which version of zip it takes
		head.writeUInt16LE(0x800, 6);      // names are UTF-8
		head.writeUInt16LE(8, 8);          // deflate
		head.writeUInt16LE(0x21, 12);      // 1 January 1980
		head.writeUInt32LE(zlib.crc32(data), 14);
		head.writeUInt32LE(packed.length, 18);
		head.writeUInt32LE(data.length, 22);
		head.writeUInt16LE(title.length, 26);
		entry.writeUInt32LE(0x02014b50, 0);
		entry.writeUInt16LE(20, 4);
		head.copy(entry, 6, 4, 30);        // the same again
		entry.writeUInt32LE(at, 42);
		all.push(head, title, packed);
		index.push(entry, title);
		at += head.length + title.length + packed.length;
	}
	const list = Buffer.concat(index), end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.size, 8);
	end.writeUInt16LE(files.size, 10);
	end.writeUInt32LE(list.length, 12);
	end.writeUInt32LE(at, 16);
	return Buffer.concat([...all, list, end]);
}

// All that is in the app: Map name -> content
function parts() {
	const read = (...where) => fs.readFileSync(path.join(__dirname, ...where)), name = file => path.basename(file);
	const scripts = SCRIPTS.map(f => `<script src="${name(f)}"></script>`).join('\n');
	const updates = (process.env.DMID_UPDATES || '').trim(), files = new Map([
		['config.xml', read('config.xml')],
		['icon.png', read('icon.png')],
		['index.html', read('page', 'index.html').toString().replace('<!--MARK-->', () => fs.readFileSync(path.join(SHARED, 'mark.svg'), 'utf8').trim()).replace('<!--SCRIPTS-->', () => scripts)],
		['style.css', read('page', 'style.css')]
	]);
	for(const f of SCRIPTS) files.set(name(f), fs.readFileSync(f));
	const service = name => path.join(__dirname, 'service', name);
	files.set('service/main.js', bundle(service('main.js'), { 'timers/promises': service('sleep.js') }));
	files.set('service/phone.html', fs.readFileSync(service('phone.html')));
	// Whom to trust. The TV's own list is of 2019, and never gets a new one.
	files.set('service/roots.pem', tls.rootCertificates.join('\n') + '\n');
	// The link of the library with new versions. Whoever has it could look into it, so it is not in this repository.
	if(updates) {
		// Otherwise nobody would ever hear of a new version, and not know why. The link itself must not be in any log.
		try { links.parseLibrary(updates); } catch(e) { throw new Error('DMID_UPDATES is not the link of a library'); }
		files.set('service/updates.txt', updates + '\n');
	}
	return files;
}

if(require.main === module) {
	const dir = path.resolve(process.argv[2] || path.join(__dirname, 'dist')), file = path.join(dir, 'dmid-tv.wgt'), files = parts(), made = zip(files);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(file, made);
	console.log(`${file}: ${files.size} files, ${Math.round(made.length / 1000)} kB`);
}

module.exports = { bundle, zip, parts };
