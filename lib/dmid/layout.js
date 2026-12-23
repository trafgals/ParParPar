"use strict";

// How a file maps to chunks, groups and articles. docs/dmid/PROTOCOL.md section 3.

const ceil8 = n => Math.ceil(n / 8) * 8;

class Layout {
	constructor(link) {
		this.length = link.xl;
		this.chunkSize = link.cs;
		this.groupData = link.gs;
		this.groupParity = link.gp;
		this.chunks = Math.ceil(link.xl / link.cs);
		this.groups = Math.ceil(this.chunks / link.gs);
		this.parityArticles = this.groups * link.gp;
		this.articles = this.chunks + this.parityArticles;
	}

	chunkLength(i) {
		return i === this.chunks - 1 ? this.length - i * this.chunkSize : this.chunkSize;
	}
	groupOf(chunk) {
		return Math.floor(chunk / this.groupData);
	}
	groupFirst(g) {
		return g * this.groupData;
	}
	// Data chunks in the group: groupData, except for the last group.
	groupCount(g) {
		return Math.min(this.groupData, this.chunks - g * this.groupData);
	}
	// Repair works on equal blocks. Only a group holding nothing but a short
	// last chunk uses a block smaller than the chunk size.
	blockLength(g) {
		return ceil8(this.chunkLength(this.groupFirst(g)));
	}
	articleLength(type, index) {
		return type === 'd' ? this.chunkLength(index)
			: this.blockLength(Math.floor(index / this.groupParity));
	}
	// [type, index] of every article in a group, data first.
	*groupArticles(g) {
		const first = this.groupFirst(g), k = this.groupCount(g);
		for(let i = 0; i < k; i++) yield ['d', first + i];
		for(let r = 0; r < this.groupParity; r++) yield ['p', g * this.groupParity + r];
	}
}

module.exports = { Layout, ceil8 };
