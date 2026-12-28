"use strict";

// Looking after a link as a whole. More than one upload can belong to it: the file
// itself, its small versions, still pictures and subtitles, and to a library also its list, the
// covers and all of its files.

const links = require('./link');
const library = require('./library');
const versions = require('./versions');
const { Layout } = require('./layout');
const { Reader } = require('./reader');
const { Placer } = require('./poster');
const { survey, heal } = require('./health');
const { forEachLimit } = require('./limit');

// Goes through everything that belongs to a link, and calls and waits for
//   on.begin(count)   how many uploads there will be. Optional
//   on.upload({ link, title, part })   for each upload. title: of a file in a library, in
//                     quotes. part: which upload of that file, or of the library. Both are
//                     empty for the file that the link itself is about
//   on.copies({ title, part, there, wanted, restore })   for an article that has several
//                     copies in place of repair data. `there` of `wanted` were found.
//                     restore(conn) posts the others, and returns how many. It cannot if
//                     none are there
//   on.covers(links, what)  for many small uploads: the covers of a library, or the pages of the list
//                     of its folders. what: 'covers' or 'list of folders'
// opts: signal, log, priority, skip(link): whether to leave out a file of a library, and
//   people: [{ name, link }], other links that lead to the same library, see curate.js
async function visit(link, read, on, opts) {
	const { signal, log, priority, skip = () => false, people = [] } = opts || {};
	const begin = on.begin || (() => {}), listOf = own => versions.fetchList(own, read, true, signal);
	const count = list => 1 + (list ? list.versions.length + (list.stills ? 1 : 0) + list.subtitles.length : 0);
	const file = async (own, title, list) => {
		await on.upload({ link: own, title, part: '' });
		if(!list) return;
		for(const v of list.versions) await on.upload({ link: v.link, title, part: versions.label(v) + ' version' });
		if(list.stills) await on.upload({ link: list.stills.link, title, part: 'still pictures' });
		for(const s of list.subtitles) await on.upload({ link: s.link, title, part: `subtitles${s.language || s.title ? ` (${[s.language, s.title].filter(Boolean).join(', ')})` : ''}` });
		await on.copies({ title, part: 'list of small versions', there: list.copies, wanted: versions.COPIES, restore: conn => versions.postList(new Placer(own, conn), list.text) });
	};
	if(!link.library) {
		const versionList = await listOf(link);
		begin(count(versionList));
		return file(link, '', versionList);
	}
	const how = { strict: true, log, signal, priority };
	let list = null, lost = false;
	try { list = await library.fetchLibrary(link, read, how); } catch(e) {
		// The articles that lead from this link to the list may all be gone. Only the owner can sign
		// others, by publishing it again, but until then the rest can be looked after. If the list
		// itself is lost, it is so for everybody.
		if(!e.unpublished) throw e;
		for(const { link: own } of people) if(!list) list = await library.fetchLibrary(own, read, how).catch(e => { if(e.code !== 'DMID_LIBRARY') throw e; });
		if(!list) throw e;
		lost = true;
	}
	const files = list.files.filter(f => !skip(f.link));
	const covers = new Map([list, ...list.files].filter(f => f.cover).map(f => [links.id(f.cover), f.cover])); // several can have the same
	const versionLists = new Map(), within = list.folders ? await library.openFolders(list.folders, read, how).parts(signal) : { pages: [], uploads: [] };
	const packs = within.uploads.filter(u => !skip(u.link));
	await forEachLimit(files, 50, async f => { versionLists.set(f, await listOf(f.link)); });
	begin([...versionLists.values()].reduce((n, l) => n + count(l), 1 + list.parts.length + covers.size + within.pages.length + packs.length));
	await on.copies({
		title: '', part: 'article that leads to the list', there: lost ? 0 : (await library.copiesOf(link, list.head, read, signal)).size, wanted: library.COPIES,
		restore: async conn => lost ? 0 : library.restoreHead(link, list.head, conn)
	});
	await forEachLimit(people, 8, async ({ name, link: own }) => {
		const head = await library.newest(own, read, { strict: true, signal });
		if(!head) return; // nothing was published for them yet
		await on.copies({
			title: '', part: `article that leads ${name || 'everybody else'} to the list`, there: (await library.copiesOf(own, head, read, signal)).size, wanted: library.COPIES,
			restore: conn => library.restoreHead(own, head, conn)
		});
	});
	await on.upload({ link: list.head.catalogue, title: '', part: 'list of the library' });
	for(const p of list.parts) await on.upload({ link: p.link, title: '', part: `part of the list of the library (${library.NAMES[p.category]})` });
	if(within.pages.length) await on.covers(within.pages.map(p => p.link), 'list of folders');
	if(covers.size) await on.covers([...covers.values()], 'covers');
	for(const f of files) await file(f.link, `"${f.title}"`, versionLists.get(f));
	for(const p of packs) await on.upload({ link: p.link, title: `"${p.first}"${p.files > 1 ? ` and ${p.files - 1} more` : ''}`, part: '' });
}
const nameOf = ({ title, part }) => [title, part].filter(Boolean).join(', ');

// Checks everything that belongs to a link and repairs what it can, without asking.
//   conn: { read, post, posting } and the other options of Placer. Without `post` it
//         only checks
//   opts: signal, priority, log, skip and people (see visit), and
//     file:    the original, if there is one that has not changed since it was uploaded
//     journal: where to keep notes if its extra rows are calculated again, see addRows
//     limit:   how many bytes may be read from the server for repairs
//     samples: about how many articles to read as a test, of all uploads together, since
//              some servers claim to have what they cannot deliver. 16 by default
//     full:    read and verify all of it instead
//     onprogress({ what, phase, done, total })
// Returns
//   articles, missing   how many there should be, and how many were gone
//   restored            how many of those are back
//   lost                [{ what, groups, of }]: what is beyond repair
//   skipped             how many bytes would have to be read to restore more
//   unread              how many of the samples could not be read although the server
//                       said that they exist
//   unknown             how many articles the server would not talk about, or not hand over
//                       as samples. Nobody knows whether they are fine
//   problem             the message of the last problem that kept something from being
//                       checked or restored, if there was one
//   rows, usual         extra rows of the file itself, and how many there usually are
async function lookAfter(link, conn, opts) {
	const { signal, priority, log, file, full, journal, onprogress = () => {}, samples = 16 } = opts || {};
	const sum = { articles: 0, missing: 0, restored: 0, lost: [], skipped: 0, unread: 0, unknown: 0, problem: undefined };
	let left = opts && opts.limit !== undefined ? opts.limit : Infinity, uploads = 1;
	const trouble = e => { sum.problem = e.message; };
	// what: its name, or '' for the file that the link itself is about
	const how = what => ({
		signal, priority, log, full, limit: left, samples: full ? 0 : samples / uploads,
		onprogress: p => onprogress({ what, phase: p.phase, done: p.done, total: p.total })
	});
	const add = (what, r) => {
		sum.articles += r.layout.articles;
		sum.missing += r.missing.length;
		sum.restored += r.restored || 0;
		sum.skipped += r.skipped || 0;
		sum.unread += r.unread;
		sum.unknown += r.unknown.length;
		if(r.lost.length) sum.lost.push({ what, groups: r.lost.length, of: r.layout.groups });
		if(r.unknown.length) trouble(r.unknown[0].error);
		if(r.failed && r.failed.length) trouble(r.failed[0].error);
		return r;
	};
	const check = (own, what, quiet) => survey(own, conn.read, quiet ? undefined : how(what).onprogress, full && new Reader(own, conn.read, { log }), how(what));
	const one = async (own, what, found) => {
		if(!conn.post) return add(what, await check(own, what));
		const reader = new Reader(own, conn.read, { log }), all = Object.assign({}, conn, how(what), { found });
		let r;
		try { r = await heal(own, reader, !what && file ? Object.assign(all, { file, journal }) : all); } catch(e) {
			if(what || !file || !['foreign', 'gone', 'changed', 'ENOENT', 'EACCES', 'EPERM'].includes(e.code)) throw e;
			trouble(e);
			r = await heal(own, reader, Object.assign(all, { file: undefined })); // then without it
		}
		left = Math.max(0, left - reader.stats.bytes);
		return add(what, r);
	};
	await visit(link, conn.read, {
		begin(count) { uploads = count; },
		async upload(u) {
			const what = nameOf(u), r = await one(u.link, what);
			if(!what) Object.assign(sum, { rows: r.layout.rows, usual: new Layout(u.link).rowsFor() });
		},
		async copies({ title, part, there, wanted, restore }) {
			sum.articles += wanted;
			sum.missing += Math.max(0, wanted - there);
			if(!there) sum.lost.push({ what: nameOf({ title, part }), groups: 1, of: 1 });
			if(there >= wanted || !conn.post) return;
			const n = await restore(Object.assign({}, conn, { signal, log })); // others are counted meanwhile
			sum.restored += n;
		},
		async covers(all, name) {
			// Repaired one after the other, so that together they read no more than they may.
			const damaged = [];
			let done = 0;
			await forEachLimit(all, 8, async own => {
				const r = await check(own, name, true);
				if(conn.post && r.missing.length) damaged.push([own, r]);
				else {
					add(name, r);
					onprogress({ what: name, phase: 'check', done: ++done, total: all.length });
				}
			});
			for(const [own, found] of damaged) {
				await one(own, name, found);
				onprogress({ what: name, phase: 'check', done: ++done, total: all.length });
			}
		}
	}, { signal, log, priority, skip: opts && opts.skip, people: opts && opts.people });
	return sum;
}

module.exports = { visit, nameOf, lookAfter };
