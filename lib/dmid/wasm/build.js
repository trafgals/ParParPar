"use strict";

// Compiles fast.c and writes code.js. Needed only after a change to fast.c: the result
// is part of the repository, so that nobody else has to have a compiler.
// Run: node lib/dmid/wasm/build.js   (needs clang and lld, version 15 or later)

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const source = path.join(__dirname, 'fast.c');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-wasm-'));
const compile = (name, ...more) => {
	const out = path.join(dir, name);
	execFileSync(process.env.CLANG || 'clang', ['--target=wasm32', '-O3', '-nostdlib', '-ffreestanding', '-Wall', '-Wextra', '-Werror', ...more,
		'-Wl,--no-entry', '-Wl,--strip-all', '-Wl,-z,stack-size=1024', '-o', out, source], { stdio: 'inherit' });
	return fs.readFileSync(out);
};
try {
	// mcpu: only what the oldest versions know
	const wide = compile('wide.wasm', '-mcpu=mvp', '-msimd128'), plain = compile('plain.wasm', '-mcpu=mvp');
	const sum = crypto.createHash('sha256').update(fs.readFileSync(source, 'utf8').replace(/\r/g, '')).digest('hex');
	fs.writeFileSync(path.join(__dirname, 'code.js'), `"use strict";

// Made from fast.c by build.js. Do not edit.
module.exports = {
	source: '${sum}', // the SHA-256 of fast.c
	wide: '${wide.toString('base64')}',
	plain: '${plain.toString('base64')}'
};
`);
	console.log(`wide: ${wide.length} bytes, plain: ${plain.length} bytes`);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
