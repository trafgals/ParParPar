"use strict";

// The only bridge between the page and the program: `desktop` in the page.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Answers take the same way as everything else that the program tells, so that
// all of it arrives in the order in which it was sent. The answers of
// ipcRenderer.invoke() have a way of their own: they overtook "Connecting…" when
// the page was busy, and that then stayed there.
const waiting = new Map();
const here = `${Math.random()}/`; // a page must not take the answers for the one before it
let calls = 0;
ipcRenderer.on('answer', (e, id, { value, error }) => {
	const w = waiting.get(id);
	if(!w) return;
	waiting.delete(id);
	if(error) w.reject(new Error(error));
	else w.resolve(value);
});

contextBridge.exposeInMainWorld('desktop', {
	platform: process.platform,
	// Asks the program for something. Rejects with a message for people.
	call: (method, ...args) => new Promise((resolve, reject) => {
		const id = here + ++calls;
		ipcRenderer.send('call', id, method, args);
		waiting.set(id, { resolve, reject });
	}),
	// Calls back with a name and a value whenever something happens.
	listen: onevent => { ipcRenderer.on('event', (e, name, value) => onevent(name, value)); },
	// Where a file is that was dropped on the window.
	pathOf: file => webUtils.getPathForFile(file)
});
