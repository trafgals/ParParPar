"use strict";

// Uploading a video together with its small versions: converts, uploads the
// results, and posts the list that ties them to the original's link.

const fs = require('fs');
const path = require('path');
const links = require('./link');
const converter = require('./convert');
const versions = require('./versions');
const { looksLikeVideo } = require('./media');
const { upload, Placer } = require('./poster');

const DEFAULT = { sizes: [480], stills: true, everywhere: true, subtitles: true, encoder: 'auto' };

// Short articles and small groups for what is meant for slow connections: the
// first picture comes sooner, and a repair needs little extra data.
const layout = size => size <= 480 ? { cs: 128000, gs: 1, gp: 2 } : size <= 1080 ? { cs: 256000, gs: 8, gp: 3 } : { cs: 768000, gs: 16, gp: 4 };
const STILLS_LAYOUT = { cs: 64000, gs: 1, gp: 2 }, TEXT_LAYOUT = { cs: 64000, gs: 4, gp: 2 };

const workDir = file => file + '.dmid-small';

// Finds out what to make of a video: { info, want }. want.files are those next to it with subtitles,
// or next to opts.beside, if the source is only a copy of that.
async function prepare(source, settings, opts) {
	const info = await converter.probe(source, opts), want = converter.plan(info, settings);
	want.files = [];
	const near = (opts && opts.beside) || source;
	if(settings.subtitles !== false && !/^https?:/.test(near)) for(const s of await converter.beside(near)) {
		const { size, mtimeMs } = await fs.promises.stat(s.file);
		want.files.push(Object.assign(s, { size, mtimeMs }));
	}
	want.subtitles = want.subtitles.slice(0, versions.MAX_SUBTITLES);
	want.files = want.files.slice(0, versions.MAX_SUBTITLES - want.subtitles.length);
	return { info, want };
}
// Whether that is anything at all.
const isWorth = want => !!(want.versions.length || want.stills || want.subtitles.length || want.files.length);

// Makes and uploads what `prepare` proposed, and posts the list under `link`.
// What is done is kept in opts.dir, so that an interrupted run can go on.
//   source:   file name or address of the original, for ffmpeg
//   identity: tells whether the original is still the same, { size, mtimeMs }
//   name:     name of the original, from which the versions' names are made
//   conn:     see Placer; settings: { sizes, stills, encoder }
//   opts:     check(): throws if the original has changed since, which would not go with these versions,
//             dir, signal, log, debug, verify, onstep({ step, ... }), and what convert takes
async function addVersions(link, source, identity, name, { info, want }, conn, settings, opts) {
	const { dir, signal } = opts, log = opts.log || (() => {}), step = opts.onstep || (() => {});
	const stateFile = path.join(dir, 'state.json');
	const task = JSON.stringify({ link: links.format(link), identity, want });
	const save = async state => {
		await fs.promises.writeFile(stateFile + '.new', JSON.stringify(state), { mode: 0o600 });
		await fs.promises.rename(stateFile + '.new', stateFile);
	};
	let state = null;
	try { state = JSON.parse(await fs.promises.readFile(stateFile, 'utf8')); } catch(e) { /* not started, or not usable */ }
	if(!state || state.task !== task) {
		const made = await converter.convert(source, info, want, dir, {
			encoder: settings.encoder, methods: settings.methods, signal, log, debug: opts.debug, env: opts.env,
			onmethod: method => step({ step: 'convert', method, done: 0, speed: 0 }),
			onprogress: p => step(Object.assign({ step: 'convert' }, p))
		});
		for(const [n, { file, language, title, forced }] of (want.files || []).entries()) try {
			const text = await converter.subtitles(file, { signal, env: opts.env }), out = path.join(dir, `beside-${n}.vtt`);
			await fs.promises.writeFile(out, text);
			made.subtitles.push({ file: out, language, title, forced });
		} catch(e) {
			if(e.name === 'AbortError' || (signal && signal.aborted)) throw e;
			log(`These subtitles were left out: ${e.message}`);
		}
		if(opts.check) await opts.check();
		state = { task, made, list: null };
		await save(state);
	}

	const placer = new Placer(link, Object.assign({}, conn, { log, signal, priority: 0 }));
	let own = state.list && versions.parseList(state.list);
	if(!own) {
		const base = path.basename(name, path.extname(name)) || 'video';
		const send = async (file, dn, how) => {
			const linkFile = file + '.dmid';
			if(fs.existsSync(linkFile)) return links.parse((await fs.promises.readFile(linkFile, 'utf8')).trim());
			return (await upload(Object.assign({}, conn, how, {
				file, name: dn, linkFile, log, signal, verify: opts.verify, priority: 0, journal: undefined, restart: false,
				onprogress: p => step({ step: 'upload', name: dn, phase: p.phase, done: p.done / p.total })
			}))).link;
		};
		const { made } = state;
		const { audio } = info;
		own = { versions: [], stills: null, subtitles: [], original: { width: info.width, height: info.height, bitrate: info.bitrate, duration: Math.max(1, Math.round(info.duration)), audio } };
		// First, because they are small and nobody wants to wait for them.
		for(const [n, { file, language, title, forced }] of (made.subtitles || []).entries())
			own.subtitles.push({ language, title, forced, link: await send(file, `${base}-${n + 1}${language && '-' + language}.vtt`, TEXT_LAYOUT) });
		for(const v of made.versions)
			own.versions.push({ width: v.width, height: v.height, bitrate: v.bitrate, audio, link: await send(v.file, `${base}-${versions.label(v)}.mp4`, layout(v.size)) });
		if(made.stills) {
			const { every, width, height, sizes } = made.stills, at = [0];
			for(const n of sizes) at.push(at[at.length - 1] + n);
			own.stills = { every, width, height, at, link: await send(made.stills.file, `${base}-stills.jpgs`, STILLS_LAYOUT) };
		}
	}
	if(signal && signal.aborted) throw signal.reason;
	if(opts.check) await opts.check();
	step({ step: 'list' });
	// Versions of other sizes that were made before stay.
	const { text } = await versions.changeList(placer, before => {
		const others = before ? before.versions.filter(b => !own.versions.some(v => versions.label(v) === versions.label(b))) : [];
		return versions.formatList({ versions: [...own.versions, ...others].slice(0, versions.MAX_VERSIONS), stills: own.stills || (before && before.stills),
			subtitles: own.subtitles.length ? own.subtitles : before ? before.subtitles : [], original: own.original });
	});
	state.list = text;
	await save(state);
	// The files are no longer needed, but a resumed upload of the original must
	// know that this part is done.
	for(const n of await fs.promises.readdir(dir)) if(n !== 'state.json') await fs.promises.rm(path.join(dir, n));
	return versions.parseList(text);
}

// Like upload, but with small versions as well. `small` is what `prepare`
// returned together with the settings: { info, want, settings }. The original
// and its versions go up at the same time, the versions first where they compete.
// opts.workDir: where to keep what is being made, next to the original if not given.
// opts.onwatchable(text, list) is called once the versions can be watched.
// A problem with a version does not stop the upload: it is returned as smallError.
async function uploadVideo(opts, small) {
	const file = path.resolve(opts.file), dir = opts.workDir || workDir(file);
	const conn = { post: opts.post, read: opts.read, posting: opts.posting, rows: opts.rows, retryDelay: opts.retryDelay, verifyDelays: opts.verifyDelays, networkTries: opts.networkTries };
	let list = null, smallError = null;
	if(opts.restart) await fs.promises.rm(dir, { recursive: true, force: true });
	const result = await upload(Object.assign({}, opts, {
		alongside: async (link, identity, signal, check) => {
			try {
				list = await addVersions(link, file, identity, opts.name || path.basename(file), small, conn, small.settings,
					{ dir, signal, log: opts.log, debug: opts.debug, verify: opts.verify, onstep: opts.onstep, env: opts.env, check });
				if(opts.onwatchable) opts.onwatchable(links.format(link), list);
			} catch(e) {
				if(e.permanent || e.code === 'changed' || signal.aborted) throw e;
				smallError = e;
			}
		}
	}));
	await fs.promises.rm(dir, { recursive: true, force: true });
	return Object.assign(result, { list, smallError });
}

module.exports = { DEFAULT, prepare, isWorth, addVersions, uploadVideo, looksLikeVideo, workDir };
