"use strict";

// Looking after uploads: finding out what has gone missing, posting it again, and
// adding extra rows to uploads that have none.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Layout } = require('./layout');
const { Sealer, MAX_ATTEMPTS } = require('./seal');
const { Reader } = require('./reader');
const links = require('./link');
const { checkSpace } = require('./files');
const { findRows } = require('./rows');
const { plan, solveColumn } = require('./rescue');
const { forEachLimit, keepBusy } = require('./limit');
const { Placer, Source, Journal, prepareRows, rowsFileOf, dropJournal, sameFile, UploadError } = require('./poster');
const parity = require('./parity');

// Tells whether an article exists on any of the servers, by its status. Rejects if
// that is not certain: an article is not lost because a server cannot be reached.
// opts: signal, priority
function asker(link, pools, opts) {
	const sealer = new Sealer(link);
	return async (type, index) => {
		let error = null;
		for(const pool of pools) {
			try {
				const stat = a => pool.stat(sealer.messageId(type, index, a), opts);
				if(await stat(0)) return true;
				const later = [];
				for(let a = 1; a < MAX_ATTEMPTS; a++) later.push(stat(a));
				if((await Promise.all(later)).includes(true)) return true;
			} catch(e) { error = e; }
		}
		if(error) throw error;
		return false;
	};
}
// How many extra rows each set of groups has. If none can be found, but a server had
// a problem, that is not certain. Then this rejects, or returns 0 if unsure is set.
async function countRows(link, pools, unsure, opts) {
	const ask = asker(link, pools, opts);
	let error = null;
	const rows = await findRows(link, (type, index) => ask(type, index).catch(e => {
		if(opts && opts.signal && opts.signal.aborted) throw e;
		error = e;
		return false;
	}));
	if(!rows && error && !unsure) throw error;
	return rows;
}

// Finds out which articles still exist. By default it asks for each article's
// status; with a `reader` it downloads and authenticates every article instead.
// opts: signal, priority, and
//   rows:           how many extra rows each set of groups has, if that is known
//   samples:        about how many articles to read as a test after asking for all of
//                   them, chosen by chance
// Returns:
//   layout          with the extra rows
//   missing         the articles that are gone
//   unread          how many of those the server had said to have, before it could not
//                   deliver them as samples. Then there may be more like that
//   unknown         those that a server would not talk about, or not hand over as samples,
//                   without saying that they are gone. They are not in `missing`
//   damaged, rescue, lost   the groups that have lost something: those that can repair
//                   themselves, those that need the extra rows, and those beyond repair
//   ok              the number of groups that are complete for certain
//   steps           how to bring back what can be, see rescue.js
async function survey(link, pools, onprogress, reader, opts) {
	const { signal, priority, rows, samples = 0 } = opts || {}, asking = { signal, priority }, ask = asker(link, pools, asking);
	// If a server cannot be reached, all else has to be on the others, or this rejects below.
	const layout = new Layout(link, rows === undefined ? await countRows(link, pools, true, asking) : rows);
	if(reader) reader.layout = layout;
	const has = reader ? async (type, index) => await reader.article(type, index, priority, signal) !== null : ask;
	const missing = [], unknown = [];
	let checked = 0;
	const all = function*() {
		for(let line = 0; line < layout.lines; line++) yield* layout.groupArticles(line);
	};
	await forEachLimit(all(), reader ? 24 : 200, async ([type, index]) => {
		if(signal && signal.aborted) throw signal.reason;
		try {
			if(!await has(type, index)) missing.push({ type, index });
		} catch(e) {
			if(signal && signal.aborted) throw signal.reason;
			if(e.kind !== 'protocol') throw e;
			unknown.push({ type, index, error: e });
		}
		if(onprogress) onprogress({ phase: 'check', done: ++checked, total: layout.articles });
	});
	const tried = samples && !reader ? await trySome(link, pools, layout, new Set([...missing, ...unknown].map(m => m.type + m.index)), samples, asking) : { bad: [], unknown: [] };
	missing.push(...tried.bad);
	unknown.push(...tried.unknown);
	missing.sort((a, b) => a.type < b.type ? -1 : a.type > b.type ? 1 : a.index - b.index);

	const gaps = new Map(); // line -> columns
	for(const { type, index } of missing) {
		const [line, column] = layout.placeOf(type, index);
		if(!gaps.has(line)) gaps.set(line, new Set());
		gaps.get(line).add(column);
	}
	const { steps, left } = plan(layout, gaps), damaged = [], rescue = [], lost = [];
	for(const [line, columns] of [...gaps].sort((a, b) => a[0] - b[0])) {
		if(line >= layout.groups) continue;
		const d = [...columns].filter(c => c < link.gs).length;
		(left.has(line) ? lost : columns.size > link.gp ? rescue : damaged).push({ group: line, d, p: columns.size - d });
	}
	// Groups with articles that could not be checked are not known to be fine.
	const doubtful = new Set([...missing, ...unknown].map(({ type, index }) => layout.placeOf(type, index)[0]).filter(line => line < layout.groups));
	return { layout, missing, unknown, unread: tried.bad.length, damaged, rescue, lost, ok: layout.groups - doubtful.size, steps, gaps };
}

// Reads some articles, and returns those of them that cannot be read, and those with
// which the server had a problem. `count` can be a fraction: with 0.1, it is one article
// in one of ten calls.
async function trySome(link, pools, layout, without, count, { signal, priority }) {
	const reader = new Reader(link, pools, { cacheBytes: 1 }), some = new Map(), wanted = Math.floor(count + Math.random());
	for(let tries = 0; some.size < Math.min(wanted, layout.articles - without.size) && tries < wanted * 10; tries++) {
		const line = crypto.randomInt(layout.lines), all = [...layout.groupArticles(line)], [type, index] = all[crypto.randomInt(all.length)];
		if(!without.has(type + index)) some.set(type + index, { type, index, unread: true });
	}
	reader.layout = layout;
	const bad = [], unknown = [];
	await forEachLimit(some.values(), 8, async item => {
		try { if(await reader.article(item.type, item.index, priority, signal) === null) bad.push(item); } catch(e) {
			if(e.kind !== 'protocol') throw e;
			unknown.push({ type: item.type, index: item.index, error: e });
		}
	});
	return { bad, unknown };
}

// How much has to be read for a step.
function cost(layout, step) {
	if(step.column === undefined) return layout.groupCount(step.line) * layout.blockLength(step.line);
	return Math.min(layout.setSize, Math.ceil(layout.groups / layout.sets)) * layout.blockLength(0);
}
// Picks the steps to take if no more than `limit` bytes may be read: first those that
// save groups that cannot repair themselves any more, then the groups that have lost
// the most. Returns { chosen, skipped: bytes that the others would need }.
function choose(layout, steps, limit) {
	const bytes = list => list.reduce((n, s) => n + cost(layout, s), 0), all = bytes(steps);
	if(limit === undefined || all <= limit) return { chosen: steps, skipped: 0 };
	const parts = [], rest = new Set(steps);
	for(const set of new Set(steps.filter(s => s.column !== undefined).map(s => s.set))) {
		// The steps down the columns, and what makes them possible or follows from them.
		const down = steps.filter(s => s.column !== undefined && s.set === set), columns = new Set(down.map(s => s.column)), lines = new Set(down.flatMap(s => s.lines));
		parts.push([...down, ...steps.filter(s => s.column === undefined && layout.setOf(s.line) === set && (lines.has(s.line) || s.columns.some(c => columns.has(c))))]);
		for(const s of parts[parts.length - 1]) rest.delete(s);
	}
	parts.sort((a, b) => bytes(a) - bytes(b));
	for(const s of [...rest].sort((a, b) => b.columns.length - a.columns.length)) parts.push([s]);
	const chosen = new Set();
	let sum = 0;
	for(const part of parts) {
		if(sum + bytes(part) > limit) continue;
		sum += bytes(part);
		for(const s of part) chosen.add(s);
	}
	return { chosen: steps.filter(s => chosen.has(s)), skipped: all - sum };
}

// Opens the original of an upload, and makes sure that it is that. Repair data from
// another file of the same length would replace what is lost with garbage.
async function openOriginal(link, file, reader, signal) {
	const wrong = () => new UploadError(`${file} is not the file that was uploaded with this link`, { code: 'foreign' });
	const fd = await fs.promises.open(file, 'r');
	try {
		const st = await fd.stat(), layout = new Layout(link);
		if(!st.isFile() || st.size !== link.xl) throw wrong();
		const source = new Source(fd, layout, link), some = new Set([0, layout.chunks - 1]);
		while(some.size < Math.min(16, layout.chunks)) some.add(crypto.randomInt(layout.chunks));
		let same = 0;
		await Promise.all([...some].map(async i => {
			const posted = await reader.chunk(i, { signal }).catch(e => {
				if(e.name !== 'LostDataError') throw e;
				return null; // then the others have to do
			});
			if(!posted) return;
			const at = i * link.cs, own = Buffer.alloc(posted.length);
			await source._read(own, own.length, at);
			if(!own.equals(posted)) throw wrong();
			same++;
		}));
		if(!same) throw new UploadError('So much of this upload is gone that it cannot be compared with the file any more. Upload it again', { code: 'gone' });
		return { fd, source, stat: st };
	} catch(e) {
		await fd.close();
		throw e;
	}
}

// Re-posts whatever has gone missing from an upload, rebuilding it from the
// surviving articles. reader: a Reader for the same link. opts, besides those of Placer:
//   file:    the original. Then nothing has to be rebuilt, and nothing is beyond repair
//   full:    also find articles that are still there but damaged, by downloading everything
//   rows, samples: see survey
//   found:   what survey() said, if that is known
//   limit:   how many bytes may be read from the server for this. What is most urgent goes first
//   journal: for extra rows that are calculated again from the file, see addRows
// Returns what survey() does, and { restored, failed, skipped, stats }; skipped: bytes
// that would have to be read to restore the rest.
async function heal(link, reader, opts) {
	const { signal, priority } = opts, how = { signal, priority }, placer = new Placer(link, opts);
	const found = opts.found || await survey(link, opts.read, opts.onprogress, opts.full && reader, { rows: opts.rows, samples: opts.samples, signal, priority });
	const { layout, gaps } = found, { groupData, groupParity } = layout;
	reader.layout = layout;
	const original = opts.file && gaps.size ? await openOriginal(link, opts.file, reader, signal) : null;

	// The content of every article that a line has lost, from the others in it.
	const alongLine = async (line, columns) => {
		const k = layout.groupCount(line), out = new Map(), chunks = columns.filter(c => c < groupData);
		if(chunks.length === columns.length) {
			for(const c of columns) out.set(c, await reader.cell(line, c, how));
			return out;
		}
		const block = layout.blockLength(line), data = Buffer.alloc(k * block);
		await Promise.all(Array.from({ length: k }, async (_, c) => (await reader.cell(line, c, how)).copy(data, c * block)));
		const repair = parity.encode(data, k, groupData, groupParity, block);
		for(const c of columns) out.set(c, c < groupData ? data.subarray(c * block, c * block + layout.articleLength(...layout.articleAt(line, c))) : repair.subarray((c - groupData) * block, (c - groupData + 1) * block));
		return out;
	};
	const cell = async (line, column) => column < groupData ? reader.cell(line, column, how)
		: await reader.article(...layout.articleAt(line, column), priority, signal) || (await alongLine(line, [column])).get(column);
	const downColumn = step => solveColumn(layout, step, step.lines, line => cell(line, step.column), keepBusy(opts.post));

	// Parts of the work: { items: articles to post, make: their contents, level }.
	// Those of a level only need what was there before or restored on lower levels.
	const unread = new Set(found.missing.filter(m => m.unread).map(m => m.type + m.index));
	const part = (level, make, cells) => {
		const p = { level, make };
		p.items = [...cells].map(([key, line, column]) => {
			const [type, index] = layout.articleAt(line, column);
			// key: where its content is in what make() returns. taken: there may be a damaged one
			return { type, index, part: p, key, taken: opts.full || unread.has(type + index) };
		});
		return p;
	};
	const linePart = (level, line, columns, make) => part(level, make, columns.map(c => [c, line, c]));
	const columnPart = (level, column, lines, make) => part(level, make, lines.map(line => [line, line, column]));
	let steps = found.steps, skipped = 0, parts = [], extra = false;
	// Only some chunks of the file were compared so far. If anything in this group was
	// changed since, the repair articles that are left do not match it any more.
	const isSame = async (line, columns) => {
		const left = [];
		for(const [type, index] of layout.groupArticles(line)) if(!columns.has(layout.placeOf(type, index)[1])) left.push([type, index]);
		const repair = left.find(([type]) => type === 'p');
		for(const [type, index] of repair ? [repair] : left) {
			const posted = await reader.article(type, index, priority, signal);
			if(posted && !posted.equals(await original.source.plain(type, index)))
				throw new UploadError(`${opts.file} has changed since it was uploaded`, { code: 'foreign' });
		}
	};
	if(original) {
		for(const [line, columns] of gaps) if(line < layout.groups)
			parts.push(linePart(1, line, [...columns], async () => {
				const out = new Map();
				await isSame(line, columns);
				for(const c of columns) out.set(c, Buffer.from(await original.source.plain(...layout.articleAt(line, c))));
				return out;
			}));
		// A few articles of an extra row are quicker to rebuild from its others.
		extra = [...gaps].some(([line, columns]) => line >= layout.groups && columns.size > groupParity);
		steps = extra ? [] : steps.filter(s => s.column === undefined && s.line >= layout.groups);
	} else ({ chosen: steps, skipped } = choose(layout, steps, opts.limit));
	parts = parts.concat(steps.map(s => s.column === undefined ? linePart(s.level, s.line, s.columns, () => alongLine(s.line, s.columns))
		: columnPart(s.level, s.column, s.lines, () => downColumn(s))));

	// One article that cannot be placed must not keep the others from being
	// saved. A server that takes nothing at all is another matter.
	const failed = [];
	let done = 0, placed = 0, refused = 0;
	const total = parts.reduce((n, p) => n + p.items.length, 0);
	const onfailed = (item, e) => {
		if(!['LostDataError', 'ForeignRowsError'].includes(e.name) && !e.refused && e.kind !== 'protocol') throw e;
		failed.push({ type: item.type, index: item.index, error: e });
		item.failed = true;
		if((e.refused || e.kind === 'protocol') && ++refused >= 10 && !placed) throw e;
	};
	try {
		for(let level = 1; parts.some(p => p.level >= level); level++) {
			const now = parts.filter(p => p.level === level), items = now.flatMap(p => p.items);
			let last = null;
			const content = async item => {
				if(!last || last.part !== item.part) last = { part: item.part, all: await item.part.make() };
				return last.all.get(item.key);
			};
			const work = async function*() {
				for(const item of items) {
					if(item.failed) continue;
					let plain;
					try { plain = await content(item); } catch(e) {
						// What a part consists of is calculated together, so none of it is there.
						for(const i of item.part.items) onfailed(i, e);
						continue;
					}
					yield { item, plain };
				}
			};
			await forEachLimit(work(), keepBusy(opts.post), async ({ item, plain }) => {
				// A damaged copy still occupies its Message-ID: post after it.
				let from = 0;
				if(item.taken) {
					for(let a = 0; a < MAX_ATTEMPTS; a++)
						if(await placer._readable(item.type, item.index, a)) from = a + 1;
				}
				try {
					item.attempt = await placer.place(item.type, item.index, plain, from);
					placed++;
				} catch(e) { onfailed(item, e); }
				if(opts.onprogress) opts.onprogress({ phase: 'heal', done: ++done, total });
			});
			await placer.settle(items.filter(i => !i.failed), content, { onfailed });
			for(const i of items) if(!i.failed) reader.isBack(i.type, i.index);
		}
	} finally { if(original) await original.fd.close(); }
	const more = extra ? await addRows(link, reader, Object.assign({}, opts, { found })) : null;
	return Object.assign(found, {
		restored: total - failed.length + (more ? more.posted : 0), failed, skipped, stats: placer.stats, lost: original ? [] : found.lost
	});
}

// Posts the extra rows of an upload that has none yet, or what is missing of them.
//   reader: for the upload. opts, besides those of Placer:
//   file:     the original. Without it, the whole upload is read once
//   rows:     extra rows for every 100 groups, see Layout.rowsFor
//   journal:  where to keep notes, so that this can go on after a stop
//   verify:   false to not wait until all of it can be read back
//   found:    what survey() said, if that is known
// Returns { rows, posted, layout, stats }: the extra rows of each set of groups, and how
// many articles were posted.
async function addRows(link, reader, opts) {
	const { signal, log = () => {}, onprogress = () => {} } = opts, file = opts.file && path.resolve(opts.file);
	const journalFile = opts.journal || (file || path.resolve(links.safeName(link))) + '.dmid-rows', tempFile = rowsFileOf(journalFile);
	const asking = { signal, priority: opts.priority }, ask = asker(link, opts.read, asking), placer = new Placer(link, opts), text = links.format(link);
	const before = opts.found ? opts.found.layout.rows : await countRows(link, opts.read, false, asking);
	const layout = new Layout(link, Math.max(before, opts.found ? 0 : new Layout(link).rowsFor(opts.rows)));
	if(!layout.rows) throw new UploadError(`This upload is too small for extra repair data: it has only ${layout.groups} ${layout.groups === 1 ? 'group' : 'groups'}, and even one extra row would add ${Math.ceil(100 / layout.setSize)}%`, { code: 'small' });
	reader.layout = layout;

	const original = file ? await openOriginal(link, file, reader, signal) : null;
	let journal = null, made = null;
	try {
		const id = { size: link.xl, mtimeMs: original ? original.stat.mtimeMs : 0 };
		let h = fs.existsSync(journalFile) ? await Journal.header(journalFile) : null;
		if(h && (h.link !== text || h.rows !== layout.rows || h.mtimeMs !== id.mtimeMs)) h = null; // for something else
		if(!h) await dropJournal(journalFile);
		else log('Going on where this stopped before');
		journal = await Journal.open(journalFile, h ? null : Object.assign({ dmid: 1, link: text }, id, { rows: layout.rows }), layout);
		const todo = [];
		for(let line = layout.groups; line < layout.lines; line++)
			for(const [type, index] of layout.groupArticles(line)) if(journal.get(type, index) < 0) todo.push({ type, index, line });
		// Some may be there already.
		const there = new Set();
		let missing = todo;
		if(before) {
			const gone = opts.found && new Set(opts.found.missing.map(m => m.type + m.index));
			await forEachLimit(todo, 200, async item => {
				if(gone ? !gone.has(item.type + item.index) : await ask(item.type, item.index)) there.add(item);
			});
			missing = todo.filter(i => !there.has(i));
		}
		// Also what was posted before a stop, and not checked yet: it may have to be posted again.
		const needed = new Set(missing.map(i => layout.setOf(i.line))), all = [];
		for(let line = layout.groups; line < layout.lines; line++) for(const [type, index] of layout.groupArticles(line)) {
			if(journal.get(type, index) < 0) continue;
			all.push({ type, index, attempt: journal.get(type, index) });
			needed.add(layout.setOf(line));
		}
		if(needed.size) {
			const has = (await fs.promises.stat(tempFile).catch(() => null) || { blocks: 0 }).blocks * 512;
			await checkSpace(path.dirname(tempFile), needed.size * layout.extraArticles / layout.sets * layout.blockLength(0) - has, 'the extra repair data');
			const fromServer = async (g, column, count) => {
				const first = layout.groupFirst(g) + column;
				return Buffer.concat(await Promise.all(Array.from({ length: count }, (_, c) => reader.chunk(first + c, { priority: 2, signal }))));
			};
			made = await prepareRows(tempFile, layout, journal, original ? (g, column, n) => original.source.part(g, column, n) : fromServer, {
				// From a server, a group should be read at once: repairing it twice would read all of it twice.
				signal, sets: needed, memory: original ? undefined : (layout.rows + 2) * layout.columns * layout.blockLength(0),
				onprogress: share => onprogress({ phase: 'rows', done: Math.floor(share * 1000), total: 1000 }),
				check: async () => {
					if(original && !sameFile(original.stat, await original.fd.stat())) throw new UploadError(`${file} changed while it was being read`, { code: 'changed' });
				}
			});
			if(original) {
				// Whatever is left of the extra rows shows whether the file is still the same all over.
				for(const set of needed) for(const { type, index, line } of there) {
					if(layout.setOf(line) !== set) continue;
					const posted = await reader.article(type, index, opts.priority, signal);
					if(!posted) continue;
					if(posted.equals(await made.read(type, index))) break;
					for(const f of [made.fd, journal]) await f.close();
					made = journal = null;
					await dropJournal(journalFile);
					throw new UploadError(`${file} has changed since it was uploaded`, { code: 'foreign' });
				}
			}
			let posted = 0;
			const work = async function*() {
				for(const item of missing) yield { item, plain: await made.read(item.type, item.index) };
			};
			await forEachLimit(work(), keepBusy(opts.post), async ({ item, plain }) => {
				item.attempt = await placer.place(item.type, item.index, plain, 0);
				journal.mark(item.type, item.index, item.attempt);
				all.push(item);
				onprogress({ phase: 'post', done: ++posted, total: missing.length, stats: placer.stats });
			});
			let checked = 0;
			if(opts.verify !== false) await placer.settle(all, item => made.read(item.type, item.index), {
				onplaced: item => journal.mark(item.type, item.index, item.attempt), onprogress: () => onprogress({ phase: 'verify', done: ++checked, total: all.length, stats: placer.stats })
			});
			for(const i of all) reader.isBack(i.type, i.index);
			await made.fd.close();
			made = null;
		}
		await journal.close();
		journal = null;
		await dropJournal(journalFile);
		return { rows: layout.rows, posted: missing.length, layout, stats: placer.stats };
	} finally {
		if(made) await made.fd.close();
		if(journal) await journal.close().catch(e => log(`Could not save the notes: ${e.message}`));
		if(original) await original.fd.close();
	}
}

module.exports = { survey, heal, addRows, asker, countRows };
