"use strict";

// How a file maps to chunks, groups and articles. docs/dmid/PROTOCOL.md section 3,
// and section 9 for the extra rows.

const ceil8 = n => Math.ceil(n / 8) * 8;

const SET = 400;     // groups that share their extra rows, at most
const MAX_ROWS = 16; // extra rows of each set, at most

class Layout {
	// rows: extra rows for each set of groups. The link does not tell.
	constructor(link, rows = 0) {
		this.length = link.xl;
		this.chunkSize = link.cs;
		this.groupData = link.gs;
		this.groupParity = link.gp;
		this.chunks = Math.ceil(link.xl / link.cs);
		this.groups = Math.ceil(this.chunks / link.gs);
		this.parityArticles = this.groups * link.gp;

		// Extra rows are calculated across the groups of a set. The groups are dealt
		// out to the sets in turn, so that a gap in an upload hits all sets alike.
		// Where it makes no difference, a "line" is a group or an extra row: from
		// `groups` on, the numbers of lines are those of extra rows.
		this.rows = rows;
		this.sets = Math.ceil(this.groups / SET);
		this.setSize = Math.ceil(this.groups / this.sets); // of the largest
		this.lines = this.groups + this.sets * rows;
		this.columns = this.groupCount(0);
		this.extraArticles = this.sets * rows * (this.columns + link.gp);
		this.articles = this.chunks + this.parityArticles + this.extraArticles;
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
	// Chunks in a line: groupData, except for the last group.
	groupCount(line) {
		return line < this.groups ? Math.min(this.groupData, this.chunks - line * this.groupData) : this.columns;
	}
	// Repair works on equal blocks. Only a group holding nothing but a short
	// last chunk uses a block smaller than the chunk size.
	blockLength(line) {
		return ceil8(this.chunkLength(line < this.groups ? this.groupFirst(line) : 0));
	}
	articleLength(type, index) {
		return type === 'd' ? this.chunkLength(index)
			: this.blockLength(type === 'p' ? Math.floor(index / this.groupParity) : 0);
	}

	// The article at a place in the table that has a row for each line. The columns
	// are first the chunks and then, from groupData on, the repair articles.
	// null where the last group has no more chunks.
	articleAt(line, column) {
		const extra = line >= this.groups, n = extra ? line - this.groups : line;
		if(column >= this.groupData) return [extra ? 'y' : 'p', n * this.groupParity + column - this.groupData];
		return column < this.groupCount(line) ? [extra ? 'x' : 'd', n * this.groupData + column] : null;
	}
	// The other way round: [line, column]
	placeOf(type, index) {
		const chunk = type === 'd' || type === 'x', width = chunk ? this.groupData : this.groupParity;
		return [Math.floor(index / width) + (type === 'x' || type === 'y' ? this.groups : 0), index % width + (chunk ? 0 : this.groupData)];
	}
	// [type, index] of every article in a line, data first.
	*groupArticles(line) {
		const k = this.groupCount(line);
		for(let c = 0; c < k; c++) yield this.articleAt(line, c);
		for(let r = 0; r < this.groupParity; r++) yield this.articleAt(line, this.groupData + r);
	}

	setOf(line) {
		return (line < this.groups ? line : line - this.groups) % this.sets;
	}
	// Where a line stands in its set. The extra rows have the places from setSize on,
	// as repair blocks have in parity.js.
	placeInSet(line) {
		return line < this.groups ? Math.floor(line / this.sets) : this.setSize + Math.floor((line - this.groups) / this.sets);
	}
	// null if this set has one group less than the largest.
	lineAt(set, place) {
		if(place >= this.setSize) return this.groups + (place - this.setSize) * this.sets + set;
		const g = place * this.sets + set;
		return g < this.groups ? g : null;
	}

	// How many extra rows each set should get. percent: how much they may add to
	// the upload, about. A small upload gets none, because even one would be a lot.
	rowsFor(percent = 1) {
		const n = Math.max(0, Math.min(MAX_ROWS, Math.ceil(this.setSize * percent / 100)));
		return n <= this.setSize * Math.max(10, percent) / 100 ? n : 0;
	}
}

module.exports = { Layout, ceil8, MAX_ROWS };
