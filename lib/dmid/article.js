"use strict";

// Turns plaintext chunks into complete Usenet articles and back.

const yenc = require('./yenc');

function build(sealer, type, index, attempt, plain, posting) {
	const address = sealer.address(type, index, attempt);
	const name = address.slice(0, 32); // says nothing the Message-ID does not
	const head = `From: ${posting.from}\r\n` +
		`Newsgroups: ${posting.groups.join(',')}\r\n` +
		`Subject: ${name}\r\n` +
		`Message-ID: ${sealer.messageId(type, index, attempt)}\r\n\r\n`;
	return yenc.encode(sealer.seal(type, index, plain), name, head);
}

// Returns the plaintext, or null if the body is damaged or not ours. Without
// expectedLength, any length will do.
function open(sealer, type, index, body, expectedLength) {
	const sealed = yenc.decode(body);
	if(!sealed) return null;
	const plain = sealer.open(type, index, sealed);
	return plain && (expectedLength === undefined || plain.length === expectedLength) ? plain : null;
}

// Gets one from a server. Resolves to its plaintext, or null if there is no good one.
//   opts: priority and signal; expectedLength; ondamaged, called if there is a bad one
function fetch(pool, sealer, type, index, attempt, opts) {
	const { priority, signal, expectedLength, ondamaged = () => {} } = opts;
	return pool.body(sealer.messageId(type, index, attempt), { priority, signal, use: body => {
		const plain = open(sealer, type, index, body, expectedLength);
		if(!plain) ondamaged();
		return plain;
	} });
}

module.exports = { build, open, fetch };
