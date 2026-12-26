#!/usr/bin/env node
"use strict";

// The last block of a file is shorter than the others, unless the file is a
// whole number of blocks. The recovery data is made as if zeros came behind it.
//
// `par3 repair` used to read a whole block there, and so took in the packet
// that follows in the archive. All blocks that it rebuilt were wrong, and it
// said that the repair was complete. Found through cubic review 6517200029
// (comment 5062917006), which asked for a repair of damaged blocks in
// par3-cpu-method.js.

var assert = require('assert');
var childProcess = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var os = require('os');
var path = require('path');

var PAR3 = path.join(__dirname, '..', 'bin', 'par3.js');
var BLOCK = 4096;

// Loaded before par3.js: fs.read may return less than it was asked for
// (cubic review 6517238319, comment 5062951029).
var READS_IN_PIECES = "var fs = require('fs'), read = fs.read;\n" +
	"fs.read = function(fd, buf, offset, length, position, cb) {\n" +
	"	return read(fd, buf, offset, Math.min(length, 1000), position, cb);\n" +
	"};\n";

function run(args, env, preload) {
	var res = childProcess.spawnSync(process.execPath, (preload ? ['-r', preload] : []).concat(PAR3, args), {
		env: Object.assign({}, process.env, env), encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL'
	});
	assert.ifError(res.error);
	assert.strictEqual(res.status, 0, args[0] + ' ended with exit code ' + res.status + '\n' + res.stderr);
}

// Damages the DATA packets of these blocks
function damage(file, blocks) {
	var archive = fs.readFileSync(file), hit = 0;
	for(var at = 0; at + 48 <= archive.length;) {
		var length = Number(archive.readBigUInt64LE(at + 24));
		if(archive.toString('latin1', at + 40, at + 47) === 'PAR DAT' && blocks.indexOf(Number(archive.readBigUInt64LE(at + 48))) >= 0) {
			archive[at + length - 1] ^= 0x55;
			hit++;
		}
		at += length;
	}
	assert.strictEqual(hit, blocks.length, 'the archive does not have all of the blocks ' + blocks.join(', '));
	fs.writeFileSync(file, archive);
}

function check(what, sizes, recovery, lost, env, module) {
	var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'par3-short-blocks-'));
	try {
		var expected = [];
		var files = sizes.map(function(size, i) {
			var data = crypto.randomBytes(size), file = path.join(dir, 'in' + i);
			fs.writeFileSync(file, data);
			expected.push(data, Buffer.alloc((BLOCK - size % BLOCK) % BLOCK));
			return file;
		});
		expected = Buffer.concat(expected);
		var archive = path.join(dir, 'a.par3');
		run(['create', '--block-size', String(BLOCK), '--recovery-slices', String(recovery), '-o', path.join(dir, 'a')].concat(files));
		damage(archive, lost);
		if(module) fs.writeFileSync(path.join(dir, 'preload.js'), module);
		run(['repair', archive, '--output-dir', dir], env, module && path.join(dir, 'preload.js'));

		var whole = fs.readFileSync(path.join(dir, 'block_0.dat'));
		assert.strictEqual(whole.length, expected.length, what + ': wrong length');
		for(var i = 0; i * BLOCK < whole.length; i++) {
			var block = expected.slice(i * BLOCK, (i + 1) * BLOCK);
			assert(whole.slice(i * BLOCK, (i + 1) * BLOCK).equals(block), what + ': block ' + i + ' is wrong');
			if(i && lost.indexOf(i) >= 0)
				assert(fs.readFileSync(path.join(dir, 'block_' + i + '.dat')).equals(block), what + ': block_' + i + '.dat is wrong');
		}
		console.log('PASS: ' + what);
	} finally {
		fs.rmSync(dir, {recursive: true, force: true});
	}
}

check('whole blocks only', [74 * BLOCK], 8, [5, 30]);
check('short last block, nothing lost', [300000], 8, []);
check('short last block, others lost', [300000], 8, [0, 5, 30]);
check('short last block, lost itself', [300000], 8, [73]);
check('as many lost as there are recovery blocks', [300001], 8, [1, 2, 3, 4, 5, 6, 7, 73]);
check('several files, each with a short block', [5000, 9000, 4096, 10], 4, [1, 3, 6]);
check('a single short block', [100], 1, [0]);
check('coefficients from JavaScript', [300000], 8, [5, 30], {PAR3_REPAIR_NATIVE_MATRIX: '0'});
check('one known block after another', [300000], 8, [5, 30], {PAR3_REPAIR_COUPLED_RHS: '0'});
check('reads that come back in pieces', [300000], 8, [5, 30], {}, READS_IN_PIECES);
