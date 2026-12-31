"use strict";

// The desktop app: its window, menus and dialogs, and what only the operating
// system can do. The work is done by the engine, in a process of its own.

const { app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, ipcMain, nativeTheme, powerSaveBlocker, safeStorage, screen, session, shell, utilityProcess } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Settings } = require('./settings');
const players = require('./players');
const { notice } = require('./notices');
const dmid = require('./engine/dmid');

const mac = process.platform === 'darwin';
const TOP = 52; // height of the title bar, as in page/style.css
const GUIDE = 'https://github.com/trafgals/ParParPar/blob/master/docs/dmid/README.md';
const EXE = process.platform === 'win32' ? '.exe' : '';
const BACKGROUND = '--background'; // starts without a window, when somebody logs in

// Another place for everything that the app remembers, for tests and for those
// who want it on a memory stick.
const ownFolder = app.commandLine.getSwitchValue('user-data-dir');
if(ownFolder) app.setPath('userData', path.resolve(ownFolder));
if(process.platform === 'win32') app.setAppUserModelId('org.dmid.desktop'); // for notifications
// The page comes from this computer, and news servers are not reached through a
// proxy. Without this Windows asks the network for one ("wpad").
app.commandLine.appendSwitch('no-proxy-server');

let win = null, tray = null, settings = null;
let page = '';          // address of the page, with its secret
let ready = false;      // the page has asked for what it needs
let quitting = false;
let status = { working: 0, waiting: 0, done: 0 };
let awake = null;       // what keeps the computer from going to sleep
let drive = false;      // the drive is open
const toOpen = [];      // links and files to open once the page is there

// --- A log, to find out what went wrong ---------------------------------------

const logFile = () => path.join(app.getPath('userData'), 'log.txt');
function log(text) {
	try {
		const file = logFile();
		if((fs.statSync(file, { throwIfNoEntry: false }) || { size: 0 }).size > 2e6) fs.renameSync(file, file.replace('.txt', '.old.txt'));
		fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
	} catch(e) { /* the app also works without */ }
}

// --- The engine ------------------------------------------------------------------

const engine = {
	child: null, waiting: new Map(), next: 0, starts: [], web: {}, begun: null,

	start() { return this.begun = this._start(); },
	async call(method, ...args) {
		await this.begun; // also when it is starting again
		return this._ask(method, args);
	},
	_ask(method, args) {
		return new Promise((resolve, reject) => {
			const id = ++this.next;
			this.waiting.set(id, { resolve, reject });
			this.child.postMessage({ id, method, args });
		});
	},
	async _start() {
		// The app brings its own ffmpeg; when run from the repository it uses an installed one.
		const own = [path.join(process.resourcesPath, 'ffmpeg'), path.join(__dirname, 'tools', `${process.platform}-${process.arch}`)].map(d => path.join(d, 'ffmpeg' + EXE)).find(f => fs.existsSync(f));
		const env = Object.assign({}, process.env, own && !process.env.DMID_FFMPEG ? { DMID_FFMPEG: own } : {});
		const child = this.child = utilityProcess.fork(path.join(__dirname, 'engine', 'process.js'), [], { serviceName: 'DMID engine', stdio: 'pipe', env });
		for(const s of [child.stdout, child.stderr]) s.on('data', d => log(`engine: ${String(d).trim()}`));
		child.on('message', ({ id, value, error, event }) => {
			if(event) return onEvent(event, value);
			const w = this.waiting.get(id);
			this.waiting.delete(id);
			if(w) error === undefined ? w.resolve(value) : w.reject(new Error(error));
		});
		child.on('exit', code => {
			if(this.child !== child) return;
			this.child = null;
			for(const w of this.waiting.values()) w.reject(new Error('The part of the app that does the work has stopped, and starts again now. Please repeat this.'));
			this.waiting.clear();
			if(quitting) return;
			log(`The engine ended with ${code}`);
			// Uploads and downloads go on where they were. But not over and over.
			this.starts = this.starts.filter(t => Date.now() - t < 120000).concat(Date.now());
			if(this.starts.length > 4) {
				dialog.showErrorBox('DMID keeps stopping', `The part of the app that does the work ended several times in a row. What it said is in ${logFile()}`);
				return app.exit(1);
			}
			this.begun = new Promise(r => setTimeout(r, 500)).then(() => this._start());
			// If its port was taken in the meantime, the page is under another address now.
			const before = page;
			this.begun.then(() => { if(page === before) send('restarted'); else if(win) win.loadURL(page); }, e => log(e.message));
		});
		const read = f => fs.readFileSync(path.join(__dirname, 'page', f), 'utf8');
		const extra = { tabs: read('tabs.html'), sections: read('sections.html'), style: read('style.css'), script: read('desktop.js') };
		this.web = await this._ask('start', [{ dir: path.join(app.getPath('userData'), 'engine'), settings: Object.assign({}, settings.values, { updates: newsLink() }), webPort: this.web.port || settings.values.port, key: this.web.key, extra, bridge: brought('dmid-drive.exe') }]);
		page = this.web.url;
		// The same address the next time: the page remembers under it where someone stopped watching.
		if(settings.values.port !== this.web.port) {
			settings.values.port = this.web.port;
			settings.save();
		}
	},
	async stop() {
		if(!this.child) return;
		await Promise.race([this._ask('stop', []).catch(() => {}), new Promise(r => setTimeout(r, 6000))]);
		if(this.child) this.child.kill();
	}
};

// What a finished app for Windows brings along for the drive, see scripts/winfsp.js
const brought = name => [path.join(process.resourcesPath, 'winfsp'), path.join(__dirname, 'tools', 'winfsp')].map(d => path.join(d, name)).find(f => fs.existsSync(f));

const send = (name, value) => { if(win && ready) win.webContents.send('event', name, value); };

// On the app's icon. The bar that other systems show there needs the icon itself, for which a Mac asks another program
// and lets the whole app wait for the answer. That can take for ever, but a few letters do without it.
let badge = '';
function showProgress() {
	if(process.platform !== 'darwin') return win && win.setProgressBar(status.working ? Math.max(.02, status.done) : -1);
	const now = status.working ? `${Math.floor(status.done * 100)}%` : '';
	if(now !== badge) app.dock.setBadge(badge = now);
}

function onEvent(name, value) {
	if(name === 'log') return log(value);
	send(name, value);
	if(name === 'status') {
		status = value;
		showProgress();
		if(tray) tray.setToolTip(tip());
		if(status.working && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension');
		else if(!status.working && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
	}
	if(name === 'drive') drive = value.state !== 'closed';
	const said = notice(name, value);
	if(said) notify(said);
}
// Says something to those who look at something else. place: what to show if they come.
function notify({ title, body, place }) {
	if((win && win.isVisible() && win.isFocused()) || !Notification.isSupported()) return;
	const n = new Notification({ title, body });
	n.on('click', () => { show(); if(place) send('go', place); });
	n.show();
}

// --- What the page can ask for ------------------------------------------------------

const RELAYED = new Set(['tools', 'list', 'examine', 'look', 'upload', 'pause', 'resume', 'wake', 'remove', 'clear', 'picture', 'forget',
	'careList', 'careAdd', 'careCheck', 'careRemove', 'careJob', 'libraryList', 'libraryCreate', 'libraryForget', 'libraryRead', 'libraryCover', 'libraryWrite', 'libraryAdd', 'libraryPublish',
	'libraryAddFolders', 'libraryMove', 'libraryInbox', 'libraryPaste', 'libraryDropFolder', 'driveState', 'driveOpen', 'driveClose', 'driveAdd', 'driveRemove', 'driveRename', 'driveSet', 'driveChoices',
	'libraryGive', 'libraryStop', 'libraryShare', 'devices', 'devicesConnect', 'devicesLeave', 'devicesLook', 'diaryClear']);

async function choose(options) {
	const { canceled, filePaths } = await dialog.showOpenDialog(win, options);
	return canceled ? [] : filePaths;
}
const downloadFolder = () => settings.values.downloads || app.getPath('downloads');
const shownSettings = () => Object.assign(settings.shown(), { downloads: downloadFolder(), updates: newsLink(), sender: dmid.config.realSender((settings.values.post || {}).from) });

const methods = {
	// What the page needs to begin with.
	async begin() {
		ready = true;
		setTimeout(() => { for(const o of toOpen.splice(0)) send(...o); });
		return {
			login: login.possible ? login.on : null,
			settings: shownSettings(), isNew: !settings.values.servers.length, version: app.getVersion(),
			sizes: Object.keys(dmid.convert.SIZES).map(Number), makers: dmid.convert.MAKERS, players: players.find(process.platform, process.env).map(p => p.name)
		};
	},
	async saveSettings(given) {
		const next = settings.filled(given);
		if(typeof next.updates !== 'string') next.updates = newsLink();
		await engine.call('configure', next); // says so if something is wrong
		const { servers, post, small, parity, care, downloads, updates } = next;
		Object.assign(settings.values, { servers, post, small, parity, care, downloads, updates: updates === newsLink.built ? undefined : updates });
		settings.save();
		return shownSettings();
	},
	testSettings: (given, what) => engine.call('test', settings.filled(given), what),

	chooseFiles: () => choose({ title: 'Files to upload', properties: ['openFile', 'multiSelections'] }),
	chooseFolders: () => choose({ title: 'Folders for the library', buttonLabel: 'Add', properties: ['openDirectory', 'multiSelections'] }),
	chooseDriveFolder: async () => (await choose({ title: 'Folder for the drive', properties: ['openDirectory', 'createDirectory'] }))[0],
	chooseFolder: async () => (await choose({ title: 'Folder for downloads', defaultPath: downloadFolder(), properties: ['openDirectory', 'createDirectory'] }))[0],
	choosePicture: async () => (await choose({ title: 'Cover picture', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'tif', 'tiff', 'bmp'] }] }))[0],
	// Says where the original of an upload is, to repair it with that.
	async chooseOriginal(id) {
		const known = (await engine.call('careList')).find(c => c.id === id);
		if(!known) throw new Error('This upload is not in the list any more.');
		const [file] = await choose({ title: `The original of ${known.name}`, properties: ['openFile'] });
		if(file) await engine.call('careOriginal', id, file);
		return !!file;
	},
	chooseLinks: () => choose({ title: 'Files that are uploaded', buttonLabel: 'Add', properties: ['openFile', 'multiSelections'], filters: [{ name: 'DMID links', extensions: ['dmid'] }, { name: 'All files', extensions: ['*'] }] }),
	async chooseLibrary() {
		const [file] = await choose({ title: 'Library file', properties: ['openFile'], filters: [{ name: 'DMID libraries', extensions: ['json'] }] });
		return file && engine.call('libraryOpen', file);
	},
	async readTable(library) {
		const [file] = await choose({ title: 'Table with titles and details', properties: ['openFile'], filters: [{ name: 'Tables', extensions: ['csv', 'tsv', 'txt'] }] });
		return file && engine.call('libraryFromTable', library, file);
	},
	async writeTable(library, title) {
		const { canceled, filePath } = await dialog.showSaveDialog(win, { title: 'Save as a table', defaultPath: `${title.replace(/[/\\:*?"<>|]/g, '_')}.csv`, filters: [{ name: 'Table', extensions: ['csv'] }] });
		if(canceled) return null;
		await engine.call('libraryToTable', library, filePath);
		return filePath;
	},
	// A copy of the library file, to be kept somewhere safe.
	async backUp(library) {
		const known = (await engine.call('libraryList')).find(l => l.file === library);
		if(!known) throw new Error('This library is not in the list any more.');
		const { canceled, filePath } = await dialog.showSaveDialog(win, { title: 'Save a copy of the library file', defaultPath: path.basename(library), filters: [{ name: 'DMID library', extensions: ['json'] }] });
		if(canceled) return null;
		await engine.call('libraryBackUp', library, filePath);
		return filePath;
	},

	download: what => engine.call('download', what, downloadFolder()),
	async showFile(id) {
		const job = (await engine.call('list')).find(j => j.id === id);
		if(!job || !job.file) return;
		if(!fs.existsSync(job.file)) throw new Error('This file is not there any more.');
		shell.showItemInFolder(job.file);
	},
	// Opens a download in the program that is meant for it. Only what is picture or
	// sound: anything else could be a program from whoever made the link.
	async openFile(id) {
		const job = (await engine.call('list')).find(j => j.id === id);
		if(!job || job.state !== 'done' || !job.shows) throw new Error('This kind of file cannot be opened from here.');
		const problem = await shell.openPath(job.file);
		if(problem) throw new Error(problem);
	},
	// Opens an address of this app in a video player.
	play(name, address) {
		const player = players.find(process.platform, process.env).find(p => p.name === name);
		if(!player) throw new Error(`${name} is not installed any more.`);
		if(!address.startsWith(page + 'v/')) throw new Error('This is not an address of this app.');
		return new Promise((resolve, reject) => {
			const p = spawn(player.file, [address], { detached: true, stdio: 'ignore' });
			p.on('error', reject);
			p.on('spawn', () => { p.unref(); resolve(); });
		});
	},
	async showDrive() {
		const { at } = await engine.call('driveState'), problem = at && await shell.openPath(process.platform === 'win32' ? at + '\\' : at);
		if(problem) throw new Error(problem);
	},
	setLogin(on) { login.on = on; return login.on; },
	installWinFsp,
	aboutWinFsp: () => shell.openExternal('https://github.com/winfsp/winfsp'),
	copy: text => clipboard.writeText(String(text)),
	updateFind: () => findUpdate(),
	updateInstall: installUpdate,
	guide: () => shell.openExternal(GUIDE),
	showLog: () => shell.showItemInFolder(logFile())
};

// --- For the drive ----------------------------------------------------------------------

// Whether the app starts when somebody logs in. The systems keep that themselves.
const login = {
	possible: app.isPackaged && process.platform !== 'linux',
	get on() { return this.possible && app.getLoginItemSettings({ args: [BACKGROUND] }).openAtLogin; },
	set on(on) { if(this.possible) app.setLoginItemSettings({ openAtLogin: !!on, args: [BACKGROUND], name: 'DMID' }); }
};
const atLogin = () => process.argv.includes(BACKGROUND) || (mac && app.getLoginItemSettings().wasOpenedAtLogin);

// Starts the installer of WinFsp, for which Windows asks for permission. Returns whether it is installed now.
async function installWinFsp() {
	const installer = brought('winfsp.msi');
	if(!installer) {
		await shell.openExternal('https://winfsp.dev/rel/');
		return false;
	}
	const code = await new Promise((resolve, reject) => {
		const p = spawn('msiexec.exe', ['/i', installer, '/passive', '/norestart'], { stdio: 'ignore' });
		p.on('error', reject);
		p.on('exit', resolve);
	});
	log(`The installer of WinFsp ended with ${code}`);
	if(code === 1602) throw new Error('WinFsp was not installed.');
	if(code && code !== 3010) throw new Error(`WinFsp could not be installed: error ${code} of the Windows Installer.`);
	return true;
}

// --- New versions of this app ---------------------------------------------------------

// Where they come from: the signed library of whoever has built the app, which is not in
// the repository. Without it, the app does not look for any, unless it is in the settings.
const newsLink = () => settings.values.updates === undefined ? newsLink.built : settings.values.updates;
try { newsLink.built = fs.readFileSync(path.join(__dirname, 'updates.link'), 'utf8').trim(); } catch(e) { newsLink.built = ''; }
const mine = () => ({ for: `${{ win32: 'win', darwin: 'mac' }[process.platform] || 'linux'}-${process.arch}`, version: app.getVersion() });
let offeredUpdate = '';
async function findUpdate(quiet) {
	const found = await engine.call('updateFind', mine());
	if(found && quiet && offeredUpdate !== found.version) {
		offeredUpdate = found.version;
		notify({ title: `DMID ${found.version} is there`, body: 'Install it from the settings.', place: 'settings' });
	}
	if(found) send('news', found);
	return found;
}
// Once a day is enough: every look asks the news server for a few articles.
function lookForUpdates() {
	setTimeout(() => {
		const look = () => findUpdate(true).catch(e => log(`Could not look for a new version: ${e.message}`));
		look();
		setInterval(look, 86400000).unref();
	}, 60000).unref();
}
// Downloads the new version and starts its installation. Whoever uses the computer has asked for that.
async function installUpdate() {
	const file = await engine.call('updateGet'), installer = process.platform === 'win32' && /\.exe$/i.test(file);
	log(`Downloaded ${path.basename(file)}`);
	if(installer) {
		const p = spawn(file, ['--updated', '--force-run'], { detached: true, stdio: 'ignore' });
		await new Promise((resolve, reject) => { p.on('error', reject); p.on('spawn', resolve); });
		p.unref();
		setTimeout(() => app.quit(), 500);
		return { file, how: 'run' };
	}
	if(mac) {
		const problem = await shell.openPath(file);
		if(problem) throw new Error(problem);
		return { file, how: 'open' };
	}
	await fs.promises.chmod(file, 0o755);
	shell.showItemInFolder(file);
	return { file, how: 'show' };
}

async function answer(frame, method, args) {
	if(!win || !frame || frame !== win.webContents.mainFrame || !frame.url.startsWith(page)) throw new Error('Not allowed');
	if(Object.hasOwn(methods, method)) return methods[method](...args);
	if(RELAYED.has(method)) return engine.call(method, ...args);
	throw new Error(`There is no "${method}"`);
}
ipcMain.on('call', (event, id, method, args) => {
	const reply = what => { if(!event.sender.isDestroyed()) event.reply('answer', id, what); }; // see preload.js
	answer(event.senderFrame, method, args).then(value => reply({ value }), e => reply({ error: e.message || String(e) }));
});

// --- Links and files from outside -----------------------------------------------------

// arg: a link, or the name of a file. Returns whether it was something for this app.
function take(arg) {
	let what = null;
	if(/^magnet:/i.test(arg)) what = ['open', arg];
	else {
		const st = fs.statSync(arg, { throwIfNoEntry: false });
		if(!st) return false;
		if(/\.dmid$/i.test(arg) && st.size <= 16384) what = ['open', fs.readFileSync(arg, 'utf8').trim().split('\n')[0]];
		else what = ['files', [path.resolve(arg)]];
	}
	if(ready) send(...what);
	else toOpen.push(what);
	return true;
}
const takeAll = (args, dir) => args.filter(a => a && !a.startsWith('-')).forEach(a => {
	const what = /^magnet:/i.test(a) ? a : path.resolve(dir, a);
	if(what === app.getAppPath()) return; // when started from the repository
	try { take(what); } catch(e) { log(`${a}: ${e.message}`); }
});

// --- The window -------------------------------------------------------------------------

const ground = () => nativeTheme.shouldUseDarkColors ? '#0f1c1e' : '#d3e2de';
const overlay = () => mac ? { height: TOP } : { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#eef6f3' : '#10211b', height: TOP };

// Where the window was the last time, if that is still on a screen.
function placeOf(saved) {
	const usual = { width: 1280, height: 860 };
	if(!saved || !(saved.width > 0)) return usual;
	const { workArea: a } = screen.getDisplayMatching(saved);
	const seen = Math.min(saved.x + saved.width, a.x + a.width) - Math.max(saved.x, a.x);
	return seen > 200 && saved.y >= a.y - 10 && saved.y < a.y + a.height - 80 ? saved : { width: Math.min(saved.width, a.width), height: Math.min(saved.height, a.height) };
}

function createWindow() {
	const saved = settings.values.window || {};
	win = new BrowserWindow(Object.assign(placeOf(saved.bounds), {
		minWidth: 780, minHeight: 560, show: false, title: 'DMID', backgroundColor: ground(),
		titleBarStyle: mac ? 'hiddenInset' : 'hidden', titleBarOverlay: overlay(), trafficLightPosition: { x: 18, y: 18 },
		icon: process.platform === 'linux' ? path.join(__dirname, 'icons', 'icon.png') : undefined,
		webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
	}));
	if(saved.maximized) win.maximize();
	win.once('ready-to-show', () => win.show());
	win.on('close', event => {
		settings.values.window = { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
		settings.save();
		if(quitting) return;
		// On a Mac a program stays when its window is closed. Elsewhere it ends.
		if(mac) { event.preventDefault(); return hide(); }
		const busy = status.working || status.waiting;
		if(!busy && !drive) return;
		event.preventDefault();
		dialog.showMessageBox(win, {
			type: 'question', title: 'DMID', message: busy ? 'Uploads or downloads are still going on' : 'The drive is open',
			detail: [busy && 'They can go on in the background. If you quit, they go on where they stopped the next time you start DMID.', drive && `${busy ? 'The drive is open too. It' : 'It'} stays open in the background. If you quit, its files are not there until you open it again.`].filter(Boolean).join('\n\n'),
			buttons: [busy ? 'Go on in the background' : 'Keep it open', 'Quit', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true
		}).then(({ response }) => {
			if(response === 0) hide();
			else if(response === 1) app.quit();
		});
	});
	win.on('closed', () => { win = null; ready = false; });
	win.webContents.on('did-navigate', () => { ready = false; }); // the page has to begin anew
	win.webContents.on('render-process-gone', (e, { reason }) => { log(`The page ended: ${reason}`); if(!quitting) win.reload(); });
	win.loadURL(page);
}
const tip = () => status.working ? `DMID: ${Math.round(status.done * 100)}%` : 'DMID';
function hide() {
	send('hidden');
	win.hide();
	toTray();
}
// How to come back to the window, if there is none. A Mac has the icon in the Dock for that.
function toTray() {
	if(mac || tray) return;
	tray = new Tray(path.join(__dirname, 'icons', process.platform === 'win32' ? 'icon.ico' : 'tray.png'));
	tray.setToolTip(tip());
	tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open DMID', click: show }, { type: 'separator' }, { label: 'Quit', click: () => app.quit() }]));
	tray.on('click', show);
}
function show() {
	if(tray) { tray.destroy(); tray = null; }
	if(!win) { if(page) createWindow(); return; }
	if(win.isMinimized()) win.restore();
	win.show();
	win.focus();
}

function createMenu() {
	const go = place => () => { show(); send('go', place); };
	const file = [
		{ label: 'Open Link…', accelerator: 'CmdOrCtrl+L', click: go('') },
		{ label: 'Upload Files…', accelerator: 'CmdOrCtrl+U', click: go('upload') },
		{ label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: go('downloads') }
	];
	const prefs = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: go('settings') };
	const view = { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] };
	const help = { role: 'help', submenu: [{ label: 'Guide', click: methods.guide }, { label: 'Show Log File', click: methods.showLog }] };
	Menu.setApplicationMenu(Menu.buildFromTemplate(mac ? [
		{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, prefs, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
		{ label: 'File', submenu: [...file, { type: 'separator' }, { role: 'close' }] }, { role: 'editMenu' }, view, { role: 'windowMenu' }, help
	] : [{ label: 'File', submenu: [...file, prefs, { type: 'separator' }, { role: 'quit' }] }, { role: 'editMenu' }, view, help]));
}

// --- From start to end --------------------------------------------------------------------

if(!app.requestSingleInstanceLock()) app.quit();
else {
	app.on('second-instance', (e, argv, dir) => {
		if(argv.includes(BACKGROUND)) return;
		takeAll(argv.slice(1), dir);
		show();
	});
	app.on('open-file', (e, file) => { e.preventDefault(); takeAll([file], '/'); show(); });
	app.on('open-url', (e, url) => { e.preventDefault(); takeAll([url], '/'); show(); });
	app.on('activate', show);
	app.on('window-all-closed', () => app.quit());
	// Otherwise it gets a dictionary from Google. This app only talks to the news server.
	app.on('session-created', s => { s.setSpellCheckerLanguages([]); s.setSpellCheckerEnabled(false); });
	app.on('web-contents-created', (e, contents) => {
		// The page has no reason to lead anywhere else.
		contents.setWindowOpenHandler(() => ({ action: 'deny' }));
		contents.on('will-navigate', event => { if(!event.url.startsWith(page)) event.preventDefault(); });
		contents.on('will-attach-webview', event => event.preventDefault());
	});
	app.on('before-quit', event => {
		if(quitting) return;
		quitting = true;
		event.preventDefault();
		if(win) win.hide();
		engine.stop().finally(() => app.quit());
	});
	nativeTheme.on('updated', () => {
		if(!win) return;
		win.setBackgroundColor(ground());
		if(!mac) win.setTitleBarOverlay(overlay());
	});

	app.whenReady().then(async () => {
		log(`DMID ${app.getVersion()} on ${process.platform} ${process.arch}, ${process.getSystemVersion()}`);
		const allowed = permission => ['fullscreen', 'clipboard-sanitized-write'].includes(permission);
		session.defaultSession.setPermissionRequestHandler((contents, permission, done) => done(allowed(permission)));
		session.defaultSession.setPermissionCheckHandler((contents, permission) => allowed(permission));
		session.defaultSession.on('will-download', event => event.preventDefault()); // there is a list for that
		settings = new Settings(path.join(app.getPath('userData'), 'settings.json'), {
			ready: () => safeStorage.isEncryptionAvailable(),
			encrypt: text => safeStorage.encryptString(text), decrypt: data => safeStorage.decryptString(data)
		});
		settings.load(process.env);
		createMenu();
		await engine.start();
		lookForUpdates();
		takeAll(process.argv.slice(1), process.cwd());
		if(atLogin() && !toOpen.length) toTray();
		else createWindow();
	}).catch(e => {
		log(e.stack);
		dialog.showErrorBox('DMID could not start', `${e.message}\n\nMore about it is in ${logFile()}`);
		app.exit(1);
	});
}
