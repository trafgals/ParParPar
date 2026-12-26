"use strict";

// Checks of what a page looks like, as expressions for Browser.eval. For the web
// page and for the desktop app, which have the same style.

// Once what has changed can be seen.
const drawn = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';

// The same once colours that change slowly have changed.
const settled = `${drawn}.then(() => Promise.all(document.getAnimations().filter(a => a.effect && a.effect.getComputedTiming().endTime < 5000).map(a => a.finished.catch(() => {}))))`;

// What sticks out of the window at the sides.
const outside = `${drawn}.then(() => ({
	more: document.documentElement.scrollWidth - document.documentElement.clientWidth,
	parts: [...document.querySelectorAll('button, select, input, img, video, h1, a, dd, p')].filter(e => {
		const r = e.getBoundingClientRect();
		return r.width && !e.closest('#strip, #peek') && (r.left < -1 || r.right > document.documentElement.clientWidth + 1);
	}).map(e => e.tagName + '#' + e.id)
}))`;

// Makes all text wider, as other fonts do, and as people may who find it hard to
// read (WCAG 1.4.12). Expressions to begin and end with that.
const widen = `(() => {
	const s = new CSSStyleSheet();
	s.replaceSync('* { letter-spacing: .12em !important; word-spacing: .16em !important; }');
	document.adoptedStyleSheets = [s];
})()`;
const unwiden = 'document.adoptedStyleSheets = []; 0';

// The least contrast that text has on everything it is put on, with the
// lightest or darkest spot of the backdrop behind it.
const contrast = `(async () => {
	const c = document.createElement('canvas'), x = c.getContext('2d'), one = document.createElement('canvas'), y = one.getContext('2d', { willReadFrequently: true });
	c.width = 160; c.height = 90;
	one.width = one.height = 1;
	// The colours of a variable, as the browser understands them.
	const colours = (name, property) => {
		const e = document.body.appendChild(document.createElement('i'));
		e.style[property] = 'var(--' + name + ')';
		const value = getComputedStyle(e)[property];
		e.remove();
		return value.match(/rgba?\\([^)]*\\)/g);
	};
	const over = (under, colour) => {
		y.fillStyle = 'rgb(' + under.join(' ') + ')';
		y.fillRect(0, 0, 1, 1);
		y.fillStyle = colour;
		y.fillRect(0, 0, 1, 1);
		return [...y.getImageData(0, 0, 1, 1).data].slice(0, 3);
	};
	const bright = p => p.reduce((s, v, k) => s + [.2126, .7152, .0722][k] * ((v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4), 0);
	const ratio = (a, b) => { const [p, q] = [bright(a), bright(b)].sort((m, n) => n - m); return (p + .05) / (q + .05); };
	const [pane] = colours('pane', 'backgroundColor'), [well] = colours('well', 'backgroundColor'), sheen = colours('sheen', 'backgroundImage');
	const texts = Object.fromEntries(['text', 'quiet', 'accent', 'bad'].map(n => [n, over([0, 0, 0], colours(n, 'color')[0])]));
	const worst = {};
	const note = (name, value) => { worst[name] = Math.min(worst[name] || 99, value); };
	const pictures = [];
	for(const r of [0, 128, 255]) for(const g of [0, 128, 255]) for(const bl of [0, 128, 255]) pictures.push(['rgb(' + [r, g, bl].join(' ') + ')', null]);
	for(const pair of [['#fff', '#000'], ['#ff0', '#00f'], ['#f00', '#0ff']]) pictures.push(pair);
	for(const [a, b] of pictures) {
		x.fillStyle = a;
		x.fillRect(0, 0, 160, 90);
		if(b) { x.fillStyle = b; x.fillRect(0, 0, 80, 90); }
		backdrop.take(c, 160, 90);
		const [under, top] = document.querySelectorAll('#backdrop canvas'), seen = top.classList.contains('shown') ? top : under;
		const { data } = seen.getContext('2d').getImageData(0, 0, seen.width, seen.height);
		for(let i = 0; i < data.length; i += 4 * 97) {
			const back = [data[i], data[i + 1], data[i + 2]];
			for(const [name, colour] of Object.entries(texts)) {
				note(name + ' on the backdrop', ratio(colour, back));
				for(const s of sheen) {
					const glass = over(over(back, pane), s);
					note(name + ' on glass', ratio(colour, glass));
					if(name === 'text') note('text in a field', ratio(colour, over(glass, well)));
				}
			}
		}
	}
	return { worst, scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' };
})()`;

// Texts that have less contrast than they should with what is really behind them:
// the backdrop at that place, and every pane from there to the text.
const faint = `${settled}.then(() => {
	const one = document.createElement('canvas'), y = one.getContext('2d', { willReadFrequently: true });
	one.width = one.height = 1;
	const over = (under, colour) => {
		y.fillStyle = 'rgb(' + under.join(' ') + ')';
		y.fillRect(0, 0, 1, 1);
		y.fillStyle = colour;
		y.fillRect(0, 0, 1, 1);
		return [...y.getImageData(0, 0, 1, 1).data].slice(0, 3);
	};
	const bright = p => p.reduce((s, v, k) => s + [.2126, .7152, .0722][k] * ((v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4), 0);
	const ratio = (a, b) => { const [p, q] = [bright(a), bright(b)].sort((m, n) => n - m); return (p + .05) / (q + .05); };
	const [under, top] = document.querySelectorAll('#backdrop canvas'), seen = top.classList.contains('shown') ? top : under, c = seen.getContext('2d');
	const layers = new Map();
	const layersOf = e => {
		if(!layers.has(e)) {
			const s = getComputedStyle(e), image = s.backgroundImage.includes('gradient') ? s.backgroundImage.match(/rgba?\\([^)]*\\)|color\\([^)]*\\)/g) || [] : [];
			layers.set(e, { colour: s.backgroundColor, image });
		}
		return layers.get(e);
	};
	const found = [];
	for(const e of document.body.querySelectorAll('*')) {
		if(![...e.childNodes].some(n => n.nodeType === 3 && n.data.trim()) || e.closest('script, style, #stage, #strip, .cover, option, datalist')) continue;
		const r = e.getBoundingClientRect(), s = getComputedStyle(e);
		if(!r.width || !r.height || s.visibility === 'hidden' || r.bottom < 0 || r.top > innerHeight) continue;
		const chain = [];
		for(let p = e; p && p !== document.body; p = p.parentElement) chain.unshift(p);
		if(chain.some(p => getComputedStyle(p).opacity < 1)) continue; // what cannot be used now
		let least = 99;
		for(const [fx, fy] of [[0, 0], [1, 0], [.5, .5], [0, 1], [1, 1]]) {
			const px = Math.min(innerWidth - 1, Math.max(0, r.left + r.width * fx)), py = Math.min(innerHeight - 1, Math.max(0, r.top + r.height * fy));
			let behind = [[...c.getImageData(px / innerWidth * seen.width, py / innerHeight * seen.height, 1, 1).data].slice(0, 3)];
			for(const p of chain) {
				const { colour, image } = layersOf(p);
				behind = behind.map(b => over(b, colour));
				if(image.length) behind = behind.flatMap(b => image.map(i => over(b, i)));
				behind = [...new Map(behind.map(b => [b.join(), b])).values()].sort((m, n) => bright(m) - bright(n));
				if(behind.length > 2) behind = [behind[0], behind.at(-1)];
			}
			for(const b of behind) least = Math.min(least, ratio(over(b, s.color), b));
		}
		const large = parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && s.fontWeight >= 700);
		if(least < (large ? 3 : 4.5)) found.push(e.textContent.trim().slice(0, 40) + ': ' + least.toFixed(2));
	}
	return found;
})`;

module.exports = { drawn, outside, widen, unwiden, contrast, faint };
