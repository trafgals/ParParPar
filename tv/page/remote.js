"use strict";

// Moving around with a remote: the four arrows go to the next thing in that direction,
// OK presses it. `keys` are asked first; each gets the name of the key, and returns true if
// it has done something.

const KEYS = {
	37: 'left', 38: 'up', 39: 'right', 40: 'down', 13: 'ok', 10009: 'back', 10182: 'exit',
	10252: 'playpause', 415: 'play', 19: 'pause', 413: 'stop', 10232: 'previous', 10233: 'next', 412: 'rewind', 417: 'forward', 403: 'red',
	65376: 'done', 65385: 'cancel' // of the TV's keyboard on the screen
};
// Those that a TV only sends to an app that has asked for them. Not every TV has all of them.
if(window.tizen && tizen.tvinputdevice) for(const name of ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRewind', 'MediaFastForward', 'MediaTrackPrevious', 'MediaTrackNext', 'ColorF0Red'])
	try { tizen.tvinputdevice.registerKey(name); } catch(e) { note('No key ' + name); }

const remote = (() => {
	const keys = [];
	const inSight = el => el.offsetParent !== null || getComputedStyle(el).position === 'fixed';
	const all = within => [...within.querySelectorAll('button:not(:disabled), [tabindex="0"]')].filter(inSight);
	const now = () => document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
	const typing = () => (now() && now().tagName === 'INPUT' ? now() : null);

	function focus(el, still) {
		if(!el) return;
		el.focus({ preventScroll: true });
		if(!still) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
	}
	// The nearest one in that direction. What is off to the side counts as farther away, and
	// from something wide it goes to what is at its beginning.
	function next(direction, within) {
		const from = now() && within.contains(now()) ? now() : null;
		if(!from) return all(within)[0];
		const a = from.getBoundingClientRect(), across = direction === 'up' || direction === 'down', back = direction === 'up' || direction === 'left';
		const [start, end, side, other] = across ? ['top', 'bottom', 'left', 'right'] : ['left', 'right', 'top', 'bottom'];
		let best = null, least = Infinity;
		for(const el of all(within)) {
			if(el === from) continue;
			const b = el.getBoundingClientRect(), way = back ? a[start] - b[end] : b[start] - a[end];
			if(way < -Math.min(a[end] - a[start], b[end] - b[start]) / 2) continue;
			const beside = Math.max(0, b[side] - a[other], a[side] - b[other]), off = Math.abs(b[side] - a[side]);
			// In a row, only what is in it.
			if(!across && beside > 0) continue;
			const far = Math.max(0, way) + beside * 3 + off * .15;
			if(far < least) { least = far; best = el; }
		}
		return best;
	}
	// Where the remote can go: a question on top of everything, or what is on show.
	const area = () => ($('sheet').hidden ? document.querySelector('body > section:not([hidden])') : $('sheet'));

	function press(name, e) {
		const input = typing();
		if(input) {
			// Left and right are for the text. Everything else leaves it.
			if(['left', 'right'].includes(name)) return;
			if(['ok', 'done', 'cancel', 'back', 'up', 'down'].includes(name)) {
				e.preventDefault();
				input.blur();
				focus(input.closest('.field'));
				if(name === 'ok' || name === 'done') input.dispatchEvent(new Event('entered'));
				if(name === 'up' || name === 'down') focus(next(name, area()));
			}
			return;
		}
		if(!name) return;
		e.preventDefault();
		if(name === 'ok' && held) return;
		if(keys.slice().reverse().some(f => f(name, e))) return;
		if(['left', 'up', 'right', 'down'].includes(name)) return focus(next(name, area()));
		const el = now();
		if(name !== 'ok' || !el) return;
		const inner = el.querySelector('input');
		if(inner) {
			inner.focus();
			inner.setSelectionRange(inner.value.length, inner.value.length);
		} else el.click();
	}
	// While OK is held down it comes again and again, and TVs do not always say that it is
	// a repetition. It counts once.
	let pressed = -Infinity, held = false;
	addEventListener('keydown', e => {
		const name = KEYS[e.keyCode], now = performance.now();
		if(name === 'ok') {
			held = e.repeat || now - pressed < 200;
			pressed = now;
		}
		press(name, e);
	});
	addEventListener('keyup', e => { if(KEYS[e.keyCode] === 'ok') pressed = -Infinity; });
	for(const field of document.querySelectorAll('.field')) {
		const input = field.querySelector('input');
		input.addEventListener('focus', () => field.classList.add('typing'));
		input.addEventListener('blur', () => field.classList.remove('typing'));
	}
	return { keys, focus, now, next, area };
})();

// Asks something. answers: [[text, value, true for the current one]…]. Resolves to the value
// of the one chosen, or null. over(value) of what it returns answers in place of the viewer.
let question = null; // the one on show
function choose(text, more, answers) {
	if(question) question.over(null);
	const before = remote.now();
	let over;
	const mine = question = new Promise(done => {
		$('question').textContent = text;
		$('more').textContent = more || '';
		$('more').hidden = !more;
		over = value => {
			if(question !== mine) return;
			question = null;
			remote.keys.splice(remote.keys.indexOf(key), 1);
			$('sheet').hidden = true;
			if(before && before.isConnected) remote.focus(before, true);
			done(value);
		};
		const key = name => {
			if(name === 'back' || name === 'exit') over(null);
			return !['left', 'right', 'up', 'down', 'ok'].includes(name);
		};
		$('answers').innerHTML = '';
		$('answers').append(...answers.map(([text, value, current]) => {
			const b = make('button', { className: 'plain', onclick: () => over(value) }, text);
			if(current) b.setAttribute('aria-current', 'true');
			return b;
		}));
		remote.keys.push(key);
		$('sheet').hidden = false;
		remote.focus($('answers').querySelector('[aria-current]') || $('answers').firstChild);
	});
	return Object.assign(mine, { over });
}
