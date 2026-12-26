"use strict";

// What the page keeps, and how it talks to the part of the app in the background
// (../service/main.js). The TV ends that part when it likes: whoever gets no answer
// starts it again, and tells it once more what it has to know.

const PORT = 28465; // also in index.html

// The colours of the web page, always the dark ones.
app.look = 'all';

// What happened lately, for "Technical details": nobody can look inside a TV.
const notes = [];
function note(text) {
	notes.push(new Date().toTimeString().slice(0, 8) + ' ' + text);
	if(notes.length > 60) notes.shift();
}
addEventListener('error', e => note('Error: ' + e.message + ' (' + String(e.filename).split('/').pop() + ':' + e.lineno + ')'));
addEventListener('unhandledrejection', e => note('Error: ' + (e.reason && e.reason.message || e.reason)));

const pause = ms => new Promise(done => setTimeout(done, ms));
const letters = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Outlasts the app: the news server, and what was opened by its link, the last one first:
//   { id, link, library, title, about }
// files: id of a library -> how much is in it, in words.
// How far somebody has got is in seen.js.
const stored = (name, instead) => { try { return JSON.parse(localStorage.getItem(name)) || instead; } catch(e) { return instead; } };
const kept = Object.assign({ key: letters(crypto.getRandomValues(new Uint8Array(16))), server: null, list: [], files: {} }, stored('dmid', {}));
const MOST = 200;
function keep() {
	for(const e of kept.list.splice(MOST)) pictures.set(e.id, '');
	pictures.room(() => localStorage.setItem('dmid', JSON.stringify(kept)));
}
// A small picture for each thing on the first page, so that it can be shown before the service is there.
const pictures = {
	order: () => kept.list.map(e => e.id), // what they are for, the last one first
	get: id => localStorage.getItem('dmid ' + id) || '',
	set(id, data) {
		if(data) this.room(() => localStorage.setItem('dmid ' + id, data));
		else localStorage.removeItem('dmid ' + id);
	},
	// There is only so much space: then the pictures of what was opened long ago go.
	room(work) {
		for(;;) try { return work(); } catch(e) {
			const order = this.order(), age = id => (order.includes(id) ? order.indexOf(id) : Infinity);
			const [old] = Object.keys(localStorage).filter(k => /^dmid [0-9a-f]{16}$/.test(k)).map(k => k.slice(5)).sort((a, b) => (age(b) > age(a)) - (age(b) < age(a)));
			if(!old) return note('Could not save: ' + e.message);
			this.set(old, '');
		}
	}
};
keep();

// What went wrong, in the words of the service.
class Refused extends Error {}

const service = {
	about: null, // what it says about itself
	base: 'http://127.0.0.1:' + PORT + '/' + kept.key + '/',
	starting: null,
	starts: 0,

	_launch() {
		return new Promise((done, failed) => {
			const { application, ApplicationControl, ApplicationControlData } = tizen, id = application.getCurrentApplication().appInfo.packageId + '.service';
			const data = [new ApplicationControlData('key', [kept.key]), new ApplicationControlData('port', [String(PORT)])];
			application.launchAppControl(new ApplicationControl('http://tizen.org/appcontrol/operation/service', null, null, null, data), id, done, failed, null);
		});
	},
	async _request(path, body) {
		const r = await fetch(this.base + path, body === undefined ? {} : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
		if(!/json/.test(r.headers.get('content-type'))) throw new Error('Another program answers: ' + r.status);
		const answer = await r.json();
		if(!r.ok) throw Object.assign(new Refused(answer.error), { status: r.status });
		return answer;
	},
	// Resolves when it answers and knows the news server.
	start() {
		if(!this.starting) this.starting = this._start().finally(() => { this.starting = null; });
		return this.starting;
	},
	async _start() {
		note('Starting the service');
		let problem = null;
		try { await this._launch(); } catch(e) { problem = e; note('It could not be started: ' + (e.name || '') + ' ' + (e.message || e)); }
		// That takes a TV some seconds.
		for(let n = 0;; n++) {
			try { this.about = await this._request('api/about'); break; } catch(e) {
				if(n > (problem ? 5 : 75)) throw new Error('The part of this app that works in the background does not start. ' + (problem ? problem.message || '' : 'Turn the TV off and on, and try again.'));
			}
			await pause(200);
		}
		this.starts++;
		await seen.bring().catch(e => note('What was watched: ' + e.message));
		if(kept.server) await this._request('api/server', { given: kept.server }).catch(e => note('Settings: ' + e.message));
		note('The service is there');
	},
	// Asks it for something, or with a body, to do something.
	async ask(path, body) {
		if(this.starting) await this.starting;
		try { return await this._request(path, body); } catch(e) {
			if(e instanceof Refused) throw e;
			await this.start();
			return this._request(path, body);
		}
	},
	// Opens a link, and returns what the service says about it.
	open(link) { return this.ask('api/open', link); },
	// The same for something to watch. A file in a folder of a library may have no link of its own.
	//   entry: { link }, or { path, library: the entry of that }
	find(entry) { return entry.path === undefined ? this.open(entry.link) : this.inside(entry.library, entry.path, '', ''); },
	// Asks for something in the folders of a library. With a body, it opens a file.
	//   library: { id, link }
	async inside(library, path, query, body) {
		const ask = () => this.ask('api/folder/' + library.id + '/' + encodeURIComponent(path) + query, body);
		try { return await ask(); } catch(e) {
			if(e.status !== 404) throw e;
			await this.open(library.link); // the TV has ended the service, and the new one does not know the library
			return ask();
		}
	},
	url: path => 'http://127.0.0.1:' + PORT + path
};

// backdrop.js shows pictures with this. They come from the service, which allows it to
// look at their colours.
function showPicture(img, src, wanted) {
	img.crossOrigin = 'anonymous';
	img.onerror = () => { if(wanted()) note('A picture cannot be had'); };
	img.src = src;
}
// A small copy of a picture, to be kept. Resolves to '' if that is not possible.
async function smallCopy(src) {
	const img = new Image(), canvas = make('canvas', { width: 384, height: 216 });
	try {
		await new Promise((done, failed) => {
			img.crossOrigin = 'anonymous';
			img.onload = done;
			img.onerror = failed;
			img.src = src;
		});
		const scale = Math.max(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight), w = img.naturalWidth * scale, h = img.naturalHeight * scale;
		canvas.getContext('2d').drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
		return canvas.toDataURL('image/jpeg', .8);
	} catch(e) { return ''; }
}
