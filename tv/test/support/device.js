"use strict";

// Runs in the page before everything else, in place of what a Samsung TV offers to apps:
// `tizen` and `webapis`. The player behaves as Samsung's reference says, and has the bad
// habits that other projects report about real TVs, so that the app is tested against them.
// What it is asked for at the wrong time is collected in `device.wrong`.

const device = window.device = {
	wrong: [], calls: [], url: '', closed: false, saver: true,
	// How it behaves, for a test to change:
	silent: false,     // becomes ready without saying so, as TVs of 2021 do
	knows: () => true, // (url) whether it can play this
	frozen: false,     // the next jump gets no answer
	failAt: 0,         // in seconds: cannot go on there. 0: nowhere
	video: null,
	stall() { listener.onbufferingstart(); }, // has run out of data
	resume() { listener.onbufferingcomplete(); }
};

// Browsers write something in the place of the TV's player, because they do not have it.
document.addEventListener('DOMContentLoaded', () => { document.head.append(Object.assign(document.createElement('style'), { textContent: '#film object { visibility: hidden; }' })); });

window.tizen = {
	ApplicationControl: function(operation, uri, mime, category, data) { Object.assign(this, { operation, data }); },
	ApplicationControlData: function(key, value) { Object.assign(this, { key, value }); },
	application: {
		getCurrentApplication: () => ({ appInfo: { id: 'DmidPlayer.tv', packageId: 'DmidPlayer', version: '1.1.0' }, exit() { device.closed = true; } }),
		launchAppControl(control, id, done) {
			if(id !== 'DmidPlayer.service' || control.operation !== 'http://tizen.org/appcontrol/operation/service') throw new Error('Not this one');
			launchService(JSON.stringify(control.data));
			setTimeout(done, 50);
		}
	},
	tvinputdevice: { registerKey(name) { if(name === 'MediaStop') throw new Error('This TV does not have it'); } },
	systeminfo: { getCapability: () => '6.0' }
};

const mistake = (name, message) => Object.assign(new Error(message), { name });
let state = 'NONE', listener = {}, video = null, clock = 0, jumping = false, spoiled = false, started = 0, turn = 0;
function set(next) { state = next; }
const during = name => {
	device.calls.push(name);
	if(jumping) {
		// Whoever does that on a real TV may not be able to jump again.
		device.wrong.push(name + ' during a jump');
		spoiled = true;
		throw mistake('InvalidStateError', 'PLAYER_ERROR_INVALID_STATE');
	}
};
const only = (name, ...states) => {
	during(name);
	if(!states.includes(state)) {
		device.wrong.push(name + ' while ' + state);
		throw mistake('InvalidStateError', 'PLAYER_ERROR_INVALID_STATE');
	}
};
const avplay = {
	getState: () => state,
	open(url) {
		only('open', 'NONE', 'IDLE');
		turn++;
		device.url = url;
		listener = {};
		spoiled = false;
		video = device.video = document.createElement('video');
		for(const name of ['loadstart', 'loadedmetadata', 'canplay', 'seeking', 'seeked', 'playing', 'waiting', 'stalled', 'suspend', 'error', 'ended']) video.addEventListener(name, () => device.calls.push(`(${name} ${(performance.now() / 1000).toFixed(1)})`));
		video.style.cssText = 'position:absolute;top:0;left:0;width:1920px;height:1080px;z-index:-1';
		document.body.append(video); // the TV draws it behind the page
		set('IDLE');
	},
	setListener(l) { only('setListener', 'IDLE'); listener = l; },
	setDisplayRect(x, y, w, h) { only('setDisplayRect', 'IDLE', 'READY', 'PLAYING', 'PAUSED'); device.rect = [x, y, w, h]; },
	setDisplayMethod(m) { only('setDisplayMethod', 'IDLE', 'READY', 'PLAYING', 'PAUSED'); device.method = m; },
	prepareAsync(done, failed) {
		only('prepareAsync', 'IDLE');
		if(!listener.onerror || !device.rect) device.wrong.push('prepareAsync too early');
		const mine = turn, v = video;
		if(!device.knows(device.url)) return void setTimeout(() => { if(turn === mine) failed(mistake('NotSupportedError', 'PLAYER_ERROR_NOT_SUPPORTED_FILE')); }, 50);
		if(listener.onbufferingstart) listener.onbufferingstart();
		v.onerror = () => { if(turn === mine && state !== 'NONE') (state === 'IDLE' ? failed : listener.onerror)('PLAYER_ERROR_CONNECTION_FAILED'); };
		v.oncanplay = () => {
			if(turn !== mine || state !== 'IDLE') return;
			set('READY');
			if(listener.onbufferingcomplete) listener.onbufferingcomplete();
			if(!device.silent) done();
		};
		v.onwaiting = () => { if(turn === mine && state === 'PLAYING' && !jumping) listener.onbufferingstart(); };
		v.onplaying = () => { if(turn === mine && state === 'PLAYING' && !jumping) listener.onbufferingcomplete(); };
		v.onended = () => { if(turn === mine) listener.onstreamcompleted(); };
		v.src = device.url;
	},
	play() {
		only('play', 'READY', 'PLAYING', 'PAUSED');
		if(state === 'READY') started = performance.now();
		set('PLAYING');
		video.play();
		clearInterval(clock);
		const mine = turn;
		clock = setInterval(() => {
			if(turn !== mine || state !== 'PLAYING' || jumping) return;
			listener.oncurrentplaytime(Math.round(video.currentTime * 1000));
			if(device.failAt && video.currentTime >= device.failAt && video.currentTime < device.failAt + 5) {
				video.pause();
				listener.onerror('PLAYER_ERROR_INVALID_OPERATION');
			}
		}, 250);
	},
	pause() { only('pause', 'PLAYING', 'PAUSED'); set('PAUSED'); video.pause(); },
	seekTo(ms, done, failed) {
		only('seekTo', 'IDLE', 'READY', 'PLAYING', 'PAUSED');
		if(state === 'IDLE') device.wrong.push('seekTo before it is ready: it says yes, and does nothing');
		if(ms < 1000) device.wrong.push('seekTo the beginning, which it cannot do');
		if(spoiled || (state !== 'READY' && performance.now() - started < 7000)) {
			device.wrong.push('seekTo too soon after the start');
			return void setTimeout(() => failed(mistake('InvalidStateError', 'PLAYER_ERROR_INVALID_STATE')), 20);
		}
		jumping = true;
		device.jumps = (device.jumps || 0) + 1;
		if(device.frozen) {
			device.frozen = false;
			return; // and nothing ever comes
		}
		const mine = turn, v = video;
		v.onseeked = () => {
			v.onseeked = null;
			if(turn !== mine) return;
			jumping = false;
			done();
		};
		v.currentTime = ms / 1000;
	},
	getDuration() { only('getDuration', 'READY', 'PLAYING', 'PAUSED'); return Math.round(video.duration * 1000); },
	getCurrentTime: () => (video ? Math.round(video.currentTime * 1000) : 0),
	stop() { device.calls.push('stop'); turn++; jumping = false; clearInterval(clock); if(video) video.pause(); set('IDLE'); },
	close() {
		device.calls.push('close');
		turn++;
		clearInterval(clock);
		if(video) {
			video.removeAttribute('src');
			video.load();
			video.remove();
		}
		video = device.video = null;
		set('NONE');
	}
};
const AppCommonScreenSaverState = { SCREEN_SAVER_ON: 1, SCREEN_SAVER_OFF: 0 };
window.webapis = {
	avplay,
	appcommon: { AppCommonScreenSaverState, setScreenSaver(what, done) { device.saver = what === 1; done(); } },
	productinfo: { is8KPanelSupported: () => false, getRealModel: () => 'QA65Q70AAWXXY', getFirmware: () => 'T-NKM2AKUC-1234.5' }
};
