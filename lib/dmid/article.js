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
	return Buffer.concat([Buffer.from(head, 'utf8'), yenc.encode(sealer.seal(type, index, plain), name)]);
}

// Returns the plaintext, or null if the body is damaged or not ours. Without
// expectedLength, any length will do.
function open(sealer, type, index, body, expectedLength) {
	const sealed = yenc.decode(body);
	if(!sealed) return null;
	const plain = sealer.open(type, index, sealed);
	return plain && (expectedLength === undefined || plain.length === expectedLength) ? plain : null;
}

module.exports = { build, open };
