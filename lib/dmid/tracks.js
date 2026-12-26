"use strict";

// Choosing one of several sound tracks in an MP4 file. Browsers always play the first
// that they find, and offer no way to change that. So whoever asks for another gets the
// file with a few bytes changed: the entries of all other sound tracks in its index are
// marked as empty space. Nothing moves, so everything else in the file stays right.

const MAX_BOXES = 1000, MAX_TRACKS = 64;

// Goes through the boxes from `from` up to `to`, and through those that they are in.
// read(from, to) resolves to these bytes.
async function *boxes(read, from, to) {
	for(let at = from, n = 0; at + 8 <= to && n < MAX_BOXES; n++) {
		const head = await read(at, Math.min(to, at + 16));
		let size = head.readUInt32BE(0), begin = 8;
		if(size === 1 && head.length === 16) {
			size = Number(head.readBigUInt64BE(8));
			begin = 16;
		} else if(size === 0) size = to - at;
		if(size < begin || at + size > to) return;
		yield { type: head.toString('latin1', 4, 8), at, body: at + begin, end: at + size };
		at += size;
	}
}
async function find(read, box, type) {
	for await(const b of boxes(read, box.body, box.end)) if(b.type === type) return b;
	return null;
}

// The sound tracks of an MP4 or MOV file, in their order: [{ at, flags, enabled }], or []
// if it is no such file. at: where the type of its entry is, flags: where the last byte of its
// flags is, and enabled: what that byte is if the track is to be played.
async function soundTracks(read, size) {
	const out = [];
	let first = true;
	for await(const top of boxes(read, 0, size)) {
		if(first && top.type !== 'ftyp') return [];
		first = false;
		if(top.type !== 'moov') continue;
		let n = 0;
		for await(const trak of boxes(read, top.body, top.end)) {
			if(trak.type !== 'trak' || ++n > MAX_TRACKS) continue;
			const head = await find(read, trak, 'tkhd'), media = await find(read, trak, 'mdia'), handler = media && await find(read, media, 'hdlr');
			if(!head || !handler || handler.body + 12 > handler.end || head.body + 4 > head.end) continue;
			if((await read(handler.body + 8, handler.body + 12)).toString('latin1') !== 'soun') continue;
			out.push({ at: trak.at + 4, flags: head.body + 3, enabled: (await read(head.body + 3, head.body + 4))[0] | 1 });
		}
		break;
	}
	return out;
}

// What to change so that only sound track n is left: [{ at, bytes }].
const only = (tracks, n) => tracks.map((t, i) => i === n ? { at: t.flags, bytes: Buffer.from([t.enabled]) } : { at: t.at, bytes: Buffer.from('free') });

// Changes that in some bytes of the file, which begin at `at`. Returns them, or a copy.
function patch(data, at, changes) {
	let out = data;
	for(const c of changes) {
		const from = Math.max(at, c.at), to = Math.min(at + data.length, c.at + c.bytes.length);
		if(from >= to) continue;
		if(out === data) out = Buffer.from(data); // others use it too
		c.bytes.copy(out, from - at, from - c.at, to - c.at);
	}
	return out;
}

module.exports = { soundTracks, only, patch };
