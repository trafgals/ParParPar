#!/usr/bin/env node
"use strict";

// Stands in for ffmpeg and ffprobe, to test how dmid chooses between graphics
// hardware and the processor, and what it does when a conversion fails.
// Not for Windows, which cannot start a script this way.

const fs = require('fs');
const path = require('path');

// Installs both programs in `dir`. env(how) gives the environment to use them:
//   speed: { encoder: ms } how long a sample takes; others are "not installed"
//   fails: { encoder: "always" or "later" } "later": a sample works, the whole does not
//   size:  of the files it makes
//   cover: whether the video has a cover picture as its first stream
//   language: of a sound track, which it otherwise does not have
//   unknown: whether only the picture and the sound say how long they are, but not the file
//   hdr:   what the video says about its brightness, if it is HDR
//   filters: names of the filters that this ffmpeg has, for those who ask, or "wait" to never answer
//   says:  how many bytes of subtitles it writes to its output. Then it waits to be stopped. In files there are always a few
// whole() tells which encoders the whole video was converted with since then.
function fakeFfmpeg(dir) {
	for(const n of ['ffmpeg', 'ffprobe']) fs.symlinkSync(__filename, path.join(dir, n));
	const log = path.join(dir, 'fake-ffmpeg.log');
	return {
		env(how) {
			fs.writeFileSync(log, '');
			return Object.assign({}, process.env, { DMID_FFMPEG: path.join(dir, 'ffmpeg'), FAKE_FFMPEG: JSON.stringify(Object.assign({ log, size: 2000 }, how)) });
		},
		whole: () => fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('whole: ')).map(l => l.slice(7))
	};
}

function main(args, { log, speed, fails, size, cover, language, unknown, says, hdr, filters }) {
	if(path.basename(process.argv[1]).includes('probe')) {
		const file = args[args.length - 1], small = file.includes('.dmid-small') && (parseInt(path.basename(file)) || 480); // it is called 480.mp4
		return process.stdout.write(JSON.stringify({
			streams: [
				...(cover && !small ? [{ index: 0, codec_type: 'video', codec_name: 'mjpeg', width: 600, height: 600, disposition: { attached_pic: 1 } }] : []),
				{ index: cover && !small ? 1 : 0, codec_type: 'video', codec_name: small ? 'h264' : 'hevc', width: small ? Math.round(small * 8 / 9) * 2 : 3840, height: small || 2160, avg_frame_rate: '25/1', duration: '12', color_transfer: small ? undefined : hdr },
				...(language ? [{ index: 9, codec_type: 'audio', codec_name: 'aac', duration: '11', tags: { language } }] : [])
			],
			format: { duration: unknown ? 'N/A' : '10', size: small ? String(size) : '100000000' }
		}));
	}
	if(args.includes('-filters') && filters === 'wait') return setTimeout(() => {}, 60000);
	if(args.includes('-filters')) return process.stdout.write((filters || []).map(f => ` .S. ${f}  V->V  Does something.\n`).join(''));
	const texts = args.flatMap((a, i) => a === '-f' && args[i + 1] === 'webvtt' ? [args[i + 2]] : []), text = 'WEBVTT\n\n00:01.000 --> 00:02.000\n';
	if(texts.includes('pipe:1')) {
		process.stdout.write(text + 'x'.repeat(says));
		return setTimeout(() => {}, 60000);
	}
	for(const out of texts) fs.writeFileSync(out, text + 'Hello\n');
	if(!args.includes('-c:v')) return;
	const encoder = args[args.indexOf('-c:v') + 1], sample = args.includes('-ss');
	const how = encoder + (args.includes('-hwaccel_output_format') ? ' all on the chip' : args.includes('-hwaccel') ? ` with ${args[args.indexOf('-hwaccel') + 1]}` : '');
	fs.appendFileSync(log, `${sample ? 'sample' : 'whole'}: ${how}${args.join(' ').includes('tonemap') ? ' translated' : ''}\n`);
	const reason = !(encoder in speed) ? 'always' : fails && (fails[how] || fails[encoder]);
	setTimeout(() => {
		if(reason === 'always' || (reason === 'later' && !sample)) {
			process.stderr.write(`${encoder} does not work here\r\nwhat follows from it\r\n[out#0/mp4 @ 0] Nothing was written into output file, because at least one of its streams received no packets.\r\n[out#1/image2 @ 0] Nothing was written into output file, because at least one of its streams received no packets.\r\n`);
			process.exit(1);
		}
		for(const out of args.filter(a => a.endsWith('.mp4') && a.includes('.dmid-small'))) fs.writeFileSync(out, Buffer.alloc(size, encoder));
		const stills = args.find(a => a.endsWith('%05d.jpg'));
		if(stills) for(let i = 0; i < 3; i++) fs.writeFileSync(stills.replace('%05d', String(i).padStart(5, '0')), Buffer.alloc(100 + i, i));
		process.stdout.write('out_time_us=5000000\nspeed=2.5x\nprogress=continue\nout_time_us=10000000\nspeed=2.5x\nprogress=end\n');
	}, sample ? speed[encoder] || 0 : 0);
}

if(require.main === module) main(process.argv.slice(2), JSON.parse(process.env.FAKE_FFMPEG));
module.exports = { fakeFfmpeg };
