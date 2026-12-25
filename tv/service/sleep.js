"use strict";

// Takes the place of 'timers/promises', which Node.js 12 does not have (see build.js).

exports.setTimeout = (ms, value, opts) => new Promise((resolve, reject) => {
	const signal = opts && opts.signal;
	if(signal && signal.aborted) return reject(signal.reason);
	const stop = () => {
		clearTimeout(timer);
		reject(signal.reason);
	};
	const timer = setTimeout(() => {
		if(signal) signal.removeEventListener('abort', stop);
		resolve(value);
	}, ms);
	if(signal) signal.addEventListener('abort', stop, { once: true });
});
