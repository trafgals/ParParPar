"use strict";

// The app's own parts of the page: uploads and how they are looked after, downloads,
// libraries and settings.
// Whatever needs the computer goes through `desktop`, see preload.js.
{
const { call } = desktop;
for(const id of ['upload', 'care', 'downloads', 'libraries', 'drive', 'settings']) tabs.add(id);
app.gone = 'The part of the app that reads from Usenet is starting again. Try once more in a moment.';
app.title = 'DMID';
app.connect = () => connectFirst();
app.copy = text => call('copy', text); // the page itself may only do that while its window is in front

let conf = null; // what the program told at the beginning, with the settings

// --- Helpers ----------------------------------------------------------------------

let toasting = 0;
function toast(text, label, href) {
	const [span, link] = $('toast').children;
	span.textContent = text;
	link.hidden = !label;
	link.textContent = label || '';
	link.href = href || '#';
	$('toast').classList.add('shown');
	clearTimeout(toasting);
	toasting = setTimeout(quiet, label ? 6000 : 3500 + text.length * 40);
}
const quiet = () => $('toast').classList.remove('shown');
$('toast').lastElementChild.onclick = quiet;
// Runs something, and shows what went wrong with it.
const attempt = work => async (...args) => { try { return await work(...args); } catch(e) { toast(e.message); } };

const round = (name, title, onclick) => {
	const b = make('button', { type: 'button', className: 'round', title, onclick: attempt(onclick) }, icon(name));
	b.setAttribute('aria-label', title);
	return b;
};
const plainButton = (text, onclick) => make('button', { type: 'button', className: 'plain', onclick: attempt(onclick) }, make('span', {}, text));
const said = (...parts) => parts.filter(Boolean).join('\u00a0· ');

let leaveSheet = () => {}; // closes the one that is open
// Shows a small form on top of everything. Resolves to what onyes returns, or to
// undefined if it is left. If onyes rejects, it stays open and says why.
function sheet(title, content, yes, onyes, no = 'Cancel') {
	leaveSheet();
	const dialog = $('sheet'), problem = make('p', { className: 'bad', hidden: true });
	const ok = make('button', {}, yes), form = make('form', {}, make('h2', {}, title), ...content, problem, make('div', { className: 'actions' }, ...(no ? [make('button', { type: 'button', className: 'plain', onclick: () => leaveSheet() }, no)] : []), ok));
	problem.setAttribute('role', 'alert');
	dialog.replaceChildren(form);
	dialog.showModal();
	return new Promise(resolve => {
		const end = result => {
			if(!form.isConnected) return; // it has ended, and another one may be open
			form.remove();
			dialog.close();
			resolve(result);
		};
		leaveSheet = () => end();
		// For the Escape key. This event comes late: the one after this may be open by then.
		dialog.onclose = () => { if(!dialog.open) end(); };
		form.onsubmit = async e => {
			e.preventDefault();
			ok.disabled = true;
			problem.hidden = true;
			try {
				end(await onyes());
			} catch(err) {
				problem.textContent = err.message;
				problem.hidden = false;
			}
			ok.disabled = false;
		};
	});
}
const sure = (title, text, yes) => sheet(title, [make('p', { className: 'quiet' }, text)], yes, () => true);
async function named(title, label, yes, onyes, value = '') {
	const input = make('input', { required: true, value, autocomplete: 'off', maxLength: 300 });
	input.setAttribute('aria-label', label);
	return sheet(title, [make('p', { className: 'quiet' }, label), make('div', { className: 'field row' }, input)], yes, () => onyes(input.value.trim()));
}

function chips(box, options, chosen) {
	box.replaceChildren(...options.map(([value, text]) => make('label', {}, make('input', { type: 'checkbox', value, checked: chosen.includes(value) }), text)));
}
const ticked = box => [...box.querySelectorAll('input:checked')].map(i => i.value);

const PROTECTION = [[2, 'Light: 4% more data'], [4, 'Normal: 7% more data'], [8, 'Strong: 14% more data'], [16, 'Very strong: 26% more data']];
const EVERY = [[7, 'Every week'], [14, 'Every 2 weeks'], [30, 'Every month'], [0, 'Only when I ask for it']];
const LIMITS = [[5, 'Up to 5 GB a day'], [20, 'Up to 20 GB a day'], [100, 'Up to 100 GB a day'], [0, 'As much as it takes']];
const MAKERS = { auto: 'Whatever is fastest', nvidia: 'NVIDIA graphics', intel: 'Intel graphics', amd: 'AMD graphics', vaapi: 'Graphics chip (VAAPI)', apple: 'Apple graphics', software: 'The processor' };
// What is made besides the sizes.
const EXTRAS = [['everywhere', 'Plays everywhere'], ['subtitles', 'Subtitles'], ['stills', 'Still pictures']];
const usual = () => conf.settings.small === false ? [] : [...((conf.settings.small || {}).sizes || [480]).map(String), ...EXTRAS.filter(([k]) => (conf.settings.small || {})[k] !== false).map(([k]) => k)];
const sizeChips = () => [...conf.sizes.map(s => [String(s), s + 'p']), ...EXTRAS];
const wantedVersions = chosen => Object.assign({ sizes: chosen.filter(s => /^\d+$/.test(s)).map(Number) }, ...EXTRAS.map(([k]) => ({ [k]: chosen.includes(k) })));
// Fills a menu. A value that is not in it was entered elsewhere, and stays possible.
function choices(select, list, value, other) {
	setOptions(select, list.some(([n]) => n === value) ? list : [...list, [value, other]]);
	select.value = value;
}
const protection = (select, value) => choices(select, PROTECTION, value, value + ' repair articles in 64');
const caring = () => Object.assign({ every: 14, limit: 20 }, conf.settings.care);

// --- Scrolling ------------------------------------------------------------------------

// A scroll bar that lies over the page. The usual one takes a strip of the window
// for itself on Windows, and the colours of the page end there.
{
	const bar = $('scroll'), grip = bar.firstElementChild, root = document.documentElement;
	const room = () => bar.clientHeight - grip.offsetHeight, hidden = () => root.scrollHeight - root.clientHeight;
	const place = () => {
		bar.hidden = hidden() < 2;
		if(bar.hidden) return;
		grip.style.height = Math.max(44, root.clientHeight / root.scrollHeight * bar.clientHeight) + 'px';
		grip.style.transform = `translateY(${scrollY / hidden() * room()}px)`;
	};
	addEventListener('scroll', place, { passive: true });
	addEventListener('resize', place);
	new ResizeObserver(place).observe(document.body);
	bar.onpointerdown = e => {
		e.preventDefault();
		if(e.target === bar) scrollBy({ top: (e.offsetY < grip.getBoundingClientRect().top - bar.getBoundingClientRect().top ? -.9 : .9) * innerHeight, behavior: 'smooth' });
		else {
			const from = e.clientY - scrollY / hidden() * room();
			grip.setPointerCapture(e.pointerId);
			grip.onpointermove = m => scrollTo(0, (m.clientY - from) / room() * hidden());
			grip.onlostpointercapture = () => { grip.onpointermove = null; };
		}
	};
}

// --- Tabs ---------------------------------------------------------------------------

let watched = '#'; // where the first tab leads back to
function follow() {
	const at = location.hash.slice(1), now = tabs.has(at) ? at : 'watch', tab = now === 'care' ? 'upload' : now;
	if(now === 'watch') watched = location.hash || '#';
	for(const a of document.querySelectorAll('[data-tab]')) {
		if(a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
		else a.removeAttribute('aria-current');
	}
	// Once more on it leads to the start page.
	document.querySelector('[data-tab=watch]').href = now === 'watch' ? '#' : watched;
	if(now !== 'watch') showError('');
	if(now === 'libraries') shelves();
	if(now === 'drive') attempt(async () => showDrive(await call('driveState')))();
	if(now !== 'libraries') leaveEditor();
	if(now === 'upload' || now === 'care') summary(); // it says how long ago something was
}
addEventListener('hashchange', follow);

// --- Uploads and downloads ----------------------------------------------------------------

const rows = new Map(); // id of a job -> { job, li, … }

const left = s => s < 60 ? 'less than a minute left' : s < 5400 ? `${Math.ceil(s / 60)} minutes left` : s < 172800 ? `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min left` : `${Math.round(s / 86400)} days left`;
const percent = n => Math.floor((n || 0) * 100) + '%';
const listNames = l => l.length > 1 ? l.slice(0, -1).join(', ') + ' and ' + l[l.length - 1] : l[0];

// What to say about a job: { say, more, bad, at }
function about(j) {
	const p = j.progress || {}, more = [...(j.notes || [])], s = p.small;
	const smallIsLast = s && s.step !== 'ready' && p.done >= 1 && ['post', 'verify'].includes(p.phase);
	const some = done => `${size(Math.round(done * j.size))} of ${size(j.size)}`;
	const pace = said(p.speed && size(p.speed) + '/s', p.left && left(p.left));
	if(j.state === 'failed') return { say: j.error, bad: true, more, at: j.at || null };
	if(j.state === 'paused') return { say: j.at ? `Paused at ${percent(j.at)}` : 'Paused', more, at: j.at || 0 };
	if(j.state === 'waiting') return { say: j.retryAt ? `${j.error}. It is tried again by itself.` : 'Waiting for its turn', more, at: j.at || null, bad: !!j.retryAt };
	if(j.state === 'done') {
		if(j.kind === 'rows') return { say: 'Repair data added', more, at: null };
		if(j.kind === 'full') return { say: j.lost ? 'Checked. More of it is lost than can be repaired.' : j.repaired ? `Checked. ${plural(j.repaired, 'missing part was', 'missing parts were')} put back.` : 'Checked. All of it is there and can be read.', more, at: null, bad: !!j.lost };
		if(j.repaired) more.unshift(`${plural(j.repaired, 'missing part was', 'missing parts were')} repaired`);
		return { say: j.kind === 'publish' ? 'Published' : j.kind === 'download' ? said('Saved', size(j.size)) : said('Uploaded', size(j.size), (j.watchable || []).length && `with ${listNames(j.watchable)}`, j.library && 'in the library'), more, at: null };
	}
	if(s && s.step === 'convert') more.unshift(said(`Making the small version: ${percent(s.done)}`, s.speed && `${s.speed} times playing speed`, s.how));
	if(s && s.step === 'upload') more.unshift(`Sending the small version: ${percent(s.done)}`);
	if(s && s.step === 'ready' && (j.watchable || []).length) more.unshift(`${listNames(j.watchable)} can be watched already`);
	if(p.repaired) more.unshift(`${plural(p.repaired, 'missing part', 'missing parts')} repaired`);
	if(p.step === 'check') return { say: `More is missing than usual. Looking for what can bring it back: ${percent(p.part)}`, more, at: p.done || 0 };
	if(p.step === 'rescue') return { say: `Bringing back what is missing: ${percent(p.part)}`, more, at: p.done || 0 };
	if(smallIsLast) return { say: 'The original is there. The small version is still on its way.', more, at: s.done || 0 };
	const say = {
		start: 'Starting…', look: 'Looking at the video…', copy: `Making a copy without the location: ${percent(p.done)}`,
		post: j.kind === 'upload' ? said(some(p.done), pace) : `Sending the repair data: ${percent(p.done)}`,
		rows: `Calculating the repair data: ${percent(p.done)}`,
		verify: `Checking that all of it has arrived: ${percent(p.done)}`, get: said(some(p.done), pace),
		readback: said('Reading it back before it is deleted here', size(p.bytes || 0), plural(p.files || 0, 'file deleted', 'files deleted')),
		full: `Reading and checking all of it: ${percent(p.done)}`, heal: `Putting back what is missing: ${percent(p.done)}`,
		folders: { look: `Looking for changes in the folders: ${plural(p.files || 0, 'file', 'files')}`, upload: said('Uploading what is new in the folders', plural(p.files || 0, 'file', 'files'), size(p.bytes || 0)), list: `Writing the list of the folders: ${plural(p.files || 0, 'file', 'files')}` }[p.part],
		publish: p.done ? `Making covers: ${percent(p.done)}` : 'Publishing the library…'
	}[p.phase] || 'Starting…';
	return { say, more, at: ['folders', 'readback'].includes(p.phase) ? null : p.done || 0 };
}

function buttonsFor(j) {
	const out = [], add = (...b) => out.push(...b), { id } = j, open = ['waiting', 'paused', 'failed'].includes(j.state);
	if(j.link && j.kind !== 'download') {
		const b = plainButton('Copy link', () => copy(b, j.link));
		add(b);
	}
	if(j.link && j.kind === 'upload' && j.plays && (j.state === 'done' || (j.watchable || []).length)) add(round('tv', 'Send to my TV', () => sendUpload(j)));
	if(j.kind === 'upload' && j.link && ((j.watchable || []).length || (j.state === 'done' && j.shows))) add(round('play', 'Watch', () => openLink(j.link)));
	if(j.kind === 'download' && j.state === 'done' && j.shows) add(plainButton('Open', () => call('openFile', id)));
	if(j.file && (j.kind === 'upload' || j.state === 'done')) add(round('folder', 'Show in folder', () => call('showFile', id)));
	if(j.startAgain) add(plainButton('Upload from the beginning', () => call('resume', id, true)));
	else if(j.state === 'failed') add(plainButton('Try again', () => call('resume', id)));
	else if(j.retryAt) add(plainButton('Try now', () => call('resume', id)));
	else if(j.state === 'paused') add(round('play', 'Continue', () => call('resume', id)));
	if(j.state === 'working' || j.state === 'waiting') add(round('pause', 'Pause', () => call('pause', id)));
	add(round('close', j.state === 'done' ? 'Take it off the list' : 'Cancel', async () => {
		const lose = { upload: 'What was sent so far cannot be used then. To go on later, pause it instead.', download: 'What was downloaded so far is deleted then. To go on later, pause it instead.', rows: 'What was calculated so far is deleted then. To go on later, pause it instead.' }[j.kind];
		if((j.state === 'working' || open) && (rows.get(id).job.progress || j.at) && lose && !await sure(`Cancel "${j.name}"?`, lose, 'Cancel it')) return;
		await call('remove', id);
	}));
	return out;
}

function update(job) {
	let r = rows.get(job.id);
	if(!r) {
		r = { job, cover: make('div', { className: 'cover' }, job.kind === 'publish' ? icon('library') : ending(job.name)), at: make('i'), say: make('p'), more: make('p', { className: 'quiet' }), buttons: make('div', { className: 'buttons' }), shown: '' };
		r.meter = make('div', { className: 'meter' }, r.at);
		r.li = make('li', { className: 'job' }, r.cover, make('div', {}, make('strong', { dir: 'auto', title: job.file || '' }, job.name), r.meter, r.say, r.more), r.buttons);
		rows.set(job.id, r);
	}
	const before = r.job.state;
	r.job = job;
	if(!r.pictured && (job.kind !== 'download' || job.state === 'done')) {
		r.pictured = true;
		call('picture', job.id).then(src => { if(src) r.cover.append(make('img', { alt: '', src })); }, () => {});
	}
	const { say, more, bad, at } = about(job);
	r.li.dataset.state = job.state;
	r.say.textContent = say;
	r.say.className = bad ? 'bad' : '';
	r.more.textContent = more.join('. ');
	r.more.hidden = !more.length;
	r.meter.hidden = at === null;
	if(at !== null) r.at.style.setProperty('--at', Math.min(1, at));
	// The same buttons stay, so that nobody clicks on something that is just being replaced.
	const wanted = JSON.stringify([job.state, job.link, job.watchable, !!job.retryAt, job.startAgain]);
	if(r.shown !== wanted) {
		r.shown = wanted;
		r.buttons.replaceChildren(...buttonsFor(job));
	}
	if(before !== job.state || !r.li.isConnected) arrangeJobs();
	badges();
	if(job.kind === 'publish' || job.library) ownerState();
}
// First what goes on, in the order in which it is done, then what is done, the last one first.
function arrangeJobs() {
	const all = [...rows.values()], open = all.filter(r => r.job.state !== 'done').sort((a, b) => a.job.added - b.job.added);
	const done = all.filter(r => r.job.state === 'done').sort((a, b) => b.job.finished - a.job.finished);
	for(const [list, head, is] of [['uploads', 'uploadshead', r => r.job.kind !== 'download'], ['gets', 'getshead', r => r.job.kind === 'download']]) {
		const mine = [...open, ...done].filter(is);
		if([...$(list).children].some((li, i) => li !== (mine[i] || {}).li) || mine.length !== $(list).children.length) $(list).replaceChildren(...mine.map(r => r.li));
		$(head).hidden = !mine.length;
		$(head).querySelector('button').hidden = !mine.some(r => r.job.state === 'done');
	}
	$('nogets').hidden = $('gets').children.length > 0;
}
function badges() {
	for(const [tab, is] of [['upload', j => j.kind !== 'download'], ['downloads', j => j.kind === 'download']]) {
		const now = [...rows.values()].map(r => r.job).find(j => is(j) && j.state === 'working'), b = document.querySelector(`[data-tab=${tab}] b`);
		b.hidden = !now;
		if(now) b.textContent = percent((now.progress || {}).all);
	}
}
for(const b of document.querySelectorAll('[data-clear]')) b.onclick = attempt(() => call('clear', b.dataset.clear));
async function readJobs() {
	const list = await call('list');
	rows.clear();
	$('uploads').replaceChildren();
	$('gets').replaceChildren();
	list.forEach(update);
	arrangeJobs();
}

// --- Looking after uploads --------------------------------------------------------------------

const looked = new Map(); // id of what is looked after -> { care, li, … }
const WORST = ['lost', 'unsure', 'missing', 'new', 'fine'];

// How many midnights away a time is, and how to say that.
const nights = t => Math.round((new Date(t).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
const ago = t => { const n = -nights(t); return n < 1 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago`; };
const ahead = t => { const n = nights(t); return n < 1 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`; };
const canPost = () => conf.settings.servers.length > 0 && ((conf.settings.post || {}).groups || []).length > 0;

// What to say about one of them: { say, more, bad, at }
function condition(c) {
	const r = c.result, p = c.progress, more = [], left = r ? r.missing - r.restored : 0;
	if(p) {
		const what = { check: 'Checking', full: 'Checking', heal: 'Putting back what is missing', rows: 'Calculating repair data', post: 'Sending repair data', verify: 'Checking what was sent' }[p.phase] || 'Checking';
		return { say: `${what}${p.what ? ` (${p.what})` : ''}: ${percent(p.done)}`, more, at: p.done };
	}
	if(c.error) more.push(`The last try to check it failed: ${c.error}`);
	if(c.asked) return { say: 'It is checked in a moment', more, at: null };
	if(!r) return { say: c.next ? `New here. It is checked for the first time ${ahead(c.next)}.` : 'Not checked yet', more, at: null };
	if(c.state === 'fine' && !r.rows && r.usual) more.push('It has no protection yet against the loss of whole stretches');
	if(r.problem && c.state !== 'fine') more.push(r.problem);
	const checked = `Checked ${ago(c.checked)}`;
	if(c.state === 'lost') {
		const where = r.lost.slice(0, 3).map(l => `${l.groups} of ${plural(l.of, 'section', 'sections')}${l.what ? ` in ${l.what}` : ''}`);
		if(!c.library) more.unshift('The original file can bring them back');
		return { say: said(`Lost: ${listNames(where)}${r.lost.length > 3 ? ` and more in ${r.lost.length - 3} others` : ''}`, checked), bad: true, more, at: null };
	}
	if(c.state === 'unsure') return { say: said('The server could not deliver something that it says it has. There may be more of that.', checked), bad: true, more, at: null };
	if(c.state === 'missing') {
		if(r.skipped) more.unshift(`More would have to be read than the settings allow in a day, so this goes on ${ahead(c.next || Date.now())}`);
		else if(!canPost()) more.unshift('To put them back, the app needs a newsgroup to post to: see the settings');
		return { say: said(`${plural(left, 'part is', 'parts are')} missing, but nothing is lost`, checked), more, at: null };
	}
	if(c.mended) more.unshift(`${plural(c.mended.parts, 'missing part was', 'missing parts were')} put back ${ago(c.mended.at)}`);
	return { say: said('Complete', checked), more, at: null };
}

function careButtons(c) {
	const { id, result: r } = c, out = [];
	if(c.state === 'lost' && !c.library) out.push(plainButton('Choose the original', () => call('chooseOriginal', id)));
	if(c.state === 'unsure') out.push(plainButton('Check all of it', async () => {
		if(await sure(`Check all of "${c.name}"?`, `This reads everything once${c.size ? `, ${size(c.size)}` : ''}, and puts back whatever cannot be read.`, 'Check all of it')) {
			await call('careJob', id, 'full');
			location.hash = 'upload';
		}
	}));
	if(c.state === 'fine' && r && !r.rows && r.usual) out.push(plainButton('Add protection', async () => {
		if(await sure(`Add repair data to "${c.name}"?`, `It covers the whole upload, so that up to 1% of it can go missing in one piece. That uploads about ${size(Math.ceil(c.size * .0106))} more. If the original file has moved or changed, the whole upload is read once for that.`, 'Add it')) {
			await call('careJob', id, 'rows');
			location.hash = 'upload';
		}
	}));
	const link = round('copy', 'Copy link', async () => { await navigator.clipboard.writeText(c.link); toast('Copied'); });
	const now = round('again', 'Check it now', () => call('careCheck', id));
	now.disabled = !!(c.progress || c.asked);
	out.push(link, now, round('close', 'Do not look after it any more', async () => {
		if(await sure(`Stop looking after "${c.name}"?`, 'It stays on the server, and its link still works. But the app does not notice any more when parts of it go missing.', 'Stop')) await call('careRemove', id);
	}));
	return out;
}

function updateCare(care) {
	let r = looked.get(care.id);
	if(!r) {
		r = { at: make('i'), state: make('div', { className: 'state' }), name: make('strong', { dir: 'auto' }), say: make('p'), more: make('p', { className: 'quiet' }), buttons: make('div', { className: 'buttons' }), shown: '' };
		r.meter = make('div', { className: 'meter' }, r.at);
		r.li = make('li', { className: 'job' }, r.state, make('div', {}, r.name, r.meter, r.say, r.more), r.buttons);
		looked.set(care.id, r);
	}
	r.care = care;
	const { say, more, bad, at } = condition(care), bads = ['lost', 'unsure'].includes(care.state);
	r.li.dataset.state = care.state;
	r.name.textContent = care.name;
	r.name.title = care.file || '';
	r.say.textContent = say;
	r.say.className = bad ? 'bad' : '';
	r.more.textContent = more.join('. ');
	r.more.hidden = !more.length;
	r.meter.hidden = at === null;
	if(at !== null) r.at.style.setProperty('--at', Math.min(1, at));
	const wanted = JSON.stringify([care.state, !!care.progress, care.asked, care.result && care.result.rows]);
	if(r.shown !== wanted) {
		r.shown = wanted;
		r.state.replaceChildren(icon(bads ? 'warning' : care.library ? 'library' : 'mended'));
		r.buttons.replaceChildren(...careButtons(care));
	}
}
// First what needs attention, then the newest.
function arrangeCare() {
	const all = [...looked.values()].sort((a, b) => WORST.indexOf(a.care.state) - WORST.indexOf(b.care.state) || b.care.added - a.care.added);
	if(all.length !== $('cares').children.length || all.some((r, i) => $('cares').children[i] !== r.li)) $('cares').replaceChildren(...all.map(r => r.li));
	$('nocares').hidden = all.length > 0;
	$('checkall').hidden = !all.length;
	summary();
}
function summary() {
	if(!conf) return;
	const all = [...looked.values()].map(r => r.care), of = state => all.filter(c => c.state === state).length, now = all.find(c => c.progress);
	const libraries = all.filter(c => c.library).length, files = all.length - libraries, { every } = caring();
	const things = listNames([files && plural(files, 'upload', 'uploads'), libraries && plural(libraries, 'library', 'libraries')].filter(Boolean));
	const has = n => `${n} of ${all.length} ${n === 1 ? 'has' : 'have'}`;
	const say = !all.length ? 'What you upload is added here by itself, so that all of it stays on the server.'
		: of('lost') ? `${has(of('lost'))} lost more than can be repaired.`
			: of('unsure') ? `${has(of('unsure'))} parts that the server cannot deliver.`
				: of('missing') ? `${has(of('missing'))} missing parts, but nothing is lost.`
					: of('new') === all.length ? `${things} looked after. Not checked yet.`
						: of('new') ? `${things} looked after. Nothing is lost, and ${plural(of('new'), 'is', 'are')} not checked yet.`
							: `${things} looked after, all complete.`;
	const next = Math.min(...all.map(c => c.next || Infinity));
	const when = !all.length ? '' : now ? `Checking "${now.name}"…` : !every ? 'Checked only when you ask for it.' : next < Infinity ? `Next check ${ahead(next)}.` : '';
	$('caresummary').textContent = said(say, now && when);
	$('carestate').textContent = all.length ? `${say} ${when}` : '';
	$('carecard').classList.toggle('bad', of('lost') + of('unsure') > 0);
	$('carecard').hidden = !conf.settings.servers.length;
}
async function readCare() {
	const list = await call('careList');
	looked.clear();
	$('cares').replaceChildren();
	list.forEach(updateCare);
	arrangeCare();
}
$('checkall').onclick = attempt(() => call('careCheck'));
$('lookafter').onsubmit = attempt(async e => {
	e.preventDefault();
	await call('careAdd', $('lookafterlink').value.trim());
	$('lookafterlink').value = '';
});
$('carefiles').onclick = attempt(async () => {
	const files = await call('chooseLinks');
	for(const f of files) await call('careAdd', f);
});

// --- Choosing files to upload ----------------------------------------------------------------

const offered = new Map(); // file name -> what is known about it, and what to do with it
const wantedFiles = () => [...offered.values()].filter(f => !f.listed && (!f.uploaded || f.again));

async function offer(paths) {
	if(!paths.length) return;
	location.hash = 'upload';
	const found = (await call('examine', paths)).filter(f => !offered.has(f.file));
	if(!found.length && !offered.size) return toast('There is nothing to upload in there.');
	for(const f of found) {
		offered.set(f.file, f);
		f.row = offeredRow(f);
		$('chosen').append(f.row.li);
	}
	showOffer();
	$('prepare').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
	for(const f of found) {
		if(!offered.has(f.file)) continue;
		Object.assign(f, await call('look', f.file).catch(() => ({})));
		f.clean = f.location; // where animals live is nobody's business, unless someone decides otherwise
		if(offered.has(f.file)) f.row.fill();
	}
}
function offeredRow(f) {
	const box = make('div', { className: 'cover' }, ending(f.name)), facts = make('p', { className: 'quiet' }), more = make('div');
	const li = make('li', {}, box, make('div', {}, make('strong', { dir: 'auto', title: f.file }, f.name), facts, more), round('close', 'Not this one', () => {
		offered.delete(f.file);
		li.remove();
		showOffer();
	}));
	const option = (text, key) => make('label', { className: 'check' }, make('input', { type: 'checkbox', checked: !!f[key], onchange() { f[key] = this.checked; showOffer(); } }), text);
	const fill = () => {
		const i = f.info;
		facts.textContent = said(size(f.size), i && `${i.width} × ${i.height}`, i && clock(i.duration), i && i.bitrate && rate(i.bitrate));
		if(f.picture && box.children.length === 0) box.append(make('img', { alt: '', src: f.picture }));
		const lines = [], copyNote = ` (this makes a copy, which needs ${size(f.size)} of space for a while)`;
		if(f.listed) lines.push([icon('warning'), 'This file is in the list already.']);
		else if(f.uploaded) {
			const b = make('button', { type: 'button', className: 'aslink', onclick: () => copy(b, f.uploaded) }, make('span', {}, 'Copy its link'));
			lines.push([icon('check'), 'This file is uploaded already.', b, option('Upload it again, with a new link', 'again')]);
		}
		if(f.info && !f.listed && (!f.uploaded || f.again)) {
			if(f.location) lines.push([icon('place'), 'This video says where it was filmed.', option('Leave that out' + copyNote, 'clean')]);
			else if(f.late) lines.push([icon('warning'), 'Its index is at the end, so the original takes longer to start.', option('Put it first' + copyNote, 'clean')]);
		}
		more.replaceChildren(...lines.map(l => make('div', { className: 'warn' }, ...l)));
	};
	fill();
	return { li, fill };
}
function showOffer() {
	const files = wantedFiles(), all = files.reduce((n, f) => n + f.size, 0);
	$('prepare').hidden = !offered.size;
	$('preparetitle').textContent = `${plural(offered.size, 'file', 'files')} to upload`;
	$('startupload').disabled = !files.length;
	$('startupload').textContent = files.length ? `Upload ${plural(files.length, 'file', 'files')}, ${size(all)}` : 'Nothing to upload';
	for(const f of offered.values()) f.row.fill();
}
function forgetOffer() {
	offered.clear();
	$('chosen').replaceChildren();
	showOffer();
}
async function fillLibraryChoice(chosen) {
	const list = (await call('libraryList')).filter(l => !l.problem);
	setOptions($('tolibrary'), [['', 'None'], ...list.map(l => [l.file, l.title]), ['new', 'New library…']]);
	$('tolibrary').value = chosen && list.some(l => l.file === chosen) ? chosen : '';
}
function resetChoices() {
	chips($('sizes'), sizeChips(), usual());
	protection($('protection'), conf.settings.parity || 4);
}
$('choosefiles').onclick = attempt(async () => offer(await call('chooseFiles')));
$('cancelupload').onclick = forgetOffer;
$('tolibrary').onchange = attempt(async () => {
	if($('tolibrary').value === 'new') await fillLibraryChoice(await newLibrary());
});
$('prepare').onsubmit = async e => {
	e.preventDefault();
	const chosen = ticked($('sizes')), library = $('tolibrary').value;
	$('startupload').disabled = true;
	try {
		await call('upload', wantedFiles().map(({ file, clean, again }) => ({ file, clean, again })), Object.assign(wantedVersions(chosen), {
			parity: Number($('protection').value), library: library ? { file: library } : undefined
		}));
		forgetOffer();
		resetChoices();
		$('uploadshead').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
	} catch(err) { toast(err.message, ...(/settings/.test(err.message) ? ['Settings', '#settings'] : [])); }
	$('startupload').disabled = !wantedFiles().length;
};

// Files dropped anywhere are to be uploaded, unless they hold links: the page opens those.
let hovering = 0;
const carries = e => [...e.dataTransfer.types].includes('Files');
addEventListener('dragenter', e => { if(carries(e)) { hovering++; document.body.classList.add('dropping'); } });
addEventListener('dragleave', e => { if(carries(e) && --hovering <= 0) { hovering = 0; document.body.classList.remove('dropping'); } });
addEventListener('drop', e => {
	hovering = 0;
	document.body.classList.remove('dropping');
	const files = [...e.dataTransfer.files], paths = files.map(f => desktop.pathOf(f)).filter(Boolean);
	if(!files.length) return;
	const areLinks = files.every(f => /\.dmid$/i.test(f.name));
	if(areLinks && !editing) return;
	e.preventDefault();
	if(areLinks) attempt(addTo)(paths);
	else {
		if(editing) fillLibraryChoice(editing.file);
		attempt(offer)(paths);
	}
}, true);

// --- Downloads ------------------------------------------------------------------------------------

$('fetch').onsubmit = attempt(async e => {
	e.preventDefault();
	await call('download', { link: $('fetchlink').value.trim() });
	$('fetchlink').value = '';
});
app.save = attempt(async source => {
	await call('download', { id: source.id });
	toast('It is being downloaded', 'Downloads', '#downloads');
});
async function chooseFolder() {
	const folder = await call('chooseFolder');
	if(!folder) return;
	conf.settings = await call('saveSettings', Object.assign({}, conf.settings, { downloads: folder }));
	showFolder();
}
const showFolder = () => { $('where').textContent = $('folder').textContent = conf.settings.downloads; };
$('where').onclick = $('choosefolder').onclick = attempt(chooseFolder);

// --- Watching ----------------------------------------------------------------------------------------

function addPlayers() {
	if(!conf.players.length) return;
	document.querySelector('.other').append(make('div', { className: 'actions' }, ...conf.players.map(name => plainButton(`Open in ${name}`, async () => {
		if(view && view.el && view.el.pause) view.el.pause();
		await call('play', name, $('url').value);
	}))));
}
// Links that were opened can be taken off the start page.
new MutationObserver(() => {
	for(const li of $('list').children) if(!li.querySelector('.round')) li.append(round('close', 'Take it off this list', async () => {
		await call('forget', li.querySelector('a').hash.slice(1));
		refresh();
	}));
}).observe($('list'), { childList: true });

// --- Libraries ----------------------------------------------------------------------------------------

let editing = null; // the library in the editor, as the program describes it

const newLibrary = () => named('New library', 'What should it be called? Others see this name.', 'Create', title => call('libraryCreate', title));
const shelves = attempt(async () => {
	const list = await call('libraryList');
	$('noshelves').hidden = list.length > 0;
	$('shelflist').replaceChildren(...list.map(l => {
		const box = cover(null, icon(l.problem ? 'warning' : 'library'));
		if(!l.problem) call('libraryCover', l.file).then(src => { if(src) box.append(make('img', { alt: '', src })); }, () => {});
		const a = make('a', { href: '#libraries' }, box, make('strong', { dir: 'auto' }, l.title),
			make('small', {}, l.problem || said(plural(l.files + l.inside, 'file', 'files'), !l.published ? 'not published yet' : l.changed && 'has changes')));
		a.onclick = attempt(async e => {
			e.preventDefault();
			if(!l.problem) return edit(l.file);
			if(await sure(`Take "${l.title}" off the list?`, l.problem, 'Take it off')) await call('libraryForget', l.file);
		});
		return make('li', {}, a);
	}));
});
$('newlibrary').onclick = attempt(async () => { const file = await newLibrary(); if(file) await edit(file); });
$('openlibrary').onclick = attempt(async () => { const file = await call('chooseLibrary'); if(file) await edit(file); });

function leaveEditor() {
	editing = null;
	$('editor').hidden = true;
	$('shelves').hidden = false;
}
$('leaveeditor').onclick = () => { leaveEditor(); shelves(); scrollTo(0, 0); };

// Details are kept as { name: value } or { name: [value, value] }.
const toPairs = o => Object.entries(o || {}).flatMap(([name, v]) => (Array.isArray(v) ? v : [v]).map(value => [name, String(value)]));
function fromPairs(pairs) {
	const out = {};
	for(const [name, value] of pairs) out[name] = name in out ? [].concat(out[name], value) : value;
	return out;
}

// Where in a series something belongs, in few letters.
const partOf = f => {
	if(!f.series) return '';
	const [season, episode] = [f.season, f.episode].map(n => n === undefined || n === '' ? '' : String(n));
	return f.sound ? [f.series, season && `disc ${season}`, episode && `track ${episode}`].filter(Boolean).join(', ') : [f.series, season && `S${season}`, episode && `E${episode}`].filter(Boolean).join(' ');
};
const inSight = new IntersectionObserver(seen => {
	for(const s of seen) if(s.isIntersecting) {
		inSight.unobserve(s.target);
		if(editing) call('libraryCover', editing.file, s.target.dataset.id).then(src => { if(src) s.target.append(make('img', { alt: '', src })); }, () => {});
	}
});

const entryList = portions($('entries'), $('entriesend'));
let onlyIn = ''; // the section that is shown
// Shows the entries of one section, or those of them that somebody looks for.
function entries() {
	const l = editing, words = $('ownersearch').value.toLowerCase().split(/\s+/).filter(Boolean), counts = {};
	for(const f of l.entries) counts[f.section] = (counts[f.section] || 0) + 1;
	const there = Object.keys(SECTIONS).filter(c => counts[c]);
	if(!counts[onlyIn]) onlyIn = there[0] || '';
	$('ownersections').hidden = there.length < 2;
	$('ownersections').replaceChildren(...there.map(c => {
		const b = make('button', { type: 'button', onclick: () => { onlyIn = c; entries(); } }, SECTIONS[c] + ' ', make('span', {}, counts[c].toLocaleString()));
		if(c === onlyIn) b.setAttribute('aria-current', 'true');
		return b;
	}));
	$('ownertools').hidden = there.length < 2 && l.entries.length < 12;
	const own = l.entries.map((f, i) => [f, i]).filter(([f]) => f.section === onlyIn);
	const text = f => [f.title, f.name, f.artist, partOf(f), ...toPairs(f.details).flat()].join('\n').toLowerCase();
	const found = words.length ? own.filter(([f]) => { const t = text(f); return words.every(w => t.includes(w)); }) : own;
	entryList.show(found.map(([f, i], n) => () => entry(f, i, words.length ? [] : [own[n - 1], own[n + 1]].map(o => o && o[1]))));
	$('noneofthese').hidden = found.length > 0 || !words.length;
}
// One of them. i: its place in the whole library. beside: those of the ones before and after it, if it can be moved there
function entry(f, i, beside) {
	const l = editing, box = make('div', { className: 'cover' }, f.name ? ending(f.name) : '?');
	box.dataset.id = f.id || '';
	inSight.observe(box);
	const move = to => {
		const list = l.entries.slice();
		list.splice(to, 0, ...list.splice(i, 1));
		return write({ entries: list });
	};
	const [up, down] = [['higher', 'Move up'], ['lower', 'Move down']].map(([name, text], n) => {
		const b = round(name, text, () => move(beside[n]));
		b.disabled = beside[n] === undefined;
		return b;
	});
	return make('li', {}, box, make('div', {}, make('strong', { dir: 'auto' }, f.title), make('p', { className: 'quiet', dir: 'auto' }, said(f.artist, partOf(f), ...toPairs(f.details).map(([, v]) => v).slice(0, 4), f.size && size(f.size)))),
		make('div', { className: 'buttons' }, up, down, round('pencil', 'Edit', () => editEntry(f, i)), round('close', 'Take it out', async () => {
			if(await sure(`Take "${f.title}" out of the library?`, 'It is hidden from others as soon as you publish that. The file itself stays: its own link still works.', 'Take it out')) await write({ entries: l.entries.filter(e => e !== f) });
		})));
}
$('ownersearch').addEventListener('input', () => { if(editing) entries(); });

async function edit(file) {
	const same = editing && editing.file === file, y = scrollY;
	editing = await call('libraryRead', file);
	if(!same) {
		onlyIn = '';
		$('ownersearch').value = '';
	}
	$('shelves').hidden = true;
	$('editor').hidden = false;
	const l = editing;
	$('ownertitle').textContent = l.title;
	details($('ownerdetails'), toPairs(l.details));
	$('ownercover').replaceChildren(icon('library'));
	call('libraryCover', file).then(src => { if(src && editing === l) $('ownercover').append(make('img', { alt: '', src })); }, () => {});
	entries();
	$('noentries').hidden = l.entries.length + l.folders.length > 0;
	$('inbox').textContent = l.inbox ? 'Stop the inbox' : 'Choose an inbox';
	$('inbox').title = l.inbox ? `${l.inbox} is watched: what you put there is moved into the library` : 'Whatever you cut and paste into this folder is moved into the library, and deleted on this computer';
	$('ownerfolders').replaceChildren(...l.folders.map(f => make('li', { className: 'job' }, make('span', { className: 'state' }, icon('folder')),
		make('div', {}, make('strong', { dir: 'auto' }, f.name), make('p', { className: 'quiet', dir: 'auto' }, f.path === l.inbox ? `Inbox: what you put into ${f.path} is moved into the library` : f.moved ? `Moved into the library from ${f.path}` : f.path)),
		make('div', { className: 'buttons' }, round('close', 'Take it out', async () => {
			const lost = 'Its files were deleted here when they were moved in. Once it is out and you have published, the library file cannot bring them back: you may lose them for good.';
			if(!await sure(`Take the folder "${f.name}" out of the library?`, f.moved ? lost : 'It is hidden from others as soon as you publish that. The files on this computer stay where they are.', 'Take it out')) return;
			await call('libraryDropFolder', l.file, f.name);
			await edit(l.file);
		})))));
	const link = (url, ready) => { const b = plainButton('Copy link', () => copy(b, url)); b.disabled = !ready; if(!ready) b.title = 'It works as soon as you publish'; return b; };
	const stop = (name, title) => plainButton('Stop', async () => {
		if(await sure(title, 'They get no more updates from now on. What was in the library until now they can still open, and nobody can take that back.', 'Stop')) await people('libraryStop', name);
	});
	$('people').replaceChildren(
		make('li', {}, make('div', {}, make('strong', {}, 'The shared link'), make('p', { className: 'quiet' }, l.shared ? 'The same for everybody who has it' : 'Stopped: whoever has it gets no more updates')),
			...(l.shared ? [link(l.link, l.published), stop(undefined, 'Stop the shared link?')] : [plainButton('Start again', () => people('libraryShare'))])),
		...l.people.map(p => make('li', {}, make('div', {}, make('strong', { dir: 'auto' }, p.name), make('p', { className: 'quiet' }, p.ready ? 'Has a link of their own' : 'Their link works as soon as you publish')), link(p.link, p.ready), stop(p.name, `Stop the link of ${p.name}?`))));
	ownerState();
	if(same) entryList.scroll(y);
}
async function write(changes) {
	await call('libraryWrite', editing.file, Object.assign({}, editing, changes));
	await edit(editing.file);
}
async function people(method, name) {
	await call(method, editing.file, ...(name === undefined ? [] : [name]));
	await edit(editing.file);
}
$('addperson').onsubmit = attempt(async e => {
	e.preventDefault();
	await people('libraryGive', $('personname').value);
	$('personname').value = '';
});
function ownerState() {
	if(!editing) return;
	const l = editing, job = [...rows.values()].map(r => r.job).find(j => j.kind === 'publish' && j.library === l.file && j.state !== 'done');
	const busy = job && ['working', 'waiting'].includes(job.state);
	$('publish').disabled = !!busy || (!l.changed && !job && !l.folders.length);
	$('publish').textContent = !l.published ? 'Publish' : l.changed || job ? 'Publish changes' : 'Publish again';
	$('ownerlink').hidden = !l.published || !l.shared;
	$('ownerwatch').hidden = !l.published || !l.open;
	const { say, bad } = job ? about(job) : {};
	$('ownerstate').className = bad ? 'bad' : 'quiet';
	$('ownerstate').textContent = job ? say : !l.published ? 'Nobody can see this yet.' : l.changed ? 'Others do not see your changes yet.'
		: `${plural(l.files + l.inside, 'file', 'files')}, published. ` + (l.folders.length ? 'If something in the folders has changed, publish it again.' : 'Its link always stays the same.');
}

// A form for title, cover and details, of a file or of the library itself.
function describeSheet(title, thing, isLibrary, onyes) {
	const name = make('input', { value: thing.title, required: true, maxLength: 300, dir: 'auto' });
	const kind = make('select'), time = make('input', { placeholder: '1:30', autocomplete: 'off' }), picture = make('span', { className: 'quiet' });
	const isTime = /^[\d:.]+$/.test(thing.cover) && /\d:\d/.test(thing.cover), now = !thing.cover ? 'auto' : thing.cover === 'none' ? 'none' : isTime ? 'time' : 'file';
	let chosen = now === 'file' ? thing.cover : '';
	setOptions(kind, [...(isLibrary ? [['auto', 'The first cover of its files']] : thing.sound ? [['auto', 'The picture inside the file'], ...(now === 'time' ? [['time', 'The video at a certain time']] : [])] : [['auto', 'A picture from the video'], ['time', 'The video at a certain time']]), ['file', 'A picture file'], ['none', 'None']]);
	kind.value = now;
	if(isTime) time.value = thing.cover;
	const timeField = make('div', { className: 'field row' }, time), fileRow = make('p', { className: 'row' }, picture, ' ');
	const pick = async () => {
		const file = await call('choosePicture');
		if(file) chosen = file;
		if(!chosen) kind.value = 'auto';
		show();
	};
	fileRow.append(make('button', { type: 'button', className: 'aslink', onclick: attempt(pick) }, 'Choose another'));
	const show = () => {
		timeField.hidden = kind.value !== 'time';
		fileRow.hidden = kind.value !== 'file';
		picture.textContent = chosen.split(/[/\\]/).pop();
	};
	kind.onchange = attempt(async () => { show(); if(kind.value === 'file' && !chosen) await pick(); });
	show();
	const pairs = make('ul', { className: 'pairs' }), known = new Set(editing.entries.flatMap(e => Object.keys(e.details)));
	const addPair = ([key, value]) => {
		const k = make('input', { value: key, placeholder: 'Species', dir: 'auto' }), v = make('input', { value, placeholder: 'Little kingfisher', dir: 'auto' });
		k.setAttribute('list', 'knowndetails');
		k.setAttribute('aria-label', 'Name of the detail');
		v.setAttribute('aria-label', 'Value');
		const li = make('li', {}, make('div', { className: 'field' }, k), make('div', { className: 'field' }, v), round('close', 'Without this', () => li.remove()));
		pairs.append(li);
		return k;
	};
	const given = toPairs(thing.details);
	given.forEach(addPair);
	// A new file is offered the details that the others have.
	if(!given.length && !isLibrary) [...known].slice(0, 6).forEach(k => addPair([k, '']));
	const small = (key, text, props) => {
		const input = make('input', Object.assign({ value: Array.isArray(thing[key]) ? thing[key].join(', ') : thing[key] === undefined ? '' : String(thing[key]), autocomplete: 'off' }, props));
		input.dataset.key = key;
		input.id = 'sheet-' + key;
		return make('div', {}, make('label', { htmlFor: input.id }, text), make('div', { className: 'field' }, input));
	};
	const section = make('select', { id: 'sheet-category' });
	section.dataset.key = 'category';
	setOptions(section, [['', 'Automatic' + (thing.usual ? ` (${SECTIONS[thing.usual]})` : '')], ...Object.entries(SECTIONS)]);
	section.value = thing.category || '';
	const facts = make('div', { className: 'facts' }, ...(isLibrary ? [] : thing.sound ? [
		small('series', 'Album', { dir: 'auto', maxLength: 500, placeholder: 'If it is part of one' }), small('season', 'Disc', { inputMode: 'numeric' }), small('episode', 'Track', { inputMode: 'numeric' }),
		small('artist', 'Artist', { dir: 'auto', maxLength: 500 }), small('date', 'Recorded on', { placeholder: '1929-05-03' })] : [
		small('series', 'Series', { dir: 'auto', maxLength: 500, placeholder: 'If it is part of one' }), small('season', 'Season', { inputMode: 'numeric' }), small('episode', 'Episode', { inputMode: 'numeric' }),
		small('date', 'Filmed on', { placeholder: '2026-05-03 14:22' }), small('place', 'Filmed at', { placeholder: '-16.25, 145.42' })]), ...(isLibrary ? [] : [make('div', {}, make('label', { htmlFor: section.id }, 'Section'), section)]));
	const places = make('input', { type: 'checkbox', checked: !!thing.places });
	const labelled = (text, control) => { control.id = control.id || 'sheet-' + text; const l = make('label', { htmlFor: control.id }, text); return l; };
	return sheet(title, [
		labelled('Title', name), make('div', { className: 'field' }, name), labelled('Cover', kind), kind, timeField, fileRow,
		...(isLibrary ? [make('p', { className: 'label' }, 'New files'), make('label', { className: 'check' }, places, 'Also say where they were filmed, if they know. Everybody with a link can see that')] : [facts]),
		make('p', { className: 'label' }, 'Details'), pairs, make('p', { className: 'row' }, make('button', { type: 'button', className: 'aslink', onclick: () => addPair(['', '']).focus() }, 'Add a detail')),
		make('datalist', { id: 'knowndetails' }, ...[...known].map(k => new Option(k)))
	], 'Done', () => onyes(Object.assign(isLibrary ? { places: places.checked } : Object.fromEntries([...facts.querySelectorAll('input, select')].map(i => [i.dataset.key, i.value.trim()])), {
		title: name.value.trim(),
		cover: kind.value === 'auto' ? '' : kind.value === 'time' ? time.value.trim() : kind.value === 'file' ? chosen : 'none',
		details: fromPairs([...pairs.children].map(li => [...li.querySelectorAll('input')].map(i => i.value.trim())).filter(([k, v]) => k && v))
	})));
}
const editEntry = (f, i) => describeSheet('Edit', f, false, async changes => {
	await write({ entries: editing.entries.map((e, n) => n === i ? Object.assign({}, e, changes) : e) });
	const { section } = editing.entries[i];
	if(section === onlyIn) return;
	onlyIn = section; // it is in another one now
	entries();
});
$('ownerabout').onclick = attempt(() => describeSheet('Edit library', editing, true, write));
$('ownerlink').onclick = () => copy($('ownerlink'), editing.link);
$('ownerwatch').onclick = () => openLink(editing.open);
$('publish').onclick = attempt(async () => { await call('libraryPublish', editing.file); });

async function addTo(what) {
	const n = await call('libraryAdd', editing.file, what);
	await edit(editing.file);
	toast(n ? `Added ${plural(n, 'file', 'files')}` : 'These files are in the library already');
}
$('addfiles').onclick = attempt(async () => {
	const inside = new Set(editing.entries.map(e => e.link));
	const ready = [...rows.values()].map(r => r.job).filter(j => j.kind === 'upload' && j.link && j.state === 'done' && !inside.has(j.link));
	const links = make('input', { placeholder: 'magnet:?xt=urn:dmid…', autocomplete: 'off', spellcheck: false });
	links.setAttribute('aria-label', 'Link');
	const list = make('div', { className: 'picks' }, ...ready.map(j => make('label', { className: 'check' }, make('input', { type: 'checkbox', value: j.link, checked: ready.length === 1 }), make('span', { dir: 'auto' }, j.name))));
	await sheet('Add files', [
		...(ready.length ? [make('p', { className: 'quiet' }, 'What you have uploaded with this app:'), list] : []),
		make('p', { className: 'label' }, ready.length ? 'Or paste a link' : 'Paste a link'), make('div', { className: 'field' }, links),
		make('p', { className: 'row' }, make('button', { type: 'button', className: 'aslink', onclick: attempt(async () => {
			const files = await call('chooseLinks');
			if(!files.length) return;
			leaveSheet();
			await addTo(files);
		}) }, 'Choose .dmid files'))
	], 'Add', async () => {
		const what = [...ticked(list), ...links.value.split(/\s+/).filter(Boolean)];
		if(!what.length) throw new Error('Choose a file, or paste a link.');
		await addTo(what);
	});
});
$('uploadinto').onclick = attempt(async () => {
	const { file } = editing, files = await call('chooseFiles');
	if(!files.length) return;
	await fillLibraryChoice(file);
	await offer(files);
});
$('addfolders').onclick = attempt(async () => {
	const dirs = await call('chooseFolders');
	if(!dirs.length) return;
	await call('libraryAddFolders', editing.file, dirs);
	await edit(editing.file);
	toast('Added. Publish the library to upload what is in there.');
});
$('movein').onclick = attempt(async () => {
	const dirs = await call('chooseFolders');
	if(!dirs.length) return;
	const warning = 'They are uploaded from where they are, read back and compared, and then deleted on this computer. After that they are only on Usenet: damage can only be repaired from the repair data, they last only as long as your news provider keeps articles, and you need a copy of the library file, or its link, to find them.';
	if(!await sure(`Move into the library, and delete here: ${listNames(dirs)}?`, warning, 'Move and delete')) return;
	await call('libraryMove', editing.file, dirs);
	await edit(editing.file);
});
$('inbox').onclick = attempt(async () => {
	if(editing.inbox) await call('libraryInbox', editing.file, null);
	else {
		const [dir] = await call('chooseFolders');
		if(!dir) return;
		if(!await sure(`Use ${dir} as the inbox of this library?`, 'Everything that is in this folder now, and whatever you put there later, is uploaded, read back and compared, and then deleted on this computer. After that it is only on Usenet, for as long as your news provider keeps articles. Keep a copy of the library file, or its link.', 'Watch and delete')) return;
		await call('libraryInbox', editing.file, dir);
	}
	await edit(editing.file);
});
$('totable').onclick = attempt(async () => { if(await call('writeTable', editing.file, editing.title)) toast('Saved. Change it in a spreadsheet, then read it here again.'); });
$('fromtable').onclick = attempt(async () => {
	const r = await call('readTable', editing.file);
	if(!r) return;
	await edit(editing.file);
	toast(`Changed ${plural(r.changed, 'file', 'files')}` + (r.added ? ` and added ${r.added}` : ''));
});
$('backup').onclick = attempt(async () => { if(await call('backUp', editing.file)) toast('Saved. Keep it safe: whoever has it can change this library.'); });
$('forgetlibrary').onclick = attempt(async () => {
	if(!await sure(`Take "${editing.title}" off this list?`, `Others can still use it, and the library file stays where it is: ${editing.file}. You can open it here again.`, 'Take it off')) return;
	await call('libraryForget', editing.file);
	leaveEditor();
	await shelves();
});

// --- The drive ------------------------------------------------------------------------------------------

const onMac = desktop.platform === 'darwin', onWindows = desktop.platform === 'win32';
$('showdrive').textContent = onMac ? 'Show in Finder' : onWindows ? 'Show in Explorer' : 'Show folder';
$('winfspnotice').hidden = !onWindows;
let driveNow = null;
function showDrive(d) {
	driveNow = d;
	const { state, missing, at, libraries } = d, open = state === 'open', busy = state === 'opening' || state === 'closing';
	const none = document.querySelector('[data-tab=drive]').hidden = missing === 'administrator' && !libraries.length;
	if(none && location.hash === '#drive') location.hash = '';
	$('drivecard').classList.toggle('open', open);
	$('drivetitle').textContent = open ? 'The drive is open' : 'Drive';
	$('drivestate').className = d.problem ? 'bad' : 'quiet';
	$('drivestate').textContent = d.problem || (open ? at : busy ? { opening: 'Opening it…', closing: 'Closing it…' }[state]
		: missing === 'winfsp' ? 'Windows needs WinFsp for this, a free program that comes with DMID. Windows asks for your permission once.'
		: missing === 'nfs' ? 'It needs the program mount.nfs. It comes with the package nfs-common (Debian, Ubuntu) or nfs-utils (Fedora, Arch).'
		: missing ? 'On Linux, only the administrator can open a drive.' : libraries.length ? 'It is closed.' : 'Shows libraries as folders on this computer.');
	$('installwinfsp').hidden = missing !== 'winfsp';
	$('opendrive').hidden = open || busy || !!missing;
	$('opendrive').disabled = !libraries.length;
	$('showdrive').hidden = $('closedrive').hidden = !open;
	$('noneondrive').hidden = libraries.length > 0;
	$('ondrive').replaceChildren(...libraries.map(l => make('li', { className: 'job' }, make('span', { className: l.problem ? 'state bad' : 'state' }, icon(l.problem ? 'warning' : 'folder')),
		make('div', {}, make('strong', { dir: 'auto' }, l.name), make('p', { className: l.problem ? 'bad' : 'quiet' }, l.problem || (l.files === undefined ? open ? 'Reading its list…' : '' : plural(l.files, 'file', 'files'))), ...pasting(l)),
		make('div', { className: 'buttons' }, ...(l.own ? [plainButton(l.paste ? 'Stop pasting' : 'Allow pasting', () => allowPasting(l))] : []), round('play', 'Watch it here', () => openLink(l.link)), round('pencil', 'Rename its folder', () => named('Rename the folder', 'What should it be called on the drive? The library itself keeps its name.', 'Rename', name => call('driveRename', l.id, name), l.name)),
			round('close', 'Take it off the drive', () => call('driveRemove', l.id))))));
	$('driveauto').checked = d.auto;
	places(d);
}
// What is said about a library into which can be pasted.
function pasting({ paste, waits, pasteProblem }) {
	if(!paste) return [];
	const line = (text, bad) => make('p', { className: bad ? 'bad' : 'quiet', dir: 'auto' }, text);
	if(!waits) return [line(`Nothing can be pasted into it now: ${pasteProblem}`, true)];
	const { files, bytes, writing, moving, short, problem, stuck, leftovers } = waits, few = list => list.slice(0, 3).join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : '');
	return [
		line(files ? `${plural(files, 'file', 'files')} (${size(bytes)}) ${moving ? 'on the way into the library' : 'waiting to be uploaded'}. Until then, only this computer has ${files === 1 ? 'it' : 'them'}.` : writing ? `${plural(writing, 'file is', 'files are')} being copied into it` : 'You can paste files into its folders, and new folders into it. They are moved into the library.'),
		...(short ? [line('There is no more room on this computer. Copying goes on when something has been uploaded.')] : []),
		...(problem ? [line(`Not uploaded yet: ${problem}`, true)] : []),
		...(stuck.length ? [line(`Still here: ${few(stuck.map(s => `${s.file} (${s.why})`))}`, true)] : []),
		...(leftovers.length ? [line(`Never finished, so not uploaded: ${few(leftovers)}`, true)] : [])
	];
}
async function allowPasting({ own, name, paste, waits }) {
	if(paste) {
		if(waits && waits.files && !await sure(`Stop pasting into "${name}"?`, `${plural(waits.files, 'file is', 'files are')} not in the library yet, and only on this computer, in ${waits.folder}. They stay there until you allow pasting again.`, 'Stop pasting')) return;
		return call('libraryPaste', own, null);
	}
	let folder = '';
	const where = make('span', { dir: 'auto' }), show = () => { where.textContent = folder || 'beside the library file'; };
	show();
	await sheet(`Paste into "${name}"?`, [
		make('p', { className: 'quiet' }, 'What you cut or copy into this library on the drive is uploaded, read back and compared, and then deleted on this computer. After that it is only on Usenet, for as long as your news provider keeps articles. Keep a copy of the library file, or its link.'),
		make('p', { className: 'quiet' }, 'Until it is uploaded, it needs room on this computer. For single files that are too big for that, use “Move folders in” in the library: it uploads them from where they are.'),
		make('p', { className: 'quiet' }, 'Files wait ', where, '. ', make('button', { type: 'button', className: 'aslink', onclick: attempt(async () => { folder = await call('chooseDriveFolder') || folder; show(); }) }, 'Choose another folder'))
	], 'Allow pasting', () => call('libraryPaste', own, folder ? { folder } : {}).then(() => true));
}
// Where the drive is. The list stays while somebody chooses from it.
function places({ place, usual }) {
	const key = JSON.stringify([place, usual]), box = $('driveplaces');
	if(box.dataset.key === key) return;
	box.dataset.key = key;
	if(onWindows) {
		const select = make('select', { id: 'driveletter' });
		setOptions(select, [['', 'Any that is free'], ...[...'DEFGHIJKLMNOPQRSTUVWXYZ'].map(l => [l + ':', l + ':'])]);
		select.value = place;
		select.onchange = attempt(() => call('driveSet', { place: select.value }));
		return box.replaceChildren(make('label', { htmlFor: 'driveletter' }, 'Drive letter'), select);
	}
	box.replaceChildren(make('p', { className: 'label' }, 'Folder'), make('p', { className: 'quiet' }, place || usual),
		make('p', { className: 'actions' }, plainButton('Choose folder', async () => { const folder = await call('chooseDriveFolder'); if(folder) await call('driveSet', { place: folder }); }), ...(place ? [plainButton('As before', () => call('driveSet', { place: '' }))] : [])));
}
$('opendrive').onclick = () => call('driveOpen').catch(() => {}); // the page says what is wrong
$('closedrive').onclick = attempt(() => call('driveClose'));
$('showdrive').onclick = attempt(() => call('showDrive'));
$('driveauto').onchange = attempt(() => call('driveSet', { auto: $('driveauto').checked }));
$('atlogin').onchange = attempt(async () => {
	const wanted = $('atlogin').checked, is = $('atlogin').checked = await call('setLogin', wanted);
	if(is !== wanted) toast(`${onMac ? 'macOS' : 'Windows'} did not allow that.`);
});
$('aboutwinfsp').onclick = attempt(() => call('aboutWinFsp'));
$('installwinfsp').onclick = async () => {
	$('installwinfsp').disabled = true;
	try {
		if(await call('installWinFsp') && driveNow.libraries.length) await call('driveOpen').catch(() => {});
		else showDrive(await call('driveState'));
	} catch(e) { toast(e.message); }
	$('installwinfsp').disabled = false;
};
$('addtodrive').onclick = attempt(async () => {
	const known = await call('driveChoices'), links = make('input', { placeholder: 'magnet:?xt=urn:dmid…', autocomplete: 'off', spellcheck: false });
	links.setAttribute('aria-label', 'Link of a library');
	const list = make('div', { className: 'picks' }, ...known.map(l => make('label', { className: 'check' }, make('input', { type: 'checkbox', value: l.link, checked: known.length === 1 }), make('span', { dir: 'auto' }, l.name))));
	await sheet('Add a library', [
		...(known.length ? [make('p', { className: 'quiet' }, 'Your own, and those that you have opened:'), list] : []),
		make('p', { className: 'label' }, known.length ? 'Or paste a link' : 'Paste the link of a library'), make('div', { className: 'field' }, links)
	], 'Add', async () => {
		const what = [...ticked(list), ...links.value.split(/\s+/).filter(Boolean)];
		if(!what.length) throw new Error(known.length ? 'Choose a library, or paste a link.' : 'Paste a link.');
		await call('driveAdd', what);
	});
});

// --- Settings --------------------------------------------------------------------------------------------

let saved = '', neutral = false; // neutral: without the sender that others could know
function serverForm(s, first) {
	const field = (key, text, props) => {
		const input = make('input', Object.assign({ autocomplete: 'off', spellcheck: false }, props)), id = `server-${key}-${Math.random().toString(36).slice(2, 8)}`;
		input.id = id;
		input.dataset.key = key;
		return make('div', {}, make('label', { htmlFor: id }, text), make('div', { className: 'field' }, input));
	};
	const check = (key, text, checked) => {
		const input = make('input', { type: 'checkbox', checked });
		input.dataset.key = key;
		return make('label', { className: 'check' }, input, text);
	};
	const box = make('div', { className: 'server' }), host = field('host', 'Address', { value: s.host || '', placeholder: 'news.example.com' });
	host.className = 'host';
	const port = field('port', 'Port', { value: s.port || '', placeholder: s.tls === false ? '119' : '563', inputMode: 'numeric' }), tls = check('tls', 'Encrypted', s.tls !== false);
	const connections = field('connections', 'Connections', { value: s.connections || '', placeholder: '8', inputMode: 'numeric' });
	tls.firstChild.addEventListener('change', e => { port.querySelector('input').placeholder = e.target.checked ? '563' : '119'; });
	for(const e of [port, connections]) e.className = 'third';
	const encrypted = make('div', { className: 'third' }, tls);
	box.append(host, field('user', 'User name', { value: s.user || '' }), field('pass', 'Password', { type: 'password', placeholder: s.hasPass ? 'unchanged' : '' }), port, connections, encrypted);
	box.dataset.known = JSON.stringify(s);
	// A password is only for the server it was entered for.
	const value = key => box.querySelector(`[data-key=${key}]`), now = () => [value('host').value.trim(), value('port').value.trim(), value('user').value.trim(), value('tls').checked].join('\n'), before = now();
	if(s.hasPass) box.addEventListener('input', () => { value('pass').placeholder = now() === before ? 'unchanged' : 'enter it again'; });
	if(!first) box.append(make('div', { className: 'last' }, plainButton('Remove this server', () => { box.remove(); changed(); })));
	return box;
}
function fillSettings() {
	const s = conf.settings;
	$('servers').replaceChildren(...(s.servers.length ? s.servers : [{}]).map((v, i) => serverForm(v, !i)));
	$('groups').value = ((s.post || {}).groups || []).join(', ');
	chips($('usualsizes'), sizeChips(), usual());
	setOptions($('encoder'), conf.makers.map(m => [m, MAKERS[m] || m]));
	$('encoder').value = (s.small || {}).encoder || 'auto';
	protection($('usualprotection'), s.parity || 4);
	const { every, limit } = caring();
	choices($('every'), EVERY, every, `Every ${every} days`);
	choices($('readlimit'), LIMITS, limit, `Up to ${limit} GB a day`);
	showFolder();
	$('updates').value = s.updates || '';
	neutral = false;
	$('sender').hidden = !s.sender;
	$('sender').replaceChildren(icon('warning'), make('span', {}, `Everybody on Usenet can read the sender of your uploads: ${s.sender}`), make('button', { type: 'button', className: 'aslink', onclick() { neutral = true; $('sender').hidden = true; changed(); } }, 'Use a neutral one'));
	summary();
	saved = JSON.stringify(readSettings());
	changed();
	for(const n of document.querySelectorAll('.noserver')) n.hidden = s.servers.length > 0;
}
function readSettings() {
	const number = v => v.trim() === '' ? undefined : /^\d+$/.test(v.trim()) ? Number(v) : v.trim();
	const servers = [...$('servers').children].map(box => {
		const s = JSON.parse(box.dataset.known);
		for(const i of box.querySelectorAll('input')) {
			const { key } = i.dataset;
			if(key === 'tls') s.tls = i.checked;
			else if(key === 'pass') { if(i.value) s.pass = i.value; } else if(key === 'port' || key === 'connections') s[key] = number(i.value);
			else s[key] = i.value.trim();
		}
		// A port in the address, such as news.example.com:443, is meant.
		if(/:\d+$/.test(s.host) && s.port === (JSON.parse(box.dataset.known).port)) delete s.port;
		return s;
	}).filter(s => s.host || s.user || s.pass);
	const chosen = ticked($('usualsizes'));
	return {
		servers, post: Object.assign({}, conf.settings.post, { groups: $('groups').value.split(/[\s,;]+/).filter(Boolean) }, neutral ? { from: undefined } : {}),
		small: chosen.length ? Object.assign(wantedVersions(chosen), { encoder: $('encoder').value }) : false,
		parity: Number($('usualprotection').value), care: { every: Number($('every').value), limit: Number($('readlimit').value) }, downloads: conf.settings.downloads, updates: $('updates').value.trim()
	};
}
function state(text, bad) {
	$('settingsstate').textContent = text;
	$('settingsstate').className = bad ? 'bad' : 'quiet';
	$('settingsform').classList.toggle('idle', !text);
}
function changed() {
	const now = JSON.stringify(readSettings()) !== saved;
	$('savesettings').disabled = !now;
	state(now ? 'Not saved yet' : '');
}
$('settingsform').addEventListener('input', changed);
let testing = '';
async function tryOut(what, before = '') {
	testing = before;
	const given = readSettings();
	if(!given.servers.length) return state('Enter the address of your news server.', true);
	for(const id of ['testlogin', 'testpost']) $(id).disabled = true;
	try {
		await call('testSettings', given, what);
		if(what === 'login') state(before + `Connected to ${listNames(given.servers.map(s => s.host))}.` + (given.post.groups.length || before === '' ? '' : ' To upload, enter a newsgroup as well.'));
	} catch(e) { state(before + e.message, true); }
	for(const id of ['testlogin', 'testpost']) $(id).disabled = false;
	testing = '';
}
function onTest({ step, host, size: bytes, ms }) {
	state(testing + { login: `Connecting to ${host}…`, post: `Connected. Posting a test article of ${size(bytes || 0)}…`, read: 'Accepted. Waiting until it can be read back…', done: `It came back complete after ${Math.max(1, Math.round(ms / 1000))} s. You can upload with this server.` }[step]);
}
$('testlogin').onclick = () => tryOut('login');
$('testpost').onclick = () => tryOut('post');
$('addserver').onclick = () => { const s = serverForm({}, false); $('servers').append(s); s.querySelector('input').focus(); changed(); };
$('settingsform').onsubmit = async e => {
	e.preventDefault();
	$('savesettings').disabled = true;
	try {
		const { updates } = conf.settings;
		conf.settings = await call('saveSettings', readSettings());
		if(conf.settings.updates !== updates) $('news').hidden = $('install').hidden = true; // that was from somebody else
		fillSettings();
		resetChoices();
		refresh();
		if(conf.settings.servers.length) await tryOut('login', 'Saved. ');
		else state('Saved.');
	} catch(err) {
		state(err.message, true);
		$('savesettings').disabled = false;
	}
};
$('guide').onclick = attempt(() => call('guide'));
$('showlog').onclick = attempt(() => call('showLog'));
$('forgetall').onclick = attempt(async () => {
	const { link } = await call('devices');
	if(!await sure('Clear what was watched?', `The start page forgets all files and libraries, and how far you have watched${link ? ', here and on your other devices' : ''}. Your uploads and your own libraries stay.`, 'Clear')) return;
	await call('forget');
	await call('diaryClear');
	localStorage.removeItem('stops'); // from earlier versions
	refresh();
	toast('The start page is empty again');
});

// --- The user's other devices ------------------------------------------------------------------------------

// Sending something to a TV needs the connection with it.
const connectFirst = attempt(async () => {
	if(!await sure('Connect your TV first', 'This computer and your TV have to know each other. Use “Connect a device” in the settings, then open “Your devices” in the DMID app on your TV. After that, one press of this button is enough.', 'Your devices')) return;
	location.hash = 'settings';
	setTimeout(() => $('adddevice').scrollIntoView({ block: 'center' }), 100);
});
// An upload is not open yet.
async function sendUpload(j) {
	const r = await fetch(base + 'api/open', { method: 'POST', body: j.link }), item = await r.json();
	if(!r.ok) throw new Error(item.error);
	toast('Sending it to your TV…');
	if(await watching.send(item.id)) toast('Sent. It is at the top of the DMID app on your TV.');
	else quiet();
}
async function showDevices(known) {
	const d = known || await call('devices');
	$('devicesstate').textContent = d.problem ? `Your devices cannot tell each other anything now: ${d.problem}` : !d.link ? 'This computer keeps to itself.' : d.canPost ? 'This computer is connected.' : 'This computer hears from your other devices, but cannot tell them anything: enter a newsgroup to post to.';
	$('devicesstate').className = d.problem || (d.link && !d.canPost) ? 'bad' : '';
	$('leavedevices').hidden = !d.link;
	return d;
}
const SVG = 'http://www.w3.org/2000/svg';
function drawing({ path, side }) {
	const svg = document.createElementNS(SVG, 'svg'), dark = document.createElementNS(SVG, 'path');
	svg.setAttribute('viewBox', `0 0 ${side} ${side}`);
	svg.setAttribute('class', 'code');
	svg.setAttribute('role', 'img');
	svg.setAttribute('aria-label', 'QR code with the link');
	dark.setAttribute('d', path);
	svg.append(dark);
	return svg;
}
$('adddevice').onclick = attempt(async () => {
	$('adddevice').disabled = true;
	let d;
	try { d = await call('devices'); if(!d.link) d = await call('devicesConnect'); } finally { $('adddevice').disabled = false; }
	await showDevices(d);
	const state = make('p', { className: 'quiet' }, 'Waiting for the other device…'), again = make('button', { type: 'button', className: 'plain' }, make('span', {}, 'Copy the link'));
	state.setAttribute('role', 'status');
	again.onclick = () => copy(again, d.link);
	const open = sheet('Connect a device', [
		make('p', { className: 'quiet' }, 'In the DMID app on your phone, open Settings, then “Your devices”, and scan this:'), drawing(d.code),
		make('p', { className: 'quiet' }, 'On a TV or another computer, use the link instead. Whoever has it sees everything that you watch, so keep it to yourself.'),
		make('div', { className: 'actions copylink' }, again), state
	], 'Close', () => true, null);
	// The other one says so as soon as it knows something that this one does not.
	let over = false;
	open.then(() => { over = true; });
	while(!over) {
		await new Promise(resolve => setTimeout(resolve, 5000));
		if(over) break;
		const now = await call('devicesLook').catch(e => { state.textContent = e.message; return null; });
		if(!now || now.heard === d.heard) continue;
		state.replaceChildren(icon('check'), ' Another device has answered. Both show the same from now on.');
		refresh();
		break;
	}
	await open;
	await showDevices();
});
$('joindevice').onclick = attempt(async () => {
	const done = await named('Use a link from another device', 'On the other device, open Settings, then “Your devices”, and copy the link there. Paste it here:', 'Connect', link => call('devicesConnect', link));
	if(!done) return;
	await showDevices(done);
	refresh();
	toast('Connected. All of these devices show the same from now on.');
});
$('leavedevices').onclick = attempt(async () => {
	if(!await sure('Disconnect this computer?', 'It keeps what it knows, and your other devices stay connected. If you have lost one of them, disconnect all of them and connect them again: whoever has the old link can still read what is posted with it.', 'Disconnect')) return;
	await call('devicesLeave');
	await showDevices();
});

// --- New versions ------------------------------------------------------------------------------------------

function showNews(found) {
	$('news').hidden = false;
	$('news').textContent = found ? `DMID ${found.version} is there.` + (found.details || []).map(([, text]) => ' ' + text).join('') : 'This is the newest version.';
	$('install').hidden = !found;
	if(found) $('install').textContent = `Install ${found.version}, ${size(found.size)}`;
}
$('lookfornews').onclick = async () => {
	$('lookfornews').disabled = true;
	try {
		if(!conf.settings.updates) throw new Error($('updates').value.trim() ? 'Save the settings first.' : 'Enter where new versions come from. Whoever gave you this app knows the link.');
		showNews(await call('updateFind'));
	} catch(e) {
		$('news').hidden = false;
		$('news').textContent = e.message;
	}
	$('lookfornews').disabled = false;
};
$('install').onclick = async () => {
	$('install').disabled = true;
	try {
		const { how } = await call('updateInstall');
		$('news').textContent = { run: 'It is being installed. DMID starts again by itself.', open: 'Quit DMID, then drag the new one into your Applications folder.', show: 'It is downloaded. Start it in place of the old one.' }[how];
	} catch(e) { $('news').textContent = e.message; }
	$('install').disabled = false;
};

// --- What the program tells ----------------------------------------------------------------------------------

const heard = {
	job: update,
	removed(id) {
		const r = rows.get(id);
		if(!r) return;
		rows.delete(id);
		r.li.remove();
		arrangeJobs();
		badges();
	},
	care(c) {
		const before = looked.get(c.id), was = before && before.care.state;
		updateCare(c);
		if(was !== c.state) arrangeCare();
		else summary();
	},
	uncared(id) {
		looked.delete(id);
		arrangeCare();
	},
	libraries() {
		if(location.hash !== '#libraries') return;
		if(!editing) shelves();
		else if(!$('sheet').open) call('libraryRead', editing.file).then(l => { if(editing && editing.file === l.file) { const was = JSON.stringify(editing.people); Object.assign(editing, { changed: l.changed, published: l.published, files: l.files, inside: l.inside, link: l.link, open: l.open, people: l.people }); if(was !== JSON.stringify(l.people)) edit(l.file).catch(() => {}); else ownerState(); } }, () => {});
	},
	test: onTest,
	news: showNews,
	drive: showDrive,
	update({ done }) { $('news').textContent = `Downloading: ${Math.floor(done * 100)}%`; },
	open: text => openLink(text),
	files: paths => attempt(offer)(paths),
	go(to) {
		location.hash = to;
		if(!to) setTimeout(() => $('link').focus(), 100);
	},
	restarted: () => attempt(() => Promise.all([readJobs(), readCare()]))(),
	hidden() { if(view && view.el && view.el.pause) view.el.pause(); }
};
desktop.listen((name, value) => { if(heard[name]) heard[name](value); });
// The page is told when the computer has a network again; the engine would only look for itself after some minutes.
addEventListener('online', () => call('wake').catch(() => {})); // if it is starting again, it looks anyway

(async () => {
	conf = await call('begin');
	document.documentElement.dataset.platform = desktop.platform;
	fillSettings();
	resetChoices();
	addPlayers();
	forgetOffer();
	await Promise.all([readJobs(), readCare(), fillLibraryChoice(), showDevices(), call('driveState').then(showDrive)]);
	$('loginrow').hidden = conf.login === null;
	$('atlogin').checked = !!conf.login;
	follow();
	if(conf.isNew) {
		location.hash = 'settings';
		state('Welcome. First enter your news server: your Usenet provider told you its address and your login.');
	}
	const { ffmpeg } = await call('tools');
	$('aboutapp').textContent = `DMID ${conf.version}. ` + (ffmpeg ? `Small versions are made with ffmpeg ${ffmpeg}.` : 'ffmpeg was not found, so small versions and covers cannot be made.');
})().catch(e => showError(e.message));
}
