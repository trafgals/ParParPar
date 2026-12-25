"use strict";

// Runs the service of the app in place of the TV. Started with the version of Node.js that
// TVs have: node service.js <main.js of the service>. It hears about every start that the
// page asks for as a message, a list of { key, value }.

let data = [];
global.tizen = { application: { getCurrentApplication: () => ({
	getRequestedAppControl: () => ({ appControl: { data } }),
	exit() { process.exit(0); }
}) } };
const app = require(process.argv[2]);
app.onStart();
process.on('message', list => {
	data = list;
	app.onRequest();
});
process.on('disconnect', () => process.exit(0));
