"use strict";

// Extra rows: repair data across the groups of an upload, for when a group has
// lost more than its own repair articles make up for. docs/dmid/PROTOCOL.md section 9.

const { Layout, MAX_ROWS } = require('./layout');
const { Mixer } = require('./parity');

const range = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);

// Calculates the extra rows of one set of groups.
//   read(group, column, count): content of that many chunks, one after the other
//   put(type, index, plain):    takes each article; the content is only valid until it returns
//   opts: signal, and memory: about how much of that to use
async function makeRows(layout, set, read, put, opts) {
	const { rows, sets, setSize, columns, groupData, groupParity } = layout, block = layout.blockLength(0);
	const { signal, memory = 256 << 20 } = opts || {};
	const own = range(rows).map(() => new Mixer(groupData, [], [], range(groupParity, groupData), block)); // their repair articles
	// Chunks of a group that follow each other are read and calculated together. With
	// each of them, the same amount is needed for every extra row and for reading ahead.
	const most = Math.max(1, Math.min(columns, Math.floor(memory / block / (rows + 2)))), width = Math.ceil(columns / Math.ceil(columns / most));
	const mixer = new Mixer(setSize, [], [], range(rows, setSize), width * block);
	for(let column = 0; column < columns; column += width) {
		const count = Math.min(width, columns - column);
		if(column) mixer.clear();
		const parts = range(setSize).map(place => ({ place, group: layout.lineAt(set, place) })).filter(p => p.group !== null)
			.map(p => Object.assign(p, { count: Math.min(count, layout.groupCount(p.group) - column) })).filter(p => p.count > 0);
		const start = p => {
			if(!p) return null;
			const data = read(p.group, column, p.count);
			data.catch(() => {}); // reported when its turn comes
			return data;
		};
		let next = start(parts[0]);
		for(let i = 0; i < parts.length; i++) {
			const data = await next;
			if(signal && signal.aborted) throw signal.reason;
			next = start(parts[i + 1]);
			mixer.add([[parts[i].place, data]]);
		}
		for(const [k, row] of mixer.blocks.entries()) {
			const chunks = range(count).map(c => [column + c, row.subarray(c * block, (c + 1) * block)]);
			own[k].add(chunks);
			for(const [c, plain] of chunks) await put('x', (k * sets + set) * groupData + c, plain);
		}
	}
	for(const [k, repair] of own.entries())
		for(const [r, plain] of repair.take().entries()) await put('y', (k * sets + set) * groupParity + r, plain);
}

// The extra rows in a file, until they are posted. They are calculated one set after
// the other. If they were posted like that, a gap could take all rows of a set.
class RowsFile {
	constructor(fd, layout) {
		this.fd = fd;
		this.layout = layout;
		this.block = layout.blockLength(0);
		this.size = layout.extraArticles * this.block;
	}
	_at(type, index) {
		const l = this.layout, [line, column] = l.placeOf(type, index);
		return ((line - l.groups) * (l.columns + l.groupParity) + (type === 'x' ? column : l.columns + column - l.groupData)) * this.block;
	}
	async write(type, index, plain) {
		for(let done = 0; done < plain.length;) done += (await this.fd.write(plain, done, plain.length - done, this._at(type, index) + done)).bytesWritten;
	}
	async read(type, index) {
		const plain = Buffer.alloc(this.block);
		for(let done = 0; done < plain.length;) {
			const { bytesRead } = await this.fd.read(plain, done, plain.length - done, this._at(type, index) + done);
			if(!bytesRead) throw new Error('The file with the extra repair data became shorter');
			done += bytesRead;
		}
		return plain;
	}
}

// Finds out how many extra rows each set of an upload has, by looking for some of
// their articles. has(type, index): whether an article exists.
async function findRows(link, has) {
	const l = new Layout(link, MAX_ROWS), ASKED = 6;
	const there = await Promise.all(range(MAX_ROWS).map(async k => {
		// Far from each other, because what goes missing goes missing together.
		const some = range(ASKED).map(i => l.articleAt(l.groups + k * l.sets + Math.floor(i * l.sets / ASKED), Math.floor(i * l.columns / ASKED)));
		if(l.groupParity) some.push(l.articleAt(l.groups + (k + 1) * l.sets - 1, l.groupData));
		const names = new Map(some.map(([type, index]) => [type + index, [type, index]]));
		return (await Promise.all([...names.values()].map(([type, index]) => has(type, index)))).includes(true);
	}));
	const last = there.lastIndexOf(true);
	// If all that was found belongs to the first of them, the others are missing.
	return last < 0 ? 0 : Math.max(last + 1, l.rowsFor());
}

module.exports = { makeRows, RowsFile, findRows };
