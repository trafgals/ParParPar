"use strict";

// The films that the tests post, and which part of them the app's player shows.

const fs = require('fs');
const path = require('path');
const { SLOW, sleep, pixels } = require('./phone');

const fixture = name => path.join(__dirname, '../../../test/fixtures', name);
const VIDEO = fixture('dmid-colours.mp4');
// With an English sound track, and a German one.
const SOUNDS = fixture('dmid-two-sounds.mp4');
// A different colour every 2 seconds, see test/e2e-dmid-video.js.
const COLOURS = [[208, 32, 32], [32, 176, 64], [32, 64, 208], [208, 192, 32], [32, 192, 192],
	[192, 48, 192], [224, 128, 32], [128, 128, 128], [112, 48, 208], [240, 240, 240]];
const LAST = COLOURS.length - 1;
// 20 seconds of MPEG-2, which Android has no decoder for, with ordinary sound.
const NO_PICTURE = fixture('dmid-nopicture.mkv');
// One still picture for each scene, one after the other.
const STILLS = fixture('dmid-stills.jpgs');
// Red above, blue below. In the file it lies on its side, with a mark that says so, like the photos of a phone.
const PHOTO = fixture('dmid-photo.jpg');

const near = (a, b, most = 30) => a.every((v, j) => Math.abs(v - b[j]) < most);

/** Which scene the player shows, or -1. */
async function scene(most) {
	const look = async () => {
		const { film } = await pixels();
		if(!film) return -1;
		// To the left of the buttons in the middle, inside the picture in any orientation.
		const c = film.at(.12, .45);
		return COLOURS.findIndex(k => near(k, c, most));
	};
	const found = await look();
	if(found !== LAST) return found;
	// While the player opens, the light page behind it can pass for the white last scene.
	await sleep(500 * SLOW);
	return look();
}

/** Puts the video there with a part at the end that players skip, for tests that need a large file. */
function padded(file, extra, video = VIDEO) {
	const head = Buffer.from('....free');
	head.writeUInt32BE(8 + extra);
	fs.writeFileSync(file, Buffer.concat([fs.readFileSync(video), head, Buffer.alloc(extra)]));
}

const PLACE = '+51.5007-000.1246/';
/** Puts the video there with a mark of where it was filmed, as phones write it, in the room of what it says about itself. */
function withPlace(file) {
	const all = fs.readFileSync(VIDEO), at = all.indexOf('udta') + 4, room = all.readUInt32BE(at - 8) - 8, mark = Buffer.alloc(room), used = 12 + PLACE.length;
	mark.writeUInt32BE(used, 0);
	mark.write('\xa9xyz', 4, 'latin1');
	mark.writeUInt16BE(PLACE.length, 8);
	mark.write(PLACE, 12);
	mark.writeUInt32BE(room - used, used);
	mark.write('free', used + 4);
	mark.copy(all, at);
	fs.writeFileSync(file, all);
}

/**
 * Puts the photo there, with some size: Android 8 does not look for the mark that says how to turn it in files of less
 * than 5000 bytes. A spoilt one has something else in place of that mark, which Android itself fails to read.
 */
function photo(file, spoilt) {
	const all = Buffer.concat([fs.readFileSync(PHOTO), Buffer.alloc(6000)]);
	if(spoilt) {
		const mark = Buffer.from('011200030000000100060000', 'hex'), at = all.indexOf(mark);
		mark.writeUInt16BE(0x103, 0); // how it is compressed: a number, but this is a text
		mark.writeUInt16BE(2, 2);
		mark.writeUInt32BE(4, 4);
		mark.write('abc\0', 8);
		mark.copy(all, at);
	}
	fs.writeFileSync(file, all);
}

module.exports = { VIDEO, PHOTO, SOUNDS, COLOURS, LAST, NO_PICTURE, STILLS, PLACE, near, scene, padded, withPlace, photo };
