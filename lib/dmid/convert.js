"use strict";

// Makes small versions of a video, and still pictures from it, with ffmpeg.
// Graphics hardware does the work where it can: every method is tried on a few
// seconds of the actual file, because what a computer supports depends on its
// graphics chip, its drivers, how ffmpeg was built and the file's own format.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { inspect, looksLikeVideo } = require('./media');
const { LIMITS } = require('./link');
const { oneLine, isSubtitles } = require('./text');
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,4}$/;

class ConvertError extends Error {
	constructor(message, extra) {
		super(message);
		this.name = 'ConvertError';
		Object.assign(this, extra);
	}
}

// Highest bitrate of each size (its shorter side, in pixels).
const SIZES = { 240: 350e3, 360: 600e3, 480: 750e3, 720: 2.5e6, 1080: 5e6, 1440: 8e6, 2160: 16e6 };
const AUDIO = 96e3, MORE_AUDIO = 64e3; // for the first sound track, and for each other one
const MAX_AUDIO = 8;      // so many sound tracks are kept
const EVERYWHERE = 1080;  // size of the version for a video that not everything can play
// Subtitles that are text. The others are pictures, which only players for discs can show.
const TEXTS = ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'];
// Two names for the same language, of which browsers know only the other one.
const LANGUAGES = { alb: 'sq', arm: 'hy', baq: 'eu', bur: 'my', chi: 'zh', cze: 'cs', dut: 'nl', fre: 'fr', geo: 'ka', ger: 'de', gre: 'el', ice: 'is', mac: 'mk', mao: 'mi', may: 'ms', per: 'fa', rum: 'ro', slo: 'sk', tib: 'bo', wel: 'cy' };
const KEY_SECONDS = 4;    // playback can start at every so many seconds
const STILL_SIDE = 240;   // longer side of a still picture
const MAKERS = ['auto', 'nvidia', 'intel', 'amd', 'vaapi', 'apple', 'software'];

const tools = env => {
	const ffmpeg = (env || process.env).DMID_FFMPEG || 'ffmpeg';
	return { ffmpeg, ffprobe: path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace('ffmpeg', 'ffprobe')) };
};

// What to tell of ffmpeg's errors. What went wrong comes first, then what followed from it (issue 139), but a
// damaged video can have any number of errors before the one that ended it. So: the first two and the last two.
function reason(early, late) {
	const lines = (early + (late ? '\n' + late : '')).split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
	const causes = lines.filter(l => !/Nothing was written into output file/.test(l)), all = causes.length ? causes : lines;
	return (all.length > 4 ? [...all.slice(0, 2), '…', ...all.slice(-2)] : all).join('; ');
}

// Runs a program to its end, and resolves to what it prints: text, or a Buffer
// with opts.binary. opts: timeout (ms), signal, onstdout(text), nice.
function run(cmd, args, opts) {
	opts = opts || {};
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: opts.env, signal: opts.signal, killSignal: 'SIGKILL' });
		let out = '', err = '', late = '', timer = null, timedOut = false, long = false;
		const parts = [];
		if(opts.nice && p.pid) try { os.setPriority(p.pid, 10); } catch(e) { /* only a courtesy */ }
		if(opts.timeout) timer = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, opts.timeout);
		if(opts.binary) p.stdout.on('data', d => parts.push(d));
		else p.stdout.setEncoding('utf8').on('data', d => {
			if(opts.onstdout) return opts.onstdout(d);
			if(long) return;
			out += d;
			if(opts.most && out.length > opts.most) { long = true; out = ''; p.kill('SIGKILL'); }
		});
		p.stderr.setEncoding('utf8').on('data', d => {
			if(err.length < 4000) err += d; else late = (late + d).slice(-4000);
		});
		p.on('error', e => {
			clearTimeout(timer);
			reject(e.code === 'ENOENT' ? new ConvertError(`${cmd} was not found: is ffmpeg installed, and on the PATH?`, { missing: true }) : e);
		});
		p.on('close', code => {
			clearTimeout(timer);
			if(long) return reject(new ConvertError(`${cmd} gave more than ${opts.most} characters`, { long }));
			if(code === 0) return resolve(opts.binary ? Buffer.concat(parts) : out);
			reject(new ConvertError(timedOut ? `${cmd} took too long` : `${cmd} failed: ${reason(err, late) || `code ${code}`}`));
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

// The usual short name of a language, or '' if it is none: "eng" becomes "en".
function language(name) {
	if(typeof name !== 'string' || !LANGUAGE.test(name) || /^(und|mis|mul|zxx)$/i.test(name)) return '';
	try { return LANGUAGES[name.toLowerCase()] || Intl.getCanonicalLocales(name)[0]; } catch(e) { return ''; }
}
const about = s => ({ language: language(s.tags && s.tags.language), title: oneLine(String((s.tags && s.tags.title) || '')).slice(0, 200) });

// How a video in HDR says what its numbers mean, or null if it is an ordinary one.
const HDR = ['smpte2084', 'arib-std-b67']; // HDR10 and Dolby Vision, and HLG
const known = name => name && !/^(unknown|unspecified|reserved)$/.test(name) ? name : null;
const brightness = video => HDR.includes(video.color_transfer)
	? { transfer: video.color_transfer, primaries: known(video.color_primaries), matrix: known(video.color_space), range: known(video.color_range) } : null;

// The filters that make ordinary colours of HDR, in normal memory. Small versions have 8 bits and are for screens of
// any kind: without this, those that do not know HDR show them grey and dull. White on paper has 203 nits in HDR (ITU-R
// BT.2408) and becomes nearly the brightest white; what shines more than that gets the rest. What the video does not
// say about itself is filled in, because zscale refuses to guess: for what comes in and for what goes out.
// colour: 444 if width or height can be odd, which zscale does not take otherwise.
function ordinary({ primaries, matrix, range }, colour = 420) {
	return `format=yuv${colour}p10le,zscale=t=linear:npl=203` + (primaries ? '' : ':pin=bt2020:p=bt2020') + (matrix ? '' : ':min=bt2020nc:m=bt2020nc') + (range ? '' : ':rin=tv') +
		`,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.6:desat=0:peak=4.926,zscale=t=bt709:m=bt709:r=tv,format=yuv${colour}p` +
		',sidedata=delete:type=MASTERING_DISPLAY_METADATA,sidedata=delete:type=CONTENT_LIGHT_LEVEL';
}
// The end of a scale filter for a JPEG: whoever shows one expects the colours to be stored as in old TV, not as in HD.
const JPEG = 'out_color_matrix=bt601,format=yuvj420p';
// Some builds of ffmpeg come without zscale. Then HDR stays as it is, and is marked as such.
const abilities = new Map();
async function canTranslate(opts) {
	const { ffmpeg } = tools(opts && opts.env);
	if(!abilities.has(ffmpeg)) abilities.set(ffmpeg, / zscale /.test(await run(ffmpeg, ['-hide_banner', '-filters'], { timeout: 30000, env: opts && opts.env })));
	return abilities.get(ffmpeg);
}

// What is in a video. Rejects if there is no picture in it that ffmpeg can read.
async function probe(source, opts) {
	const { ffprobe } = tools(opts && opts.env);
	const text = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', source], { timeout: 120000, env: opts && opts.env, signal: opts && opts.signal });
	const { streams, format } = JSON.parse(text);
	const video = (streams || []).find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
	const audio = (streams || []).filter(s => s.codec_type === 'audio');
	if(!video || !video.width || !video.height || !video.codec_name) throw new ConvertError('ffmpeg finds no picture it can read in this file');
	const duration = lasts(format, video);
	if(!duration) throw new ConvertError('ffmpeg cannot tell how long this video is');
	const aspect = fraction((video.sample_aspect_ratio || '').replace(':', '/')) || { num: 1, den: 1 };
	let width = Math.round(video.width * aspect.num / aspect.den), height = video.height;
	const turned = (video.side_data_list || []).find(d => d.rotation !== undefined);
	if(turned && Math.abs(Math.round(turned.rotation / 90)) % 2) [width, height] = [height, width];
	return {
		width, height, duration, codec: video.codec_name, pixels: video.pix_fmt, hdr: brightness(video),
		stream: video.index || 0, // a cover picture can come before it
		fps: fraction(video.avg_frame_rate) || fraction(video.r_frame_rate) || { num: 25, den: 1 },
		channels: audio.length ? audio[0].channels || 2 : 0,
		// code: the language as files have to call it
		audio: audio.slice(0, MAX_AUDIO).map(a => {
			const code = String((a.tags || {}).language || '').toLowerCase();
			return Object.assign(about(a), { channels: a.channels || 2, code: /^[a-z]{3}$/.test(code) ? code : 'und' });
		}),
		subtitles: (streams || []).filter(s => s.codec_type === 'subtitle').map(s => Object.assign(about(s), { stream: s.index, text: TEXTS.includes(s.codec_name), forced: !!(s.disposition && s.disposition.forced) })),
		// Whether browsers, phones and TVs can all play it as it is.
		common: /mp4/.test(format.format_name) && video.codec_name === 'h264' && /^yuvj?420p$/.test(video.pix_fmt) && audio.every(a => ['aac', 'mp3'].includes(a.codec_name)),
		tags: Object.assign({}, format.tags),
		bitrate: Math.round(Number(format.size) * 8 / duration) || Number(format.bit_rate) || 0
	};
}

// In seconds, or 0. ffprobe can say "N/A" for the file, and still know it of what is in it.
const lasts = (...all) => all.map(of => Number(of.duration)).find(d => d > 0) || 0;

// What is in a sound file: { duration, tags, picture, cover }, with whether it brings a cover
// along, and as which stream. Rejects if ffmpeg hears nothing in it.
async function listen(source, opts) {
	const { ffprobe } = tools(opts && opts.env);
	const text = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', source], { timeout: 120000, env: opts && opts.env, signal: opts && opts.signal });
	const { streams, format } = JSON.parse(text), sound = (streams || []).find(s => s.codec_type === 'audio'), duration = sound ? lasts(format, sound) : 0;
	if(!duration) throw new ConvertError('ffmpeg finds no sound it can play in this file');
	// Ogg files keep them with the sound, all others with the file.
	const cover = streams.find(s => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic);
	return { duration, tags: Object.assign({}, sound.tags, format.tags), picture: !!cover, cover: cover && cover.index };
}

const even = n => Math.max(2, Math.round(n / 2) * 2);

// Which versions are worth making of a video: sizes below its own, or its own
// size if that takes far fewer bits. If not everything can play the original, also one
// in its own size, or 1080p if that is less, unless opts.everywhere is false. Still
// pictures come with those, or alone if no size is asked for.
// Returns { versions, stills, subtitles }, the last being the streams with text.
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
	const best = even(Math.min(side, EVERYWHERE));
	if(opts.everywhere !== false && info.common === false && !versions.some(v => Math.min(v.width, v.height) >= best)) {
		const most = Object.keys(SIZES).map(Number).find(s => s >= best);
		// H.264 needs more bits than what is newer, but no more than twice as many.
		versions.push({ size: best, width: even(info.width * best / side), height: even(info.height * best / side), maxrate: Math.min(SIZES[most], Math.max(SIZES[240], Math.round(info.bitrate * 2) || Infinity)) });
	}
	const long = Math.max(info.width, info.height);
	const scale = Math.min(1, STILL_SIDE / long);
	// One every 10 seconds, but at least 20 (if there are 20 seconds) and at most 2,000 in all.
	const every = info.duration < 200 ? Math.max(1, Math.floor(info.duration / 20)) : Math.max(10, Math.ceil(info.duration / 2000));
	return {
		versions,
		stills: opts.stills && (versions.length || !opts.sizes.length) ? { every, width: even(info.width * scale), height: even(info.height * scale) } : null,
		subtitles: opts.subtitles === false ? [] : (info.subtitles || []).filter(s => s.text).map(({ stream, language, title, forced }) => ({ stream, language, title, forced }))
	};
}

// The ways to do it, in order of preference. Each has the options that go before
// the input, a filter that scales (and converts to 8 bits), one that brings
// pictures back into normal memory, one that hands them to the encoder, and the
// encoder's options. The first way of each kind (but AMD's) keeps the pictures on
// the chip all the time. The last lets the processor scale, and also decode if the chip
// does not know the format. spare: only if no other graphics hardware works.
//
// What is made has few bits and is small, so the chip spends its time on reading the original, and better
// encoding costs next to nothing. Only options that the GeForce GTX 10 and Radeon cards of any age know, or that
// ffmpeg leaves out for those that do not: a wrong one means that the card is not used at all.
function methods(maker, platform, devices) {
	const soft = (w, h) => `scale=${w}:${h},format=yuv420p`;
	const all = [];
	const add = (kind, name, codec, ways) => {
		if(maker === 'auto' || maker === kind) for(const w of ways) all.push(Object.assign({ kind, name, codec, down: '', up: '', scale: soft, input: [] }, w));
	};
	if(platform !== 'darwin') {
		add('nvidia', 'NVIDIA graphics', ['h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-spatial-aq', '1'], [
			{ input: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-extra_hw_frames', '3'], scale: (w, h) => `scale_cuda=${w}:${h}:format=yuv420p`, down: 'hwdownload,format=yuv420p,' },
			{ input: ['-hwaccel', 'cuda'] }
		]);
		add('intel', 'Intel graphics', ['h264_qsv', '-preset', 'veryfast'], [
			{ input: ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-extra_hw_frames', '3'], scale: (w, h) => `vpp_qsv=w=${w}:h=${h}:format=nv12`, down: 'hwdownload,format=nv12,' },
			{ input: ['-hwaccel', 'auto'], up: 'format=nv12' }
		]);
	}
	if(platform === 'win32') {
		// The pictures come back from the card to be scaled. Everything that keeps them there was tried on a Radeon RX 9070 XT
		// and on the graphics in a Ryzen, with ffmpeg 8.1.1 and 9.0.2 (issue 139): vpp_amf and scale_d3d11 refuse the
		// pictures of -hwaccel d3d11va, and -hwaccel amf works for two seconds but crashes in longer videos.
		add('amd', 'AMD graphics', ['h264_amf', '-usage', 'transcoding', '-quality', 'balanced', '-rc', 'vbr_peak', '-vbaq', '1'], [
			{ input: ['-hwaccel', 'd3d11va'], up: 'format=nv12' }
		]);
		// Every ffmpeg needs an NVIDIA driver of a certain age, and for older cards there are no newer ones: the last for a GTX 10 is
		// 580, while ffmpeg 9 wants 610. Windows itself can still use such a card, and those of other makers.
		for(const kind of maker === 'auto' ? ['windows'] : ['nvidia', 'intel', 'amd'])
			add(maker === 'auto' ? 'auto' : kind, 'graphics hardware (through Windows)', ['h264_mf', '-hw_encoding', '1', '-rate_control', 'pc_vbr'], [{ kind, input: ['-hwaccel', 'auto'], up: 'format=nv12', spare: true }]);
	}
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

const textOutput = (stream, file) => ['-map', stream, '-c:s', 'webvtt', '-map_metadata', '-1', '-f', 'webvtt', file];

// ffmpeg's arguments for making everything in one pass, so that the original has
// to be decoded only once: the largest version is made from it, and each smaller
// one from the one before.
function command(method, source, info, want, dir, clip) {
	const rate = Math.ceil(info.fps.num / info.fps.den / 30.5);
	const fps = info.fps.num / info.fps.den / rate;
	const chains = [], outputs = [], translate = info.hdr && info.hdr.translate ? ordinary(info.hdr) : '';
	let from = `[0:${info.stream}]` + (rate > 1 ? `fps=${info.fps.num}/${info.fps.den * rate},` : '');
	want.versions.slice().reverse().forEach((v, i, list) => {
		const more = i < list.length - 1 || want.stills;
		const up = method.up ? method.up + ',' : '';
		const scale = i || !translate ? method.scale(v.width, v.height) : `scale=${v.width}:${v.height},${translate}`; // the others are made from it
		chains.push(`${from}${scale},setsar=1` + (more ? `,split[a${i}][b${i}];[a${i}]` : ',') + `${up}null[v${i}]`);
		from = `[b${i}]`;
		const software = method.kind === 'software';
		const sounds = (info.audio || []).flatMap((a, n) => [...(n ? ['-map', `0:a:${n}`, `-b:a:${n}`, String(MORE_AUDIO), `-disposition:a:${n}`, '0'] : []), `-metadata:s:a:${n}`, `language=${a.code}`]);
		outputs.push('-map', `[v${i}]`, '-map', '0:a:0?', '-c:v', ...method.codec,
			...(software ? [] : ['-b:v', String(v.maxrate * 0.8)]), '-maxrate', String(v.maxrate), '-bufsize', String(v.maxrate * 2),
			'-g', String(Math.max(1, Math.round(fps * KEY_SECONDS))),
			'-c:a', 'aac', '-b:a', String(AUDIO), ...((info.audio || [info]).some(a => a.channels > 2) ? ['-ac', '2'] : []), ...sounds,
			// Leaves out where and with what it was filmed.
			'-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', path.join(dir, `${v.size}.mp4`));
	});
	if(want.stills) {
		const s = want.stills;
		// Picture n is what is on screen at n * every seconds.
		chains.push(`${from}fps=1/${s.every}:start_time=0:round=up,${method.down}${translate && !want.versions.length ? `scale=${s.width}:${s.height},${translate},` : ''}scale=${s.width}:${s.height}:${JPEG}[s]`);
		outputs.push('-map', '[s]', '-c:v', 'mjpeg', '-q:v', '6', '-map_metadata', '-1', '-f', 'image2', '-start_number', '0', path.join(dir, '%05d.jpg'));
	}
	// Not for a sample: two seconds may have none.
	if(!clip) for(const s of want.subtitles || []) outputs.push(...textOutput(`0:${s.stream}`, path.join(dir, `${s.stream}.vtt`)));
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
// For a folder full of videos from the same camera, this is only done once.
const chosen = new Map(), trying = new Map(), CHOSEN = 3600000;
const sortOf = (info, want, opts) => JSON.stringify([tools(opts.env).ffmpeg, opts.encoder, info.codec, info.pixels, info.width, info.height, info.fps, info.hdr, want.versions, !!want.stills]);
async function choose(source, info, want, dir, opts) {
	const sort = sortOf(info, want, opts);
	while(!opts.methods && trying.has(sort)) await trying.get(sort);
	const mine = tryAll(source, info, want, dir, opts, sort);
	if(opts.methods) return mine;
	trying.set(sort, mine.then(() => {}, () => {}).then(() => trying.delete(sort)));
	return mine;
}
async function tryAll(source, info, want, dir, opts, sort) {
	const { ffmpeg } = tools(opts.env), before = chosen.get(sort);
	// HDR is translated by the processor, so those pictures cannot stay on the chip.
	const list = (opts.methods || methods(opts.encoder || 'auto', process.platform, vaapiDevices())).filter(m => !(info.hdr && info.hdr.translate && m.down));
	if(list.length === 1) return list;
	if(!opts.methods && before && Date.now() - before.time < CHOSEN) return before.good;
	const clip = { at: Math.max(0, Math.floor(info.duration / 2) - 1), seconds: 2 };
	const good = [], problems = [];
	for(const m of list) {
		if(m.spare && good.some(g => g.kind !== 'software')) continue;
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
	good.sort((a, b) => a.ms * (a.kind === 'software' ? 1.5 : 1) - b.ms * (b.kind === 'software' ? 1.5 : 1));
	if(chosen.size > 100) chosen.clear();
	if(!opts.methods) chosen.set(sort, { time: Date.now(), good });
	return good;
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
// Returns { versions: [{ file, size, width, height, bitrate }], stills, subtitles }.
async function convert(source, info, want, dir, opts) {
	opts = opts || {};
	const { ffmpeg } = tools(opts.env);
	await emptyDir(dir);
	if(!want.versions.length && !want.stills) {
		const texts = want.subtitles.flatMap(s => textOutput(`0:${s.stream}`, path.join(dir, `${s.stream}.vtt`)));
		if(texts.length) await run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', source, ...texts], { env: opts.env, signal: opts.signal, onstdout: follow(info, opts.onprogress), nice: true });
		return { versions: [], stills: null, subtitles: await texted(want, dir) };
	}
	if(info.hdr) info = Object.assign({}, info, { hdr: Object.assign({}, info.hdr, { translate: await canTranslate(opts) }) });
	if(info.hdr && !info.hdr.translate && opts.log) opts.log('This ffmpeg has no "zscale": the small version of this HDR video will look dull on screens without HDR');
	// Still pictures alone have nothing to do for a chip that encodes video.
	const usable = want.versions.length ? await choose(source, info, want, dir, opts) : methods('software');
	for(let i = 0; ; i++) {
		const method = usable[i];
		if(opts.onmethod) opts.onmethod(method);
		try {
			await run(ffmpeg, command(method, source, info, want, dir), { env: opts.env, signal: opts.signal, onstdout: follow(info, opts.onprogress), nice: true });
			return await collect(info, want, dir, opts);
		} catch(e) {
			if(e.missing || e.name === 'AbortError') throw e;
			chosen.delete(sortOf(info, want, opts));
			if(i + 1 >= usable.length) {
				if(!(want.subtitles || []).length) throw e;
				// It may be their fault, and then the rest is still worth having.
				if(opts.log) opts.log(`Leaving the subtitles out: ${e.message}`);
				return convert(source, info, Object.assign({}, want, { subtitles: [] }), dir, opts);
			}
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
	return { versions, stills, subtitles: await texted(want, dir) };
}
// The subtitles that have anything in them.
async function texted(want, dir) {
	const all = [];
	for(const { stream, language, title, forced } of want.subtitles || []) {
		const file = path.join(dir, `${stream}.vtt`), { size } = await fs.promises.stat(file).catch(() => ({ size: 0 }));
		if(size && size <= LIMITS.maxSubtitles && isSubtitles(await fs.promises.readFile(file, 'utf8'))) all.push({ file, language, title, forced });
	}
	return all;
}
// Turns a file with subtitles, such as film.en.srt, into WebVTT. Returns the text.
async function subtitles(file, opts) {
	const { ffmpeg } = tools(opts && opts.env), data = await fs.promises.readFile(file);
	let old = false;
	// Older ones are often not UTF-8.
	try { new TextDecoder('utf-8', { fatal: true }).decode(data); } catch(e) { old = !/^(\xff\xfe|\xfe\xff)/.test(data.toString('latin1', 0, 2)); }
	const text = await run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...(old ? ['-sub_charenc', 'CP1252'] : []), '-i', file, '-map', '0:s:0', '-map_metadata', '-1', '-f', 'webvtt', 'pipe:1'],
		{ timeout: 60000, env: opts && opts.env, signal: opts && opts.signal, most: LIMITS.maxSubtitles }).catch(e => { throw e.long ? new ConvertError(`${path.basename(file)} is too large`) : e; });
	if(!isSubtitles(text)) throw new ConvertError(`${path.basename(file)} has no subtitles in it`);
	if(Buffer.byteLength(text) > LIMITS.maxSubtitles) throw new ConvertError(`${path.basename(file)} is too large`);
	return text;
}

// Files with subtitles that belong to a video by their name: film.srt, film.en.srt, film.en.forced.vtt …
// Returns [{ file, language, title, forced }].
async function beside(video) {
	const dir = path.dirname(video), base = path.basename(video, path.extname(video)), out = [];
	const names = (await fs.promises.readdir(dir).catch(() => [])).sort(), begins = (name, start) => name.toLowerCase().startsWith(start.toLowerCase() + '.');
	// "film.part 2.srt" belongs to "film.part 2.mp4" if there is one, and not to "film.mp4".
	const others = names.filter(n => looksLikeVideo(n) && path.extname(n) && begins(n, base)).map(n => path.basename(n, path.extname(n))).filter(n => n.length > base.length);
	for(const name of names) {
		if(!/\.(srt|vtt|ass|ssa)$/i.test(name) || !begins(name, base) || others.some(o => begins(name, o))) continue;
		const words = name.slice(base.length + 1).split('.').slice(0, -1).filter(Boolean);
		const forced = words.some(w => /^forced$/i.test(w)), known = words.find(w => /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(w) && language(w) && !/^(sdh|cc|hi|forced)$/i.test(w));
		out.push({ file: path.join(dir, name), language: language(known), title: words.filter(w => w !== known && !/^forced$/i.test(w)).join(' '), forced });
	}
	return out;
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
// at: where in the video, in seconds. opts.stream: which one of a sound file its cover is
async function picture(source, at, side, opts) {
	const { ffmpeg } = tools(opts && opts.env), { hdr } = at === undefined ? {} : await probe(source, opts).catch(() => ({}));
	const colours = hdr && await canTranslate(opts) ? ordinary(hdr, 444) + ',' : '';
	const data = await run(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...(at === undefined ? [] : ['-ss', String(at)]), '-i', source,
		'-map', opts && opts.stream !== undefined ? `0:${opts.stream}` : '0:V:0', '-frames:v', '1', '-vf', `scale=w=iw*sar:h=ih,setsar=1,scale=w='min(${side},iw)':h='min(${side},ih)':force_original_aspect_ratio=decrease,${colours}scale=${JPEG}`,
		'-c:v', 'mjpeg', '-q:v', '4', '-map_metadata', '-1', '-f', 'image2pipe', 'pipe:1'], { binary: true, timeout: 120000, env: opts && opts.env, signal: opts && opts.signal });
	if(!data.length) throw new ConvertError('no picture came out');
	return data;
}
// The cover that a sound file brings along, or '' if there is none.
async function attached(file, side, opts) {
	const { picture: there, cover } = await listen(file, opts);
	return there ? picture(file, undefined, side, Object.assign({}, opts, { stream: cover })) : '';
}

module.exports = { version, probe, listen, plan, picture, attached, methods, command, choose, convert, remux, subtitles, beside, language, ConvertError, SIZES, MAKERS };
