"use strict";

// What shines through the glass: the colours of the footage on show, blurred
// beyond recognition. They are brought into a narrow range of brightness, so
// that text on the glass can be read whatever the footage looks like.

// Limits for the brightness of the backdrop, as lightness in the Oklab colour
// space, and for how colourful it may be. Everything is mixed with a little of
// `tint`, which keeps dark yellows from looking like mud.
const TONES = {
	dark: { from: .19, to: .36, chroma: .074, boost: 1.6, tint: [-.032, -.022], share: .26 },
	light: { from: .85, to: .95, chroma: .055, boost: .9, tint: [-.02, 0], share: .25 }
};

const toLinear = c => (c /= 255) <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
const fromLinear = c => 255 * (c <= 0 ? 0 : c >= 1 ? 1 : c <= .0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - .055);
// Colours as [lightness, a, b] in Oklab, where a mixture of two looks as if it
// was between them. In red, green and blue, 0 to 255.
function toOklab(r, g, b) {
	r = toLinear(r); g = toLinear(g); b = toLinear(b);
	const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
	const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
	const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
	return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
}
function fromOklab(light, a, b) {
	const l = (light + .3963377774 * a + .2158037573 * b) ** 3, m = (light - .1055613458 * a - .0638541728 * b) ** 3, s = (light - .0894841775 * a - 1.291485548 * b) ** 3;
	return [
		fromLinear(4.0767416621 * l - 3.3077115913 * m + .2309699292 * s),
		fromLinear(-1.2684380046 * l + 2.6097574011 * m - .3413193965 * s),
		fromLinear(-.0041960863 * l - .7034186147 * m + 1.707614701 * s)
	];
}
// Brings a colour within the limits.
function tone([light, a, b], { from, to, chroma, boost, tint, share }) {
	const much = Math.hypot(a, b), scale = much ? Math.min(much * boost, chroma) / much * (1 - share) : 0;
	return [from + (to - from) * Math.min(1, light), a * scale + tint[0] * share, b * scale + tint[1] * share];
}

// How much each of the few colours counts at each place along one side: a curve
// without kinks through them.
const weights = (few, many) => Array.from({ length: many }, (_, i) => {
	const x = (i + .5) / many * few - .5, first = Math.floor(x) - 1, t = x - Math.floor(x);
	return [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t ** 2 + 4) / 6, (-3 * t ** 3 + 3 * t ** 2 + 3 * t + 1) / 6, t ** 3 / 6]
		.map((w, k) => [Math.min(few - 1, Math.max(0, first + k)), w]);
});
// Fills the pixels of a canvas from 16 x 9 colours in Oklab, brought within the
// limits. The Android app does the same: android/core/.../Backdrop.kt
function paint(raw, tones, data, width, height) {
	const few = raw.map(c => tone(c, tones)), across = weights(16, width), along = weights(9, height);
	for(let y = 0, at = 0; y < height; y++) for(let x = 0; x < width; x++) {
		const sum = [0, 0, 0];
		for(const [row, v] of along[y]) for(const [column, w] of across[x]) for(let k = 0; k < 3; k++) sum[k] += few[row * 16 + column][k] * v * w;
		for(const c of fromOklab(...sum)) data[at++] = c;
		data[at++] = 255;
	}
}

const backdrop = (() => {
	const [under, over] = $('backdrop').querySelectorAll('canvas');
	const isDark = matchMedia(app.look || '(prefers-color-scheme: dark)'), still = matchMedia('(prefers-reduced-motion: reduce)');
	const canvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
	// Halving the size again and again blurs evenly. The first is large enough
	// that browsers leave it to the graphics chip: a frame of an 8K video should
	// not be copied into memory.
	const down = [512, 256, 128, 64, 32, 16].map(w => canvas(w, w * 9 / 16));
	const draw = c => c.getContext('2d', c.width === 16 ? { willReadFrequently: true } : undefined);
	let raw = null, front = false, was = null, video = null, timer = 0;

	function show() {
		const { width, height } = under, image = new ImageData(width, height), dark = isDark.matches;
		paint(raw, dark ? TONES.dark : TONES.light, image.data, width, height);
		// The one that cannot be seen gets the new picture, then they change places.
		// Text changes at once between light and dark. So does this: then both get
		// it, and nothing is left to fade from.
		for(const c of dark === was ? [front ? under : over] : [under, over]) draw(c).putImageData(image, 0, 0);
		was = dark;
		front = !front;
		over.classList.toggle('shown', front);
	}
	function blend() {
		down.reduce((from, to) => { draw(to).drawImage(from, 0, 0, to.width, to.height); return to; });
		const { data } = draw(down[5]).getImageData(0, 0, 16, 9);
		raw = Array.from({ length: 144 }, (_, i) => toOklab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]));
		show();
	}
	// Takes the colours of a picture or of a frame of a video.
	function take(source, width, height) {
		const c = down[0], scale = Math.max(c.width / width, c.height / height), w = c.width / scale, h = c.height / scale;
		if(!(w > 0 && h > 0)) return;
		wanted = null; // a cover that comes later stands for less than this
		try {
			draw(c).drawImage(source, (width - w) / 2, (height - h) / 2, w, h, 0, 0, c.width, c.height);
			blend();
		} catch(e) { /* a frame that cannot be read: what is there stays */ }
	}
	const takeFrame = () => { if(video && video.readyState > 1 && !document.hidden && !document.fullscreenElement) take(video, video.videoWidth, video.videoHeight); };

	// Without footage: water and leaves.
	function plain() {
		follow(null);
		const c = down[0], ctx = draw(c);
		ctx.fillStyle = '#17606a';
		ctx.fillRect(0, 0, c.width, c.height);
		for(const [x, y, r, colour] of [[.05, 0, .75, '#2cc0b0'], [1, .1, .65, '#2a6fc4'], [.85, 1, .6, '#3fae84'], [.1, 1, .6, '#0b3458'], [.5, .3, .3, '#8fe6d6']]) {
			const g = ctx.createRadialGradient(x * c.width, y * c.height, 0, x * c.width, y * c.height, r * c.width);
			g.addColorStop(0, colour);
			g.addColorStop(1, colour + '00');
			ctx.fillStyle = g;
			ctx.fillRect(0, 0, c.width, c.height);
		}
		blend();
	}
	// Goes along with a video while it plays; null: stops that.
	function follow(el) {
		clearInterval(timer);
		video = el;
		if(!el) return;
		el.addEventListener('loadeddata', takeFrame);
		if(still.matches) return;
		el.addEventListener('seeked', takeFrame);
		timer = setInterval(() => { if(!el.paused) takeFrame(); }, 1600);
	}
	// A little grain, without which soft colours show steps on most screens.
	const grain = canvas(160, 160), dots = new ImageData(160, 160);
	for(let i = 0; i < dots.data.length; i += 4) {
		dots.data.fill(Math.random() < .5 ? 0 : 255, i, i + 3);
		dots.data[i + 3] = Math.random() * 6;
	}
	draw(grain).putImageData(dots, 0, 0);
	$('backdrop').style.setProperty('--grain', `url(${grain.toDataURL()})`);

	let wanted = null;
	// Takes the colours of a picture, given its address.
	function picture(src) {
		const img = wanted = new Image();
		img.onload = () => { if(wanted === img) take(img, img.naturalWidth, img.naturalHeight); };
		showPicture(img, src, () => wanted === img);
	}

	// Chrome does not say so if show() has asked in the same moment, but then it
	// knows already.
	isDark.addEventListener('change', () => { if(raw) show(); });
	return { plain() { wanted = null; plain(); }, picture, follow, take };
})();
