"use strict";

// Looking after a link as a whole. More than one upload can belong to it: the file
// itself, its small versions and still pictures, and to a library also its list, the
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
//   on.begin(count)   about how many uploads there will be. Optional
//   on.upload({ link, title, part })   for each upload. title: of a file in a library, in
//                     quotes. part: which upload of that file, or of the library. Both are
//                     empty for the file that the link itself is about
//   on.copies({ title, part, there, wanted, restore })   for an article that has several
//                     copies in place of repair data. `there` of `wanted` were found.
//                     restore(conn) posts the others, and returns how many
//   on.covers(links)  for the covers of a library, of which there can be thousands
// opts: signal, log, priority, and skip(link): whether to leave out a file of a library
async function visit(link, read, on, opts) {
	const { signal, log, priority, skip = () => false } = opts || {};
	const begin = on.begin || (() => {});
	const file = async (own, title) => {
		await on.upload({ link: own, title, part: '' });
		const list = await versions.fetchList(own, read, true, signal);
		if(!list) return;
		for(const v of list.versions) await on.upload({ link: v.link, title, part: versions.label(v) + ' version' });
		if(list.stills) await on.upload({ link: list.stills.link, title, part: 'still pictures' });
		await on.copies({ title, part: 'list of small versions', there: list.copies, wanted: versions.COPIES, restore: conn => versions.postList(new Placer(own, conn), list.text) });
	};
	if(!link.library) {
		begin(1);
		return file(link, '');
	}
	const list = await library.fetchLibrary(link, read, { strict: true, log, signal, priority }), files = list.files.filter(f => !skip(f.link));
	const covers = new Map([list, ...list.files].filter(f => f.cover).map(f => [links.id(f.cover), f.cover])); // several can have the same
	begin(1 + covers.size + files.length);
	await on.copies({
		title: '', part: 'article that leads to the list', there: (await library.copiesOf(link, list.head, read, signal)).size, wanted: library.COPIES,
		restore: conn => library.restoreHead(link, list.head, conn)
	});
	await on.upload({ link: list.head.catalogue, title: '', part: 'list of the library' });
	if(covers.size) await on.covers([...covers.values()]);
	for(const f of files) await file(f.link, `"${f.title}"`);
}
const nameOf = ({ title, part }) => [title, part].filter(Boolean).join(', ');

// Checks everything that belongs to a link and repairs what it can, without asking.
//   conn: { read, post, posting } and the other options of Placer. Without `post` it
//         only checks
//   opts: signal, priority, log, skip (see visit), and
//     file:    the original, if there is one that has not changed since it was uploaded
//     journal: where to keep notes if its extra rows are calculated again, see addRows
//     limit:   how many bytes may be read from the server for repairs
//     samples: about how many articles to read as a test, since some servers claim to
//              have what they cannot deliver. 16 by default
//     full:    read and verify all of it instead
//     onprogress({ what, phase, done, total })
// Returns
//   articles, missing   how many there should be, and how many were gone
//   restored            how many of those are back
//   lost                [{ what, groups, of }]: what is beyond repair
//   skipped             how many bytes would have to be read to restore more
//   unread              how many of the samples could not be read although the server
//                       said that they exist
//   problem             the message of the last problem that kept something from being
//                       checked or restored, if there was one
//   rows, usual         extra rows of the file itself, and how many there usually are
async function lookAfter(link, conn, opts) {
	const { signal, priority, log, file, full, journal, onprogress = () => {}, samples = 16 } = opts || {};
	const sum = { articles: 0, missing: 0, restored: 0, lost: [], skipped: 0, unread: 0, problem: undefined };
	let left = opts && opts.limit !== undefined ? opts.limit : Infinity, uploads = 1;
	const trouble = e => { sum.problem = e.message; };
	// what: its name, or '' for the file that the link itself is about
	const one = async (own, what, quiet) => {
		const reader = new Reader(own, conn.read, { log }), before = reader.stats.bytes;
		const how = {
			signal, priority, log, full, limit: left, samples: full ? 0 : samples / uploads,
			onprogress: quiet ? undefined : p => onprogress({ what, phase: p.phase, done: p.done, total: p.total })
		};
		let r;
		if(!conn.post) r = await survey(own, conn.read, how.onprogress, full && reader, how);
		else {
			const all = Object.assign({}, conn, how);
			try { r = await heal(own, reader, !what && file ? Object.assign(all, { file, journal }) : all); } catch(e) {
				if(what || !file || !['foreign', 'gone', 'changed', 'ENOENT', 'EACCES', 'EPERM'].includes(e.code)) throw e;
				trouble(e);
				r = await heal(own, reader, Object.assign(all, { file: undefined })); // then without it
			}
		}
		left = Math.max(0, left - (reader.stats.bytes - before));
		sum.articles += r.layout.articles;
		sum.missing += r.missing.length;
		sum.restored += r.restored || 0;
		sum.skipped += r.skipped || 0;
		sum.unread += r.unread;
		if(r.lost.length) sum.lost.push({ what, groups: r.lost.length, of: r.layout.groups });
		if(r.unknown.length) trouble(r.unknown[0].error);
		if(r.failed && r.failed.length) trouble(r.failed[0].error);
		return r;
	};
	await visit(link, conn.read, {
		begin(count) { uploads = count; },
		async upload(u) {
			const what = nameOf(u), r = await one(u.link, what);
			if(!what) Object.assign(sum, { rows: r.layout.rows, usual: new Layout(u.link).rowsFor() });
		},
		async copies({ there, wanted, restore }) {
			sum.articles += wanted;
			sum.missing += Math.max(0, wanted - there);
			if(there >= wanted || !conn.post) return;
			sum.restored += await restore(Object.assign({}, conn, { signal, log }));
		},
		async covers(all) {
			let done = 0;
			await forEachLimit(all, 8, async own => {
				await one(own, 'covers', true);
				onprogress({ what: 'covers', phase: 'check', done: ++done, total: all.length });
			});
		}
	}, { signal, log, priority, skip: opts && opts.skip });
	return sum;
}

module.exports = { visit, nameOf, lookAfter };
