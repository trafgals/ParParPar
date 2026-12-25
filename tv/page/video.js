"use strict";

// What shows a film. The TV has a player of its own, "AVPlay", which draws behind the page.
// A <video> is there for the case that it fails. Both are used in the same way:
//   open(url, at)              plays from there on. Times are in seconds
//   play(), pause(), seek(to), close()
//   time, length, paused
// and report with tell(what, reason):
//   'time'    it has moved on          'wait', 'go'   it has run out of data, and has enough again
//   'end'                              'fail'         it cannot go on, for that reason
//
// AVPlay has its moods, which apps for real TVs have found out one by one:
// - It may be ready without saying so (TVs of 2021).
// - Whoever asks it for anything during a jump may not be able to jump again.
// - Within some seconds after the start it refuses to jump, or freezes. A jump before it
//   begins to play always works.
// - It never jumps to the very beginning.
// So there is only one jump at a time, and if one fails the film is opened again there.

const SETTLE = 8000;  // after the start, before it is asked to jump, ms
const ANSWER = 6000;  // how long to wait for a jump
const READY = 40000;  // and for the start

class TvPlayer {
	constructor(box, tell) {
		this.name = 'avplay';
		this.tell = tell;
		this.turn = 0; // what is reported about an earlier film, or an earlier try, does not count
		this.close();
		box.appendChild(make('object', { type: 'application/avplayer' }));
	}
	_mine(f) {
		const turn = this.turn;
		return (...what) => { if(turn === this.turn) f(...what); };
	}
	// Runs it. The TV reports some mistakes by throwing them.
	_do(work) {
		try { work(webapis.avplay); return true; } catch(e) {
			note('Player: ' + (e.name || e) + ' ' + (e.message || ''));
			return false;
		}
	}
	_fail(reason) {
		note('Player: ' + reason);
		this.close();
		this.tell('fail', String(reason));
	}
	open(url, at, again) {
		const { paused } = this;
		this.close();
		Object.assign(this, { url, time: at, paused: again ? paused : false, again: !!again, wanted: null });
		const failed = this._mine(e => this._fail([e && e.name, e && e.message || (e && e.name ? '' : e)].filter(Boolean).join(': ')));
		if(!this._do(p => {
			p.open(url);
			p.setListener({
				onbufferingstart: this._mine(() => this.tell('wait')),
				onbufferingcomplete: this._mine(() => { if(this.began) this.tell('go'); }),
				oncurrentplaytime: this._mine(ms => {
					if(this.jumping || !this.began || typeof ms !== 'number') return;
					this.time = ms / 1000;
					this.tell('time');
				}),
				onstreamcompleted: this._mine(() => this.tell('end')),
				onerror: failed
			});
			p.setDisplayRect(0, 0, 1920, 1080);
			p.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
		})) return this._fail('PLAYER_ERROR_OPEN');
		const ready = this._mine(() => { if(!this.ready) this._ready(); });
		if(!this._do(p => p.prepareAsync(ready, failed))) return this._fail('PLAYER_ERROR_PREPARE');
		const started = performance.now(), look = this._mine(() => {
			if(this.ready) return;
			let state = '';
			this._do(p => { state = p.getState(); });
			if(state === 'READY') return ready();
			if(performance.now() - started > READY) return this._fail('PLAYER_ERROR_NO_ANSWER');
			setTimeout(look, 500);
		});
		setTimeout(look, 1000);
	}
	_ready() {
		this.ready = true;
		this._do(p => { this.length = p.getDuration() / 1000 || 0; });
		const at = this.wanted === null ? this.time : this.wanted;
		this.wanted = null;
		if(at < 1) return this._begin();
		this._jump(at, () => this._begin(), () => this._fail('PLAYER_ERROR_SEEK_FAILED'));
	}
	_begin() {
		if(!this._do(p => p.play())) return this._fail('PLAYER_ERROR_PLAY');
		this.began = performance.now();
		if(this.paused) this._do(p => p.pause());
		this.tell('go');
		this.tell('time');
		this._next();
	}
	_jump(to, landed, failed) {
		this.time = to;
		this.jumping = true;
		let over = false;
		const end = f => this._mine(() => {
			if(over) return;
			over = true;
			clearTimeout(timer);
			this.jumping = false;
			f();
		});
		const timer = setTimeout(end(failed), ANSWER);
		if(!this._do(p => p.seekTo(Math.round(to * 1000), end(landed), end(failed)))) end(failed)();
	}
	// Goes where the viewer wants to be by now.
	_next() {
		const to = this.wanted;
		if(to === null || this.jumping || !this.began) return;
		this.wanted = null;
		// Neither soon after the start nor to the very beginning.
		if(to < 1 || performance.now() - this.began < SETTLE) return this.open(this.url, to, true);
		this._jump(to, () => {
			this._do(p => (this.paused ? p.pause() : p.play()));
			this.tell('go');
			this.tell('time');
			this._next();
		}, () => this.open(this.url, this.wanted === null ? to : this.wanted, true));
	}
	seek(to) {
		this.time = this.wanted = Math.max(0, this.length ? Math.min(to, this.length - 2) : to);
		this.tell('wait');
		this._next();
	}
	play() {
		this.paused = false;
		if(this.began && !this.jumping) this._do(p => p.play());
	}
	pause() {
		this.paused = true;
		if(this.began && !this.jumping) this._do(p => p.pause());
	}
	close() {
		this.turn++;
		if(this.url) {
			this._do(p => p.stop());
			this._do(p => p.close());
		}
		Object.assign(this, { url: '', ready: false, began: 0, jumping: false, wanted: null, time: 0, length: 0, paused: false });
	}
	leave() {
		this.close();
		$('film').innerHTML = '';
	}
}

class PagePlayer {
	constructor(box, tell) {
		this.name = 'video';
		this.tell = tell;
		const el = this.el = box.appendChild(make('video', {}));
		const on = (name, f) => el.addEventListener(name, () => { if(el.getAttribute('src')) f(); });
		on('timeupdate', () => tell('time'));
		on('waiting', () => tell('wait'));
		on('seeking', () => tell('wait'));
		on('playing', () => tell('go'));
		on('seeked', () => tell('go'));
		on('ended', () => tell('end'));
		on('error', () => {
			note('Player: <video> ' + (el.error ? el.error.code + ' ' + el.error.message : ''));
			tell('fail', el.error && el.error.code === 2 ? 'PLAYER_ERROR_CONNECTION_FAILED' : 'PLAYER_ERROR_NOT_SUPPORTED_FILE');
		});
	}
	get time() { return this.el.currentTime; }
	get length() { return this.el.duration || 0; }
	get paused() { return this.el.paused; }
	open(url, at) {
		this.el.src = url;
		if(at >= 1) this.el.currentTime = at;
		this.play();
	}
	seek(to) { this.el.currentTime = Math.max(0, this.length ? Math.min(to, this.length - 1) : to); }
	play() { this.el.play().catch(() => {}); }
	pause() { this.el.pause(); }
	close() {
		this.el.removeAttribute('src');
		this.el.load();
	}
	leave() {
		this.close();
		$('film').innerHTML = '';
	}
}
