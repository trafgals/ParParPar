"use strict";

// Articles with numbers that only go up, of which the newest counts. Nothing tells
// a reader how many there are, so it looks ahead in larger and larger steps.
// docs/dmid/PROTOCOL.md section 8, "Finding the newest revision".

const article = require('./article');
const { MAX_ATTEMPTS } = require('./seal');

// How far ahead to look: at the next few, and then twice as far each time up to `most`.
function steps(most) {
	const all = [1, 2, 3, 4, 5, 6, 7, 8];
	for(let n = 16; n <= most; n *= 2) all.push(n);
	return all;
}

// Finds the newest one, or null if there is none. Rejects if a server problem makes
// that uncertain: only if nothing was found, unless `strict` is set, which also asks
// every server.
//   series: { sealer, type, steps, end, open(number, plain) }. All numbers are below
//           `end`. `open` returns { revision: number, plain, … }, or null if it is not valid
//   opts:   from (a number that is known to exist), strict, signal
async function newest(series, pools, opts) {
	const { sealer, type, end } = series, { from = 0, strict, signal } = opts || {};
	let best = null, error = null;
	const ask = async (numbers, attempts) => {
		let found = false;
		for(const pool of pools) {
			await Promise.all(numbers.flatMap(n => attempts.map(async attempt => {
				try {
					const plain = await article.fetch(pool, sealer, type, n, attempt, { priority: 0, signal }), one = plain && series.open(n, plain);
					if(!one || (best && best.revision >= n)) return;
					best = one;
					found = true;
				} catch(e) { error = e; }
			})));
			if(signal && signal.aborted) throw signal.reason;
			if(found && !strict) break;
		}
		return found;
	};
	const later = Array.from({ length: MAX_ATTEMPTS - 1 }, (_, i) => i + 1);
	// Each round at least halves the way to the newest.
	for(let at = from - 1; ; at = best.revision) {
		const ahead = series.steps.map(n => at + n).filter(n => n < end);
		if(await ask(ahead, [0])) continue;
		// The first copy of the next one may be gone.
		if(!await ask(ahead, later)) break;
	}
	// What was wrong with a server then may be why nothing is found now.
	if(!best && from) best = await newest(series, pools, Object.assign({}, opts, { from: 0 }));
	if(error && (strict || !best)) throw error;
	return best;
}

module.exports = { steps, newest };
