"use strict";

// News server settings, from a JSON file and/or DMID_* environment variables.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SIZES, MAKERS } = require('./convert');
const { GROUP } = require('./link');

class ConfigError extends Error {
	constructor(message) {
		super(message);
		this.name = 'ConfigError';
	}
}

function defaultPath(env) {
	if(env.DMID_CONFIG) return env.DMID_CONFIG;
	const base = env.XDG_CONFIG_HOME || (process.platform === 'win32' && env.APPDATA) || path.join(os.homedir(), '.config');
	return path.join(base, 'dmid', 'config.json');
}

const plainLine = s => typeof s === 'string' && s !== '' && !/[\u0000-\u001f\u007f]/.test(s);

// "news.example.com:443" names a port too. An IPv6 address needs [] for that.
function splitHost(text) {
	const m = /^(?:\[([^\]]+)\]|([^:]+)):([0-9]+)$/.exec(text);
	return m ? { host: m[1] || m[2], port: Number(m[3]) } : { host: text };
}

function checkServer(s, where) {
	const fail = what => { throw new ConfigError(`${where}: ${what}`); };
	if(!s || typeof s !== 'object') fail('should be an object');
	if(!plainLine(s.host) || /\s/.test(s.host)) fail('"host" is missing or not a host name');
	const tls = s.tls === undefined ? true : s.tls;
	if(typeof tls !== 'boolean') fail('"tls" should be true or false');
	const named = splitHost(s.host);
	if(named.port !== undefined && s.port !== undefined && s.port !== named.port) fail(`"host" and "port" name two different ports, ${named.port} and ${s.port}`);
	const port = named.port !== undefined ? named.port : s.port === undefined ? (tls ? 563 : 119) : s.port;
	if(!Number.isInteger(port) || port < 1 || port > 65535) fail('"port" should be a number from 1 to 65535');
	const connections = s.connections === undefined ? 8 : s.connections;
	if(!Number.isInteger(connections) || connections < 1 || connections > 100) fail('"connections" should be a number from 1 to 100');
	// These are sent as part of a command line, so a line break in one could
	// smuggle in another command.
	for(const k of ['user', 'pass'])
		if(s[k] !== undefined && s[k] !== '' && !plainLine(s[k])) fail(`"${k}" contains characters that cannot be used`);
	// An extra certificate to trust, for a server that made its own: a PEM file.
	let ca;
	if(s.ca) {
		try { ca = fs.readFileSync(s.ca, 'utf8'); } catch(e) { fail(`cannot read the "ca" file: ${e.message}`); }
	}
	return { host: named.host, port, tls, connections, user: s.user || '', pass: s.pass || '', post: s.post === true, ca };
}

function checkPosting(p) {
	p = p || {};
	const groups = p.groups === undefined ? [] : p.groups;
	if(!Array.isArray(groups) || !groups.every(g => typeof g === 'string' && GROUP.test(g)))
		throw new ConfigError('post.groups should be a list of newsgroup names');
	const from = p.from || 'dmid <poster@dmid.invalid>';
	if(!plainLine(from) || !from.includes('@')) throw new ConfigError('post.from should look like: name <address@example.com>');
	return { groups, from };
}

// The sender of an article is plain text that everybody on Usenet can read. Returns the
// address if it looks like one that somebody can be reached under, or null.
function realSender(from) {
	const m = /<?([^\s<>@]+@([^\s<>@]+))>?\s*$/.exec(from || ''), end = m ? m[2].toLowerCase().split('.') : [];
	return end.length > 1 && !['invalid', 'example', 'test', 'localhost', 'local', 'localdomain'].includes(end[end.length - 1]) && end[end.length - 2] !== 'example' ? m[1] : null;
}

// Which small versions to make when a video is posted, or null for none.
function checkSmall(s) {
	if(s === false) return null;
	if(s !== undefined && (!s || typeof s !== 'object' || Array.isArray(s))) throw new ConfigError('small should be an object, or false to make no small versions');
	const { sizes = [480], stills = true, everywhere = true, subtitles = true, encoder = 'auto' } = s || {};
	const known = Object.keys(SIZES).join(', ');
	if(!Array.isArray(sizes) || !sizes.every(n => Object.hasOwn(SIZES, n))) throw new ConfigError(`small.sizes should be a list of sizes out of ${known}`);
	for(const [name, v] of Object.entries({ stills, everywhere, subtitles })) if(typeof v !== 'boolean') throw new ConfigError(`small.${name} should be true or false`);
	if(!MAKERS.includes(encoder)) throw new ConfigError(`small.encoder should be one of ${MAKERS.join(', ')}`);
	// Without a size there is nothing, unless the others are really asked for.
	return sizes.length || (s && [s.everywhere, s.subtitles, s.stills].includes(true)) ? { sizes: sizes.map(Number), stills, everywhere, subtitles, encoder } : null;
}

// Returns { servers, posting, small, file, given }. file is null if none was read.
// given: all of it before it was checked, as `save` takes it.
function load(opts) {
	opts = opts || {};
	const env = opts.env || process.env;
	const file = opts.file || defaultPath(env);
	let raw = {}, used = null;
	if(opts.file || env.DMID_CONFIG || fs.existsSync(file)) {
		let text;
		try { text = fs.readFileSync(file, 'utf8'); } catch(e) { throw new ConfigError(`Cannot read ${file}: ${e.message}`); }
		try { raw = JSON.parse(text); } catch(e) { throw new ConfigError(`${file} is not valid JSON: ${e.message}`); }
		if(!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError(`${file} should contain a JSON object`);
		used = file;
	}

	const servers = Array.isArray(raw.servers) ? raw.servers.map(s => Object.assign({}, s)) : [];
	const number = (name, v) => {
		if(!/^[0-9]+$/.test(v)) throw new ConfigError(`${name} should be a number`);
		return Number(v);
	};
	if(env.DMID_HOST && !servers.length) servers.push({});
	if(servers.length) {
		const s = servers[0];
		if(env.DMID_HOST) {
			s.host = env.DMID_HOST;
			if(splitHost(s.host).port !== undefined) delete s.port;
		}
		if(env.DMID_PORT) s.port = number('DMID_PORT', env.DMID_PORT);
		if(env.DMID_TLS) s.tls = !/^(0|no|false|off)$/i.test(env.DMID_TLS);
		if(env.DMID_USER) s.user = env.DMID_USER;
		if(env.DMID_PASS) s.pass = env.DMID_PASS;
		if(env.DMID_CONNECTIONS) s.connections = number('DMID_CONNECTIONS', env.DMID_CONNECTIONS);
	}
	const post = Object.assign({}, raw.post);
	if(env.DMID_GROUPS) post.groups = env.DMID_GROUPS.split(',').map(s => s.trim()).filter(Boolean);
	if(env.DMID_FROM) post.from = env.DMID_FROM;
	return {
		servers: servers.map((s, i) => checkServer(s, `servers[${i}]`)),
		posting: checkPosting(post),
		small: checkSmall(raw.small),
		file: used,
		given: Object.assign({}, raw, { servers, post })
	};
}

// The file holds a password, so only its owner may read it.
function save(file, config) {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	// A new file of our own: writing to one that exists would keep its
	// permissions, or follow a link to somewhere else.
	const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.new`;
	try {
		fs.writeFileSync(temp, JSON.stringify(config, null, '\t') + '\n', { mode: 0o600, flag: 'wx' });
		fs.renameSync(temp, file);
	} catch(e) {
		fs.rmSync(temp, { force: true });
		throw e;
	}
}

module.exports = { load, save, defaultPath, splitHost, checkServer, checkPosting, realSender, checkSmall, ConfigError };
