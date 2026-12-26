"use strict";

// Key derivation, Message-IDs and per-article encryption.
// docs/dmid/PROTOCOL.md sections 4 and 5, 8 for libraries, and 10 for notes.

const crypto = require('crypto');

const MAX_ATTEMPTS = 5;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const OVERHEAD = NONCE_BYTES + TAG_BYTES;

class Sealer {
	// link: of a file, of a library, or the one that devices share
	constructor(link) {
		this.scheme = link.library ? 'dmid-library' : link.sync ? 'dmid-sync' : 'dmid';
		// The salt itself is never used as a key: each use gets its own subkey.
		const sub = use => Buffer.from(crypto.hkdfSync('sha256', link.library || link.sync || link.salt, Buffer.alloc(0), `${this.scheme}-${use}-v1`, 32));
		this.addressKey = sub('addressing');
		this.encryptionKey = sub('encryption');
		this.nonceKey = sub('nonce');
		this.layoutTag = link.library || link.sync ? '' : `:${link.xl}:${link.cs}:${link.gs}:${link.gp}`;
	}

	// 64 hex digits; the Message-ID is built from its two halves.
	address(type, index, attempt) {
		return crypto.createHmac('sha256', this.addressKey)
			.update(`${type}:${index}:${attempt}`, 'ascii').digest('hex');
	}
	messageId(type, index, attempt) {
		const h = this.address(type, index, attempt);
		return `<${h.slice(0, 32)}@${h.slice(32)}.invalid>`;
	}

	// Ties an article to its position and to the link's layout, so a moved
	// article or an edited link fails authentication instead of playing noise.
	_aad(type, index) {
		return Buffer.from(`${this.scheme}-v1:${type}:${index}${this.layoutTag}`, 'ascii');
	}

	// Returns the article in parts that follow each other.
	seal(type, index, plain) {
		const aad = this._aad(type, index);
		// The nonce is derived from the content. Re-posting the same article
		// gives the same bytes, and if the source file changed under a resumed
		// upload the nonce changes too, so a nonce never covers two messages.
		const nonce = crypto.createHmac('sha256', this.nonceKey)
			.update(aad).update('\0').update(plain).digest().subarray(0, NONCE_BYTES);
		const c = crypto.createCipheriv('aes-256-gcm', this.encryptionKey, nonce, { authTagLength: TAG_BYTES });
		c.setAAD(aad);
		return [nonce, c.update(plain), c.final(), c.getAuthTag()];
	}

	// Returns the plaintext, or null if the article is not authentic.
	open(type, index, sealed) {
		if(sealed.length < OVERHEAD) return null;
		const d = crypto.createDecipheriv('aes-256-gcm', this.encryptionKey,
			sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
		d.setAAD(this._aad(type, index));
		d.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
		const plain = d.update(sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES));
		try {
			d.final();
		} catch(e) {
			return null;
		}
		return plain;
	}
}

module.exports = { Sealer, MAX_ATTEMPTS, OVERHEAD };
