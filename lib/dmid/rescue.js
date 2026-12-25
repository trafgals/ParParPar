"use strict";

// Bringing back what is missing of an upload, along the groups and down the columns
// of its extra rows. docs/dmid/PROTOCOL.md section 9.
//
// The upload is seen as a table here, with a row for each line (see Layout) and a
// column for each of its articles. A line can be completed if it has lost no more than
// it has repair articles. A column of a set can be if no more is missing in it than the
// set has extra rows. One makes the other possible, until all is there or nothing helps.

const { Mixer } = require('./parity');
const { forEachLimit } = require('./limit');

// Works out in which order the missing articles can be calculated.
//   gaps: Map of line -> Set of the columns in which its article is missing
//   opts.needed(line):    whether this line has to be complete in the end; by default all.
//                         Without it, others are only completed if opts.all is set
//   opts.usable(column):  whether a column can be used; by default all
// Returns { steps, left }: left is what stays missing, in the form of gaps. A step is
//   { line, columns }       complete a line with its own repair articles
//   { set, column, lines }  calculate the articles of these lines down a column
// and has a level: it needs nothing but steps of lower levels.
function plan(layout, gaps, opts) {
	const { needed = () => true, usable = () => true, all = !(opts && opts.needed) } = opts || {};
	const sets = new Map(), steps = [], left = new Map();
	for(const [line, columns] of gaps) {
		if(!columns.size) continue;
		const set = layout.setOf(line);
		if(!sets.has(set)) sets.set(set, new Map());
		sets.get(set).set(line, new Set(columns));
	}
	for(const [set, open] of sets) {
		const inLine = new Map(), inColumn = new Map(); // the highest level that anything there has come from
		const take = (step, cells, level) => {
			steps.push(Object.assign(step, { level }));
			for(const [line, column] of cells) {
				inLine.set(line, Math.max(level, inLine.get(line) || 0));
				inColumn.set(column, Math.max(level, inColumn.get(column) || 0));
				const lost = open.get(line);
				lost.delete(column);
				if(!lost.size) open.delete(line);
			}
		};
		const alongLines = () => {
			for(const [line, lost] of open) {
				if(lost.size > layout.groupParity || !(all || needed(line))) continue;
				const columns = [...lost];
				take({ line, columns }, columns.map(c => [line, c]), 1 + (inLine.get(line) || 0));
			}
		};
		alongLines();
		while([...open.keys()].some(needed)) {
			const missing = new Map(); // column -> lines
			for(const [line, lost] of open) for(const c of lost) missing.set(c, (missing.get(c) || []).concat(line));
			// The column that helps the most. If several do, then one of chunks rather than
			// of repair articles, because a reader has most of them already, and one that
			// does not have to wait for others to be completed.
			let best = null;
			for(const [column, lines] of missing) {
				if(lines.length > layout.rows || !usable(column)) continue;
				const worth = lines.filter(needed).length * 100 + lines.length + (column < layout.groupData ? .5 : 0) - Math.min(.4, (inColumn.get(column) || 0) * .01);
				if(!best || worth > best.worth) best = { worth, column, lines };
			}
			if(!best) break;
			const { column, lines } = best;
			take({ set, column, lines }, lines.map(line => [line, column]), 1 + (inColumn.get(column) || 0));
			alongLines();
		}
		for(const [line, lost] of open) left.set(line, lost);
	}
	return { steps, left };
}

// The repair data was made from something else.
class ForeignRowsError extends Error {
	constructor() {
		super('The extra repair data does not belong to this file');
		this.name = 'ForeignRowsError';
	}
}

// Calculates some articles from others that belong together: those of a line, or
// those in a column of a set. They are known by their positions, as in parity.js.
//   size:  how many data blocks the code counts with
//   all:   the positions at which there is an article
//   lost:  those that are missing
//   wanted: those to calculate, all of them lost
//   fetch(position): promise of the content of one that is not lost
//   limit: how many to fetch at a time, as for forEachLimit
// Returns the contents in the order of `wanted`, all as long as a block.
async function solve(size, all, lost, wanted, fetch, block, limit) {
	const missing = lost.filter(p => p < size), repair = all.filter(p => p >= size && !lost.includes(p));
	if(repair.length < missing.length) throw new Error('not enough repair articles');
	const using = repair.slice(0, missing.length);
	// One that is not needed shows whether the result is right. Whoever has the link
	// could have put something else there.
	const spare = missing.length ? repair.slice(missing.length, missing.length + 1) : [];
	const mixer = new Mixer(size, missing, using, [...wanted, ...spare], block);
	const check = spare.length ? fetch(spare[0]) : null;
	if(check) check.catch(() => {}); // reported below
	await forEachLimit([...all.filter(p => p < size && !lost.includes(p)), ...using], limit, async p => mixer.add([[p, await fetch(p)]]));
	const there = await check, found = mixer.take();
	// That of a short last group is shorter than a block.
	if(there && !there.equals(found[wanted.length].subarray(0, there.length))) throw new ForeignRowsError();
	return found.slice(0, wanted.length);
}
const trimmed = (layout, line, column, block) => block.subarray(0, layout.articleLength(...layout.articleAt(line, column)));

// Takes a step from plan() that goes down a column. wanted: the lines whose articles
// are of interest. fetch(line): content of another one in this column.
// Returns a Map of line -> content.
async function solveColumn(layout, { set, column, lines }, wanted, fetch, limit) {
	const place = line => layout.placeInSet(line), all = [];
	for(let p = 0; p < layout.setSize + layout.rows; p++) {
		const line = layout.lineAt(set, p);
		if(line !== null && layout.articleAt(line, column)) all.push(p);
	}
	const found = await solve(layout.setSize, all, lines.map(place), wanted.map(place), p => fetch(layout.lineAt(set, p)), layout.blockLength(0), limit);
	return new Map(wanted.map((line, i) => [line, trimmed(layout, line, column, found[i])]));
}
// Takes a step that goes along a line. wanted: the columns that are of interest.
// Returns a Map of column -> content.
async function solveLine(layout, { line, columns }, wanted, fetch, limit) {
	const all = [];
	for(let c = 0; c < layout.groupData + layout.groupParity; c++) if(layout.articleAt(line, c)) all.push(c);
	const found = await solve(layout.groupData, all, columns, wanted, fetch, layout.blockLength(line), limit);
	return new Map(wanted.map((column, i) => [column, trimmed(layout, line, column, found[i])]));
}

module.exports = { plan, solveColumn, solveLine, ForeignRowsError };
