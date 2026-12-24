"use strict";

// Runs fn over items with bounded concurrency; stops at the first error.
// limit: a number, or a function that says how many there may be at the moment.
async function forEachLimit(items, limit, fn) {
	const running = new Set();
	let failed = null;
	try {
		for await(const item of items) {
			if(failed) break;
			const p = fn(item).catch(e => { failed = failed || e; }).finally(() => running.delete(p));
			running.add(p);
			while(running.size >= (typeof limit === 'function' ? limit() : limit)) await Promise.race(running);
		}
	} finally {
		// Also when producing the items failed: nothing may still be running
		// when the caller cleans up.
		await Promise.all(running);
	}
	if(failed) throw failed;
}

// As many articles at a time that each connection finds the next one waiting.
// The number of connections can change on the way.
const keepBusy = pool => () => Math.max(1, pool.max) * 2;

module.exports = { forEachLimit, keepBusy };
