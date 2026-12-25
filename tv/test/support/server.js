"use strict";

// A news server with everything on it that the tests of the TV app watch.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const dmid = require('../../../lib/dmid');
const { uploadBytes, Placer } = require('../../../lib/dmid/poster');
const { MockNntp } = require('../../../test/support/mock-nntp');

const { library, versions } = dmid;
// Two minutes at 10 frames a second, with another colour every 10 seconds.
const FILM = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'dmid-two-minutes.webm'));
const LOGIN = { user: 'reader', pass: 'päss word' };

// paint(width, height, colour): resolves to a picture as a JPEG file
async function build(paint, opts) {
	const mock = await new MockNntp(Object.assign({}, LOGIN, opts)).start(), pool = new dmid.Pool(mock.config(LOGIN));
	const conn = { post: pool, read: [pool], posting: { from: 'test <test@example.com>', groups: ['alt.binaries.test'] }, retryDelay: 5, verifyDelays: [5, 10] };
	const upload = async (data, name) => Object.assign(await uploadBytes(data, { cs: 16384, gs: 6, gp: 3 }, conn), { dn: name });
	const text = link => dmid.link.format(link);
	// An original that is too large for a TV, with small versions and stills.
	async function film(name, sizes, original) {
		const link = await upload(Buffer.concat([FILM, Buffer.from(name)]), name), pictures = [];
		for(let i = 0; i < 24; i++) pictures.push(await paint(320, 180, `hsl(${i * 15}, 70%, 50%)`));
		const list = [];
		// The larger ones are long enough to find out how fast the line is. Players do not look at what follows the film.
		for(const [width, height, bitrate] of sizes) list.push({ width, height, bitrate, link: await upload(Buffer.concat([FILM, crypto.randomBytes(height > 480 ? 6e6 : 100)]), name.replace('.', `-${height}p.`)) });
		await versions.postList(new Placer(link, conn), versions.formatList({
			versions: list, original,
			stills: { every: 5, width: 320, height: 180, at: pictures.reduce((at, p) => at.concat(at[at.length - 1] + p.length), [0]), link: await upload(Buffer.concat(pictures), 'stills') }
		}));
		return { link, versions: list.map(v => v.link) };
	}
	return { mock, pool, conn, upload, film, text, library, FILM, LOGIN, dmid,
		async close() {
			pool.close();
			await mock.stop();
		} };
}

module.exports = { build, FILM, LOGIN };
