#!/usr/bin/env node
"use strict";

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { parseArgs } = require('util');
const { spawn } = require('child_process');
const dmid = require('../lib/dmid');

const HELP = `dmid - post large media to Usenet and stream it back from one link

  dmid setup                 enter your news server details
  dmid test-server           check that the server works for this, with one test article
  dmid post <file>...        upload files and print their links
  dmid play [<link>]         watch in a browser or video player
  dmid get <link>            download the whole file
  dmid drive <library>...    show libraries as a drive that every program can read
  dmid check <link>          see whether an upload is still complete
  dmid heal <link> [<file>]  re-post missing articles while they can be rebuilt. With
                             the original file, all of them can be
  dmid preview <link> [<file>]
                             add small versions to a video that was posted without
  dmid rows <link> [<file>]  add extra repair data to an upload that has none
  dmid info <link>           explain a link, without connecting

Many files behind one link, with titles, covers and details:
  dmid library new <library>            start a library: a file that describes it
  dmid library add <library> <file>...  add files that are uploaded, or change
                                        what is said about them
  dmid library folder <library> <folder>...
                                        add whole folders with everything in them, also
                                        millions of small files. publish uploads them,
                                        and later whatever has changed in them
  dmid library move <library> <file or folder>...
                                        upload them from where they are, check that
                                        everything can be read back, and only then
                                        delete them here. They stay in the library
  dmid library inbox <library> <folder> watch a folder, and move whatever you put there.
                                        It runs until you stop it with Ctrl+C
  dmid library remove <library> <file, title or folder>...
  dmid library export <library> <table.csv>
  dmid library import <library> <table.csv>
                                        edit titles and details in a spreadsheet
  dmid library publish <library>        post it, or what has changed, and print
                                        its link, which always stays the same
  dmid library show <link> [<folder>]   list what is in a library, or in one of its
                                        folders
  dmid library give <library> <name>... give people links of their own, which can be
                                        stopped one by one, and print them
  dmid library people <library>         list these people and their links
  dmid library stop <library> <name>... no more updates for these people. What they
                                        have seen already they can still open

Your own devices: the same "continue watching" and libraries on all of them, through
encrypted notes on Usenet. Off until you connect them.
  dmid devices                          show how things stand
  dmid devices connect [<link>]         connect this computer with a link from another
                                        device, or without one begin and print the link
  dmid devices look                     read and post notes now
  dmid devices send <link>              put a film or a library at the top of your TV
  dmid devices disconnect               keep to this computer from now on

<link> is the magnet:?xt=urn:dmid:... text, or a .dmid file that holds it. play,
check, heal and info also take the link of a library, or its file.

post
  --name <name>              file name to put in the link (default: the file's own)
  --parity <n>               repair articles per group (default 4: any 4 of each
                             group's articles can go missing; adds about 6%)
  --rows <percent>           extra repair data across the groups (default 1: any 1% of
                             the upload can go missing, even all in one piece; 0: none).
                             Uploads of less than 10 groups get none by default
  --group-size <n>           data articles per group (default 64)
  --chunk-size <bytes>       data per article (default 768000)
  --groups <a,b>             newsgroups to post to, instead of the configured ones
  --restart                  forget an unfinished upload of this file and start over
  --no-verify                skip checking that every article arrived
  --library <library>        add the files to this library and publish it

library new, library add, and post with --library
  --title <title>            title to show
  --cover <picture>          picture to show. For a video also a time in it, such
                             as 1:30, or none (default: a picture from the video,
                             or the one inside a sound file)
  --detail <name=value>      anything else, such as "Species=Cassowary". Can be
                             repeated
  --category <category>      tv, movies, music or other, if it is not to be where the
                             kind of file says: sounds are music, videos of a series
                             TV, all others movies, and everything else other
  --no-guess                 do not take the title, series, artist, album, date and
                             more from the file, its name and an .nfo file next to it
  --places                   also say where it was filmed, if the file knows.
                             Everybody who can open the library can see that

library publish
  --restart                  make all covers again, upload everything in its folders
                             again, and post the list also if nothing has changed
  --keep-folders             do not look for changes in its folders

library folder, library move, library inbox
  --name <name>              what the folder is called in the library

library remove
  --forget                   take out a folder although it was moved into the
                             library, so that its files may be nowhere else

library stop, library give
  --shared                   stop the one link that is the same for everybody, so that
                             only people with links of their own get updates, or
                             bring it back

post, preview: small versions of a video for slow connections, in the same link.
Needs ffmpeg. Uses the graphics chip where that works.
  --sizes <a,b>              which to make, of ${Object.keys(dmid.convert.SIZES).join(', ')}
                             (default 480; none leaves out all of these)
  --no-stills                leave out the strip of still pictures
  --no-everywhere            make no extra version, up to 1080p, of videos that not
                             every browser, phone and TV can play
  --no-subtitles             leave out the subtitles in the video and next to it
  --encoder <name>           ${dmid.convert.MAKERS.join(', ')}

play, get
  --quality <name>           480p for example, smallest, or original. By default
                             the page picks what the connection can carry, and
                             get downloads the original

play
  --port <n>                 port of the local web server (default: any free one)
  --listen <address>         let other computers connect, for example 0.0.0.0
  --private                  do not remember what is watched, nor show it. Always so
                             with --listen
  --player <command>         start this player, for example mpv or vlc
  --open                     open the page in the default browser

get
  -o, --output <path>        where to save (default: the name in the link)

drive
  --at <place>               a drive letter on Windows, such as X:, elsewhere an empty
                             folder (default: a free letter, or DMID in your home folder)
  --write                    of a library that you name by its file: also move into it
                             whatever you put into its folders on the drive. It is
                             uploaded, read back and then deleted on this computer
  --buffer <folder>          where such files wait until they are uploaded (default:
                             beside the library file)

  --name <name>              name of the drive (default DMID)
  On Windows this needs WinFsp - Windows File System Proxy, Copyright (C) Bill
  Zissimopoulos, https://github.com/winfsp/winfsp. Free: winget install WinFsp.WinFsp

check, heal
  --full                     download and check everything, not just ask if it exists

rows
  --rows <percent>           as for post

Everywhere
  --config <file>            settings file (default: ${dmid.config.defaultPath(process.env)})
  -v, --verbose              say more about what is going on
  -h, --help                 show this text

For whoever gives these programs to others (docs/dmid/README.md, "Updates"):
  dmid release <library> <package>...   post new versions of the apps, signed, in a
                                        library that the apps look into

Settings can also come from DMID_HOST, DMID_PORT, DMID_TLS, DMID_USER, DMID_PASS,
DMID_CONNECTIONS, DMID_GROUPS and DMID_FROM. Guide: docs/dmid/README.md
`;

class UsageError extends Error {}

const size = n => {
	const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
	let i = 0;
	while(n >= (i ? 999.95 : 1000) && i < units.length - 1) { n /= 1000; i++; } // not "1000.0 kB"
	return (i ? n.toFixed(n < 9.995 ? 2 : 1) : n) + ' ' + units[i];
};
const number = n => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
const count = n => `${number(n)} ${n === 1 ? 'file' : 'files'}`;
const duration = s => s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;

// One status line on a terminal, an occasional plain line elsewhere.
const status = {
	live: process.stderr.isTTY, shown: false, last: 0,
	show(text, final) {
		const now = Date.now();
		if(!final && now - this.last < (this.live ? 200 : 30000)) return;
		this.last = now;
		if(this.live) process.stderr.write('\r\x1b[K' + text + (final ? '\n' : ''));
		else process.stderr.write(text + '\n');
		this.shown = this.live && !final;
	},
	log(text) {
		process.stderr.write((this.shown ? '\r\x1b[K' : '') + text + '\n');
		this.shown = false;
	}
};

function wholeNumber(opts, name) {
	if(opts[name] === undefined) return undefined;
	if(!/^\d{1,15}$/.test(opts[name])) throw new UsageError(`--${name} should be a whole number`);
	return Number(opts[name]);
}

// Reads the link of a file or of a library.
const alsoFor = new WeakMap(); // link of a library, from its file -> the links of the other people
function readAny(arg) {
	if(!arg) throw new UsageError('This command needs a link or a .dmid file');
	if(!/^magnet:/i.test(arg)) {
		let text;
		try { text = fs.readFileSync(arg, 'utf8'); } catch(e) {
			throw new UsageError(`"${arg}" is neither a DMID link nor a file that can be read. Put quotes around links: they contain "&"`);
		}
		if(dmid.curate.isLibraryFile(text)) {
			const lib = dmid.curate.parseFile(text, arg), [first, ...rest] = dmid.curate.readersOf(lib);
			if(!first) throw new UsageError(`Nobody can see the library in ${arg}: its shared link is stopped, and no person has a link of their own`);
			alsoFor.set(first.link, rest);
			return first.link;
		}
		if(text.length > 16384) throw new UsageError(`${arg} is not a .dmid file`);
		// An unfinished upload's journal starts with the link too, but the
		// upload is not complete, so do not accept it here.
		arg = text.trim().split('\n')[0];
	}
	return dmid.link.parseEither(arg);
}
function readLink(arg) {
	const link = readAny(arg);
	if(link.library) throw new UsageError('This is a library, and this command works with one file. "dmid library show" lists the files in it, with the link of each');
	return link;
}

// What --title, --cover and --detail say.
function description(opts) {
	const details = {};
	for(const d of opts.detail || []) {
		const at = d.indexOf('=');
		const name = d.slice(0, at).trim(), value = d.slice(at + 1).trim();
		if(at < 0 || !name) throw new UsageError(`--detail should look like "Species=Cassowary", not "${d}"`);
		details[name] = Object.hasOwn(details, name) ? [].concat(details[name], value) : value;
	}
	return { title: opts.title, cover: opts.cover, category: opts.category, details, about: opts['no-guess'] ? null : { places: opts.places } };
}

const cleanup = [], beforeEnd = []; // the second kind takes a moment, and needs the connections

function connect(opts, wantPosting) {
	const conf = dmid.config.load({ file: opts.config });
	if(opts.sizes !== undefined || opts['no-stills'] || opts['no-everywhere'] || opts['no-subtitles'] || opts.encoder !== undefined) {
		const small = Object.assign({}, conf.small || { sizes: [] });
		if(opts.sizes !== undefined) small.sizes = opts.sizes === 'none' ? [] : opts.sizes.split(',').map(s => s.trim().replace(/p$/i, ''));
		for(const name of ['stills', 'everywhere', 'subtitles']) if(opts[`no-${name}`]) small[name] = false;
		if(opts.encoder !== undefined) small.encoder = opts.encoder;
		try { conf.small = opts.sizes === 'none' ? null : dmid.config.checkSmall(small); } catch(e) { throw new UsageError(e.message.replace(/^small\./, '--')); }
	}
	if(!conf.servers.length) throw new UsageError('No news server is set up yet. Run: dmid setup');
	const onlog = m => opts.verbose && status.log(m);
	const pool = (server, o) => {
		const p = new dmid.Pool(server, Object.assign({ onlog }, o));
		cleanup.push(() => p.close());
		return p;
	};
	// Give up on a server that stops answering sooner when someone is watching.
	const reading = s => pool(s, { timeout: 20000, maxConnectFailures: conf.servers.length > 1 ? 3 : 6 });
	if(!wantPosting) return { read: conf.servers.map(reading), conf, log: onlog };

	if(opts.groups) conf.posting = dmid.config.checkPosting({ from: conf.posting.from, groups: opts.groups.split(',').map(s => s.trim()) });
	if(!conf.posting.groups.length)
		throw new UsageError('No newsgroup to post to. Add one to the settings (post.groups) or use --groups');
	const real = dmid.config.realSender(conf.posting.from);
	if(real) status.log(`Note: every article that you post carries "${real}" as its sender, and everybody on Usenet can read that. To change it: post.from in the settings.`);
	const target = conf.servers.find(s => s.post) || conf.servers[0];
	// An upload can run for days: ride out network outages of up to about 20 minutes.
	const post = pool(target, { timeout: 120000, maxConnectFailures: 45, maxTries: 20, onlog: m => status.log(m) });
	// Read through the same connections: a second pool for this server would
	// go over the number that the account allows.
	const read = conf.servers.map(s => s === target ? post : reading(s));
	return { read, post, posting: conf.posting, conf, log: onlog };
}

function progressLine(phaseNames, bytesPerArticle, more) {
	const start = Date.now();
	let base = null;
	return p => {
		if(!base || base.phase !== p.phase) base = { phase: p.phase, done: Math.max(0, p.done - 1), at: Date.now() };
		const rate = (p.done - base.done) / Math.max(0.001, (Date.now() - base.at) / 1000);
		const left = rate > 0 ? (p.total - p.done) / rate : 0;
		let text = `${phaseNames[p.phase] || p.phase}: ${(p.done / Math.max(1, p.total) * 100).toFixed(1)}% (${p.done} of ${p.total})`;
		if(p.done < p.total && Date.now() - start > 3000) {
			if(bytesPerArticle && p.phase === 'post') text += `, ${size(rate * bytesPerArticle)}/s`;
			text += `, ${duration(left)} left`;
		}
		status.show(text + (more ? more() : ''), p.done === p.total);
	};
}

const versionName = v => dmid.versions.label(v) + ' version';
const listNames = names => names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];

// Decides on the small versions of a video. Returns null if there are to be
// none; problems only matter if the user asked for versions explicitly.
async function planVersions(source, conf, asked, signal) {
	const settings = conf.small;
	if(!settings) return null;
	let plan;
	try {
		plan = await dmid.small.prepare(source, settings, { signal });
	} catch(e) {
		if(asked || e.name !== 'ConvertError') throw e;
		status.log(e.missing ? 'Note: ffmpeg is not installed, so this upload gets no small version. On a slow connection it may not be watchable.'
			: `Note: this upload gets no small version: ${e.message}`);
		return null;
	}
	const skipped = settings.sizes.filter(s => !plan.want.versions.some(v => v.size === s));
	if(plan.info.subtitles.some(s => !s.text) && settings.subtitles) status.log('Note: this video has subtitles that are pictures. They stay in the original, where only players for discs can show them.');
	if(asked && skipped.length && plan.want.versions.length) status.log(`Not made: ${listNames(skipped.map(s => s + 'p'))}. The original (${plan.info.width} × ${plan.info.height}, ${(plan.info.bitrate / 1e6).toFixed(1)} Mbit/s) is too small for that to help.`);
	if(dmid.small.isWorth(plan.want)) return Object.assign(plan, { settings });
	if(asked) status.log('This video is small enough already: no smaller version is needed.');
	return null;
}
// Follows the work on small versions. `text` is what to show about it.
function versionSteps({ want, settings }) {
	const names = listNames([...want.versions.map(v => v.size + 'p'), ...(want.stills ? ['still pictures'] : []), ...(want.subtitles.length + want.files.length ? ['subtitles'] : [])]);
	const steps = {
		text: '',
		on(s) {
			if(s.method) status.log(`Making ${names} with ${s.method.name}` + (settings.encoder === 'auto' && s.method.kind === 'software' ? ', as no graphics chip here is faster at it (-v says why)' : ''));
			steps.text = s.step === 'convert' ? `Converting: ${(s.done * 100).toFixed(1)}%` + (s.speed ? ` at ${s.speed} times playing speed` : '')
				: s.step === 'upload' ? `${s.name}: ${(s.done * 100).toFixed(1)}%` : '';
		}
	};
	return steps;
}
function describeVersions(list) {
	return `Also in this link: ${listNames([...list.versions.map(v => `${dmid.versions.label(v)} (${size(v.link.xl)}, ${(v.bitrate / 1e6).toFixed(1)} Mbit/s)`),
		...(list.stills ? [`${list.stills.at.length - 1} still pictures`] : []),
		...(list.subtitles.length ? [`subtitles (${list.subtitles.map(s => [s.language, s.title, s.forced && 'forced'].filter(Boolean).join(' ') || 'no language given').join(', ')})`] : [])])}.`;
}

async function chosenLink(link, read, quality) {
	if(quality === undefined || quality === 'original') return link;
	try {
		return dmid.versions.pick(await dmid.versions.fetchList(link, read), quality).link;
	} catch(e) {
		throw e.code === 'DMID_QUALITY' ? new UsageError(e.message) : e;
	}
}

async function postOne(file, conn, opts) {
	const video = await dmid.media.inspect(file);
	if(video && !video.indexFirst)
		status.log(`Note: this video's index is at the end of the file, so players must jump there before starting. To start faster, first run:\n  ffmpeg -i "${file}" -map 0 -c copy -movflags +faststart "faststart-${path.basename(file)}"`);
	if(video && video.location)
		status.log(`Warning: this video seems to contain location data (GPS), which everyone you give the link to can read. If that matters, for example for the site of a protected species, upload a copy without it instead:\n  ffmpeg -i "${file}" -map 0:v -map 0:a? -map_metadata -1 -c copy -movflags +faststart "nolocation-${path.basename(file)}"`);

	const abort = new AbortController();
	cleanup.push(() => abort.abort());
	const asked = opts.sizes !== undefined;
	const small = asked || dmid.small.looksLikeVideo(file) ? await planVersions(file, conn.conf, asked, abort.signal) : null;
	const steps = small && versionSteps(small);
	let busy = true; // with the original
	const cs = wholeNumber(opts, 'chunk-size');
	const show = progressLine({ post: 'Uploading', rows: 'Calculating extra repair data', verify: 'Checking' }, cs || dmid.link.DEFAULTS.cs, () => steps && steps.text ? ` | ${steps.text}` : '');
	const result = await (small ? dmid.small.uploadVideo : dmid.upload)(Object.assign({}, conn, {
		file, cs, gs: wholeNumber(opts, 'group-size'), gp: wholeNumber(opts, 'parity'), rows: wholeNumber(opts, 'rows'),
		name: opts.name, restart: opts.restart, verify: !opts['no-verify'],
		log: m => status.log(m), debug: m => opts.verbose && status.log(m), signal: abort.signal,
		onprogress: p => {
			busy = p.done < p.total || p.phase === 'rows' || (p.phase === 'post' && !opts['no-verify']);
			show(p);
		},
		onstep: s => {
			steps.on(s);
			if(!busy && steps.text) status.show(steps.text);
		},
		onwatchable: (text, list) => {
			if(busy && list.versions.length) status.log(`${listNames(list.versions.map(dmid.versions.label))} can already be watched with this link, while the original is still being uploaded:\n${text}`);
		}
	}), small);
	status.log(`Uploaded ${size(result.link.xl)} as ${result.articles} articles` +
		(opts['no-verify'] ? ' (not checked).' : '; all of them can be read back.') +
		`\nThe link is saved in ${result.linkFile}. Keep it safe: without it nobody can find or decrypt the upload, and anyone who has it can watch.`);
	if(result.list) status.log(describeVersions(result.list));
	if(result.smallError) {
		status.log(`But the small version failed: ${result.smallError.message}\nThe original is fine. To try again: dmid preview "${result.linkFile}" "${file}"`);
		if(asked) process.exitCode = 1;
	}
	console.log(result.text);
}

// With several uploads to a link, the worst result counts: lost data, then
// problems with the server, then damage that can be repaired.
function problem(code) {
	const order = [undefined, 0, 1, 70, 2];
	if(order.indexOf(code) > order.indexOf(process.exitCode)) process.exitCode = code;
}

const groupsOf = (list, layout) => `${list.length} of ${layout.groups} groups`;
const start = what => what && `${what[0].toUpperCase()}${what.slice(1)}: `;

// Reports on one upload; what: which, or '' for the original.
async function checkOne(what, link, read, log, opts) {
	const reader = opts.full ? new dmid.Reader(link, read, { log }) : null;
	const r = await dmid.survey(link, read, progressLine({ check: 'Checking' + (what && ` ${what}`) }), reader), { layout } = r;
	console.log(start(what) + `${layout.articles - r.missing.length - r.unknown.length} of ${layout.articles} articles are available.`);
	if(r.unknown.length) {
		console.log(`${r.unknown.length} could not be checked, because the server had a problem: ${r.unknown[0].error.message}. Try again later.`);
		problem(70);
	}
	if(r.lost.length) {
		console.log(`${groupsOf(r.lost, layout)} have lost more than can be repaired${layout.rows ? ', even with the extra repair data' : ''}:`);
		for(const e of r.lost.slice(0, 20)) {
			const from = layout.groupFirst(e.group) * link.cs;
			console.log(`  bytes ${from} to ${Math.min(link.xl, from + link.gs * link.cs) - 1}: ${e.d} parts missing, ${link.gp - e.p} repair articles left`);
		}
		console.log('Whoever still has the original file can restore everything: dmid heal <link> <file>');
		problem(2);
	}
	if(r.rescue.length) console.log(`${groupsOf(r.rescue, layout)} have lost more than their own repair articles make up for. The extra repair data can still bring them back. Run "dmid heal" before more are lost.`);
	if(r.damaged.length) console.log(`${groupsOf(r.damaged, layout)} have missing articles that can still be rebuilt. Run "dmid heal" before more are lost.`);
	const extra = r.missing.filter(({ type }) => type === 'x' || type === 'y').length;
	if(extra) console.log(`${extra} articles of the extra repair data are missing. Run "dmid heal".`);
	if(r.missing.length) problem(1);
	return !r.missing.length && !r.unknown.length;
}

async function healOne(what, link, conn, opts, file) {
	const reader = new dmid.Reader(link, conn.read, { log: conn.log }), name = what && ` ${what}`;
	const r = await dmid.heal(link, reader, Object.assign({}, conn, {
		file, full: opts.full, log: m => status.log(m),
		onprogress: progressLine({ check: 'Checking' + name, rows: 'Calculating extra repair data', heal: 'Re-posting' + name, post: 'Re-posting extra repair data', verify: 'Checking' })
	}));
	console.log(start(what) + (r.restored ? `Re-posted ${r.restored} articles.` : 'Nothing to re-post.'));
	if(r.failed.length) {
		console.log(`${r.failed.length} articles could not be re-posted: ${r.failed[0].error.message}`);
		problem(1);
	}
	if(r.unknown.length) {
		console.log(`${r.unknown.length} articles could not be checked, because the server had a problem: ${r.unknown[0].error.message}. Try again later.`);
		problem(1);
	}
	if(r.lost.length) {
		console.log(`${groupsOf(r.lost, r.layout)} have lost too much to be rebuilt. If you still have the original file, run: dmid heal <link> <file>`);
		problem(2);
	}
}

// Runs work(link) for each cover of a library, several at a time, and adds up
// the numbers that it returns.
async function forCovers(covers, work) {
	const sum = {};
	await dmid.forEachLimit(covers, 8, async link => {
		for(const [k, n] of Object.entries(await work(link))) sum[k] = (sum[k] || 0) + n;
	});
	return sum;
}

const AGAIN = 'Its owner can publish the library again: dmid library publish';
// Reports on everything that belongs to the link of a file or a library.
async function checkAll(link, read, log, opts) {
	let complete = true;
	await dmid.care.visit(link, read, {
		async upload(u) { complete = await checkOne(dmid.care.nameOf(u), u.link, read, log, opts) && complete; },
		async copies({ title, part, there, wanted }) {
			if(there >= wanted) return;
			console.log((title && title + ': ') + (there ? `Only ${there} of ${wanted} copies of the ${part} are left. Run "dmid heal".` : `The ${part} is lost. ${AGAIN}`));
			problem(1);
			complete = false;
		},
		async covers(all, what) {
			const c = await forCovers(all, async cover => {
				const r = await dmid.survey(cover, read, null, opts.full ? new dmid.Reader(cover, read, { log }) : null);
				return { damaged: !r.lost.length && r.missing.length ? 1 : 0, lost: r.lost.length ? 1 : 0, unknown: !r.lost.length && !r.missing.length && r.unknown.length ? 1 : 0 };
			});
			console.log(`${what === 'covers' ? 'Covers' : 'List of the folders'}: ${all.length - c.damaged - c.lost - c.unknown} of ${all.length} are complete.` + (c.damaged ? ` ${c.damaged} can still be rebuilt: run "dmid heal".` : '') +
				(c.lost ? ` ${c.lost} are lost.` : '') + (c.unknown ? ` ${c.unknown} could not be checked, because the server had a problem.` : ''));
			if(c.damaged) problem(1);
			if(c.lost) problem(2);
			if(c.unknown) problem(70);
			if(c.damaged || c.lost || c.unknown) complete = false;
		}
	}, { log, people: alsoFor.get(link) });
	return complete;
}

// Restores what is missing of it. file: the original, for the link of a file.
async function healAll(link, conn, opts, file) {
	await dmid.care.visit(link, conn.read, {
		async upload(u) {
			const what = dmid.care.nameOf(u);
			await healOne(what, u.link, conn, opts, what ? undefined : file);
		},
		async copies({ title, part, there, wanted, restore }) {
			const n = there < wanted ? await restore(conn) : 0;
			if(!there) {
				console.log(`${title && title + ': '}The ${part} is lost. ${AGAIN}`);
				problem(1);
			}
			if(n) console.log(`${title && title + ': '}Re-posted ${n} ${n === 1 ? 'copy' : 'copies'} of the ${part}.`);
		},
		async covers(all, what) {
			const c = await forCovers(all, async cover => {
				const r = await dmid.heal(cover, new dmid.Reader(cover, conn.read, { log: conn.log }), Object.assign({}, conn, { full: opts.full }));
				return { restored: r.restored, failed: r.failed.length + r.unknown.length ? 1 : 0, lost: r.lost.length ? 1 : 0 };
			});
			console.log(`${what === 'covers' ? 'Covers' : 'List of the folders'}: ` + (c.restored ? `Re-posted ${c.restored} articles.` : 'Nothing to re-post.') + (c.failed ? ` ${c.failed} could not be restored completely.` : '') +
				(c.lost ? ` ${c.lost} are lost. The owner can replace them: dmid library publish --restart` : ''));
			if(c.failed) problem(1);
			if(c.lost) problem(2);
		}
	}, { log: conn.log, people: alsoFor.get(link) });
}

// chosen: what to delete here once it is published and can be read back, see move.choose
async function publishLibrary(file, conn, opts, chosen) {
	const abort = new AbortController();
	cleanup.push(() => abort.abort());
	const show = progressLine({ covers: 'Covers' });
	const how = {
		signal: abort.signal, restart: opts.restart, keepFolders: opts['keep-folders'], small: conn.conf.small, log: m => status.log(m), debug: m => opts.verbose && status.log(m),
		onstep: s => {
			if(s.step === 'covers') show({ phase: 'covers', done: s.done, total: s.total });
			else if(s.step === 'list') status.show('Posting the list', true);
			else if(s.phase === 'look') status.show(`Looking for changes in the folders: ${number(s.files)} files`);
			else if(s.phase === 'list') status.show(`Writing the list of the folders: ${number(s.files)} files`);
			else if(s.step === 'verify') status.show(`Reading back ${s.name}. ${size(s.bytes)} compared so far, ${count(s.files)} deleted here`);
			else status.show(`Uploading ${s.count > 1 ? `${number(s.count)} files from ` : ''}${s.name}. ${number(s.files)} files (${size(s.bytes + s.now)}) uploaded so far${s.making && s.making.step !== 'list' ? `. Small version: ${s.making.step === 'convert' ? 'converting' : 'uploading'} ${((s.making.done || 0) * 100).toFixed(0)}%` : ''}`);
		}
	};
	const moved = chosen && await dmid.move.move(file, chosen, conn, how);
	const r = moved ? moved.published : await dmid.curate.publish(file, conn, how);
	const f = r.folders;
	if(f) {
		if(f.top) status.log(`${count(f.top.files)} in folders (${size(f.top.bytes)})` + (f.added ? `, ${number(f.added)} of them uploaded now (${size(f.bytes)})` : '') + '.');
		for(const { file: left, why } of f.left.slice(0, 20)) status.log(`Not uploaded: ${left}: ${why}.`);
		if(f.left.length > 20) status.log(`${number(f.left.length - 20)} more were not uploaded.`);
	}
	const files = r.files || !f || !f.top ? count(r.files) : 'its folders';
	if(!r.changed) status.log(`Nothing has changed since this library was last published (${files}).` + (r.copies ? ` Restored ${r.copies} missing copies.` : ''));
	else status.log(`Published ${files}` + (r.covers ? `, with ${r.covers} new ${r.covers === 1 ? 'cover' : 'covers'}` : '') + '. Whoever has the link sees the change when they open it.');
	if(r.without.length) status.log(`Without a cover: ${r.without.slice(0, 5).map(t => `"${t}"`).join(', ')}${r.without.length > 5 ? ` and ${r.without.length - 5} more` : ''}.`);
	if(r.first) status.log(`Anyone who has ${r.link ? 'the' : 'a'} link can watch every file in the library, and still can after you stop updating it.\nKeep ${file} safe: without it the library cannot be changed any more, and whoever has it can change it.`);
	if(moved) {
		status.log(`Moved into the library: ${count(moved.files)} (${size(moved.bytes)}) read back, compared and deleted here.`);
		for(const { file: left, why } of moved.kept.slice(0, 20)) status.log(`Still here: ${left}: ${why}.`);
		if(moved.kept.length > 20) status.log(`${number(moved.kept.length - 20)} more are still here.`);
		if(moved.kept.length) problem(1);
	}
	// Whoever asks for the link of one person should not end up sending another.
	const { only } = opts;
	if(r.link && !only) console.log(dmid.link.formatLibrary(r.link));
	printPeople(only ? r.people.filter(p => only.includes(p.name.toLowerCase())) : r.people);
}
function printPeople(people) {
	for(const { name, link } of people) console.log(`${name}: ${dmid.link.formatLibrary(link)}`);
}

const time = s => {
	const two = n => String(n).padStart(2, '0');
	return (s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}` : Math.floor(s / 60)) + ':' + two(Math.floor(s) % 60);
};

const libraryCommands = {
	async folder(file, args, opts) {
		if(!args.length) throw new UsageError('library folder needs the folders to add');
		if(opts.name !== undefined && args.length > 1) throw new UsageError('--name can only be used with one folder');
		await dmid.curate.edit(file, lib => {
			for(const dir of args) {
				const { name } = dmid.curate.addFolder(lib, file, dir, opts.name);
				console.log(`Added the folder ${path.resolve(dir)}, as "${name}"`);
			}
		});
		console.log(`To upload it, and later what has changed in it: dmid library publish "${file}"\nWhoever has the link of the library can read every file in it.`);
	},
	async new(file, args, opts) {
		if(args.length) throw new UsageError('library new takes one name, for the file that describes the library');
		await dmid.curate.create(file, description(opts));
		console.log(`Made ${file}. Next, add files that are uploaded, then publish it:\n  dmid library add "${file}" <file>...\n  dmid library publish "${file}"`);
	},
	async add(file, args, opts) {
		const what = description(opts);
		if(!args.length) throw new UsageError('library add needs the files or links to add');
		if(args.length > 1 && (what.title || what.cover)) throw new UsageError('--title and --cover work with one file at a time');
		await dmid.curate.edit(file, async lib => {
			for(const arg of args) {
				const { entry, isNew } = await dmid.curate.add(lib, file, arg, process.cwd(), what);
				console.log(`${isNew ? 'Added' : 'Changed'} "${entry.title}"`);
			}
			dmid.curate.check(lib, path.dirname(path.resolve(file)));
		});
		console.log(`To let others see this: dmid library publish "${file}"`);
	},
	async move(file, args, opts) {
		if(!args.length) throw new UsageError('library move needs the files or folders to move');
		if(opts.name !== undefined && args.length > 1) throw new UsageError('--name can only be used with one folder');
		await dmid.curate.load(file);
		const conn = connect(opts, true);
		console.log(dmid.move.WARNING);
		// A single file is uploaded like with "post", unless it is already.
		for(const arg of args) {
			const st = fs.statSync(arg, { throwIfNoEntry: false });
			if(st && st.isFile() && !fs.existsSync(arg + '.dmid')) await postOne(arg, conn, opts);
		}
		const chosen = await dmid.move.choose(file, args, { name: opts.name });
		await publishLibrary(file, conn, opts, chosen);
	},
	async inbox(file, args, opts) {
		if(args.length !== 1) throw new UsageError('library inbox takes one folder');
		await dmid.curate.load(file);
		const conn = connect(opts, true), abort = new AbortController();
		cleanup.push(() => abort.abort());
		console.log(dmid.move.WARNING);
		status.log(`Watching ${path.resolve(args[0])}. A file is moved once it has not changed for two minutes.`);
		await dmid.move.watch(file, args[0], conn, {
			signal: abort.signal, name: opts.name, small: conn.conf.small, log: m => status.log(m), debug: m => opts.verbose && status.log(m),
			onmoved: (r, renamed) => {
				if(r.files) status.log(`Moved ${count(r.files)} (${size(r.bytes)}) into the library.`);
				for(const { file: left, why } of r.kept.slice(0, 20)) status.log(`Still there: ${left}: ${why}.`);
				for(const [from, to] of renamed) status.log(`The library has a ${path.basename(from)} already, so this one is now ${path.basename(to)}.`);
			},
			onproblem: e => status.log(`Not moved yet: ${e.message}. It is tried again.`)
		});
	},
	async remove(file, args, opts) {
		if(!args.length) throw new UsageError('library remove needs the titles, files or links to take out');
		for(const e of await dmid.curate.edit(file, lib => dmid.curate.remove(lib, args, process.cwd(), { forget: opts.forget }))) console.log(`Took out "${e.title}"`);
		console.log(`To let others see this: dmid library publish "${file}"\nWhoever saw a file in the library before may still have its own link.`);
	},
	async give(file, args, opts) {
		if(!args.length && !opts.shared) throw new UsageError('library give needs the names of the people who are to get links of their own');
		await dmid.curate.edit(file, lib => {
			for(const name of args) dmid.curate.give(lib, name);
			if(opts.shared) delete lib.shared;
		});
		await publishLibrary(file, connect(opts, true), Object.assign({}, opts, opts.shared ? {} : { only: args.map(name => name.trim().toLowerCase()) }));
	},
	async stop(file, args, opts) {
		if(!args.length && !opts.shared) throw new UsageError('library stop needs the names of the people who are to get no more updates, or --shared');
		await dmid.curate.edit(file, lib => {
			for(const name of args) dmid.curate.stop(lib, name);
			if(opts.shared) lib.shared = false;
		});
		console.log(`${listNames([...args, ...(opts.shared ? ['whoever has the shared link'] : [])])} will see no more changes of this library. What was in it until now they can still open.`);
	},
	async people(file, args) {
		if(args.length) throw new UsageError('library people takes one library');
		const lib = await dmid.curate.load(file), readers = dmid.curate.readersOf(lib), shared = readers.find(r => !r.name);
		console.log(shared ? `Shared:\n${dmid.link.formatLibrary(shared.link)}` : 'The shared link is stopped.');
		if(readers.every(r => !r.name)) console.log(`Nobody has a link of their own. To give one: dmid library give "${file}" <name>`);
		printPeople(readers.filter(r => r.name));
	},
	async export(file, args) {
		if(args.length !== 1) throw new UsageError('library export needs a name for the table, for example library.csv');
		const lib = await dmid.curate.load(file);
		try { fs.writeFileSync(args[0], dmid.curate.toTable(lib), { flag: 'wx', mode: 0o600 }); } catch(e) {
			throw e.code === 'EEXIST' ? new UsageError(`${args[0]} already exists`) : e;
		}
		console.log(`Wrote ${args[0]}: a line for each file, and a column for each kind of detail. Add columns as you like. Then:\n  dmid library import "${file}" "${args[0]}"`);
	},
	async import(file, args) {
		if(args.length !== 1) throw new UsageError('library import needs the name of the table');
		const { changed, added } = await dmid.curate.edit(file, async lib => {
			const result = await dmid.curate.fromTable(lib, file, fs.readFileSync(args[0]), path.dirname(path.resolve(args[0])));
			dmid.curate.check(lib, path.dirname(path.resolve(file)));
			return result;
		});
		console.log(`Added ${added} files and changed ${changed}. To let others see this: dmid library publish "${file}"`);
	},
	async publish(file, args, opts) {
		if(args.length) throw new UsageError('library publish takes one library');
		await dmid.curate.load(file); // mistakes in it are better known before connecting
		await publishLibrary(file, connect(opts, true), opts);
	},
	async show(arg, args, opts) {
		const link = readAny(arg);
		if(!link.library) throw new UsageError('This is the link of a single file, not of a library');
		const { read, log } = connect(opts);
		const list = await dmid.library.fetchLibrary(link, read, { log });
		const isSound = f => dmid.media.isSound(dmid.link.safeName(f.link)), words = f => isSound(f) ? ['disc', 'track', 'Recorded'] : ['season', 'episode', 'Filmed'];
		const part = f => (f.artist ? `   ${f.artist}\n` : '') + (f.series ? `   ${f.series}${f.season === undefined ? '' : `, ${words(f)[0]} ${f.season}`}${f.episode === undefined ? '' : `, ${words(f)[1]} ${f.episode}`}\n` : '');
		const when = f => (f.date ? `   ${words(f)[2]} on ${f.date.replace('T', ' at ')}\n` : '') + (f.place ? `   ${words(f)[2]} at ${f.place.join(', ')}\n` : '');
		const details = d => d.map(([name, value]) => `   ${name}: ${value.replace(/\n/g, '\n      ')}\n`).join('');
		if(args.length > 1) throw new UsageError('library show takes one folder');
		if(args.length) {
			if(!list.folders) throw new UsageError('There are no folders in this library');
			return showFolder(dmid.library.openFolders(list.folders, read, { log }), args[0].replace(/^\/+|\/+$/g, ''));
		}
		const all = list.sections.reduce((n, s) => n + s.files, 0);
		console.log(`${list.title}\n${details(list.details)}   ${all} ${all === 1 ? 'file' : 'files'}` + (list.updated ? `, updated ${new Date(list.updated * 1000).toISOString().slice(0, 10)}` : ''));
		let n = 0;
		for(const s of list.sections) {
			if(list.sections.length > 1) console.log(`\n${dmid.library.NAMES[s.category]}: ${s.files} ${s.files === 1 ? 'file' : 'files'}`);
			if(s.problem) {
				console.log(`   Some of them are not listed. ${s.problem}`);
				problem(2);
			}
			for(const f of list.files) if(f.category === s.category) console.log(`\n${++n}. ${f.title} (${f.duration ? time(f.duration) + ', ' : ''}${size(f.link.xl)})\n${part(f)}${when(f)}${details(f.details)}   ${dmid.link.format(f.link)}`);
		}
		if(list.folders) {
			console.log(`\nFolders: ${count(list.folders.files)} (${size(list.folders.bytes)})`);
			await showFolder(dmid.library.openFolders(list.folders, read, { log }), '');
		}
	}
};

// Prints what is in a folder of a library. There can be a million files in it, so it comes in portions.
async function showFolder(tree, folder) {
	for(let from, end = false; !end;) {
		const s = await tree.slice(folder, from, 1000);
		if(from === undefined && !s.entries.length && folder) throw new UsageError(`There is no folder "${folder}" in this library, or it is empty`);
		for(const e of s.entries) console.log(e.folder ? `   ${e.name}/` : `   ${e.name} (${size(e.size)})`);
		end = s.end;
		if(!end) from = s.entries[s.entries.length - 1].ordinal + 1;
	}
}

// What was watched on this computer, and its connection with other devices.
const diaryFile = opts => path.join(path.dirname(opts.config || dmid.config.defaultPath(process.env)), 'watched.json');
function keeperFor(opts, conn, conf) {
	// Whoever can open the page sees the list, with its links: with --listen that can be others.
	if(opts.listen || opts.private) return new dmid.Keeper();
	const target = conf.servers.find(s => s.post) || conf.servers[0];
	return new dmid.Keeper({ file: diaryFile(opts), log: m => opts.verbose && status.log(m), conn: () => {
		// To find a newsgroup, or an account that may post, is not needed to read.
		const post = conn.post || conn.read[conf.servers.indexOf(target)];
		return { read: conn.read, post, posting: conf.posting };
	} });
}

const deviceCommands = {
	async show(keeper) {
		const { diary } = keeper, all = diary.list();
		if(diary.link && process.stdout.isTTY) console.log(dmid.qr.terminal(dmid.qr.encode(diary.invitation())));
		console.log(diary.link ? `This computer is connected. To connect another device, use this link there:\n${diary.invitation()}\nWhoever has it sees everything in your list, with its links.` : 'This computer keeps to itself. To connect your devices: dmid devices connect');
		const libraries = all.filter(e => dmid.link.parseEither(e.link).library), files = all.filter(e => !libraries.includes(e));
		if(files.length) console.log(`\nWatched lately:\n${files.slice(0, 20).map(e => `  ${e.title}: ${e.done ? 'to the end' : e.at ? `until ${time(e.at)} of ${time(e.duration || 0)}` : e.sent ? 'sent to your TV' : 'comes next'}`).join('\n')}`);
		if(libraries.length) console.log(`\nLibraries:\n${libraries.map(e => `  ${e.title}`).join('\n')}`);
	},
	async connect(keeper, conn, args) {
		if(args.length > 1) throw new UsageError('devices connect takes one link');
		if(args.length) await keeper.meet(dmid.link.parseSync(args[0]));
		else {
			if(keeper.diary.link) throw new UsageError('This computer is connected already. "dmid devices" shows the link for the next one');
			if(!conn.conf.posting.groups.length) throw new UsageError('No newsgroup to post notes to. Add one to the settings (post.groups) or use --groups');
			keeper.connect(dmid.diary.newLink(conn.conf.posting.groups.slice(0, dmid.link.LIMITS.maxGroups)));
			await keeper.sync();
		}
		await deviceCommands.show(keeper);
	},
	async look(keeper) {
		if(!keeper.diary.link) throw new UsageError('This computer is not connected with others yet: dmid devices connect');
		await keeper.sync();
		await deviceCommands.show(keeper);
	},
	async send(keeper, conn, args) {
		if(args.length !== 1) throw new UsageError('devices send takes the link of a film or a library');
		if(!keeper.diary.link) throw new UsageError('This computer is not connected with your TV yet: dmid devices connect');
		await keeper.send({ link: dmid.link.parseEither(args[0]) });
		console.log('Sent. It is at the top of the first page of the DMID app on your TV, within a minute if that is open.');
	},
	async disconnect(keeper) {
		keeper.connect(null);
		console.log('This computer keeps to itself from now on. The other devices stay connected. If one of them is lost, disconnect all of them and begin again with a new link: whoever has the old one can read what is posted with it.');
	}
};

const commands = {
	async devices(args, opts) {
		const [action = 'show', ...rest] = args;
		if(!Object.hasOwn(deviceCommands, action)) throw new UsageError('devices should be followed by connect, look, send or disconnect, or by nothing');
		const conn = connect(opts, false);
		if(opts.groups) conn.conf.posting = dmid.config.checkPosting({ from: conn.conf.posting.from, groups: opts.groups.split(',').map(s => s.trim()) });
		const keeper = keeperFor(opts, conn, conn.conf);
		try { await deviceCommands[action](keeper, conn, rest); } finally { await keeper.close(); }
	},

	async library(args, opts) {
		const [action, file, ...rest] = args;
		if(!action || !Object.hasOwn(libraryCommands, action)) throw new UsageError(`library should be followed by one of: ${Object.keys(libraryCommands).join(', ')}`);
		if(!file) throw new UsageError(`library ${action} needs ${action === 'show' ? 'a link' : 'the name of the library file, for example nature.json'}`);
		await libraryCommands[action](file, rest, opts);
	},

	async setup(args, opts) {
		if(!process.stdin.isTTY) throw new UsageError('setup asks questions, so it needs a terminal. You can also write the settings file by hand: see docs/dmid/README.md');
		const file = opts.config || dmid.config.defaultPath(process.env);
		// No history: pressing Up would otherwise show the password.
		const rl = readline.createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
		let hidden = false;
		const echo = rl._writeToOutput;
		rl._writeToOutput = function(s) { if(!hidden || /[\r\n]/.test(s)) echo.call(rl, s); };
		const ask = (q, fallback) => new Promise(resolve =>
			rl.question(fallback ? `${q} [${fallback}]: ` : `${q}: `, a => resolve(a.trim() || fallback || '')));
		const askHidden = q => new Promise(resolve => {
			rl.question(`${q}: `, a => { hidden = false; resolve(a); });
			hidden = true;
		});
		try {
			if(fs.existsSync(file) && !/^y/i.test(await ask(`${file} already exists. Replace it? (y/N)`))) return;
			const server = dmid.config.splitHost(await ask('News server (for example news.example.com)'));
			server.tls = !/^n/i.test(await ask('Encrypted connection? (Y/n)'));
			if(server.port === undefined) server.port = Number(await ask('Port', server.tls ? '563' : '119'));
			server.user = await ask('User name (empty if none)');
			if(server.user) server.pass = await askHidden('Password (not shown)');
			server.connections = Number(await ask('Connections (your provider sets the maximum)', '8'));
			const groups = (await ask('Newsgroup to post to (empty if you only watch)')).split(',').map(s => s.trim()).filter(Boolean);
			dmid.config.checkServer(server, 'server');
			dmid.config.checkPosting({ groups });
			dmid.config.save(file, { servers: [server], post: { groups } });
			console.log(`Saved to ${file}. Next, run: dmid test-server`);
		} finally {
			rl.close();
		}
	},

	async 'test-server'(args, opts) {
		const { read, post, posting } = connect(opts, true);
		await dmid.trial.tryPosting({ read, post, posting }, {
			log: m => status.log('  ' + m),
			onstep(step, { size: bytes, ms, attempt }) {
				if(step === 'post') console.log(`Posting one ${size(bytes)} test article to ${posting.groups.join(', ')} on ${post.server.host}`);
				else if(step === 'read') console.log('  accepted, with our Message-ID');
				else console.log(`  read back and identical after ${duration(ms / 1000)}` + (attempt ? ` (attempt ${attempt + 1})` : '') + '\nThis server works with dmid.');
			}
		});
	},

	async post(args, opts) {
		if(!args.length) throw new UsageError('post needs a file');
		if(args.length > 1) for(const o of ['name', 'title', 'cover']) if(opts[o] !== undefined) throw new UsageError(`--${o} works with one file at a time`);
		const what = description(opts);
		if(!opts.library && (what.title || what.cover || what.category || opts.detail)) throw new UsageError('--title, --cover, --category and --detail need --library');
		if(opts.library) await dmid.curate.load(opts.library); // better known before a long upload
		const conn = connect(opts, true);
		for(const file of args) {
			if(args.length > 1) {
				if(fs.existsSync(file + '.dmid')) {
					status.log(`${file}: already uploaded, skipping`);
					continue;
				}
				status.log(`${file}:`);
			}
			await postOne(file, conn, opts);
		}
		if(!opts.library) return;
		await dmid.curate.edit(opts.library, async lib => {
			for(const file of args) await dmid.curate.add(lib, opts.library, file, process.cwd(), what);
			dmid.curate.check(lib, path.dirname(path.resolve(opts.library)));
		});
		await publishLibrary(opts.library, conn, Object.assign({}, opts, { restart: false, 'keep-folders': true }));
	},

	async play(args, opts) {
		if(args.length > 1) throw new UsageError('play takes one link. You can paste more on its page');
		const link = args.length ? readAny(args[0]) : null;
		if(link && link.library && (opts.player || opts.quality)) throw new UsageError('--player and --quality work with one file, and this is a library. "dmid library show" lists the files in it, with the link of each');
		if(opts.player && !link) throw new UsageError('--player needs a link to play');
		const quality = opts.quality;
		if(quality !== undefined && !link) throw new UsageError('--quality needs a link to play');
		const conn = connect(opts), { read } = conn, keeper = keeperFor(opts, conn, conn.conf);
		beforeEnd.push(() => keeper.close());
		const server = new dmid.StreamServer(read, { keeper, log: m => opts.verbose && status.log(m) });
		cleanup.push(() => server.close());
		await server.listen(wholeNumber(opts, 'port') || 0, opts.listen);
		keeper.look().catch(() => {});
		const item = link && server.open(link.library ? dmid.link.formatLibrary(link) : dmid.link.format(link));
		let source = item;
		if(quality !== undefined && quality !== 'original') {
			await server.lookup(item);
			try { source = server.choose(item, quality); } catch(e) { throw new UsageError(e.message); }
			server.quality = source === item ? 'original' : dmid.versions.label(source.version);
		} else if(quality) server.quality = 'original';
		console.log(`Page:   ${server.pageUrl(item)}`);
		if(link && link.library) {
			const list = await server.readLibrary(item), files = list.sections.reduce((n, s) => n + s.files, 0);
			console.log(`This is the library "${list.title}" with ${files} ${files === 1 ? 'file' : 'files'}. Pick one on the page.`);
		} else if(item) console.log(`Stream: ${server.mediaUrl(source)}`);
		if(item && !link.library && quality === undefined) {
			// A player cannot choose for itself, as the page does.
			const list = await server.lookup(item).catch(() => null);
			if(list) status.log(`The stream is the original. For less data, add --quality ${listNames(list.versions.map(dmid.versions.label)).replace(' and ', ' or ')}`);
		}
		if(opts.listen) console.log('Other computers can connect to this. They need the whole address, with this computer\'s own name or IP address in place of the host.');

		const run = (cmd, a) => new Promise((resolve, reject) => {
			const p = spawn(cmd, a, { stdio: 'ignore', shell: false });
			p.on('error', e => reject(new Error(e.code === 'ENOENT' ? `${cmd} is not installed or not on the PATH` : e.message)));
			p.on('exit', resolve);
		});
		if(opts.player) return void await run(opts.player, [server.mediaUrl(source)]);
		if(opts.open) {
			const [cmd, ...a] = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['explorer.exe'] : ['xdg-open'];
			run(cmd, [...a, server.pageUrl(item)]).catch(e => status.log(`Could not open a browser: ${e.message}`));
		}
		console.log('Press Ctrl+C to stop.');
		await new Promise(() => {});
	},

	async get(args, opts) {
		const { read } = connect(opts);
		const link = await chosenLink(readLink(args[0]), read, opts.quality);
		const out = path.resolve(opts.output || dmid.link.safeName(link));
		if(fs.existsSync(out)) throw new UsageError(`${out} already exists`);
		const show = progressLine({ get: 'Downloading', check: 'Checking what is left', rescue: 'Bringing back what is missing' });
		const { stats } = await dmid.download(link, read, out, {
			log: m => { if(opts.verbose || !/^Repairing/.test(m)) status.log(m); },
			onprogress: ({ step, at, size: all, done, total }) => {
				if(step !== 'get') show({ phase: step, done, total });
				else if(at) show({ phase: 'get', done: Math.ceil(at / link.cs), total: Math.ceil(all / link.cs) });
			}
		});
		status.log(`Saved ${out}` + (stats.repaired ? ` (${stats.repaired} missing parts were repaired)` : ''));
	},

	async check(args, opts) {
		const link = readAny(args[0]);
		const { read, log } = connect(opts);
		if(await checkAll(link, read, log, opts)) console.log(link.library ? 'The library is complete.' : 'The upload is complete.');
	},

	async heal(args, opts) {
		const link = readAny(args[0]), file = args[1];
		if(file && link.library) throw new UsageError('heal can only take a file for the link of a single file, and this is a library');
		if(file && !fs.existsSync(file)) throw new UsageError(`${file} does not exist`);
		await healAll(link, connect(opts, true), opts, file);
	},

	async rows(args, opts) {
		const link = readLink(args[0]), file = args[1] && path.resolve(args[1]), rows = wholeNumber(opts, 'rows');
		if(rows === 0) throw new UsageError('--rows should be at least 1 here');
		const conn = connect(opts, true), abort = new AbortController();
		cleanup.push(() => abort.abort());
		if(!file) status.log(`Reading the original from Usenet, all ${size(link.xl)} of it. If you still have the file, add its name to use that instead.`);
		const r = await dmid.addRows(link, new dmid.Reader(link, conn.read, { log: conn.log }), Object.assign({}, conn, {
			file, rows, signal: abort.signal, verify: !opts['no-verify'], log: m => status.log(m),
			onprogress: progressLine({ rows: 'Calculating extra repair data', post: 'Uploading', verify: 'Checking' }, link.cs)
		}));
		const { layout } = r, one = r.rows === 1;
		console.log(r.posted ? `Posted ${r.posted} articles. Any ${one ? 'one' : r.rows} of ${layout.setSize} groups can now go missing as a whole. The link stays the same.`
			: `This upload already has ${r.rows} extra ${one ? 'row' : 'rows'} of repair data for each ${layout.setSize} groups.`);
	},

	async preview(args, opts) {
		const link = readLink(args[0]), file = args[1] && path.resolve(args[1]);
		const conn = connect(opts, true);
		if(!conn.conf.small) throw new UsageError('No sizes to make: use --sizes');
		const abort = new AbortController();
		cleanup.push(() => abort.abort());
		let source = file, identity = { size: link.xl, mtimeMs: 0 };
		if(file) {
			const st = fs.statSync(file, { throwIfNoEntry: false });
			if(!st || st.size !== link.xl) throw new UsageError(`${file} is not the file that was uploaded with this link`);
			identity = { size: st.size, mtimeMs: st.mtimeMs };
		} else {
			status.log(`Reading the original from Usenet, all ${size(link.xl)} of it. If you still have the file, add its name to use that instead.`);
			const server = new dmid.StreamServer(conn.read, { log: conn.log });
			cleanup.push(() => server.close());
			await server.listen(0);
			source = server.mediaUrl(server.open(dmid.link.format(link)));
		}
		const small = await planVersions(source, conn.conf, true, abort.signal);
		if(!small) return;
		const steps = versionSteps(small), dir = dmid.small.workDir(file || path.resolve(dmid.link.safeName(link)));
		const list = await dmid.small.addVersions(link, source, identity, dmid.link.safeName(link), small, conn, small.settings, {
			dir, signal: abort.signal, verify: !opts['no-verify'], log: m => status.log(m), debug: m => opts.verbose && status.log(m),
			onstep: s => { steps.on(s); if(steps.text) status.show(steps.text); }
		});
		fs.rmSync(dir, { recursive: true, force: true });
		status.log(describeVersions(list) + ' The link stays the same.');
	},

	async release(args, opts) {
		const [file, ...packages] = args;
		if(!packages.length) throw new UsageError('release needs a library file, which is made if there is none, and the packages of the apps');
		const known = packages.map(p => {
			const { for: system, version } = dmid.updates.inspect(p);
			if(!fs.existsSync(p)) throw new UsageError(`${p} does not exist`);
			if(!system) throw new UsageError(`${p} does not look like a package of one of the apps`);
			const v = version || opts.version;
			if(!v || !dmid.updates.VERSION.test(v)) throw new UsageError(`The name of ${p} does not say which version it is. Add --version, for example --version 1.2.0`);
			return { package: p, for: system, version: v };
		});
		const twice = known.find((k, i) => known.findIndex(o => o.for === k.for) !== i);
		if(twice) throw new UsageError(`There are two packages for ${twice.for}`);
		if(!fs.existsSync(file)) await dmid.curate.create(file, { title: opts.title || 'DMID updates' });
		await dmid.curate.load(file);
		const conn = connect(opts, true);
		for(const k of known) if(!fs.existsSync(k.package + '.dmid')) await postOne(k.package, conn, opts);
		await dmid.curate.edit(file, async lib => { for(const k of known) await dmid.curate.release(lib, file, k); });
		await publishLibrary(file, conn, Object.assign({}, opts, { restart: false }));
	},

	async info(args) {
		const link = readAny(args[0]);
		if(link.library) return console.log(`Library: ${dmid.library.oneLine(link.dn) || '(no name)'}\nLink:    ${dmid.link.formatLibrary(link)}\nTo see what is in it: dmid library show <link>, or dmid play <link>`);
		const l = new dmid.Layout(link);
		console.log(`Name:     ${dmid.link.safeName(link)}`);
		console.log(`Size:     ${size(link.xl)} (${link.xl} bytes)`);
		console.log(`Articles: ${l.chunks} data + ${l.parityArticles} repair, up to ${size(link.cs)} each`);
		console.log(`Repair:   any ${link.gp} missing articles in each group of ${link.gs} + ${link.gp}`);
		const rows = l.rowsFor();
		if(rows) console.log(`          and usually any ${rows === 1 ? 'whole group' : rows + ' whole groups'} out of ${l.setSize}, unless it was posted without extra repair data`);
	}
};
commands.serve = commands.play;
commands.drive = async (args, opts) => {
	if(!args.length) throw new UsageError('drive needs the link of a library, or several');
	const libraries = args.map(readAny);
	if(libraries.some(l => !l.library)) throw new UsageError('This is the link of a file, and drive shows libraries. Use play or get for it');
	if(opts.at !== undefined && process.platform === 'win32' && !/^[A-Za-z]:$/.test(opts.at)) throw new UsageError('--at should be a drive letter, such as X:');
	// Those whose owner is at this computer, and wants to put something into them
	const own = opts.write ? args.map(a => /^magnet:/i.test(a) || !dmid.curate.isLibraryFile(fs.readFileSync(a, 'utf8')) ? null : path.resolve(a)) : [];
	if(opts.write && !own.some(Boolean)) throw new UsageError('--write needs the file of your library, not a link to it: only with the key in that file can the library be changed');
	if(opts.buffer !== undefined && !opts.write) throw new UsageError('--buffer works with --write');
	const conn = connect(opts, !!opts.write), { read } = conn, say = m => status.log(m), drives = dmid.drive;
	let drive = null;
	const volume = new drives.LibrariesVolume(read, { name: opts.name, log: m => opts.verbose && say(m), onchange: changes => drive && drive.notice(changes) });
	cleanup.push(() => volume.close());
	const names = libraries.map(l => volume.add(l)), intakes = [], moving = new AbortController();
	cleanup.push(() => moving.abort());
	for(const [i, file] of own.entries()) if(file) {
		const { posted } = await dmid.curate.load(file);
		// There has to be something that the drive can show.
		if(posted.revision === undefined) await dmid.curate.publish(file, conn, { signal: moving.signal, log: say });
		const intake = await drives.Intake.open(file, { folder: opts.buffer, log: say });
		intakes.push(intake);
		volume.takeIn(names[i], intake);
	}
	if(intakes.length) console.log(`${dmid.move.WARNING}\nIn the folders on the drive, everything is moved that was not changed for a while.`);
	for(const name of new Set(names)) try {
		const list = await volume.check(name), files = list.sections.reduce((n, s) => n + s.files, 0);
		console.log(`${name}: ${files} ${files === 1 ? 'file' : 'files'}`);
	} catch(e) { say(`${name}: ${e.message}`); } // it may be there later
	drive = await drives.mount(volume, { at: opts.at, log: volume.log });
	const work = intakes.map(intake => intake.run((file, chosen, more) => dmid.move.move(file, chosen, conn, Object.assign({ small: conn.conf.small, log: say, debug: m => opts.verbose && say(m) }, more)), {
		signal: moving.signal,
		onmoved: r => {
			if(r.files) say(`Moved ${count(r.files)} (${size(r.bytes)}) into the library.`);
			for(const { file, why } of intake.status().stuck.slice(0, 20)) say(`Still here: ${file}: ${why}.`);
		},
		onproblem: e => say(`Not moved yet: ${e.message}. It is tried again.`)
	}));
	let left = false;
	const rest = async () => { // what waits is found again the next time
		moving.abort();
		await Promise.all(work);
		for(const intake of intakes.splice(0)) {
			await intake.close();
			const { files, bytes, folder } = intake.status();
			if(files) say(`${count(files)} (${size(bytes)}) ${files === 1 ? 'is' : 'are'} not in the library yet, only on this computer, in ${folder}. Open the drive again with --write to go on.`);
		}
	};
	beforeEnd.push(async () => {
		if(!left) {
			status.log('Closing the drive');
			await drive.close().catch(e => say(e.message));
		}
		await rest();
	});
	console.log(`Drive:  ${drive.at}\nPress Ctrl+C to close it.`);
	await drive.closed;
	left = true;
	if(!leaving) say('The drive was closed.');
};

async function main() {
	let parsed;
	try {
		parsed = parseArgs({
			allowPositionals: true,
			options: {
				config: { type: 'string' }, verbose: { type: 'boolean', short: 'v' }, help: { type: 'boolean', short: 'h' },
				name: { type: 'string' }, parity: { type: 'string' }, rows: { type: 'string' }, 'group-size': { type: 'string' }, 'chunk-size': { type: 'string' },
				groups: { type: 'string' }, restart: { type: 'boolean' }, 'no-verify': { type: 'boolean' },
				port: { type: 'string' }, listen: { type: 'string' }, private: { type: 'boolean' }, player: { type: 'string' }, open: { type: 'boolean' }, at: { type: 'string' }, write: { type: 'boolean' }, buffer: { type: 'string' },
				output: { type: 'string', short: 'o' }, full: { type: 'boolean' }, quality: { type: 'string' },
				library: { type: 'string' }, title: { type: 'string' }, category: { type: 'string' }, cover: { type: 'string' }, detail: { type: 'string', multiple: true },
				sizes: { type: 'string' }, 'no-stills': { type: 'boolean' }, 'no-everywhere': { type: 'boolean' }, 'no-subtitles': { type: 'boolean' }, encoder: { type: 'string' },
				version: { type: 'string' }, shared: { type: 'boolean' }, places: { type: 'boolean' }, 'keep-folders': { type: 'boolean' }, forget: { type: 'boolean' }, 'no-guess': { type: 'boolean' }
			}
		});
	} catch(e) {
		throw new UsageError(e.message);
	}
	const { values, positionals } = parsed;
	const [name, ...args] = positionals;
	if(values.help || !name || name === 'help') {
		process.stdout.write(HELP);
		return;
	}
	if(!Object.hasOwn(commands, name)) throw new UsageError(`There is no "${name}" command`);
	await commands[name](args, values);
}

const stop = () => cleanup.splice(0).forEach(f => f());
const finish = () => Promise.all(beforeEnd.splice(0).map(f => f().catch(() => {})));
let leaving = false;
async function leave(code) {
	// A second time means: now.
	if(leaving) process.exit(code);
	leaving = true;
	if(status.shown) process.stderr.write('\n');
	await finish();
	stop();
	process.exit(code);
}
process.on('SIGINT', () => leave(130));
process.on('SIGTERM', () => leave(143));
process.on('SIGHUP', () => leave(129)); // the window with the terminal was closed: a drive must not stay behind

main().then(async () => {
	await finish();
	stop();
}, async e => {
	await finish();
	stop();
	if(status.shown) process.stderr.write('\n');
	process.stderr.write(`dmid: ${e.message}\n`);
	if(e instanceof UsageError) process.stderr.write('Run "dmid --help" for usage.\n');
	else if(process.env.DMID_DEBUG) process.stderr.write(e.stack + '\n');
	process.exitCode = e instanceof UsageError ? 64 : 70;
});
