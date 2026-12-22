#!/usr/bin/env node
"use strict";

// Regression test: a script that calls par3.create() must exit by itself.
//
// lib/par3gen.js keeps a pool of hash workers. They must not hold the event
// loop open while idle (the process used to hang after create() finished), but
// they must hold it open while busy: otherwise Node can exit with code 0 in the
// middle of a create, without calling the callback and with a truncated
// archive. Exit code and exit time alone cannot tell those apart, so every case
// also checks the callback and the archive.

var assert = require('assert');
var childProcess = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var os = require('os');
var path = require('path');

var PAR3GEN_PATH = path.join(__dirname, '..', 'lib', 'par3gen.js');
var par3 = require(PAR3GEN_PATH);

var BLOCK_SIZE = 4096;
var INPUT_SIZE = 300000;
var INPUT_BLOCKS = Math.ceil(INPUT_SIZE / BLOCK_SIZE);
// A create this small takes well under a second; the rest is slack for slow CI.
var EXIT_TIMEOUT_MS = 30000;

// argv: [execPath, par3gen path, input file, output base]
var CREATE_SCRIPT = [
	"var par3 = require(process.argv[1]);",
	"par3.create([process.argv[2]], process.argv[3], {",
	"	recoverySlices: { unit: 'ratio', value: 0.08 },",
	"	blockSize: " + BLOCK_SIZE,
	"}, function(err) {",
	"	console.log(err ? 'failed: ' + err.message : 'created');",
	"});"
].join('\n');

// Delays every hash job on an unref'd timer. During the delay only the ref on
// the busy worker keeps the process alive, so a missing ref() fails every time
// instead of depending on how fast the workers answer.
var SLOW_HASH_PRELUDE = [
	"var Worker = require('worker_threads').Worker;",
	"var post = Worker.prototype.postMessage;",
	"var hashJobs = 0;",
	"Worker.prototype.postMessage = function(msg, transfer) {",
	"	var self = this;",
	"	if(!msg || !msg.blockData) return post.call(self, msg, transfer);",
	"	hashJobs++;",
	"	setTimeout(function() { post.call(self, msg, transfer); }, 20).unref();",
	"};",
	"process.on('exit', function() { console.log('hash jobs: ' + hashJobs); });",
	""
].join('\n');

function runChild(script, inputFile, outputBase) {
	var env = Object.assign({}, process.env);
	delete env.PAR3_GF64_PARALLEL_HASH; // '0' would switch the workers off
	var res = childProcess.spawnSync(process.execPath, ['-e', script, PAR3GEN_PATH, inputFile, outputBase], {
		env: env,
		encoding: 'utf8',
		timeout: EXIT_TIMEOUT_MS,
		killSignal: 'SIGKILL'
	});
	var output = '\nstdout: ' + res.stdout + '\nstderr: ' + res.stderr;
	assert(!(res.error && res.error.code === 'ETIMEDOUT'),
		'process did not exit within ' + EXIT_TIMEOUT_MS + ' ms' + output);
	assert.ifError(res.error);
	assert.strictEqual(res.status, 0, 'exit code ' + res.status + ', signal ' + res.signal + output);
	var lines = res.stdout.trim().split(/\r?\n/);
	assert.strictEqual(lines[0], 'created', 'process exited before create() called back' + output);
	return lines;
}

function assertVerifies(outputBase, cb) {
	// verify() only warns about a bad packet checksum, so collect the warnings.
	var warnings = [];
	var origWarn = console.warn;
	console.warn = function(msg) { warnings.push(String(msg)); };
	par3.verify(outputBase + '.par3', function(err, result) {
		console.warn = origWarn;
		assert.ifError(err);
		assert.deepStrictEqual(warnings, []);
		assert.strictEqual(result.archiveOk, true, 'archive is incomplete: ' + JSON.stringify(result));
		assert.strictEqual(result.missingBlocks, 0);
		assert.strictEqual(result.inputBlocks, INPUT_BLOCKS);
		cb();
	});
}

var tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'par3-create-exit-'));
process.on('exit', function() {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

var inputFile = path.join(tmpDir, 'input.bin');
fs.writeFileSync(inputFile, crypto.randomBytes(INPUT_SIZE));

console.log('--- Test: a process that calls par3.create() exits by itself ---');

var plainBase = path.join(tmpDir, 'plain');
runChild(CREATE_SCRIPT, inputFile, plainBase);
assertVerifies(plainBase, function() {
	console.log('PASS: idle hash workers do not keep the process alive');

	var slowBase = path.join(tmpDir, 'slow');
	var lines = runChild(SLOW_HASH_PRELUDE + CREATE_SCRIPT, inputFile, slowBase);
	assert.strictEqual(lines[1], 'hash jobs: ' + INPUT_BLOCKS,
		'the hash workers were not used, so this case proves nothing');
	assertVerifies(slowBase, function() {
		console.log('PASS: pending hash jobs keep the process alive until create() is done');
	});
});
