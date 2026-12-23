"use strict";

// Makes small versions of a video, and still pictures from it, with ffmpeg.
// Graphics hardware does the work where it can: every method is tried on a few
// seconds of the actual file, because what a computer supports depends on its
// graphics chip, its drivers, how ffmpeg was built and the file's own format.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { inspect } = require('./media');

class ConvertError extends Error {
	constructor(message, extra) {
		super(message);
		this.name = 'ConvertError';
		Object.assign(this, extra);
	}
}

// Highest bitrate of each size (its shorter side, in pixels).
const SIZES = { 240: 350e3, 360: 600e3, 480: 1e6, 720: 2.5e6, 1080: 5e6, 1440: 8e6, 2160: 16e6 };
const AUDIO = 96e3;
const KEY_SECONDS = 4;    // playback can start at every so many seconds
const STILL_SIDE = 240;   // longer side of a still picture
const MAKERS = ['auto', 'nvidia', 'intel', 'amd', 'vaapi', 'apple', 'software'];

const tools = env => {
	const ffmpeg = (env || process.env).DMID_FFMPEG || 'ffmpeg';
	return { ffmpeg, ffprobe: path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace('ffmpeg', 'ffprobe')) };
};

// Runs a program to its end, and resolves to what it prints: text, or a Buffer
// with opts.binary. opts: timeout (ms), signal, onstdout(text), nice.
function run(cmd, args, opts) {
	opts = opts || {};
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: opts.env, signal: opts.signal, killSignal: 'SIGKILL' });
		let out = '', err = '', timer = null, timedOut = false;
		const parts = [];
		if(opts.nice && p.pid) try { os.setPriority(p.pid, 10); } catch(e) { /* only a courtesy */ }
		if(opts.timeout) timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, opts.timeout);
		if(opts.binary) p.stdout.on('data', d => parts.push(d));
		else p.stdout.setEncoding('utf8').on('data', d => opts.onstdout ? opts.onstdout(d) : out += d);
		p.stderr.setEncoding('utf8').on('data', d => { err = (err + d).slice(-8000); });
		p.on('error', e => {
			clearTimeout(timer);
			reject(e.code === 'ENOENT' ? new ConvertError(`${cmd} was not found: is ffmpeg installed, and on the PATH?`, { missing: true }) : e);
		});
		p.on('close', code => {
			clearTimeout(timer);
			if(code === 0) return resolve(opts.binary ? Buffer.concat(parts) : out);
			const last = err.trim().split('\n').slice(-3).join('; ');
			reject(new ConvertError(timedOut ? `${cmd} took too long` : `${cmd} failed: ${last || `code ${code}`}`));
		});
	});
}

const fraction = s => {
	const m = /^(\d+)\/(\d+)$/.exec(s || '');
	return m && Number(m[1]) && Number(m[2]) ? { num: Number(m[1]), den: Number(m[2]) } : null;
};

// The version of ffmpeg, if both programs are there.
async function version(opts) {
	const { ffmpeg, ffprobe } = tools(opts && opts.env), how = { timeout: 30000, env: opts && opts.env };
	const [text] = await Promise.all([run(ffmpeg, ['-version'], how), run(ffprobe, ['-version'], how)]);
	return (/version (\S+)/.exec(text) || [])[1] || 'unknown';
}

// What is in a video. Rejects if there is no picture in it that ffmpeg can read.
async function probe(source, opts) {
	const { ffprobe } = tools(opts && opts.env);
	const text = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', source], { timeout: 120000, env: opts && opts.env, signal: opts && opts.signal });
	const { streams, format } = JSON.parse(text);
	const video = (streams || []).find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
	const audio = (streams || []).find(s => s.codec_type === 'audio');
	if(!video || !video.width || !video.height || !video.codec_name) throw new ConvertError('ffmpeg finds no picture it can read in this file');
	const duration = Number(format.duration || video.duration) || 0;
	if(!(duration > 0)) throw new ConvertError('ffmpeg cannot tell how long this video is');
	const aspect = fraction((video.sample_aspect_ratio || '').replace(':', '/')) || { num: 1, den: 1 };
	let width = Math.round(video.width * aspect.num / aspect.den), height = video.height;
	const turned = (video.side_data_list || []).find(d => d.rotation !== undefined);
	if(turned && Math.abs(Math.round(turned.rotation / 90)) % 2) [width, height] = [height, width];
	return {
		width, height, duration, codec: video.codec_name,
		stream: video.index || 0, // a cover picture can come before it
		fps: fraction(video.avg_frame_rate) || fraction(video.r_frame_rate) || { num: 25, den: 1 },
		channels: audio ? audio.channels || 2 : 0,
		bitrate: Math.round(Number(format.size) * 8 / duration) || Number(format.bit_rate) || 0
	};
}

const even = n => Math.max(2, Math.round(n / 2) * 2);

// Which versions are worth making of a video: sizes below its own, or its own
// size if that takes far fewer bits. Returns { versions, stills }.
function plan(info, opts) {
	const side = Math.min(info.width, info.height);
	const versions = [];
	for(const s of Array.from(new Set(opts.sizes)).sort((a, b) => a - b)) {
		if(!SIZES[s]) throw new ConvertError(`${s} is not one of the sizes ${Object.keys(SIZES).join(', ')}`);
		const target = Math.min(s, side);
		if(info.bitrate && SIZES[s] + AUDIO > info.bitrate * 0.75) continue;
		// Too large for this video: its own size with fewer bits, if there is nothing else.
		if(s > side && versions.length) continue;
		versions.push({ size: s, width: even(info.width * target / side), height: even(info.height * target / side), maxrate: SIZES[s] });
	}
	const long = Math.max(info.width, info.height);
	const scale = Math.min(1, STILL_SIDE / long);
	// One every 10 seconds, but at least 20 (if there are 20 seconds) and at most 2,000 in all.
	const every = info.duration < 200 ? Math.max(1, Math.floor(info.duration / 20)) : Math.max(10, Math.ceil(info.duration / 2000));
	return {
		versions,
		stills: opts.stills && versions.length ? { every, width: even(info.width * scale), height: even(info.height * scale) } : null
	};
}

// The ways to do it, in order of preference. Each has the options that go before
// the input, a filter that scales (and converts to 8 bits), one that brings
// pictures back into normal memory, one that hands them to the encoder, and the
// encoder's options. The first way of each kind keeps the pictures on the chip
// all the time. The second lets the processor scale, and also decode if the chip
// does not know the format.
function methods(maker, platform, devices) {
	const soft = (w, h) => `scale=${w}:${h},format=yuv420p`;
	const all = [];
	const add = (kind, name, codec, ways) => {
		if(maker === 'auto' || maker === kind) for(const w of ways) all.push(Object.assign({ kind, name, codec, down: '', up: '', scale: soft, input: [] }, w));
	};
	if(platform !== 'darwin') {
		add('nvidia', 'NVIDIA graphics', ['h264_nvenc', '-preset', 'p4'], [
			{ input: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-extra_hw_frames', '3'], scale: (w, h) => `scale_cuda=${w}:${h}:format=yuv420p`, down: 'hwdownload,format=yuv420p,' },
			{ input: ['-hwaccel', 'cuda'] }
		]);
		add('intel', 'Intel graphics', ['h264_qsv', '-preset', 'veryfast'], [
			{ input: ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-extra_hw_frames', '3'], scale: (w, h) => `vpp_qsv=w=${w}:h=${h}:format=nv12`, down: 'hwdownload,format=nv12,' },
			{ input: ['-hwaccel', 'auto'], up: 'format=nv12' }
		]);
	}
	if(platform === 'win32')
		add('amd', 'AMD graphics', ['h264_amf', '-quality', 'speed'], [{ input: ['-hwaccel', 'd3d11va'], up: 'format=nv12' }]);
	if(platform === 'linux') for(const device of devices) {
		for(const more of [[], ['-low_power', '1']])
			add('vaapi', 'graphics hardware (VAAPI)', ['h264_vaapi', ...more], [
				{ input: ['-hwaccel', 'vaapi', '-hwaccel_device', device, '-hwaccel_output_format', 'vaapi', '-extra_hw_frames', '3'], scale: (w, h) => `scale_vaapi=w=${w}:h=${h}:format=nv12`, down: 'hwdownload,format=nv12,' },
				{ input: ['-vaapi_device', device, '-hwaccel', 'vaapi', '-hwaccel_device', device], up: 'format=nv12,hwupload' }
			]);
	}
	if(platform === 'darwin')
		add('apple', 'Apple graphics', ['h264_videotoolbox', '-allow_sw', '0'], [
			{ input: ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'], scale: (w, h) => `scale_vt=w=${w}:h=${h}`, down: 'hwdownload,format=nv12,' },
			{ input: ['-hwaccel', 'videotoolbox'] }
		]);
	add('software', 'the processor', ['libx264', '-preset', 'veryfast', '-crf', '25'], [{}]);
	return all;
}

function vaapiDevices() {
	try {
		return fs.readdirSync('/dev/dri').filter(n => /^renderD\d+$/.test(n)).sort().map(n => '/dev/dri/' + n);
	} catch(e) { return []; }
}

// ffmpeg's arguments for making everything in one pass, so that the original has
// to be decoded only once: the largest version is made from it, and each smaller
// one from the one before.
function command(method, source, info, want, dir, clip) {
	const rate = Math.ceil(info.fps.num / info.fps.den / 30.5);
	const fps = info.fps.num / info.fps.den / rate;
	const chains = [], outputs = [];
	let from = `[0:${info.stream}]` + (rate > 1 ? `fps=${info.fps.num}/${info.fps.den * rate},` : '');
	want.versions.slice().reverse().forEach((v, i, list) => {
		const more = i < list.length - 1 || want.stills;
		const up = method.up ? method.up + ',' : '';
		chains.push(`${from}${method.scale(v.width, v.height)},setsar=1` + (more ? `,split[a${i}][b${i}];[a${i}]` : ',') + `${up}null[v${i}]`);
		from = `[b${i}]`;
		const software = method.kind === 'software';
		outputs.push('-map', `[v${i}]`, '-map', '0:a:0?', '-c:v', ...method.codec,
			...(software ? [] : ['-b:v', String(v.maxrate * 0.8)]), '-maxrate', String(v.maxrate), '-bufsize', String(v.maxrate * 2),
			'-g', String(Math.max(1, Math.round(fps * KEY_SECONDS))),
			'-c:a', 'aac', '-b:a', String(AUDIO), ...(info.channels > 2 ? ['-ac', '2'] : []),
			// Leaves out where and with what it was filmed.
			'-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', path.join(dir, `${v.size}.mp4`));
	});
	if(want.stills) {
		const s = want.stills;
		// Picture n is what is on screen at n * every seconds.
		chains.push(`${from}fps=1/${s.every}:start_time=0:round=up,${method.down}scale=${s.width}:${s.height},format=yuvj420p[s]`);
		outputs.push('-map', '[s]', '-c:v', 'mjpeg', '-q:v', '6', '-map_metadata', '-1', '-f', 'image2', '-start_number', '0', path.join(dir, '%05d.jpg'));
	}
	return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y',
		...method.input, ...(clip ? ['-ss', String(clip.at), '-t', String(clip.seconds)] : []), '-i', source,
		'-filter_complex', chains.join(';'), ...outputs];
}

async function emptyDir(dir) {
	await fs.promises.rm(dir, { recursive: true, force: true });
	await fs.promises.mkdir(dir, { recursive: true });
}

// Tries every method on two seconds from the middle of the video. Returns those
// that work, best first: the fastest, but hardware may take half as long again
// as the processor, which has other things to do during an upload.
async function choose(source, info, want, dir, opts) {
	const { ffmpeg } = tools(opts.env);
	const list = opts.methods || methods(opts.encoder || 'auto', process.platform, vaapiDevices());
	if(list.length === 1) return list;
	const clip = { at: Math.max(0, Math.floor(info.duration / 2) - 1), seconds: 2 };
	const good = [], problems = [];
	for(const m of list) {
		const temp = path.join(dir, 'try');
		await emptyDir(temp);
		const start = performance.now();
		try {
			await run(ffmpeg, command(m, source, info, want, temp, clip), { timeout: 120000, env: opts.env, signal: opts.signal });
			for(const v of want.versions)
				if(!((await fs.promises.stat(path.join(temp, `${v.size}.mp4`))).size > 1000)) throw new ConvertError('no picture came out');
			good.push(Object.assign({ ms: performance.now() - start }, m));
			if(opts.debug) opts.debug(`${m.name}: ${Math.round(performance.now() - start)} ms for a sample`);
		} catch(e) {
			if(e.missing || e.name === 'AbortError') throw e;
			problems.push(`${m.name}: ${e.message}`);
			if(opts.debug) opts.debug(problems[problems.length - 1]);
		} finally {
			await fs.promises.rm(temp, { recursive: true, force: true });
		}
	}
	if(!good.length) throw new ConvertError(`ffmpeg cannot convert this video. ${problems[problems.length - 1]}`);
	return good.sort((a, b) => a.ms * (a.kind === 'software' ? 1.5 : 1) - b.ms * (b.kind === 'software' ? 1.5 : 1));
}

// Reads what ffmpeg says about its progress.
function follow(info, onprogress) {
	let text = '';
	const state = {};
	return d => {
		text += d;
		const lines = text.split('\n');
		text = lines.pop();
		for(const line of lines) {
			const at = line.indexOf('=');
			state[line.slice(0, at)] = line.slice(at + 1).trim();
			if(line.startsWith('progress=') && onprogress) {
				const seconds = Number(state.out_time_us) / 1e6;
				if(seconds >= 0) onprogress({ done: Math.min(1, seconds / info.duration), speed: parseFloat(state.speed) || 0 });
			}
		}
	};
}

// Makes everything in `want` (see plan) and puts it in dir. source: a file name
// or address that ffmpeg can read. opts: encoder (one of MAKERS), signal, env,
// log(text), debug(text) for details, onmethod(method), onprogress({ done, speed }) with done from 0 to 1
// and speed as a multiple of playing speed.
// Returns { versions: [{ file, size, width, height, bitrate }], stills }.
async function convert(source, info, want, dir, opts) {
	opts = opts || {};
	const { ffmpeg } = tools(opts.env);
	await emptyDir(dir);
	const usable = await choose(source, info, want, dir, opts);
	for(let i = 0; ; i++) {
		const method = usable[i];
		if(opts.onmethod) opts.onmethod(method);
		try {
			await run(ffmpeg, command(method, source, info, want, dir), { env: opts.env, signal: opts.signal, onstdout: follow(info, opts.onprogress), nice: true });
			return await collect(info, want, dir, opts);
		} catch(e) {
			if(e.missing || e.name === 'AbortError' || i + 1 >= usable.length) throw e;
			if(opts.log) opts.log(`${method.name} gave up: ${e.message}`);
			await emptyDir(dir);
		}
	}
}

async function collect(info, want, dir, opts) {
	const versions = [];
	for(const v of want.versions) {
		const file = path.join(dir, `${v.size}.mp4`);
		const made = await probe(file, opts);
		// A video that stops early would look complete to whoever watches it.
		if(made.duration < info.duration * 0.98 - 2)
			throw new ConvertError(`only ${Math.round(made.duration)} of ${Math.round(info.duration)} seconds could be converted`);
		versions.push({ file, size: v.size, width: made.width, height: made.height, bitrate: made.bitrate });
	}
	let stills = null;
	if(want.stills) {
		// One file for all pictures: article sizes have nothing to do with theirs.
		const { every, width, height } = want.stills, sizes = [];
		const file = path.join(dir, 'stills.jpgs');
		const out = await fs.promises.open(file, 'w');
		try {
			for(let i = 0; i === 0 || i * every < info.duration; i++) {
				const one = path.join(dir, `${String(i).padStart(5, '0')}.jpg`);
				const data = await fs.promises.readFile(one).catch(() => null);
				if(!data) break;
				await out.writeFile(data);
				sizes.push(data.length);
			}
			await out.sync();
		} finally {
			await out.close();
		}
		for(const n of await fs.promises.readdir(dir)) if(/^\d{5}\.jpg$/.test(n)) await fs.promises.rm(path.join(dir, n));
		if(sizes.length) stills = { file, every, width, height, sizes };
	}
	return { versions, stills };
}

// Copies a video as it is, but leaves out where and with what it was filmed, and
// puts the index first, so that playing starts sooner. info: see probe.
// opts: as for convert, with onprogress.
async function remux(source, out, info, opts) {
	opts = opts || {};
	const { ffmpeg } = tools(opts.env), none = ['', ':s', ':c'].flatMap(what => ['-map_metadata' + what, '-1']);
	// Only the picture and the sound: position tracks of drones and cameras stay out too.
	await run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', source,
		'-map', `0:${info.stream}`, '-map', '0:a?', ...none, '-c', 'copy', '-movflags', '+faststart', out],
	{ env: opts.env, signal: opts.signal, onstdout: follow(info, opts.onprogress) });
	const made = await probe(out, opts), about = await inspect(out);
	if(made.duration < info.duration * 0.98 - 2) throw new ConvertError(`only ${Math.round(made.duration)} of ${Math.round(info.duration)} seconds could be copied`);
	if(about && about.location) throw new ConvertError('the location is still in the copy');
}

// One picture as JPEG, at most `side` pixels wide or high: the video at a time in
// seconds, or a picture file if `at` is undefined. Nothing of what the source
// says about itself is kept, such as where it was taken.
async function picture(source, at, side, opts) {
	const { ffmpeg } = tools(opts && opts.env);
	const data = await run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...(at === undefined ? [] : ['-ss', String(at)]), '-i', source,
		'-map', '0:V:0', '-frames:v', '1', '-vf', `scale=w=iw*sar:h=ih,setsar=1,scale=w='min(${side},iw)':h='min(${side},ih)':force_original_aspect_ratio=decrease,format=yuvj420p`,
		'-c:v', 'mjpeg', '-q:v', '4', '-map_metadata', '-1', '-f', 'image2pipe', 'pipe:1'], { binary: true, timeout: 120000, env: opts && opts.env, signal: opts && opts.signal });
	if(!data.length) throw new ConvertError('no picture came out');
	return data;
}

module.exports = { version, probe, plan, picture, methods, command, choose, convert, remux, ConvertError, SIZES, MAKERS };
