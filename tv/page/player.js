"use strict";

// Watching: which version of a film, which player for it, and what the remote does meanwhile.

// What this TV's screen can show. A film that is larger does not play at all.
const panel = (() => {
	try { if(webapis.productinfo.is8KPanelSupported()) return { long: 8192, short: 4608, name: '7680 x 4320' }; } catch(e) { /* older ones do not know the question */ }
	return { long: 4096, short: 2304, name: '3840 x 2160' };
})();
const fits = s => !(Math.max(s.width, s.height) > panel.long || Math.min(s.width, s.height) > panel.short);
const labelOf = (item, source) => (source.id === item.id ? 'Original' + (item.label ? ' (' + item.label + ')' : '') : source.label);
const kindOf = source => (source.type || '').split('/')[0];

const cinema = (() => {
	let film = null;    // what is being watched, see watch
	let hiding = 0;     // hides the controls
	let target = null, going = 0; // where the viewer wants to be, while they are still looking for the place
	let last = 0, streak = 0;     // how long an arrow has been held down
	let asked = null;   // the question on show
	let told = '';      // what has just happened

	// --- What it is

	// entry: { id, link, title, from, sound }. leave(): shows again what was there before.
	// place: where that is in the library on show, { file, ready, go(file) }, if that is known: see placed.
	// ready: there as soon as it is known what comes after it, if that takes a moment
	async function watch(entry, leave, place) {
		close();
		told = ''; // that was about the one before
		const { at, duration } = seen.get(entry.id) || { at: 0, duration: 0 };
		const mine = film = {
			entry, leave, place: place || null, item: null, source: null, player: null, choice: 'auto', speed: 0,
			at, length: duration, on: false, // whether it plays, or did until it was stopped
			hears: 0, reads: -1, chosen: false, // which sound track, and which subtitles
			noted: 0, told: false,
			moved: 0, stalls: [], tooMuch: Infinity, tooMuchUntil: 0,
			tried: new Set(), played: new Set(), failures: []
		};
		show('watch');
		buttons(false); // until there is something that they could do
		$('name').textContent = entry.title;
		$('state').innerHTML = '';
		draw();
		wait('Opening…', true);
		if(place && place.ready) place.ready.then(() => { if(film === mine) facts(); });
		try {
			mine.item = await opened(mine);
			if(entry.sound === undefined) entry.sound = kindOf(mine.item) === 'audio';
			if(film === mine) await begin(mine);
		} catch(e) { if(film === mine) trouble(e.message, () => watch(mine.entry, leave, mine.place), true); }
	}
	// Now it is known where it is in its library.
	function placed(entry, place) {
		if(!film || film.entry !== entry) return;
		film.place = place;
		entry.sound = place.file.sound;
		if(document.body.classList.contains('sound')) song();
		facts();
	}
	// What begins after it by itself: the next part of a series, or the next piece of music.
	function after() {
		const { place } = film, next = place && fileAfter(place.file);
		return next && follows(place.file, next) ? next : null;
	}
	// Opens the link in the service, and returns what that says about it. Which small versions
	// there are takes a moment. Starting with the original would clog a slow line, and most
	// TVs cannot show it if it is 8K.
	async function opened(mine) {
		let item = await service.find(mine.entry);
		while(!item.known && film === mine) {
			if(item.unknown) throw new Error('Could not read from the news server: ' + item.unknown);
			await pause(200);
			item = await look(mine, item.id) || await service.find(mine.entry);
		}
		return item;
	}
	// What the service says about it by now, or null if it does not know it: the TV may have
	// ended the service, and a new one starts with nothing.
	async function look(mine, id = mine.item.id) {
		const state = await service.ask('api/state');
		mine.speed = state.speed || mine.speed; // 0: not known, because nothing was loaded lately
		return state.items.find(i => i.id === id) || null;
	}

	async function begin(mine) {
		const { item } = mine, kind = kindOf(item);
		if(kind === 'image') {
			mine.source = item;
			$('film').innerHTML = '';
			const img = $('film').appendChild(make('img', { alt: '' }));
			img.onload = () => { if(film === mine) wait(null); };
			img.onerror = () => { if(film === mine) trouble('This picture cannot be shown.', () => begin(mine)); };
			img.src = service.url(item.path);
			facts();
			return;
		}
		if(!['video', 'audio'].includes(kind) && !item.versions.length) return trouble('This is not a video, sound or picture. A TV cannot show it, but it can be downloaded on a computer or a phone.');
		if(!mine.chosen) {
			mine.chosen = true;
			[mine.hears, mine.reads] = languages.wanted(item);
			if(!all().length) mine.hears = 0;
			words();
		}
		if(!all().length) return trouble('This video is ' + item.width + ' x ' + item.height + '. This TV can show up to ' + panel.name + ', and there is no version of it that is small enough. Whoever uploaded it can add one.');
		document.body.classList.toggle('sound', kind === 'audio');
		if(kind === 'audio') {
			song();
			controls();
		}
		// Changing to another version stops the film for a moment, so it is worth to know
		// beforehand what the line can carry.
		const best = useful().pop();
		if(best && best !== useful()[0] && best.bitrate) {
			wait('Finding out how fast your connection is…', true);
			await service.ask('api/try/' + best.id + '/' + (mine.length ? Math.min(.999, mine.at / mine.length) : 0).toFixed(6), '').then(r => { mine.speed = r.speed || mine.speed; }, () => {});
			if(film !== mine) return;
		}
		load(automatic(), mine.at);
	}

	// Everything that can be played, lowest bitrate first.
	const all = () => [...film.item.versions, film.item].filter(s => ['video', 'audio'].includes(kindOf(s)) && fits(s) && languages.has(s, film.hears));
	// Not what stopped too often a while ago, nor what no player here can play.
	const allowed = s => !(s.bitrate >= film.tooMuch && performance.now() < film.tooMuchUntil) && !film.tried.has(s.id + ' video');
	// A version that needs as much as the original is only for a TV that cannot play that.
	const worth = (s, n, can) => s === film.item || !film.item.bitrate || !can.includes(film.item) || s.bitrate < film.item.bitrate;
	const useful = () => all().filter(allowed).filter(worth);
	function automatic() {
		const can = useful();
		return can.filter((s, n) => !n || (s.bitrate && s.bitrate <= film.speed * 8 * .7)).pop() || all()[0];
	}
	const wanted = () => (film.choice !== 'auto' && all().find(s => s.id === film.choice && allowed(s))) || automatic();

	// --- Playing it

	function load(source, at, player) {
		const mine = film, Kind = player || (mine.tried.has(source.id + ' avplay') ? PagePlayer : TvPlayer);
		note('Plays ' + labelOf(mine.item, source) + (source.bitrate ? ', ' + rate(source.bitrate) : '') + ' from ' + clock(at) + ', line ' + rate(mine.speed * 8));
		if(!(mine.player instanceof Kind)) {
			if(mine.player) mine.player.leave();
			mine.player = new Kind($('film'), (what, why) => { if(film === mine) report(what, why); });
		}
		Object.assign(mine, { source, at, moved: performance.now(), stalls: [], on: true });
		wait('');
		awake(true);
		subtitles.sync(at, false);
		mine.player.open(service.url(languages.path(source, mine.hears)), at);
		facts();
		draw();
	}
	function report(what, why) {
		const mine = film, { player } = mine;
		if(what === 'time') {
			mine.at = player.time;
			mine.length = player.length || mine.length;
			mine.played.add(mine.source.id);
			if(!player.paused) wait(null);
			subtitles.sync(mine.at, !player.paused);
			remember();
			draw();
		} else if(what === 'go') {
			// What still has to be fetched right after a start or a jump does not count.
			mine.moved = Math.max(mine.moved, performance.now() - 2000);
			subtitles.sync(player.time, !player.paused);
			wait(null);
			draw();
		} else if(what === 'wait') {
			wait('');
			stalled();
			const { source, at } = mine;
			subtitles.sync(at, false);
			clearTimeout(mine.slow);
			mine.slow = setTimeout(() => { if(film === mine && mine.source === source && mine.at === at && !$('wait').hidden) stalled(); }, 8000);
		} else if(what === 'end') {
			mine.at = mine.length;
			remember(true);
			over();
		} else failed(why);
	}
	// It has come to its end. What comes next begins by itself, unless somebody does not want that.
	async function over() {
		const mine = film;
		if(mine.place && mine.place.ready) {
			wait('');
			await mine.place.ready;
			if(film !== mine) return;
		}
		const next = after();
		if(!next) return mine.leave();
		if(next.sound) return mine.place.go(next);
		mine.player.close();
		mine.on = false;
		wait(null);
		let left = 10;
		const text = () => 'It begins in ' + left + ' s.';
		const question = asked = choose('Next: ' + [numberOf(next), next.title].filter(Boolean).join(' · '), text(), [['Play now', true], ['Not now', false]]);
		const timer = setInterval(() => {
			if(--left > 0) $('more').textContent = text(); else question.over(true);
		}, 1000);
		const yes = await question;
		clearInterval(timer);
		if(film !== mine) return;
		asked = null;
		if(yes) mine.place.go(next); else mine.leave();
	}
	// To the beginning, or right after it, to what was before.
	function backward() {
		const { place, at } = film, before = place && fileBefore(place.file);
		if(at < 5 && before && follows(before, place.file)) place.go(before); else go(0);
	}
	function forward() {
		const next = after();
		if(next) film.place.go(next);
	}
	function stalled() {
		const mine = film, now = performance.now();
		if(mine.player.paused || now - mine.moved < 3000) return;
		mine.stalls = mine.stalls.filter(t => now - t < 60000).concat(now);
		if(mine.choice !== 'auto' || mine.stalls.length < 2) return;
		mine.tooMuch = mine.source.bitrate || Infinity;
		mine.tooMuchUntil = now + 300000;
		const lower = all().filter(s => s.bitrate && s.bitrate < mine.tooMuch).filter(worth).pop();
		if(lower) load(lower, mine.at);
	}
	async function failed(why) {
		const mine = film, { source, player } = mine;
		wait('');
		let now, renewed = false;
		try {
			now = await look(mine);
			renewed = !now;
			if(renewed) now = await opened(mine);
		} catch(e) {
			if(film === mine) trouble(e.message, () => failed(why), true);
			return;
		}
		if(film !== mine || mine.source !== source) return;
		mine.item = now;
		const same = [now, ...now.versions].find(s => s.id === source.id);
		if(!same) return begin(mine); // there are other versions now
		if(same.problem) return trouble('Could not read from the news server: ' + same.problem, () => load(source, mine.at), true);
		if(renewed) return load(same, mine.at); // that was the reason
		if(mine.played.has(source.id)) {
			// It did play. Once more, and if that does not help, past the place.
			const t = performance.now();
			mine.failures = mine.failures.filter(f => t - f < 60000).concat(t);
			const n = mine.failures.length;
			if(n > 5) {
				mine.failures = [];
				return trouble('This part of the film is damaged, or the TV cannot play it.', () => load(source, mine.at), false, [['Skip a minute', () => load(source, mine.at + 60)]]);
			}
			if(n > 1) say('Skipped a damaged part');
			return load(source, mine.at + (n > 1 ? 10 : 0));
		}
		// It never did: this player does not know what is in the file.
		mine.tried.add(source.id + ' ' + player.name);
		if(player.name === 'avplay') return load(source, mine.at, PagePlayer);
		const other = all().filter(allowed).pop();
		if(other) {
			say('The TV cannot play ' + labelOf(mine.item, source).toLowerCase());
			mine.choice = 'auto';
			return load(other, mine.at);
		}
		trouble('This TV cannot play this file' + (mine.item.versions.length ? '.' : ', and there is no small version of it. Whoever uploaded it can add one.') + ' (' + why + ')', () => { mine.tried.clear(); begin(mine); });
	}

	// Says what is wrong. again(): does it once more, `alone`: without being asked, after a while.
	async function trouble(text, again, alone, more = []) {
		const mine = film;
		note(text);
		if(mine.player) mine.player.close();
		mine.on = false;
		awake(false);
		wait(null);
		mine.waits = Math.min(60, (mine.waits || 5) * 2);
		const question = asked = choose(text, alone ? 'The TV tries again by itself.' : '', [...(again ? [['Try again', again]] : []), ...more, ['Back', mine.leave]]);
		const timer = alone ? setTimeout(() => question.over(again), mine.waits * 1000) : 0;
		const answer = await question;
		clearTimeout(timer);
		if(film !== mine) return;
		asked = null;
		if(!answer || answer === mine.leave) return mine.leave();
		wait('', !mine.played.size);
		// Or the service would only say again that it cannot reach the news server.
		await service.ask('api/retry', '').catch(() => {});
		if(film === mine) answer();
	}

	// Where somebody is, to go on from there the next time. over: whether they have stopped.
	function remember(over) {
		const { entry, at, length, noted, told, played } = film, next = after();
		if(!length || !played.size || (Math.abs(at - noted) < (over ? 1 : 10) && !(over && !told))) return;
		Object.assign(film, { noted: at, told: !!over });
		seen.tell(entry, { at, duration: length, over: !!over, next: next ? next.id : undefined });
	}

	// --- The controls

	function wait(text, opening) {
		$('wait').hidden = text === null;
		$('wait').className = opening ? 'opening' : '';
		$('wait').lastChild.textContent = text || '';
	}
	function draw() {
		const { player, length } = film, at = target === null ? film.at : target, part = length ? Math.min(1, at / length) : 0;
		$('done').style.width = $('at').style.left = (part * 100).toFixed(3) + '%';
		$('now').textContent = clock(at);
		$('end').textContent = length ? clock(length) : '';
		const paused = player && player.paused;
		setIcon($('pause'), paused ? 'play' : 'pause');
		$('pause').setAttribute('aria-label', paused ? 'Play' : 'Pause');
		$('bar').setAttribute('aria-valuetext', clock(at));
		$('scene').hidden = target === null;
		$('lines').hidden = target !== null;
		if(target === null) return;
		const { stills } = film.item || {}, img = $('scene').firstChild;
		img.hidden = !stills;
		if(stills) {
			const src = service.url(stills.path + Math.min(stills.count - 1, Math.floor(at / stills.every)));
			if(img.getAttribute('src') !== src) img.src = src;
		}
		$('scene').lastChild.textContent = clock(at);
		const wide = $('bar').offsetWidth, half = $('scene').offsetWidth / 2;
		$('scene').style.left = $('bar').offsetLeft + Math.max(0, Math.min(wide - 2 * half, part * wide - half)) + 'px';
	}
	function facts() {
		const { item, source } = film, list = [];
		if(!item || !source) return;
		if(told) list.push(['', told]);
		if(item.versions.length) list.push(['quality', labelOf(item, source)]);
		if(item.stats.repaired) list.push(['mended', plural(item.stats.repaired, 'missing part', 'missing parts') + ' repaired']);
		if(item.stats.lost) list.push(['warning', plural(item.stats.lost, 'part', 'parts') + ' cannot be repaired while watching']);
		$('state').innerHTML = '';
		$('state').append(...list.map(([name, text]) => make('span', { className: name === 'warning' ? 'bad' : '' }, ...(name ? [icon(name)] : []), text)));
		$('quality').hidden = all().length < 2;
		const music = kindOf(item) === 'audio', next = after();
		$('tracks').hidden = languages.sounds(item).length < 2 && !languages.texts(item).length;
		$('before').hidden = !music;
		$('again').hidden = music;
		$('next').hidden = !next;
		if(next) $('next').setAttribute('aria-label', 'Next: ' + next.title);
		labelIn($('quality')).textContent = film.choice === 'auto' ? 'Automatic' : labelOf(item, source);
		buttons(kindOf(source) !== 'image');
	}
	// With a sound there is nothing to see but this.
	function song() {
		const { entry, place } = film, f = place ? place.file : {}, [box, title, artist, album] = $('song').children;
		const picture = f.cover || (f.series && (partsOf(f).find(o => o.cover) || {}).cover);
		box.innerHTML = '';
		box.append(icon('sound'));
		if(picture) {
			box.append(make('img', { alt: '', src: service.url(picture), onerror() { this.remove(); } }));
			backdrop.picture(service.url(picture));
		}
		title.textContent = entry.title;
		artist.textContent = f.artist || '';
		album.textContent = f.series ? [f.series, numberOf(f)].filter(Boolean).join(' · ') : '';
	}
	function buttons(there) {
		const news = there && $('bar').hidden;
		for(const id of ['bar', 'times', 'buttons']) $(id).hidden = !there;
		if(news && $('sheet').hidden) remote.focus($('bar'), true);
	}
	function say(text) {
		told = text;
		controls();
		facts(); // they may have been there already
		setTimeout(() => {
			if(told !== text) return;
			told = '';
			if(film) facts();
		}, 6000);
	}
	// Shows the controls for a while.
	function controls() {
		if(!film) return;
		if(!$('watch').classList.contains('shown')) {
			$('watch').classList.add('shown');
			remote.focus($('bar').hidden ? null : $('bar'), true);
			facts();
			const mine = film;
			if(mine.item) look(mine).then(item => item || opened(mine)).then(item => {
				if(film !== mine) return;
				mine.item = item;
				facts();
			}, () => {});
		}
		clearTimeout(hiding);
		hiding = setTimeout(() => {
			// With a sound there is nothing else to see.
			if(film && film.player && (film.player.paused || kindOf(film.item) === 'audio')) return;
			$('watch').classList.remove('shown');
		}, 4000);
	}
	function pauseOrPlay(play) {
		const { player } = film;
		if(!player || !film.on) return;
		if(play === undefined) play = player.paused;
		if(play) player.play(); else player.pause();
		subtitles.sync(player.time, play);
		awake(play);
		if(!play) remember(true);
		draw();
		controls();
	}
	// One step along the film. They get longer while the arrow is held down.
	function step(direction, long) {
		const { player, length } = film, now = performance.now();
		if(!player || !film.on || !length) return;
		streak = now - last < 250 ? streak + 1 : 0;
		last = now;
		const most = Math.max(5, length / 25), size = long || streak < 5 ? 10 : streak < 15 ? 30 : streak < 30 ? 60 : 180;
		target = Math.max(0, Math.min(length - 2, (target === null ? film.at : target) + direction * Math.min(most, size)));
		clearTimeout(going);
		going = setTimeout(go, 600);
		draw();
	}
	function go(to = target) {
		clearTimeout(going);
		target = null;
		const mine = film, next = wanted();
		mine.at = to;
		mine.moved = performance.now();
		subtitles.sync(to, false);
		// A jump stops the film anyway: a good moment for a version that suits the line better.
		if(next.id !== mine.source.id) load(next, to);
		else {
			wait('');
			mine.player.seek(to);
		}
		draw();
	}
	async function quality() {
		const mine = film, now = automatic(), wide = mine.item.width && !fits(mine.item);
		const more = (mine.speed ? 'Your connection: ' + rate(mine.speed * 8) + '. ' : '') + (wide ? 'The original is ' + mine.item.width + ' x ' + mine.item.height + ', which this TV cannot show.' : '');
		const answer = await choose('Quality', more, [['Automatic (now ' + labelOf(mine.item, now) + ')', 'auto', mine.choice === 'auto'],
			...all().reverse().map(s => [labelOf(mine.item, s) + (s.bitrate ? ', ' + rate(s.bitrate) : ''), s.id, mine.choice === s.id])]);
		if(film !== mine || !answer) return;
		mine.choice = answer;
		if(answer !== 'auto') for(const p of ['avplay', 'video']) mine.tried.delete(answer + ' ' + p);
		const next = wanted();
		if(next.id !== mine.source.id) load(next, mine.at);
		facts();
		controls();
	}
	// Another sound track or subtitles, also for the next films.
	async function tracks() {
		const mine = film, all = languages.sounds(mine.item), texts = languages.texts(mine.item), parts = [];
		if(all.length > 1) parts.push(['Sound: ' + languages.named(all[mine.hears], mine.hears, 'Track'), hear]);
		if(texts.length) parts.push(['Subtitles: ' + (mine.reads < 0 ? 'off' : languages.named(texts[mine.reads], mine.reads, 'Subtitles')), read]);
		const what = parts.length > 1 ? await choose('Sound and subtitles', '', parts) : parts[0][1];
		if(film === mine && what) what();
	}
	async function hear() {
		const mine = film, all = languages.sounds(mine.item), n = await choose('Sound', '', all.map((s, n) => [languages.named(s, n, 'Track'), n, n === mine.hears]));
		if(film !== mine || n === null) return;
		languages.wish.set('sound', all[n].language);
		if(n !== mine.hears) {
			mine.hears = n;
			load(wanted(), mine.at);
		}
		controls();
	}
	async function read() {
		const mine = film, texts = languages.texts(mine.item), n = await choose('Subtitles', '', [['Off', -1, mine.reads < 0], ...texts.map((s, n) => [languages.named(s, n, 'Subtitles'), n, n === mine.reads])]);
		if(film !== mine || n === null) return;
		languages.wish.set('subtitles', n < 0 ? '' : texts[n].language);
		mine.reads = n;
		words();
		controls();
	}
	async function words() {
		const mine = film, text = languages.texts(mine.item)[mine.reads];
		if(await subtitles.show(text ? text.path : '') || film !== mine) return;
		mine.reads = -1;
		say('These subtitles cannot be read');
	}
	$('before').onclick = backward;
	$('pause').onclick = () => pauseOrPlay();
	$('next').onclick = forward;
	$('again').onclick = () => go(0);
	$('tracks').onclick = tracks;
	$('quality').onclick = quality;

	// The remote. Returns whether that was for the film.
	function key(name) {
		if(!film) return false;
		if(name === 'back' || name === 'exit') {
			if(target === null) film.leave();
			else {
				clearTimeout(going);
				target = null;
				draw();
			}
			return true;
		}
		const shown = $('watch').classList.contains('shown'), onBar = !shown || remote.now() === $('bar');
		controls();
		if(name === 'playpause') pauseOrPlay();
		else if(name === 'play' || name === 'pause') pauseOrPlay(name === 'play');
		else if(name === 'stop') film.leave();
		else if(name === 'next') forward();
		else if(name === 'previous') backward();
		else if(name === 'rewind' || name === 'forward') step(name === 'forward' ? 1 : -1, true);
		else if(onBar && (name === 'left' || name === 'right')) step(name === 'right' ? 1 : -1);
		else if(onBar && name === 'ok') {
			if(target === null) pauseOrPlay(); else go();
		} else return !shown; // the first press only shows them
		return true;
	}

	// The TV would show its screen saver in the middle of a film.
	function awake(on) {
		try {
			const { appcommon } = webapis, { SCREEN_SAVER_OFF, SCREEN_SAVER_ON } = appcommon.AppCommonScreenSaverState;
			appcommon.setScreenSaver(on ? SCREEN_SAVER_OFF : SCREEN_SAVER_ON, () => {}, e => note('Screen saver: ' + (e && e.message)));
		} catch(e) { note('Screen saver: ' + e.message); }
	}

	// Ends it, and keeps the place.
	function close() {
		if(!film) return;
		const { player } = film;
		if(player) {
			remember(true);
			player.leave();
		}
		clearTimeout(film.slow);
		clearTimeout(going);
		clearTimeout(hiding);
		subtitles.show('');
		film = target = null;
		if(asked) asked.over(null);
		asked = null;
		$('film').innerHTML = '';
		$('watch').classList.remove('shown');
		document.body.classList.remove('sound');
		awake(false);
	}
	// Another app comes to the front: the TV has only one player for all of them.
	document.addEventListener('visibilitychange', () => {
		if(!film || !film.player || !film.source) return;
		if(document.hidden) {
			remember(true);
			film.player.close();
		} else if(film.on && !asked) load(film.source, film.at);
	});
	return { watch, placed, close, key, watches: entry => !!film && film.entry === entry };
})();
remote.keys.push(name => document.body.dataset.view === 'watch' && $('sheet').hidden && cinema.key(name));
