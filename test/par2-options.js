#!/usr/bin/env node
"use strict";

// Options of PAR2 creation that had no effect or a wrong one, both fixed in
// upstream ParPar: `--recovery-buffers` never reached the code that uses it
// (8c50306), and par2cmdline does not fill up volume numbers to two digits
// (8169da1).

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var ParPar = require('../lib/par2gen.js');

var ext = ParPar.par2Ext;
assert.strictEqual(ext(1, 0, 8, true), '.vol0+1.par2');
assert.strictEqual(ext(4, 4, 8, true), '.vol4+4.par2');
assert.strictEqual(ext(1, 0, 10, true), '.vol00+01.par2');
assert.strictEqual(ext(64, 36, 100, true), '.vol036+064.par2');
assert.strictEqual(ext(1, 0, 0, true), '.vol0+1.par2');
assert.strictEqual(ext(1, 0, 8, false), '.vol00-01.par2', 'the names of ParPar itself keep two digits');
assert.strictEqual(ext(0, 0, 8, true), '.par2');
console.log('PASS: names of volumes');

var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'par2-options-'));
fs.writeFileSync(path.join(dir, 'in'), Buffer.alloc(300000, 'ParPar'));

// Creates recovery data and gives back how many buffers it used, and the files
function create(name, options, cb) {
	ParPar.fileInfo([path.join(dir, 'in')], false, false, 1, function(err, info) {
		assert.ifError(err);
		var par = new ParPar.PAR2Gen(info, 4096, Object.assign({
			outputBase: path.join(dir, name), recoverySlices: 40, creator: 'test'
		}, options));
		par.run(function() {}, function(err) {
			assert.ifError(err);
			cb((par._chunker || par.par2).recData.length, fs.readdirSync(dir).filter(function(file) {
				return file.indexOf(name + '.') === 0;
			}).sort().map(function(file) {
				return fs.readFileSync(path.join(dir, file)).toString('base64');
			}));
		});
	});
}

create('default', {}, function(buffers, expected) {
	assert.strictEqual(buffers, 12, 'one and a half times the 8 slices that are hashed at once');
	assert(expected.length > 0);
	create('few', {recDataSize: 3}, function(buffers, files) {
		assert.strictEqual(buffers, 3, '--recovery-buffers has no effect');
		assert.deepStrictEqual(files, expected, 'the recovery data depends on the number of buffers');
		create('many', {recDataSize: 30}, function(buffers, files) {
			assert.strictEqual(buffers, 30, '--recovery-buffers has no effect');
			assert.deepStrictEqual(files, expected, 'the recovery data depends on the number of buffers');
			fs.rmSync(dir, {recursive: true});
			console.log('PASS: --recovery-buffers');
		});
	});
});
