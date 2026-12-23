"use strict";

// DMID link: everything a viewer needs to find, check and decrypt an upload.
// Format and limits are specified in docs/dmid/PROTOCOL.md section 2, those of
// library links in section 8.

const crypto = require('crypto');

const VERSION = 1;
const SALT_BYTES = 32;
const LIMITS = {
	minChunk: 1024,
	maxChunk: 4 * 1024 * 1024,
	maxGroupData: 256,
	maxGroupParity: 64,
	// A link is untrusted input. Repairing holds one group in memory, so
	// bound it here rather than let a crafted link pick the allocation size.
	// Rebuilding needs up to twice this: the group, and the rebuilt blocks.
	maxGroupBytes: 256 * 1024 * 1024,
	// Libraries. The catalogue is compressed, so bound what comes out of it too.
	maxFiles: 10000,
	maxCatalogue: 8 * 1024 * 1024,
	maxCatalogueText: 16 * 1024 * 1024,
	maxCover: 1024 * 1024,
	maxTitle: 500,
	maxDetails: 100,       // per file
	maxDetailName: 100,
	maxDetailValue: 10000
};
const DEFAULTS = { cs: 768000, gs: 64, gp: 4 };

class LinkError extends Error {
	constructor(message) {
		super(message);
		this.name = 'LinkError';
		this.code = 'DMID_LINK';
	}
}

function checkLayout(l) {
	if(!Number.isSafeInteger(l.xl) || l.xl < 1)
		throw new LinkError('File length (xl) must be a whole number of bytes, at least 1');
	if(!Number.isSafeInteger(l.cs) || l.cs < LIMITS.minChunk || l.cs > LIMITS.maxChunk || l.cs % 8 !== 0)
		throw new LinkError(`Chunk size (cs) must be a multiple of 8 between ${LIMITS.minChunk} and ${LIMITS.maxChunk}`);
	if(!Number.isSafeInteger(l.gs) || l.gs < 1 || l.gs > LIMITS.maxGroupData)
		throw new LinkError(`Group size (gs) must be between 1 and ${LIMITS.maxGroupData}`);
	if(!Number.isSafeInteger(l.gp) || l.gp < 0 || l.gp > LIMITS.maxGroupParity)
		throw new LinkError(`Repair articles per group (gp) must be between 0 and ${LIMITS.maxGroupParity}`);
	if((l.gs + l.gp) * l.cs > LIMITS.maxGroupBytes)
		throw new LinkError(`A group must not exceed ${LIMITS.maxGroupBytes} bytes; use a smaller chunk or group`);
}

function create(opts) {
	const link = {
		v: VERSION,
		salt: opts.salt ? Buffer.from(opts.salt) : crypto.randomBytes(SALT_BYTES),
		xl: opts.xl,
		cs: opts.cs === undefined ? DEFAULTS.cs : opts.cs,
		gs: opts.gs === undefined ? DEFAULTS.gs : opts.gs,
		gp: opts.gp === undefined ? DEFAULTS.gp : opts.gp,
		dn: opts.dn || ''
	};
	if(link.salt.length !== SALT_BYTES)
		throw new LinkError(`Salt must be ${SALT_BYTES} bytes`);
	checkLayout(link);
	return link;
}

function format(link) {
	let s = 'magnet:?xt=urn:dmid:' + link.salt.toString('base64url') +
		`&xl=${link.xl}&cs=${link.cs}&gs=${link.gs}&gp=${link.gp}&v=${link.v}`;
	if(link.dn) s += '&dn=' + encodeURIComponent(link.dn);
	return s;
}

function parseIntStrict(params, key) {
	const s = params.get(key);
	if(s === null) throw new LinkError(`Link is missing "${key}"`);
	if(!/^(0|[1-9][0-9]{0,15})$/.test(s)) throw new LinkError(`Link has an invalid "${key}"`);
	return Number(s);
}

const PREFIX = /^urn:dmid(-library)?:(.*)$/i;

// The fields of a link. Throws if this is not a DMID link, of either kind.
function fields(text) {
	const s = String(text).trim();
	const m = /^magnet:\?(.*)$/is.exec(s);
	if(!m) throw new LinkError('Not a DMID link: it should start with "magnet:?xt=urn:dmid:"');
	// URLSearchParams also decodes %3A, which some apps put in "urn:dmid:".
	const params = new URLSearchParams(m[1]);
	for(const key of ['xt', 'xl', 'cs', 'gs', 'gp', 'v', 'dn']) {
		if(params.getAll(key).length > 1) throw new LinkError(`Link has "${key}" more than once`);
	}
	const xt = PREFIX.exec(params.get('xt') || '');
	if(!xt) throw new LinkError('Not a DMID link: "xt" should be urn:dmid:<key>');
	const version = parseIntStrict(params, 'v');
	if(version !== VERSION)
		throw new LinkError(`Link uses DMID version ${version}; this program supports version ${VERSION}`);
	const key = Buffer.from(xt[2], 'base64url');
	// Re-encoding catches stray characters, padding and truncated keys, all
	// of which Buffer.from() would otherwise accept silently.
	if(key.length !== SALT_BYTES || key.toString('base64url') !== xt[2])
		throw new LinkError('Link key is damaged: it should be 43 characters. Check that the whole link was copied');
	return { params, key, library: !!xt[1] };
}

// Parses the link of a file.
function parse(text) {
	const { params, key, library } = fields(text);
	if(library) throw new LinkError('This link stands for a library, not for a single file');
	const link = {
		v: VERSION,
		salt: key,
		xl: parseIntStrict(params, 'xl'),
		cs: parseIntStrict(params, 'cs'),
		gs: parseIntStrict(params, 'gs'),
		gp: parseIntStrict(params, 'gp'),
		dn: params.get('dn') || ''
	};
	checkLayout(link);
	return link;
}

// Parses the link of a library: { v, library, dn }, where library is its key.
function parseLibrary(text) {
	const { params, key, library } = fields(text);
	if(!library) throw new LinkError('This link stands for a single file, not for a library');
	return { v: VERSION, library: key, dn: params.get('dn') || '' };
}
const parseEither = text => fields(text).library ? parseLibrary(text) : parse(text);

function formatLibrary(link) {
	return `magnet:?xt=urn:dmid-library:${link.library.toString('base64url')}&v=${link.v}` + (link.dn ? '&dn=' + encodeURIComponent(link.dn) : '');
}

// Tells links apart, whatever name they give to what they stand for.
function id(link) {
	const text = (link.library ? formatLibrary : format)(Object.assign({}, link, { dn: '' }));
	return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// "dn" comes from whoever made the link, so never use it as a path as is.
function safeName(link) {
	const name = (link.dn || '')
		.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
		.replace(/[/\\:*?"<>|]/g, '_')
		.replace(/^[.\s]+|[.\s]+$/g, '');
	// Shorten the part before the extension: the extension decides how the
	// file is played.
	const ext = (/\.[A-Za-z0-9]{1,10}$/.exec(name) || [''])[0];
	let short = '';
	// File systems allow 255 bytes; leave room for endings such as ".part".
	for(const ch of name.slice(0, name.length - ext.length)) {
		if(Buffer.byteLength(short + ch + ext) > 200) break;
		short += ch;
	}
	short += ext;
	// Reserved device names on Windows, with or without an extension.
	if(!short || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(short)) return 'download.bin';
	return short;
}

module.exports = { VERSION, SALT_BYTES, LIMITS, DEFAULTS, LinkError, create, format, parse, formatLibrary, parseLibrary, parseEither, id, safeName };
