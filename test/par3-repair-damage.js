#!/usr/bin/env node
"use strict";

// Creates archives, damages them, and expects `par3 repair` to give back the
// input and `par3 verify` to say what is lost.
//
// - The last block of a file is shorter than the others, unless the file is a
//   whole number of blocks. The recovery data is made as if zeros came behind
//   it. `repair` used to read a whole block there, and so took in the packet
//   that follows in the archive: all blocks that it rebuilt were wrong, and it
//   said that the repair was complete. Found through cubic review 6517200029
//   (comment 5062917006), which asked for a repair of damaged blocks in
//   par3-cpu-method.js.
// - Damaged recovery blocks counted as blocks to rebuild, so `repair` ended
//   with an error although enough of them were left, or nothing was lost.
// - `verify` said that everything was fine whatever was damaged.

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
	return res;
}

function succeed(res, what) {
	assert.strictEqual(res.status, 0, what + ' ended with exit code ' + res.status + '\n' + res.stderr);
}

// Damages the DATA packets of these blocks, and these recovery blocks
function damage(file, blocks, recovery) {
	var archive = fs.readFileSync(file), hit = 0, nextRecovery = 0;
	for(var at = 0; at + 48 <= archive.length;) {
		var length = Number(archive.readBigUInt64LE(at + 24));
		var type = archive.toString('latin1', at + 40, at + 47);
		if(type === 'PAR DAT' && blocks.indexOf(Number(archive.readBigUInt64LE(at + 48))) >= 0
		|| type === 'PAR REC' && recovery.indexOf(nextRecovery++) >= 0) {
			archive[at + length - 1] ^= 0x55;
			hit++;
		}
		at += length;
	}
	assert.strictEqual(hit, blocks.length + recovery.length, 'the archive does not have all of these blocks');
	fs.writeFileSync(file, archive);
}

// opts: recovery (how many), lost, lostRecovery, env, module, impossible
function check(what, sizes, opts) {
	var lost = opts.lost || [], lostRecovery = opts.lostRecovery || [];
	var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'par3-repair-damage-'));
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
		succeed(run(['create', '--block-size', String(BLOCK), '--recovery-slices', String(opts.recovery), '-o', path.join(dir, 'a')].concat(files)), 'create');
		damage(archive, lost, lostRecovery);

		var verify = run(['verify', '--json', archive]);
		assert.strictEqual(verify.status, lost.length || lostRecovery.length ? 1 : 0, what + ': verify ended with exit code ' + verify.status);
		var result = JSON.parse(verify.stdout.slice(verify.stdout.lastIndexOf('\n{')));
		assert.deepStrictEqual([result.archiveOk, result.canRepair, result.inputBlocks, result.missingInputBlocks, result.missingRecoveryBlocks],
			[!lost.length && !lostRecovery.length, !opts.impossible, expected.length / BLOCK, lost.length, lostRecovery.length], what + ': verify is wrong about it');

		// A folder that is not there yet
		var out = path.join(dir, 'repaired', 'here');
		if(opts.module) fs.writeFileSync(path.join(dir, 'preload.js'), opts.module);
		var repair = run(['repair', archive, '--output-dir', out], opts.env, opts.module && path.join(dir, 'preload.js'));
		if(opts.impossible) {
			assert.strictEqual(repair.status, 1, what + ': repair ended with exit code ' + repair.status);
			assert(/too many missing blocks/.test(repair.stderr), what + ': ' + repair.stderr);
			assert.deepStrictEqual(fs.readdirSync(out), [], what + ': something was written');
			return console.log('PASS: ' + what);
		}
		succeed(repair, what + ': repair');

		var whole = fs.readFileSync(path.join(out, 'block_0.dat'));
		assert.strictEqual(whole.length, expected.length, what + ': wrong length');
		for(var i = 0; i * BLOCK < whole.length; i++) {
			var block = expected.slice(i * BLOCK, (i + 1) * BLOCK);
			assert(whole.slice(i * BLOCK, (i + 1) * BLOCK).equals(block), what + ': block ' + i + ' is wrong');
			if(i && lost.indexOf(i) >= 0)
				assert(fs.readFileSync(path.join(out, 'block_' + i + '.dat')).equals(block), what + ': block_' + i + '.dat is wrong');
		}
		console.log('PASS: ' + what);
	} finally {
		fs.rmSync(dir, {recursive: true, force: true});
	}
}

check('whole blocks only', [74 * BLOCK], {recovery: 8, lost: [5, 30]});
check('short last block, nothing lost', [300000], {recovery: 8});
check('short last block, others lost', [300000], {recovery: 8, lost: [0, 5, 30]});
check('short last block, lost itself', [300000], {recovery: 8, lost: [73]});
check('as many lost as there are recovery blocks', [300001], {recovery: 8, lost: [1, 2, 3, 4, 5, 6, 7, 73]});
check('several files, each with a short block', [5000, 9000, 4096, 10], {recovery: 4, lost: [1, 3, 6]});
check('a single short block', [100], {recovery: 1, lost: [0]});
check('coefficients from JavaScript', [300000], {recovery: 8, lost: [5, 30], env: {PAR3_REPAIR_NATIVE_MATRIX: '0'}});
check('one known block after another', [300000], {recovery: 8, lost: [5, 30], env: {PAR3_REPAIR_COUPLED_RHS: '0'}});
check('reads that come back in pieces', [300000], {recovery: 8, lost: [5, 30], module: READS_IN_PIECES});

check('the first recovery block is lost too', [300000], {recovery: 8, lost: [5], lostRecovery: [0]});
check('gaps between the recovery blocks', [300000], {recovery: 8, lost: [5, 30, 73], lostRecovery: [0, 2, 3, 6]});
check('just enough recovery blocks are left', [300000], {recovery: 8, lost: [0, 1, 2, 3, 73], lostRecovery: [1, 4, 5]});
check('gaps, coefficients from JavaScript', [300000], {recovery: 8, lost: [5, 30], lostRecovery: [0, 2], env: {PAR3_REPAIR_NATIVE_MATRIX: '0'}});
check('gaps, one known block after another', [300000], {recovery: 8, lost: [5, 30], lostRecovery: [0, 2], env: {PAR3_REPAIR_COUPLED_RHS: '0'}});
check('only recovery blocks are lost', [300000], {recovery: 8, lostRecovery: [0, 1, 2, 3, 4, 5, 6, 7]});
check('one recovery block too few is left', [300000], {recovery: 8, lost: [1, 2, 3, 4, 5, 6, 7], lostRecovery: [0, 1], impossible: true});

// An archive of another program that does not hold the input
var other = run(['verify', path.join(__dirname, 'fixtures', 'par3-golden-par3cmdline.par3')]);
assert.strictEqual(other.status, 1);
assert(/does not hold the input/.test(other.stderr), other.stderr);
console.log('PASS: an archive without the input');
