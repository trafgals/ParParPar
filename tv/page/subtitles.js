"use strict";

// Subtitles over the film. The TV's player knows nothing of them, so the page reads and
// draws them itself.
const subtitles = (() => {
	let cues = [], path = '', asked = 0, at = 0, since = 0, running = false, shown = '', timer = 0;

	const seconds = text => text.split(':').reduce((sum, p) => sum * 60 + parseFloat(p), 0);
	const NAMED = { amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '', rlm: '' };
	// WebVTT, as far as it is about words: [{ from, to, text, high }]. high: at the top of the picture
	function parse(text) {
		const list = [];
		for(const block of text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
			const lines = block.split('\n'), n = lines.findIndex(l => l.includes('-->'));
			if(n < 0 || n > 1) continue;
			const m = /^\s*((?:\d+:)?\d+:\d+\.\d+)\s+-->\s+((?:\d+:)?\d+:\d+\.\d+)(.*)$/.exec(lines[n]);
			if(!m) continue;
			const words = lines.slice(n + 1).join('\n').replace(/<[^>]*>/g, '').replace(/&(\w+);/g, (all, name) => (name in NAMED ? NAMED[name] : all)).trim(), line = /\bline:(-?\d+)(%?)/.exec(m[3]);
			if(words) list.push({ from: seconds(m[1]), to: seconds(m[2]), text: words, high: !!line && (line[2] ? Number(line[1]) < 50 : Number(line[1]) >= 0 && Number(line[1]) < 8) });
		}
		return list;
	}
	function draw() {
		const time = at + (running ? (performance.now() - since) / 1000 : 0), now = cues.filter(c => c.from <= time && time < c.to), text = JSON.stringify(now);
		if(text === shown) return;
		shown = text;
		$('lines').innerHTML = '';
		$('lines').append(...now.map(c => make('p', { className: c.high ? 'high' : '', dir: 'auto' }, make('span', {}, c.text))));
	}
	return {
		parse,
		// path: where the service has them, or '' for none. Resolves to whether that has worked.
		async show(next) {
			if(next === path) return true;
			const mine = ++asked;
			path = next;
			cues = [];
			clearInterval(timer);
			draw();
			if(!next) return true;
			let found = null;
			try {
				const r = await fetch(service.url(next));
				if(r.ok) found = parse(await r.text());
				else note('Subtitles: ' + r.status);
			} catch(e) { note('Subtitles: ' + e.message); }
			if(asked !== mine) return true; // something else was chosen by now, perhaps the same again
			if(!found) {
				path = '';
				return false;
			}
			cues = found;
			timer = setInterval(draw, 100);
			draw();
			return true;
		},
		// Where the film is. The player only says so now and then.
		sync(time, runs) {
			at = time;
			since = performance.now();
			running = runs;
		}
	};
})();
