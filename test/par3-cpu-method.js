#!/usr/bin/env node
"use strict";

// PAR3 has to choose a method that this processor can run, and the same one at
// every start.
//
// It used to choose the AVX2 kernels on every processor with AVX and FMA. They
// need the 256-bit VPCLMULQDQ, which Intel's processors only have since Ice Lake
// (and Comet Lake, although newer, does not) and AMD's since Zen 3: `par3 create`
// died with an illegal instruction on the others. Whether AVX-512 was found
// depended on what was left in a register, so it could change from one start to
// the next.
//
// What is chosen for other processors than this one is tested in
// gf64/test/test_cpu_detect.c.

var assert = require('assert');
var childProcess = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var os = require('os');
var path = require('path');
var corruptArchiveDataPackets = require('./e2e/helpers').corruptArchiveDataPackets;

var ROOT = path.join(__dirname, '..');
var ADDON = path.join(ROOT, 'build', 'Release', 'parpar_gf64.node');
var PAR3 = path.join(ROOT, 'bin', 'par3.js');
var STARTS = 12;

if(process.arch !== 'x64' || typeof require(ADDON).gf64_info !== 'function') {
	console.log('SKIP: no native PAR3 kernels on ' + process.arch);
	process.exit(0);
}

// Without what a caller may have set to force a method
var env = Object.assign({}, process.env);
Object.keys(env).forEach(function(name) {
	if(/^PAR3_/.test(name)) delete env[name];
});

function run(args) {
	var res = childProcess.spawnSync(process.execPath, args, {env: env, encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL'});
	assert.ifError(res.error);
	assert.strictEqual(res.status, 0, args.slice(0, 2).join(' ') + ' ended with exit code ' + res.status +
		', signal ' + res.signal + '\nstdout: ' + res.stdout + '\nstderr: ' + res.stderr);
	return res.stdout;
}

// 1. The same method at every start
var found = {};
for(var i = 0; i < STARTS; i++) {
	found[run(['-p', 'require(process.argv[1]).gf64_info(0).name', ADDON]).trim()] = true;
}
var methods = Object.keys(found);
assert.strictEqual(methods.length, 1, STARTS + ' starts found different methods: ' + methods.join(', '));
console.log('PASS: ' + methods[0] + ' at each of ' + STARTS + ' starts');

// 2. One that the processor can run, going by what Linux says about it
if(fs.existsSync('/proc/cpuinfo')) {
	var flags = {};
	(/^flags\s*:(.*)$/m.exec(fs.readFileSync('/proc/cpuinfo', 'utf8')) || ['', ''])[1].trim().split(/\s+/).forEach(function(flag) {
		flags[flag] = true;
	});
	var needs = {AVX512: ['avx512f', 'vpclmulqdq'], AVX2: ['avx2', 'vpclmulqdq'], SSSE3: ['ssse3', 'pclmulqdq'], SCALAR: []}[methods[0]];
	assert(needs, 'unknown method ' + methods[0]);
	needs.forEach(function(flag) {
		assert(flags[flag], methods[0] + ' was chosen, but the processor has no ' + flag);
	});
	console.log('PASS: the processor has ' + (needs.join(' and ') || 'nothing that ' + methods[0] + ' needs'));
}

// 3. An archive can be made, checked and repaired without a crash
var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'par3-cpu-method-'));
try {
	var input = crypto.randomBytes(300000);
	var file = path.join(dir, 'in.bin');
	fs.writeFileSync(file, input);
	run([PAR3, 'create', '--block-size', '4096', '--recovery-slices', '8', '-o', path.join(dir, 'a'), file]);
	run([PAR3, 'verify', path.join(dir, 'a.par3')]);
	// Only an archive that has lost something makes repair calculate anything
	// (cubic review 6517200029, comment 5062917006).
	var lost = corruptArchiveDataPackets(path.join(dir, 'a.par3'), 5);
	assert.strictEqual(lost.length, 5);
	run([PAR3, 'repair', path.join(dir, 'a.par3'), '--output-dir', dir]);
	var repaired = fs.readFileSync(path.join(dir, 'block_0.dat'));
	assert(repaired.slice(0, input.length).equals(input), 'the repaired data is not the input');
	lost.filter(function(n) { return n > 0; }).forEach(function(n) {
		var block = Buffer.alloc(4096);
		input.copy(block, 0, n * 4096);
		assert(fs.readFileSync(path.join(dir, 'block_' + n + '.dat')).equals(block), 'block ' + n + ' was rebuilt wrongly');
	});
	console.log('PASS: create, verify, and repair of ' + lost.length + ' lost blocks');
} finally {
	fs.rmSync(dir, {recursive: true, force: true});
}
