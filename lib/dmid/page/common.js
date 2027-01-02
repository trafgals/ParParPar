"use strict";

// Small helpers for the other scripts of the page.

const $ = id => document.getElementById(id);

// What an app around this page can change (see page.js):
const tabs = new Set(); // ids of its own sections, each shown at #<id>
const app = {
	title: 'DMID player',
	gone: 'dmid is not running any more. Start it again.',
	look: '', // a media query that is true when it should be dark. Empty: as the system wants it
	connect: null, // leads to where the user's devices are connected, if that is possible in there
	copy: text => navigator.clipboard.writeText(text),
	save: source => make('a', { href: source.path, download: source.name }).click()
};

const size = n => {
	const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
	let i = 0;
	while(n >= (i ? 999.5 : 1000) && i < units.length - 1) { n /= 1000; i++; } // not "1000 kB"
	return (i ? n.toFixed(n < 9.95 ? 1 : 0) : n) + ' ' + units[i];
};
const rate = bits => bits >= 9.95e6 ? Math.round(bits / 1e6) + ' Mbit/s' : (bits / 1e6).toFixed(1) + ' Mbit/s';
const clock = s => {
	const two = n => String(n).padStart(2, '0');
	return (s >= 3600 ? Math.floor(s / 3600) + ':' + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ':' + two(Math.floor(s) % 60);
};
const plural = (n, one, many) => n.toLocaleString() + ' ' + (n === 1 ? one : many);

// make('a', { href: '#' }, 'text', child): an element with what is in it.
// Text from links and libraries only ever gets into the page as text.
function make(tag, props, ...children) {
	const e = Object.assign(document.createElement(tag), props);
	e.append(...children);
	return e;
}
// One of the drawings at the start of the page.
function icon(name) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
	use.setAttribute('href', '#i-' + name);
	svg.setAttribute('class', 'icon');
	svg.setAttribute('aria-hidden', 'true');
	svg.append(use);
	return svg;
}
const setIcon = (button, name) => button.querySelector('use').setAttribute('href', '#i-' + name);

// Fills a menu. The button in it is for browsers that let pages style menus:
// there it shows the choice, cut off if it is too long. Others ignore it.
function setOptions(select, options) {
	const chosen = make('button', { type: 'button', tabIndex: -1 }, make('selectedcontent'));
	select.innerHTML = '';
	select.append(chosen, ...options.map(([value, text]) => new Option(text, value)));
}

// Puts things on the page a few at a time, because there can be tens of thousands: more of them as
// soon as somebody gets near to the end. list: where they go. end: an empty element behind it
function portions(list, end) {
	let waiting = []; // a function for each that is not on the page yet
	const near = new IntersectionObserver(all => { if(waiting.length && all.some(e => e.isIntersecting)) more(); }, { rootMargin: '1500px' });
	function more() {
		list.append(...waiting.slice(0, 120).map(one => one()));
		waiting = waiting.slice(120);
		near.unobserve(end); // it only tells when something changes
		if(waiting.length) near.observe(end);
	}
	return {
		show(all) {
			waiting = all;
			list.innerHTML = '';
			more();
		},
		// Goes to a place on the page, with all that comes before it.
		scroll(y) {
			while(waiting.length && end.getBoundingClientRect().top + scrollY < y + innerHeight) more();
			scrollTo(0, y);
		}
	};
}

// A button's text, where there is a drawing next to it.
const labelIn = button => button.querySelector('span') || button;

async function copy(button, text) {
	const label = labelIn(button), before = label.textContent;
	let done = true;
	try { await app.copy(text); } catch(e) {
		// Browsers only allow that on this computer, not over the network.
		const t = make('textarea', { value: text });
		button.after(t);
		t.select();
		done = document.execCommand('copy');
		t.remove();
	}
	const said = label.textContent = done ? 'Copied' : 'Could not copy';
	setTimeout(() => { if(label.textContent === said) label.textContent = before; }, 1500);
}
