"use strict";

// What can be said about a file from its name and first bytes: the type to
// serve it as, and things worth knowing before uploading a video.

const fs = require('fs');
const path = require('path');

// Types a browser may be given to display. Anything else, HTML and SVG above
// all, is only offered as a download: the content comes from whoever made the
// link and must not run as a page of the local server.
const TYPES = {
	'.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
	'.mkv': 'video/x-matroska', '.ts': 'video/mp2t', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t',
	'.avi': 'video/x-msvideo', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.ogv': 'video/ogg',
	'.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav',
	'.flac': 'audio/flac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
	'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif'
};

function contentType(name) {
	return TYPES[path.extname(name).toLowerCase()] || null;
}

const VIDEO_NAMES = /\.(mxf|wmv|asf|flv|3gp|dv|vob|insv|lrv|mjpe?g|h26[45]|hevc)$/i;
const looksLikeVideo = file => /^video\//.test(contentType(file) || '') || VIDEO_NAMES.test(file);
// Music, or somebody who talks: for those there are albums, and nothing to see.
const isSound = file => /^audio\//.test(contentType(file) || '');

const MAX_INDEX = 64 * 1024 * 1024;
const LOCATION_MARKS = ['\u00a9xyz', 'com.apple.quicktime.location', 'loci', 'djmd', 'gpmd'];

// Looks at the top-level boxes of an MP4/MOV file. Returns null for other
// files, else { indexFirst, location }:
//   indexFirst: the index (moov) comes before the video data, so playback can
//               start without first jumping to the end of the file
//   location:   the index mentions position data (GPS tags or a drone or
//               camera telemetry track)
async function inspect(file) {
	const fd = await fs.promises.open(file, 'r');
	try {
		const st = await fd.stat(), size = st.size;
		if(!st.isFile()) return null;
		const head = Buffer.alloc(16);
		let pos = 0, sawData = false, first = true;
		for(let n = 0; n < 64 && pos + 8 <= size; n++) {
			await fd.read(head, 0, 16, pos);
			const type = head.toString('latin1', 4, 8);
			if(first && type !== 'ftyp') return null;
			first = false;
			let length = head.readUInt32BE(0);
			if(length === 1) length = Number(head.readBigUInt64BE(8));
			else if(length === 0) length = size - pos;
			if(length < 8) return null;
			if(type === 'mdat') sawData = true;
			if(type === 'moov') {
				const moov = Buffer.alloc(Math.min(length, size - pos, MAX_INDEX));
				await fd.read(moov, 0, moov.length, pos);
				return {
					indexFirst: !sawData,
					location: LOCATION_MARKS.some(m => moov.includes(Buffer.from(m, 'latin1')))
				};
			}
			pos += length;
		}
		return null;
	} finally {
		await fd.close();
	}
}

module.exports = { contentType, looksLikeVideo, isSound, inspect };
