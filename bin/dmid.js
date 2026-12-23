#!/usr/bin/env node
"use strict";

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { parseArgs } = require('util');
const { spawn } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const dmid = require('../lib/dmid');

const HELP = `dmid - post large media to Usenet and stream it back from one link

  dmid setup                 enter your news server details
  dmid test-server           check that the server works for this, with one test article
  dmid post <file>...        upload files and print their links
  dmid play [<link>]         watch in a browser or video player
  dmid get <link>            download the whole file
  dmid check <link>          see whether an upload is still complete
  dmid heal <link>           re-post missing articles while they can be rebuilt
  dmid preview <link> [<file>]
                             add small versions to a video that was posted without
  dmid info <link>           explain a link, without connecting

<link> is the magnet:?xt=urn:dmid:... text, or a .dmid file that holds it.

post
  --name <name>              file name to put in the link (default: the file's own)
  --parity <n>               repair articles per group (default 4: any 4 of each
                             group's articles can go missing; adds about 6%)
  --group-size <n>           data articles per group (default 64)
  --chunk-size <bytes>       data per article (default 768000)
  --groups <a,b>             newsgroups to post to, instead of the configured ones
  --restart                  forget an unfinished upload of this file and start over
  --no-verify                skip checking that every article arrived

post, preview: small versions of a video for slow connections, in the same link.
Needs ffmpeg. Uses the graphics chip where that works.
  --sizes <a,b>              which to make, of ${Object.keys(dmid.convert.SIZES).join(', ')}
                             (default 480; none makes no small version)
  --no-stills                leave out the strip of still pictures
  --encoder <name>           ${dmid.convert.MAKERS.join(', ')}

play, get
  --quality <name>           480p for example, smallest, or original. By default
                             the page picks what the connection can carry, and
                             get downloads the original

play
  --port <n>                 port of the local web server (default: any free one)
  --listen <address>         let other computers connect, for example 0.0.0.0
  --player <command>         start this player, for example mpv or vlc
  --open                     open the page in the default browser

get
  -o, --output <path>        where to save (default: the name in the link)

check, heal
  --full                     download and check everything, not just ask if it exists

Everywhere
  --config <file>            settings file (default: ${dmid.config.defaultPath(process.env)})
  -v, --verbose              say more about what is going on
  -h, --help                 show this text

Settings can also come from DMID_HOST, DMID_PORT, DMID_TLS, DMID_USER, DMID_PASS,
DMID_CONNECTIONS, DMID_GROUPS and DMID_FROM. Guide: docs/dmid/README.md
`;

class UsageError extends Error {}

const size = n => {
	const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
	let i = 0;
	while(n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
	return (i ? n.toFixed(n < 10 ? 2 : 1) : n) + ' ' + units[i];
};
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

function readLink(arg) {
	if(!arg) throw new UsageError('This command needs a link or a .dmid file');
	if(!/^magnet:/i.test(arg)) {
		let text;
		try { text = fs.readFileSync(arg, 'utf8'); } catch(e) {
			throw new UsageError(`"${arg}" is neither a DMID link nor a file that can be read. Put quotes around links: they contain "&"`);
		}
		if(text.length > 16384) throw new UsageError(`${arg} is not a .dmid file`);
		// An unfinished upload's journal starts with the link too, but the
		// upload is not complete, so do not accept it here.
		arg = text.trim().split('\n')[0];
	}
	return dmid.link.parse(arg);
}

const cleanup = [];

function connect(opts, wantPosting) {
	const conf = dmid.config.load({ file: opts.config });
	if(opts.sizes !== undefined || opts['no-stills'] || opts.encoder !== undefined) {
		const small = Object.assign({}, conf.small || { sizes: [] });
		if(opts.sizes !== undefined) small.sizes = opts.sizes === 'none' ? [] : opts.sizes.split(',').map(s => s.trim().replace(/p$/i, ''));
		if(opts['no-stills']) small.stills = false;
		if(opts.encoder !== undefined) small.encoder = opts.encoder;
		try { conf.small = dmid.config.checkSmall(small); } catch(e) { throw new UsageError(e.message.replace(/^small\./, '--')); }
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
	if(asked && skipped.length && plan.want.versions.length) status.log(`Not made: ${listNames(skipped.map(s => s + 'p'))}. The original (${plan.info.width} × ${plan.info.height}, ${(plan.info.bitrate / 1e6).toFixed(1)} Mbit/s) is too small for that to help.`);
	if(plan.want.versions.length) return Object.assign(plan, { settings });
	if(asked) status.log('This video is small enough already: no smaller version is needed.');
	return null;
}
// Follows the work on small versions. `text` is what to show about it.
function versionSteps({ want, settings }) {
	const names = listNames([...want.versions.map(v => v.size + 'p'), ...(want.stills ? ['still pictures'] : [])]);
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
		...(list.stills ? [`${list.stills.at.length - 1} still pictures`] : [])])}.`;
}

// The uploads that belong to a link: its small versions and still pictures.
const partsOf = list => list ? [...list.versions.map(v => ({ what: versionName(v), link: v.link })),
	...(list.stills ? [{ what: 'still pictures', link: list.stills.link }] : [])] : [];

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
	const show = progressLine({ post: 'Uploading', verify: 'Checking' }, cs || dmid.link.DEFAULTS.cs, () => steps && steps.text ? ` | ${steps.text}` : '');
	const result = await (small ? dmid.small.uploadVideo : dmid.upload)(Object.assign({}, conn, {
		file, cs, gs: wholeNumber(opts, 'group-size'), gp: wholeNumber(opts, 'parity'),
		name: opts.name, restart: opts.restart, verify: !opts['no-verify'],
		log: m => status.log(m), debug: m => opts.verbose && status.log(m), signal: abort.signal,
		onprogress: p => {
			busy = p.done < p.total || (p.phase === 'post' && !opts['no-verify']);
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

// Reports on one upload of a link; what: which, or '' for the original.
async function checkOne(what, link, read, log, opts) {
	const reader = opts.full ? new dmid.Reader(link, read, { log }) : null;
	const r = await dmid.survey(link, read, progressLine({ check: 'Checking' + (what && ` ${what}`) }), reader);
	console.log((what && `${what[0].toUpperCase()}${what.slice(1)}: `) + `${r.layout.articles - r.missing.length - r.unknown.length} of ${r.layout.articles} articles are available.`);
	if(r.unknown.length) {
		console.log(`${r.unknown.length} could not be checked, because the server had a problem: ${r.unknown[0].error.message}. Try again later.`);
		problem(70);
	}
	if(r.lost.length) {
		console.log(`${r.lost.length} of ${r.layout.groups} groups have lost more than can be repaired:`);
		for(const e of r.lost.slice(0, 20)) {
			const from = r.layout.groupFirst(e.group) * link.cs;
			console.log(`  bytes ${from} to ${Math.min(link.xl, from + link.gs * link.cs) - 1}: ${e.d} parts missing, ${link.gp - e.p} repair articles left`);
		}
		problem(2);
	}
	if(r.damaged.length) {
		console.log(`${r.damaged.length} of ${r.layout.groups} groups have missing articles that can still be rebuilt. Run "dmid heal" before more are lost.`);
		problem(1);
	}
	return !r.missing.length && !r.unknown.length;
}

async function healOne(what, link, conn, opts) {
	const reader = new dmid.Reader(link, conn.read, { log: conn.log });
	const r = await dmid.heal(link, reader, Object.assign({}, conn, {
		full: opts.full, log: m => status.log(m), onprogress: progressLine({ check: 'Checking' + (what && ` ${what}`), heal: 'Re-posting' + (what && ` ${what}`) })
	}));
	console.log((what && `${what[0].toUpperCase()}${what.slice(1)}: `) + (r.restored ? `Re-posted ${r.restored} articles.` : 'Nothing to re-post.'));
	if(r.failed.length) {
		console.log(`${r.failed.length} articles could not be re-posted: ${r.failed[0].error.message}`);
		problem(1);
	}
	if(r.unknown.length) {
		console.log(`${r.unknown.length} articles could not be checked, because the server had a problem: ${r.unknown[0].error.message}. Try again later.`);
		problem(1);
	}
	if(r.lost.length) {
		console.log(`${r.lost.length} of ${r.layout.groups} groups have lost too much to be rebuilt.`);
		problem(2);
	}
}

const commands = {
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
		const link = dmid.link.create({ xl: dmid.link.DEFAULTS.cs, gp: 0, dn: 'test' });
		const crypto = require('crypto');
		const plain = crypto.randomBytes(link.xl);
		const placer = new dmid.Placer(link, { post, read, posting, log: m => status.log('  ' + m) });
		console.log(`Posting one ${size(link.xl)} test article to ${posting.groups.join(', ')} on ${post.server.host}`);
		const attempt = await placer.place('d', 0, plain, 0);
		console.log('  accepted, with our Message-ID');
		const reader = new dmid.Reader(link, read);
		const started = Date.now();
		for(let wait = 1000; ; wait = Math.min(wait * 2, 30000)) {
			reader.gone.clear();
			const got = await reader.article('d', 0);
			if(got) {
				if(!got.equals(plain)) throw new Error('The article came back different');
				console.log(`  read back and identical after ${duration((Date.now() - started) / 1000)}` + (attempt ? ` (attempt ${attempt + 1})` : ''));
				console.log('This server works with dmid.');
				return;
			}
			if(Date.now() - started > 300000)
				throw new Error('The server accepted the article but it did not become readable within 5 minutes. It may be blocking or renaming posts');
			await sleep(wait);
		}
	},

	async post(args, opts) {
		if(!args.length) throw new UsageError('post needs a file');
		if(args.length > 1 && opts.name !== undefined) throw new UsageError('--name works with one file at a time');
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
	},

	async play(args, opts) {
		if(args.length > 1) throw new UsageError('play takes one link. You can paste more on its page');
		const link = args.length ? readLink(args[0]) : null;
		if(opts.player && !link) throw new UsageError('--player needs a link to play');
		const quality = opts.quality;
		if(quality !== undefined && !link) throw new UsageError('--quality needs a link to play');
		const { read } = connect(opts);
		const server = new dmid.StreamServer(read, { log: m => opts.verbose && status.log(m) });
		cleanup.push(() => server.close());
		await server.listen(wholeNumber(opts, 'port') || 0, opts.listen);
		const item = link && server.open(dmid.link.format(link));
		let source = item;
		if(quality !== undefined && quality !== 'original') {
			await server.lookup(item);
			try { source = server.choose(item, quality); } catch(e) { throw new UsageError(e.message); }
			server.quality = source === item ? 'original' : dmid.versions.label(source.version);
		} else if(quality) server.quality = 'original';
		console.log(`Page:   ${server.pageUrl(item)}`);
		if(item) console.log(`Stream: ${server.mediaUrl(source)}`);
		if(item && quality === undefined) {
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
		const { read, log } = connect(opts);
		const link = await chosenLink(readLink(args[0]), read, opts.quality);
		const out = path.resolve(opts.output || dmid.link.safeName(link));
		if(fs.existsSync(out)) throw new UsageError(`${out} already exists`);
		// The partial file is tied to this link, so that a resumed download
		// never continues another one's data.
		const tag = new dmid.Sealer(link).address('part', 0, 0).slice(0, 8);
		const part = `${out}.${tag}.part`;
		const reader = new dmid.Reader(link, read, { log });
		const fd = await fs.promises.open(part, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o666);
		try {
			let at = Math.floor(Math.min((await fd.stat()).size, link.xl) / link.cs) * link.cs;
			await fd.truncate(at);
			if(at) status.log(`Continuing at ${size(at)}`);
			const show = progressLine({ get: 'Downloading' });
			for(let tries = 0; at < link.xl;) {
				try {
					for await(const data of reader.stream(at, link.xl - 1)) {
						let done = 0;
						while(done < data.length) done += (await fd.write(data, done, data.length - done, at + done)).bytesWritten;
						at += data.length;
						tries = 0;
						show({ phase: 'get', done: Math.ceil(at / link.cs), total: reader.layout.chunks });
					}
				} catch(e) {
					// Ride out network outages of up to about 20 minutes, but not
					// one that was there from the start: that is a wrong setting.
					if(!['network', 'limit'].includes(e.kind) || !reader.stats.fetched || ++tries > 40) throw e;
					status.log(`${e.message}. Trying again`);
					await sleep(Math.min(30000, 2000 * tries));
				}
			}
			await fd.sync();
		} finally {
			await fd.close();
		}
		fs.renameSync(part, out);
		status.log(`Saved ${out}` + (reader.stats.repaired ? ` (${reader.stats.repaired} missing parts were repaired)` : ''));
	},

	async check(args, opts) {
		const link = readLink(args[0]);
		const { read, log } = connect(opts);
		let complete = await checkOne('', link, read, log, opts);
		const list = await dmid.versions.fetchList(link, read, true);
		for(const p of partsOf(list)) complete = await checkOne(p.what, p.link, read, log, opts) && complete;
		if(list && list.copies < dmid.versions.COPIES) {
			console.log(`Only ${list.copies} of ${dmid.versions.COPIES} copies of the list of small versions are left. Run "dmid heal".`);
			problem(1);
			complete = false;
		}
		if(complete) console.log('The upload is complete.');
	},

	async heal(args, opts) {
		const link = readLink(args[0]);
		const conn = connect(opts, true);
		await healOne('', link, conn, opts);
		const list = await dmid.versions.fetchList(link, conn.read, true);
		for(const p of partsOf(list)) await healOne(p.what, p.link, conn, opts);
		const n = list ? await dmid.versions.postList(new dmid.Placer(link, conn), list.text) : 0;
		if(n) console.log(`List of small versions: Re-posted ${n} copies.`);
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

	async info(args) {
		const link = readLink(args[0]);
		const l = new dmid.Layout(link);
		console.log(`Name:     ${dmid.link.safeName(link)}`);
		console.log(`Size:     ${size(link.xl)} (${link.xl} bytes)`);
		console.log(`Articles: ${l.chunks} data + ${l.parityArticles} repair, up to ${size(link.cs)} each`);
		console.log(`Repair:   any ${link.gp} missing articles in each group of ${link.gs} + ${link.gp}`);
	}
};
commands.serve = commands.play;

async function main() {
	let parsed;
	try {
		parsed = parseArgs({
			allowPositionals: true,
			options: {
				config: { type: 'string' }, verbose: { type: 'boolean', short: 'v' }, help: { type: 'boolean', short: 'h' },
				name: { type: 'string' }, parity: { type: 'string' }, 'group-size': { type: 'string' }, 'chunk-size': { type: 'string' },
				groups: { type: 'string' }, restart: { type: 'boolean' }, 'no-verify': { type: 'boolean' },
				port: { type: 'string' }, listen: { type: 'string' }, player: { type: 'string' }, open: { type: 'boolean' },
				output: { type: 'string', short: 'o' }, full: { type: 'boolean' }, quality: { type: 'string' },
				sizes: { type: 'string' }, 'no-stills': { type: 'boolean' }, encoder: { type: 'string' }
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
process.on('SIGINT', () => {
	if(status.shown) process.stderr.write('\n');
	stop();
	process.exit(130);
});
process.on('SIGTERM', () => { stop(); process.exit(143); });

main().then(stop, e => {
	stop();
	if(status.shown) process.stderr.write('\n');
	process.stderr.write(`dmid: ${e.message}\n`);
	if(e instanceof UsageError) process.stderr.write('Run "dmid --help" for usage.\n');
	else if(process.env.DMID_DEBUG) process.stderr.write(e.stack + '\n');
	process.exitCode = e instanceof UsageError ? 64 : 70;
});
