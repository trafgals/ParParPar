"use strict";

// What a download has to leave out because a group has lost too much, and how the
// extra rows bring it back in the end. docs/dmid/PROTOCOL.md section 9.

const fs = require('fs');
const { plan, solveColumn, solveLine } = require('./rescue');
const { forEachLimit } = require('./limit');

// The chunks that are missing in the file that is being saved. Notes about them are
// kept in a file next to it, for the case that the download is stopped. Nothing in it
// is ever changed, only added to: without it, the gaps could not be told from data.
class Holes {
	// below: only the chunks before this one have been saved
	static async open(file, below) {
		const h = new Holes();
		h.file = file;
		h.chunks = new Set();
		h.fd = null;
		const text = await fs.promises.readFile(file, 'latin1').catch(e => {
			if(e.code !== 'ENOENT') throw e;
			return '';
		});
		const end = text.lastIndexOf('\n') + 1;
		// Whether there is something else in it than notes, and ones that were cut off. Then
		// nobody knows what is missing any more.
		h.damaged = false;
		for(const line of text.slice(0, end).split('\n')) {
			const m = /^([+-])(\d{1,16})$/.exec(line);
			if(m) h.chunks[m[1] === '+' ? 'add' : 'delete'](Number(m[2]));
			else if(line && !line.endsWith('?')) h.damaged = true;
		}
		if(end < text.length) await h._note('?\n'); // the last note was cut off, which must not become part of the next
		const again = [...h.chunks].filter(i => i >= below); // these are read once more
		if(again.length) await h.filled(again);
		return h;
	}
	get size() { return this.chunks.size; }
	async _note(text) {
		if(!this.fd) this.fd = await fs.promises.open(this.file, 'a', 0o666);
		await this.fd.appendFile(text);
		await this.fd.datasync();
	}
	// To be called before anything is written in place of the chunk.
	async add(chunk) {
		if(this.chunks.has(chunk)) return;
		this.chunks.add(chunk);
		await this._note(`+${chunk}\n`);
	}
	// To be called when the chunks are safely in the file.
	async filled(chunks) {
		for(const i of chunks) this.chunks.delete(i);
		await this._note(chunks.map(i => `-${i}\n`).join(''));
	}
	async close() {
		const { fd } = this;
		this.fd = null;
		if(fd) await fd.close();
	}
}

// An article is not what the plan has counted on.
class Gone extends Error {
	constructor(line, column) {
		super('An article is gone');
		Object.assign(this, { line, column });
	}
}

// Calculates what is missing in a saved file, from the rest of it and the extra rows.
//   reader: for the upload; its layout has the extra rows
//   holes:  see above
//   saved:  { read(chunk), write(Map of chunk -> content) }
//   ask:    see asker() in health.js
//   opts:   signal, priority, onprogress(share)
// Resolves to the chunks that cannot be brought back.
async function fill(reader, holes, saved, ask, opts) {
	const { signal, priority, onprogress = () => {} } = opts, { layout } = reader, { groupData, groupParity, groups } = layout, total = holes.size;
	const save = async chunks => {
		if(!chunks.size) return;
		await saved.write(chunks);
		await holes.filled([...chunks.keys()]);
		onprogress((total - holes.size) / total);
	};
	const isThere = async (type, index) => {
		const there = await ask(type, index);
		if(there) reader.isBack(type, index); // the reader may have looked for it before
		return there;
	};
	// Someone may have posted some of it again since then.
	const back = [];
	await forEachLimit(holes.chunks, 200, async i => { if(await isThere('d', i)) back.push(i); });
	for(let at = 0; at < back.length; at += 12) {
		const got = await Promise.all(back.slice(at, at + 12).map(async i => [i, await reader.article('d', i, priority, signal)]));
		await save(new Map(got.filter(([, plain]) => plain)));
	}

	const gaps = new Map(), lose = (line, column) => { gaps.set(line, (gaps.get(line) || new Set()).add(column)); };
	for(const chunk of holes.chunks) lose(...layout.placeOf('d', chunk));
	const sets = new Set([...gaps.keys()].map(line => layout.setOf(line))), looked = new Set();
	// Finds out which articles of these lines there are. The chunks of groups are in the file.
	const look = async lines => {
		const all = [];
		for(const line of lines) {
			if(looked.has(line)) continue;
			looked.add(line);
			for(let c = line < groups ? groupData : 0; c < groupData + groupParity; c++) if(layout.articleAt(line, c)) all.push([line, c]);
		}
		await forEachLimit(all, 200, async ([line, column]) => { if(!await isThere(...layout.articleAt(line, column))) lose(line, column); });
	};
	const inSets = function*(from, to) {
		for(const set of sets) for(let p = from; p < to; p++) {
			const line = layout.lineAt(set, p);
			if(line !== null) yield line;
		}
	};
	await look([...gaps.keys()]);
	await look(inSets(layout.setSize, layout.setSize + layout.rows));

	const kept = new Map(); // what was calculated and is not part of the file: `line:column` -> content
	const fetch = async (line, column) => {
		const [type, index] = layout.articleAt(line, column);
		if(type === 'd') return saved.read(index);
		const plain = kept.get(`${line}:${column}`) || await reader.article(type, index, priority, signal);
		if(!plain) throw new Gone(line, column);
		return plain;
	};
	let thorough = false;
	const take = async step => {
		// Articles that are not part of the file only matter if others are calculated from them.
		const matters = (line, column) => thorough || (line < groups && column < groupData);
		const found = [];
		if(step.column !== undefined) {
			const wanted = step.lines.filter(line => matters(line, step.column));
			for(const [line, content] of await solveColumn(layout, step, wanted, line => fetch(line, step.column), 12)) found.push([line, step.column, content]);
		} else {
			const wanted = step.columns.filter(column => matters(step.line, column));
			for(const [column, content] of await solveLine(layout, step, wanted, column => fetch(step.line, column), 12)) found.push([step.line, column, content]);
		}
		const chunks = new Map();
		for(const [line, column, content] of found) {
			const [type, index] = layout.articleAt(line, column);
			if(type === 'd') chunks.set(index, content);
			else kept.set(`${line}:${column}`, content);
			gaps.get(line).delete(column);
		}
		for(const i of chunks.keys()) reader.wasRepaired(i);
		await save(chunks);
	};
	const needed = line => line < groups;
	while(holes.size) {
		// First only with what costs little: the chunks are in the file already.
		const { steps, left } = plan(layout, gaps, thorough ? { needed, all: true } : { needed, usable: c => c < groupData });
		if([...left.keys()].some(needed)) {
			if(thorough) return [...holes.chunks].filter(i => left.has(layout.groupOf(i)));
			// Then also with columns of repair articles, and with extra rows that have
			// to be repaired themselves.
			await look(inSets(0, layout.setSize));
			thorough = true;
			continue;
		}
		try {
			let set = null;
			for(const step of steps) {
				if(signal && signal.aborted) throw signal.reason;
				const now = step.set === undefined ? layout.setOf(step.line) : step.set;
				if(now !== set) kept.clear(); // sets have nothing to do with each other
				set = now;
				await take(step);
			}
		} catch(e) {
			if(!(e instanceof Gone)) throw e;
			lose(e.line, e.column); // so find another way
			kept.clear();
			for(const chunk of holes.chunks) lose(...layout.placeOf('d', chunk));
			looked.clear();
			await look([...gaps.keys()].filter(needed));
			await look(inSets(thorough ? 0 : layout.setSize, layout.setSize + layout.rows));
			lose(e.line, e.column);
		}
	}
	return [];
}

module.exports = { Holes, fill };
