"use strict";

// The films that the tests post, and which part of them the app's player shows.

const fs = require('fs');
const path = require('path');
const { pixels } = require('./phone');

const fixture = name => path.join(__dirname, '../../../test/fixtures', name);
const VIDEO = fixture('dmid-colours.mp4');
// A different colour every 2 seconds, see test/e2e-dmid-video.js.
const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];
const LAST = COLOURS.length - 1;
// 20 seconds of MPEG-2, which Android has no decoder for, with ordinary sound.
const NO_PICTURE = fixture('dmid-nopicture.mkv');
// One still picture for each scene, one after the other.
const STILLS = fixture('dmid-stills.jpgs');

const near = (a, b, most = 30) => a.every((v, j) => Math.abs(v - b[j]) < most);

/** Which scene the player shows, or -1. */
async function scene(most) {
	const { film } = await pixels();
	if(!film) return -1;
	// To the left of the buttons in the middle, inside the picture in any orientation.
	const c = film.at(.12, .45);
	return COLOURS.findIndex(k => near(k, c, most));
}

/** Puts the video there with a part at the end that players skip, for tests that need a large file. */
function padded(file, extra) {
	const head = Buffer.from('....free');
	head.writeUInt32BE(8 + extra);
	fs.writeFileSync(file, Buffer.concat([fs.readFileSync(VIDEO), head, Buffer.alloc(extra)]));
}

module.exports = { VIDEO, COLOURS, LAST, NO_PICTURE, STILLS, near, scene, padded };
