"use strict";

// Does what the web page does with the colours of its footage, for the test that
// the app does the same. Reads { pixels, width, height } with 16 x 9 pixels
// (0xRRGGBB), and prints the picture behind the glass in the given size.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../../../../../lib/dmid/page/backdrop.js'), 'utf8');
const { TONES, toOklab, paint } = vm.runInNewContext(source.slice(0, source.indexOf('const backdrop =')) + ';({ TONES, toOklab, paint })');
const { pixels, width, height } = JSON.parse(fs.readFileSync(0, 'utf8'));
const raw = pixels.map(p => toOklab(p >> 16 & 255, p >> 8 & 255, p & 255)), out = {};
for(const name in TONES) {
	const data = new Uint8ClampedArray(width * height * 4);
	paint(raw, TONES[name], data, width, height);
	out[name] = Array.from(data);
}
console.log(JSON.stringify(out));
