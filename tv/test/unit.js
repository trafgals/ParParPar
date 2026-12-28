"use strict";

// The package of the TV app, and the code for the phone.
// Run: node tv/test/unit.js

const test = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const { parts, zip } = require('../build');
const { VERSION } = require('./support/tv');
const { library, link: links } = require('../../lib/dmid');

test('package: everything that it names is in it, under the names that a TV asks for', () => {
	const files = parts(), text = name => files.get(name).toString();
	assert.deepStrictEqual([...files.keys()].filter(n => !/\.js$/.test(n)), ['config.xml', 'icon.png', 'index.html', 'style.css', 'service/phone.html', 'service/roots.pem']);
	// cubic review 5065156454: the stand-in for a TV says the same, and not what somebody has once written there.
	assert.ok(text('config.xml').includes(` version="${VERSION}"`));
	assert.match(fs.readFileSync(path.join(__dirname, 'support', 'device.js'), 'utf8'), /version: VERSION\b/);
	const config = text('config.xml'), all = re => [...config.matchAll(re)].map(m => m[1]);
	for(const file of all(/ src="([^"]+)"/g)) assert.ok(files.has(file), file);
	// A TV takes ten letters and digits for the package, and one name each behind it.
	const [pack] = all(/ package="([^"]+)"/g);
	assert.match(pack, /^[A-Za-z0-9]{10}$/);
	assert.deepStrictEqual(all(/<tizen:(?:application|service) id="([^"]+)"/g), [`${pack}.tv`, `${pack}.service`]);
	assert.ok(text('service.js').includes("+ '.service'"));
	const page = text('index.html'), scripts = [...page.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
	assert.strictEqual(scripts.shift(), '$WEBAPIS/webapis/webapis.js');
	assert.deepStrictEqual(scripts.sort(), [...files.keys()].filter(n => /^[^/]+\.js$/.test(n)).sort());
	assert.ok(page.includes('<svg') && !/<!--(MARK|SCRIPTS)-->/.test(page));
	assert.ok(page.includes(`http://127.0.0.1:${/const PORT = (\d+)/.exec(text('service.js'))[1]}`), 'the page may talk to the service');
	// Nothing in it may want a file that only the repository has.
	const service = text('service/main.js');
	assert.doesNotMatch(service, /require\('\.\.?\/(?!.*\.node')/);
	assert.ok(text('service/roots.pem').split('BEGIN CERTIFICATE').length > 100);
	new vm.Script(service);
});

test('package: a zip archive that others can read, always with the same bytes', () => {
	const files = new Map([['config.xml', '<widget/>'], ['service/ä.js', Buffer.alloc(70000, 'abc')], ['empty', '']]), made = zip(files);
	assert.ok(made.equals(zip(files)));
	// As it is read: from the list at the end.
	const end = made.length - 22, count = made.readUInt16LE(end + 10), read = new Map();
	assert.strictEqual(made.readUInt32LE(end), 0x06054b50);
	for(let i = 0, at = made.readUInt32LE(end + 16); i < count; i++) {
		assert.strictEqual(made.readUInt32LE(at), 0x02014b50);
		const n = made.readUInt16LE(at + 28), name = made.toString('utf8', at + 46, at + 46 + n), from = made.readUInt32LE(at + 42), packed = made.readUInt32LE(at + 20);
		assert.strictEqual(made.readUInt32LE(from), 0x04034b50);
		assert.strictEqual(made.toString('utf8', from + 30, from + 30 + n), name);
		const data = zlib.inflateRawSync(made.subarray(from + 30 + n, from + 30 + n + packed));
		assert.deepStrictEqual([data.length, zlib.crc32(data)], [made.readUInt32LE(at + 24), made.readUInt32LE(at + 16)]);
		read.set(name, data.toString());
		at += 46 + n;
	}
	assert.deepStrictEqual([...read], [...files].map(([name, content]) => [name, content.toString()]));
});

test('package: the link of the library with new versions is only in it if it is known when it is built', () => {
	const before = process.env.DMID_UPDATES;
	try {
		const link = library.linkOf(library.createKey(), 'DMID'), text = links.formatLibrary(link);
		process.env.DMID_UPDATES = ` ${text}\n`;
		assert.strictEqual(parts().get('service/updates.txt').toString(), text + '\n');
		// cubic review 5058286327: a wrong one is noticed, but not printed.
		for(const bad of ['magnet:x', text.slice(0, -30), 'https://example.com']) {
			process.env.DMID_UPDATES = bad;
			assert.throws(parts, e => /DMID_UPDATES/.test(e.message) && !(e.stack + e.cause).includes(bad), bad);
		}
		process.env.DMID_UPDATES = '';
		assert.ok(!parts().has('service/updates.txt'));
	} finally {
		if(before === undefined) delete process.env.DMID_UPDATES; else process.env.DMID_UPDATES = before;
	}
});

test('subtitles: what files from everywhere say', () => {
	const text = fs.readFileSync(path.join(__dirname, '..', 'page', 'subtitles.js'), 'utf8');
	const { parse } = vm.runInNewContext(text + ';subtitles', {});
	const read = s => JSON.parse(JSON.stringify(parse(s)));
	assert.deepStrictEqual(read('\ufeffWEBVTT - Reef\r\n\r\nNOTE a --> b is no time\r\n\r\nSTYLE\r\n::cue { color: red }\r\n\r\n1\r\n00:01.500 --> 00:03.000 align:start line:5%\r\n<v Ann>Low <i>tide</i> &amp; rain &lt;3\r\nSecond line\r\n\r\n\r\n01:00:00.000 --> 01:00:01.250\r\nLate\r\n\r\n00:05.000 --> 00:06.000 line:-3\r\n&unknown;\r\n\r\n00:07.000 --> 00:08.000\r\n<b></b>\r\n'), [
		{ from: 1.5, to: 3, text: 'Low tide & rain <3\nSecond line', high: true }, { from: 3600, to: 3601.25, text: 'Late', high: false }, { from: 5, to: 6, text: '&unknown;', high: false }
	]);
	for(const odd of ['', 'WEBVTT', '-->', '\n\n --> \n\nx', '00:01 --> 00:02\nx']) assert.deepStrictEqual(read(odd), [], odd);
});

// Runs scripts of the page without a TV. They share one global scope.
const run = (scripts, want, world) => vm.runInNewContext(scripts.map(f => fs.readFileSync(path.join(__dirname, '..', ...f.split('/')), 'utf8')).join('\n') + `;(${want})`, world);

test('subtitles: what was asked for last counts', async () => { // cubic review 5058286348
	const waiting = [], el = { innerHTML: '', append() {} };
	const subtitles = run(['page/subtitles.js'], 'subtitles', { $: () => el, note() {}, make() {}, performance, clearInterval, setInterval: () => 0, service: { url: p => p }, fetch: p => new Promise((good, bad) => waiting.push({ p, good, bad })) });
	const first = subtitles.show('a'), second = subtitles.show('b'), third = subtitles.show('a');
	waiting[0].bad(new Error('too late'));
	waiting[1].good({ ok: true, text: async () => '' });
	assert.deepStrictEqual([await first, await second], [true, true]);
	waiting[2].good({ ok: true, text: async () => 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello' });
	assert.deepStrictEqual([await third, await subtitles.show('a'), waiting.map(w => w.p)], [true, true, ['a', 'b', 'a']], 'they are there, and not read once more');
});

test('what was watched: if it is too much for the service, the oldest has to go, and not all of it', async () => { // cubic review 5058286304
	const entries = Array.from({ length: 10 }, (_, n) => ({ id: 'f' + n, link: 'magnet:?xt=urn:dmid:x' + n, title: 'Film ' + n, time: 100 - n })), asked = [], places = {};
	class Refused extends Error {}
	const seen = run(['page/seen.js'], 'seen', {
		Refused, stored: () => ({ entries: entries.slice(), more: {} }), kept: { list: [] }, keep() {}, note() {}, pictures: { room: f => f() }, localStorage: { setItem: (k, v) => { places[k] = v; } },
		service: { starts: 1, async _request(what, diary) {
			asked.push(diary.entries.length);
			if(diary.entries.length > 4) throw new Refused('too much');
			return { changes: 1, connected: false, problem: null, diary };
		} }
	});
	await seen.bring();
	assert.deepStrictEqual([asked, [...seen.order()], JSON.parse(places['dmid diary']).entries.length], [[10, 5, 2], ['f0', 'f1'], 2]);
});

test('scripts that the web page shares: nothing that a TV of 2021 does not know', () => { // cubic review 5058286375
	for(const [name, content] of parts()) if(/^[^/]+\.js$/.test(name)) assert.doesNotMatch(content.toString(), /\.replaceChildren\(|\?\.[a-z(\[]|\?\?|\.at\(|structuredClone/i, name);
});

test('languages: of the same kind, however they are written', () => { // cubic reviews 5058286365 and 5058286500
	const { languages, of } = (() => {
		const languages = run(['../lib/dmid/page/languages.js'], 'languages', { localStorage: { getItem: () => null, setItem() {} }, navigator: { language: 'en-US' }, Intl: {} });
		return { languages, of: language => languages.named({ language, title: '' }, 0, 'Track') };
	})();
	assert.deepStrictEqual(['de', 'DE', 'De-at', 'xx', ''].map(of), ['German', 'German', 'German', 'Xx', 'Track 1']);
	assert.deepStrictEqual([['en', 'EN-gb'], ['pt-BR', 'pt'], ['en', 'de']].map(([a, b]) => languages.same(a, b)), [true, true, false]);
});

test('where a phone finds the TV', () => {
	const { address } = require('../service/door');
	const net = (address, more) => Object.assign({ address, family: address.includes(':') ? 'IPv6' : 'IPv4', internal: false }, more), lo = [net('127.0.0.1', { internal: true }), net('::1', { internal: true })];
	assert.strictEqual(address({ lo, p2p0: [net('192.168.49.1')], eth0: [net('fe80::1'), net('169.254.7.7')], wlan0: [net('fd00::5'), net('192.168.1.20')] }), '192.168.1.20');
	assert.strictEqual(address({ lo, wlan0: [net('fe80::1'), net('fd00::5')] }), '[fd00::5]');
	assert.strictEqual(address({ lo, wlan0: [net('192.168.1.20', { family: 4 })] }), '192.168.1.20', 'as Node.js 18 had it for a while');
	assert.strictEqual(address({ lo, p2p0: [net('192.168.49.1')] }), null);
});

test('code for the phone: the same as when an independent reader has read it', () => {
	const qr = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'page', 'qr.js'), 'utf8') + ';qr', {});
	const rows = qr.code('http://192.168.178.123:28466/#AAAAAAAAAAAAAAAAAAAAAA');
	assert.deepStrictEqual([rows.length, ...new Set(Array.from(rows, r => r.length))], [37, 37]);
	assert.strictEqual(crypto.createHash('sha256').update(Array.from(rows, r => Array.from(r).join('')).join('\n')).digest('hex'), '9607d3751732c20c038b50d30c6893d32b1d3a2b7c497dbb7de5b27b04067e27');
	// With the longest address that there is: IPv6, any port, and the mark for the settings.
	assert.strictEqual(qr.code('http://[2001:0db8:85a3:08d3:1319:8a2e:0370:7344]:65535/#AAAAAAAAAAAAAAAAAAAAAAs').length, 37);
	assert.throws(() => qr.code('x'.repeat(85)), /too long for the code/);
});
