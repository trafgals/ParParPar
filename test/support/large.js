"use strict";

// Files for a very large library, as they are in a library file. None of them was uploaded.
// Always the same ones, so that tests can name them.

const crypto = require('crypto');
const links = require('../../lib/dmid/link');

const WORDS = 'reef tide heron mangrove lagoon coral rain forest creek night storm island cove ridge harbour drift ember salt quiet cassowary'.split(' ');
const word = n => WORDS[n % WORDS.length], big = s => s[0].toUpperCase() + s.slice(1);
const link = (dn, xl) => links.format(links.create({ salt: crypto.createHash('sha256').update('large ' + dn).digest(), xl, dn }));
const name = n => `${big(word(n * 7 + 3))} ${word(n * 3 + (n / 20 | 0))}`;

// counts: how many of each kind there are to be. A series has 24 episodes, and an album 12 tracks.
function large({ tv = 0, movies = 0, music = 0, other = 0 }) {
	const out = [], many = (n, make) => { for(let i = 0; i < n; i++) out.push(Object.assign({ cover: 'none', details: {} }, make(i))); };
	many(tv, i => {
		const s = i / 24 | 0, season = 1 + (i % 24) / 8 | 0, episode = 1 + i % 8;
		return { title: `Episode ${name(i)}`, link: link(`tv ${i}.mp4`, 3e8 + i), series: `Series ${s + 1} ${name(s)}`, season, episode };
	});
	many(movies, i => ({ title: `Film ${i + 1} ${name(i)}`, link: link(`film ${i}.mkv`, 4e9 + i), details: { Year: String(1950 + i % 75) } }));
	many(music, i => {
		const a = i / 12 | 0;
		return { title: `Song ${name(i)}`, link: link(`song ${i}.flac`, 2e7 + i), series: `Album ${a + 1} ${name(a)}`, episode: 1 + i % 12, artist: `The ${big(word(a))}s` };
	});
	many(other, i => ({ title: `Book ${i + 1} ${name(i)}`, link: link(`book ${i}.pdf`, 1e6 + i) }));
	return out;
}
const idOf = f => links.id(links.parse(f.link));

module.exports = { large, idOf };
