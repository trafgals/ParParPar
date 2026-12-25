"use strict";

// What is in fast.c, compiled to WebAssembly: the text form of articles for yenc.js, and
// the sums of repairs for parity.js. It takes a third of the time that JavaScript needs
// for them, or less. Where it cannot be used, those files do it in JavaScript.

const code = require('./code');

const PAGE = 65536;
const SLACK = 16; // see fast.c
const KEEP = 32 << 20;

let module_; // undefined: not looked for yet. null: there is none
let kind = null, used = 'none';
function compiled() {
	if(module_ !== undefined) return module_;
	module_ = null;
	used = 'none';
	if(kind === 'none' || process.env.DMID_FORCE_JS === '1') return null;
	try {
		for(const k of kind ? [kind] : ['wide', 'plain']) {
			const bytes = Buffer.from(code[k], 'base64');
			if(!WebAssembly.validate(bytes)) continue;
			module_ = new WebAssembly.Module(bytes);
			used = k;
			break;
		}
	} catch(e) { /* there is no WebAssembly here */ }
	return module_;
}
// What does the work here: 'wide' (with SIMD), 'plain', or 'none' for JavaScript.
const uses = () => (compiled(), used);

// The functions of fast.c in `run`, with memory of their own to work on. It is free
// from `start` on.
class Engine {
	constructor(m) {
		this.run = new WebAssembly.Instance(m).exports;
		this.start = Math.ceil(this.run.heap() / 64) * 64;
		this.memory = Buffer.from(this.run.memory.buffer);
	}
	reserve(size) {
		const more = this.start + size + SLACK - this.memory.length;
		if(more <= 0) return;
		this.run.memory.grow(Math.ceil(more / PAGE));
		this.memory = Buffer.from(this.run.memory.buffer);
	}
}

// Returns an engine with room for `size` bytes that nobody else uses, or null if there
// is none. Who gives it back can still use what is in its memory, but only until
// something else has a turn.
const spare = [];
function take(size) {
	const m = compiled();
	if(!m) return null;
	try {
		const engine = spare.pop() || new Engine(m);
		engine.reserve(size);
		return engine;
	} catch(e) { return null; } // not enough memory
}
function give(engine) {
	if(spare.length < 2 && engine.memory.length <= KEEP) spare.push(engine);
}

// For tests: what to use from now on. 'wide', 'plain', 'none', or null for the best.
// Returns whether that runs here.
function only(what) {
	kind = what;
	module_ = undefined;
	spare.length = 0;
	return what === 'none' || !!compiled();
}

module.exports = { take, give, uses, only };
