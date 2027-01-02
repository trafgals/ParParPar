"use strict";

// What was watched and how far, what comes next, and which libraries there are. The service
// works with it, and tells the viewer's other devices: see ../../lib/dmid/keeper.js. But the
// TV may end the service at any time, so it is kept here, and brought there with every start.
const seen = (() => {
	const PLACE = 'dmid diary', LIBRARY = /^magnet:\?xt=urn:dmid-library:/;
	let diary = stored(PLACE, null); // as Diary.toJSON gives it
	let all = new Map(), known = '', ready = '', connected = false, problem = null, line = Promise.resolve();

	function take() {
		all = new Map(diary.entries.filter(e => e.link).sort((a, b) => b.time - a.time).map(e => [e.id, Object.assign({}, e, { at: e.at || 0, sent: e.sent || 0, duration: e.duration || 0, library: LIBRARY.test(e.link) })]));
		pictures.room(() => localStorage.setItem(PLACE, JSON.stringify(diary)));
		me.onchange();
	}
	function hear(answer) {
		const now = service.starts + ' ' + answer.changes;
		({ connected, problem } = answer);
		if(now === known) return;
		known = now;
		diary = answer.diary;
		take();
	}
	// Writes something down here. The service does the same, but it may not be there just now.
	function put(id, entry) {
		const old = diary.entries.find(e => e.id === id);
		diary.entries = [Object.assign({}, entry, { id, time: Math.max(Math.floor(Date.now() / 1000), old ? old.time + 1 : 0) }), ...diary.entries.filter(e => e !== old)];
		take();
	}
	// The service can only say more about a file of a library if it has that open.
	async function tell(entry, said) {
		const from = all.get(entry.from);
		if(from && ready !== service.starts + ' ' + from.id) try {
			await service.open(from.link);
			ready = service.starts + ' ' + from.id;
		} catch(e) { note('Remembering: ' + e.message); }
		return service.ask('api/diary/' + entry.id, said);
	}

	const me = {
		onchange() {},
		// Whether there are other devices, and why they cannot be told anything.
		get connected() { return connected; },
		get problem() { return problem; },
		get: id => all.get(id),
		// What another device has sent here and nobody has opened yet, the newest first.
		sent: () => [...all.values()].filter(e => e.sent).sort((a, b) => b.sent - a.sent),
		begun: () => [...all.values()].filter(e => !e.library && !e.done && !e.sent),
		libraries: () => [...all.values()].filter(e => e.library && !e.sent),
		order: () => [...all.keys()],
		// With every start of the service.
		async bring() {
			// If it is too much for the service, the oldest has to go. Better than all of it.
			for(let most = diary.entries.length; ; most >>= 1) try {
				return hear(await service._request('api/kept', Object.assign({}, diary, { entries: diary.entries.slice(0, most) })));
			} catch(e) { if(!(e instanceof Refused) || !most) throw e; }
		},
		async refresh() { hear(await service.ask('api/kept')); },
		// Asks for what other devices have posted. Takes a moment, and nobody waits for it.
		look() { service.ask('api/diary/look', '').then(me.refresh).catch(e => note('Your other devices: ' + e.message)); },
		// link: of the other devices. null: this TV keeps to itself from now on.
		async connect(link) { hear(await service.ask('api/devices', { link })); },
		// Somebody has got so far.
		//   entry: { id, link, title, from, sound }, said: { at, duration, over, next }, see server.js
		tell(entry, said) {
			const { at, duration } = said, old = diary.entries.find(e => e.id === entry.id && e.link);
			if(!(duration > 0) || !(at >= 0)) return;
			if(entry.sound && duration < 600) return; // nobody wants to go on in the middle of a song
			if(!entry.link) return; // a small part of an upload: nothing that others could go on with
			// The same as in progressOf in diary.js, which decides.
			const done = at >= duration - (duration > 60 ? Math.max(15, duration * .03) : duration * .1), far = !done && duration > 60 && at > 20;
			if(old || done || far) {
				const { link, title, from } = entry;
				put(entry.id, Object.assign({}, old, { link, title, from }, done ? { sent: undefined } : {}, { at: far ? Math.floor(at) : undefined, done: done || (!far && old && old.done) || undefined, duration: Math.max(1, Math.round(duration)) }));
			}
			said = Object.assign({ from: entry.from }, said);
			// One after the other, or an earlier place could be the one that stays.
			line = line.then(() => tell(entry, said)).catch(async e => {
				if(e instanceof Refused) throw e;
				await service.find(entry); // the TV has ended the service, and the new one does not know the film
				return tell(entry, said);
			}).then(() => said.over && me.refresh()).catch(e => note('Remembering: ' + e.message));
		},
		async arrived(id) {
			const old = diary.entries.find(e => e.id === id && e.link);
			if(!old || !old.sent) return; // the card was not up to date any more
			put(id, Object.assign({}, old, { sent: undefined }));
			await service.ask('api/diary/arrived/' + id, '').then(me.refresh).catch(e => note('Remembering: ' + e.message));
		},
		async remove(id) {
			put(id, {});
			await service.ask('api/diary/remove/' + id, '').then(me.refresh).catch(e => note(e.message));
		}
	};
	if(!diary || !Array.isArray(diary.entries)) {
		// Version 1.0 had everything in one list, the last one first.
		const now = Math.floor(Date.now() / 1000);
		diary = { entries: kept.list.filter(e => e.at || e.library).map((e, n) => ({ id: e.id, link: e.link, title: e.title, time: now - n, at: e.at || undefined, duration: e.length || undefined, from: e.from })) };
		kept.list = kept.list.filter(e => !e.from && !e.library).map(({ id, link, title, about }) => ({ id, link, title, about }));
		keep();
	}
	take();
	pictures.order = () => [...me.order(), ...kept.list.map(e => e.id)];
	return me;
})();
