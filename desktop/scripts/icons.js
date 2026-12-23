"use strict";

// Makes the app's icons from the drawing that the web page also shows. Only
// needed after a change to lib/dmid/page/mark.svg. Needs Chrome or Chromium.
// Run: node desktop/scripts/icons.js

const fs = require('fs');
const path = require('path');
const browser = require('../../test/support/browser');

const out = path.join(__dirname, '..', 'icons');
const mark = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'dmid', 'page', 'mark.svg'), 'utf8');
const inside = mark.replace(/^[^>]*>/, '').replace(/<\/svg>\s*$/, '');
// On a Mac, icons have room around them, and a shadow.
const onMac = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><defs><filter id="shadow" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="12" stdDeviation="14" flood-opacity=".4"/></filter></defs>
	<g filter="url(#shadow)"><svg x="100" y="100" width="824" height="824" viewBox="0 0 64 64">${inside}</svg></g></svg>`;

// For Windows: 32 bits per pixel, from the bottom up, and a mask that nobody uses
// any more. Only the largest one is a PNG file, as Windows expects.
function ico(pictures) {
	const head = Buffer.alloc(6 + pictures.length * 16), parts = [head];
	head.writeUInt16LE(1, 2);
	head.writeUInt16LE(pictures.length, 4);
	let at = head.length;
	pictures.forEach(({ size, png, pixels }, i) => {
		let data = png;
		if(size < 256) {
			data = Buffer.alloc(40 + size * size * 4 + Math.ceil(size / 32) * 4 * size);
			for(const [value, offset, bytes] of [[40, 0, 4], [size, 4, 4], [size * 2, 8, 4], [1, 12, 2], [32, 14, 2]]) data.writeUIntLE(value, offset, bytes);
			for(let y = 0; y < size; y++) for(let x = 0; x < size; x++) {
				const from = ((size - 1 - y) * size + x) * 4, to = 40 + (y * size + x) * 4;
				[data[to], data[to + 1], data[to + 2], data[to + 3]] = [pixels[from + 2], pixels[from + 1], pixels[from], pixels[from + 3]];
			}
		}
		const e = 6 + i * 16;
		head[e] = head[e + 1] = size % 256;
		head.writeUInt16LE(1, e + 4);
		head.writeUInt16LE(32, e + 6);
		head.writeUInt32LE(data.length, e + 8);
		head.writeUInt32LE(at, e + 12);
		at += data.length;
		parts.push(data);
	});
	return Buffer.concat(parts);
}
function icns(pictures) {
	const parts = pictures.map(([type, png]) => {
		const head = Buffer.alloc(8);
		head.write(type, 0, 'latin1');
		head.writeUInt32BE(png.length + 8, 4);
		return Buffer.concat([head, png]);
	});
	const all = Buffer.concat(parts), head = Buffer.alloc(8);
	head.write('icns', 0, 'latin1');
	head.writeUInt32BE(all.length + 8, 4);
	return Buffer.concat([head, all]);
}

(async () => {
	const chrome = browser.find();
	if(!chrome) throw new Error('Chrome or Chromium is needed. CHROME_PATH says where it is.');
	const b = await browser.Browser.launch(chrome);
	try {
		await b.open('about:blank');
		const draw = async (svg, size) => {
			const { png, pixels } = await b.eval(`(async () => {
				const img = new Image(), c = document.createElement('canvas'), x = c.getContext('2d');
				img.src = 'data:image/svg+xml;base64,${Buffer.from(svg.replace('<svg ', '<svg width="1024" height="1024" ')).toString('base64')}';
				await img.decode();
				c.width = c.height = ${size};
				x.drawImage(img, 0, 0, ${size}, ${size});
				return { png: c.toDataURL('image/png').split(',')[1], pixels: ${size < 256} ? btoa(String.fromCharCode(...x.getImageData(0, 0, ${size}, ${size}).data)) : '' };
			})()`);
			return { size, png: Buffer.from(png, 'base64'), pixels: Buffer.from(pixels, 'base64') };
		};
		fs.mkdirSync(out, { recursive: true });
		const save = (name, data) => fs.writeFileSync(path.join(out, name), data);
		save('icon.png', (await draw(mark, 512)).png);
		const forWindows = [];
		for(const size of [16, 20, 24, 32, 40, 48, 64, 256]) forWindows.push(await draw(mark, size));
		save('icon.ico', ico(forWindows));
		const forMac = [];
		for(const [type, size] of [['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024]]) forMac.push([type, (await draw(onMac, size)).png]);
		save('icon.icns', icns(forMac));
		for(const [scale, size] of [['', 16], ['@1.25x', 20], ['@1.5x', 24], ['@2x', 32], ['@3x', 48]]) save(`tray${scale}.png`, (await draw(mark, size)).png);
	} finally { await b.close(); }
})().catch(e => {
	console.error(e.message);
	process.exitCode = 1;
});
