"use strict";

// The only bridge between the page and the program: `desktop` in the page.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
	platform: process.platform,
	// Asks the program for something. Rejects with a message for people.
	call: async (method, ...args) => {
		const { value, error } = await ipcRenderer.invoke('call', method, args);
		if(error) throw new Error(error);
		return value;
	},
	// Calls back with a name and a value whenever something happens.
	listen: onevent => { ipcRenderer.on('event', (e, name, value) => onevent(name, value)); },
	// Where a file is that was dropped on the window.
	pathOf: file => webUtils.getPathForFile(file)
});
