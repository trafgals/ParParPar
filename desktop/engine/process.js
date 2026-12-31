"use strict";

// The engine runs in a process of its own, so that encrypting and calculating
// never make the window stutter. This is where that process begins. The main
// process sends { id, method, args } and gets { id, value } or { id, error }
// back, and { event, value } whenever something happens.

const { Engine } = require('./engine');

const port = process.parentPort;
let engine = null;

const methods = {
	async start({ dir, settings, webPort, key, extra, bridge }) {
		engine = new Engine(dir, { extra, drive: { built: bridge }, log: text => port.postMessage({ event: 'log', value: String(text) }) });
		engine.on('event', (event, value) => port.postMessage({ event, value }));
		return engine.start(settings, webPort, key);
	},
	stop: () => engine && engine.stop()
};
for(const name of ['configure', 'test', 'tools', 'list', 'examine', 'look', 'upload', 'download', 'pause', 'resume', 'wake', 'remove', 'clear', 'picture', 'forget',
	'careList', 'careAdd', 'careCheck', 'careRemove', 'careOriginal', 'careJob', 'libraryList', 'libraryCreate', 'libraryOpen', 'libraryForget', 'libraryRead', 'libraryCover', 'libraryWrite', 'libraryAdd', 'libraryToTable', 'libraryFromTable', 'libraryBackUp', 'libraryPublish',
	'libraryAddFolders', 'libraryMove', 'libraryInbox', 'libraryPaste', 'libraryDropFolder', 'driveState', 'driveOpen', 'driveClose', 'driveAdd', 'driveRemove', 'driveRename', 'driveSet', 'driveChoices',
	'libraryGive', 'libraryStop', 'libraryShare', 'devices', 'devicesConnect', 'devicesLeave', 'devicesLook', 'diaryClear', 'updateFind', 'updateGet'])
	methods[name] = (...args) => engine[name](...args);

port.on('message', async ({ data: { id, method, args } }) => {
	try {
		port.postMessage({ id, value: await methods[method](...args) });
	} catch(e) {
		port.postMessage({ id, error: e.message || String(e) });
	}
});
// Something that nobody expected: better known than silently lost.
process.on('unhandledRejection', e => port.postMessage({ event: 'log', value: `Unexpected: ${(e && e.stack) || e}` }));
