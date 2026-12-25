"use strict";

// How fast dmid uploads, downloads, checks and repairs, and what that takes of the
// computer. A news server in memory leaves the network out of it. Each measurement is
// a process of its own, so that neither the server nor the ones before are counted.
// Run: node test/bench/dmid-bench.js [--size=500M] [--connections=20] [--runs=3] [--latency=0] [--tls] [--js] [--json] [name…]
//   --latency  how many milliseconds a request and its answer take on the way together
//   --tls      with encrypted connections, which needs openssl. The server is slower then
//   --js       all in JavaScript, without the compiled code of lib/dmid/wasm
//   --json     prints the numbers for other programs
//   --with     a command that does the work instead of lib/dmid. For each line of JSON that says what to do it answers
//              with one. "cd android && ./gradlew :core:bench" measures the code of the Android app like that

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync, fork, spawn } = require('child_process');
const { once } = require('events');
const readline = require('readline');
const dmid = require('../../lib/dmid');
const { MockNntp } = require('../support/mock-nntp');

const posting = { from: 'bench <bench@example.com>', groups: ['alt.binaries.test'] };
const layoutOf = link => new dmid.Layout(link, 1), sealerOf = link => new dmid.Sealer(link);

// name -> { about, prepare(ctx), work(job), bytes, atLeast }. prepare runs in this process
// and returns what the other one needs to know; work runs there, between the two times.
// bytes: how much that stands for, if it is not the file. atLeast: so many groups have to
// be in the file.
const ALL = {
	upload: {
		about: 'Upload',
		prepare: ({ file }) => ({ file }),
		work: ({ file }, pool, dir) => dmid.upload({ file, post: pool, read: [pool], posting, verifyDelays: [5], linkFile: path.join(dir, 'link'), journal: path.join(dir, 'journal') })
	},
	download: { about: 'Download', prepare: ({ link }) => ({ link }), work: get },
	'lost-1': { about: 'Download, 1 of 64 lost everywhere', prepare: ctx => ({ link: ctx.link, lost: lose(ctx, line => [line % 64]) }), work: get },
	'lost-4': { about: 'Download, 4 of 64 lost everywhere', prepare: ctx => ({ link: ctx.link, lost: lose(ctx, () => [3, 20, 33, 60]) }), work: get },
	gap: { about: 'Download, a group lost completely', atLeast: 10, prepare: ctx => ({ link: ctx.link, lost: lose(ctx, line => (line === 1 ? Array.from({ length: 68 }, (_, c) => c) : [])) }), work: get },
	play: { about: 'Play in a browser', prepare: ({ link }) => ({ link }), work: play },
	heal: {
		about: 'Repair, 4 of 64 lost everywhere',
		prepare: ctx => ({ link: ctx.link, lost: lose(ctx, () => [3, 20, 33, 60]) }),
		work: ({ link }, pool) => dmid.heal(dmid.link.parse(link), new dmid.Reader(dmid.link.parse(link), [pool]), { post: pool, read: [pool], posting, verifyDelays: [5] })
	},
	check: {
		about: 'Check 500 GB', bytes: 500e9,
		// Nobody has 500 GB for this. The server says that it has everything.
		prepare: ({ mock }) => {
			const { articles } = mock;
			mock.articles = { has: () => true };
			return { link: dmid.link.format(dmid.link.create({ xl: 500e9, dn: 'large.mp4' })), after: () => { mock.articles = articles; } };
		},
		work: async ({ link }, pool) => {
			const { ok, missing } = await dmid.survey(dmid.link.parse(link), [pool]);
			if(missing.length || ok !== layoutOf(dmid.link.parse(link)).groups) throw new Error('the check is wrong');
		}
	}
};

async function get({ link }, pool, dir) {
	const out = path.join(dir, 'out');
	await dmid.download(dmid.link.parse(link), [pool], out, {});
	return out;
}
// Through the web server, to a program that throws it away.
async function play({ link }, pool) {
	const web = new dmid.StreamServer([pool], {});
	await web.listen(0);
	const [res] = await once(http.get(web.mediaUrl(web.open(link))), 'response');
	let size = 0;
	for await(const part of res) size += part.length;
	web.close();
	if(size !== dmid.link.parse(link).xl) throw new Error('not all of it has arrived');
}

// The server loses these columns of each group. Returns how to undo that.
function lose({ mock, link }, columnsOf) {
	const l = dmid.link.parse(link), layout = layoutOf(l), sealer = sealerOf(l), gone = [];
	for(let line = 0; line < layout.groups; line++) for(const column of columnsOf(line)) {
		if(column < 64 && column >= layout.groupCount(line)) continue;
		const id = sealer.messageId(...layout.articleAt(line, column), 0);
		gone.push([id, mock.articles.get(id)]);
		mock.articles.delete(id);
	}
	return gone;
}

if(process.argv[2] === 'work') {
	process.on('message', async ({ name, job, config, dir }) => {
		const pool = new dmid.Pool(config, { timeout: 30000 });
		// What the system says about the most that was used counts the process that started this one.
		let memory = 0;
		setInterval(() => { memory = Math.max(memory, process.memoryUsage.rss()); }, 20).unref();
		const cpu = process.cpuUsage(), from = performance.now();
		try {
			const out = await ALL[name].work(job, pool, dir), ms = performance.now() - from, { user, system } = process.cpuUsage(cpu);
			pool.close();
			process.send({ ms, cpu: (user + system) / 1000, memory, out: typeof out === 'string' ? out : null }, () => process.exit());
		} catch(e) { process.send({ error: e.stack }, () => process.exit(1)); }
	});
} else main().catch(e => {
	console.error(e.message);
	process.exitCode = 1;
});

// For a server on this computer.
function certificate(dir) {
	const at = name => path.join(dir, name);
	execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('key'), '-out', at('cert'), '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore', env: Object.assign({ MSYS_NO_PATHCONV: '1' }, process.env) });
	return { key: fs.readFileSync(at('key')), cert: fs.readFileSync(at('cert'), 'utf8') };
}

// Where the work is done: ask(what) resolves to what it took. practice: how many times nobody should look at.
function workplace(opts) {
	if(!opts.with) return {
		practice: 0,
		ask: async what => {
			const child = fork(__filename, ['work'], { env: Object.assign({}, process.env, opts.js ? { DMID_FORCE_JS: '1' } : {}) });
			child.send(what);
			return (await once(child, 'message'))[0];
		},
		end() {}
	};
	const child = spawn(opts.with, { shell: true, stdio: ['pipe', 'pipe', 'inherit'] }), lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	return {
		practice: 1, // it may still be busy with compiling itself
		ask: async what => {
			child.stdin.write(JSON.stringify(what) + '\n');
			const { done, value } = await lines.next();
			return done ? { error: 'it has ended without an answer' } : JSON.parse(value);
		},
		end: () => child.stdin.end()
	};
}

async function main() {
	const opts = { size: '500M', connections: '20', runs: '3', latency: '0' }, names = [];
	for(const a of process.argv.slice(2)) {
		const m = /^--(\w+)(?:=(.+))?$/.exec(a);
		if(m) opts[m[1]] = m[2] || true; else names.push(a);
	}
	for(const n of names) if(!ALL[n]) throw new Error(`There is no "${n}". There are: ${Object.keys(ALL).join(', ')}`);
	const [, n, unit] = /^(\d+)([MG]?)$/.exec(opts.size) || [], size = n * ({ M: 1e6, G: 1e9 }[unit] || 1);
	if(!size) throw new Error('--size should be a number, with M or G');

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmid-bench-')), file = path.join(dir, 'film.mp4'), results = {};
	const secure = opts.tls && certificate(dir);
	let place = null;
	const mock = await new MockNntp(secure ? { tls: secure } : {}).start(), config = mock.config({ connections: Number(opts.connections), tls: !!secure, ca: secure ? secure.cert : undefined });
	try {
		const fd = fs.openSync(file, 'w');
		for(let at = 0; at < size; at += 1e6) fs.writeSync(fd, crypto.randomBytes(Math.min(1e6, size - at)));
		fs.closeSync(fd);
		const pool = new dmid.Pool(config), { text: link } = await dmid.upload({ file, post: pool, read: [pool], posting, verifyDelays: [5] });
		pool.close();
		const kept = new Map(mock.articles), whole = fs.readFileSync(file);
		mock.opts.latency = Number(opts.latency);

		if(!opts.json) console.log(`${size / 1e6} MB, ${opts.connections} connections, ${opts.with ? '' : `Node.js ${process.version}, `}${opts.tls ? 'encrypted, ' : ''}${mock.opts.latency ? `${opts.latency} ms on the way, ` : ''}${opts.js ? 'only JavaScript, ' : ''}the middle one of ${opts.runs}\n${''.padEnd(38)}${['MB/s', 'CPU ms/MB', 'memory MB'].map(t => t.padStart(12)).join('')}`);
		for(const name of names.length ? names : Object.keys(ALL)) {
			const { about, bytes = size, atLeast = 0, prepare } = ALL[name], runs = [];
			if(layoutOf(dmid.link.parse(link)).groups < atLeast) {
				if(!opts.json) console.log(about.padEnd(38) + 'needs a larger file'.padStart(36));
				continue;
			}
			place = workplace(opts);
			for(let run = -place.practice; run < Number(opts.runs); run++) {
				mock.articles = new Map(kept);
				mock.history.clear();
				const { lost, after = () => {}, ...job } = prepare({ file, link, mock }), to = fs.mkdtempSync(path.join(dir, 'run-'));
				const r = await place.ask({ name, job, config, dir: to });
				if(r.error) throw new Error(`${name}: ${r.error}`);
				if(r.out && !fs.readFileSync(r.out).equals(whole)) throw new Error(`${name}: the file is not the same`);
				if(name === 'heal') for(const [id, was] of lost) if(!mock.articles.get(id).body.equals(was.body)) throw new Error('something else was posted');
				after();
				fs.rmSync(to, { recursive: true });
				if(run >= 0) runs.push({ speed: bytes / 1e3 / r.ms, cpu: r.cpu / (bytes / 1e6), memory: r.memory === null ? null : r.memory / 1e6 });
			}
			place.end();
			const middle = what => runs.map(r => r[what]).sort((a, b) => a - b)[runs.length >> 1], r = results[name] = { speed: middle('speed'), cpu: middle('cpu'), memory: middle('memory') };
			if(!opts.json) console.log(about.padEnd(38) + [r.speed.toFixed(r.speed < 100 ? 1 : 0), r.cpu.toFixed(r.cpu < .1 ? 4 : 2), r.memory === null ? 'unknown' : r.memory.toFixed(0)].map(t => t.padStart(12)).join(''));
		}
		if(opts.json) console.log(JSON.stringify(results));
	} finally {
		if(place) place.end();
		await mock.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
