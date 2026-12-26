"use strict";

// The controls over the video. For sound, they are all there is to see.
const controls = (() => {
	const stage = $('stage'), seek = $('seek'), pace = $('pace'), volume = $('volume'), peek = $('peek');
	const PACES = [.25, .5, 1, 1.5, 2, 4, 8, 16];
	const BEAD = 14; // width of the bead on the line, as in the stylesheet
	let el = null, stills = null, dragging = false, touch = false, hiding = 0, waiting = 0, saying = 0;
	let frame = 0, shown = 0; // how long a picture is on screen, and when the one that is starts; 0 if not known

	setOptions(pace, PACES.map(p => [p, p + '×']));

	// The time, where the bead is, and what is loaded.
	function time(t) {
		const d = el.duration > 0 && isFinite(el.duration) ? el.duration : 0;
		seek.max = d || 1;
		seek.value = t;
		seek.disabled = !d;
		seek.setAttribute('aria-valuetext', clock(t) + ' of ' + clock(d));
		stage.style.setProperty('--at', d ? Math.min(1, t / d) : 0);
		const text = clock(t) + ' / ' + clock(d);
		if($('time').textContent !== text) $('time').textContent = text;
	}
	function loaded() {
		const d = el.duration;
		$('loaded').replaceChildren(...(d > 0 ? Array.from({ length: el.buffered.length }, (_, i) => {
			const part = make('i');
			part.style.left = el.buffered.start(i) / d * 100 + '%';
			part.style.width = (el.buffered.end(i) - el.buffered.start(i)) / d * 100 + '%';
			return part;
		}) : []));
	}
	function state() {
		stage.classList.toggle('paused', el.paused);
		for(const id of ['play', 'bigplay']) {
			setIcon($(id), el.paused ? 'play' : 'pause');
			$(id).setAttribute('aria-label', el.paused ? 'Play' : 'Pause');
		}
		$('play').title = (el.paused ? 'Play' : 'Pause') + ' (space)';
		wake();
	}
	function sound() {
		const off = el.muted || !el.volume;
		setIcon($('mute'), off ? 'mute' : 'volume');
		$('mute').setAttribute('aria-label', off ? 'Turn sound on' : 'Turn sound off');
		volume.value = off ? 0 : el.volume;
		volume.style.setProperty('--at', volume.value);
	}
	// Only after a moment: most waits are too short to be worth showing.
	function busy(on) {
		clearTimeout(waiting);
		if(on) waiting = setTimeout(() => stage.classList.add('busy'), 400);
		else stage.classList.remove('busy');
	}

	// Shows the controls, and hides them again when nobody needs them.
	function wake() {
		stage.classList.remove('idle');
		clearTimeout(hiding);
		hiding = setTimeout(() => {
			if(!el || el.paused || dragging || tracks.open || (!touch && $('bar').matches(':hover')) || stage.querySelector('select:focus')) return;
			stage.classList.add('idle');
		}, 2500);
	}
	// Shows for a moment what a key did.
	function say(text, long = 700) {
		$('say').textContent = text;
		$('say').classList.add('shown');
		clearTimeout(saying);
		saying = setTimeout(() => $('say').classList.remove('shown'), long);
	}

	// The stage takes the shape of the picture: width divided by height.
	const shape = r => stage.style.setProperty('--shape', Math.min(4, Math.max(.4, r)));

	const go = t => { if(el.duration > 0) { el.currentTime = Math.min(el.duration, Math.max(0, t)); time(el.currentTime); } };
	const jump = by => { go(el.currentTime + by); say((by < 0 ? '−' : '+') + Math.abs(by) + ' s'); };
	const toggle = () => { if(el.paused) el.play().catch(() => {}); else el.pause(); };
	function setPace(p) {
		// Also what it starts with when another version is loaded.
		el.defaultPlaybackRate = p;
		try { el.playbackRate = p; } catch(e) { /* too fast for this browser */ }
	}
	function setVolume(v) {
		el.volume = Math.min(1, Math.max(0, v));
		el.muted = !el.volume;
	}
	async function full() {
		try {
			if(document.fullscreenElement) await document.exitFullscreen();
			else if(stage.requestFullscreen) await stage.requestFullscreen({ navigationUI: 'hide' });
			else if(el.webkitEnterFullscreen) el.webkitEnterFullscreen(); // iPhones only do this, with controls of their own
		} catch(e) { /* the browser does not want to */ }
	}

	// The still picture and the time of a place on the line.
	function look(e) {
		if(!el || !(el.duration > 0)) return;
		const box = seek.getBoundingClientRect();
		const part = Math.min(1, Math.max(0, (e.clientX - box.left - BEAD / 2) / (box.width - BEAD))), t = part * el.duration;
		const img = peek.querySelector('img');
		img.hidden = !stills;
		if(stills) {
			const src = stills.path + Math.min(stills.count - 1, Math.floor(t / stills.every));
			if(img.getAttribute('src') !== src) img.src = src;
		}
		peek.querySelector('span').textContent = clock(t);
		peek.classList.add('shown');
		const half = peek.offsetWidth / 2, outer = stage.getBoundingClientRect(), x = BEAD / 2 + box.left - outer.left + part * (box.width - BEAD);
		peek.style.left = Math.min(outer.width - half - 8, Math.max(half + 8, x)) + 'px';
	}

	// Moves the bead smoothly, not only when the browser reports the time.
	function run(media) {
		if(el !== media) return;
		if(!el.paused && !dragging && !stage.classList.contains('idle')) time(el.currentTime);
		requestAnimationFrame(() => run(media));
	}

	seek.addEventListener('input', () => {
		dragging = true;
		time(Number(seek.value));
	});
	seek.addEventListener('change', () => {
		dragging = false;
		go(Number(seek.value));
		wake();
	});
	seek.addEventListener('pointermove', look);
	for(const type of ['pointerleave', 'pointerup', 'pointercancel']) seek.addEventListener(type, () => peek.classList.remove('shown'));
	// The browser wants the finger for something else, such as scrolling.
	seek.addEventListener('pointercancel', () => {
		dragging = false;
		if(el) time(el.currentTime);
	});
	$('play').onclick = $('bigplay').onclick = toggle;
	$('back10').onclick = () => jump(-10);
	$('on10').onclick = () => jump(10);
	$('mute').onclick = () => {
		if(el.muted || !el.volume) setVolume(el.volume || 1);
		else el.muted = true;
	};
	volume.addEventListener('input', () => setVolume(Number(volume.value)));
	pace.addEventListener('change', () => { setPace(Number(pace.value)); pace.blur(); });
	$('full').onclick = full;
	$('float').onclick = () => (document.pictureInPictureElement ? document.exitPictureInPicture() : el.requestPictureInPicture()).catch(() => {});

	stage.addEventListener('pointerdown', e => { touch = e.pointerType === 'touch'; });
	stage.addEventListener('pointermove', e => { if(e.pointerType !== 'touch') wake(); });
	stage.addEventListener('focusin', wake);
	$('bar').addEventListener('pointerdown', wake);
	stage.addEventListener('pointerleave', e => {
		if(e.pointerType !== 'touch' && el && !el.paused && !dragging && !tracks.open && !stage.querySelector('select:focus')) stage.classList.add('idle');
	});
	// A click plays or pauses. A finger first has to bring the controls back.
	let tapped = 0;
	$('screen').addEventListener('click', e => {
		if(!el || stage.dataset.kind !== 'video') return;
		if(!touch) return toggle();
		const box = stage.getBoundingClientRect(), side = (e.clientX - box.left) / box.width;
		if(e.timeStamp - tapped < 300 && (side < .35 || side > .65)) jump(side < .5 ? -10 : 10);
		else if(stage.classList.contains('idle')) wake();
		else if(!el.paused) stage.classList.add('idle');
		tapped = e.timeStamp;
	});
	$('screen').addEventListener('dblclick', () => { if(el && !touch && stage.dataset.kind === 'video') full(); });
	// Closing a menu gives the keys back to the video.
	stage.addEventListener('keydown', e => { if(e.key === 'Escape' && e.target.tagName === 'SELECT') setTimeout(() => e.target.blur()); });
	document.addEventListener('fullscreenchange', () => {
		const on = document.fullscreenElement === stage;
		setIcon($('full'), on ? 'small' : 'full');
		$('full').setAttribute('aria-label', on ? 'Leave full screen' : 'Full screen');
	});

	const KEYS = {
		' ': toggle, k: toggle, j: () => jump(-10), l: () => jump(10), ArrowLeft: () => jump(-5), ArrowRight: () => jump(5), f: full,
		m() { $('mute').click(); say(el.muted ? 'Sound off' : 'Sound on'); },
		c: () => tracks.toggle(), n() { if(!$('next').hidden) $('next').click(); },
		',': () => step(-1), '.': () => step(1), '<': () => faster(-1), '>': () => faster(1)
	};
	// These also scroll the page, so they only count where the video has the focus.
	const INSIDE = {
		ArrowUp() { setVolume(el.volume + .05); say('Volume ' + Math.round(el.volume * 100)); },
		ArrowDown() { setVolume(el.volume - .05); say('Volume ' + Math.round(el.volume * 100)); },
		Home: () => go(0), End: () => go(el.duration)
	};
	function step(n) {
		el.pause();
		go(frame ? shown + (n + .5) * frame : el.currentTime + n / 25); // to the middle of it, to be sure
	}
	function faster(n) {
		const now = PACES.indexOf(el.playbackRate), next = PACES[Math.min(PACES.length - 1, Math.max(0, (now < 0 ? 2 : now) + n))];
		setPace(next);
		say(next + '×');
	}
	addEventListener('keydown', e => {
		if(!el || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
		const on = e.target.closest ? e.target.closest('input, select, textarea, button, a, [role=dialog], dialog') : null;
		if(on && !stage.contains(on) && !/^(BUTTON|A)$/.test(on.tagName)) return;
		if(on && (e.key === ' ' || e.key === 'Enter') && /^(BUTTON|A)$/.test(on.tagName)) return; // presses that
		if(on && (on.tagName === 'SELECT' || on === volume)) return;
		const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
		const action = KEYS[key] || ((stage.contains(e.target) || document.fullscreenElement) && INSIDE[key]) ||
			(/^[0-9]$/.test(key) && (() => { go(el.duration * key / 10); say(key * 10 + '%'); }));
		if(!action) return;
		e.preventDefault();
		wake();
		action();
	});

	return {
		// Takes charge of an element that plays. kind: 'video' or 'audio'
		attach(media, item, kind) {
			el = media;
			stills = item.stills;
			// Known before anything is loaded, if there are small versions.
			const { width, height } = item.versions[0] || { width: 16, height: 9 };
			shape(width / height);
			stage.dataset.kind = kind;
			stage.classList.remove('busy', 'idle');
			const on = (types, f) => types.split(' ').forEach(t => media.addEventListener(t, () => { if(el === media) f(); }));
			on('timeupdate seeked durationchange', () => { if(!dragging) time(el.currentTime); });
			on('progress durationchange', loaded);
			on('loadedmetadata resize', () => { if(el.videoWidth) shape(el.videoWidth / el.videoHeight); });
			on('play pause ended', state);
			on('volumechange', sound);
			on('ratechange', () => { pace.value = el.playbackRate; });
			on('waiting seeking loadstart', () => busy(!el.error));
			on('playing canplay seeked error', () => busy(false));
			$('float').hidden = kind !== 'video' || !document.pictureInPictureEnabled;
			$('full').hidden = kind !== 'video' || !(stage.requestFullscreen || media.webkitEnterFullscreen);
			pace.value = 1;
			dragging = false;
			time(0);
			loaded();
			sound();
			state();
			busy(true);
			frame = shown = 0;
			if(media.requestVideoFrameCallback) {
				const seen = (_, { mediaTime }) => {
					if(el !== media) return;
					const long = mediaTime - shown;
					if(long > .003 && long < .5 && (!frame || long < frame)) frame = long;
					shown = mediaTime;
					media.requestVideoFrameCallback(seen);
				};
				media.requestVideoFrameCallback(seen);
			}
			run(media);
		},
		say, wake,
		// Ends a video for good, so that nothing more is read for it. follows: whether another takes its place
		detach(follows) {
			if(!el) return;
			const old = el;
			el = null;
			busy(false);
			clearTimeout(hiding);
			if(document.fullscreenElement === stage && !follows) document.exitFullscreen().catch(() => {});
			old.pause();
			old.removeAttribute('src');
			old.load();
		}
	};
})();
